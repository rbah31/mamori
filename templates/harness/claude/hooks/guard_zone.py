#!/usr/bin/env python3
"""PreToolUse hook (matcher: Bash) — cluster zones: a command that changes a
Kubernetes cluster is judged by the zone of the cluster it targets.

OPT-IN. Without a zones file the hook does nothing (exit 0, no output): an
install that never declares zones sees no change. Declare them in one file,
first found wins:
  $MAMORI_ZONES_FILE, then <project>/.mamori/zones.toml, then
  ~/.config/mamori/zones.toml
Format (TOML; keys deny / ask / allow / unknown, nothing else):
  deny    = ["prod", "prd"]           # no change from the agent
  ask     = ["staging"]               # a human approves each change
  allow   = ["^kind-", "^minikube$"]  # changes pass
  unknown = "ask"                     # a context matching nothing: ask | deny | allow
Patterns are regular expressions, matched without case on the context name
and on the part after "@" (kubernetes-admin@<cluster>). A context matching
several zones gets the STRICTEST (deny > ask > allow), whatever the order.

How a command is read (an ALLOWLIST since the second adversarial review, 2026-11-25):
- Cut into segments (; && || | & newline, sub-shells, $(…), backticks); each
  segment is judged on its own target; the strictest zone of the call wins.
- A segment that invokes a cluster tool (kubectl, k, kubecolor, oc, kubectl-*
  and oc-* plugins, helm, helmfile, flux, argocd, istioctl; any path, any case,
  behind env / env -S / sudo / command / xargs / timeout / nohup / time /
  watch / nice / exec …) PASSES only when its form is a proven read: get,
  describe, logs, top, events, explain, api-resources, version, cluster-info,
  diff, wait, auth can-i/whoami, config view/get-contexts, rollout
  status/history, apply view-last-applied, known read plugins (neat, tree…),
  -h/--help, --dry-run=client|server in that segment; helm list/status/get/
  history/template/show/diff/lint…; flux get/diff/check/logs/tree…; argocd
  <group> get/list/diff/history/manifests…; istioctl analyze/proxy-status….
  Anything else — an unknown verb, a plugin, a verb hidden behind an option
  we cannot skip — is a change. `port-forward`, `proxy` and `istioctl
  dashboard` count only for a deny zone.
- Runners are opened: sh/bash/zsh/fish… -c, <<<, heredocs and pipes fed to a
  shell, eval, su -c, script, find -exec, parallel, watch "…", a script run
  by the call (written earlier in it, or read from disk), source/. (then the
  target is unknown). An interpreter (python -c, perl -e…), a $cmd built at
  run time or a binary we cannot read is a change to an UNKNOWN cluster when
  it names a cluster tool; contexts it names count too.
- Target: --context / --kube-context / HELM_KUBECONTEXT / --kubeconfig
  (relative to a `cd` earlier in the call) / KUBECONFIG=a:b (every file) / one
  exported earlier; a context switched earlier (config use|use-context|set
  current-context, kubectx, kubectl ctx, kubie ctx, oc login): it AND the
  current one count; for-loop values; $(echo x). --server/--kube-apiserver/
  --token/--as/--user, argocd (its server is not a kube context), helmfile
  without --kube-context, a remote (ssh) command: UNKNOWN, never "allow".

Fails CLOSED once a zones file exists: an unreadable or malformed zones file,
kubectl missing from the hook's PATH, a kubectl that does not answer in
$MAMORI_ZONE_KUBECTL_TIMEOUT seconds (5), or an internal error refuse the
commands that change a cluster (reads still pass). Without a zones file: off.

Honest scope: a layer that catches the agent's mistakes, not the security
boundary. The real barrier is a kubeconfig without rights on production.
Known limits: deliberate obfuscation ("kube"ctl, base64 | sh) is not chased;
the hook reads the current context in the harness's environment — a
KUBECONFIG exported only by the interactive shell profile, kubie or
kubeswitch can make the hook and the command see different clusters (export
it where the harness runs, or name --context in each command).
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path

RANK = {"allow": 1, "ask": 2, "deny": 3}
TIMEOUT_VAR = "MAMORI_ZONE_KUBECTL_TIMEOUT"


class ZoneError(Exception):
    """Zones are declared but a change cannot be checked: refuse it."""


# ── zones file ──

STATE_FILES = (".mamori.json", ".aly.json")
KUBE_KEYS = ("deny", "ask", "allow", "unknown")
SECTIONS = {"kubernetes": KUBE_KEYS, "files": ("repos", "also")}


def _toml_strings(body: str) -> list:
    """The quoted strings of a TOML array body, up to its closing ] outside quotes."""
    out, i = [], 0
    while i < len(body):
        ch = body[i]
        if ch == "]":
            break
        if ch in "\"'":
            j = body.find(ch, i + 1)
            if j < 0:
                break
            out.append(body[i + 1:j])
            i = j + 1
            continue
        if ch == "#":
            nl = body.find("\n", i)
            i = len(body) if nl < 0 else nl
            continue
        i += 1
    return out


def workspace_repos(folder: Path) -> list:
    """The repos a product folder declares as one working zone (0.5.2): `repos` in the [files]
    section of <folder>/.mamori/zones.toml, plus the repos its .mamori.json records as linked (a
    link keeps its perimeter, and the zone guard its recorded files, when the zones file is gone).
    Paths or globs, relative to the folder. Both files are the human's (the guards refuse the agent)."""
    state = None
    for n in STATE_FILES:
        if (folder / n).is_file():
            try:
                state = json.loads((folder / n).read_text())
            except (OSError, ValueError):
                state = {}
            break
    if state is None:
        return []
    out = []
    links = state.get("links") if isinstance(state, dict) else None
    if isinstance(links, list):
        out += [x["repo"] for x in links if isinstance(x, dict) and isinstance(x.get("repo"), str)]
    try:
        text = (folder / ".mamori" / "zones.toml").read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return out
    try:
        import tomllib
        repos = (tomllib.loads(text).get("files") or {}).get("repos")
        if isinstance(repos, list):
            out += [r for r in repos if isinstance(r, str)]
        return out
    except ImportError:
        pass
    except Exception:  # malformed: the subset below, never wider than what is written
        pass
    sec = re.search(r"(?ms)^\s*\[\s*files\s*\]\s*(?:#.*)?$(.*?)(?=^\s*\[|\Z)", text)
    arr = re.search(r"(?m)^\s*repos\s*=\s*\[", sec.group(1)) if sec else None
    return out + (_toml_strings(sec.group(1)[arr.end():]) if arr else [])


def mamori_root(start: Path) -> Path:
    """The directory holding .mamori.json (or the former .aly.json), searched upward from `start`.

    $CLAUDE_PROJECT_DIR is the directory the session was LAUNCHED from (for
    plugin hooks too — measured 2026-09-30), not the repo root: a session
    started in a subdirectory would otherwise never see its state file. The
    walk stops at the repo boundary (.git) and never climbs to $HOME or the
    filesystem root — except into the product folder that declares this repo
    in its working zone (`repos` in .mamori/zones.toml, 0.5.2): a session
    started inside one repo of a product then guards the whole product.
    Not found: `start` unchanged.
    """
    home = Path.home()
    for d in [start, *start.parents]:
        if d == home or d == Path(d.anchor):
            break
        if any((d / n).is_file() for n in STATE_FILES):
            return d
        if (d / ".git").exists():
            for a in d.parents:
                if a == home or a == Path(a.anchor):
                    break
                if any((a / n).is_file() for n in STATE_FILES):
                    rel = d.relative_to(a).as_posix()
                    if any(fnmatch.fnmatchcase(rel, (p[2:] if p.startswith("./") else p).strip("/")) for p in workspace_repos(a)):
                        return a
                    break
            break
    return start


def zones_files(project: str) -> list:
    """Every zones file in effect (0.5.2: all of them, the strictest rule wins across files, so a
    project file cannot loosen yours): $MAMORI_ZONES_FILE, <project>/.mamori/zones.toml,
    ~/.config/mamori/zones.toml."""
    cands = [os.environ.get("MAMORI_ZONES_FILE", "")]
    if project:
        cands.append(os.path.join(project, ".mamori", "zones.toml"))
    cands.append(os.path.join(os.path.expanduser("~"), ".config", "mamori", "zones.toml"))
    out, seen = [], set()
    for c in cands:
        if c and os.path.isfile(c):
            key = os.path.realpath(c)
            if key not in seen:
                seen.add(key)
                out.append(Path(c))
    return out


def recorded_files(project: str) -> list:
    """The zones files `mamori zones` recorded in .mamori.json: one that is gone fails closed."""
    for n in STATE_FILES:
        try:
            state = json.loads(Path(project, n).read_text())
        except (OSError, ValueError):
            continue
        rec = state.get("zonesFiles") if isinstance(state, dict) else None
        return [os.path.expanduser(x) for x in rec if isinstance(x, str) and x] if isinstance(rec, list) else []
    return []


def _parse_strict(text: str) -> dict:
    """Fallback without tomllib (Python < 3.11): the subset we document, and an
    error on anything else — never a silently empty list."""
    root = {}
    out, buf, depth = root, "", 0
    for n, raw in enumerate(text.splitlines(), 1):
        line, q = "", None
        for ch in raw:  # drop a # comment outside quotes
            if q:
                q = None if ch == q else q
            elif ch in "\"'":
                q = ch
            elif ch == "#":
                break
            line += ch
        if q:
            raise ValueError(f"line {n}: unclosed quote")
        buf += line + "\n"
        depth += line.count("[") - line.count("]")
        if depth > 0:
            continue
        if depth < 0:
            raise ValueError(f"line {n}: unbalanced ]")
        stmt, buf = buf.strip(), ""
        if not stmt:
            continue
        hm = re.fullmatch(r"\[\s*([A-Za-z_][\w-]*)\s*\]", stmt)
        if hm:
            if hm.group(1) in root:
                raise ValueError(f"line {n}: section [{hm.group(1)}] declared twice")
            out = root[hm.group(1)] = {}
            continue
        m = re.fullmatch(r"([A-Za-z_][\w-]*)\s*=\s*(.+)", stmt, re.S)
        if not m:
            raise ValueError(f"line {n}: not a `key = value` line")
        key, val = m.group(1), m.group(2).strip()
        s = r"\"([^\"\\]*)\"|'([^']*)'"
        if re.fullmatch(s, val):
            sm = re.fullmatch(s, val)
            out[key] = sm.group(1) if sm.group(1) is not None else sm.group(2)
        elif val.startswith("[") and val.endswith("]"):
            inner = val[1:-1].strip()
            items = []
            while inner:
                im = re.match(rf"(?:{s})\s*(,\s*|$)", inner)
                if not im:
                    raise ValueError(f"line {n}: an array holds quoted strings only")
                items.append(im.group(1) if im.group(1) is not None else im.group(2))
                inner = inner[im.end():].strip()
            out[key] = items
        else:
            raise ValueError(f"line {n}: a value is a quoted string or an array of them")
    if depth:
        raise ValueError("an array is not closed")
    return root


def load_zones(p: Path) -> dict:
    try:
        text = p.read_text(encoding="utf-8")
    except (OSError, UnicodeError) as e:
        raise ZoneError(f"the zones file {p} cannot be read ({e.__class__.__name__})")
    try:
        if os.environ.get("MAMORI_ZONE_NO_TOMLLIB") == "1":
            raise ImportError
        import tomllib  # Python >= 3.11
        data = tomllib.loads(text)
    except ImportError:
        try:
            data = _parse_strict(text)
        except ValueError as e:
            raise ZoneError(f"the zones file {p} is malformed ({e})")
    except Exception as e:  # tomllib.TOMLDecodeError
        raise ZoneError(f"the zones file {p} is malformed ({str(e).splitlines()[0]})")
    legacy = {k: v for k, v in data.items() if not isinstance(v, dict)}
    for k, v in data.items():
        if isinstance(v, dict) and k not in SECTIONS:
            raise ZoneError(f"the zones file {p} has an unknown section [{k}] ({', '.join('[' + s + ']' for s in SECTIONS)})")
    if legacy and "kubernetes" in data:
        raise ZoneError(f"the zones file {p} has Kubernetes keys both at the top and in [kubernetes]: keep one")
    out = {"kube": None, "files": {"repos": [], "also": []}}
    kube = data.get("kubernetes") if "kubernetes" in data else (legacy or None)
    if kube is not None:
        z = {"deny": [], "allow": [], "ask": [], "unknown": "ask", "explicit": "unknown" in kube}
        where = "[kubernetes]" if "kubernetes" in data else "the top"
        for k, v in kube.items():
            if k not in KUBE_KEYS:
                raise ZoneError(f"the zones file {p} has an unknown key `{k}` at {where} (deny, ask, allow, unknown)")
            if k == "unknown":
                if v not in RANK:
                    raise ZoneError(f"the zones file {p}: unknown must be \"ask\", \"deny\" or \"allow\"")
                z[k] = v
            else:
                if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
                    raise ZoneError(f"the zones file {p}: `{k}` must be an array of strings")
                z[k] = [x for x in v if x]
        out["kube"] = z
    for k, v in (data.get("files") or {}).items():
        if k not in SECTIONS["files"]:
            raise ZoneError(f"the zones file {p} has an unknown key `{k}` in [files] (repos, also)")
        if not isinstance(v, list) or not all(isinstance(x, str) for x in v):
            raise ZoneError(f"the zones file {p}: `{k}` must be an array of strings")
        out["files"][k] = v
    return out


# ── READER (shared, byte for byte, by mamori guard_zone.py and ai zone_targets.py) ──
# Allowlist since the second adversarial review (2026-11-25): a segment that invokes a cluster tool passes only when
# its form is a proven read; anything else (an unknown verb, a plugin, an option we cannot skip) is a change.
# Opaque runners (a script, an interpreter, $cmd) are opened when they can be, and treated as a change to an
# unknown cluster when they cannot and the call names a cluster tool.

UNKNOWN = "\0unknown"  # a target that cannot be named
KUBE = {"kubectl", "k", "kubecolor", "oc"}
SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "ash", "mksh"}
INTERP = {"python", "python2", "python3", "perl", "ruby", "node", "nodejs", "php", "deno", "bun", "osascript", "pwsh"}
CLUSTER_TOOLS = KUBE | {"helm", "helmfile", "flux", "argocd", "istioctl", "kubectx"}
KVERBS = ("get|describe|logs?|top|events|explain|api-resources|api-versions|apply|delete|create|patch|edit|set|scale|"
          "rollout|exec|run|cp|label|annotate|expose|replace|drain|cordon|uncordon|taint|config|auth|port-forward|proxy|"
          "debug|wait|diff|kustomize|certificate|attach|autoscale|version|cluster-info|plugin|ctx|ns|new-app|"
          "new-project|login|logout|project|adm|start-build|process|policy|tag|import-image|rsh|rsync|whoami|status")
# k and oc are also everyday words and variable names (`for k, v in d.items()`, 2026-11-26: 28 wrong refusals): they count
# only when a kubectl verb follows, options allowed in between. The other tool names count as they are.
CLUSTER_WORD = re.compile(r"(?i)(?<![\w.$/-])(?:/[\w./-]*/)?(?:(?:kubectl|kubecolor|helm|helmfile|flux|argocd|istioctl|kubectx)"
                          r"(?:-[\w-]+)?(?![\w.-])|(?:k|oc)(?=\s+(?:-[\w-]+(?:[= ][^\s;|&]+)?\s+)*(?:" + KVERBS + r")(?![\w-])))")
# A program run by an interpreter (python, node, perl…) reaches a cluster only through a process it starts.
SPAWN = re.compile(r"subprocess|\bos\.(?:system|popen|exec\w*|spawn\w*)|\bpty\.spawn|\bcommands\.get|child_process|"
                   r"\bexec(?:Sync|File|FileSync)?\s*\(|\bspawn(?:Sync)?\s*\(|\bsystem\s*\(|\bqx\s*[({/|\[]|%x[({\[]|"
                   r"IO\.popen|Open3|\bpopen\s*\(|shell_exec|passthru|proc_open|Deno\.(?:run|Command)|Bun\.(?:spawn|\$)|"
                   r"do shell script|Start-Process|Invoke-Expression|\bsh\.[A-Za-z_]|plumbum|\bexecv")
TOOL_LIT = re.compile(r"([\"'`])\s*(?:/[\w./-]*/)?(kubectl|kubecolor|oc|helm|helmfile|flux|argocd|istioctl|kubectx|k)"
                      r"(?:(?=\1)|\s)")
FUNC_DEF = re.compile(r"(?:^|(?<=[\s;&|(]))(?:function\s+([A-Za-z_][\w.-]*)\s*(?:\(\s*\))?|([A-Za-z_][\w.-]*)\s*\(\s*\))\s*\{")
# Options that take a value as the next word, per tool family (to find the verb behind them).
KUBE_VAL = {"-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--server", "-s", "--token", "--as",
            "--as-group", "--as-uid", "--user", "--username", "--password", "--request-timeout", "-v", "--v",
            "--cache-dir", "--certificate-authority", "--client-certificate", "--client-key", "--tls-server-name",
            "--profile", "--profile-output", "--log-file", "--log-dir", "--vmodule", "--log-backtrace-at",
            "--stderrthreshold", "-l", "--selector", "-f", "--filename", "-o", "--output", "-c", "--container",
            "--field-selector", "-p", "--patch", "-k", "--kustomize", "--type", "--image", "--replicas", "--timeout",
            "--for", "--sort-by", "--since", "--tail", "--template", "-L", "--label-columns", "--chunk-size",
            "--grace-period", "--overrides", "--address", "--from-file", "--from-literal", "--env-file",
            "--field-manager", "--subresource", "--raw", "--resource-version", "--max-log-requests", "--since-time",
            "--limit-bytes", "--pod-running-timeout", "--prefix", "--selector-file", "--warnings-as-errors"}
HELM_VAL = {"--kube-context", "--kubeconfig", "-n", "--namespace", "--burst-limit", "--qps", "--kube-apiserver",
            "--kube-token", "--kube-as-user", "--kube-as-group", "--kube-ca-file", "--kube-tls-server-name",
            "--registry-config", "--repository-cache", "--repository-config", "--content-cache", "-f", "--values",
            "--set", "--set-string", "--set-file", "--set-json", "--set-literal", "--version", "--timeout", "-o",
            "--output", "--post-renderer", "--post-renderer-args", "--description", "--repo", "--username",
            "--password", "--max", "--revision", "-e", "--environment", "--file", "-l", "--selector",
            "--state-values-set", "--state-values-file", "-b", "--helm-binary", "--args", "--chart", "-c"}
FLUX_VAL = {"--context", "--kubeconfig", "-n", "--namespace", "--timeout", "--cache-dir", "--server", "--token",
            "--as", "--user", "--cluster", "--kube-api-qps", "--kube-api-burst", "--path", "--source", "--interval",
            "--level", "--kind", "--since", "--tail", "-l", "--label-selector", "--certificate-authority"}
ARGO_VAL = {"--server", "--auth-token", "--config", "--argocd-context", "--kube-context", "--context",
            "--grpc-web-root-path", "--header", "-H", "--port-forward-namespace", "--loglevel", "--logformat",
            "--repo", "--path", "--dest-server", "--dest-namespace", "--dest-name", "--revision", "--project",
            "--kind", "--group", "--resource-name", "-o", "--output", "--app-namespace", "-N", "--namespace", "-l",
            "--selector", "--http-retry-max", "--redis", "--repo-server", "--client-crt", "--client-crt-key"}
ISTIO_VAL = {"--context", "--kubeconfig", "-c", "-n", "--namespace", "-i", "--istioNamespace", "-f", "--filename",
             "-r", "--revision", "--set", "-o", "--output", "--vklog", "-s", "--selector"}
ELSEWHERE = {"--cluster", "--server", "-s", "--token", "--as", "--as-group", "--as-uid", "--user", "--username",
             "--password", "--kube-apiserver", "--kube-token", "--kube-as-user", "--kube-as-group"}
NAME_OPTS = {"--server", "--cluster", "--kube-apiserver", "--argocd-context", "--config", "--dest-server", "-s"}

KUBE_READ = {"get", "describe", "logs", "log", "top", "events", "explain", "api-resources", "api-versions",
             "version", "cluster-info", "diff", "wait", "completion", "options", "kustomize", "help",
             "whoami", "status", "projects"}  # the last three: oc
KUBE_READ_PLUGINS = {"neat", "tree", "who-can", "access-matrix", "images", "view-allocations", "resource-capacity",
                     "df-pv", "get-all", "lineage", "stern", "tail", "view-secret", "view-utilization", "krew",
                     "oidc-login", "rbac-tool", "score", "deprecations", "outdated", "np-viewer", "ns"}
HELM_READ = {"list", "ls", "status", "get", "history", "hist", "template", "show", "inspect", "search", "repo",
             "diff", "lint", "version", "env", "dependency", "dep", "dependencies", "plugin", "verify",
             "completion", "pull", "fetch", "package", "create", "help", "registry", "unittest"}
HELMFILE_READ = {"list", "diff", "template", "lint", "build", "deps", "repos", "show-dag", "version",
                 "write-values", "fetch", "cache", "status", "init", "help", "print-env"}
FLUX_READ = {"get", "diff", "check", "logs", "stats", "tree", "events", "export", "version", "trace",
             "completion", "build", "debug", "pull", "help", "envsubst"}
ARGO_GROUPS = {"app", "proj", "cluster", "repo", "appset", "account", "cert", "gpg", "repocreds", "projectwindows"}
ARGO_READ_SUB = {"get", "list", "diff", "history", "manifests", "resources", "logs", "wait", "links", "can-i",
                 "get-user-info", "list-resources"}
ISTIO_READ = {"analyze", "proxy-status", "ps", "proxy-config", "pc", "version", "verify-install", "validate",
              "kube-inject", "bug-report", "help", "completion", "describe", "precheck"}


class State:
    def __init__(self, cwd):
        self.kubeconfig = None   # KUBECONFIG exported earlier in the call
        self.helm_ctx = None     # HELM_KUBECONTEXT exported earlier in the call
        self.switched = []       # contexts switched to earlier in the call
        self.unknown = False     # something earlier made the target unknowable (source, login, set-cluster)
        self.cwd = cwd           # None = unknown (cd to something we cannot name)
        self.written = {}        # files written earlier in the call: path -> text
        self.loops = {}          # for-loop variables: name -> values

    def copy(self):
        s = State(self.cwd)
        s.kubeconfig, s.helm_ctx, s.switched = self.kubeconfig, self.helm_ctx, list(self.switched)
        s.unknown, s.written, s.loops = self.unknown, self.written, dict(self.loops)
        return s


def _clean(v: str) -> str:
    v = v.strip().strip("\"'")
    home = os.path.expanduser("~")
    for pre in ("~", "${HOME}", "$HOME"):
        if v.startswith(pre):
            return home + v[len(pre):]
    return v


def resolve(cmd: str) -> str:
    """Replace $N / ${N} by a literal assigned once to N in the same command."""
    out = cmd
    pat = re.compile(r"(?:^|[\s;&|(])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(\"[^\"`]*\"|'[^']*'|[^\s;|&\"'()`]+)")
    for m in pat.finditer(cmd):
        n, v = m.group(1), m.group(2)
        if n in ("KUBECONFIG", "HELM_KUBECONTEXT"):
            continue
        raw = v.strip("\"'")
        if "$(" in raw or "`" in raw or re.sub(r"^\$\{?HOME\}?", "", raw).count("$"):
            continue
        if len(re.findall(rf"(?:^|[^A-Za-z0-9_]){n}=", cmd)) != 1:
            continue
        if re.search(rf"\bfor\s+{n}\s|\bread\b[^;|&]*\s{n}(?:[\s;|&]|$)", cmd):
            continue
        lit = _clean(v)
        out = re.sub(rf"\$\{{{n}\}}", lambda _m: lit, out)
        out = re.sub(rf"\${n}(?![A-Za-z0-9_])", lambda _m: lit, out)
    return out


# --- real heredocs only: the same lines in guard_bash, guard_wait and guard_zone (test/guard-heredoc.test.mjs) ---
_NOT_HD = "\ue002"
_HD_STOP = re.compile(r"""[\\'"`()#<\n]""")
_HD_WORD = re.compile(r"<<(-?)[ \t]*(?:(['\"])([^'\"\n]+)\2|\\?([A-Za-z_][\w.-]*))")


def closes_heredoc(line: str, word: str) -> bool:
    return line.strip() == word or line.strip().startswith(word + ")")  # `EOF)` closes a $( … ) too


def real_heredocs(cmd: str) -> str:
    """The command, same length, where a `<<` that opens no heredoc is masked: in quotes, in a comment, in
    `$((1 << n))`, a `<<<`, or with no end line. Read as one, it made every following line disappear."""
    if "<<" not in cmd:
        return cmd
    out, ctx, pending, never, i, n, esc = list(cmd), [], [], set(), 0, len(cmd), -1
    lines = {part.strip() for part in cmd.split("\n")}
    lines |= {part.partition(")")[0] for part in lines}  # what could close one

    def mask(a: int, b: int) -> None:
        for k in range(a, b):
            if out[k] == "<":
                out[k] = _NOT_HD
    while i < n:
        m = _HD_STOP.search(cmd, i)
        if not m:
            break
        i, ch, top = m.start(), m[0], ctx[-1] if ctx else ""
        if ch == "\\" and top != "'":
            i = esc = i + 2
            continue
        if ch == "\n" and pending:
            i += 1
            for at, word in pending:
                j, end = i, None
                while j < n and end is None and word in lines and word not in never:
                    stop = cmd.find("\n", j)
                    stop = n if stop < 0 else stop
                    if closes_heredoc(cmd[j:stop], word):
                        end = stop if cmd[j:stop].strip() == word else j + cmd[j:stop].index(word) + len(word)
                    j = stop + 1
                if end is None:
                    never.add(word)  # nor further down: looked for once
                    mask(at, at + 2)
                else:
                    i = end
            pending = []
            continue
        run = re.match(r"<+", cmd[i:i + 4])[0] if ch == "<" else ""
        if top == "'":
            if ch == "'":
                ctx.pop()
        elif ch == "(" and (not top or top != '"' or cmd[i - 1:i] == "$" and i != esc):
            double = cmd[i:i + 2] == "((" and (i == 0 or cmd[i - 1] in "$ ;\n")
            ctx.append("((" if double else "(")
            i += double
        elif ch == "`":
            ctx.pop() if top == "`" else ctx.append("`")
        elif ch == '"':
            ctx.pop() if top == '"' else ctx.append('"')
        elif top == '"':
            pass
        elif ch == "'":
            ctx.append("'")
        elif ch == ")" and top in ("(", "(("):
            i += top == "((" and cmd[i:i + 2] == "))"
            ctx.pop()
        elif ch == "#" and top != "((" and (i == 0 or cmd[i - 1] in " \t\n;&|("):
            stop = cmd.find("\n", i)
            stop = n if stop < 0 else stop
            mask(i, stop)
            i = stop
            continue
        elif len(run) == 2 and top != "((":
            w = _HD_WORD.match(cmd, i)
            if w:
                pending.append((i, w[3] or w[4]))
                i = w.end()
                continue
        if len(run) > 1:
            mask(i, i + len(run))
        i += max(1, len(run))
    for at, _ in pending:
        mask(at, at + 2)
    return "".join(out)


_ANSI_C = re.compile(r"""\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\$'(?:\\[\s\S]|[^'\\])*'""")


def plain_quotes(cmd: str) -> str:
    """`$'it\\'s'` without its escaped quote, which the readers below would take for the closing one."""
    if "$'" not in cmd or "\\'" not in cmd:
        return cmd
    return _ANSI_C.sub(lambda m: re.sub(r"\\[\s\S]", lambda e: "__" if e[0] == "\\'" else e[0], m[0]) if m[0][0] == "$" else m[0], cmd)
# --- end of the heredoc lines ---


HEREDOC = re.compile(r"(?<!<)<<(-?)\s*\\?(['\"]?)([A-Za-z_][\w.-]*)\2")


def cut_heredocs(text: str, bodies: list) -> str:
    """Heredoc bodies are data until proven run: take them out, leave a marker."""
    lines, out, i = real_heredocs(text).split("\n"), [], 0
    while i < len(lines):
        line, pending = lines[i], []

        def mark(m):
            pending.append((m.group(1) == "-", m.group(3)))
            bodies.append("")
            return f" __ZONE_HEREDOC_{len(bodies) - 1}__ "
        first = len(bodies)
        out.append(HEREDOC.sub(mark, line))
        i += 1
        for k, (strip_tabs, word) in enumerate(pending):
            body = []
            while i < len(lines):
                cand = lines[i].lstrip("\t") if strip_tabs else lines[i]
                i += 1
                if cand.strip() == word or cand.strip() == word + ")" or cand.strip().startswith(word + ")"):
                    if cand.strip() != word:
                        out.append(cand.strip()[len(word):])  # `EOF)` closes a $(…) too
                    break
                body.append(lines[i - 1])
            bodies[first + k] = "\n".join(body).replace(_NOT_HD, "<")
    return "\n".join(out).replace(_NOT_HD, "<")


def _balanced(s: str, i: int) -> int:
    depth, q = 1, None
    while i < len(s):
        ch = s[i]
        if q:
            if ch == "\\" and q == '"':
                i += 1
            elif ch == q:
                q = None
        elif ch in "\"'":
            q = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    return len(s)


def lex(s: str):
    """Words and operators, shell-like. Returns (items, subs): items are ('w', text) or ('op', op);
    subs are the texts of $(…), `…`, <(…) and >(…)."""
    items, subs, w, has, i = [], [], "", False, 0

    def end():
        nonlocal w, has
        if has:
            items.append(("w", w))
        w, has = "", False
    while i < len(s):
        ch = s[i]
        if ch in " \t\r":
            end()
        elif ch in "\n;()":
            end()
            items.append(("op", ";" if ch == "\n" else ch))
        elif ch == "&":
            if s.startswith("&&", i):
                end(); items.append(("op", "&&")); i += 1
            elif has and w.endswith((">", "<")):
                w += ch
            else:
                end(); items.append(("op", "&"))
        elif ch == "|":
            end()
            if s.startswith("||", i):
                items.append(("op", "||")); i += 1
            else:
                items.append(("op", "|"))
                if s.startswith("|&", i):
                    i += 1
        elif ch == "#" and not has:
            while i < len(s) and s[i] != "\n":
                i += 1
            continue
        elif ch == "\\":
            if i + 1 < len(s):
                w += s[i + 1]; has = True
            i += 2
            continue
        elif ch == "'" or (ch == "$" and s.startswith("$'", i)):
            j0 = i + (2 if ch == "$" else 1)
            j = s.find("'", j0)
            j = len(s) if j < 0 else j
            w += s[j0:j]; has = True
            i = j + 1
            continue
        elif ch == '"':
            j = i + 1
            while j < len(s) and s[j] != '"':
                if s[j] == "\\":
                    w += s[j + 1:j + 2]; j += 2
                    continue
                if s.startswith("$(", j):
                    k = _balanced(s, j + 2)
                    subs.append(s[j + 2:k - 1]); w += s[j:k]; j = k
                    continue
                if s[j] == "`":
                    k = s.find("`", j + 1)
                    k = len(s) if k < 0 else k
                    subs.append(s[j + 1:k]); w += s[j:k + 1]; j = k + 1
                    continue
                w += s[j]; j += 1
            has = True
            i = j + 1
            continue
        elif s.startswith("$(", i) or s.startswith("<(", i) or s.startswith(">(", i):
            k = _balanced(s, i + 2)
            subs.append(s[i + 2:k - 1]); w += s[i:k]; has = True
            i = k
            continue
        elif ch == "`":
            k = s.find("`", i + 1)
            k = len(s) if k < 0 else k
            subs.append(s[i + 1:k]); w += s[i:k + 1]; has = True
            i = k + 1
            continue
        else:
            w += ch; has = True
        i += 1
    end()
    return items, subs


def words_of(text: str) -> list:
    return [v for k, v in lex(text)[0] if k == "w"]


ASSIGN = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", re.S)
KEYWORDS = {"do", "then", "else", "elif", "if", "while", "until", "!", "{", "}", "done", "fi", "esac", "in"}
WRAPPERS = {"nice", "nohup", "time", "exec", "stdbuf", "watch", "timeout", "xargs", "caffeinate", "ionice",
            "chronic", "unbuffer", "setsid", "flock", "doas", "sudo", "command", "builtin", "env", "gtimeout"}
WRAP_TAKES = {"nice": {"-n"}, "watch": {"-n", "--interval", "-d"}, "exec": {"-a"},
              "xargs": {"-n", "-I", "-L", "-P", "-d", "-E", "-s", "-a", "-J", "-R", "-S"},
              "stdbuf": {"-i", "-o", "-e"}, "timeout": {"-s", "-k", "--signal", "--kill-after"},
              "gtimeout": {"-s", "-k", "--signal", "--kill-after"}, "ionice": {"-c", "-n", "-p"},
              "flock": {"-w", "-E"}, "sudo": {"-u", "-g", "-h", "-p", "-C", "-U", "-r", "-t", "-D"},
              "doas": {"-u", "-C"}}


def unwrap(words: list) -> tuple:
    """Strip shell keywords, assignments and wrappers. Returns (the real command words, assignments)."""
    env, w = {}, list(words)
    while w:
        if w[0] in KEYWORDS:
            w = w[1:]
            continue
        m = ASSIGN.match(w[0])
        if m:
            env[m.group(1)] = m.group(2)
            w = w[1:]
            continue
        b = os.path.basename(w[0]).lower()
        if b not in WRAPPERS:
            break
        if b == "env":
            w = w[1:]
            while w and (w[0].startswith("-") or ASSIGN.match(w[0])):
                if w[0] in ("-S", "--split-string") and len(w) > 1:
                    w = words_of(w[1]) + w[2:]
                    break
                if w[0].startswith("-S") and len(w[0]) > 2:
                    w = words_of(w[0][2:]) + w[1:]
                    break
                if w[0] in ("-u", "-C", "--unset", "--chdir"):
                    w = w[2:]
                    continue
                m = ASSIGN.match(w[0])
                if m:
                    env[m.group(1)] = m.group(2)
                w = w[1:]
            continue
        if b in ("command", "builtin"):
            if len(w) > 1 and w[1] in ("-v", "-V"):
                return [], env
            w = [x for x in w[1:] if x != "-p"]
            continue
        takes = WRAP_TAKES.get(b, set())
        w = w[1:]
        while w and w[0].startswith("-") and w[0] != "--":
            w = w[2:] if w[0] in takes else w[1:]
        if w and w[0] == "--":
            w = w[1:]
        if b in ("timeout", "gtimeout") and w:
            w = w[1:]  # the duration
        if b == "flock" and w:
            w = w[1:]  # the lock file
    return w, env


def _opts(words: list, valued: set) -> tuple:
    """Positionals before `--`, and every option seen (values kept; last wins when read)."""
    pos, o, i = [], {}, 0
    while i < len(words):
        x = words[i]
        if x == "--":
            break
        if x.startswith("--") and "=" in x:
            k, v = x.split("=", 1)
            o.setdefault(k, []).append(v)
        elif x in valued:
            o.setdefault(x, []).append(words[i + 1] if i + 1 < len(words) else "")
            i += 1
        elif re.fullmatch(r"-[A-Za-z]\S+", x) and x[:2] in valued:  # -nfoo, -v6
            o.setdefault(x[:2], []).append(x[2:])
        elif x.startswith("-") and x != "-":
            o.setdefault(x, []).append(None)
        else:
            pos.append(x)
        i += 1
    return pos, o


def _dry(o: dict) -> bool:
    vals = o.get("--dry-run")
    return vals is not None and all(v is None or v in ("client", "server", "true") for v in vals)


def _help(o: dict) -> bool:
    return "-h" in o or "--help" in o


def _static(v: str) -> list:
    """A context value built at run time from a literal ($(echo x), `printf x`): the literal; else []."""
    m = re.fullmatch(r"\$\((?:echo|printf)\s+['\"]?([\w.@:/-]+)['\"]?\)|`(?:echo|printf)\s+['\"]?([\w.@:/-]+)['\"]?`", v.strip())
    return [m.group(1) or m.group(2)] if m else []


def _candidates(text: str) -> tuple:
    """Context names and kubeconfig files written anywhere in a text (an opaque runner's best guess)."""
    ctx = re.findall(r"--(?:kube-)?context[= ]+[\"']?([^\s\"';|&)`]+)", text)
    ctx += re.findall(r"HELM_KUBECONTEXT=[\"']?([^\s\"';|&)`]+)", text)
    ctx += re.findall(r"\b(?:use-context|use|ctx|kubectx)\s+[\"']?([^\s\"';|&)`-][^\s\"';|&)`]*)", text)
    kc = re.findall(r"(?:--kubeconfig[= ]+|KUBECONFIG=)[\"']?([^\s\"';|&)`]+)", text)
    return ctx, kc


class Reader:
    def __init__(self, call: str, cwd: str):
        self.call = call
        self.funcs = {}    # shell functions defined in the call: name -> body
        self.found = []    # (kind, spec): kind "change" | "pf"
        self.bodies = []
        self.cwd0 = cwd

    # ── specs ──
    def change(self, state, kind="change", contexts=(), kubeconfigs=(), names=(), unknown=False, current=True):
        if "\0given" in names:  # an unreadable --context: unknown, and NOT the current context
            names = [n for n in names if n != "\0given"]
            unknown, current = True, False
        self.found.append((kind, {
            "contexts": [c for c in contexts if c], "kubeconfigs": [k for k in kubeconfigs if k],
            "names": [n for n in names if n], "switched": list(state.switched),
            "unknown": unknown or state.unknown, "cwd": state.cwd, "current": current,
        }))

    def opaque(self, state, text):
        """Cannot be opened: a change to an unknown cluster; contexts named in the text count too."""
        ctx, kc = _candidates(text)
        self.change(state, contexts=ctx, kubeconfigs=kc, unknown=True)

    def _ctxval(self, v, state):
        """A --context value: literal, loop variable, static $(echo …), or unknown."""
        v = re.split(r"[<>]", _clean(v))[0]
        refs = re.findall(r"\$\{?([A-Za-z_]\w*)\}?", v)
        if refs and len(set(refs)) == 1 and refs[0] in state.loops and "$(" not in v and "`" not in v:
            n = refs[0]  # kind-$c over `for c in a b`: kind-a, kind-b
            return [re.sub(r"\$\{?" + n + r"\}?(?![\w])", lambda _m, x=x: x, v) for x in state.loops[n]], False
        st = _static(v)
        if st:
            return st, False
        if "$" in v or "`" in v:
            return [], True
        return [v], False

    def _path(self, p, state):
        p = _clean(p)
        if os.path.isabs(p):
            return p
        return None if state.cwd is None else os.path.normpath(os.path.join(state.cwd, p))

    # ── reading ──
    def text(self, text, state, remote=False, depth=0):
        if depth > 8:
            self.opaque(state, text)
            return
        text = cut_heredocs(text, self.bodies)
        text = self.cut_functions(text)
        items, subs = lex(text)
        for sub in subs:
            self.text(sub, state.copy(), remote, depth + 1)
        segs, cur, op = [], [], None
        for kind, val in items:
            if kind == "op":
                segs.append((op, cur))
                cur, op = [], val
            else:
                cur.append(val)
        segs.append((op, cur))
        prev = []
        for op, words in segs:
            prev = self.segment(words, op, prev, state, remote, depth)

    def cut_functions(self, text):
        """`f() { …; }` / `function f { …; }`: keep the body for when f is called, read nothing at definition."""
        out, i = [], 0
        while True:
            m = FUNC_DEF.search(text, i)
            if not m:
                out.append(text[i:])
                return "".join(out)
            j, depth, q = m.end(), 1, None
            while j < len(text) and depth:
                ch = text[j]
                if q:
                    if ch == "\\" and q == '"':
                        j += 1
                    elif ch == q:
                        q = None
                elif ch in "\"'":
                    q = ch
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                j += 1
            self.funcs[m.group(1) or m.group(2)] = text[m.end():j - 1]
            out.append(text[i:m.start()] + " ; ")
            i = j

    def call_function(self, name, args, state, remote, depth):
        q = " ".join("'" + a.replace("'", "'\\''") + "'" for a in args)
        body = re.sub(r'"\$[@*]"|\$[@*]|"\$\{[@*]\}"|\$\{[@*]\}', lambda _m: q, self.funcs[name])
        for n in range(9, 0, -1):
            v = "'" + args[n - 1].replace("'", "'\\''") + "'" if n <= len(args) else "''"
            body = re.sub(r'"\$\{?%d\}?"|\$\{?%d\}?' % (n, n), lambda _m, v=v: v, body)
        self.text(body, state, remote, depth + 1)

    def interp(self, code, state, depth):
        """Code run by python/node/perl…: a cluster tool counts only in a process it starts. Each command it starts
        is read like a shell command (a read passes); a change gets an unknown target too (the program's own
        environment is not known). A tool name we cannot follow: unknown cluster."""
        hits = list(TOOL_LIT.finditer(code))
        if not hits or not (SPAWN.search(code) or any(h.group(1) == "`" for h in hits)):
            return
        for h in hits:
            quote, tool = h.group(1), h.group(2)
            end = code.find(quote, h.end() - (0 if code[h.end() - 1:h.end()] != quote else 1))
            words = None
            if code[h.end() - 1:h.end()].isspace():  # "kubectl get pods …": one shell command in a string
                body = code[h.start() + 1:end if end >= 0 else len(code)]
                words = words_of(re.sub(r"\{[^{}]*\}|#\{[^{}]*\}|\$\{[^{}]*\}", "$__X", body))
                cmdtext = body
            else:  # ["kubectl", "get", …]: the next elements of the list
                words, j = [tool], (end + 1 if end >= 0 else len(code))
                while True:
                    m2 = re.match(r"\s*,\s*", code[j:])
                    if not m2:
                        break
                    j += m2.end()
                    m3 = re.match(r"([\"'])((?:\\.|(?!\1).)*)\1", code[j:])
                    if m3:
                        words.append(m3.group(2)); j += m3.end()
                        continue
                    m4 = re.match(r"[^,\])]+", code[j:])
                    if not m4:
                        break
                    words.append("$__X"); j += m4.end()
                cmdtext = None
                if len(words) == 1:
                    if tool in ("k", "oc"):
                        continue  # a lone 'k' / 'oc' string is a dict key or a word, not a command
                    self.opaque(state, code)
                    continue
            sub = Reader(self.call, self.cwd0)
            sub.funcs = dict(self.funcs)
            if cmdtext is not None:
                sub.text(cmdtext, state.copy(), False, depth + 1)
            else:
                sub.segment(words, None, [], state.copy(), False, depth + 1)
            for kind, spec in sub.found:
                spec["unknown"] = True
                self.found.append((kind, spec))

    def heredocs_in(self, ws):
        out = []
        for x in ws:
            m = re.fullmatch(r"__ZONE_HEREDOC_(\d+)__", x)
            if m and int(m.group(1)) < len(self.bodies):
                out.append(self.bodies[int(m.group(1))])
        return out

    def run_file(self, path, state, depth, shared=False):
        """A script run by the call: written earlier in it, or read from disk; else opaque if the call names a
        cluster tool."""
        p = self._path(path, state)
        if p is not None and p in state.written:
            self.text(state.written[p], state if shared else state.copy(), False, depth + 1)
            return
        if p is not None and os.path.isfile(p):
            try:
                with open(p, "rb") as f:
                    data = f.read(262145)
            except OSError:
                data = None
            if data is not None and len(data) <= 262144 and b"\0" not in data:
                t = data.decode("utf-8", "replace")
                first = t.split("\n", 1)[0]
                if first.startswith("#!") and not re.search(r"\b(?:ba|z|da|k|mk|a)?sh\b", first):
                    self.interp(t, state, depth)  # a python/perl… script: the cluster commands it starts
                    return
                self.text(t, state if shared else state.copy(), False, depth + 1)
                return
            if CLUSTER_WORD.search(self.call):
                self.opaque(state, self.call)
            return
        # Not written in the call and not on disk: it will fail by itself.

    def is_wait(self, path, state):
        """Our cost-controls/wait.sh, which only re-runs "$@": then its command is what counts."""
        p = self._path(path, state)
        if p is None or not os.path.isfile(p):
            return False
        try:
            with open(p, encoding="utf-8", errors="replace") as f:
                t = f.read(8192)
        except OSError:
            return False
        return "wait.sh <max-seconds>" in t and 'out="$("$@" 2>&1)"' in t and not CLUSTER_WORD.search(t)

    def segment(self, words, op, prev, state, remote, depth):
        payload = []
        if not words:
            return payload
        # for x in a b c; do …   (the loop body is the next segments)
        if words[0] == "for" and len(words) >= 3 and words[2] == "in":
            state.loops[words[1]] = [_clean(x) for x in words[3:] if x not in ("do",)]
            return payload
        if words[0] in ("export", "unset", "declare", "typeset", "local", "readonly"):
            for x in words[1:]:
                m = ASSIGN.match(x)
                if words[0] != "unset" and m and m.group(1) == "KUBECONFIG":
                    state.kubeconfig = _clean(m.group(2))
                if words[0] != "unset" and m and m.group(1) == "HELM_KUBECONTEXT":
                    state.helm_ctx = _clean(m.group(2))
                if words[0] == "unset" and x == "KUBECONFIG":
                    state.kubeconfig = None
            return payload
        # Files written by this segment (> f, >> f, tee f): what a later `bash f` would run.
        outs = []
        for j, x in enumerate(words):
            m = re.fullmatch(r"\d?>>?(?!&)(.*)", x)
            if m:
                tgt = m.group(1) or (words[j + 1] if j + 1 < len(words) else "")
                if tgt and not tgt.startswith("&"):
                    outs.append(tgt)
        words = [x for j, x in enumerate(words)
                 if not re.fullmatch(r"\d?>>?(?!&).*|\d?<(?!<).*|&>.*", x)
                 and not (j > 0 and re.fullmatch(r"\d?>>?|\d?<|&>", words[j - 1]))]
        cmd, env = unwrap(words)
        if not cmd:
            if "KUBECONFIG" in env:
                state.kubeconfig = _clean(env["KUBECONFIG"])
            if "HELM_KUBECONTEXT" in env:
                state.helm_ctx = _clean(env["HELM_KUBECONTEXT"])
            return payload
        if re.search(r"\s", cmd[0]):  # a quoted command string (watch "…", xargs "…"): the shell runs it
            self.text(" ".join(cmd), state.copy(), remote, depth + 1)
            return payload
        b = os.path.basename(cmd[0]).lower()
        args = cmd[1:]
        if b in ("echo", "printf"):
            a2 = list(args)
            while a2 and re.fullmatch(r"-[neE]+|--", a2[0]):
                a2 = a2[1:]  # echo's own options only: the text keeps its --context
            payload = [" ".join(a2)]
        elif b == "cat":
            payload = self.heredocs_in(args)
        if outs:
            body = "\n".join(payload) if b in ("echo", "printf", "cat") else ""
            if b == "tee":
                body = "\n".join(prev)
            for t in outs:
                p = self._path(t, state)
                if p is not None:
                    state.written[p] = body
        if b == "tee":
            for t in args:
                if not t.startswith("-"):
                    p = self._path(t, state)
                    if p is not None:
                        state.written[p] = "\n".join(prev)
            return prev
        if b in ("cd", "pushd"):
            tgt = next((x for x in args if not x.startswith("-")), "~")
            tgt = _clean(tgt)
            state.cwd = None if ("$" in tgt or "`" in tgt or state.cwd is None and not os.path.isabs(tgt)) else \
                os.path.normpath(os.path.join(state.cwd or "/", tgt))
            return payload
        if cmd[0].startswith("$") or cmd[0].startswith("`"):
            if CLUSTER_WORD.search(self.call):  # $cmd built at run time: opaque
                self.opaque(state, self.call)
            return payload
        if b in SHELLS:
            ran = False
            for j, x in enumerate(args):
                if re.fullmatch(r"-[A-Za-z]*c[A-Za-z]*", x):
                    rest = [y for y in args[j + 1:] if y != "--"]
                    self.text(rest[0] if rest else "", state.copy(), remote, depth + 1)
                    ran = True
                    break
                if x == "<<<" and j + 1 < len(args):
                    self.text(args[j + 1], state.copy(), remote, depth + 1); ran = True
                elif x.startswith("<<<") and len(x) > 3:
                    self.text(x[3:], state.copy(), remote, depth + 1); ran = True
            for body in self.heredocs_in(args):
                self.text(body, state.copy(), remote, depth + 1); ran = True
            if op == "|":
                for t in prev:
                    self.text(t, state.copy(), remote, depth + 1)
                ran = ran or bool(prev)
                if not prev and CLUSTER_WORD.search(self.call):
                    self.opaque(state, self.call)  # … | bash fed by something we cannot read
                    ran = True
            if not ran:
                script = next((x for x in args if not x.startswith("-") and not x.startswith("<<<")), None)
                if script and os.path.basename(script) == "wait.sh" and self.is_wait(script, state):
                    self.segment(args[args.index(script):], None, [], state, remote, depth)
                elif script:
                    self.run_file(script, state, depth)
            return payload
        if b in ("source", "."):
            if args:
                self.run_file(args[0], state, depth, shared=True)
            state.unknown = True  # whatever it set, the target is no longer known for sure
            return payload
        if b == "eval":
            self.text(" ".join(args), state.copy(), remote, depth + 1)
            return payload
        if b in INTERP:
            code = None
            for j, x in enumerate(args):
                if x in ("-c", "-e", "-E", "--eval", "-p", "-r") and j + 1 < len(args):
                    code = args[j + 1]
                    break
            fed = self.heredocs_in(args) + [x[3:] if x.startswith("<<<") else args[j + 1] for j, x in enumerate(args)
                                            if (x == "<<<" and j + 1 < len(args)) or (x.startswith("<<<") and len(x) > 3)]
            if op == "|":
                fed += prev
            for t in fed:  # python3 - <<'EOF' … EOF, python3 <<< "…", … | python3 (2026-11-26: a heredoc was never read)
                self.interp(t, state, depth)
            if code is not None:
                self.interp(code, state, depth)
            elif fed:
                pass
            else:
                script = next((x for x in args if not x.startswith("-")), None)
                if script:
                    p = self._path(script, state)
                    t = state.written.get(p) if p else None
                    if t is None and p and os.path.isfile(p):
                        try:
                            with open(p, encoding="utf-8", errors="replace") as f:
                                t = f.read(262144)
                        except OSError:
                            t = None
                    if t is not None:
                        self.interp(t, state, depth)
            return payload
        if b == "su":
            for j, x in enumerate(args):
                if x in ("-c", "--command") and j + 1 < len(args):
                    self.text(args[j + 1], state.copy(), remote, depth + 1)
            return payload
        if b == "script":
            pos, j = [], 0
            while j < len(args):
                x = args[j]
                if x in ("-c", "--command") and j + 1 < len(args):
                    self.text(args[j + 1], state.copy(), remote, depth + 1)
                    return payload
                if x in ("-t", "-T", "-F", "-E", "-B", "-I", "-O", "-T"):
                    j += 2
                    continue
                if not x.startswith("-"):
                    pos = args[j:]
                    break
                j += 1
            if len(pos) > 1:
                self.segment(pos[1:], None, [], state, remote, depth + 1)
            return payload
        if b in ("find", "fd"):
            j = 0
            while j < len(args):
                if args[j] in ("-exec", "-execdir", "-ok", "-okdir", "-x", "--exec", "-X", "--exec-batch"):
                    inner = []
                    j += 1
                    while j < len(args) and args[j] not in (";", "+", "\\;"):
                        inner.append(args[j]); j += 1
                    self.segment(inner, None, [], state, remote, depth + 1)
                j += 1
            return payload
        if b == "parallel":
            j = 0
            while j < len(args) and args[j].startswith("-"):
                j += 2 if args[j] in ("-j", "--jobs", "-S", "--sshlogin", "--joblog", "-a", "--arg-file",
                                      "-n", "-N", "--delay", "--timeout", "--results") else 1
            inner = []
            while j < len(args) and args[j] not in (":::", "::::", ":::+"):
                inner.append(args[j]); j += 1
            if len(inner) == 1:
                self.text(inner[0], state.copy(), remote, depth + 1)
            else:
                self.segment(inner, None, [], state, remote, depth + 1)
            return payload
        if b == "ssh":
            rest, j = [], 0
            while j < len(args):
                if args[j] in ("-i", "-p", "-l", "-o", "-F", "-J", "-L", "-R", "-D", "-E", "-b", "-c", "-m", "-S",
                               "-W", "-w", "-O", "-Q"):
                    j += 2
                    continue
                if args[j].startswith("-"):
                    j += 1
                    continue
                rest = args[j + 1:]
                break
            for t in [" ".join(x for x in rest if not x.startswith("__ZONE_HEREDOC_"))] + self.heredocs_in(args):
                if t.strip():
                    self.text(t, State(None), True, depth + 1)
            return payload
        if b == "kubectx":
            pos = [x for x in args if not x.startswith("-")]
            if pos:
                state.switched.append(_clean(pos[0]))
            elif "-" in args:
                state.unknown = True
            return payload
        if b == "kubie":
            if len(args) > 1 and args[0] == "ctx":
                state.switched.append(_clean(args[1]))
            elif args and args[0] == "exec" and len(args) > 3:
                sub = State(state.cwd)
                sub.switched = [_clean(args[1])]
                self.segment(args[3:], None, [], sub, remote, depth + 1)
            return payload
        if b == "wait.sh" and self.is_wait(cmd[0], state):
            rest = list(args)
            for _ in range(2):
                if rest and re.fullmatch(r"\d+", rest[0]):
                    rest = rest[1:]
            if rest and rest[0] == "--":
                rest = rest[1:]
            if rest:
                self.segment(rest, None, [], state, remote, depth + 1)
            return payload
        if b in self.funcs:
            self.call_function(b, args, state, remote, depth)
            return payload
        if b in KUBE or re.fullmatch(r"(?:kubectl|oc)-[\w-]+", b):
            self.kube(b, args, env, state, remote)
        elif b == "helm":
            self.helm(args, env, state, remote)
        elif b == "helmfile":
            self.helmfile(args, env, state, remote)
        elif b == "flux":
            self.flux(args, env, state, remote)
        elif b == "argocd":
            self.argocd(args, env, state, remote)
        elif b == "istioctl":
            self.istio(args, env, state, remote)
        elif (cmd[0].startswith(("./", "../", "/", "~")) or b.endswith((".sh", ".bash", ".zsh"))) \
                and b not in CLUSTER_TOOLS:
            self.run_file(cmd[0], state, depth)
        return payload

    # ── per tool: read or change ──
    def _target(self, o, env, state, remote, ctx_keys=("--context",), kc_key="--kubeconfig", extra_ctx=()):
        ctxs, unknown = list(extra_ctx), False
        for k in ctx_keys:
            if o.get(k):
                vals, unk = self._ctxval(o[k][-1], state)
                ctxs += vals
                unknown = unknown or unk
        kcs, given = [], unknown  # a --context we cannot read still replaces the current context
        if not ctxs and not unknown:
            kc = (o.get(kc_key) or [None])[-1]
            if kc is None and env.get("KUBECONFIG"):
                kc = env["KUBECONFIG"]
            if kc is None:
                kc = state.kubeconfig
            if kc is not None:
                kcs = [kc]
        names = [_clean(v) for k in NAME_OPTS for v in (o.get(k) or []) if v]
        unknown = unknown or remote or any(k in o for k in ELSEWHERE)
        if given:
            names.append("\0given")
        return ctxs, kcs, names, unknown

    def kube(self, b, args, env, state, remote):
        pos, o = _opts(args, KUBE_VAL)
        if b not in KUBE:
            pos = [b.split("-", 1)[1]] + pos  # kubectl-foo = kubectl foo
        if _help(o) or not pos:
            return
        verb, sub = pos[0], (pos[1] if len(pos) > 1 else "")
        if verb == "config":
            if sub in ("use-context", "use") and len(pos) > 2:
                state.switched.append(_clean(pos[2]))
            elif sub == "set" and len(pos) > 3 and pos[2] == "current-context":
                state.switched.append(_clean(pos[3]))
            elif sub in ("set-context", "set-cluster", "set-credentials") and (
                    "--cluster" in o or "--user" in o or "--server" in o or sub != "set-context"):
                state.unknown = True
            return
        if verb == "ctx":
            if sub and not sub.startswith("-"):
                state.switched.append(_clean(sub))
            return
        if b == "oc" and verb == "login":
            state.unknown = True
            state.switched += [_clean(x) for x in pos[1:]] + [_clean(v) for v in (o.get("--server") or o.get("-s") or []) if v]
            return
        if b == "oc" and verb in ("project", "logout"):
            return
        if verb in KUBE_READ or verb in KUBE_READ_PLUGINS:
            return
        if verb == "auth" and sub in ("can-i", "whoami"):
            return
        if verb == "apply" and sub == "view-last-applied":
            return
        if verb == "rollout" and sub in ("status", "history"):
            return
        if b == "oc" and verb == "adm" and sub in ("top", "inspect", "must-gather"):
            return
        if verb in ("plugin",) and sub == "list":
            return
        kind = "pf" if verb in ("port-forward", "proxy") else "change"
        if kind == "change" and _dry(o):
            return
        ctxs, kcs, names, unknown = self._target(o, env, state, remote)
        self.change(state, kind, ctxs, kcs, names, unknown)

    def helm(self, args, env, state, remote):
        pos, o = _opts(args, HELM_VAL)
        if _help(o) or not pos:
            return
        verb = pos[0]
        if verb == "secrets" and len(pos) > 1:
            verb = pos[1]
        if verb in HELM_READ or _dry(o):
            return
        extra = [] if o.get("--kube-context") else [x for x in (env.get("HELM_KUBECONTEXT"), state.helm_ctx) if x]
        ctxs, kcs, names, unknown = self._target(o, env, state, remote, ctx_keys=("--kube-context",), extra_ctx=extra[:1])
        self.change(state, "change", ctxs, kcs, names, unknown)

    def helmfile(self, args, env, state, remote):
        pos, o = _opts(args, HELM_VAL)
        if _help(o) or not pos:
            return
        if pos[0] in HELMFILE_READ:
            return
        ctxs, kcs, names, unknown = self._target(o, env, state, remote, ctx_keys=("--kube-context",))
        names += [_clean(v) for k in ("-e", "--environment") for v in (o.get(k) or []) if v]
        # helmfile.yaml can set kubeContext per environment: without --kube-context the target is not known
        self.change(state, "change", ctxs, kcs, names, unknown or not ctxs)

    def flux(self, args, env, state, remote):
        pos, o = _opts(args, FLUX_VAL)
        if _help(o) or not pos or pos[0] in FLUX_READ:
            return
        if _dry(o):
            return
        ctxs, kcs, names, unknown = self._target(o, env, state, remote)
        self.change(state, "change", ctxs, kcs, names, unknown)

    def argocd(self, args, env, state, remote):
        pos, o = _opts(args, ARGO_VAL)
        if _help(o) or not pos:
            return
        verb, sub = pos[0], (pos[1] if len(pos) > 1 else "")
        if verb in ("version", "completion", "help", "logout"):
            return
        if verb in ARGO_GROUPS and sub in ARGO_READ_SUB:
            return
        if verb in ("login", "relogin") or (verb == "context" and sub):
            state.unknown = True
            state.switched += [_clean(x) for x in pos[1:2]]
            return
        if verb == "context":
            return
        ctxs, kcs, names, unknown = self._target(o, env, state, remote, ctx_keys=("--kube-context", "--context"))
        if verb == "cluster" and sub in ("rm", "remove", "add", "set", "rotate-auth"):
            names += [_clean(x) for x in pos[2:3]]
        # An argocd change goes through the Argo CD server, not a kube context: the target is never fully known.
        self.change(state, "change", ctxs, kcs, names, True)

    def istio(self, args, env, state, remote):
        pos, o = _opts(args, ISTIO_VAL)
        if _help(o) or not pos:
            return
        verb, sub = pos[0], (pos[1] if len(pos) > 1 else "")
        if verb in ISTIO_READ or (verb == "manifest" and sub in ("generate", "diff", "translate")):
            return
        if verb == "x" and sub in ISTIO_READ:
            return
        if verb == "dashboard":
            kind = "pf"
        else:
            kind = "change"
        o2 = dict(o)
        if o.get("-c") and not o.get("--kubeconfig"):
            o2["--kubeconfig"] = o["-c"]
        ctxs, kcs, names, unknown = self._target(o2, env, state, remote)
        self.change(state, kind, ctxs, kcs, names, unknown)


def current_context(kubeconfig, timeout_var):
    env = dict(os.environ)
    if kubeconfig is not None:
        if kubeconfig in ("-", "/dev/stdin", "/dev/fd/0") or kubeconfig.startswith("/dev/"):
            return ""
        env["KUBECONFIG"] = kubeconfig
    try:
        t = float(os.environ.get(timeout_var) or 5)
    except ValueError:
        t = 5.0
    try:
        r = subprocess.run(["kubectl", "config", "current-context"], capture_output=True, text=True, timeout=t,
                           env=env, stdin=subprocess.DEVNULL)
    except FileNotFoundError:
        raise ZoneError("kubectl is not on the hook's PATH, so the current context cannot be read")
    except subprocess.TimeoutExpired:
        raise ZoneError(f"kubectl did not give the current context within {t:g} s")
    except (OSError, subprocess.SubprocessError) as e:
        raise ZoneError(f"kubectl could not be run ({e.__class__.__name__})")
    return r.stdout.strip() if r.returncode == 0 else ""


def targets(spec, timeout_var):
    """The contexts (or names) one segment targets; UNKNOWN when it cannot be named."""
    out = [UNKNOWN] if spec.get("unknown") else []
    out += spec.get("names", [])
    if spec.get("contexts"):
        return out + spec["contexts"]
    if spec.get("kubeconfigs"):
        for kc in spec["kubeconfigs"]:
            files = [_clean(f) for f in kc.split(":") if f]
            for f in files or [kc]:
                if not os.path.isabs(f) and not f.startswith("/dev/"):
                    if spec.get("cwd") is None:
                        out.append(UNKNOWN)
                        continue
                    f = os.path.normpath(os.path.join(spec["cwd"], f))
                c = current_context(f, timeout_var)
                out.append(c or f"file-without-context:{f}")
        return out
    if spec.get("switched"):
        cur = current_context(None, timeout_var)
        return out + spec["switched"] + ([cur] if cur else [])
    if spec.get("current", True):
        cur = current_context(None, timeout_var)
        out += [cur] if cur else []
    return out


def matching(ctx, lists):
    """Every zone whose patterns match the context (case-insensitive, full name or the part after "@")."""
    tail = ctx.rsplit("@", 1)[-1]
    hits = []
    for name, pats in lists:
        for pat in pats:
            try:
                if re.search(pat, ctx, re.I) or re.search(pat, tail, re.I):
                    hits.append(name)
                    break
            except re.error:
                continue
    return hits


COARSE = re.compile(r"(?i)(^|[\s/;&|(`$'\"])(kubectl|k|kubecolor|oc|helm|helmfile|argocd|flux|istioctl)(-[\w-]+)?\s")
# ── END READER ──


def zone_of(ctx: str, z: dict) -> str:
    """The strictest zone whose patterns match; an unknown target is at least ask."""
    if ctx == UNKNOWN:
        return z["unknown"] if RANK[z["unknown"]] >= RANK["ask"] else "ask"
    hits = matching(ctx, [("deny", z["deny"]), ("ask", z["ask"]), ("allow", z["allow"])])
    return max(hits, key=lambda n: RANK[n]) if hits else z["unknown"]


def vote(ctx: str, z: dict) -> str | None:
    """One file's zone for a target. A file whose patterns do not name the context votes only when it sets
    `unknown` itself: a file that never mentions a cluster does not turn another file's allow into ask."""
    if ctx == UNKNOWN:
        return zone_of(ctx, z)
    hits = matching(ctx, [("deny", z["deny"]), ("ask", z["ask"]), ("allow", z["allow"])])
    if hits:
        return max(hits, key=lambda n: RANK[n])
    return z["unknown"] if z.get("explicit") else None


# --- the same lines in each guard (test/refusals.test.mjs compares them) ---
def journal(rule: str) -> None:
    """One line in the local git folder, for `mamori report`: when, which agent, which rule. Never the
    command, never a path. Whatever happens here, the decision stands."""
    try:
        d = Path(os.environ.get("CLAUDE_PROJECT_DIR") or os.getcwd()).resolve()
        g = next((p / ".git" for p in (d, *d.parents) if (p / ".git").exists()), None)
        if g and g.is_file():  # a worktree or a submodule: `gitdir: <path>`
            g = (g.parent / g.read_text().partition(":")[2].strip()).resolve()
            if (g / "commondir").is_file():
                g = (g / (g / "commondir").read_text().strip()).resolve()
        if not g or not (g / "HEAD").is_file():
            return
        f = g / "mamori-refusals.tsv"
        if f.is_symlink() or f.exists() and not f.is_file():
            return
        agent = os.environ.get("MAMORI_HARNESS") or ("grok" if os.environ.get("GROK_SESSION_ID") else "claude")
        with open(f, "a", encoding="utf-8") as fh:
            fh.write(f"{int(time.time())}\t{agent}\t{rule}\n")
        if f.stat().st_size > 200_000:  # about 6,000 refusals: keep the newer half
            tmp = f.with_name(f"{f.name}.{os.getpid()}")
            tmp.write_bytes(b"".join(f.read_bytes().splitlines(True)[-3000:]))
            os.replace(tmp, f)
    except Exception:  # noqa: BLE001
        pass


def say_no(rule: str, message: str) -> int:
    """Refuse: exit 2 blocks, whatever is printed. The JSON is what the person and the agent read; without
    it Claude Code shows the path of the hook before the message."""
    journal(rule)
    if os.environ.get("GROK_SESSION_ID"):  # Grok keeps the first line of stderr only
        answer = {"decision": "deny", "reason": message}
    else:
        answer = {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny",
                                         "permissionDecisionReason": message}}
    try:
        print(json.dumps(answer), flush=True)
    except OSError:  # nobody reads it: Python would exit 120 instead of 2
        sys.stdout = None
    try:
        print(message, file=sys.stderr, flush=True)
    except OSError:
        sys.stderr = None
    return 2


# --- end of the shared lines ---


def _refuse(why: str, zf: str) -> int:
    return say_no(
        "zone-unread", f"Refused by mamori's zone guard: zones are declared ({zf}) but {why}. A change to a cluster that "
        "cannot be checked is refused; reads still pass. Fix the cause, or show the human the command."
    )


def main() -> int:
    try:
        event = json.load(sys.stdin)
    except (ValueError, OSError):
        return 0
    cmd = ((event.get("tool_input") or {}).get("command") or "") if isinstance(event, dict) else ""
    cmd = plain_quotes(cmd) if isinstance(cmd, str) else cmd
    if not cmd:
        return 0
    start = os.environ.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or ""
    try:
        project = str(mamori_root(Path(start).resolve())) if start else ""
    except (OSError, RuntimeError):
        project = start
    files = zones_files(project)
    gone = [f for f in recorded_files(project) if not os.path.isfile(f)]
    if not files and not gone:
        return 0
    label = ", ".join(str(f) for f in files) or ", ".join(gone)
    try:
        cwd = event.get("cwd") or project or os.getcwd()
        reader = Reader(cmd, cwd)
        reader.text(resolve(cmd), State(cwd))
        if not reader.found:
            return 0
        if gone:
            raise ZoneError(f"the zones file {gone[0]} recorded by `mamori zones` is gone (run `mamori zones` "
                            "once it is back, or to record the files you keep)")
        kubes = [z["kube"] for z in (load_zones(f) for f in files) if z["kube"] is not None]
        if not kubes:
            return 0  # [files] only: no Kubernetes zone declared
        worst, where = "allow", []
        for kind, spec in reader.found:
            for t in targets(spec, TIMEOUT_VAR):
                votes = [v for v in (vote(t, z) for z in kubes) if v]
                zn = max(votes, key=lambda n: RANK[n]) if votes else "ask"
                if kind == "pf" and zn != "deny":
                    continue
                name = "an unknown cluster" if t == UNKNOWN else t
                if f"{name} ({zn})" not in where:
                    where.append(f"{name} ({zn})")
                if RANK[zn] > RANK[worst]:
                    worst = zn
    except ZoneError as e:
        return _refuse(str(e), label)
    except Exception as e:  # fail-CLOSED once zones exist, on a command that names a cluster tool
        if COARSE.search(" " + cmd + " "):
            return _refuse(f"the guard failed ({e.__class__.__name__})", label)
        return 0
    ctx = ", ".join(where)
    if worst == "deny":
        return say_no(
            "zone", f"Refused by mamori's zone guard: this command changes a cluster in a no-change zone: {ctx}. "
            f"Zones come from {label}. Show the human the command and its effect; the change goes through "
            "the team's own path (merge request, pipeline), not the agent."
        )
    if worst == "ask":
        journal("ask-zone")
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse",
            "permissionDecision": "ask",
            "permissionDecisionReason": f"mamori zone guard: this command changes a cluster in a zone where a human approves each change: {ctx} (zones: {label}).",
        }}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
