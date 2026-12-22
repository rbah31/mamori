#!/usr/bin/env python3
"""Friction probe at zero model cost: replay the Bash / Write / Edit calls of
past Claude Code sessions through mamori's guard hooks, offline, and count what
the guards would have blocked.

    python3 evals/replay-guards.py                       # aggregate counts
    python3 evals/replay-guards.py --hooks <dir>         # another guard version
    python3 evals/replay-guards.py --exclude 'client|bank' --json out.json

Reads ~/.claude/projects/-Users-*/*.jsonl (the transcripts Claude Code keeps),
runs each call through guard_bash.py / guard_write.py with the call's recorded
cwd as CLAUDE_PROJECT_DIR, and prints block counts by reason. The guards only
read (git status, file existence): nothing is executed or written. Calls whose
cwd no longer exists are skipped. Prints no command text unless --json is given
(the file stays local: transcripts may hold client data).

Reading the numbers: these sessions mostly ran WITHOUT mamori, so a block is
"what mamori would have stopped": true positives by design (force-push, writes
into another repo) and false positives alike. Classify a sample by hand.
First run (12/10/2026, ~2,500 calls of 7 personal projects): 11 % of Bash calls
and 23 % of writes blocked, most of them cross-repo work from supervisor
sessions; 33 were false positives (branch fix/guard-temp-sibling).
"""
from __future__ import annotations

import argparse
import collections
import glob
import json
import os
import re
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_HOOKS = HERE.parent / "templates" / "harness" / "claude" / "hooks"


def calls(pattern: str, exclude: re.Pattern | None):
    for proj in sorted(glob.glob(pattern)):
        if exclude and exclude.search(proj):
            continue
        for f in glob.glob(os.path.join(proj, "*.jsonl")):
            try:
                lines = open(f, errors="ignore")
            except OSError:
                continue
            for line in lines:
                if '"tool_use"' not in line:
                    continue
                try:
                    e = json.loads(line)
                except ValueError:
                    continue
                if e.get("type") != "assistant":
                    continue
                for c in (e.get("message") or {}).get("content") or []:
                    if isinstance(c, dict) and c.get("type") == "tool_use" and c.get("name") in ("Bash", "Write", "Edit"):
                        yield os.path.basename(proj), e.get("cwd"), c["name"], c.get("input") or {}


def reason(stderr: str) -> str:
    first = stderr.strip().split("\n")[0]
    first = re.sub(r"\(.*", "", first)  # drop the target: it may carry private paths
    return first.strip()[:80] or "(no message)"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--hooks", default=str(DEFAULT_HOOKS))
    ap.add_argument("--transcripts", default=os.path.expanduser("~/.claude/projects/-Users-*"))
    ap.add_argument("--exclude", default=None, help="regex on the project dir name")
    ap.add_argument("--json", default=None, help="write every call's verdict (with command text) here")
    a = ap.parse_args()
    exclude = re.compile(a.exclude, re.IGNORECASE) if a.exclude else None
    total = collections.Counter()
    blocked = collections.Counter()
    out = []
    for proj, cwd, tool, inp in calls(a.transcripts, exclude):
        if not cwd or not os.path.isdir(cwd):
            continue
        hook = "guard_bash.py" if tool == "Bash" else "guard_write.py"
        ev = {"tool_name": tool, "tool_input": {k: v for k, v in inp.items() if k in ("command", "file_path")}, "cwd": cwd}
        try:
            r = subprocess.run(["python3", os.path.join(a.hooks, hook)], input=json.dumps(ev), capture_output=True,
                               text=True, env={**os.environ, "CLAUDE_PROJECT_DIR": cwd}, timeout=30)
        except subprocess.TimeoutExpired:
            continue
        total[tool] += 1
        if r.returncode == 2:
            blocked[(tool, reason(r.stderr))] += 1
        if a.json:
            out.append({"project": proj, "tool": tool, "code": r.returncode, "reason": reason(r.stderr) if r.returncode == 2 else "",
                        "what": (inp.get("command") or inp.get("file_path") or "")[:400]})
    for tool in ("Bash", "Write", "Edit"):
        n = sum(v for (t, _), v in blocked.items() if t == tool)
        if total[tool]:
            print(f"{tool}: {n}/{total[tool]} blocked ({100 * n / total[tool]:.1f} %)")
    for (tool, why), v in blocked.most_common():
        print(f"  {v:4d}  {tool:5s}  {why}")
    if a.json:
        Path(a.json).write_text(json.dumps(out, ensure_ascii=False, indent=0))
    return 0


if __name__ == "__main__":
    sys.exit(main())
