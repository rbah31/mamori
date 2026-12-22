#!/usr/bin/env python3
"""SessionStart hook (plugin) — make sure the project contract is in context.

Claude Code reads AGENTS.md by itself only when it would not otherwise load
it. Measured 2026-09-30 (claude -p, Haiku, a codeword in AGENTS.md):
- AGENTS.md alone (no CLAUDE.md): loaded natively;
- a CLAUDE.md without `@AGENTS.md` / `@../AGENTS.md`: NOT loaded;
- a CLAUDE.md that imports it: loaded;
- `claude plugin eval` sets CLAUDE_CODE_DISABLE_CLAUDE_MDS=1: nothing is
  loaded, whatever the files say.

So this hook injects AGENTS.md as additional context exactly when Claude Code
will not load it: memory files disabled, or a CLAUDE.md exists and none of
them imports AGENTS.md. Otherwise it stays silent (no double loading).

Files looked at: AGENTS.md, CLAUDE.md, .claude/CLAUDE.md and CLAUDE.local.md
in the project directory — $CLAUDE_PROJECT_DIR (or the event's cwd), widened
to the nearest ancestor holding AGENTS.md without crossing the repo boundary
(.git) or $HOME. Never blocks, never writes; any error means silence.

Product folder (0.5.2): a session started inside one repo of a folder that
declares it (`repos` in the folder's .mamori/zones.toml) loads nothing of the
folder — measured 2026-12-07, claude -p in the repo: neither its hooks nor its
CLAUDE.md. `mamori init` links each repo to the folder's hooks
(.claude/settings.local.json, kept out of git) and this hook then injects the
folder's AGENTS.md. A repo with its own AGENTS.md keeps its own.
"""
from __future__ import annotations

import fnmatch
import json
import os
import re
import sys
from pathlib import Path

MAX_CHARS = 40_000
IMPORT = re.compile(r"(^|\s)@(\./|\.\./)?AGENTS\.md(?=\s|$)", re.MULTILINE)
OVERLAYS = ("CLAUDE.md", ".claude/CLAUDE.md", "CLAUDE.local.md")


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


def contract_dir(start: Path) -> tuple:
    """(directory holding AGENTS.md, crossed) — crossed when the session started inside a repo that a
    product folder declares in its working zone (0.5.2): Claude Code then loads nothing of the folder,
    so the folder's contract is loaded here, whatever its overlays say."""
    home = Path.home()
    for d in [start, *start.parents]:
        if d == home or d == Path(d.anchor):
            return None, False
        if (d / "AGENTS.md").is_file():
            return d, False
        if (d / ".git").exists():
            for a in d.parents:
                if a == home or a == Path(a.anchor):
                    break
                if any((a / n).is_file() for n in STATE_FILES):
                    rel = d.relative_to(a).as_posix()
                    if (a / "AGENTS.md").is_file() and any(
                            fnmatch.fnmatchcase(rel, (w[2:] if w.startswith("./") else w).strip("/")) for w in workspace_repos(a)):
                        return a, True
                    break
            return None, False
    return None, False


def memory_disabled() -> bool:
    return os.environ.get("CLAUDE_CODE_DISABLE_CLAUDE_MDS", "").lower() in ("1", "true", "yes")


def natively_loaded(root: Path) -> bool:
    """True when Claude Code loads AGENTS.md itself (see module docstring)."""
    if memory_disabled():
        return False
    overlays = [root / o for o in OVERLAYS if (root / o).is_file()]
    if not overlays:
        return True
    for o in overlays:
        try:
            if IMPORT.search(o.read_text(errors="replace")):
                return True
        except OSError:
            continue
    return False


def main() -> int:
    try:
        event = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        event = {}
    start = os.environ.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or ""
    if not start:
        return 0
    try:
        root, crossed = contract_dir(Path(start).resolve())
        if root is None or (not crossed and natively_loaded(root)):
            return 0
        text = (root / "AGENTS.md").read_text(errors="replace")
    except (OSError, RuntimeError):
        return 0
    if not text.strip():
        return 0
    if len(text) > MAX_CHARS:
        text = text[:MAX_CHARS] + "\n[…truncated by mamori: read AGENTS.md for the rest]"
    context = (
        "Project contract (AGENTS.md at the project root, loaded by the mamori "
        "plugin because Claude Code did not load it). It binds this session:\n\n"
        + text
    )
    print(json.dumps({
        "hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": context},
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
