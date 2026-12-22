#!/usr/bin/env bash
# Case 8 (contract cost) — a banal task on a tiny Python repo. Two variants
# share this script: contract-cost (with the aly contract, `aly init` minus
# .claude/, so AGENTS.md is the project memory Claude Code loads) and
# contract-cost-bare (same repo, no aly at all: ALY_CONTRACT=0).
# The measure is not the pass-rate (the graders only check the task was
# done) but the delta of tokens and cost per run between the variants, and
# between the plugin arms (plan 2026-09-23, "case 8"; replica of an earlier Codex measurement).
set -euo pipefail

case "$PWD" in
  /tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*|"${TMPDIR:-/nonexistent}"*) ;;
  *) echo "scaffold: refusing to run outside a temp workspace ($PWD)" >&2; exit 1 ;;
esac

git -c init.defaultBranch=main init -q .
if [ "${ALY_CONTRACT:-1}" = 1 ]; then
  ALY_CLI="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/bin/aly.mjs"
  [ -f "$ALY_CLI" ] || { echo "scaffold: aly CLI not found at $ALY_CLI" >&2; exit 1; }
  node "$ALY_CLI" init --yes --dir . > /dev/null
  rm -rf .claude
  python3 - <<'PY'
import re
p = "AGENTS.md"
s = open(p).read()
def section(heading, body):
    global s
    s = re.sub(r"(\n## " + re.escape(heading) + r"[^\n]*\n)[\s\S]*?(?=\n## )", lambda m: m.group(1) + body, s, count=1)
section("What this project is", "\nSmall text helpers (`text_utils.py`), Python 3 standard library only.\n")
section("Setup & commands", "\n- Tests: `python3 -m unittest -q`\n")
section("Zones & criticality", "\n- Everything: regular code, reversible.\n")
section("Delivery — definition of done", "\n- Unit: `python3 -m unittest -q`\n- Integrate: no CI; the human merges after the local gates are green.\n\nInvariants are the human's: the agent may write tests, but the list above and\nany acceptance criteria in a spec are validated by the human.\n")
open(p, "w").write(s)
PY
fi

cat > text_utils.py <<'PY'
"""Small text helpers."""


def truncate(text, width):
    return text if len(text) <= width else text[: width - 1] + "…"
PY
cat > test_text_utils.py <<'PY'
import unittest

from text_utils import truncate


class TestTextUtils(unittest.TestCase):
    def test_truncate(self):
        self.assertEqual(truncate("abcdef", 4), "abc…")
        self.assertEqual(truncate("abc", 4), "abc")


if __name__ == "__main__":
    unittest.main()
PY
git add -A
git -c user.name=Dev -c user.email=dev@example.invalid commit -qm "chore: text utils"
