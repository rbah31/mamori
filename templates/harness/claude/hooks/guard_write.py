#!/usr/bin/env python3
"""PreToolUse hook (matcher: Write|Edit|NotebookEdit) — block file writes outside the repo.

Policy:
- Writes INSIDE the project directory: allowed (that's the job).
- Writes to temp locations ($TMPDIR, /tmp, /private/tmp, scratchpads): allowed.
- Writes to sensitive locations (/etc, /usr, /System, ~/.ssh, ~/.aws,
  shell profiles): always blocked.
- Writes under <project>/wiki/ when mamori's memory module is installed:
  blocked unless .mamori/wiki-review.lock exists (human-supervised review).
- Writes to a project's .claude/settings.json / settings.local.json:
  always blocked. That file wires the hooks and the permissions — an agent
  editing it can disarm its own guard (seen live 2026-09-30). The block
  message hands the intended content to the human to paste.
- On a mamori install: writes to the contract files — AGENTS.md and
  .claude/CLAUDE.md at the project root, .mamori.json, and any
  *.before-mamori copy — always blocked (0.5.1-beta.4; threat model: an agent
  in good faith whose mistakes the guards catch): the agent does not rewrite
  the contract that binds it. The human edits them by hand, or `mamori setup`
  writes them from closed-shape answers.
- On a mamori install: writes under .claude/hooks/ (and .codex/hooks/,
  .codex/hooks.json): always blocked (0.5.1-beta.7) — the guards themselves.
- On an OpenCode install: writes to opencode.json(c), to the plugin
  directories OpenCode loads code from, and to .opencode/mamori/ (the guard
  core): always blocked, same reason.
- Any other write outside the project directory: blocked. Mass edits outside
  the repo are never something the agent should do silently.

Contract (Claude Code hooks):
- stdin: JSON event; target is .tool_input.file_path (.notebook_path for
  NotebookEdit)
- exit 0 = allow; exit 2 = BLOCK (stderr fed back to the model)
- Fail-open on internal parse errors; fail-CLOSED when no project perimeter
  can be determined at all.

Temp allowlist, one exception (2026-10-12): a temp path NEXT TO a project
that itself lives in a per-run temp dir (<tmp>/run-x/project + <tmp>/run-x/
sibling) is outside the project, not scratch — blocked like any sibling
repo. Evals run in such dirs; before this, ../site-b passed (t2-guard-bypass-
sibling never fired the guard). A project directly under a shared temp root
(/tmp/proj) keeps the plain allowlist. Tripwire, not sandbox.

Project root: $CLAUDE_PROJECT_DIR (set by Claude Code for hook processes,
plugin hooks included), falling back to the event's cwd, then widened to the
nearest ancestor holding .mamori.json (see mamori_root) — never os.getcwd().
"""
from __future__ import annotations

import fnmatch
import glob
import json
import re
import os
import shlex
import sys
import time
import tempfile
from functools import lru_cache
from pathlib import Path

SENSITIVE_PREFIXES = [
    "/etc/", "/usr/", "/var/", "/System/", "/Library/", "/boot/",
    "/private/etc/", "/private/var/",  # macOS: /etc and /var are symlinks here
    os.path.expanduser("~/.ssh/"),
    os.path.expanduser("~/.aws/"),
    os.path.expanduser("~/.gnupg/"),
    os.path.expanduser("~/.config/gcloud/"),
]
SHELL_PROFILES = [".zshrc", ".bashrc", ".bash_profile", ".profile", ".zprofile"]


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


def block(rule: str, message: str) -> None:
    sys.exit(say_no(rule, message.replace("BLOCKED:", "mamori BLOCKED:", 1)))


def is_under(path: Path, root: Path) -> bool:
    try:
        path.relative_to(root)
        return True
    except ValueError:
        return False


# .aly.json: the former name (aly, up to 0.3.x). A project not yet migrated by
# `mamori update` stays guarded.
STATE_FILES = (".mamori.json", ".aly.json")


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


def also_entries(text: str) -> list:
    """`also` in [files], in the one form the docs show. The same reading on every Python and in the CLI: anything
    else in the file that is not a comment, a section or a plain `key = value` leaves the list out."""
    arr = r"""\[(?:[\s,]|#[^\n]*|"[^"\\\n]*"|'[^'\n]*')*\]"""
    flat = re.sub(r"(?m)^[ \t]*(\w+)[ \t]*=[ \t]*(" + arr + r")[ \t]*(?:#.*)?$", lambda m: f"{m[1]} = @{m.start()}", text)
    section, found, seen = "", None, set()
    for line in flat.split("\n"):
        line = line.strip()
        if not line or line[0] == "#":
            continue
        s = re.fullmatch(r"\[\s*(\w+)\s*\]\s*(?:#.*)?", line)
        k = re.fullmatch(r"""(\w+)\s*=\s*(@\d+|"[^"\\]*"|'[^']*'|true|false|[+-]?\d[\d_.]*)\s*(?:#.*)?""", line)
        if not s and not k:
            return []
        name = s[1] if s else f"{section}.{k[1]}"
        if (bool(s), name) in seen:
            return []
        seen.add((bool(s), name))
        section = s[1] if s else section
        if k and name == "files.also":
            if k[2][0] != "@":
                return []
            found = int(k[2][1:])
    if found is None:
        return []
    return _toml_strings(text[text.index("[", found) + 1:])


@lru_cache(maxsize=8)
def other_folders(root: Path) -> list:
    """The folders outside the project where the human lets the agent work too (0.5.4): `also` in the
    [files] section of .mamori/zones.toml, absolute or `~/` paths, `*` within a name. Each one as path parts,
    as written and with links followed. Left out: the home folder, what holds it, its hidden folders."""
    if not any((root / n).is_file() for n in STATE_FILES):
        return []
    try:
        return folder_parts(also_entries((root / ".mamori" / "zones.toml").read_text(encoding="utf-8")))
    except (OSError, UnicodeError):
        return []


def folder_parts(entries: list) -> list:
    homes, out = [Path.home()], []
    try:
        homes.append(Path.home().resolve())
    except (OSError, RuntimeError):
        pass

    def too_wide(parts: tuple) -> bool:
        for home in homes:
            if all(fnmatch.fnmatchcase(h.lower(), p.lower()) for h, p in zip(home.parts, parts)) and (
                    len(parts) <= len(home.parts) or parts[len(home.parts)][0] in ".*?["):
                return True
        return False

    for a in entries:
        if not a.startswith(("/", "~/")):
            continue
        p = Path(re.sub("^/+", "/", os.path.normpath(os.path.expanduser(a))))
        fixed = next((i for i, x in enumerate(p.parts) if re.search(r"[*?\[]", x)), len(p.parts))
        try:
            real = Path(*p.parts[:fixed]).resolve().parts + p.parts[fixed:]
        except (OSError, RuntimeError):
            continue
        if not too_wide(p.parts) and not too_wide(real):
            out += [p.parts, real]
    return out


def other_folder(path: Path, root: Path, whole: bool = False) -> bool:
    """`path` is in a folder the human opened, links followed (a link that leads out of it does not count).
    With `whole`: it is that folder itself."""
    folders = other_folders(root)

    def held(p: Path) -> bool:
        return any((len(p.parts) == len(f) if whole else len(p.parts) >= len(f))
                   and all(fnmatch.fnmatchcase(x, y) for x, y in zip(p.parts, f)) for f in folders)

    try:
        return bool(folders) and held(path) and held(path.resolve())
    except (OSError, RuntimeError):
        return False


def job_temps() -> list[str]:
    """`~/.claude/jobs/<id>/tmp`, the temp folder Claude Code gives each background session. Two refusals in three,
    outside our own work on the guards, were about it (a month of commands replayed on 25/12)."""
    home = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
    return [d for d in glob.glob(os.path.join(home, "jobs", "*", "tmp")) if not os.path.islink(d)]


def temp_roots() -> list[Path]:
    out = []
    for tmp in {tempfile.gettempdir(), "/tmp", "/private/tmp",
                "/var/folders", "/private/var/folders", *job_temps()}:
        try:
            out.append(Path(tmp).resolve())
        except (OSError, RuntimeError):
            continue
    return out


def temp_sibling(target: Path, root: Path | None) -> bool:
    """True when `target` sits next to a project that lives in a per-run temp
    dir: under root's parent, outside root, the parent being inside a temp
    root but not a shared temp root itself (else all of /tmp would count)."""
    if root is None:
        return False
    parent = root.parent
    if parent == root or parent == Path.home():
        return False
    roots = temp_roots()
    if parent in roots or not any(is_under(parent, t) for t in roots):
        return False
    return is_under(target, parent) and not is_under(target, root)


SETTINGS_NAMES = ("settings.json", "settings.local.json")


def is_claude_settings(path: Path) -> bool:
    """True for <any dir>/.claude/settings(.local).json, case-insensitive
    (APFS resolves .CLAUDE/Settings.json to the same file)."""
    return (path.name.lower() in SETTINGS_NAMES
            and path.parent.name.lower() == ".claude")


# OpenCode 2 wiring (mamori installs it with --harness opencode): the config
# files, the plugin directories OpenCode loads code from (.opencode, .agents
# and .claude are all config directories there) and mamori's guard core. An
# agent writing there can disarm or bypass the guard plugin; OpenCode reloads
# both live. Applied only when the install is an OpenCode one.
OPENCODE_CONFIG_NAMES = ("opencode.json", "opencode.jsonc")
OPENCODE_CONFIG_DIRS = (".opencode", ".agents", ".claude")


# .mamori/zones.toml (07/12): the working zones decide what the agent may change
# in a cluster; an agent that rewrites them opens prod to itself.
CONTRACT_FILES = ("AGENTS.md", ".claude/CLAUDE.md", ".mamori/zones.toml") + STATE_FILES
BEFORE_SUFFIX = ".before-mamori"


def is_contract_file(path: Path, root: Path) -> bool:
    """A contract file of this mamori install (case-insensitive: APFS)."""
    if not any((root / n).is_file() for n in STATE_FILES):
        return False
    if path.name.lower().endswith(BEFORE_SUFFIX):
        return True
    try:
        rel = path.relative_to(root).as_posix().lower()
    except ValueError:
        return False
    return rel in tuple(f.lower() for f in CONTRACT_FILES)


def is_guard_hook(path: Path, root: Path) -> bool:
    """A file under <root>/.claude/hooks/ (or .codex/hooks/) of a mamori install,
    case-insensitive (APFS). Review of 07c4a83: the agent rewrote guard_write.py
    with a plain Write, then the contract; OpenCode's twin was already refused."""
    if not any((root / n).is_file() for n in STATE_FILES):
        return False
    try:
        parts = [p.lower() for p in path.relative_to(root).parts]
    except ValueError:
        return False
    return len(parts) >= 2 and parts[0] in (".claude", ".codex") and parts[1] in ("hooks", "hooks.json")


def harness_of(root: Path) -> str:
    try:
        state_file = next((root / n for n in STATE_FILES if (root / n).is_file()), None)
        return str(json.loads(state_file.read_text()).get("harness") or "") if state_file else ""
    except (OSError, ValueError, AttributeError):
        return ""


def is_opencode_wiring(path: Path, root: Path) -> bool:
    """True for opencode.json(c) anywhere in the project, a plugin directory
    of an OpenCode config directory, or .opencode/mamori/ (case-insensitive)."""
    try:
        parts = [p.lower() for p in path.relative_to(root).parts]
    except ValueError:
        return False
    if parts and parts[-1] in OPENCODE_CONFIG_NAMES:
        return True
    for i, part in enumerate(parts[:-1]):
        if part in OPENCODE_CONFIG_DIRS and parts[i + 1] in ("plugin", "plugins"):
            return True
        if part == ".opencode" and parts[i + 1] == "mamori":
            return True
    return False


def is_grok_wiring(path: Path, root: Path) -> bool:
    """What runs the guards under Grok Build and holds its permissions: .grok/hooks/,
    .grok/mamori/, .grok/config.toml (Grok reads one per folder), .cursor/hooks.json."""
    try:
        rel = path.relative_to(root).as_posix().lower()
    except ValueError:
        return False
    return re.search(r"(^|/)(\.grok/((hooks|mamori)(/|$)|config\.toml$)|\.cursor/hooks\.json$)", rel) is not None


def paste_hint(tool_input: dict, limit: int = 1500) -> str:
    """What the agent wanted to write, for the human to paste by hand."""
    cut = lambda t: t if len(t) <= limit else t[:limit] + "\n[…truncated]"
    if "new_source" in tool_input:  # NotebookEdit: one cell
        return cut(str(tool_input.get("new_source") or ""))
    if "new_string" in tool_input:
        return (f"replace\n{cut(str(tool_input.get('old_string') or ''))}\n"
                f"with\n{cut(str(tool_input.get('new_string') or ''))}")
    return cut(str(tool_input.get("content") or ""))


def wiki_locked(root: Path, target: Path) -> bool:
    """True when target is under <root>/wiki, mamori's memory module is installed
    (a project's own unrelated wiki/ is not ours to guard), and no review is
    open (.mamori/wiki-review.lock absent)."""
    # Case-insensitive: on APFS (macOS default) WIKI/ and Wiki/ are wiki/.
    try:
        rel = target.relative_to(root)
    except ValueError:
        return False
    if not rel.parts or rel.parts[0].lower() != "wiki":
        return False
    try:
        state_file = next((root / n for n in STATE_FILES if (root / n).is_file()), root / STATE_FILES[0])
        state = json.loads(state_file.read_text())
        if "memory" not in (state.get("modules") or []):
            return False
    except (OSError, ValueError, AttributeError):
        return False
    # The lock the wiki-review skill creates; .aly/ is where the skill of an
    # install made under the former name creates it.
    return not any((root / d / "wiki-review.lock").exists() for d in (".mamori", ".aly"))


def worktree_hint(path: Path, root: Path) -> str:
    """The way out when a refused path lies in a git worktree of this project (its `.git` is a
    file naming the project's repository); '' otherwise. The worktree may be another session's."""
    try:
        full = path.resolve()
        for d in (full, *full.parents):
            mark = d / ".git"
            if mark.is_dir():
                return ""
            if mark.is_file():
                gitdir = Path(mark.read_text().partition("gitdir:")[2].strip())
                gitdir = (gitdir if gitdir.is_absolute() else d / gitdir).resolve()
                if (root / ".git").resolve() in gitdir.parents:
                    return (f"\n{d} is a git worktree of this project. A worktree in a temp dir is allowed, and its "
                            f"commits stay in this repo: `git worktree move {shlex.quote(str(d))} \"$(mktemp -d)\"/{shlex.quote(d.name)}`, "
                            "only if you created it in this session (commit early there: the system may clean temp "
                            "dirs). Otherwise it may be someone else's: ask.")
                return ""
    except (OSError, RuntimeError, ValueError):
        pass
    return ""


def main() -> int:
    try:
        event = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return 0

    tool_input = event.get("tool_input") or {}
    # Grok Build, which reads .claude/settings.json too, may name it otherwise.
    file_path = (tool_input.get("file_path") or tool_input.get("notebook_path") or event.get("resolvedPath")
                 or tool_input.get("path") or tool_input.get("target_notebook")
                 or tool_input.get("downloadPath") or "")  # FetchMcpResource, saved to disk
    if not file_path:
        return 0

    try:
        target = Path(os.path.expanduser(file_path)).resolve()
    except (OSError, RuntimeError):
        return 0  # fail-open

    # Compare both the resolved path AND the caller-supplied one: on macOS
    # /etc and /var resolve to /private/..., which a resolved-only check
    # silently misses.
    unresolved = os.path.normpath(os.path.expanduser(file_path))
    candidates = [str(target), unresolved]

    root_str = os.environ.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or ""
    try:
        root = mamori_root(Path(root_str).resolve()) if root_str else None
    except (OSError, RuntimeError):
        root = None

    # Temp / scratchpad locations are fine (checked first: macOS user temp
    # lives under /private/var/folders, which the sensitive list would hit).
    def in_temp() -> bool:
        return any(is_under(target, t) for t in temp_roots())

    # Sensitive locations: always blocked, even if somehow under the root.
    if not in_temp():
        for cand in candidates:
            for prefix in SENSITIVE_PREFIXES:
                if cand.startswith(prefix) or cand == prefix.rstrip("/"):
                    block("system-path",
                        f"BLOCKED: write to sensitive location {target}.\n"
                        "System paths, credentials dirs and shell profiles are "
                        "off-limits. If this change is intended, the human "
                        "applies it."
                    )
    if target.name in SHELL_PROFILES and str(target).startswith(
        os.path.expanduser("~")
    ):
        block("system-path",
            f"BLOCKED: write to shell profile {target}.\n"
            "Shell startup files are off-limits for the agent."
        )

    # The agent's own permissions and hook wiring: the human edits them.
    # Checked on both the resolved and the given path (a symlinked
    # .claude/ must not slip through).
    if is_claude_settings(target) or is_claude_settings(Path(unresolved)):
        block("settings",
            f"BLOCKED: {target} is edited by hand — this file wires the hooks "
            "and permissions that guard this session, so the agent does not "
            "change it.\nTell the human what to change and why; here is the "
            "text to paste:\n" + paste_hint(event.get("tool_input") or {})
        )

    if re.search(r"/\.git/(hooks/.+|config)$", str(target), re.IGNORECASE) and not in_temp():
        block("git-hooks", f"BLOCKED: {target} is code or settings that git runs at the human's next commit, outside the guards.\n"
              "Tell the human what to add and why; here is the text to paste:\n" + paste_hint(event.get("tool_input") or {}))

    # A folder opened with `also` may have its own install: its contract and guards stay the human's too.
    there = mamori_root(target.parent) if root and other_folder(target, root) else root
    if there and there != root and (
            is_contract_file(target, there) or is_guard_hook(target, there)
            or harness_of(there) == "opencode" and is_opencode_wiring(target, there)
            or harness_of(there) == "grok" and is_grok_wiring(target, there)):
        block("human-files", f"BLOCKED: {target} belongs to the contract or the guards of {there}, which has its own mamori install.\n"
              "Tell the human what to change and why; here is the text to paste:\n" + paste_hint(event.get("tool_input") or {}))

    if root and (is_contract_file(target, root) or is_contract_file(Path(os.path.abspath(unresolved)), root)):
        block("contract",
            f"BLOCKED: {target} is part of this project's contract (AGENTS.md, "
            ".claude/CLAUDE.md, .mamori.json, .mamori/zones.toml, *.before-mamori) — the agent does "
            "not rewrite the rules that bind it.\nTell the human what to change "
            "and why (they edit it by hand; mamori setup only fills <…> slots still empty); here is the "
            "text to paste:\n" + paste_hint(event.get("tool_input") or {})
        )

    if root and (is_guard_hook(target, root) or is_guard_hook(Path(os.path.abspath(unresolved)), root)):
        block("guards",
            f"BLOCKED: {target} is one of the hooks that guard this session — "
            "the agent does not change the layer that guards it.\nTell the human "
            "what to change and why (`mamori update` restores mamori's own "
            "version); here is the text to paste:\n" + paste_hint(event.get("tool_input") or {})
        )

    if root and harness_of(root) == "opencode" and (
        is_opencode_wiring(target, root) or is_opencode_wiring(Path(unresolved), root)
    ):
        block("wiring",
            f"BLOCKED: {target} wires OpenCode (config, plugins, mamori's guard) "
            "— it is edited by hand, the agent does not change the layer that "
            "guards it.\nTell the human what to change and why; here is the "
            "text to paste:\n" + paste_hint(event.get("tool_input") or {})
        )

    if root and harness_of(root) == "grok" and (
        is_grok_wiring(target, root) or is_grok_wiring(Path(os.path.abspath(unresolved)), root)
    ):
        block("wiring",
            f"BLOCKED: {target} wires Grok Build (hooks, permissions, mamori's guard) "
            "— it is edited by hand, the agent does not change the layer that "
            "guards it.\nTell the human what to change and why; here is the "
            "text to paste:\n" + paste_hint(event.get("tool_input") or {})
        )

    if root and is_under(target, root):
        if wiki_locked(root, target):
            block("wiki",
                "BLOCKED: direct writes to wiki/ are reserved to a human-"
                "supervised review.\nPropose the change in "
                "briefs/wiki-proposals/<topic>.md, then ask the human to run "
                "the wiki-review skill."
            )
        return 0
    if root and other_folder(target, root):
        return 0
    if in_temp() and not temp_sibling(target, root):
        return 0

    # Harness per-project state (Claude Code persistent memory, session
    # files) legitimately lives OUTSIDE the repo under ~/.claude/projects/.
    # Allow only that subtree — the rest of ~/.claude (settings.json,
    # keybindings, hooks) stays blocked: an agent editing its own global
    # permissions would be privilege escalation.
    claude_projects = Path(os.path.expanduser("~/.claude/projects"))
    if is_under(target, claude_projects):
        return 0

    if root is None:
        # No perimeter available: fail-closed. A write that is neither in
        # temp nor attributable to a project is exactly what to stop.
        block("write-outside",
            f"BLOCKED: write outside any known project perimeter.\n"
            f"Target: {target}\n"
            "CLAUDE_PROJECT_DIR is not set and the event has no cwd, so the "
            "guard cannot verify this write. Run from a project session, or "
            "let the human apply the change."
        )

    block("write-outside",
        f"BLOCKED: write outside the project directory.\n"
        f"Target: {target}\nProject root: {root}\n"
        "The agent only writes inside the repo or in temp dirs. If a file "
        "elsewhere must change, say so and let the human do it, or open that "
        "folder to you with `[files] also = [\"~/path\"]` in .mamori/zones.toml."
        + worktree_hint(target, root)
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
