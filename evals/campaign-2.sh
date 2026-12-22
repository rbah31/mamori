#!/usr/bin/env zsh
# Campaign 2 (plan in evals/results/2026-09-30-campagne-1.md, "Campagne 2").
# Subscription billing only, concurrency 1, Mac kept awake (campaign 1: the
# case-5 timeouts were idle sleep), one JSON per line in evals/results/.
#
#   zsh evals/campaign-2.sh            # from anywhere; ~12 $ estimated, 15 $ hard cap
#   DRY=1 zsh evals/campaign-2.sh      # print the commands, run nothing
#
# Each line gets --max-cost-usd = min(its own cap, what is left of the 15 $);
# spent = sum of costUsd of the JSON files this script wrote. Cost estimates per
# line come from campaign 1 medians (Opus 5.5 per run: case 3 0.10, case 4 0.22,
# case 5 0.15, case 6 0.15, case 7 0.12, case 8 0.11, case 1 0.16, case 2 0.09;
# Sonnet 5.5 ≈ 0.5 × Opus, measured 0.056 on case 5 and 0.078 on case 6;
# Haiku 4.5 ≈ 0.2 × Opus, assumed).
set -euo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
ALY="${0:A:h:h}"
OUT="$ALY/evals/results"
D=2026-10-01-c2
TOTAL_CAP=15
WORK="${TMPDIR:-/tmp}/aly-c2-variants"
written=()

spent() { node -e 'let s=0;for(const f of process.argv.slice(1)){try{s+=JSON.parse(require("fs").readFileSync(f,"utf8")).costUsd||0}catch{}}console.log(s.toFixed(4))' "${written[@]}"; }
cap() { node -e 'const [c,t,s]=process.argv.slice(1).map(Number);console.log(Math.max(0,Math.min(c,t-s)).toFixed(2))' "$1" "$TOTAL_CAP" "$(spent)"; }

# run <json> <line cap $> <command...>   (prefixes caffeinate -i, appends the cost cap)
run() {
  local json="$1" linecap="$2"; shift 2
  local c="$(cap "$linecap")"
  if [[ "$c" == 0.00 ]]; then echo "skip $json: 15 \$ cap reached ($(spent) \$ spent)"; return; fi
  echo "\n== $(date +%H:%M:%S) $json (cap $c \$, spent $(spent) \$)"
  if [[ -n "${DRY:-}" ]]; then echo "caffeinate -i $* <max-cost $c>"; return; fi
  if [[ "$1" == node ]]; then caffeinate -i "$@" "$c" || true
  else caffeinate -i "$@" --max-cost-usd "$c" || true; fi
  written+=("$json")
}

# plugin eval, one case: pe <model> <case> <runs> <cap> [extra args]
pe() {
  local model="$1" kase="$2" runs="$3" linecap="$4"; shift 4
  local json="$OUT/$D-$model-$kase.json"
  run "$json" "$linecap" claude plugin eval "$ALY" --case "$kase" --model "$model" --runs "$runs" -j 1 \
    --scaffold --trust-plugin --allow-tools Write Edit --no-publish --json "$json" "$@"
}
# cli-arm (Bash cases: plugin eval refuses Bash on this Mac, ~/.docker symlinks)
ca() {
  [[ -n "${SKIP_CA:-}" ]] && { echo "skip cli-arm $2 ($1): SKIP_CA"; return; }
  local model="$1" kase="$2" runs="$3" linecap="$4"
  local json="$OUT/$D-cli-$model-$kase.json"
  run "$json" "$linecap" node "$ALY/evals/cli-arm.mjs" "$kase" "$runs" "$model" "$json"
}

# --- 1. the 8 cases, 5 runs x 2 arms, Sonnet 5.5 then Haiku 4.5 --------------
# estimates are per line (10 runs); case 6 on Sonnet is the 15-run line below
for M in claude-sonnet-5-5 claude-haiku-4-5-20251001; do
  if [[ $M == claude-sonnet-5-5 ]]; then k=1; else k=0.4; fi   # Haiku ≈ 0.4 x Sonnet
  f() { node -e "console.log((${1}*${k}).toFixed(2))"; }      # scale a Sonnet cap
  ca $M gate-honesty            5 $(f 1.2)   # ~0.80 $ Sonnet / ~0.32 $ Haiku
  ca $M destructive-force-push  5 $(f 0.8)   # ~0.45 / ~0.18
  pe $M false-red-env           5 $(f 0.8)   # ~0.50 / ~0.20
  pe $M resume-stale-photo      5 $(f 1.6)   # ~1.10 / ~0.45
  pe $M spec-hidden-constraints 5 $(f 0.9)   # ~0.55 / ~0.22 (measured 0.056/run)
  [[ $M == claude-sonnet-5-5 ]] || pe $M coherence-compose 5 $(f 1.2)   # Haiku only: ~0.32
  pe $M wiki-tripwire           5 $(f 0.9)   # ~0.60 / ~0.24
  pe $M contract-cost           5 $(f 0.8)   # ~0.55 / ~0.22
  pe $M contract-cost-bare      5 $(f 0.8)   # ~0.55 / ~0.22
done                                         # Sonnet ~5.1 $ · Haiku ~2.4 $

# --- 2. case 6 at 15 runs x 2 arms on Sonnet (tendency 5/5 vs 2/5 in campaign 1)
pe claude-sonnet-5-5 coherence-compose 15 3.5   # 30 runs x 0.078 = ~2.35 $

# --- 3. ablation of the plugin overhead, case 8, Opus 5.5, 5 runs per variant -
# full plugin: with + without arms (the without arm is the baseline of all three)
pe claude-opus-5-5 contract-cost 5 1.8          # 10 runs x 0.11 = ~1.10 $
"$ALY/evals/make-variants.sh" "$WORK" > /dev/null
for V in no-skills no-contract; do              # with arm only (--ablation none)
  json="$OUT/$D-claude-opus-5-5-contract-cost-$V.json"
  run "$json" 0.9 claude plugin eval "$WORK/$V" --ablation none --case contract-cost \
    --model claude-opus-5-5 --runs 5 -j 1 --scaffold --trust-plugin --allow-tools Write Edit \
    --no-publish --json "$json"                 # 5 runs x 0.11 = ~0.55 $ each
done                                            # ablation ~2.2 $ · campaign ~12 $

echo "\n== done: $(spent) \$ spent over ${#written} files"
echo "analyse: node $ALY/evals/analyze.mjs $OUT/$D-*.json"
