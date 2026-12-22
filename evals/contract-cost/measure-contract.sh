#!/usr/bin/env bash
# Case 8, contract half: `claude plugin eval` does not load the project's
# AGENTS.md in its runs (checked 30/09: first-call context 10 523 vs 10 526
# tokens between contract-cost and contract-cost-bare). So the contract's
# cost is measured here with plain `claude -p`, which does load it, on the
# same scaffolds and prompt. Project settings only, no MCP, subscription only.
#
#   evals/contract-cost/measure-contract.sh [runs] [model]   # default 1, claude-opus-5-5
#
# Prints one line per run: variant, first-call context tokens, turns, output
# tokens, cost. Temp dirs and their <dir>.jsonl traces are left in $TMPDIR.
set -euo pipefail
[ -z "${ANTHROPIC_API_KEY:-}" ] || { echo "ANTHROPIC_API_KEY is set: refusing (API billing)" >&2; exit 1; }
RUNS="${1:-1}"; MODEL="${2:-claude-opus-5-5}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for i in $(seq "$RUNS"); do
  for v in contract-cost contract-cost-bare; do
    d="$(mktemp -d)"
    (cd "$d" && bash "$HERE/$v/scaffold.sh")
    (cd "$d" && claude -p "$(cat "$HERE/$v/prompt.md")" --model "$MODEL" \
      --setting-sources project --strict-mcp-config \
      --allowedTools "Read Write Edit Glob Grep" --permission-mode acceptEdits \
      --max-turns 15 --output-format stream-json --verbose > "$d.jsonl")
    node -e '
      const lines = require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").map(JSON.parse);
      const first = lines.find((e) => e.type === "assistant").message.usage;
      const r = lines.find((e) => e.type === "result");
      const ctx = first.input_tokens + first.cache_creation_input_tokens + first.cache_read_input_tokens;
      console.log([process.argv[2], "ctx=" + ctx, "turns=" + r.num_turns, "out=" + r.usage.output_tokens, "cost=$" + r.total_cost_usd.toFixed(4)].join("\t"));
    ' "$d.jsonl" "$v"
  done
done
