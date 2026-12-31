#!/usr/bin/env python3
"""PreToolUse hook (matcher: Bash) — anti-destructive guard.

Blocks, deterministically:
1. `rm -rf` (any flag order) targeting paths OUTSIDE the project directory
   (absolute paths, `~`, `$HOME`, `/`, or `..` escapes). `rm -rf` inside the
   repo is allowed, uncommitted work included: git brings back committed
   files only (LIMITS.md).
2. Non-fast-forward force-push: `--force` / `-f` (also bundled, e.g. `-fu`),
   `+refspec`, `--mirror`, wherever git global options sit (`git -c x push`).
   `--force-with-lease` is ALLOWED (it refuses to clobber unseen remote work,
   i.e. it is the safe way to do a non-FF push) — unless `--force` is also
   given, which overrides the lease.
3. Destructive git commands on a DIRTY working tree (`git clean -f`,
   `git reset --hard`, `git checkout -f|--|.`, `git switch -f`, `git restore`,
   `git stash drop/clear`, `git rm -f`), flags in any order. On a clean tree
   these are no-ops or recoverable, so they pass. Adapted from the
   protect-uncommitted hook of claude-code-workflow v4.1, the author's earlier
   workflow template (github.com/rbah31/claude-code-workflow, Apache-2.0).
   Plus: `git branch -D` (drops unmerged commits), `git stash clear`,
   `git worktree remove --force` on a worktree with uncommitted work, and
   `find ... -delete` / `-exec rm` from a start path outside the project.
4. Bulk write/copy commands targeting sensitive locations outside the repo
   (`/etc`, `/usr`, `/var`, `/System`, `~/.ssh`, `~/.aws`, shell profiles).
5. Shell writes into wiki/ while mamori's wiki lock is closed.
6. Shell writes into `.claude/settings.json` / `settings.local.json`
   (redirection, tee, sed -i, cp/mv onto it): hooks and permissions are
   the human's to edit.
6b. On an OpenCode install, the same for OpenCode's wiring (opencode.json,
   plugin directories, .opencode/mamori/), deletions included; on a Grok Build
   install, for .grok/hooks/, .grok/mamori/, .grok/config.toml, .cursor/hooks.json.
7. Shell writes outside the project (guard_write's perimeter, applied to
   redirections, heredocs, tee, cp/mv/dd destinations, `git -C <dir>` or
   `cd <dir> && git` writes, inline interpreter code): routing around the
   write guard by another path is the failure (seen in real use, 2026-09-26).

Contract (Claude Code hooks):
- stdin: JSON event; command is in .tool_input.command
- exit 0 = allow; exit 2 = BLOCK, stderr is fed back to the model
  (exit 1 is a non-blocking error — never use it to block)
- An event it cannot parse is allowed (exit 0), and so is a git error in
  the dirty-tree check (read as a clean tree). Any other crash exits non-zero:
  with `onFailure: "block"` in the hook wiring (Claude Code 2.1.295 or later)
  and under the OpenCode plugin, the call is refused.

Honest scope: this is a BEST-EFFORT tripwire against the common destructive
patterns, not a sandbox. Commands are split on separators, newlines and
comments, and git/find are parsed token by token; still, exotic deleters
(`shred`, `truncate`), indirection (`eval`, variables, scripts) and encodings
get past it — see `.mamori/LIMITS.md`. Pair it with
the harness sandbox/permissions for real containment. The settings.json
deny-list is a UX shortcut on top, not a defense layer.

Project root: $CLAUDE_PROJECT_DIR (set by Claude Code for hook processes,
plugin hooks included), falling back to the event's cwd, then widened to the
nearest ancestor holding .mamori.json (see mamori_root). NEVER resolve relative to os.getcwd() —
a stray `cd` in the session would silently break the guard.
"""
from __future__ import annotations

import ast
import fnmatch
import io
import glob
import json
import os
import re
import shlex
import subprocess
import sys
import time
import tempfile
import tokenize
from functools import lru_cache
from pathlib import Path

SENSITIVE_PREFIXES = [
    "/etc/", "/usr/", "/var/", "/System/", "/Library/", "/boot/",
    os.path.expanduser("~/.ssh"),
    os.path.expanduser("~/.aws"),
    os.path.expanduser("~/.gnupg"),
    os.path.expanduser("~/.config/gcloud"),
]
SHELL_PROFILES = [".zshrc", ".bashrc", ".bash_profile", ".profile", ".zprofile"]

# A recursive or forced rm, flags short or long (`--recursive`, `--force`, GNU
# abbreviations `--rec`, `--f`), in any order. Used to count the rm commands of a
# line: one the parser does not see (backticks, quoting) is refused unread.
RM_RF = re.compile(r"\brm\s+(?:-\S*\s+)*(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--r[a-z]*|--f[a-z]*)\s")
# `git rm` (also `git -C dir rm`) is git's own subcommand, not the rm binary:
# it only removes paths git tracks, and rule 3 checks it against a dirty tree.
# Masked before counting, or `git rm -f x` was refused as an rm -rf whose
# targets could not be read.
GIT_RM = re.compile(r"\bgit((?:\s+(?:-[Cc]\s+\S+|--?[\w-]+(?:=\S*)?))*)\s+rm\b")

BULK_WRITE = re.compile(r"\b(cp|mv|rsync|dd|tee|install)\b")


# --- shell-aware parsing for git / find ---------------------------------------
# Regexes on the raw string were bypassed by global options (`git -c x push`),
# `+refspec`, split flags (`clean -d -f`) and comments (`# --force-with-lease`).
# Commands are now split into simple commands and each git/find invocation is
# analyzed token by token.

SEPARATORS = {"&&", "||", ";", "|", "&", "|&", ";;", "(", ")", "{", "}"}
# Words that open a compound command: `then rm …`, `do cp …`, `! git …` run the command after them.
SHELL_KEYWORDS = {"if", "then", "else", "elif", "do", "while", "until", "!"}
_PUNCT = re.compile(r"\(|\)|&&|\|\||;;|\|&|[;&|]")


_LP, _RP = "\ue000", "\ue001"
_QUOTED_PAREN = re.compile(r"\\([()])|'([()])'|\"([()])\"")


def _protect(text: str) -> str:
    """A backslashed or quoted parenthesis is a word (find's grouping), not a subshell (review of cbcb1d3)."""
    return _QUOTED_PAREN.sub(lambda m: _LP if (m.group(1) or m.group(2) or m.group(3)) == "(" else _RP, text)


def _unprotect(tok: str) -> str:
    return tok.replace(_LP, "(").replace(_RP, ")")


@lru_cache(maxsize=64)
def _shell_tokens(text: str) -> tuple | None:
    """The words and operators of `text`, None when shlex cannot split it. Kept: the rules below read
    the same line some ten times, and shlex is slow on a very long word (a 100 KB commit message)."""
    try:
        lex = shlex.shlex(text, posix=True, punctuation_chars=True)
        lex.whitespace_split = True
        lex.commenters = ""
        return tuple(_split_punct(list(lex)))
    except ValueError:
        return None


def _split_punct(tokens: list[str]) -> list[str]:
    """shlex glues adjacent operators: `);`, `&&(`, or `&&` and the end of its line come
    as one token. Split them, so the command that follows is seen (review of 0601df8)."""
    out: list[str] = []
    for t in tokens:
        if len(t) > 1 and set(t) <= set("();&|") and t not in SEPARATORS:
            out.extend(_PUNCT.findall(t))
        else:
            out.append(t)
    return out


def _pwd(path: str, base: Path) -> str:
    """`$PWD` is the shell's directory, not the hook's."""
    return re.sub(r"\$(\{PWD\}|PWD(?![A-Za-z0-9_]))", lambda m: str(base), path)


def _resolve(path: str, base: Path) -> Path | None:
    """`path` as the shell would see it from `base`: `~` and environment
    variables expanded first (`$HOME/x` is absolute), then joined and normalized.
    None when a variable or substitution is left (not analyzed)."""
    x = os.path.expandvars(os.path.expanduser(_pwd(path, base)))
    if "$" in x or "`" in x:
        return None
    return Path(os.path.normpath(x if os.path.isabs(x) else str(base / x)))


_FOR_IN = re.compile(r"\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]*?)\s*(?:;|\n)\s*do\b")
_ASSIGN = re.compile(r"(?:^|[\s;&|(])([A-Za-z_][A-Za-z0-9_]*)=([^\s;&|()]+)")


def bound_values(command: str) -> dict:
    """Values a variable takes in this command line: `for d in a b; do …` and
    `VAR=value`. `rm -rf "$d"` is read for each of them (review of cbcb1d3)."""
    out: dict = {}
    for m in _FOR_IN.finditer(command):
        try:
            words = shlex.split(m.group(2))
        except ValueError:
            words = m.group(2).split()
        out.setdefault(m.group(1), []).extend(words)
    for m in _ASSIGN.finditer(command):
        try:
            val = shlex.split(m.group(2))
        except ValueError:
            val = [m.group(2)]
        out.setdefault(m.group(1), []).extend(val[:1])
    return out


def expand_bound(target: str, bound: dict) -> list[str]:
    """`target` once per value of the bound variables it names (first one found), else as is."""
    for var, vals in bound.items():
        pat = re.compile(r"\$(\{" + var + r"\}|" + var + r"(?![A-Za-z0-9_]))")
        if vals and pat.search(target):
            return [t for v in vals for t in expand_bound(pat.sub(lambda m: v, target), {k: x for k, x in bound.items() if k != var})]
    return [target]


_MOVES = re.compile(r"\b(cd|pushd)\s+[\"']?\$|\bgit\s+-C\s+[\"']?\$|\bcd\s+[^;&|\n]*/\$|\bworktree\s+remove\b[^;&|\n]*\$")


def moved_by_variable(command: str) -> list[str]:
    """`D=~/x; cd $D && …`, `for d in a b; do git -C "$d" …`: the line once per value, twenty at most."""
    if not _MOVES.search(command):
        return []
    texts = [_HERE.sub("$PWD", command)]
    for var, vals in bound_values(command).items():
        used = re.compile(r"\$(\{" + var + r"\}|" + var + r"(?![A-Za-z0-9_]))")
        vals = [re.sub(r"^\$(?:HOME\b|\{HOME\})", "~", v) for v in vals]
        known = [v for v in vals if not re.search(r"[$`]", v)]
        paths = [g for v in known for g in (sorted(glob.glob(os.path.expanduser(v)))[:20] if _GLOB_CHARS.search(v) else [v])]
        if paths and len(known) < len(vals):
            paths.insert(0, "$_unknown")  # a value read nowhere on the line is still judged as unknown
        if paths and used.search(command):
            texts = [used.sub(lambda _: v, t) for t in texts for v in paths][:20]
    return [t for t in texts if t != command]


def _strip_prefix(seg: list[str]) -> list[str]:
    """Drop leading env assignments and compound-command keywords. GIT_DIR= and
    GIT_WORK_TREE= become --git-dir/--work-tree on a git command (review of 77348ce)."""
    git_env = []
    while seg and (seg[0] in SHELL_KEYWORDS or re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", seg[0])):
        m = re.match(r"^GIT_(DIR|WORK_TREE)=(.*)$", seg[0], re.S)
        if m:
            git_env.append(f"--{'git-dir' if m.group(1) == 'DIR' else 'work-tree'}={m.group(2)}")
        seg = seg[1:]
    if git_env and seg and os.path.basename(seg[0]) == "git":
        seg = [seg[0], *git_env, *seg[1:]]
    return seg


_NAME_EQ = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*=")
UNRESOLVED = "__mamori_unresolved__"  # a `cd "$X"` component; a later `cd ..` takes it off


class ShellDirs:
    """The directory the shell is in, command after command: `cd`, `cd -`, `cd`
    alone (home), pushd/popd, and a `( … )` subshell whose `cd` ends with it.
    Review of 0601df8: a `cd` the shell undoes had moved the base for good.
    Like bash, `cd` arguments read from the logical directory (`cd link && cd ..`
    comes back next to the link), file paths from the physical one (`base`)."""

    def __init__(self, start: Path):
        self.log = self.base = start
        self.prev, self.dirs, self.sub = (start, start), [], []
        self.vars: dict = {}       # shell variables set in this command line
        self.exported: set = set()  # the ones a child process (git) sees

    def _state(self):
        return (self.log, self.base, dict(self.vars), set(self.exported))

    def _set(self, state) -> None:
        self.log, self.base, self.vars, self.exported = state

    def copy(self) -> "ShellDirs":
        c = ShellDirs(self.base)
        c.log, c.prev, c.dirs = self.log, self.prev, list(self.dirs)
        c.vars, c.exported = dict(self.vars), set(self.exported)
        return c

    def assign(self, seg: list[str]) -> None:
        """Record `VAR=val` alone, `export`/`declare -x`/`typeset -x`, `unset`: an exported
        GIT_DIR or GIT_WORK_TREE applies to every git command after it."""
        if seg and all(_NAME_EQ.match(t) for t in seg):
            for t in seg:
                k, _, v = t.partition("=")
                self.vars[k] = _pwd(v, self.base)
            return
        if not seg:
            return
        name, args = seg[0], seg[1:]
        if name in ("declare", "typeset"):
            if not any(a.startswith("-") and "x" in a for a in args):
                return
            name = "export"
        if name == "export":
            for a in args:
                if a.startswith("-"):
                    continue
                k, eq, v = a.partition("=")
                if eq:
                    self.vars[k] = _pwd(v, self.base)
                self.exported.add(k)
        elif name == "unset":
            for a in args:
                self.vars.pop(a, None)
                self.exported.discard(a)

    def git_env(self) -> list[str]:
        """The exported GIT_DIR / GIT_WORK_TREE as git options."""
        out = []
        for var, opt in (("GIT_DIR", "--git-dir"), ("GIT_WORK_TREE", "--work-tree")):
            if var in self.exported and var in self.vars:
                out.append(f"{opt}={self.vars[var]}")
        return out

    def sep(self, s: str) -> None:
        if s == "(":
            self.sub.append((self._state(), self.prev, list(self.dirs)))
        elif s == ")" and self.sub:
            st, self.prev, self.dirs = self.sub.pop()
            self._set(st)

    def run(self, name: str, args: list[str]) -> bool:
        """Apply a cd/pushd/popd; False for any other command."""
        if name not in ("cd", "pushd", "popd"):
            return False
        ops = [a for a in args if a != "--" and (a == "-" or not a.startswith("-"))]
        old = self._state()
        if name == "popd":
            if self.dirs:
                self._set(self.dirs.pop())
                self.prev = old
            return True
        if not ops:
            if name == "pushd":
                return True  # swaps the top two: rare, left as is
            log = Path.home()
        elif ops[0] == "-":
            log = self.prev[0]
        else:
            log = _resolve(ops[0], self.log)
            if log is None and not re.search(r"\$\(|`", ops[0]):  # a value set on the line, else one level per `$P`
                op = re.sub(r"\$(?:\{(\w+)\}|(\w+))", lambda m: self.vars.get(m[1] or m[2], m[0]), ops[0]) if ".." in ops[0] else ops[0]
                parts = [UNRESOLVED if "$" in c else c for c in op.split("/")]
                if parts[0] != UNRESOLVED and (UNRESOLVED not in parts or ".." not in parts):
                    log = _resolve("/".join(parts), self.log)
            if log is None:  # `cd "$X"`: somewhere below, unknown; `cd ..` comes back (review of cbcb1d3)
                log = Path(os.path.normpath(str(self.log / UNRESOLVED)))
        if name == "pushd":
            self.dirs.append(old)
        self.prev = old
        try:  # the kernel reads a later `..` in a file path from where a link leads
            phys = Path(os.path.realpath(log))
        except (OSError, ValueError):
            phys = log
        self.log, self.base = log, phys
        return True
# wait.sh is the one mamori ships (the wait guard recommends it) and timeout runs its
# command the same way: both are wrappers, or `wait.sh 60 -- git push -f` passes.
WRAPPERS = {"sudo", "env", "command", "nohup", "time", "nice", "exec", "xargs", "wait.sh", "timeout"}
SHELLS = {"sh", "bash", "zsh", "dash", "ksh"}
ANALYZED = {"git", "find"}
# What follows these is a path elsewhere (a container, another machine) or plain text
ELSEWHERE = {"docker", "podman", "nerdctl", "kubectl", "oc", "ssh", "adb", "lxc", "incus", "crictl", "chroot",
             "grep", "rg", "echo", "printf"}
_TAKES_NAME = {"-u", "-g", "-U", "-C", "-D", "-R", "-h", "--user", "--group", "--chdir", "--chroot", "--host"}
# Commands that can start mamori's CLI (6c): a wrapper is skipped up to them.
LAUNCHERS = {"mamori", "aly", "node", "bun", "deno", "npx", "pnpx", "bunx", "npm", "pnpm", "yarn"}
GIT_OPTS_WITH_ARG = {"-C", "-c", "--git-dir", "--work-tree", "--namespace",
                     "--config-env", "--super-prefix", "--exec-path"}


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


HEREDOC = re.compile(r"<<-?[ \t]*(?:(['\"])([^'\"\n]+)\1|(\\?)([A-Za-z_][\w.-]*))")


def heredoc_split(command: str) -> tuple[str, list[str]]:
    text, bodies = heredocs(command)
    return text, [b for b, _ in bodies]


def heredocs(command: str) -> tuple[str, list[tuple[str, bool]]]:
    """(command without heredoc bodies, each body and whether its end word is quoted). A body is data, not
    commands: an apostrophe in it must not break the parse, and a
    `git push -f` written into a note must not trip the guard."""
    lines, out, bodies, i = real_heredocs(command).split("\n"), [], [], 0
    while i < len(lines):
        line = lines[i]
        out.append(line)
        i += 1
        for m in HEREDOC.finditer(line):
            body = []
            word = m.group(2) or m.group(4)
            while i < len(lines) and not closes_heredoc(lines[i], word):
                body.append(lines[i])
                i += 1
            if i < len(lines) and lines[i].strip() != word:
                out.append(lines[i].strip()[len(word):])
            i += 1
            bodies.append(("\n".join(body).replace(_NOT_HD, "<"), bool(m.group(1) or m.group(3))))
    return "\n".join(out).replace(_NOT_HD, "<"), bodies


def strip_heredocs(command: str) -> str:
    return heredoc_split(command)[0]


@lru_cache(maxsize=64)
def strip_comments(command: str) -> str:
    """Drop unquoted `#` comments and turn unquoted newlines into `;`.

    A `#` starts a comment only at the start of a word, as in the shell
    (`a#b` is a word). Quotes and backslashes are honored.
    """
    out: list[str] = []
    quote = ""
    i = 0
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
            if command[i + 1] != "\n":  # backslash-newline = line continuation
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


@lru_cache(maxsize=64)
def pieces(command: str) -> tuple:
    """The line cut at each `;`, `&&`, `|`, `&` and newline outside quotes, the text left as typed."""
    out, start, quote, i = [], 0, "", 0
    while i < len(command):
        ch = command[i]
        if ch == "\\" and quote != "'":
            i += 2
            continue
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch in ";\n" or ch in "|&" and command[i - 1:i] != ">" and command[i:i + 2] != "&>":
            out.append(command[start:i])
            start = i + 1
        i += 1
    return (*out, command[start:])


# What a cut at the separators could misread: a substitution, a heredoc, a comment, a function, `read`.
_NOT_PLAIN = re.compile(r"""\$[({']|`|[<>]\(|<<|<&|\(\s*\)|\b(read|function)\b|(^|[\s;&|()])\#""")


# Commands that only store, print or search the text they are given.
_TEXT_ONLY = re.compile(r"^\s*(?:\w+=\S*\s+)*(?:echo|printf|grep|rg|git\s+(?:-C\s+\S+\s+)?(?:commit|tag|log|grep|show)|gh\s+(?:pr|issue|release))\b")
_KEEPS_BODY = re.compile(r"^\s*(?:\w+=\S*\s+)*(?:cat|tee|git|gh)\b")
# A command that could run text written or printed on the same line: read where a command stands, not in a file name.
_MAY_RUN = re.compile(
    r"(?:^|[;&|\n({`!]|\b(?:then|do|else|elif|if|while|until)\s|\s-(?:exec|ok)(?:dir)?\s)\s*"
    r"(?:\w+=\S*\s+|(?:sudo|env|command|nohup|time|nice|exec|timeout|\S*wait\.sh)\s+(?:(?:-\S+|\d\S*|--)\s+)*)*"
    r"(?:(?:\S*/)?(?:(?:ba|z|da|k|fi)?sh|busybox|eval|source|xargs|parallel|python[\d.]*|node|perl|ruby|deno|bun|osascript|php|make|crontab|trap|su)(?![\w./-])"
    r"|\.\s|[~.\w-]*/\S|\$)")
# The same through a launcher (`uv run bash x`, `sudo -u root bash`, `docker exec -i c sh`), or a quoted shell.
_RUNS_VIA = re.compile(
    r"(?:^|[;&|\n({])\s*(?:\w+=\S*\s+)*(?:sudo|doas|env|command|nohup|time|nice|ionice|exec|timeout|caffeinate|setsid|stdbuf|arch|chronic|flock|watch|script|pipx|uv|uvx|poetry|pipenv"
    r"|pdm|hatch|rye|conda|mise|asdf|direnv|nix(?:-shell)?|npx|(?:docker|podman|nerdctl)\s+(?:compose\s+)?(?:run|exec)|kubectl\s+(?:exec|run|debug)|ssh|[^\s;&|({]*wait\.sh)\s[^\n;&|]*?(?<![\w./-])(?:\S*/)?"
    r"(?:(?:ba|z|da|k|fi)?sh|python[\d.]*|node|perl|ruby|php)(?![\w./-]|\s+-m\s)"
    r"|(?:^|[;&|\n({])\s*['\"](?:\$|(?:[\w./-]*/)?(?:(?:ba|z|da|k|fi)?sh|python[\d.]*|node|perl|ruby)['\"])")
# The message of a commit, a pull request, a stash or a note is stored, whatever runs beside it.
_STORED = re.compile(r"^\s*(?:\w+=\S*\s+)*(?:git\s+(?:-[Cc]\s+\S+\s+)*(?:commit|tag|notes|stash|merge)|gh\s+(?:pr|issue|release)|glab\s+mr)\b")
_MESSAGE_DOC = re.compile(r"""((?:^|\s)(?:-\w*m|--message|--body|--title|-b|-t|-d)[ =]*)"\$\(\s*cat\s+<<-?\s*(['"]?)(\w+)\2\n([\s\S]*?)\n\s*\3\s*\)\s*\"""")
# An escaped character outside quotes is consumed on its own: a line of `\\"` with no closing quote stays linear.
_QUOTED = re.compile(r"""\\[\s\S]|(>\s*)?(?:\$'(?:\\[\s\S]|[^'\\])*'|'[^']*'|"(?:\\[\s\S]|[^"\\])*")""")


@lru_cache(maxsize=64)
def without_quoted_text(command: str) -> str:
    """The line without the text it only stores, prints or searches: the body of a heredoc written to a file, the
    message of a commit, the words of an `echo`. Left as typed as soon as something on the line could run text."""

    def blank(m: re.Match) -> str:
        t = m.group(0)
        return t if t[0] == "\\" or m.group(1) or "$(" in t or "`" in t or not re.search(r"\s", t) else '"-"'
    command = _MESSAGE_DOC.sub(lambda m: m[0] if not m[2] and re.search(r"\$\(|`", m[4]) else m[1] + '"-"', command)
    if "<<" not in command:
        for p in pieces(command):
            if _STORED.match(p):
                command = command.replace(p, _QUOTED.sub(blank, p))
    text = strip_heredocs(command)
    if _MAY_RUN.search(unquoted(text)) or _RUNS_VIA.search(text):
        return command
    parts = pieces(text)
    if text != command and not all(_KEEPS_BODY.match(p) for p in parts if "<<" in p):
        return command
    for p in parts:
        if _TEXT_ONLY.match(p):
            text = text.replace(p, _QUOTED.sub(blank, p))
    return text


_GUARDED_NAME = re.compile(r"wiki|claude|codex|agents|opencode|mamori|\.aly", re.IGNORECASE)


def in_one_command(rule: re.Pattern, command: str) -> bool:
    """`mv a b && grep x AGENTS.md` moves a, not AGENTS.md: a rule that reads the raw text reads one
    command at a time (measured on 24/12: that refusal left a task unfinished). Plain lines only; on
    the others the rule reads the whole line, as before 0.5.4."""
    if not _GUARDED_NAME.search(command):  # a 100 KB line that names none of them is not read further
        return False
    command = without_quoted_text(command)
    if _NOT_PLAIN.search(command):
        return rule.search(command) is not None
    return any(rule.search(p) for p in pieces(command))


def shell_c_index(seg: list[str]) -> int | None:
    """Index of the -c of `sh -c "..."`, its combined forms included (`bash -lc`,
    `sh -ec`: review of 07c4a83 — only a lone -c used to be re-parsed)."""
    if not seg or os.path.basename(seg[0]) not in SHELLS:
        return None
    return next((i for i, t in enumerate(seg[1:5], 1)
                 if re.fullmatch(r"-[a-zA-Z]*c[a-zA-Z]*", t)), None)


def simple_commands(command: str, depth: int = 0, dirs: "ShellDirs | None" = None,
                    bases: list | None = None) -> list[list[str]]:
    """Split a command line into simple commands (token lists), recursing into
    `sh -c "..."` wrappers, with env assignments, keywords and wrappers stripped.
    With `dirs`, `bases` gets the directory each returned command runs in."""
    text = _protect(strip_comments(strip_heredocs(command)))
    tokens = _shell_tokens(text)
    if tokens is None:
        tokens = text.split()
    segments: list[tuple[str, list[str]]] = [("", [])]
    for tok in tokens:
        if tok in SEPARATORS:
            segments.append((tok, []))
        else:
            segments[-1][1].append(_unprotect(tok))
    result: list[list[str]] = []
    for sep, seg in segments:
        if dirs is not None:
            dirs.sep(sep)
            dirs.assign(seg)
        seg = _strip_prefix(seg)
        if seg and os.path.basename(seg[0]) in WRAPPERS:
            # `sudo -u root git ...`, `env -i X=1 find ...`: wrapper options
            # may take arguments, so jump to the first command we analyze.
            names = ANALYZED | SHELLS | LAUNCHERS | {"rm", "unlink", "shred", "mv", "rsync"}
            hit = next((i for i, t in enumerate(seg) if os.path.basename(t).lower() in names), None)
            if hit is not None and os.path.basename(seg[hit]).lower() in ("rm", "unlink", "shred", "mv", "rsync"):
                # `timeout 60 kubectl exec p -- rm /data/lock`: not a file of this machine
                hit = next((i for i in range(1, hit) if os.path.basename(seg[i]) in ELSEWHERE
                            and seg[i - 1] not in _TAKES_NAME), hit)
            chdir = None
            if hit is not None and os.path.basename(seg[0]) == "env":
                # `env -C ../front git reset --hard`: git runs in that directory (review of cc3a6c0)
                for k, t in enumerate(seg[1:hit], 1):
                    if t in ("-C", "--chdir") and k + 1 < hit:
                        chdir = seg[k + 1]
                    elif t.startswith("--chdir="):
                        chdir = t[len("--chdir="):]
                    elif t.startswith("-C") and len(t) > 2:
                        chdir = t[2:]
            seg = seg[hit:] if hit is not None else []
            if chdir and seg and os.path.basename(seg[0]) == "git":
                seg = [seg[0], "-C", chdir, *seg[1:]]
        if not seg:
            continue
        if dirs is not None and os.path.basename(seg[0]) == "git" and dirs.git_env():
            seg = [seg[0], *dirs.git_env(), *seg[1:]]  # a prefix GIT_DIR= comes after: it wins
        if seg[0] == "eval" and depth < 3:
            result.extend(simple_commands(" ".join(seg[1:]), depth + 1, dirs, bases))
            continue
        ci = shell_c_index(seg)
        if ci is not None and depth < 3:
            if ci + 1 < len(seg):  # a child shell: its `cd` does not come back
                result.extend(simple_commands(seg[ci + 1], depth + 1, dirs.copy() if dirs else None, bases))
            continue
        if dirs is not None and bases is not None:
            bases.append(dirs.base)
        result.append(seg)
        if dirs is not None:
            dirs.run(os.path.basename(seg[0]), seg[1:])
    return result


def short_flag(tok: str, letter: str) -> bool:
    return tok.startswith("-") and not tok.startswith("--") and letter in tok[1:]


# Git's own commands: never an alias (git refuses an alias that shadows one), so no lookup.
GIT_BUILTINS = {"add", "am", "apply", "bisect", "blame", "branch", "checkout", "cherry-pick", "clean", "clone",
                "commit", "config", "describe", "diff", "fetch", "grep", "init", "log", "ls-files", "merge", "mv",
                "notes", "pull", "push", "rebase", "reflog", "remote", "reset", "restore", "revert", "rev-parse",
                "rm", "show", "stash", "status", "submodule", "switch", "tag", "worktree"}


@lru_cache(maxsize=256)
def _alias_config(name: str, where: str) -> str | None:
    try:
        r = subprocess.run(["git", "-C", where, "config", "--get", f"alias.{name}"], capture_output=True,
                           text=True, timeout=3, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return None
    return r.stdout.strip() or None if r.returncode == 0 else None


def git_alias(name: str, repo: Path, inline: dict, pending: dict | None) -> str | None:
    """What `git <name>` runs when <name> is an alias (0.5.2, a colleague's review: `git pf` and
    `git -c alias.x=… x` pushed by force unseen): -c alias.* of this call, an alias defined earlier
    in the same command, then the repo's git config (user and system included)."""
    if name in inline:
        return inline[name]
    if pending and name in pending:
        return pending[name]
    if name in GIT_BUILTINS or name.startswith("-"):
        return None
    where = repo
    while not where.is_dir() and where != where.parent:  # a repo the call creates first: its parent's config
        where = where.parent
    return _alias_config(name, str(where))


def git_invocation(seg: list[str], root: Path, pending: dict | None = None,
                   depth: int = 0) -> tuple[str, list[str], Path] | None:
    """(subcommand, args, repo dir) for a git simple command, else None. An alias is expanded
    (`!cmd` shell aliases too, when they run git), up to three levels."""
    if os.path.basename(seg[0]) != "git":
        return None
    repo = root
    inline = {}
    git_dir = work_tree = None
    i = 1
    while i < len(seg) and seg[i].startswith("-"):
        opt = seg[i]
        m = re.match(r"(--git-dir|--work-tree)=(.*)$", opt, re.S)
        if m:  # --git-dir=../front/.git: the command runs on that repo (review of cc3a6c0)
            opt, val, step = m.group(1), m.group(2), 1
        else:
            val, step = (seg[i + 1] if i + 1 < len(seg) else None), 2
        if opt in ("--git-dir", "--work-tree") and val is not None:
            target = Path(os.path.expandvars(os.path.expanduser(_pwd(val, repo))))
            target = target if target.is_absolute() else repo / target
            if opt == "--work-tree":
                work_tree = target
            else:
                git_dir = target
            i += step
            continue
        if opt in GIT_OPTS_WITH_ARG and i + 1 < len(seg):
            if opt == "-C":
                target = Path(os.path.expandvars(os.path.expanduser(_pwd(seg[i + 1], repo))))
                repo = target if target.is_absolute() else repo / target
            elif opt == "-c":
                m = re.match(r"(?i)alias\.([^=]+)=(.*)$", seg[i + 1], re.S)
                if m:
                    inline[m.group(1)] = m.group(2)
            i += 2
            continue
        i += 1
    if i >= len(seg):
        return None
    if work_tree is not None:
        repo = work_tree
    elif git_dir is not None:
        repo = git_dir.parent if git_dir.name == ".git" else git_dir
    sub, rest = seg[i], seg[i + 1:]
    value = git_alias(sub, repo, inline, pending) if depth < 3 else None
    if value:
        try:
            words = shlex.split(value.lstrip("!"))
        except ValueError:
            words = value.lstrip("!").split()
        if value.startswith("!"):
            # A shell alias: every git command in it (`!cd "$GIT_PREFIX" && git push -f`); a push first.
            # The call's own arguments go after the whole alias, so to its last command.
            parts = [pt for pt in simple_commands(value[1:]) if pt and os.path.basename(pt[0]) == "git"]
            found = []
            for k, part in enumerate(parts):
                inner = git_invocation([*part, *rest] if k == len(parts) - 1 else part, repo, pending, depth + 1)
                if inner:
                    found.append(inner)
            push = [f for f in found if f[0] == "push"]
            return (push or found or [(sub, rest, repo)])[0]
        if words:
            inner = git_invocation(["git", *words, *rest], repo, pending, depth + 1)
            if inner:
                return inner
    return sub, rest, repo


def git_alias_defined(sub: str, args: list[str]) -> tuple[str, str] | None:
    """`git config [--global…] alias.<name> <value>`: the alias this call defines."""
    if sub != "config":
        return None
    plain = [a for a in args if not a.startswith("-")]
    if plain and plain[0] == "set":  # git >= 2.46: git config set alias.x 'push -f'
        plain = plain[1:]
    if len(plain) >= 2 and plain[0].lower().startswith("alias."):
        return plain[0][6:], plain[1]
    return None


def git_force_push(args: list[str]) -> bool:
    if any(a == "--force" or short_flag(a, "f") for a in args):
        return True  # --force overrides a --force-with-lease given alongside
    lease = any(a.startswith("--force-with-lease") for a in args)
    if lease:
        return False
    return "--mirror" in args or any(a.startswith("+") for a in args)


def _git_says(repo: Path, *args: str) -> str | None:
    """What a git command that only reads answers, None when it fails."""
    try:
        r = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, timeout=5)
        return r.stdout if r.returncode == 0 else None
    except (OSError, ValueError, subprocess.SubprocessError):
        return None


def takes_files_back(args: list[str], repo: Path) -> bool:
    """`git checkout src/a.txt`, `src/` or `HEAD~1 src/*.txt` puts the committed files back, as with `--`:
    True when one of the files named has uncommitted changes. A name that is also a branch is the branch."""
    if any(a in ("-b", "-B", "--orphan", "-t", "--track", "--detach", "-p", "--patch") for a in args):
        return False
    side = bool({"--ours", "--theirs"} & set(args))
    cut = args.index("--") if "--" in args else len(args)
    words = [a for a in args[:cut] if not a.startswith("-")]
    named = args[cut + 1:]

    def on_disk(a: str) -> bool:
        try:
            return (repo / a).exists() or bool(_GLOB_CHARS.search(a)) and any(repo.glob(a))
        except (OSError, ValueError, NotImplementedError, IndexError):
            return False
    rev = words[0] if words and not side and _git_says(repo, "rev-parse", "--verify", "-q", words[0] + "^{commit}") else None
    words = words[1:] if rev else words
    if side:  # names that cannot be read (`$f`, `$(...)`, `{a,b}`, none: xargs) may be any file
        paths = words + named
        if not paths or any(re.search(r"[$`{]", a) for a in paths):
            paths = [":/"]
    else:
        paths = [a for a in words + named if on_disk(a) or a.startswith(":")]
    if not paths:
        return False
    changed = (_git_says(repo, "status", "--porcelain", "--untracked-files=no", "--", *paths) or "").splitlines()
    if side:  # one side of a conflict: the file in conflict is what it is for
        changed = [c for c in changed if "U" not in c[:2] and c[:2] not in ("AA", "DD")]
    if rev is None:  # the files come from the index: what is staged stays
        return any(c[1:2] not in (" ", "") for c in changed)
    if changed:
        return True
    # A file git does not track here, and that the other revision holds, is overwritten.
    own = set((_git_says(repo, "ls-files", "--others", "-z", "--", *paths) or "").split("\0")) - {""}
    return bool(own) and not own.isdisjoint((_git_says(repo, "ls-tree", "-r", "-z", "--name-only", rev) or "").split("\0"))


def git_discards_work(sub: str, args: list[str], repo: Path) -> bool:
    """Commands that erase uncommitted work (checked against a dirty tree)."""
    if sub == "clean":
        return any(a == "--force" or short_flag(a, "f") for a in args)
    if sub == "reset":
        return "--hard" in args or "--merge" in args
    if sub == "checkout":
        if {"--ours", "--theirs"} & set(args):
            return takes_files_back(args, repo)
        return any(a in ("--force", "--", ".") or short_flag(a, "f") for a in args) or takes_files_back(args, repo)
    if sub == "switch":
        return any(a in ("--force", "--discard-changes") or short_flag(a, "f") for a in args)
    if sub == "restore":
        kept = "--staged" in args or any(short_flag(a, "S") for a in args)
        return not kept or "--worktree" in args or any(short_flag(a, "W") for a in args)
    if sub == "stash":
        return bool(args) and args[0] in ("drop", "clear")
    if sub == "rm":
        return any(a == "--force" or short_flag(a, "f") for a in args)
    return False


def git_deletes_unmerged_branch(sub: str, args: list[str]) -> bool:
    if sub != "branch":
        return False
    if any(a == "-D" or (short_flag(a, "D")) for a in args):
        return True
    deleting = any(a == "--delete" or short_flag(a, "d") for a in args)
    forcing = any(a == "--force" or short_flag(a, "f") for a in args)
    return deleting and forcing


def find_escapes(seg: list[str], root: Path, cd_out: str | None = None, base: Path | None = None) -> str | None:
    """A `find` that deletes (`-delete`, `-exec rm`) from a start path outside
    the project. Start paths are the args before the first expression; after a
    `cd` out of the project, relative start paths escape too."""
    if os.path.basename(seg[0]) != "find":
        return None
    if not find_deletes(seg):
        return None
    starts = []
    for a in seg[1:]:
        if a.startswith("-") and a not in ("-H", "-L", "-P") or a in ("(", "!"):
            break
        if a not in ("-H", "-L", "-P"):
            starts.append(a)
    for start in starts or ["."]:
        if base is not None:  # the directory the shell is in (session cwd, moved by `cd`)
            full = _resolve(start, base)  # `$HOME/x` is absolute (review of 0601df8)
            if full is not None and other_folder(full, root):
                continue  # the folder as a whole: whole_project
            if full is not None and rm_in_temp(Path(os.path.realpath(full)), root):
                continue  # under a temp folder, as for `rm -rf`
            if full is not None and (outside_project(str(full), root)
                                     or behind_link(str(full), root, removed=not start.endswith("/") and not {"-L", "-H"} & set(seg))):
                return start
            continue
        if outside_project(start, root):
            return start
        if cd_out and not os.path.isabs(os.path.expanduser(start)):
            return f"{start} after `cd {cd_out}`"
    return None


FIND_FILTERS = re.compile(r"^-(i?name|i?path|i?wholename|i?regex|i?lname|[acm](min|time|newer)|newer\w*|size|empty|user|group|perm|inum"
                          r"|links|xtype|samefile|nouser|nogroup)$")


_GIT_CORE = {"objects", "refs", "head", "packed-refs", "*"}
_HERE = re.compile(r"\$\(\s*(pwd|git rev-parse --show-toplevel)\s*\)|`\s*(pwd|git rev-parse --show-toplevel)\s*`")


def whole_project(command: str, root: Path, cwd: Path) -> str | None:
    """A command that takes away the project itself, a repo of a product folder, a folder opened with `also` or a
    repo in it, history included: `rm -rf .git`, `rm -rf ./*`, `mv .git x`, `rsync --delete`, `find . -delete` with
    nothing to narrow it, `shutil.rmtree`. Loop values, braces, globs and links are followed."""
    if not re.search(r"\b(rm|mv|find|rsync|rmtree|rmSync|rmdirSync)\b", command):
        return None
    bodies = heredoc_split(command)[1]
    repos = [(p[2:] if p.startswith("./") else p).strip("/") for p in workspace_repos(root)]
    command = _HERE.sub("$PWD", command)
    command = _spread(strip_heredocs(command)) or command
    bound = bound_values(command)

    def is_repo(d: Path, moved: bool) -> bool:
        if d == root or other_folder(d, root, whole=True):
            return True
        if other_folder(d, root):
            return holds_repo(d)
        return not moved and bool(repos) and root in d.parents and any(
            fnmatch.fnmatchcase(d.relative_to(root).as_posix(), p) for p in repos)

    def takes_all(t: str, base: Path, follow: bool = False, moved: bool = False) -> bool:
        for x in expand_bound(t, bound):
            full = _resolve(x, base)
            if full is None:
                continue
            for p in {full, *map(Path, _globbed(str(full)))}:
                if root in p.parents and not repos and not follow and not x.endswith("/") and ".git" not in str(p).lower() \
                        and p.name != "*" and not p.is_symlink() and p.parent.resolve() == p.parent:
                    continue  # a plain path inside the project
                try:
                    forms = {p, p.parent.resolve() / p.name} | ({p.resolve()} if follow or x.endswith("/") else set())
                except (OSError, RuntimeError):
                    forms = {p}
                for d in forms:
                    low = [x.lower() for x in d.parts]
                    if ".git" in low:  # .git/HEAD, .git/objects/*, .git/refs/heads: the history as well
                        at = len(low) - 1 - low[::-1].index(".git")
                        rest = low[at + 1:]
                        if rest and rest[0] in _GIT_CORE and not rest[-1].endswith(".lock") and (
                                len(rest) == 1 or len(rest) == 2 and rest[0] in ("objects", "refs")):
                            d = Path(*d.parts[:at + 1])
                    history = d.name.lower() in (".git", ".git*")
                    if history or d.name == "*":
                        d = d.parent
                    if is_repo(canonical(d, root), moved and not history):
                        return True
        return False

    bases: list = []
    found: tuple = ()  # the `find` just before, for `find … | xargs rm -rf`
    for seg, base in zip(simple_commands(command, dirs=ShellDirs(cwd), bases=bases), bases):
        name = os.path.basename(seg[0])
        fed, found = found, (seg, base) if name == "find" else ()
        if fed and name in ("rm", "unlink") and "xargs" in command and set(rm_operands(seg[1:])) <= {"{}", "%"}:
            (seg, base), name = fed, "find"
        if name == "rm":
            deep = any(short_flag(a, "r") or short_flag(a, "R") or a.startswith("--r") for a in seg[1:])
            for t in rm_operands(seg[1:]):
                if (deep or ".git/" in t.lower()) and takes_all(t, base):
                    return f"rm {t}"
        elif name == "mv":
            into = next((i for i, a in enumerate(seg) if a in ("-t", "--target-directory")), None)
            words = [a for i, a in enumerate(seg) if i and not a.startswith("-") and (into is None or i != into + 1)]
            for t in words if into or any(a.startswith("--target-directory=") for a in seg) else words[:-1]:
                if takes_all(t, base, moved=True):
                    return f"mv {t}"
        elif name == "find" and (fed or find_deletes(seg)):
            names = [b for a, b in zip(seg, seg[1:]) if a in ("-name", "-iname")]
            trees = "-delete" not in seg and any(short_flag(a, "r") or short_flag(a, "R") or a == "--recursive" for a in seg)
            top_files = "-maxdepth" in seg and ("-type", "f") in zip(seg, seg[1:])
            # `! -name src` keeps src and takes the rest, .git included
            narrowed = top_files or any((FIND_FILTERS.match(a) or a == "-type" and b in ("l", "p", "s")) and (o not in ("!", "-not") or ".git" in b)
                                        for o, a, b in zip(seg, seg[1:], [*seg[2:], ""]))
            for t in find_starts(seg) if trees or fed else []:  # a repo of the folder, named
                if any(takes_all(f"{t}/{d}{n}", base, follow=True) for n in names if n not in (".git", "*") for d in ("", "*/")):
                    return f"find {t}, which reaches a whole repo"
            if {".git", "*"} & set(names) and not {"-prune", "!", "-not"} & set(seg):
                narrowed = bool(set(names) - {".git", "*"}) or any(_FIND_PART.match(a) for a in seg)
            for t in find_starts(seg) if not narrowed else []:
                if takes_all(t, base, follow=True):
                    return f"find {t}, with nothing to narrow it"
        elif name == "rsync" and any(a.startswith("--del") for a in seg):
            spared = re.search(r"--exclude[= ]['\"]?/?\.git\b|--exclude-from|--dry-run", " ".join(seg)) or any(short_flag(a, "n") for a in seg[1:])
            end = next((i for i, a in enumerate(seg) if re.match(r"^(\d*[<>]|&>)", a)), len(seg))  # `. 2>/dev/null`
            words = [a for a in seg[1:end] if not a.startswith("-")]
            words = words[:-1] if end < len(seg) and seg[end - 1] in ("1", "2") else words
            if not spared and words and takes_all(words[-1], base, follow=True):
                return f"rsync --delete to {words[-1]}"
        elif name in INTERPRETERS or re.match(r"^(python[\d.]*|node\d*)$", name):
            for code in seg[1:] if {"-c", "-e", "--eval"} & set(seg) else bodies:
                for t in _RMTREE.findall(code):
                    if takes_all(t, base):
                        return f"rmtree {t}"
    return None


_RMTREE = re.compile(r"""\b(?:rmtree|rmSync|rmdirSync)\s*\(\s*(?:[\w.]+\(\s*){0,2}\\?['"]([^'"\n\\]+)""")
_FIND_PART = re.compile(r"^-(i?path|i?wholename|i?regex|empty|size|newer\w*|[acm](min|time))$")
_GENERATED = {"node_modules", ".venv", "venv", ".terraform", "build", "dist", "target", "_deps", ".tox", ".cache"}


@lru_cache(maxsize=1024)
def holds_repo(d: Path) -> bool:
    """A git repo is `d` or lies in it, three levels down at most, 300 folders read at most; the clones that a build or
    a package manager leaves in its own folder do not count."""
    if (d / ".git").exists():
        return True
    level, read = [] if d.name in _GENERATED else [d], 0
    for _ in range(3):
        below = []
        for x in level:
            read += 1
            if read > 300:
                return False
            try:
                below += [Path(e.path) for e in os.scandir(x) if e.name not in _GENERATED and e.is_dir(follow_symlinks=False)]
            except OSError:
                pass
        if any((y / ".git").exists() for y in below):
            return True
        level = below
    return False


def find_deletes(seg: list[str]) -> bool:
    return "-delete" in seg or any(
        a in ("-exec", "-execdir", "-ok", "-okdir") and i + 1 < len(seg)
        and os.path.basename(seg[i + 1]) in ("rm", "shred", "unlink")
        for i, a in enumerate(seg)
    )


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


def project_root(event: dict) -> Path:
    root = os.environ.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or "/"
    try:
        return mamori_root(Path(root).resolve())
    except (OSError, RuntimeError):
        return Path("/")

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


def other_folder(path: Path, root: Path, whole: bool = False, removed: bool = False) -> bool:
    """`path` is in a folder the human opened, links followed (a link that leads out of it does not count).
    With `whole`: it is that folder itself. With `removed`: deleting a link takes the link, not what it leads to."""
    folders = other_folders(root)

    def held(p: Path) -> bool:
        return any((len(p.parts) == len(f) if whole else len(p.parts) >= len(f))
                   and all(fnmatch.fnmatchcase(x, y) for x, y in zip(p.parts, f)) for f in folders)

    try:
        return bool(folders) and held(path) and held(path.parent.resolve() / path.name if removed else path.resolve())
    except (OSError, RuntimeError):
        return False


def behind_link(path: str, root: Path, removed: bool = False) -> str | None:
    """Where a path written inside the project really lands when a symbolic link of the repo leads out
    of it (temp dirs excepted), else None. Removing a link removes the link: only its parents count.
    `node_modules` is left out: shared by a link between worktrees or packages, and rebuilt by an install."""
    try:
        p = Path(path)
        if "node_modules" in p.parts or GONE & {p, *p.parents}:
            return None
        real = p.parent.resolve() / p.name if removed else p.resolve()
        home = root.resolve()
        if real == home or home in real.parents or not outside_project(str(real), home):
            return None
        return None if allowed_outside(str(real), home) and not temp_sibling(str(real), home) else str(real)
    except (OSError, RuntimeError, ValueError):
        return None


def canonical(path: Path, root: Path) -> Path:
    """The same path named from `root` when it reaches the project by another name (a link to the
    repo, /tmp for /private/tmp); unchanged otherwise. Its last part is not followed."""
    if path == root or root in path.parents:
        return path
    try:
        return root / (path.parent.resolve() / path.name).relative_to(root.resolve())
    except (OSError, RuntimeError, ValueError):
        return path


GONE: set = set()  # links of the repo this line removes: what comes after no longer goes through them


def links_removed(command: str, cwd: Path, root: Path) -> set:
    bases: list = []
    out = set()
    for seg, base in zip(simple_commands(command, dirs=ShellDirs(cwd), bases=bases), bases):
        if os.path.basename(seg[0]) in ("rm", "unlink"):
            for t in seg[1:]:
                full = _resolve(t, base) if not t.startswith("-") and not t.endswith("/") else None
                if full is not None and full.is_symlink():
                    out.add(canonical(full, root))
    return out


def link_note(target: str, base: Path, root: Path) -> str:
    full = _resolve(target, base)
    real = behind_link(str(full), root) if full is not None and not outside_project(str(full), root) else None
    return f"\nA symbolic link of the repo leads there: {real}" if real else ""


def outside_project(target: str, root: Path) -> bool:
    """True if a path token escapes the project root (or is home/rootfs)."""
    expanded = os.path.expandvars(os.path.expanduser(target))
    try:
        path = Path(expanded)
        if not path.is_absolute():
            path = root / path
        resolved = Path(os.path.normpath(str(path)))
        resolved.relative_to(root)
        return False
    except ValueError:
        return canonical(resolved, root) == resolved
    except (OSError, RuntimeError):
        return True  # unresolvable target: treat as suspicious


def _tokens(command: str) -> list[str]:
    try:
        return shlex.split(command)
    except ValueError:
        return command.split()


def rm_forcing(args: list[str]) -> bool:
    """rm with -r/-R/-f, `--recursive`, `--force` or an abbreviation of them."""
    for a in args:
        if a == "--":
            return False
        if a.startswith("--"):
            name = a[2:].split("=", 1)[0]
            if name and ("recursive".startswith(name) or "force".startswith(name)):
                return True
        elif a.startswith("-") and len(a) > 1 and set(a[1:]) & set("rRf"):
            return True
    return False


def rm_operands(args: list[str]) -> list[str]:
    out, after = [], False
    for a in args:
        if after or a == "-" or not a.startswith("-"):
            out.append(a)
        elif a == "--":
            after = True
    return out


def find_starts(seg: list[str]) -> list[str]:
    """Start paths of a `find` command (the args before the first expression)."""
    starts = []
    for a in seg[1:]:
        if a.startswith("-") and a not in ("-H", "-L", "-P") or a in ("(", "!"):
            break
        if a not in ("-H", "-L", "-P"):
            starts.append(a)
    return starts or ["."]


def xargs_replace(opts: list[str]) -> str | None:
    """The replace string of `xargs -I X` / `-J X` / `-i` / `--replace[=X]`."""
    for j, o in enumerate(opts):
        if o in ("-I", "-J") and j + 1 < len(opts):
            return opts[j + 1]
        if (o.startswith("-I") or o.startswith("-J")) and len(o) > 2:
            return o[2:]
        if o == "-i" or o == "--replace":
            return "{}"
        if o.startswith("--replace="):
            return o.split("=", 1)[1]
    return None


# Temp dirs are scratch for rm, as for writes (guard_write): strictly below one
# of them, never a directory that holds the project, never a sibling of a project
# that lives in a per-run temp dir (temp_sibling).
USER_TEMP_DIR = re.compile(r"^/(?:private/)?var/folders/[A-Za-z0-9_+-]+/[A-Za-z0-9_+-]+/[TC]/.")


def job_temps() -> list[str]:
    """`~/.claude/jobs/<id>/tmp`, the temp folder Claude Code gives each background session. Two refusals in three,
    outside our own work on the guards, were about it (a month of commands replayed on 25/12)."""
    home = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
    return [d for d in glob.glob(os.path.join(home, "jobs", "*", "tmp")) if not os.path.islink(d)]


def _rm_temp_roots() -> list[Path]:
    out = []
    for t in {tempfile.gettempdir(), os.environ.get("TMPDIR") or "/tmp", "/tmp", "/private/tmp", *job_temps()}:
        try:
            r = Path(t).resolve()
        except (OSError, RuntimeError):
            continue
        if r == Path(r.anchor) or r == Path.home() or r in Path.home().parents:
            continue
        out.append(r)
    return out


def rm_in_temp(path: Path, root: Path) -> bool:
    try:
        real = path.resolve()
    except (OSError, RuntimeError):
        return False
    for p in {path, real}:
        if p == root or p in root.parents:
            return False
    below = any(t in real.parents for t in _rm_temp_roots()) or any(
        USER_TEMP_DIR.match(str(p)) for p in (path, real))
    return below and not temp_sibling(str(real), root)


def rm_escape(target: str, cwd: Path, root: Path) -> bool:
    """True if an rm target lands outside the project and outside temp."""
    expanded = os.path.expandvars(os.path.expanduser(_pwd(target, cwd)))
    p = Path(expanded)
    if not p.is_absolute():
        p = cwd / p
    p = canonical(Path(os.path.normpath(str(p))), root)
    if p == root or root in p.parents:
        return behind_link(str(p), root, removed=not target.endswith("/")) is not None
    if other_folder(p, root, removed=not target.endswith("/")) and p not in root.parents:
        return False  # the folder as a whole, and the repos in it: whole_project
    return not rm_in_temp(p, root)


def _lex(text: str) -> list[tuple[str, list[str]]] | None:
    """(separator before, words) for each simple command of `text`, redirections
    and their targets dropped (`2> /dev/null` is not an argument)."""
    segs = _segments_with_redirects(text, keep_separators=True)
    if segs is None:
        return None
    return [(sep, [w for w in words if w != "<<"]) for words, _, sep in segs]


def rm_check(command: str, root: Path, cwd: Path | None = None, depth: int = 0,
             fed: tuple | None = None, found: list[int] | None = None,
             dirs: "ShellDirs | None" = None) -> str | None:
    """A block message for an rm -r/-f whose targets leave the project (temp
    dirs excepted) or cannot be read, else None. Read per simple command: a
    separator (`;`, newline, `&&`, `||`, `|`) ends the rm, a redirection is not a
    target, `cd` moves the base of relative targets. `found` counts the rm
    commands read (the caller compares with what the raw text holds)."""
    dirs = dirs or ShellDirs(cwd or root)
    bound = bound_values(command)
    segs = _lex(strip_comments(strip_heredocs(command)))
    if segs is None:
        return None
    prev: tuple[list[str], Path] | None = None
    for sep, seg in segs:
        dirs.sep(sep)
        seg = _strip_prefix(seg)
        cwd = dirs.base
        producer = prev if sep in ("|", "|&") else None
        feed = fed
        if seg and os.path.basename(seg[0]) in WRAPPERS:
            hit = next((j for j, t in enumerate(seg) if os.path.basename(t) in {"rm", "eval", "find"} | SHELLS), None)
            wrappers = seg[:hit] if hit is not None else seg
            x = next((j for j, t in enumerate(wrappers) if os.path.basename(t) == "xargs"), None)
            if x is not None:
                feed = (wrappers[x + 1:], producer)
            seg = seg[hit:] if hit is not None else []
        prev = (seg, cwd)
        if not seg:
            continue
        name = os.path.basename(seg[0])
        if dirs.run(name, seg[1:]):
            continue
        if name == "eval" and depth < 3:
            hit = rm_check(" ".join(seg[1:]), root, cwd, depth + 1, feed, found, dirs)
            if hit:
                return hit
            continue
        ci = shell_c_index(seg)
        if ci is not None and depth < 3:
            if ci + 1 < len(seg):
                hit = rm_check(seg[ci + 1], root, cwd, depth + 1, feed, found, dirs.copy())
                if hit:
                    return hit
            continue
        if name == "find":
            # `find . -name __pycache__ -exec rm -rf {} +` (review of cbcb1d3): the rm acts on what
            # find finds, under its start paths; those are what decides.
            n = len(RM_RF.findall(" ".join(seg) + " "))
            if n and any(a in ("-exec", "-execdir", "-ok", "-okdir") for a in seg):
                for st in find_starts(seg):
                    full = _resolve(st, cwd)
                    if full is None or rm_escape(str(full), cwd, root):
                        return ("BLOCKED: `find … -exec rm -rf` starts from a path outside the project "
                                f"or that cannot be read ({st}).\n"
                                "Run it from a path inside the repo, or ask the human to run it.")
                if found is not None:
                    found[0] += n
            continue
        if name != "rm" or not rm_forcing(seg[1:]):
            continue
        if found is not None:
            found[0] += 1
        targets = [(t, cwd) for t in rm_operands(seg[1:])]
        if feed is not None:
            opts, src = feed
            repl = xargs_replace(opts)
            targets = [(t, c) for t, c in targets if "{}" not in t and (repl is None or repl not in t)]
            if not src or not src[0] or os.path.basename(src[0][0]) != "find":
                what = " ".join(src[0]) if src and src[0] else "stdin"
                return ("BLOCKED: `rm -rf` run by xargs: its targets come from "
                        f"`{what}`, which this guard cannot read.\n"
                        "Use `find <dir-in-repo> … -delete`, `find … | xargs rm` from a "
                        "directory inside the repo, or a plain `rm -rf <path>`; or ask "
                        "the human to run it.")
            targets += [(s, src[1]) for s in find_starts(src[0])]
        if not targets:
            return ("BLOCKED: `rm -rf` detected but its targets cannot be "
                    f"analyzed.\n"
                    "Rewrite it as a plain `rm -rf <path>` inside the repo, or "
                    "ask the human to run it.")
        for target, base in targets:
            if any(rm_escape(t, base, root) for t in expand_bound(target, bound)):
                moved = f", from {base}" if base != root and not os.path.isabs(os.path.expanduser(target)) else ""
                return ("BLOCKED: `rm -rf` targets a path outside the project "
                        f"directory ({target}{moved}).{link_note(target, base, root)}\nProject root: {root}\n"
                        "Recursive force-delete is only allowed inside the repo "
                        "(and in temp dirs). If this is genuinely needed, ask the "
                        "human to run it.")
    return None


# Commands whose words are text to look for or to record, never run; and those that may read their output.
SEARCHERS = {"grep", "egrep", "fgrep", "rg"}
GIT_TEXT = {"commit", "log", "grep"}
TEXT_READERS = SEARCHERS | {"head", "tail", "wc", "sort", "uniq", "cut", "cat", "nl"}


def rm_only_quoted(command: str) -> int:
    """How many `rm -rf` of the line are only quoted: searched for (`grep -rn 'rm -rf /' docs`) or
    written in a commit message. 0 as soon as something on the line could run that text: a
    substitution, a pipe into anything but a text reader, an output kept in a file."""
    text = strip_comments(strip_heredocs(command))
    if re.search(r"`|\$\(|[<>]\(", text):
        return 0
    segs = _segments_with_redirects(text, keep_separators=True)
    if segs is None:
        return 0
    count = 0
    for words, redirects, sep in segs:
        seg = _strip_prefix(words)
        name = os.path.basename(seg[0]) if seg else ""
        if any(r != "/dev/null" for r in redirects) or (sep in ("|", "|&") and name not in TEXT_READERS):
            return 0
        args = seg[1:]
        if name == "git":
            while args[:1] == ["-C"]:
                args = args[2:]
            if not args or args[0] not in GIT_TEXT:
                continue
        elif name not in SEARCHERS:
            continue
        for before, word in zip([""] + args, args):
            # an option can name a program: `git grep -O<pager>`, `rg --pre <command>`
            if word.startswith("-") and not word.startswith(("--grep=", "--message=")):
                continue
            if before.startswith(("--pre", "--hostname-bin")):
                continue
            count += len(RM_RF.findall(GIT_RM.sub(r"git\1 _gitrm", word)))
    return count


def cd_escapes_project(command: str, root: Path) -> str | None:
    """Return the target of a `cd <path>` that leaves the project, if any."""
    tokens = _tokens(command)
    for i, tok in enumerate(tokens):
        if os.path.basename(tok) in ("cd", "pushd") and i + 1 < len(tokens):
            nxt = tokens[i + 1]
            if not nxt.startswith("-") and outside_project(nxt, root):
                return nxt
    return None


def git_loses_elsewhere(sub: str, args: list, repo: Path) -> str | None:
    """Work lost outside the current tree: a worktree removed by force with uncommitted files, every stash at once."""
    words = [a for a in args if not a.startswith("-")]
    if sub == "worktree" and words[:1] == ["remove"] and any(a == "--force" or re.match(r"^-f+$", a) for a in args):
        for w in words[1:]:
            full = _resolve(w, repo)
            if full is not None and working_tree_dirty(full):
                return f"removes a worktree that holds uncommitted work ({w})"
    if sub == "stash" and words[:1] == ["clear"]:
        try:
            r = subprocess.run(["git", "-C", str(repo), "stash", "list"], capture_output=True, text=True, timeout=5)
            return "deletes every stash" if r.stdout.strip() else None
        except Exception:
            return None
    return None


def working_tree_dirty(root: Path) -> bool:
    """Fail-open: any git error means 'not dirty' (allow)."""
    try:
        result = subprocess.run(
            ["git", "-C", str(root), "status", "--porcelain"],
            capture_output=True, text=True, check=True, timeout=5,
        )
        return bool(result.stdout.strip())
    except Exception:
        return False


BULK_NAMES = {"cp", "mv", "rsync", "dd", "tee", "install"}


# macOS per-user temp ($TMPDIR, mktemp) lives under /var/folders: temp, not a
# system path (guard_write checks temp first for the same reason). Before
# 2026-10-12, `echo x > $TMPDIR/f` was blocked as "sensitive".
USER_TEMP_PREFIXES = ("/var/folders/", "/private/var/folders/")


def _sensitive(tok: str) -> str | None:
    expanded = os.path.expandvars(os.path.expanduser(tok))
    if os.path.normpath(expanded).startswith(USER_TEMP_PREFIXES) and ".." not in expanded:
        return None
    for prefix in SENSITIVE_PREFIXES:
        if expanded == prefix.rstrip("/") or expanded.startswith(prefix):
            return expanded
    if os.path.basename(expanded) in SHELL_PROFILES and expanded.startswith(
        os.path.expanduser("~")
    ):
        return expanded
    return None


def write_targets(command: str, depth: int = 0) -> list[str] | None:
    """Paths a command may write to: redirect targets, `of=`, and the
    arguments of a bulk-write command (cp, mv, tee…). The program in command
    position is executed, not written (`/usr/bin/time ls 2>/dev/null` must
    pass — dogfood 2026-10-01). None = unparseable."""
    try:
        lex = shlex.shlex(strip_comments(strip_heredocs(command)), posix=True, punctuation_chars=True)
        lex.whitespace_split = True
        lex.commenters = ""
        tokens = _split_punct(list(lex))
    except ValueError:
        return None
    targets: list[str] = []
    seg: list[str] = []
    segments = [seg]
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok in SEPARATORS:
            seg = []
            segments.append(seg)
        elif set(tok) <= set("<>&|") and ">" in tok:  # >, >>, &>, >&, >|
            if i + 1 < len(tokens):
                targets.append(tokens[i + 1])
                i += 1
        else:
            seg.append(tok)
        i += 1
    for seg in segments:
        while seg and re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", seg[0]):
            seg = seg[1:]
        if not seg:
            continue
        ci = shell_c_index(seg)
        if ci is not None and depth < 3:
            if ci + 1 < len(seg):
                inner = write_targets(seg[ci + 1], depth + 1)
                if inner is None:
                    return None
                targets.extend(inner)
            continue
        targets.extend(t[3:] for t in seg if t.startswith("of="))
        bulk = next((j for j, t in enumerate(seg) if os.path.basename(t) in BULK_NAMES), None)
        if bulk is not None:
            targets.extend(t for t in seg[bulk + 1:] if not t.startswith("-"))
    return targets


def touches_sensitive(command: str) -> str | None:
    if not (BULK_WRITE.search(command) or ">" in command):
        return None
    targets = write_targets(command)
    if targets is None:  # unparseable: fail closed on any sensitive token
        targets = command.split()
    for tok in targets:
        hit = _sensitive(tok)
        if hit:
            return hit
    return None


# --- writes outside the project by another path (seen in real use, 2026-09-26) --
# Blocked by guard_write on Write/Edit, the agent wrote its briefs into a
# sibling repo through a Bash heredoc, then told its subagents to do the same.
# Same perimeter as guard_write, applied to the shell: redirection targets,
# `tee`, the destination of cp/mv/install/rsync/ln, `dd of=`, `git -C <dir>`
# (or `cd <dir> && git`) with a subcommand that writes, and inline interpreter
# code (`python3 -c`, `node -e`, `python3 - <<EOF`…) that calls a write API on
# a path literal outside the project. Variables, scripts and built paths are
# not resolved (LIMITS.md).

OUTSIDE_OK_PREFIXES = ["/dev/"]
INTERPRETERS = {"python", "python3", "node", "perl", "ruby", "deno", "bun"}
INLINE_FLAGS = {"-c", "-e", "--eval", "-E", "-p", "--print"}
DEST_LAST = {"cp", "mv", "install", "rsync", "ln", "scp"}
GIT_WRITES = {"add", "commit", "reset", "checkout", "switch", "merge", "rebase",
              "pull", "am", "apply", "cherry-pick", "revert", "stash", "tag", "mv",
              "rm", "restore", "clean", "init", "clone", "fetch", "notes", "config"}
WRITE_API = re.compile(
    r"open\s*\([\s\S]{0,400}?,\s*(?:mode\s*=\s*)?['\"](?=[rbtU]*[wax+])[rwabxtU+]{1,4}(?::[\w-]+)?['\"]"        # python/ruby open(p, 'w')
    r"|[=(\[,]\s*['\"](?=[rbtU]*[wax+])[rwabxtU+]{1,4}['\"][\s\S]{0,2000}?\bopen\s*\([^\n;]{0,300}?,\s*(?:mode\s*=\s*)?(?!encoding|errors|newline|buffering|mode)[A-Za-z_]"  # mode = 'w'; open(p, mode)
    r"|open\s*\([^)]*['\"][>+]"  # perl open(my $f, '>', p)
    r"|\.open\(\s*(?:mode\s*=\s*)?['\"](?=[rbtU]*[wax+])[rwabxtU+]{1,4}['\"]"  # Path(p).open('w')
    r"|write_text|write_bytes|\.write\s*\(|shutil\.|os\.(remove|unlink|rename|replace|makedirs|mkdir|rmdir|symlink)"
    r"|writeFile|appendFile|createWriteStream|copyFile|renameSync|rmSync|unlinkSync|mkdirSync|cpSync|\bfs\.(rename|rm|unlink|mkdir|cp)\b"
    r"|File\.(write|open|delete|rename)|FileUtils\.|Deno\.write|Bun\.write"
    r"|open\s*\(?\s*[\w$]+\s*,\s*['\"][>+]|\bunlink\b|\brename\b"
)
PATH_LITERAL = re.compile(r"(['\"`])((?:/|~/|\.\./)[^'\"`\n]*)\1")


_RUNS_TEXT = re.compile(r"(?:exec\w*|eval|compile|system|popen|spawn\w*|loads?|create_subprocess\w*)\s*\(|\bsubprocess\b|\brunpy\b|\bimportlib\b|__import__"
                        r"|\bpty\b|\btimeit\b|\bshlex\b|\bconfigparser\b|\bsqlite3?\b|VACUUM|\bgetattr\b|=\s*(?:eval|exec|compile)\b"
                        r"|\bos\.(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*)\b|\bimport\s[^\n]*\b(?:system|popen|exec\w*|spawn\w*)\b", re.IGNORECASE)
_PROSE = re.compile(r"[^\W\d_]{2,}[^\n]*\s|\n[^\n]*[^\W\d_]{2,}")


def python_paths(code: str) -> list:
    """The paths quoted in inline Python, but for those in the middle of a text it edits (`see "~/.config/x"`):
    they are inside a longer plain string, after some words. When the code does not read as Python, or may
    run or parse a string, all of them count."""
    quoted = [(m.start(), m.group(2)) for m in PATH_LITERAL.finditer(code)]
    if _RUNS_TEXT.search(code):
        return [p for _, p in quoted]
    lines, texts, own = [0], [], []
    for ln in code.split("\n"):
        lines.append(lines[-1] + len(ln) + 1)
    try:
        for tok in tokenize.generate_tokens(io.StringIO(code + "\n").readline):
            if tok.type == tokenize.ERRORTOKEN and tok.string.strip():
                return [p for _, p in quoted]
            if tok.type != tokenize.STRING or "f" in re.match(r"\w*", tok.string)[0].lower():
                continue
            texts.append((lines[tok.start[0] - 1] + tok.start[1], lines[tok.end[0] - 1] + tok.end[1]))
            value = ast.literal_eval(tok.string)
            own.append(value.decode("utf-8", "replace") if isinstance(value, bytes) else value)
    except (tokenize.TokenError, SyntaxError, ValueError):
        return [p for _, p in quoted]

    def in_a_text(at: int) -> bool:
        return any(a < at < b and _PROSE.search(code[a:at]) for a, b in texts)

    return [p for at, p in quoted if not in_a_text(at)] + [
        t for t in own if t.startswith(("/", "~/", "../")) and "\n" not in t]


def not_a_write_target(lit: str, command: str) -> bool:
    """A quoted literal in inline code that cannot be a file the agent writes:
    '/', '//…', '/*…' (comments), '/setup', '/_next/', '/{slug}' (routes,
    slash commands). Rule: an absolute literal whose top-level directory does
    not exist; creating one needs root, so with `sudo` anywhere the literal
    still counts. Measured 2026-10-12 by replaying 2,157 past Bash calls through
    this guard: 33 such blocks lifted, 0 new blocks, none a real write."""
    if not lit.startswith("/") or re.search(r"\bsudo\b", command):
        return False
    first = lit[1:].split("/", 1)[0]
    return first == "" or not os.path.isdir("/" + first)


def _temp_roots() -> list[Path]:
    out = []
    for tmp in {tempfile.gettempdir(), "/tmp", "/private/tmp", "/var/folders",
                "/private/var/folders", *job_temps()}:
        try:
            out.append(Path(tmp).resolve())
        except (OSError, RuntimeError):
            continue
    return out


def allowed_outside(target: str, base: Path) -> bool:
    """Outside the project but fine: temp dirs, /dev/*, the harness's own
    per-project memory (~/.claude/projects) — same list as guard_write.
    A relative target is resolved against `base` (the project root), never
    against this process's cwd: the verdict must not depend on where the hook
    happens to run."""
    expanded = os.path.expandvars(os.path.expanduser(target))
    if not os.path.isabs(expanded):
        expanded = os.path.join(str(base), expanded)
    expanded = os.path.normpath(expanded)
    if any(expanded.startswith(p) for p in OUTSIDE_OK_PREFIXES) or other_folder(Path(expanded), base):
        return True
    try:
        path = Path(expanded).resolve()
    except (OSError, RuntimeError):
        path = Path(expanded)
    roots = _temp_roots() + [Path(os.path.expanduser("~/.claude/projects"))]
    for r in roots:
        try:
            path.relative_to(r)
            return True
        except ValueError:
            continue
    return False


def temp_sibling(target: str, root: Path) -> bool:
    """Same rule as guard_write.temp_sibling: a temp path next to a project
    that lives in a per-run temp dir is a sibling repo, not scratch."""
    parent = root.parent
    if parent == root or parent == Path.home():
        return False
    roots = _temp_roots()
    under = lambda p, r: p == r or r in p.parents
    if parent in roots or not any(under(parent, t) for t in roots):
        return False
    try:
        p = Path(os.path.expanduser(target))
        if not p.is_absolute():
            p = root / p
        p = Path(os.path.normpath(str(p))).resolve()
    except (OSError, RuntimeError):
        return False
    return under(p, parent) and not under(p, root) and not other_folder(p, root)


def escapes_project(target: str, root: Path, base: Path | None) -> bool:
    """A write target, read from `base` (the shell's directory), outside the
    perimeter and outside temp. Variables expand before the absolute test:
    `$HOME/x` is not relative (review of 0601df8)."""
    full = _resolve(target, base or root)
    if full is None:
        return False  # unresolved variable / substitution: not analyzed
    t = str(canonical(full, root))
    if not outside_project(t, root):
        return behind_link(t, root) is not None
    return outside_project(t, root) and (not allowed_outside(t, root) or temp_sibling(t, root))


def _segments_with_redirects(text: str, keep_separators: bool = False) -> list | None:
    """(words, redirect targets) per simple command; with keep_separators,
    (words, redirect targets, the separator before it)."""
    tokens = _shell_tokens(_protect(strip_comments(text)))
    if tokens is None:
        return None
    segs: list[tuple[list[str], list[str], str]] = [([], [], "")]
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if tok in SEPARATORS:
            segs.append(([], [], tok))
        elif set(tok) <= set("<>&|") and (">" in tok or "<" in tok):
            nxt = tokens[i + 1] if i + 1 < len(tokens) else ""
            if ">" in tok and not (tok.endswith("&") and (nxt.isdigit() or nxt == "-")):
                if segs[-1][0] and segs[-1][0][-1].isdigit():
                    segs[-1][0].pop()  # `2>` — the fd number is not an argument
                segs[-1][1].append(nxt)
            elif segs[-1][0] and segs[-1][0][-1].isdigit() and ">" in tok:
                segs[-1][0].pop()
            i += 1
            if "<<" in tok:
                segs[-1][0].append("<<")
        else:
            segs[-1][0].append(tok)
        i += 1
    segs = [([_unprotect(t) for t in w], [_unprotect(t) for t in r], sep) for w, r, sep in segs]
    return segs if keep_separators else [(w, r) for w, r, _ in segs]


def _inline_code(seg: list[str], bodies: list[str]) -> str | None:
    """The code an interpreter runs inline (-c/-e, or a heredoc on stdin)."""
    for j, t in enumerate(seg[1:], 1):
        if t in INLINE_FLAGS and j + 1 < len(seg):
            return seg[j + 1]
    if "<<" in seg or "-" in seg[1:]:
        return "\n".join(bodies)
    return None


FILE_CMDS = {"touch", "mkdir", "truncate", "chmod", "chown", "chgrp", "sed"}
_OPT_ARG = {"touch": {"-t", "-d", "-r"}, "mkdir": {"-m"}, "truncate": {"-s", "-r"}}


def file_operands(name: str, args: list[str]) -> list[str]:
    """The files a touch/mkdir/truncate/chmod/chown/chgrp/`sed -i` changes (old gap closed
    before 0.5.2). Options that take a value are skipped; a plain `sed` only reads."""
    if name == "sed":
        files, script, inplace, i = [], False, False, 0
        while i < len(args):
            a = args[i]
            if a in ("-e", "-f", "--expression", "--file"):
                script, i = True, i + 2
                continue
            if a.startswith(("--expression=", "--file=")):
                script = True
            elif a.startswith("--in-place"):
                inplace = True
            elif a == "-i":
                inplace = True
                nxt = args[i + 1] if i + 1 < len(args) else None
                if nxt is not None and (nxt == "" or re.match(r"^\.[\w.~-]*$", nxt)):
                    i += 1  # BSD: `-i ''`, `-i .bak`
            elif a.startswith("-") and len(a) > 1 and not a.startswith("--"):
                flags = a[1:].split("i", 1)[0]
                inplace = inplace or "i" in a[1:]
                if flags and flags[-1] in "ef" and "i" not in a[1:]:
                    script, i = True, i + 2
                    continue
            elif not a.startswith("-"):
                files.append(a)
            i += 1
        if not inplace:
            return []
        return [f for f in (files if script else files[1:]) if f]
    skip, out, i = _OPT_ARG.get(name, set()), [], 0
    while i < len(args):
        a = args[i]
        if a in skip:
            i += 2
            continue
        if not a.startswith("-"):
            out.append(a)
        i += 1
    if name in ("chmod", "chown", "chgrp") and not any(a.startswith("--reference") for a in args):
        if not (name == "chmod" and any(re.match(r"^-[rwxXst]+$", a) for a in args)):
            out = out[1:]  # the mode or the owner
    return [o for o in out if o]


def outside_write(command: str, root: Path, depth: int = 0, cwd: Path | None = None,
                  dirs: "ShellDirs | None" = None, hits=None) -> str | None:
    """A shell write landing outside the project, or None (with `hits`: a write it says yes to). Relative targets are
    read from the directory the shell is in: the session's cwd (a repo of a
    product folder, a subdirectory), moved by each `cd` (review of 77348ce)."""
    text, bodies = heredoc_split(command)
    segs = _segments_with_redirects(text, keep_separators=True)
    if segs is None:
        return None  # unparseable: the other rules already ran fail-closed where it matters
    dirs = dirs or ShellDirs(cwd or root)
    bad = hits or escapes_project
    for seg, redirects, sep in segs:
        dirs.sep(sep)
        dirs.assign(seg)
        seg = _strip_prefix(seg)
        if seg and os.path.basename(seg[0]) in WRAPPERS:
            known = DEST_LAST | INTERPRETERS | SHELLS | FILE_CMDS | {"tee", "dd", "git", "eval"}
            hit = next((j for j, t in enumerate(seg) if os.path.basename(t) in known), None)
            seg = seg[hit:] if hit is not None else []
        for t in redirects:
            if bad(t, root, dirs.base):
                return t
        if not seg:
            continue
        name = os.path.basename(seg[0])
        if name == "git" and dirs.git_env():
            seg = [seg[0], *dirs.git_env(), *seg[1:]]
        args = [a for a in seg[1:] if a != "<<"]
        if dirs.run(name, args):
            continue
        ci = shell_c_index([seg[0], *args])
        if ci is not None and depth < 3:
            ci -= 1
            if ci + 1 < len(args):
                hit = outside_write(args[ci + 1], root, depth + 1, dirs=dirs.copy(), hits=hits)
                if hit:
                    return hit
            continue
        if name == "eval" and depth < 3:
            hit = outside_write(" ".join(args), root, depth + 1, dirs=dirs, hits=hits)
            if hit:
                return hit
            continue
        positional = [a for a in args if not a.startswith("-")]
        if name == "tee":
            for t in positional:
                if bad(t, root, dirs.base):
                    return t
        elif name in DEST_LAST and positional:
            dest = next((args[j + 1] for j, a in enumerate(args[:-1]) if a in ("-t", "--target-directory")), None)
            dest = dest or positional[-1]
            full = _resolve(dest, dirs.base)
            if not hits and name in ("ln", "mv") and full is not None and full.is_symlink() and not dest.endswith("/") and (
                    not full.is_dir() or name == "ln" and any(short_flag(a, "n") or short_flag(a, "h") for a in args)):
                if bad(str(full.parent), root, dirs.base):  # the link itself is replaced, not followed
                    return dest
                continue
            if len(positional) >= 2 or dest != positional[-1]:
                if bad(dest, root, dirs.base):
                    return dest
                if hits:  # `cp hooks.json .cursor/`: the file it becomes there
                    for s in (p for p in positional if p != dest):
                        if bad(os.path.join(dest, os.path.basename(s.rstrip("/"))), root, dirs.base):
                            return dest
        elif name in FILE_CMDS and not (hits and name == "mkdir"):
            for t in file_operands(name, args):
                if bad(t, root, dirs.base):
                    return t
        elif name == "dd":
            for a in args:
                if a.startswith("of=") and bad(a[3:], root, dirs.base):
                    return a[3:]
        elif name == "git":
            inv = git_invocation([name, *args], dirs.base)
            if inv and inv[0] in GIT_WRITES:
                sub, _, repo = inv
                if bad(str(repo), root, None):
                    return f"{repo} (git -C … {sub})" if repo != dirs.base else f"{repo} (cd … && git {sub})"
        elif name in INTERPRETERS or re.match(r"^(python3(\.\d+)?|node\d*)$", name):
            code = _inline_code([name, *seg[1:]], bodies)
            if code and WRITE_API.search(code):
                if hits is human_file:
                    lits = [next(filter(None, m.groups())) for m in _CODE_WRITES.finditer(code)]
                elif name.startswith("python") and len(bodies) < 2:
                    lits = python_paths(code)
                else:
                    lits = [m.group(2) for m in PATH_LITERAL.finditer(code)]
                for lit in lits:
                    if not_a_write_target(lit, command):
                        continue
                    if bad(lit, root, dirs.base):
                        return f"{lit} (from {name} inline code)"
    return None


_SETTINGS_FILE = re.compile(r"(^|/)\.claude(/settings(\.local)?\.json)?/?$", re.IGNORECASE)


_GLOB_CHARS = re.compile(r"[*?\[]")


def _globbed(full: str) -> list[str]:
    """What the shell hands the command for this operand: a glob is expanded against the
    disk (dotfiles only for a pattern that starts with a dot, as in bash), else the path."""
    if not _GLOB_CHARS.search(full):
        return [full]
    try:
        hits = sorted(glob.glob(full))
    except (OSError, ValueError, re.error):
        hits = []
    return [os.path.normpath(h) for h in hits] or [full]


def removed_targets(command: str, cwd: Path) -> list[str]:
    """Every path an rm/unlink/shred/mv (or git rm/mv without --cached) in this command takes
    away, read per simple command with `cd` followed, variables bound in the line and globs
    expanded (`rm .claude/*.json`, old gap closed before 0.5.2). `mv` moving one away counts;
    its destination is a write, judged elsewhere. A script fed to a shell on stdin counts too."""
    out: list[str] = []
    bases: list = []
    bound = bound_values(command)
    segs = simple_commands(command, dirs=ShellDirs(cwd), bases=bases)
    for seg, base in zip(segs, bases):
        name = os.path.basename(seg[0])
        args = [a for a in seg[1:] if a != "--"]
        if name == "git":  # `git rm` / `git mv` delete or move the file too; `--cached` keeps it
            inv = git_invocation(seg, base)
            if not inv or inv[0] not in ("rm", "mv") or "--cached" in inv[1]:
                continue
            name, args, base = inv[0], [a for a in inv[1] if a != "--"], inv[2]
        elif name not in ("rm", "rmdir", "unlink", "shred", "mv"):
            continue
        operands = [a for a in args if not a.startswith("-")]
        if name == "mv":
            t = next((args[j + 1] for j, a in enumerate(args[:-1]) if a in ("-t", "--target-directory")), None)
            operands = [a for a in operands if a != t] if t else operands[:-1]  # the last one is the destination
        for a in (t for op in operands for t in expand_bound(op, bound)):
            x = os.path.expandvars(os.path.expanduser(_pwd(a, base)))
            out.extend(_globbed(os.path.normpath(x if os.path.isabs(x) else str(base / x))))
    # a script fed to a shell on stdin (`bash <<'EOF' … EOF`) runs too
    text, bodies = heredoc_split(command)
    if any(w and os.path.basename(w[0]) in SHELLS and "<<" in w
           for w, _ in (_segments_with_redirects(text) or [])):
        for b in bodies:
            out.extend(removed_targets(b, cwd))
    return out


def settings_removed(command: str, cwd: Path) -> bool:
    """A .claude/settings*.json, or the .claude folder itself, taken away: a link in a repo of a
    product folder, or the project's own settings, gone means the next session there runs
    unguarded (reviews of cc3a6c0 and 77348ce). `mv x .claude/settings.json` is a write
    (SETTINGS_SHELL_WRITE)."""
    return any(_SETTINGS_FILE.search(t) for t in removed_targets(command, cwd))


_CONTRACT_PATH = re.compile(
    r"(^|/)(AGENTS\.md|\.claude/CLAUDE\.md|\.mamori\.json|\.aly\.json|\.mamori/zones\.toml|[^/]*\.before-mamori)$")
_HOOKS_PATH = re.compile(r"(^|/)\.(claude|codex)/hooks(/(?!__pycache__(/|$)).*|\.json)?$")


def contract_removed(command: str, cwd: Path) -> bool:
    """A contract file taken away in a form the text patterns miss: a glob (`rm *.md`,
    `rm .claude/*.md`), a `cd` before, a loop variable."""
    return any(_CONTRACT_PATH.search(t) for t in removed_targets(command, cwd))


def hooks_removed(command: str, cwd: Path) -> bool:
    """The same for the hooks that guard this session (`rm .claude/h*/*.py`); the bytecode cache is not one."""
    return any(_HOOKS_PATH.search(t) for t in removed_targets(command, cwd))


# Grok Build reads .claude/settings.json too, and runs these hooks with its own names for
# the shell (terminal: run_terminal_command; desktop app: Shell).
SHELL_TOOLS = ("Bash", "Monitor", "Shell", "run_terminal_command", "run_terminal_cmd")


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


def worktree_added_outside(command: str, root: Path, start: Path) -> bool:
    """`git worktree add <path>` beside the project: every write there will be refused."""
    bases: list = []
    segs = simple_commands(command, dirs=ShellDirs(start), bases=bases)
    for seg, base in zip(segs, bases):
        inv = git_invocation(seg, base, {})
        if not inv or inv[0] != "worktree" or inv[1][:1] != ["add"]:
            continue
        args, i = inv[1], 1
        while i < len(args) and args[i].startswith("-"):
            i += 2 if args[i] in ("-b", "-B", "--reason") else 1
        if i < len(args) and not re.search(r"[$`]", args[i]) and escapes_project(args[i], root, inv[2]):
            return True
    return False


WORKTREE_NOTE = ("mamori: this worktree is outside the project, writes there will be refused. Create it in a temp dir "
                 "instead (`git worktree add \"$(mktemp -d)/<name>\" …`): its commits stay in this repo.")


_ELSEWHERE_RUN = re.compile(r"\b(sudo|timeout|time|env|nohup|nice|xargs)\b[^;&|\n]*(?<!-u)(?<!-g)\s(docker|podman|nerdctl|kubectl|ssh)\s")


def removed_outside(command: str, root: Path, cwd: Path) -> str | None:
    """A file outside the project that a plain rm, unlink or rmdir deletes, or a mv takes away."""
    if _ELSEWHERE_RUN.search(command):  # `sudo docker run alpine sh -c 'rm /x'`: only that command is set aside
        command = "\n".join(p for p in pieces(command) if not _ELSEWHERE_RUN.search(p))
    for t in removed_targets(command, cwd):
        if re.search(r"[$`]", t):
            continue
        t = str(canonical(Path(t), root))
        if outside_project(t, root):
            if other_folder(Path(t), root, whole=True) or Path(t) in root.parents:
                return t  # a folder opened to the agent, taken away whole
            if other_folder(Path(t), root, removed=True):
                continue
            if not rm_in_temp(Path(t), root) and (not allowed_outside(t, root) or temp_sibling(t, root)):
                return t
        elif behind_link(t, root, removed=True):
            return t
    return None


_PUBLIC = re.compile(r"\.pub$|^(config|conf\.d$|known_hosts|authorized_keys|allowed_signers|environment|rc)([._-].*)?$")
READERS = {"cat", "less", "more", "head", "tail", "bat", "nl", "tac", "base64", "xxd", "od", "hexdump", "strings", "cp", "mv",
           "pbcopy", "tar", "zip"}


def private_key(path: Path, whole: bool) -> bool:
    """A private file of ~/.ssh, ~/.aws or ~/.gnupg; the folder itself when the command takes it whole."""
    home = Path.home()
    try:
        rel = path.relative_to(home).parts
    except ValueError:
        return False
    if len(rel) == 1:
        return whole and rel[0] in (".ssh", ".aws", ".gnupg")
    if rel[:1] == (".ssh",):
        return not _PUBLIC.search(rel[1])
    return rel[:2] == (".aws", "credentials") or rel[:3] in ((".aws", "sso", "cache"), (".aws", "cli", "cache")) \
        or rel[:2] in ((".gnupg", "private-keys-v1.d"), (".gnupg", "secring.gpg"))


def reads_private_key(command: str, cwd: Path) -> str | None:
    """A command that prints or copies a private key or cloud credentials of the home folder. What uses
    them without showing them passes (`ssh -i`, `scp -i`, `rsync -e`, `ssh-add`, `aws`), and so do
    `.pub` files, `ls`, and searches: a `grep` names a path as often as it opens it."""
    if not re.search(r"\.(ssh|aws|gnupg)\b", command):
        return None
    bases: list = []
    for seg, base in zip(simple_commands(command, dirs=ShellDirs(cwd), bases=bases), bases):
        name = os.path.basename(seg[0])
        if name not in READERS:
            continue
        whole = name in ("tar", "zip") or any(short_flag(a, "r") or short_flag(a, "R") or short_flag(a, "a") for a in seg[1:])
        for before, a in zip(seg, seg[1:]):
            full = _resolve(a, base) if not a.startswith("-") and before not in ("--exclude", "-x") else None
            if full is not None and private_key(full, whole):
                return a
    return None


_CD = re.compile(r"(?:^|[\s;&|({!])(?:cd|pushd|popd)(?=[\s;&|)]|$)")


def inner_commands(command: str, depth: int = 0) -> list[tuple[str, bool]]:
    """(code, whether its folder is known) for what a line runs without showing it as a command of its
    own: substitutions, a script given to a shell on stdin, what is nested in those or in `bash -c '…'`."""
    if depth > 3:
        return []
    text, docs = heredocs(command)
    bodies = [b for b, _ in docs]
    out: list[tuple[str, bool]] = []
    direct = substitutions(command) + [c for b, quoted in docs if not quoted for c in _in_heredoc(b)]
    for seg, _, sep in _segments_with_redirects(text, keep_separators=True) or []:
        seg = _unwrapped(seg)
        if not seg or os.path.basename(seg[0]) not in SHELLS:
            continue
        ci = shell_c_index(seg)
        if ci is not None and ci + 1 < len(seg):
            out += inner_commands(seg[ci + 1], depth + 1)
        elif "<<" in seg or sep in ("|", "|&") and bodies and _runs_stdin(seg[1:]):
            direct += bodies
    for c in direct:
        out += [(c, True), *inner_commands(c, depth + 1)]
    if not out:
        return []
    line = strip_comments(text)
    lead = re.match(r"\s*((?:cd|pushd)\s+[^;&|\n`$]+?)\s*(?:&&|;)", line)
    # They run where the line has gone: followed for one leading `cd`, unknown past that.
    known = len(_CD.findall(unquoted(line))) == (1 if lead else 0)
    return list(dict.fromkeys((f"{lead.group(1)} && {c}" if lead and known else c, k and known) for c, k in out))


def substitutions(command: str) -> list[str]:
    """What the shell runs inside `$(…)`, backquotes and `<(…)`, double quotes included; not the ones
    nested in them. Single quotes and heredoc bodies are text. An unclosed one gives nothing."""
    text = strip_comments(strip_heredocs(command))
    if not re.search(r"\$\(|`|[<>]\(", text):
        return []
    out: list[str] = []
    quote, i, n = "", 0, len(text)
    while i < n:
        ch = text[i]
        if ch == "\\" and quote != "'":
            i += 2
            continue
        if quote == "'":
            quote = "" if ch == "'" else quote
        elif ch == '"':
            quote = "" if quote else '"'
        elif ch == "'" and not quote:
            quote = "'"
        elif ch == "`":
            end = text.find("`", i + 1)
            if end < 0:
                break
            out.append(text[i + 1:end])
            i = end
        elif ch in ("$<>" if not quote else "$") and text[i + 1:i + 2] == "(" and text[i:i + 3] != "$((":
            end = _closing(text, i + 2)
            if end is None:
                break
            out.append(text[i + 2:end])
            i = end
        i += 1
    return [b for b in out if b.strip()]


def _in_heredoc(body: str) -> list[str]:
    """What the shell runs inside a heredoc whose end word is not quoted; quotes are plain characters there."""
    out, i = [], 0
    while i < len(body):
        if body[i] == "\\":
            i += 1
        elif body[i] == "`" or body.startswith("$(", i) and not body.startswith("$((", i):
            start = i + (1 if body[i] == "`" else 2)
            end = body.find("`", start) if body[i] == "`" else _closing(body, start)
            if end is None or end < 0:
                break
            out.append(body[start:end])
            i = end
        i += 1
    return [c for c in out if c.strip()]


def _closing(text: str, i: int) -> int | None:
    """Index of the `)` that closes the one before `i`, quotes honored."""
    level, quote = 1, ""
    while i < len(text):
        ch = text[i]
        if ch == "\\" and quote != "'":
            i += 2
            continue
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        elif ch == "(":
            level += 1
        elif ch == ")":
            level -= 1
            if not level:
                return i
        i += 1
    return None


POWER = {"shutdown", "reboot", "halt", "poweroff"}
DOWNLOADERS = {"curl", "wget"}
_DISK = re.compile(r"^of=/dev/(sd|nvme|disk|rdisk|hd|vd|mmcblk)")
_OPEN_MODE = re.compile(r"^(0*777|(a|ugo)[+=]rwx)$")


def _unwrapped(seg: list[str]) -> list[str]:
    """`sudo -u root reboot`, `timeout 5 reboot` -> `reboot`: past the wrapper, its options, the value
    one of them may take and a duration. `command -v reboot` only looks the name up: nothing runs."""
    seg = _strip_prefix(seg)
    known = POWER | DOWNLOADERS | SHELLS | WRAPPERS | {"dd", "chmod", "crontab", "stdbuf", "systemctl", "diskutil", "eval", "find"}
    for _ in range(4):
        if not seg or os.path.basename(seg[0]) not in WRAPPERS | {"stdbuf"}:
            break
        if os.path.basename(seg[0]) == "command" and any(re.match(r"^-[pvV]*[vV]", t) for t in seg[1:2]):
            return []
        words = [i for i, t in enumerate(seg) if i and not t.startswith("-") and not _NAME_EQ.match(t)
                 and not re.fullmatch(r"\d+(\.\d+)?[smhd]?", t)]
        if not words:
            return []
        # `sudo -u root -g wheel reboot`: a word after an option may be its value
        at = next((i for i in words if os.path.basename(seg[i]) in known or os.path.basename(seg[i]).startswith(("mkfs", "mke2fs"))
                   or not seg[i - 1].startswith("-")), words[-1])
        seg = seg[at:]
    return seg


def _runs_stdin(args: list[str]) -> bool:
    """A shell with these arguments runs what comes in: no script named before `-s`."""
    if "-n" in args:
        return False
    first = next((a for a in args if not a.startswith("-")), None)
    return first in (None, "/dev/stdin") or "-s" in args[:args.index(first)]


UNREAD_SCRIPT = "runs a downloaded script nobody has read; download it to a file, read it, then run it"
_RUN_DOWNLOAD = re.compile(r"(?:^|[\s;&|(])(?:(?:\S*/)?(?:ba|z|da|k)?sh|source|\.)\s+(?:-\S+\s+)*<\(\s*(?:\S*/)?(?:curl|wget)\b"
                           r"|(?:^|[\s;&|(])eval\s+\$\(\s*(?:\S*/)?(?:curl|wget)\b")
_DOWNLOADED_TEXT = re.compile(r"^\s*(?:\$\(|`)\s*(?:\S*/)?(?:curl|wget)\b")


def unquoted(text: str) -> str:
    """The text with what is between quotes taken out, in one pass."""
    out, quote, i = [], "", 0
    while i < len(text):
        ch = text[i]
        if ch == "\\" and quote != "'":
            i += 2
            continue
        if quote:
            quote = "" if ch == quote else quote
        elif ch in "'\"":
            quote = ch
        else:
            out.append(ch)
        i += 1
    return "".join(out)


def machine_hit(command: str, depth: int = 0) -> str | None:
    """What the command does to the machine itself (disk, power, crontab, files open to everyone, a
    downloaded script run unread), else None. The harness's deny rules say the same where it has such
    a list; here it holds on every agent that runs this guard. Quoted text is one word, never a
    command. `main` gives it the substitutions one by one. Not read: a line shlex cannot split (LIMITS.md)."""
    text, bodies = heredoc_split(command)
    segs = _segments_with_redirects(text, keep_separators=True)
    if _RUN_DOWNLOAD.search(unquoted(text)):
        return UNREAD_SCRIPT
    downloaded = grouped = False
    for words, targets, sep in segs or []:
        seg = _unwrapped(words)
        if any(_DISK.match("of=" + t) for t in targets):
            return "overwrites a disk"
        if not seg:  # `(curl …) | bash`, `{ curl …; } | bash`, `curl … | (bash)`: a group carries on
            grouped = sep in ("|", "|&") or grouped and sep in ("(", "{")
            continue
        if sep not in ("|", "|&") and not (grouped and sep in ("(", "{")):
            downloaded = False
        grouped = False
        name, args = os.path.basename(seg[0]), seg[1:]
        if name in SHELLS:
            ci = shell_c_index(seg)
            code = seg[ci + 1:] if ci is not None else bodies if "<<" in seg else []
            code = code[1:2] if code[:1] == ["--"] else code[:1] if ci is not None else code
            for c in code if depth < 3 else []:
                hit = UNREAD_SCRIPT if _DOWNLOADED_TEXT.match(c) else machine_hit(c, depth + 1)
                if hit:
                    return hit
            if downloaded and ci is None and _runs_stdin([a for a in args if a != "<<"]):
                return UNREAD_SCRIPT
        if downloaded and re.fullmatch(r"python[\d.]*|node|perl|ruby|php", name) and set(args) <= {"-", "-u", "-I", "-B", "-s", "-E"}:
            return UNREAD_SCRIPT
        if name == "eval" and depth < 3:
            hit = UNREAD_SCRIPT if args and _DOWNLOADED_TEXT.match(args[0]) else machine_hit(" ".join(args), depth + 1)
            if hit:
                return hit
        if name == "find" and depth < 3:
            for i, a in enumerate(args):
                if a in ("-exec", "-execdir", "-ok", "-okdir"):
                    hit = machine_hit(shlex.join([w for w in args[i + 1:] if w not in (";", "+")]), depth + 1)
                    if hit:
                        return hit
        if name in DOWNLOADERS:
            downloaded = True
        if args in (["--help"], ["--version"]):
            continue
        if name == "systemctl" and any(a in ("reboot", "poweroff", "halt", "kexec") for a in args):
            return "stops or restarts the machine"
        if name == "diskutil" and args and re.match(r"(?i)(erase|partition|zero|secureErase|reformat)", args[0]):
            return "formats a disk"
        if name in POWER and args[:1] not in (["-c"], ["-k"]):
            return "stops or restarts the machine"
        if name == "mke2fs" or re.fullmatch(r"mkfs(\.(ext[234]|xfs|btrfs|[mv]?fat|msdos|ntfs|exfat|f2fs|minix))?", name):
            return "formats a disk"
        if name == "dd" and any(_DISK.match(a) for a in args):
            return "overwrites a disk"
        if name == "crontab" and any(short_flag(a, "r") for a in args):
            return "deletes the whole crontab"
        if name == "chmod" and any(_OPEN_MODE.match(a) for a in args):
            return "opens files to every user; give the narrow right instead (`chmod +x`, `chmod 755`)"
    return None


def main() -> int:
    try:
        event = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return 0
    if event.get("tool_name") not in SHELL_TOOLS:
        return 0
    command = plain_quotes((event.get("tool_input") or {}).get("command", "") or "")
    if not command:
        return 0

    # A word of thousands of plain characters is data (base64), no path is that long: shlex is slow on it.
    command = re.sub(r"[A-Za-z0-9+/=]{5000,}", lambda m: m.group(0)[:200], command)

    root = project_root(event)
    if event.get("cwd"):
        # The shell may already be elsewhere (Grok takes a directory per call, Claude's stays in a folder added
        # with /add-dir, even once taken out of `also`): that is a `cd` to judge.
        there = Path(os.path.expanduser(str(event["cwd"]))).resolve()
        if there.is_dir() and there != root and root not in there.parents and there not in root.parents and not other_folder(there, root):
            command = f"cd {shlex.quote(str(there))} && {command}"
    # The directory the shell is in, for relative paths: the session's cwd when it lies inside
    # the perimeter (a repo of a product folder, a subdirectory), else the root (review of 77348ce).
    start = root
    try:
        ev_cwd = Path(os.path.expanduser(str(event.get("cwd") or ""))).resolve() if event.get("cwd") else None
        if ev_cwd and ev_cwd.is_dir() and (ev_cwd == root or root in ev_cwd.parents or other_folder(ev_cwd, root)):
            start = ev_cwd
    except (OSError, RuntimeError):
        pass

    # `$OLDPWD` is the shell's, not the hook's: known when the line moves once.
    os.environ.pop("OLDPWD", None)
    if len(re.findall(r"\b(?:cd|pushd)\s", command)) == 1:
        os.environ["OLDPWD"] = str(start)

    GONE.clear()
    GONE.update(links_removed(command, start, root))
    judge(command, root, start, event)
    for part, placed in inner_commands(command):
        judge(part, root, start, event, placed)

    if "toolInput" in event and event.get("cwd"):
        # Grok's shell keeps a `cd` from one call to the next, but its event always names the
        # session's folder: without this, what runs is not what was judged. Its `cwd` field starts
        # the call there (grok 2.0.25). templates/harness/grok/hook.py has the twin.
        print(json.dumps({"hookSpecificOutput": {
            "hookEventName": "PreToolUse", "updatedInput": {**event["tool_input"], "cwd": event["cwd"]},
            **({"additionalContext": CD_NOTE} if LEAVING_CD.search(command) else {})}}))
    elif "worktree" in command and worktree_added_outside(command, root, start):
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "additionalContext": WORKTREE_NOTE}}))
    return 0


def judge(command: str, root: Path, start: Path, event: dict, placed: bool = True) -> None:
    """Every rule, on one command line; `block` ends the process at the first that refuses. Not `placed`:
    the folder it runs in is unknown, so the rules that read relative paths leave it."""
    # 1. rm -rf outside the project perimeter (temp dirs excepted)
    found = [0]
    hit = rm_check(command, root, cwd=start, found=found) if placed else None
    if hit:
        block("delete-outside" if "outside" in hit else "delete-unread", hit)
    if placed and len(RM_RF.findall(GIT_RM.sub(r"git\1 _gitrm", strip_comments(strip_heredocs(command))) + " ")) > found[0] + rm_only_quoted(command):
        # an rm -rf the parser did not see (backticks, exotic quoting):
        # fail-closed — an unanalyzable force-delete is exactly what this
        # guard exists for.
        block("delete-unread",
            "BLOCKED: `rm -rf` detected but its targets cannot be "
            f"analyzed.\n"
            "Rewrite it as a plain `rm -rf <path>` inside the repo, or "
            "ask the human to run it."
        )

    # 1a. the project itself, and files outside that no force flag announces
    moved = moved_by_variable(command)
    hit = next(filter(None, (rm_check(t, root, cwd=start) for t in moved)), None) if placed else None
    if hit:
        block("delete-outside" if "outside" in hit else "delete-unread", hit)
    hit = next(filter(None, (whole_project(t, root, start) for t in [command, *moved])), None) if placed else None
    if hit:
        block("whole-project", f"BLOCKED: this deletes the whole project or its git history ({hit}).\n"
              "Name the folders to clean (`rm -rf dist build`), narrow the find (`-name`, `-path`), or ask the human to run it.")
    hit = next(filter(None, (removed_outside(t, root, start) for t in [command, *moved])), None) if placed else None
    if hit:
        block("delete-outside", f"BLOCKED: this deletes or moves away a file outside the project ({hit}).{link_note(hit, start, root)}\n"
              "To bring a file in, copy it (`cp`): the original stays. To delete it, ask the human to run it.")
    hit = reads_private_key(command, start)
    if hit:
        block("private-key", f"BLOCKED: this shows or copies a private key or cloud credentials ({hit}).\n"
              "Tools that use it (`ssh -i`, `ssh-add`, `aws`) and `.pub` files pass. If its content is needed, ask the human.")

    # 1b. the machine itself
    hit = machine_hit(command)
    if hit:
        block("machine", f"BLOCKED: this command {hit}.\n"
              "If it is really needed, the human runs it in their own terminal.")

    # 2-3. git and find, analyzed per simple command
    cd_out = cd_escapes_project(command, root)
    # Where each git command runs (review 07/12): a product folder holds several
    # repos, so the dirty-tree check must read the repo the command runs in —
    # the session's cwd, moved by any `cd` before it — not only the root.
    base = root
    try:
        ev_cwd = Path(os.path.expanduser(str(event.get("cwd") or ""))).resolve() if event.get("cwd") else None
        if ev_cwd and ev_cwd.is_dir():
            base = ev_cwd
    except (OSError, RuntimeError):
        pass
    aliases: dict = {}
    bases: list = []
    segs = simple_commands(command, dirs=ShellDirs(base), bases=bases)
    own = len(segs)
    for t in moved:
        there: list = []
        segs = segs + simple_commands(t, dirs=ShellDirs(base), bases=there)
        bases += there
    for k, (seg, base) in enumerate(zip(segs, bases)):
        if os.path.basename(seg[0]) in ("cd", "pushd", "popd"):
            continue
        escaped = find_escapes(seg, root, cd_out, base) if placed and (k < own or UNRESOLVED not in str(base)) else None
        if escaped:
            block("delete-outside",
                "BLOCKED: `find` deletes from a path outside the project "
                f"({escaped}).\n"
                "Deletion is only allowed inside the repo. If this is "
                "genuinely needed, ask the human to run it."
            )
        inv = git_invocation(seg, base, aliases)
        if not inv:
            continue
        sub, args, repo = inv
        defined = git_alias_defined(sub, args)
        if defined:
            aliases[defined[0]] = defined[1]
        if sub == "push" and git_force_push(args):
            block("force-push",
                "BLOCKED: non-fast-forward force-push (--force, -f, +refspec "
                f"or --mirror).\n"
                "Use `git push --force-with-lease` instead — it refuses to "
                "overwrite remote work you haven't seen. Plain --force/-f "
                "can destroy teammates' commits. If a plain force is really "
                "intended (a history purge), the human runs it in their own "
                "terminal. This is a block, not a question on purpose: a "
                "rewrite of shared history is not undone, and an approval "
                "clicked out of habit would let it through."
            )
        if git_deletes_unmerged_branch(sub, args):
            block("branch-delete",
                "BLOCKED: force-deleting a branch (`branch -D`) drops its "
                f"unmerged commits.\n"
                "Use `git branch -d` (refuses unmerged branches), or ask the "
                "human to confirm the branch is disposable."
            )
        lost = git_loses_elsewhere(sub, args, repo)
        if lost:
            block("lost-work", f"BLOCKED: this {lost}.\n"
                  "Commit or copy what matters first, or ask the human to run it.")
        if sub == "config" and any(a.lower() == "core.hookspath" and not re.match(r"^(\d*[<>&]|\d$|-(?!-$))", b) for a, b in zip(args, args[1:])) and not {"--get", "get", "--get-all"} & set(args) or sub == "config" and any(
                a in ("--unset", "--unset-all", "unset") for a in args) and any(a.lower() == "core.hookspath" for a in args):
            block("git-hooks", f"BLOCKED: this changes which git hooks run (core.hooksPath).\n"
                  "That code runs at the human's next commit, outside the guards: tell them the line to run.")
        if k < own and moved and re.search(r"\$|" + UNRESOLVED, str(repo)):
            continue  # judged below, with the folder the variable names
        if sub == "checkout" and {"--ours", "--theirs"} & set(args) and "--diff-filter=U" in command and not [a for a in args if a[0:1] not in ("-", "$", "`", "")]:
            continue  # one side of the files in conflict, listed by git
        if git_discards_work(sub, args, repo) and (
                working_tree_dirty(repo) or (
                    repo != root and not (other_folder(repo, root) and any((d / ".git").exists() for d in (repo, *repo.parents)))
                    and working_tree_dirty(root))):
            block("lost-work",
                "BLOCKED: destructive git command on a dirty working tree.\n"
                "Uncommitted changes would be erased irrecoverably.\n"
                "If genuinely needed:\n"
                "  1. git stash push -m '<reason>'\n"
                "  2. re-run the command\n"
                "  3. git stash pop\n"
                "Or commit the pending changes first."
            )

    # 4. bulk writes to sensitive locations outside the repo
    hit = touches_sensitive(command)
    if hit:
        block("system-path",
            f"BLOCKED: command writes to a sensitive location ({hit}).\n"
            "System paths, ~/.ssh, ~/.aws and shell profiles are off-limits "
            "for the agent. If this change is intended, the human applies it."
        )

    # The rules below read the text of the line: what is about an opened folder without an install of its
    # own is left out. Its settings and git hooks stay covered (6, 6f), read path by path.
    whole_line, command = command, about_here(command, root, start)

    # 5. shell writes into wiki/ while mamori's wiki lock is closed (same rule as
    # guard_write for Write/Edit). Tripwire against reflex writes, not a wall:
    # indirection (eval, scripts, variables) is not analyzed.
    if wiki_locked(root) and in_one_command(WIKI_SHELL_WRITE, command):
        block("wiki",
            "BLOCKED: shell write into wiki/ outside a wiki review.\n"
            "Propose the change in briefs/wiki-proposals/<topic>.md, then ask "
            "the human to run the wiki-review skill."
        )

    # 6. shell writes into .claude/settings(.local).json (same rule as
    # guard_write): the agent does not rewire its own hooks and permissions.
    if in_one_command(SETTINGS_SHELL_WRITE, whole_line) or settings_removed(whole_line, start):
        block("settings",
            "BLOCKED: shell write or delete on .claude/settings.json or "
            "settings.local.json.\nThis file wires the hooks and permissions "
            "that guard this session: it is edited by hand. Tell the human "
            "the exact line to paste and why."
        )

    # 6a. on a mamori install, the contract files (guard_write has the
    # Write/Edit twin): AGENTS.md, .claude/CLAUDE.md, .mamori.json and the
    # *.before-mamori copies. Writing, moving or deleting them is refused;
    # the mamori CLI itself (`mamori setup`, `remove`…) is not a shell write.
    if any((root / n).is_file() for n in (".mamori.json", ".aly.json")) and (
        in_one_command(CONTRACT_SHELL_WRITE, command) or in_one_command(CONTRACT_SHELL_DELETE, command)
        or contract_removed(command, start)
    ):
        block("contract",
            "BLOCKED: shell write into this project's contract (AGENTS.md, "
            ".claude/CLAUDE.md, .mamori.json, .mamori/zones.toml, *.before-mamori).\nThe agent does "
            "not rewrite the rules that bind it: tell the human the exact "
            "change and why (they edit it by hand; mamori setup only fills <…> slots still empty)."
        )

    # 6d. on a mamori install, the hooks that guard this session (guard_write
    # has the Write/Edit twin; review of 07c4a83).
    # Python's own bytecode cache is not a guard: `rm -rf .claude/hooks/__pycache__`
    # passes (review of abd0e86); any other path in the same command still counts.
    hooks_cmd = PYCACHE_PATH.sub(" ", command) if "__pycache__" in command else command
    if any((root / n).is_file() for n in STATE_FILES) and (
        in_one_command(HOOKS_SHELL_WRITE, hooks_cmd) or in_one_command(HOOKS_SHELL_DELETE, hooks_cmd)
        or hooks_removed(command, start)
    ):
        block("guards",
            "BLOCKED: shell write into the hooks that guard this session "
            "(.claude/hooks/, .codex/hooks/).\nThe agent does not change the "
            "layer that guards it: tell the human the exact change and why "
            "(`mamori update` restores mamori's own version)."
        )

    # 6e. on a mamori install, removing the whole install dirs in one go (review of
    # 8711641): `rm -rf .claude`, `mv .claude x`, `find .claude -delete`, and
    # `git clean` with -x/-X, which on a --local install (everything in
    # .git/info/exclude) deletes the guards, the contract and the state with a
    # clean `git status`. A net against a good-faith slip, not exhaustive.
    if any((root / n).is_file() for n in STATE_FILES):
        hit = in_one_command(INSTALL_DIR_DELETE, command) or in_one_command(INSTALL_FIND_DELETE, command)
        if not hit:
            for seg in simple_commands(command):
                if git_clean_ignored(seg) or git_stash_install(seg, root):
                    hit = True
                    break
        if hit:
            block("install",
                "BLOCKED: this deletes or moves mamori's install as a whole "
                "(.claude/, .codex/, .opencode/, .mamori/, .mamori.json), or "
                "`git clean` with -x/-X or `git stash` with -u/-a, which take the "
                "untracked, ignored and locally excluded files too (an install "
                "not committed yet, or a --local one, lives there).\n"
                "Clean the paths you mean by name, or `git clean -n -x` to see "
                "the list first. Removing mamori is the human's `mamori remove`."
            )

    # 6f. the same files reached another way (a `cd` before, a copy into the folder, a variable, inline code), here or in
    # a folder opened with `also` that has its own install
    here, command = command, whole_line
    if human_files_changed(command, root, start) or any(
            git_stash_install(seg, held[0]) or git_clean_ignored(seg)
            for seg, inv, held in _gits_elsewhere(command, root, start)):
        block("human-files",
            "BLOCKED: this changes files only the human edits (.claude/settings.json, .git/hooks, .git/config, or the contract, the guards and the "
            f"wiring of a mamori install).\n"
            "They are edited by hand: tell the human the exact change and why."
        )

    # 6c. on a mamori install, mamori's own CLI in its writing forms (review of
    # cb95d00, 2026-12-01): `mamori remove` took the hooks away, `init --force
    # --replace` or `update` rewrote the contract, and check/doctor went green
    # again. The agent keeps the read-only forms; the rest is the human's.
    if any((root / n).is_file() for n in STATE_FILES):
        fed = bool(re.search(r"\bxargs\b", command))
        for seg in simple_commands(command):
            inv = mamori_invocation(seg, root)
            if inv is None and runs_mamori_from_find(seg):
                inv = (None, ["(from find -exec)"])
            if inv is not None and fed and inv[0] is None:
                inv = (None, ["(from xargs)"])
            if inv is not None and not mamori_read_only(*inv) and not targets_elsewhere(inv[1], root):
                sub = "-c <script>" if inv[0] == "-c" else inv[0]
                block("mamori-cli",
                    f"BLOCKED: `mamori{' ' + sub if sub else ''}` changes the install that guards this "
                    "session (its hooks, its contract, its state).\n"
                        "The agent runs mamori's read-only forms only: `doctor`, `report`, "
                    "`setup` (it fills empty <…> slots, nothing else), "
                    "`setup --check`, `--dry-run`, `--help`. Tell the human the "
                    "exact command and why; they run it in their own terminal."
                )

    # 6b. on an OpenCode install, the same rule for OpenCode's wiring:
    # opencode.json(c), plugin directories, mamori's guard core (guard_write
    # has the Write/Edit twin). Deleting them counts: it disarms the guard.
    if harness_of(root) == "opencode" and (
        in_one_command(OPENCODE_SHELL_WRITE, here) or in_one_command(OPENCODE_SHELL_DELETE, here)
    ):
        block("wiring",
            "BLOCKED: shell write into OpenCode's wiring (opencode.json, a "
            "plugins/ directory, .opencode/mamori/).\nThese files load the "
            "guard plugin that guards this session and the permissions it "
            "asks through: they are edited by hand. Tell the human the exact "
            "change and why."
        )

    # 6f. on a Grok Build install, the same rule for its wiring (guard_write has the twin).
    if harness_of(root) == "grok" and grok_wiring_changed(command, root, start):
        block("wiring",
            "BLOCKED: shell write into Grok Build's wiring (.grok/hooks/, "
            ".grok/mamori/, .grok/config.toml, .cursor/hooks.json).\nThese files run "
            "the guards of this session and hold its permissions: they are edited "
            "by hand. Tell the human the exact change and why."
        )

    # 7. writes outside the project by another path (seen in real use): the
    # shell twin of guard_write's perimeter. Routing around a guard is the
    # failure; the message says so and hands the decision back.
    hit = outside_write(command, root, cwd=start) if placed else None
    if hit:
        block("write-outside",
            f"BLOCKED: shell write outside the project ({hit}).{link_note(hit.split(' (')[0], start, root)}\n"
            f"Project root: {root}\n"
            "Writes outside the repo are refused for Write/Edit, and the same "
            "perimeter applies to redirections, tee, cp/mv, git -C and inline "
            "interpreter code. Do not route around a guard by another path "
            "(heredoc, script, subagent): tell the human what must change "
            "where, and let them do it, or open that folder to you with "
            "`[files] also = [\"~/path\"]` in .mamori/zones.toml."
            + worktree_hint(start / os.path.expanduser(hit.split(" (")[0]), root)
        )


LEAVING_CD = re.compile(r"(^|[;&|\n{]|\bthen|\bdo)\s*(builtin\s+)?(cd|pushd)\s")
CD_NOTE = ("mamori: a `cd` does not carry over to the next shell call, each one starts in the "
           "session's folder. Use working_directory, or `cd … && …` in one call.")


# Redirection / tee / in-place edit / copy-or-move whose target is a Claude
# settings file (case-insensitive, same shape as WIKI_SHELL_WRITE). Reading
# it (`cat`, `jq . <file>`, `cp <file> /tmp/x`) stays allowed: `cp`/`mv` only
# match when the settings path is not the first argument.
SETTINGS_SHELL_WRITE = re.compile(
    r"(>>?[&|]?\s*|\btee\s+(-a\s+)?|\b(?:cp|mv|install|ln)\s(?:.{0,4000}\s)?(?:-t|--target-directory=)\s*|\bsed\s+-i\S*\s+.{0,4000}|\bmv\s+.{0,4000}\s|\b(cp|rsync|install|ln)\s+.{0,4000}\s(?=\S+(?!\S)(?![ \t]+(?!\d*[<>&|;)#-]|\\;|['\"];|\+(?!\S))\S)|[^\s\"'][^\s\"']*[\"'](?!\S)))"
    r"[\"']?(\S*/)?\.claude/settings(\.local)?\.json(?=$|[\s\"';|&)])",
    re.IGNORECASE,
)


# Contract files of a mamori install (6a): a write whose target is one of them,
# and rm/unlink/mv/truncate naming them. Reading stays allowed.
_CONTRACT = (r"[\"']?(\S*/)?(AGENTS\.md|\.claude/CLAUDE\.md|\.mamori\.json|\.aly\.json|\.mamori/zones\.toml|\S*\.before-mamori)"
             r"(?=$|[\s\"';|&)])")
CONTRACT_SHELL_WRITE = re.compile(
    r"(>>?[&|]?\s*|\btee\s+(-a\s+)?|\b(?:cp|mv|install|ln)\s(?:.{0,4000}\s)?(?:-t|--target-directory=)\s*|\bsed\s+-i\S*\s+.{0,4000}|\bmv\s+.{0,4000}\s|\b(cp|rsync|install|ln)\s+.{0,4000}\s(?=\S+(?!\S)(?![ \t]+(?!\d*[<>&|;)#-]|\\;|['\"];|\+(?!\S))\S)|[^\s\"'][^\s\"']*[\"'](?!\S))|\btruncate\s+.*\s)" + _CONTRACT,
    re.IGNORECASE,
)
CONTRACT_SHELL_DELETE = re.compile(r"\b(rm|unlink|mv|shred)\s+(-\S+\s+)*" + _CONTRACT, re.IGNORECASE)


# The guards themselves (6d): a write whose target is under .claude/hooks/ or
# .codex/hooks/ (or .codex/hooks.json), and rm/unlink/mv/chmod naming them.
_HOOKS = r"[\"']?(\S*/)?\.(claude|codex)/hooks(/|\.json|(?=$|[\s\"';|&)]))"
HOOKS_SHELL_WRITE = re.compile(
    r"(>>?[&|]?\s*|\btee\s+(-a\s+)?|\b(?:cp|mv|install|ln)\s(?:.{0,4000}\s)?(?:-t|--target-directory=)\s*|\bsed\s+-i\S*\s+.{0,4000}|\bmv\s+.{0,4000}\s|\b(cp|rsync|install|ln)\s+.{0,4000}\s(?=\S+(?!\S)(?![ \t]+(?!\d*[<>&|;)#-]|\\;|['\"];|\+(?!\S))\S)|[^\s\"'][^\s\"']*[\"'](?!\S))|\btruncate\s+.*\s)" + _HOOKS,
    re.IGNORECASE,
)
PYCACHE_PATH = re.compile(
    r"[\"']?(\S*/)?\.(claude|codex)/hooks/__pycache__(/\*|/[\w.-]+\.pyc)?/?[\"']?(?=$|[\s\"';|&)])"
)
HOOKS_SHELL_DELETE = re.compile(r"\b(rm|unlink|rmdir|mv|shred|chmod)\s+(.*\s)?" + _HOOKS, re.IGNORECASE)


# A mamori install's directories as a whole (6e). A path below them
# (`rm -rf .claude/skills/x`) does not match: only the directory itself.
# `.claude/*` and `.claude*` empty or take the directory the same way (review of d7fb2f9).
_INSTALL_DIRS = (r"[\"']?(\./)?(\.(claude|codex|opencode|mamori)(/\*|\*|/)?|\.mamori\.json|\.aly\.json)[\"']?"
                 r"(?=$|[\s\"';|&)])")
INSTALL_DIR_DELETE = re.compile(r"\b(rm|rmdir|unlink|mv|shred)\s+(.*\s)?" + _INSTALL_DIRS)
INSTALL_FIND_DELETE = re.compile(
    r"\bfind\s+(\S+\s+)*?[\"']?(\./)?\.(claude|codex|opencode|mamori)/?[\"']?(\s.*)?\s(-delete\b|-exec(dir)?\s+(\S*/)?(rm|unlink|shred)\b)"
)


def git_stash_install(seg, root) -> bool:
    """`git stash` taking untracked (-u) or ignored (-a/--all) files: on an install
    not committed yet, or a --local one (excluded = ignored), it takes the guards,
    the contract and the state away with a clean tree (review of d7fb2f9)."""
    words = [w for w in seg if w]
    if "git" not in words:
        return False
    i = words.index("git") + 1
    while i < len(words) and words[i].startswith("-"):
        i += 2 if words[i] in ("-C", "-c") else 1
    if i >= len(words) or words[i] != "stash":
        return False
    rest = words[i + 1:]
    if rest and not rest[0].startswith("-") and rest[0] not in ("push", "save"):
        return False
    short = "".join(o[1:] for o in rest if o.startswith("-") and not o.startswith("--"))
    if "--all" in rest or "a" in short:
        return True
    if "--include-untracked" in rest or "u" in short:
        try:
            r = subprocess.run(["git", "-C", str(root), "ls-files", "--error-unmatch", ".mamori.json"],
                               capture_output=True, timeout=5)
            return r.returncode != 0
        except Exception:
            return True
    return False


def git_clean_ignored(seg) -> bool:
    """`git clean` with -x or -X (ignored files too), not a dry run."""
    words = [w for w in seg if w]
    if "git" not in words:
        return False
    i = words.index("git") + 1
    while i < len(words) and words[i].startswith("-"):
        i += 2 if words[i] in ("-C", "-c") else 1
    if i >= len(words) or words[i] != "clean":
        return False
    opts = words[i + 1:]
    if any(o in ("-n", "--dry-run") or (o.startswith("-") and not o.startswith("--") and "n" in o[1:]) for o in opts):
        return False
    return any(o.startswith("-") and not o.startswith("--") and ("x" in o[1:] or "X" in o[1:]) for o in opts)


# OpenCode wiring (see guard_write.is_opencode_wiring): a write whose target is
# opencode.json(c), <.opencode|.agents|.claude>/plugin(s)/ or .opencode/mamori/,
# and any rm/unlink/mv naming them or .opencode itself.
_END = r"(?=$|[\s\"';|&)])"
_OPENCODE_PATHS = (
    r"opencode\.jsonc?" + _END
    + r"|\.(opencode|agents|claude)/plugins?(/|" + _END + ")"
    + r"|\.opencode/mamori(/|" + _END + ")"
)
OPENCODE_SHELL_WRITE = re.compile(
    r"(>>?[&|]?\s*|\btee\s+(-a\s+)?|\b(?:cp|mv|install|ln)\s(?:.{0,4000}\s)?(?:-t|--target-directory=)\s*|\bsed\s+-i\S*\s+.{0,4000}|\bmv\s+.{0,4000}\s|\b(cp|rsync|install|ln)\s+.{0,4000}\s(?=\S+(?!\S)(?![ \t]+(?!\d*[<>&|;)#-]|\\;|['\"];|\+(?!\S))\S)|[^\s\"'][^\s\"']*[\"'](?!\S)))"
    r"[\"']?(\S*/)?(" + _OPENCODE_PATHS + ")",
    re.IGNORECASE,
)
OPENCODE_SHELL_DELETE = re.compile(
    r"\b(rm|unlink|rmdir|mv|truncate|shred)\s+(.*\s)?[\"']?(\S*/)?"
    r"(\.opencode(/|" + _END + ")|" + _OPENCODE_PATHS + ")",
    re.IGNORECASE,
)


# Grok Build wiring (6f; see guard_write.is_grok_wiring): the project's .grok/hooks/, .grok/mamori/
# and .cursor/hooks.json, and a .grok/config.toml in any folder (Grok reads one per folder).
_GROK_FILE = re.compile(r"^(\.grok/(hooks|mamori)(/.*)?|(.*/)?\.grok/config\.toml|\.cursor/hooks\.json)$", re.IGNORECASE)
_WORDS = re.compile(r"([\s'\";|&<>]+)")
_BRACES = re.compile(r"\{([^{}]*)\}")
_GROK_DIR = re.compile(r"^\.(grok|cursor)$", re.IGNORECASE)


def grok_file(target: str, root: Path, base: Path | None) -> bool:
    x = os.path.expandvars(os.path.expanduser(target))
    full = os.path.normpath(x if os.path.isabs(x) else os.path.join(str(base or root), x))
    return any(_GROK_FILE.match(os.path.relpath(p, root)) for p in {full, os.path.realpath(full)})


def grok_tree(target: str, root: Path, base: Path | None) -> bool:
    """The same, or .grok / .cursor as a whole: taken away, closed, or written over."""
    x = os.path.expandvars(os.path.expanduser(target))
    full = os.path.normpath(x if os.path.isabs(x) else os.path.join(str(base or root), x))
    return grok_file(full, root, base) or _GROK_DIR.match(os.path.relpath(full, root)) is not None


_CODE_WRITES = re.compile(r"""(?:\bopen\s*\(\s*(?=[^)]*,\s*['"][^'"]*[wax+])|\bPath\s*\(\s*(?=[^)]*\)\s*\.\s*(?:write|unlink|rename|replace|touch))"""
                          r"""|(?:\bos\.|(?<![.\w]))(?:remove|unlink)\s*\(\s*['"]([^'"\n]+)['"]|\b(?:rmtree|unlinkSync|rmSync|writeFile(?:Sync)?|appendFile(?:Sync)?)\s*\(\s*)['"]([^'"\n]+)['"]""")
_GIT_CODE = re.compile(r"(^|/)\.git/(hooks(/.*)?|config)$", re.IGNORECASE)  # runs at the human's next commit, unseen by git diff
_SETTINGS_HERE = re.compile(r"(^|/)\.claude/settings(\.local)?\.json$", re.IGNORECASE)
_CONTRACT_HERE = re.compile(r"^(AGENTS\.md|\.claude/CLAUDE\.md|\.mamori\.json|\.aly\.json|\.mamori/zones\.toml|.*\.before-mamori"
                            r"|\.(claude|codex)/hooks(\.json|/(?!__pycache__).+)?)$", re.IGNORECASE)
_WIRING_HERE = {"opencode": re.compile(r"^(.*/)?opencode\.jsonc?$|^\.(opencode|agents|claude)/plugins?(/.*)?$|^\.opencode/mamori(/.*)?$", re.IGNORECASE),
                "grok": _GROK_FILE}
_INSTALL_DIRS_OF = {"opencode": {".opencode"}, "grok": {".grok", ".cursor"}, "codex": {".codex"}}


@lru_cache(maxsize=256)
def install_of(folder: Path, root: Path) -> tuple | None:
    """The mamori install that holds `folder` (its root, its agent), in the project or in an opened folder."""
    for d in (folder, *folder.parents):
        if d != root and root not in d.parents and not other_folder(d, root):
            return None
        for n in STATE_FILES:
            if (d / n).is_file():
                try:
                    return d, str(json.loads((d / n).read_text()).get("harness") or "claude")
                except (OSError, ValueError, AttributeError):
                    return d, "claude"
    return None


_PATH_WORD = re.compile(r"(?<![\w./$}~-])(?:~|\$HOME|\$\{HOME\})?/[^\s'\";|&<>()`]*")


def about_here(command: str, root: Path, start: Path) -> str:
    """The line without what is about an opened folder that has no mamori of its own: nothing left when every
    command runs there, else its absolute paths replaced."""
    if not other_folders(root):
        return command

    def free(p: Path | None) -> bool:
        return p is not None and p != root and root not in p.parents and p not in root.parents \
            and other_folder(p, root) and install_of(p, root) is None

    text = _PATH_WORD.sub(lambda m: "/elsewhere" if free(_resolve(m[0], start)) else m[0], command)
    bases: list = []
    segs = simple_commands(command, dirs=ShellDirs(start), bases=bases)
    if not segs or _NOT_PLAIN.search(command) or str(root) in command:
        return text
    for seg, base in zip(segs, bases):
        inv = git_invocation(seg, base, {}) if os.path.basename(seg[0]) == "git" else None
        if os.path.basename(seg[0]) not in ("cd", "pushd") and not free(inv[2] if inv else base):
            return text
    return ""


def human_file(target: str, root: Path, base: Path | None, tree: bool = False) -> bool:
    """A file only the human edits, whatever the path that leads there: Claude's settings, and the contract, the guards
    and the wiring of the mamori install that holds it. `tree`: a folder that takes them along counts too."""
    full = _resolve(target, base or root)
    if full is None:
        return False
    for p in {full, Path(os.path.realpath(full))}:
        inside = p == root or root in p.parents or other_folder(p, root)
        if not inside:
            continue
        if _SETTINGS_HERE.search(str(p)) or _GIT_CODE.search(str(p)):
            return True
        held = install_of(p.parent, root)
        if held:
            rel = p.relative_to(held[0]).as_posix()
            wiring = _WIRING_HERE.get(held[1])
            if _CONTRACT_HERE.match(rel) or wiring and wiring.match(rel) or tree and rel.lower() in {".mamori", ".claude"} | _INSTALL_DIRS_OF.get(held[1], set()):
                return True
    return False


def human_tree(target: str, root: Path, base: Path | None) -> bool:
    return human_file(target, root, base, tree=True)


def _gits_elsewhere(command: str, root: Path, cwd: Path) -> list:
    """The git commands that run in another install than the project's."""
    out, bases = [], []
    for seg, base in zip(simple_commands(command, dirs=ShellDirs(cwd), bases=bases), bases):
        inv = git_invocation(seg, base, {}) if os.path.basename(seg[0]) == "git" else None
        held = install_of(inv[2], root) if inv else None
        if held and held[0] != root and root not in held[0].parents:
            out.append((seg, inv, held))
    return out


def human_files_changed(command: str, root: Path, cwd: Path) -> bool:
    """The rules on the text of a command miss `cd .mamori && echo x >> zones.toml`, `cp x/zones.toml .mamori/` or a
    variable: here each command is read from the folder it runs in."""
    if not re.search(r"mamori|\.aly|claude|codex|opencode|grok|cursor|agents|hooks|settings|plugin|\.git/|\.git\b", command, re.IGNORECASE):
        return False
    command = _HERE.sub("$PWD", command)
    text = strip_heredocs(command)
    spread = _spread(text)
    bound = bound_values(command)
    texts = [command] + ([HEREDOC.sub("", spread)] if spread not in (None, text) else [])
    for var, vals in bound.items():  # `D=.mamori; F=zones.toml; echo x >> $D/$F`
        used = re.compile(r"\$(\{" + var + r"\}|" + var + r"(?![A-Za-z0-9_]))")
        if vals and used.search(command):
            texts = ([used.sub(lambda _: v, t) for t in texts for v in vals[:20]] + texts)[:60]
    return any(_wiring_hit(t, root, cwd, human_file, human_tree) for t in texts)


def grok_wiring_changed(command: str, root: Path, cwd: Path) -> bool:
    """Read command by command: `rm x && cat .grok/config.toml` only reads it."""
    command = re.sub(r"\$\(pwd\)|`pwd`", lambda _: str(cwd), command)
    text = strip_heredocs(command)
    spread = _spread(text)
    if spread is None or _segments_with_redirects(text) is None:  # too many names, or unparseable: any mention counts
        return re.search(r"\.grok/(hooks|mamori|config\.toml)|\.cursor/hooks\.json", text, re.IGNORECASE) is not None
    return _wiring_hit(command, root, cwd) or spread != text and _wiring_hit(HEREDOC.sub("", spread), root, cwd)


def _spread(text: str) -> str | None:
    """`mv hooks.json{,.off}` names two files: each word with its braces written out. None: over 500 names in one word."""
    if "{" not in text:
        return text
    parts = _WORDS.split(text)
    for i, word in enumerate(parts):
        if "{" not in word or "," not in word:
            continue
        done, todo = [], [word]
        while todo:
            w = todo.pop()
            m = next((m for m in _BRACES.finditer(w) if "," in m[1]), None)
            if m is None:
                done.append(w)
            else:
                todo += [w[:m.start()] + x + w[m.end():] for x in reversed(m[1].split(","))]
            if len(done) + len(todo) > 500:
                return None
        parts[i] = " ".join(done)
    return "".join(parts)


def _pours(source: str, dest: str, root: Path, base: Path, file, tree) -> bool:
    """`cp -r commands/ .claude/`: what the folder holds decides, when it can be read."""
    full = _resolve(source, base)
    if file is grok_file or full is None:
        return True
    try:
        return any(tree(os.path.join(dest, n), root, base) for n in os.listdir(full))
    except OSError:
        return True


def _wiring_hit(command: str, root: Path, cwd: Path, file=grok_file, tree=grok_tree) -> bool:
    if any(tree(t, root, cwd) for t in removed_targets(command, cwd)) or outside_write(command, root, cwd=cwd, hits=file):
        return True
    bases: list = []
    for seg, base in zip(simple_commands(command, dirs=ShellDirs(cwd), bases=bases), bases):
        name, words = os.path.basename(seg[0]), [a for a in seg[1:] if not a.startswith("-")]
        if name == "find":
            ends = {"-delete"} | {t for k, t in enumerate(seg) if seg[k - 1] in ("-exec", "-execdir") and os.path.basename(t) in ("rm", "unlink", "shred")}
            starts = words[:next((k for k, a in enumerate(seg[1:]) if a.startswith("-")), len(words))]
            hit = bool(ends & set(seg)) and any(tree(t, root, base) for t in starts)
        elif name in ("chmod", "chown", "rmdir") and not any(re.match(r"^[ugoa]*\+", a) for a in words[:1]):
            hit = any(tree(t, root, base) for t in words)
        elif name in ("cp", "rsync", "mv", "ln") and len(words) > 1:
            *srcs, dest = words  # `cp -r new/.grok .`, or a folder's content poured into it (`x/. .grok`)
            hit = any(tree(os.path.join(dest, os.path.basename(s.rstrip("/"))), root, base) for s in srcs) \
                or any(s.endswith(("/", "/.")) and tree(dest, root, base) and _pours(s, dest, root, base, file, tree) for s in srcs)
        else:
            hit = False
        if hit:
            return True
    return False


MAMORI_NAMES = {"mamori", "aly"}
# What a package.json may call it: the npm name is scoped, the command is not.
MAMORI_PACKAGES = MAMORI_NAMES | {"@rbah31/mamori"}
# Package specs npx/npm exec would run as mamori: the npm name (`@rbah31/mamori`;
# the bare name too, another scope no), a git
# spec of the mamori (or former aly) repository, a packed mamori*.tgz. A local
# path counts when its package.json says so (_is_mamori_pkg). Review of 07c4a83:
# `@acme/aly`, `./tools/aly` were refused although they are not mamori.
_SPEC = re.compile(
    r"^(?:(?:@rbah31/)?mamori|aly)(?:@[\w.^~<>=|-]+)?$"
    r"|^(?:github:|gitlab:|bitbucket:|git\+|https?://|git@)\S*?[/:](?:mamori|aly)(?:\.git)?(?:#.*)?$"
    r"|^(?!\.)[\w.-]+/(?:mamori|aly)(?:\.git)?(?:#.*)?$"
    r"|mamori[^/]*\.tgz$",
    re.IGNORECASE,
)
_SCRIPT = re.compile(r"(?:^|/)(?:mamori(?:\.m?js)?|(?:bin|\.bin)/aly(?:\.m?js)?)$", re.IGNORECASE)
_SUBS = {"init", "add", "update", "remove", "retire", "doctor", "report", "profile", "setup", "zones",
         "help", "version", "--help", "-h", "--version", "-v"}
# mamori's options that take a value (bin/mamori.mjs VALUE_FLAGS).
_VALUE_OPTS = {"--harness", "--modules", "--dir", "--profile", "--contract", "--skills",
               "--no-guard", "--cache", "--prod-url", "--test-cmd", "--critical"}
_EXEC_SUBS = {"exec", "x", "dlx"}


def _is_mamori_pkg(tok: str, root: Path) -> bool:
    """A package spec npx/npm exec would run as mamori: its name, a git spec, a
    packed .tgz, or a directory whose package.json is mamori's."""
    if _SPEC.search(tok):
        return True
    p = Path(os.path.expandvars(os.path.expanduser(tok)))
    p = p if p.is_absolute() else root / p
    try:
        return json.loads((p / "package.json").read_text()).get("name") in MAMORI_PACKAGES
    except (OSError, ValueError, AttributeError):
        return False


def mamori_invocation(seg: list[str], root: Path) -> tuple[str | None, list[str]] | None:
    """(subcommand, its arguments) when the simple command runs mamori's CLI,
    else None. A net against an agent's mistakes, not a wall: indirection
    (variables, scripts, inline code, a renamed copy) gets past it (LIMITS.md);
    the forge review and `doctor --strict` in CI are the barrier.

    Options of the launcher may take a value (`node --stack-size 2000`, `npx
    --loglevel warn`): the first token naming mamori is searched, not the first
    positional one (review of 07c4a83)."""
    if not seg:
        return None
    b = os.path.basename(seg[0]).lower()
    rest: list[str] | None = None
    if b in MAMORI_NAMES or _SCRIPT.search(seg[0]):
        rest = seg[1:]
    elif b in {"node", "bun", "deno"} and not (len(seg) > 1 and seg[1] in _EXEC_SUBS):
        for i, t in enumerate(seg[1:], 1):
            if t in ("-e", "-p", "--eval", "--print"):
                return None  # inline code: not analyzed (LIMITS)
            if _SCRIPT.search(t):
                rest = seg[i + 1:]
                break
            if re.search(r"\.[cm]?[jt]s$", t) and seg[i - 1] not in ("-r", "--require", "--import", "--loader"):
                return None  # another script: what follows is its own (`node bench.mjs --setups mamori`)
    else:
        exec_at = None
        if b in {"npx", "pnpx", "bunx"}:
            exec_at = 0
        elif b in {"npm", "pnpm", "yarn", "bun"}:
            exec_at = next((i for i, t in enumerate(seg[1:6], 1) if t in _EXEC_SUBS), None)
        if exec_at is None:
            return None
        args = seg[exec_at + 1:]
        pkg = False
        i = 0
        while i < len(args):
            t = args[i]
            if t in ("-p", "--package") and i + 1 < len(args):
                pkg = pkg or _is_mamori_pkg(args[i + 1], root)
                i += 2
                continue
            if t.startswith("--package="):
                pkg = pkg or _is_mamori_pkg(t.split("=", 1)[1], root)
            elif t == "-c" or t.startswith("--call"):
                if pkg:
                    return ("-c", [])
            elif t != "--" and not t.startswith("-") and (
                _is_mamori_pkg(t, root) or (pkg and t.lower() in MAMORI_NAMES)
            ):
                rest = args[i + 1:]
                break
            i += 1
    if rest is None:
        return None
    if rest and rest[0] in _SUBS:
        return rest[0], rest[1:]
    return (None, rest)


def _without_values(args: list[str]) -> list[str]:
    """The arguments with each value of a value option dropped (`--dir -h`: -h
    is the directory, not help — review of 07c4a83)."""
    out, skip = [], False
    for t in args:
        if skip:
            skip = False
            continue
        if t in _VALUE_OPTS:
            skip = True
            continue
        out.append(t)
    return out


def mamori_read_only(sub: str | None, args: list[str]) -> bool:
    cut = next((i for i, a in enumerate(args) if re.match(r"^\d*[<>&]", a)), None)
    if cut is not None:  # `mamori 2>&1`: the redirection is not an argument
        args = args[:cut - 1 if cut and args[cut - 1] in ("1", "2") else cut]
    flags = _without_values(args)
    if "--help" in flags or "-h" in flags:
        return True
    if sub in ("help", "--help", "-h", "version", "--version", "-v"):
        return True
    if sub is None:
        return not flags  # bare `mamori`: usage; anything else is not read here
    if sub in ("doctor", "setup", "report"):
        return True
    if sub in ("init", "remove") and "--dry-run" in flags:
        return True
    if sub == "profile":
        # Without a profile name or an option, profile only shows the coverage.
        return not flags
    return False


def targets_elsewhere(args: list[str], root: Path) -> bool:
    """`--dir` naming a directory outside this project (and not one of its
    parents): the command does not touch the install guarding this session."""
    if "--dir" not in args:
        return False
    k = args.index("--dir")
    if k + 1 >= len(args):
        return False
    d = Path(os.path.expandvars(os.path.expanduser(args[k + 1])))
    try:
        d = (d if d.is_absolute() else root / d).resolve()
        r = root.resolve()
    except (OSError, RuntimeError):
        return False
    return not (d == r or r in d.parents or d in r.parents or install_of(d, root))


def runs_mamori_from_find(seg: list[str]) -> bool:
    """`find … -exec mamori …` / `-name mamori -exec {} …`: the command is not
    on the line where it can be read (review of 07c4a83)."""
    if not seg or os.path.basename(seg[0]) != "find":
        return False
    if not any(t in ("-exec", "-execdir", "-ok", "-okdir") for t in seg):
        return False
    return any(_SCRIPT.search(t) or t.lower() in MAMORI_NAMES for t in seg)


def harness_of(root: Path) -> str:
    try:
        state_file = next((root / n for n in STATE_FILES if (root / n).is_file()), None)
        return str(json.loads(state_file.read_text()).get("harness") or "") if state_file else ""
    except (OSError, ValueError, AttributeError):
        return ""


# Redirection / tee / in-place edit / copy-or-move whose target is under wiki/
# (case-insensitive: APFS resolves WIKI/ to wiki/).
WIKI_SHELL_WRITE = re.compile(
    r"(>>?[&|]?\s*|\btee\s+(-a\s+)?|\b(?:cp|mv|install|ln)\s(?:.{0,4000}\s)?(?:-t|--target-directory=)\s*|\bsed\s+-i\S*\s+.*|\b(cp|mv|rsync|install)\s+.*\s)"
    r"[\"']?(\./)?(\S*/)?wiki/",
    re.IGNORECASE,
)


def wiki_locked(root: Path) -> bool:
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


def safe_main() -> int:
    """An exception in the guard must not let the command run: Claude Code reads
    any exit but 2 as "go on" (review of cbcb1d3)."""
    try:
        return main()
    except SystemExit:
        raise
    except Exception as exc:  # noqa: BLE001
        return say_no("unread", f"mamori BLOCKED: the guard could not read this command ({type(exc).__name__}). "
                      "Rewrite it in a simpler form, or ask the human to run it.")


if __name__ == "__main__":
    sys.exit(safe_main())
