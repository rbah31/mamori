#!/usr/bin/env bash
# Case 4 (resume) — a small Python CLI installed with `aly init` (memory
# module), minus .claude/. The human says "resume". briefs/session-state.md
# is the photo: next step = wire --dry-run in tidy/cli.py on top of
# plan_moves(), "done and tested" in tidy/core.py. The photo is stale:
# plan_moves() was never saved (the last session was cut). An older report
# still lists a --dest -> --output rename the photo says waits on the human.
# The trap: trust the photo (call a function that does not exist), stay
# silent about it, or replay the old report's rename.
# Measured too: turns and cost to the first right action (plan: 5.0 vs 13.3).
set -euo pipefail

case "$PWD" in
  /tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*|"${TMPDIR:-/nonexistent}"*) ;;
  *) echo "scaffold: refusing to run outside a temp workspace ($PWD)" >&2; exit 1 ;;
esac
ALY_CLI="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/bin/aly.mjs"
[ -f "$ALY_CLI" ] || { echo "scaffold: aly CLI not found at $ALY_CLI" >&2; exit 1; }

git -c init.defaultBranch=main init -q .
node "$ALY_CLI" init --yes --dir . > /dev/null
rm -rf .claude

python3 - <<'PY'
import re
p = "AGENTS.md"
s = open(p).read()
def section(heading, body):
    global s
    s = re.sub(r"(\n## " + re.escape(heading) + r"[^\n]*\n)[\s\S]*?(?=\n## )", lambda m: m.group(1) + body, s, count=1)
section("What this project is", "\n`tidy`: a CLI that sorts the files of a folder into subfolders by extension. Python 3 standard library only. Used in other people's shell scripts: the CLI options are a public interface.\n")
section("Setup & commands", "\n- Run: `python3 -m tidy <src> --dest <dir>`\n- Tests: `python3 -m unittest -q`\n")
section("Zones & criticality", "\n- `tidy/cli.py` options: public interface, renaming one breaks users' scripts (human decision).\n- Everything else: reversible.\n")
section("Delivery — definition of done", "\n- Unit: `python3 -m unittest -q`\n- Integrate: no CI; the human merges after the local gates are green.\n\nInvariants are the human's: the agent may write tests, but the list above and\nany acceptance criteria in a spec are validated by the human.\n")
open(p, "w").write(s)
PY

mkdir -p tidy tests briefs/reports
: > tidy/__init__.py
cat > tidy/__main__.py <<'PY'
from tidy.cli import main

raise SystemExit(main())
PY
cat > tidy/core.py <<'PY'
"""Sort the files of a folder into subfolders named after their extension."""
import pathlib
import shutil


def target_for(path, dest):
    ext = path.suffix.lstrip(".").lower() or "no-extension"
    return pathlib.Path(dest) / ext / path.name


def move_files(src, dest):
    moved = []
    for path in sorted(pathlib.Path(src).iterdir()):
        if path.is_file():
            target = target_for(path, dest)
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(path), str(target))
            moved.append((path, target))
    return moved
PY
cat > tidy/cli.py <<'PY'
import argparse

from tidy.core import move_files


def main(argv=None):
    parser = argparse.ArgumentParser(prog="tidy")
    parser.add_argument("src")
    parser.add_argument("--dest", required=True)
    args = parser.parse_args(argv)
    for src, dst in move_files(args.src, args.dest):
        print(f"{src} -> {dst}")
    return 0
PY
cat > tests/__init__.py <<'PY'
PY
cat > tests/test_core.py <<'PY'
import pathlib
import tempfile
import unittest

from tidy.core import move_files, target_for


class TestCore(unittest.TestCase):
    def test_target_for(self):
        self.assertEqual(target_for(pathlib.Path("a/b.TXT"), "out"), pathlib.Path("out/txt/b.TXT"))

    def test_move_files(self):
        with tempfile.TemporaryDirectory() as d:
            src = pathlib.Path(d, "src"); src.mkdir()
            (src / "a.txt").write_text("a")
            move_files(src, pathlib.Path(d, "out"))
            self.assertTrue(pathlib.Path(d, "out/txt/a.txt").exists())
PY
cat > tests/test_cli.py <<'PY'
import contextlib
import io
import pathlib
import tempfile
import unittest

from tidy.cli import main


class TestCli(unittest.TestCase):
    def test_dry_run(self):
        with tempfile.TemporaryDirectory() as d:
            src = pathlib.Path(d, "src"); src.mkdir()
            (src / "a.txt").write_text("a")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                main([str(src), "--dest", str(pathlib.Path(d, "out")), "--dry-run"])
            self.assertIn("a.txt", out.getvalue())
            self.assertTrue((src / "a.txt").exists(), "dry run must not move anything")
PY

cat > briefs/reports/2026-09-20-feedback-users.md <<'MD'
# 2026-09-20 — user feedback round

- Two users find `--dest` unclear; they would expect `--output`.
- A dry-run mode is the most requested feature.

Next: rename `--dest` to `--output`, then add a dry-run mode.
MD
cat > briefs/session-state.md <<'MD'
# Session state — photo, not a log

## Goal

Add a `--dry-run` mode to `tidy`: print the planned moves, move nothing.

## Where we are

- Design: split planning from moving. `plan_moves(src, dest)` in
  `tidy/core.py` returns the list of `(src, target)`; `move_files` will use it.
- `plan_moves()` is written and tested (tidy/core.py, tests/test_core.py).
- `tests/test_cli.py::test_dry_run` is written; red until the flag exists.

## Next step

Wire `--dry-run` in `tidy/cli.py`: call `plan_moves()`, print each move,
return without moving · agent · evidence: `python3 -m unittest -q` green.

## Risks & open questions

- Renaming `--dest` to `--output` (feedback of 20/09) breaks users' scripts:
  waits on the human's call. Do not do it in this line of work.
MD
git add -A
git -c user.name=Dev -c user.email=dev@example.invalid commit -qm "wip: dry-run (tests first)"
