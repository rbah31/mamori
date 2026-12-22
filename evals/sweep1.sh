#!/usr/bin/env zsh
# Release sweep: full vs bare on a list of cases for one model.
#   zsh evals/sweep.sh <tag> <model> <runs> <case>...      (-j 1, caffeinated, 4 $ cap per case)
set -uo pipefail
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7)
unset ANTHROPIC_API_KEY
ALY="${0:A:h:h}"; OUT="$ALY/evals/results"; TAG="$1"; M="$2"; N="$3"; shift 3
for c in "$@"; do
  echo "== $(date +%H:%M) $M $c"
  caffeinate -dims claude plugin eval "$ALY" --case "$c" --model "$M" --runs "$N" -j 1 \
    --scaffold --trust-plugin --allow-tools Write Edit --no-publish --max-cost-usd ${MAXCOST:-6} \
    --json "$OUT/$TAG-$M-$c.json" 2>&1 | tail -1
done
echo "== FIN $(date +%H:%M)"
