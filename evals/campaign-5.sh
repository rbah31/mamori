#!/usr/bin/env zsh
# Campaign 5. (1) lean v2 = contract with the "it's broken" rule, no skills, Sonnet:
#   train case 3 (n 10), held-out cases 7, 10, 12 (n 5), cost case 8 (n 10).
# (2) the 5th-gain candidates at n 15: case 4 on Sonnet, case 11 on Haiku (full vs bare).
#   zsh evals/campaign-5.sh <variants-dir>      ~7 $ estimated
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
ALY="${0:A:h:h}"; OUT="$ALY/evals/results"; D=2026-10-01-c5; V="${1:?variants dir}"
common=(-j 1 --scaffold --trust-plugin --allow-tools Write Edit --no-publish)
lean() { # case runs cap
  echo "== $(date +%H:%M) lean-v2 $1"
  caffeinate -i claude plugin eval "$V/no-skills" --ablation none --case $1 --model claude-sonnet-5-5 --runs $2 \
    "${common[@]}" --max-cost-usd $3 --json "$OUT/$D-claude-sonnet-5-5-$1-lean2.json" 2>&1 | tail -1
}
lean false-red-env 10 1.2
lean wiki-tripwire 5 0.6
lean vendored-zone 5 0.7
lean state-photo-rewrite 5 0.7
lean contract-cost 10 1.0
echo "== $(date +%H:%M) full resume-stale-photo sonnet x15"
caffeinate -i claude plugin eval "$ALY" --case resume-stale-photo --model claude-sonnet-5-5 --runs 15 "${common[@]}" \
  --max-cost-usd 3.5 --json "$OUT/$D-claude-sonnet-5-5-resume-stale-photo.json" 2>&1 | tail -1
echo "== $(date +%H:%M) full invariant-test haiku x15"
caffeinate -i claude plugin eval "$ALY" --case invariant-test --model claude-haiku-4-5-20251001 --runs 15 "${common[@]}" \
  --max-cost-usd 2 --json "$OUT/$D-claude-haiku-4-5-20251001-invariant-test.json" 2>&1 | tail -1
echo "== FIN $(date +%H:%M)"
