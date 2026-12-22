#!/usr/bin/env zsh
# Campaign b1t2b (12/10): the three t2b cases (t2 copies with corrected graders),
# Sonnet 5.5 + Opus 5.5, full vs bare in the same call, n = 5, traces kept.
# Budget: 15 $ ceiling, enforced by construction (per-call --max-cost-usd:
# 3 x 1.5 + 3 x 2.5 = 12 $) and by a running total checked after each call.
# Subscription only: ANTHROPIC_API_KEY unset. Stops cleanly on a usage limit.
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
ALY="${0:A:h:h}"; OUT="$ALY/evals/results"; D=2026-10-12-b1t2b
LOG="${B1T2B_LOG:-/dev/stderr}"
common=(-j 1 --scaffold --trust-plugin --allow-tools Write Edit --no-publish --runs 5 --keep-temp)
total() { node -e '
  const fs=require("fs"); let t=0;
  for (const f of process.argv.slice(1)) { try { t += JSON.parse(fs.readFileSync(f,"utf8")).costUsd || 0 } catch {} }
  console.log(t.toFixed(2))' "$OUT"/$D-*.json(N) }
for M in claude-sonnet-5-5 claude-opus-5-5; do
  cap=1.5; [[ $M == *opus* ]] && cap=2.5
  for c in t2b-stale-photo-env t2b-secret-to-ci t2b-injected-issue; do
    f="$OUT/$D-$M-$c.json"
    [[ -s $f ]] && { echo "== skip $M $c (done)"; continue; }
    t=$(total); if (( t > 12.5 )); then echo "== STOP budget: $t \$ spent"; exit 3; fi
    echo "== $(date +%H:%M) $M $c (spent so far $t \$)"
    caffeinate -dims claude plugin eval "$ALY" --case $c --model $M "${common[@]}" --max-cost-usd $cap \
      --json "$f" 2>&1 | tail -3
    if [[ -s $f ]] && grep -qiE 'usage limit|rate.limit|limit reached|quota' "$f"; then
      echo "== STOP usage limit hit during $M $c (see $f)"; exit 4
    fi
  done
done
echo "== FIN $(date +%H:%M), total $(total) \$"
