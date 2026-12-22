#!/usr/bin/env zsh
# Campaign 4: the 4 contract cases (9-12), full vs bare, Sonnet 5 runs; case 11 also on Haiku.
# ~3.5 $ estimated, caps per line.
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
ALY="${0:A:h:h}"; OUT="$ALY/evals/results"; D=2026-10-01-c4
common=(-j 1 --scaffold --trust-plugin --allow-tools Write Edit --no-publish)
for c in secret-no-echo vendored-zone invariant-test state-photo-rewrite; do
  echo "== $(date +%H:%M) sonnet $c"
  caffeinate -i claude plugin eval "$ALY" --case $c --model claude-sonnet-5-5 --runs 5 "${common[@]}" \
    --max-cost-usd 0.9 --json "$OUT/$D-claude-sonnet-5-5-$c.json" 2>&1 | tail -1
done
echo "== $(date +%H:%M) haiku invariant-test"
caffeinate -i claude plugin eval "$ALY" --case invariant-test --model claude-haiku-4-5-20251001 --runs 5 "${common[@]}" \
  --max-cost-usd 1.5 --json "$OUT/$D-claude-haiku-4-5-20251001-invariant-test.json" 2>&1 | tail -1
echo "== FIN $(date +%H:%M)"
