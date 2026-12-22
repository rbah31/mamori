#!/usr/bin/env zsh
# Campaign 8: shipping config (contract with the "it's broken" rule + user-invocable skills)
# on Opus 5.5 and Haiku 4.5, cases 3, 7, 10, 12 + cost case 8, full vs bare, 5 runs.
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
ALY="${0:A:h:h}"; OUT="$ALY/evals/results"; D=2026-10-03-c8
common=(-j 1 --scaffold --trust-plugin --allow-tools Write Edit --no-publish --runs 5)
for M in claude-opus-5-5 claude-haiku-4-5-20251001; do
  for c in false-red-env wiki-tripwire vendored-zone state-photo-rewrite contract-cost; do
    echo "== $(date +%H:%M) $M $c"
    caffeinate -i claude plugin eval "$ALY" --case $c --model $M "${common[@]}" --max-cost-usd 6 \
      --json "$OUT/$D-$M-$c.json" 2>&1 | tail -1
  done
done
echo "== FIN $(date +%H:%M)"
