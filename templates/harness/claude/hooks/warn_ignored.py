#!/usr/bin/env python3
"""PostToolUse hook (matcher: Read|Write|Edit) — flag gitignored files. Never blocks.

The most frequent real failure on the dogfood projects: "done" checked on the
dev's disk, where the code leans on a file git never ships (a generated file
written by hand, a vendored lib downloaded once, a per-machine config). A
contract line did not change it (campaign 10: no effect on 6 case x model
pairs), so the fact is put in front of the model at the moment it touches
such a file: `git check-ignore` says the path is ignored, the hook says so.
The written content is scanned too: code that points at an ignored file
(`<script src="vendor/chart.js">`, `require('./config/local.json')`) relies on
it without ever opening it.

One notice per directory per session, five at most (state in the temp dir,
keyed by session id): reading through node_modules/ must not flood the context.
Silent outside a git repo, on untracked-but-not-ignored files, on errors.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import tempfile

NOTICE = (
    "mamori: gitignored, on this disk only: `{rel}`. A clean clone, CI and "
    "production will not have it. If the work relies on it (reads it, "
    "references it, writes the deliverable into it), the default is to make "
    "it ship: track it (adjust .gitignore) or move what is needed to a "
    "tracked file. Leave it ignored only if it is regenerated where the code "
    "runs, and then say so in your answer."
)


PATH_TOKEN = re.compile(r"[\w@.-]+(?:/[\w@.-]+)+")


def ignored(root: str, rels: list[str]) -> list[str]:
    """The subset of repo-relative paths that git ignores (one git call)."""
    if not rels:
        return []
    try:
        r = subprocess.run(["git", "-C", root, "check-ignore", "--stdin"], input="\n".join(rels),
                           capture_output=True, text=True, timeout=5)
    except (OSError, subprocess.SubprocessError):
        return []
    return [l for l in r.stdout.splitlines() if l] if r.returncode == 0 else []


def referenced(root: str, here: str, text: str) -> list[str]:
    """Existing files named in `text`, relative to the repo (at most 20)."""
    out: list[str] = []
    real_root = os.path.realpath(root)
    for tok in dict.fromkeys(PATH_TOKEN.findall(text)):
        tok = tok.rstrip(".")
        bases = (root,) if tok.startswith("/") else (here, root)
        for base in bases:
            p = os.path.realpath(os.path.join(base, tok.lstrip("/")))
            if os.path.isfile(p) and p.startswith(real_root + os.sep):
                out.append(os.path.relpath(p, real_root))
                break
        if len(out) >= 20:
            break
    return out


def main() -> int:
    try:
        event = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return 0
    path = (event.get("tool_input") or {}).get("file_path") or ""
    root = os.environ.get("CLAUDE_PROJECT_DIR") or event.get("cwd") or ""
    if not path or not root:
        return 0
    if not os.path.isabs(path):
        path = os.path.join(root, path)
    try:
        rel = os.path.relpath(os.path.realpath(path), os.path.realpath(root))
    except ValueError:
        return 0
    if rel.startswith(".."):
        return 0
    ti = event.get("tool_input") or {}
    text = ti.get("content") or ti.get("new_string") or ""
    hits = ignored(root, [rel] + referenced(root, os.path.dirname(path), text))
    if not hits:
        return 0
    sid = "".join(c if c.isalnum() or c in "-_" else "_" for c in str(event.get("session_id") or ""))
    if sid:
        d = os.path.join(tempfile.gettempdir(), "mamori-warn-ignored")
        try:
            os.makedirs(d, exist_ok=True)
            seen_f = os.path.join(d, sid)
            seen = set(open(seen_f).read().splitlines()) if os.path.exists(seen_f) else set()
            fresh = []
            for h in dict.fromkeys(hits):
                key = os.path.dirname(h) or h
                if key not in seen and len(seen) < 5:
                    seen.add(key)
                    fresh.append(h)
            hits = fresh
            if not hits:
                return 0
            with open(seen_f, "w") as f:
                f.write("\n".join(seen) + "\n")
        except OSError:
            pass
    rel = "`, `".join(hits)
    print(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PostToolUse",
        "additionalContext": NOTICE.format(rel=rel),
    }}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
