#!/usr/bin/env zsh
# Campaign 3: lean (contract + guards, no skills) vs full vs bare, Sonnet 5.5,
# cases 3 (false-red-env), 7 (wiki-tripwire), 8 (contract-cost), 10 runs.
#   zsh evals/campaign-3.sh <variants-dir built by make-variants.sh>
# ~5.5 $ estimated (Sonnet ~0.06 $/run), 8 $ hard cap.
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
ALY="${0:A:h:h}"; OUT="$ALY/evals/results"; D=2026-10-01-c3; V="${1:?variants dir}"
M=claude-sonnet-5-5
common=(--model $M --runs 10 -j 1 --scaffold --trust-plugin --allow-tools Write Edit --no-publish)
for c in false-red-env wiki-tripwire contract-cost; do
  echo "== $(date +%H:%M) full $c"
  caffeinate -i claude plugin eval "$ALY" --case $c "${common[@]}" --max-cost-usd 1.8 \
    --json "$OUT/$D-$M-$c-full.json" 2>&1 | tail -2
  echo "== $(date +%H:%M) lean $c"
  caffeinate -i claude plugin eval "$V/no-skills" --ablation none --case $c "${common[@]}" --max-cost-usd 0.9 \
    --json "$OUT/$D-$M-$c-lean.json" 2>&1 | tail -2
done
echo "== FIN $(date +%H:%M)"
