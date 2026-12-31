#!/usr/bin/env python3
"""PreToolUse hook (matcher: Bash) — wait guard (cost layer, 0.5).

Every turn re-reads the whole context: an agent that waits by looping
`sleep 30; kubectl get pods` pays the context again on every loop. A written
rule ("wait in the tool") is easily forgotten; a refusal is not. This hook
refuses, with the command to use instead:

1. a `sleep` longer than 5 s outside `wait.sh` (what follows `wait.sh` is its
   own command and may sleep inside); text that is not run (quoted strings,
   heredoc bodies) does not count, unless a shell runs it (`sh -c`, `bash -lc`,
   `eval`, `ssh host "..."`, `echo "..." | sh`, a heredoc fed to a shell);
2. the 3rd identical run of a state-reading command (kubectl get/describe,
   gh run view/list/watch, gh pr checks, glab ci, flux get, docker ps) in the
   same session within 10 minutes.

Turn off: MAMORI_WAIT_GUARD=0 in the environment, or `--no-guard wait`.
State lives in the temp dir, keyed by session id — nothing in the repo.

Contract (Claude Code hooks): exit 0 = allow; exit 2 = block, stderr goes
back to the model. Fail-open on any internal error: this is an economy
guard, it must never break the agent.
"""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path

MAX_SLEEP_S = 5
WINDOW_S = 600
MAX_IDENTICAL = 2
STATE = re.compile(
    r"\b(kubectl\s+(get|describe)|oc\s+(get|describe)|gh\s+run\s+(view|list)|gh\s+pr\s+checks"
    r"|glab\s+ci|flux\s+get|docker\s+(ps|compose\s+ps))\b"
)
SLEEP = re.compile(r"(?:^|[;&|()\s])sleep\s+(\d+(?:\.\d+)?)([smh]?)\b")
UNIT = {"": 1, "s": 1, "m": 60, "h": 3600}
WAIT_SH = re.compile(r"(?:^|[;&|(]|\n)\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*\S*wait\.sh(?:\s|$)")


def wait_cmd(root: str) -> str:
    """The installed wait.sh; under the plugin (nothing installed), the plugin's copy."""
    mine = os.path.join(root, ".mamori", "bin", "wait.sh") if root else ""
    plugin = os.environ.get("CLAUDE_PLUGIN_ROOT")
    if (not mine or not os.path.exists(mine)) and plugin:
        return os.path.join(plugin, "templates", "bin", "wait.sh")
    return mine or ".mamori/bin/wait.sh"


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


HEREDOC = re.compile(r"<<-?[ \t]*\\?(['\"]?)([A-Za-z_][\w.-]*|(?<=['\"])[^'\"\n]+(?=['\"]))\1([^\n]*)\n(.*?)(?:\n[ \t]*\2[ \t]*(?=\n|$)|\Z)", re.S)
SHELL = r"(?:\S*/)?(?:ba|z|da|k)?sh"
# A shell that runs its string: `sh -c`, grouped flags (`bash -lc`, `sh -xc`), `-c --`.
SHELL_C = re.compile(r"(?:^|[;&|(\s])" + SHELL + r"((?:\s+-[a-zA-Z]+)+)(?:\s+--)?\s*$")
EVAL = re.compile(r"(?:^|[;&|(\s])eval\s*$")
# ssh, its options (those taking a value listed), then the host: what follows runs remotely.
SSH = re.compile(r"(?:^|[;&|(\s])ssh(?:\s+(?:-[46AaCfGgKkMNnqsTtVvXxYy]+|-[bcDEeFIiJLlmOoPpQRSWw]\s*\S+))*\s+[^\s\-]\S*\s*$")
RUNS_TEXT = re.compile(r"(?:^|[;&|(\s])(?:" + SHELL + r"|eval|source|python3?|node)(?:\s+-\S+)*\s*$")
PIPED_TO_SHELL = re.compile(r"^[^;&\n]*\|\s*(?:sudo\s+)?" + SHELL + r"(?:\s|$)")
SUBST = re.compile(r"\$\((?:[^()]|\([^()]*\))*\)|`[^`]*`")


def runs_string(before: str) -> bool:
    """True when the quoted string that follows `before` is run as shell code."""
    m = SHELL_C.search(before)
    if m and any("c" in f for f in m.group(1).split()):
        return True
    return bool(EVAL.search(before) or SSH.search(before))


def inert(cmd: str) -> str:
    """The command with text that is not run blanked out: quoted strings and heredoc
    bodies (a commit message saying "sleep 30" is not a sleep). Kept: what a shell
    will run anyway, i.e. a string after `sh -c` / `bash -lc` / `eval` / `ssh host`,
    text piped to a shell (`echo "..." | sh`), a heredoc fed to a shell or to ssh,
    and `$(...)` / backticks inside double quotes. Known limit: the guard catches
    mistakes, not an adversary (`"sleep" 60` passes)."""
    def heredoc(m):
        line_start = cmd.rfind("\n", 0, m.start()) + 1
        before = cmd[line_start:m.start()]
        if RUNS_TEXT.search(before.rstrip()) or RUNS_TEXT.search(before) or SSH.search(before.rstrip() + " ") \
                or PIPED_TO_SHELL.search(m.group(3)):
            body = "\n".join(l for l in m.group(4).split("\n") if not l.lstrip().startswith("#"))
            return "<<" + m.group(2) + m.group(3) + "\n" + body + "\n"
        return "<<" + m.group(2) + m.group(3) + "\n"
    cmd = real_heredocs(cmd)
    cmd = HEREDOC.sub(heredoc, cmd).replace(_NOT_HD, "<")
    out, i, n = [], 0, len(cmd)
    while i < n:
        c = cmd[i]
        if c == "\\" and i + 1 < n:
            out.append(cmd[i:i + 2]); i += 2; continue
        if c in "'\"":
            j, esc = i + 1, False
            while j < n and (esc or cmd[j] != c):
                esc = (not esc) and c == '"' and cmd[j] == "\\"
                j += 1
            if j >= n:  # unmatched quote (an apostrophe in a comment): a plain character
                out.append(c); i += 1; continue
            body = cmd[i + 1:j]
            before = "".join(out)
            seg = before[max(before.rfind(x) for x in ";&\n") + 1:]
            if runs_string(seg) or PIPED_TO_SHELL.search(cmd[j + 1:]):
                out.append(" ; " + body + " ; ")
            elif c == '"':
                out.append(" " + " ; ".join(SUBST.findall(body)) + " ")
            else:
                out.append(" ")
            i = j + 1
            continue
        out.append(c); i += 1
    return "".join(out)


def check(cmd: str, history: list, root: str, now: float):
    """Return (refusal or None, updated history). history: [[normalized cmd, t], ...]."""
    w = wait_cmd(root)
    raw, cmd = cmd, inert(cmd)
    # wait.sh in command position only: `echo wait.sh; sleep 600` is still a sleep.
    m = WAIT_SH.search(cmd)
    i = m.start() if m else -1
    outside = cmd if i < 0 else cmd[:i]
    for m in SLEEP.finditer(outside):
        secs = float(m.group(1)) * UNIT[m.group(2)]
        if secs > MAX_SLEEP_S:
            return (
                f"Refused by mamori's wait guard: `sleep {m.group(1)}{m.group(2)}` makes the next turn re-read the "
                f"whole context for nothing. Wait in the tool, in one command: `{w} 240 -- <command that succeeds "
                f"when it is ready>` (set the Bash timeout to 270000 ms), or `kubectl wait/rollout status "
                f"--timeout=240s`, `gh run watch <id> --exit-status`. After three waits with no result, stop and "
                f"say what you are waiting for. (MAMORI_WAIT_GUARD=0 turns this guard off.)",
                history,
            )
    history = [h for h in history if now - h[1] < WINDOW_S]
    if i < 0 and STATE.search(cmd):
        key = " ".join(raw.split())
        seen = sum(1 for h in history if h[0] == key)
        if seen >= MAX_IDENTICAL:
            return (
                f"Refused by mamori's wait guard: this command already ran {seen} times in 10 minutes. To wait "
                f"for a state change: `{w} 240 -- <the same command, filtered so it succeeds when ready>`. "
                f"Otherwise, use the output you already have.",
                history,
            )
        history.append([key, now])
    return None, history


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


def main() -> int:
    if os.environ.get("MAMORI_WAIT_GUARD") == "0":
        return 0
    try:
        event = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return 0
    cmd = (event.get("tool_input") or {}).get("command")
    if not isinstance(cmd, str) or not cmd.strip():
        return 0
    cmd = plain_quotes(cmd)
    root = os.environ.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or ""
    sid = "".join(c if c.isalnum() or c in "-_" else "_" for c in str(event.get("session_id") or "nosession"))
    f = os.path.join(tempfile.gettempdir(), "mamori-wait-guard", sid + ".json")
    try:
        history = json.load(open(f)) if os.path.exists(f) else []
        if not isinstance(history, list):
            history = []
    except (OSError, ValueError):
        history = []
    refusal, history = check(cmd, history, root, time.time())
    try:
        os.makedirs(os.path.dirname(f), exist_ok=True)
        with open(f, "w") as fh:
            json.dump(history[-200:], fh)
    except OSError:
        pass
    if refusal:
        return say_no("wait", refusal)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:  # fail open: an economy guard never breaks the agent
        sys.exit(0)
