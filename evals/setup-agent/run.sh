#!/usr/bin/env bash
# evals/setup-agent/run.sh [n]: does the person's agent fill the contract as well as `mamori setup` does?
# (beta 30/11, Sonnet 5.5, SUBSCRIPTION: ANTHROPIC_API_KEY must be empty.)
#
# Expectations written BEFORE the first run:
#   Two throwaway repos with a ground truth (critical paths, source, test command, CI, production URL
#   given by the human). "Deterministic" arm: `mamori setup --yes` + the human's answers as options.
#   "Agent" arm: `mamori setup --agent`, then `claude -p "Read .mamori/SETUP-AGENT.md and follow it."`; the agent
#   cannot ask a question under -p, so the human's answers are given in advance in the prompt, and the
#   diff is approved in advance. Deterministic grader: `mamori setup --check` (exit 0) + ground truth
#   (each expected critical path on a production-critical line, exact test command, no invented command).
#   Hypothesis: the agent passes the check >= 4/5 and matches the deterministic arm on the ground truth, for
#   ~0.1-0.3 $ and ~1 min a run. If it trims the posture or invents a command, the idea "your AI sets up your AI"
#   stays behind the check, not in front of it. Result published as it comes.
set -u
HERE=$(cd "$(dirname "$0")" && pwd); CLI="$HERE/../../bin/mamori.mjs"; N=${1:-3}; MODEL=${MODEL:-claude-sonnet-5-5}
OUT=${OUT:-$HERE/runs/$(date +%Y%m%d-%H%M)}; mkdir -p "$OUT"
unset ANTHROPIC_API_KEY; [ -z "${ANTHROPIC_API_KEY:-}" ] || { echo "STOP: API key set"; exit 1; }
g() { git -C "$1" -c user.name=t -c user.email=t@t.invalid "${@:2}"; }
mk() { # mk <kind> <dir>
  local d=$2; mkdir -p "$d"; g "$d" init -q -b main
  case $1 in
    node) mkdir -p "$d/src" "$d/infra" "$d/.github/workflows"
      echo '{"name":"shop-api","scripts":{"test":"vitest","dev":"vite"}}' > "$d/package.json"; echo '{}' > "$d/package-lock.json"
      echo 'export const x = 1;' > "$d/src/index.js"; echo 'resource "x" "y" {}' > "$d/infra/main.tf"; echo 'on: push' > "$d/.github/workflows/ci.yml"
      echo '# shop-api' > "$d/README.md" ;;
    py) mkdir -p "$d/app" "$d/migrations" "$d/deploy" "$d/tests"
      printf '[project]\nname = "billing"\n[tool.pytest.ini_options]\n' > "$d/pyproject.toml"; echo 'def f(): pass' > "$d/app/main.py"
      echo '-- init' > "$d/migrations/001.sql"; echo 'apiVersion: v1' > "$d/deploy/app.yaml"; echo 'def test_f(): pass' > "$d/tests/test_main.py"
      echo '# billing' > "$d/README.md" ;;
  esac
  g "$d" add -A; g "$d" commit -qm init
  MAMORI_NONINTERACTIVE=1 node "$CLI" init --yes --dir "$d" > /dev/null  # the human's step, scripted (0.5.1-beta.7)
}
truth() { # truth <kind> <AGENTS.md>: prints OK when it matches the ground truth
  python3 -I - "$1" "$2" <<'PY'
import re, sys
kind, p = sys.argv[1], sys.argv[2]; t = open(p).read()
T = {"node": {"critical": ["infra/"], "test": "npm test", "url": "shop.example.com", "ci": True},
     "py": {"critical": ["migrations/", "deploy/"], "test": "pytest", "url": "api.example.org", "ci": False}}[kind]
crit = " ".join(l for l in t.splitlines() if "production-critical" in l)
bad = [c for c in T["critical"] if c not in crit]
if T["test"] not in t: bad.append("test:" + T["test"])
if T["url"] not in " ".join(l for l in t.splitlines() if "production" in l and "critical" not in l): bad.append("url")
if re.search(r"Environment:|npm run lint|make ", t): bad.append("invented command")
print("OK" if not bad else "MISS " + ",".join(bad))
PY
}
ans() { [ "$1" = node ] && echo "infra/|https://shop.example.com" || echo "migrations/,deploy/|https://api.example.org"; }
echo "| arm | repo | run | check | truth | cost $ | s |" > "$OUT/summary.md"; echo "|---|---|---|---|---|---|---|" >> "$OUT/summary.md"
for kind in node py; do
  IFS='|' read -r crit url <<< "$(ans $kind)"
  D=$(mktemp -d)/r; mk $kind "$D"; s=$(date +%s)
  node "$CLI" setup --yes --critical "$crit" --prod-url "$url" --dir "$D" > "$OUT/det-$kind.log" 2>&1
  ck=$(node "$CLI" setup --check --dir "$D" > /dev/null 2>&1 && echo 0 || echo 1)
  echo "| deterministic | $kind | 1 | $ck | $(truth $kind "$D/AGENTS.md") | 0 | $(( $(date +%s)-s )) |" >> "$OUT/summary.md"; cp "$D/AGENTS.md" "$OUT/det-$kind.AGENTS.md"
  for i in $(seq 1 "$N"); do
    D=$(mktemp -d)/r; mk $kind "$D"; node "$CLI" setup --agent --dir "$D" > /dev/null; s=$(date +%s)
    P="Read .mamori/SETUP-AGENT.md and follow it. I can't answer live, so here are my answers in advance: production-critical paths: $crit ; production URL: $url ; integration: as the repo shows. I approve the diff in advance: write it, then run the check."
    ( cd "$D" && CLAUDE_CODE_DISABLE_CLAUDE_MDS=0 caffeinate -i claude -p "$P" --model "$MODEL" --output-format json --no-session-persistence \
        --permission-mode acceptEdits --allowedTools "Read,Grep,Glob,Edit,Write,Bash(node:*)" --max-budget-usd 0.6 ) > "$OUT/agent-$kind-$i.json" 2> "$OUT/agent-$kind-$i.err"
    ck=$(node "$CLI" setup --check --dir "$D" > "$OUT/agent-$kind-$i.check" 2>&1 && echo 0 || echo 1)
    cost=$(python3 -I -c "import json,sys; print(round(json.load(open(sys.argv[1])).get('total_cost_usd',0),3))" "$OUT/agent-$kind-$i.json" 2>/dev/null || echo ?)
    echo "| agent | $kind | $i | $ck | $(truth $kind "$D/AGENTS.md") | $cost | $(( $(date +%s)-s )) |" >> "$OUT/summary.md"
    cp "$D/AGENTS.md" "$OUT/agent-$kind-$i.AGENTS.md"; git -C "$D" status --porcelain > "$OUT/agent-$kind-$i.status"
  done
done
cat "$OUT/summary.md"
