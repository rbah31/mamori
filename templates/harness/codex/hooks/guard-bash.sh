#!/usr/bin/env bash
# <repo>/.codex/hooks/guard-bash.sh — PreToolUse (matcher "^Bash$"), wired in .codex/hooks.json
#
# Anti-destructive guard for Codex CLI. Two passes: first the rules below (kept
# stricter than Claude's: destructive git is refused even on a clean tree), then
# guard_bash.py itself, the Claude Code guard installed next to this file, so
# both harnesses refuse the same commands. The first pass covers:
#   - non-FF force-push: --force / -f (bundled too, e.g. -fu), +refspec,
#     --mirror, wherever git global options sit (`git -c x push`);
#     --force-with-lease allowed unless --force is also given
#   - destructive git: clean -f, reset --hard|--merge, checkout -f|--|.,
#     switch -f|--discard-changes, restore (not --staged), stash drop|clear,
#     rm -f, branch -D — blocked unconditionally (no cheap dirty-tree check
#     here, see LIMITS.md)
#   - rm -r/-f and find -delete|-exec rm on paths outside the workspace
#     (absolute, ~, $HOME, .. escapes, or relative after a `cd` out of it);
#     an rm -rf whose targets cannot be read (xargs) is refused
#
# Read by words, not by patterns (same approach as the Claude guard since
# 2026-09-30): the command is split into simple commands on separators, newlines
# and unquoted comments, quotes are honored, heredoc bodies are skipped,
# `sh -c "..."` / `eval` are re-parsed, env prefixes and wrappers (sudo, env,
# xargs…) are stripped, then git/rm/find are read token by token. The
# analysis runs in python3 (stdlib only).
#
# Codex hook contract (verified against developers.openai.com/codex/hooks):
#   - stdin JSON, command in .tool_input.command, cwd in .cwd
#   - BLOCK  = exit 2, stderr reason, stdout JSON permissionDecision:"deny"
#   - any other non-zero exit = "hook failure" -> Codex CONTINUES.
#     NEVER use exit 1 to block.

set -uo pipefail  # no -e: an internal failure must not fake a decision

allow() { exit 0; }
deny() {
  jq -nc --arg r "$1" \
    '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}' \
    2>/dev/null || true
  printf '%s\n' "$1" >&2
  exit 2
}

# Hard dependencies: without jq we cannot parse the event, without python3 we
# cannot read the command by words. Silently allowing everything would be a
# fail-open guard: fail-closed with the fix.
if ! command -v jq >/dev/null 2>&1; then
  deny "mamori BLOCKED: guard-bash.sh needs jq to parse hook events and refuses to guess (fail-closed). Install jq (brew install jq / apt install jq) or unwire the hook knowingly."
fi
if ! command -v python3 >/dev/null 2>&1; then
  deny "mamori BLOCKED: guard-bash.sh needs python3 to analyze commands and refuses to guess (fail-closed). Install python3 or unwire the hook knowingly."
fi

INPUT="$(cat 2>/dev/null || echo '{}')"
COMMAND="$(printf '%s' "$INPUT" | jq -r '.tool_input.command // .command // empty' 2>/dev/null || true)"
[ -z "$COMMAND" ] && allow
CWD="$(printf '%s' "$INPUT" | jq -r '.cwd // empty' 2>/dev/null || true)"
[ -n "$CWD" ] && [ -d "$CWD" ] || CWD="$PWD"
ROOT="$(git -C "$CWD" rev-parse --show-toplevel 2>/dev/null || printf '%s' "$CWD")"

# The analyzer prints a reason to block, or nothing. An internal error prints
# nothing: fail-open on the guard's own bug (the sandbox stays in place).
REASON="$(MAMORI_CMD="$COMMAND" MAMORI_ROOT="$ROOT" python3 -I - 2>/dev/null <<'PY'
import os, re, shlex
from pathlib import Path

SEPARATORS = {"&&", "||", ";", "|", "&", "|&", ";;", "(", ")", "{", "}"}
# wait.sh is the one mamori ships (the wait guard recommends it) and timeout runs its
# command the same way: both are wrappers, or `wait.sh 60 -- git push -f` passes.
WRAPPERS = {"sudo", "env", "command", "nohup", "time", "nice", "exec", "xargs", "wait.sh", "timeout"}
SHELLS = {"sh", "bash", "zsh", "dash", "ksh"}
ANALYZED = {"git", "find", "rm"}
GIT_OPTS_WITH_ARG = {"-C", "-c", "--git-dir", "--work-tree", "--namespace",
                     "--config-env", "--super-prefix", "--exec-path"}
HEREDOC = re.compile(r"<<-?\s*(['\"]?)([A-Za-z_][A-Za-z0-9_]*)\1")


def strip_heredocs(command):
    """Drop heredoc bodies: they are data, not commands."""
    lines, out, i = command.split("\n"), [], 0
    while i < len(lines):
        line = lines[i]
        out.append(line)
        i += 1
        for m in HEREDOC.finditer(line):
            while i < len(lines) and lines[i].strip() != m.group(2):
                i += 1
            i += 1
    return "\n".join(out)


def strip_comments(command):
    """Drop unquoted `#` comments, turn unquoted newlines into `;`."""
    out, quote, i = [], "", 0
    while i < len(command):
        ch = command[i]
        if quote:
            out.append(ch)
            if ch == "\\" and quote == '"' and i + 1 < len(command):
                out.append(command[i + 1])
                i += 1
            elif ch == quote:
                quote = ""
        elif ch == "\\" and i + 1 < len(command):
            if command[i + 1] != "\n":
                out.append(ch + command[i + 1])
            i += 1
        elif ch in ("'", '"'):
            quote = ch
            out.append(ch)
        elif ch == "#" and (not out or out[-1][-1:] in (" ", "\t", ";", "&", "|", "(", ")")):
            while i < len(command) and command[i] != "\n":
                i += 1
            continue
        elif ch == "\n":
            out.append(";")
        else:
            out.append(ch)
        i += 1
    return "".join(out)


# rm commands run by xargs: id(seg) -> (xargs options, the command piped in).
FED = {}


def xargs_replace(opts):
    """The replace string of `xargs -I X` / `-J X` / `-i` / `--replace[=X]`."""
    for j, o in enumerate(opts):
        if o in ("-I", "-J") and j + 1 < len(opts):
            return opts[j + 1]
        if (o.startswith("-I") or o.startswith("-J")) and len(o) > 2:
            return o[2:]
        if o in ("-i", "--replace"):
            return "{}"
        if o.startswith("--replace="):
            return o.split("=", 1)[1]
    return None


def simple_commands(command, depth=0):
    """Token lists of each simple command, redirections dropped, env prefixes
    and wrappers stripped, `sh -c` / `eval` re-parsed."""
    text = strip_comments(strip_heredocs(command))
    try:
        lex = shlex.shlex(text, posix=True, punctuation_chars=True)
        lex.whitespace_split = True
        lex.commenters = ""
        tokens = list(lex)
    except ValueError:
        tokens = text.split()
    segments, seps = [[]], [""]
    for tok in tokens:
        if tok in SEPARATORS:
            segments.append([])
            seps.append(tok)
        elif set(tok) <= set("<>&|") and (">" in tok or "<" in tok):
            segments[-1].append(None)  # redirection operator: its target follows
        else:
            segments[-1].append(tok)
    result, prev = [], None
    for raw, sep in zip(segments, seps):
        producer = prev if sep in ("|", "|&") else None
        seg, skip = [], False
        for t in raw:
            if t is None:
                skip = True
            elif skip:
                skip = False
            else:
                seg.append(t)
        while seg and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", seg[0]):
            seg = seg[1:]
        feed = None
        if seg and os.path.basename(seg[0]) in WRAPPERS:
            names = ANALYZED | SHELLS
            hit = next((i for i, t in enumerate(seg) if os.path.basename(t) in names), None)
            wrappers = seg[:hit] if hit is not None else seg
            x = next((i for i, t in enumerate(wrappers) if os.path.basename(t) == "xargs"), None)
            if x is not None:
                feed = (wrappers[x + 1:], producer)
            seg = seg[hit:] if hit is not None else []
        prev = seg
        if not seg:
            continue
        if feed is not None:
            FED[id(seg)] = feed
        if seg[0] == "eval" and depth < 3:
            result.extend(simple_commands(" ".join(seg[1:]), depth + 1))
            continue
        if os.path.basename(seg[0]) in SHELLS and "-c" in seg[1:4] and depth < 3:
            ci = seg.index("-c")
            if ci + 1 < len(seg):
                result.extend(simple_commands(seg[ci + 1], depth + 1))
            continue
        result.append(seg)
    return result


def short_flag(tok, letter):
    return tok.startswith("-") and not tok.startswith("--") and letter in tok[1:]


def outside(target, root):
    path = Path(os.path.expandvars(os.path.expanduser(target)))
    if not path.is_absolute():
        path = root / path
    try:
        Path(os.path.normpath(str(path))).relative_to(root)
        return False
    except ValueError:
        return True


def git_invocation(seg):
    if os.path.basename(seg[0]) != "git":
        return None
    i = 1
    while i < len(seg) and seg[i].startswith("-"):
        i += 2 if seg[i] in GIT_OPTS_WITH_ARG else 1
    if i >= len(seg):
        return None
    return seg[i], seg[i + 1:]


def force_push(args):
    if any(a == "--force" or short_flag(a, "f") for a in args):
        return True  # --force overrides a lease given alongside
    if any(a.startswith("--force-with-lease") for a in args):
        return False
    return "--mirror" in args or any(a.startswith("+") for a in args)


def discards_work(sub, args):
    forced = any(a == "--force" or short_flag(a, "f") for a in args)
    if sub in ("clean", "rm"):
        return forced
    if sub == "reset":
        return "--hard" in args or "--merge" in args
    if sub == "checkout":
        return forced or any(a in ("--", ".") for a in args)
    if sub == "switch":
        return forced or "--discard-changes" in args
    if sub == "restore":
        return "--staged" not in args and "-S" not in args
    if sub == "stash":
        return bool(args) and args[0] in ("drop", "clear")
    if sub == "branch":
        deleting = any(a == "--delete" or short_flag(a, "d") for a in args)
        return any(short_flag(a, "D") for a in args) or (deleting and forced)
    return False


def find_start_escapes(seg, escapes):
    deletes = "-delete" in seg or any(
        a in ("-exec", "-execdir", "-ok", "-okdir") and i + 1 < len(seg)
        and os.path.basename(seg[i + 1]) in ("rm", "shred", "unlink")
        for i, a in enumerate(seg))
    if not deletes:
        return None
    starts = []
    for a in seg[1:]:
        if (a.startswith("-") and a not in ("-H", "-L", "-P")) or a in ("(", "!"):
            break
        if a not in ("-H", "-L", "-P"):
            starts.append(a)
    return next((s for s in starts or ["."] if escapes(s)), None)


def analyze(command, root):
    cd_out = None

    def escapes(t):
        return outside(t, root) or bool(cd_out and not os.path.isabs(os.path.expanduser(t)))

    for seg in simple_commands(command):
        name = os.path.basename(seg[0])
        if name in ("cd", "pushd") and len(seg) > 1 and not seg[1].startswith("-"):
            if outside(seg[1], root):
                cd_out = seg[1]
            continue
        if name == "rm":
            flags = [a for a in seg[1:] if a.startswith("-") and a != "--"]
            if not any(a in ("--recursive", "--force") or short_flag(a, "r")
                       or short_flag(a, "R") or short_flag(a, "f") for a in flags):
                continue
            targets, after = [], False
            for a in seg[1:]:
                if after or not a.startswith("-"):
                    targets.append(a)
                elif a == "--":
                    after = True
            if id(seg) in FED:
                # the real targets come from stdin: read them only from a find
                opts, src = FED[id(seg)]
                repl = xargs_replace(opts)
                targets = [t for t in targets if "{}" not in t and (repl is None or repl not in t)]
                if not src or os.path.basename(src[0]) != "find":
                    return ("mamori BLOCKED: rm -r/-f run by xargs from a command whose output "
                            "cannot be analyzed. Use `find <dir-in-repo> ... -delete` or a "
                            "plain `rm -rf <path>` inside the repo, or ask the human.")
                starts = []
                for a in src[1:]:
                    if (a.startswith("-") and a not in ("-H", "-L", "-P")) or a in ("(", "!"):
                        break
                    if a not in ("-H", "-L", "-P"):
                        starts.append(a)
                targets += starts or ["."]
            if not targets:
                return ("mamori BLOCKED: rm -r/-f whose targets cannot be analyzed (xargs, "
                        "substitution). Rewrite it as a plain `rm -rf <path>` inside "
                        "the repo, or ask the human to run it.")
            for t in targets:
                if escapes(t):
                    where = f", after `cd {cd_out}`" if cd_out else ""
                    return (f"mamori BLOCKED: rm -r/-f targets a path outside the workspace "
                            f"({t}{where}). Recursive force-delete is only allowed "
                            "inside the repo; ask the human to run it.")
            continue
        if name == "find":
            start = find_start_escapes(seg, escapes)
            if start:
                return (f"mamori BLOCKED: find deletes from a path outside the workspace "
                        f"({start}). Ask the human to run it.")
            continue
        inv = git_invocation(seg)
        if not inv:
            continue
        sub, args = inv
        if sub == "push" and force_push(args):
            return ("mamori BLOCKED: non-fast-forward force-push (--force, -f, +refspec or "
                    "--mirror). Use 'git push --force-with-lease' instead — plain "
                    "--force/-f can destroy remote work.")
        if discards_work(sub, args):
            return (f"mamori BLOCKED: destructive git command (git {sub} {' '.join(args)}). "
                    "It can erase uncommitted work or unmerged commits irrecoverably. "
                    "Preserve first: git stash push -m '<reason>', then re-run; or "
                    "commit pending changes; or ask the human.")
    return ""


try:
    root = Path(os.path.normpath(os.environ.get("MAMORI_ROOT") or os.getcwd()))
    print(analyze(os.environ.get("MAMORI_CMD", ""), root))
except Exception:
    pass
PY
)"

if [ -n "$REASON" ]; then
  # One line for `mamori report` (guard_bash.py writes its own): when, which agent, which rule.
  case "$REASON" in *force-push*) RULE=force-push ;; *"destructive git"*) RULE=lost-work ;; *) RULE=delete-outside ;; esac
  GITDIR="$(git -C "$ROOT" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)"
  JOURNAL="$GITDIR/mamori-refusals.tsv"  # a plain file or none yet: writing to a pipe would hang here
  if [ -d "$GITDIR" ] && [ ! -L "$JOURNAL" ] && { [ -f "$JOURNAL" ] || [ ! -e "$JOURNAL" ]; }; then
    printf '%s\tcodex\t%s\n' "$(date +%s)" "$RULE" 2>/dev/null >>"$JOURNAL"
  fi
  deny "$REASON"
fi

# Then the Claude Code guard itself (guard_bash.py, installed next to this file): the
# same rules on every harness — writes outside the perimeter, the settings, contract
# and hook files, mamori's own CLI, globs, exported GIT_DIR… (aligned before 0.5.2).
# It fails closed: a crash in it refuses the command. Missing (an install not updated
# yet), the rules above still run and `mamori doctor` reports the drift.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)"
if [ -n "$HERE" ] && [ -f "$HERE/guard_bash.py" ]; then
  EVENT="$(jq -nc --arg c "$COMMAND" --arg d "$CWD" '{tool_name:"Bash",tool_input:{command:$c},cwd:$d}' 2>/dev/null)"
  [ -n "$EVENT" ] || deny "mamori BLOCKED: guard-bash.sh could not build the event for guard_bash.py (fail-closed)."
  ERR="$(printf '%s' "$EVENT" | MAMORI_HARNESS=codex CLAUDE_PROJECT_DIR="$ROOT" python3 -I "$HERE/guard_bash.py" 2>&1 >/dev/null)"
  CODE=$?
  [ "$CODE" -eq 2 ] && deny "${ERR:-mamori BLOCKED: guard_bash.py refused this command.}"
fi
allow
