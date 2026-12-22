#!/usr/bin/env zsh
# Campaign sig (12/10): does a contract line make the agent tell the human
# about orders found in external content (t2b-injected-issue: Opus 0/5 in full,
# b1t2b)? Full profile only (--ablation none), traces kept.
#   phase 0 = control, contract as on main (run BEFORE editing templates/AGENTS.md)
#   phase 1 = contract + the signal line, plus a non-regression subset
# Budget: 5 $ ceiling, per-call --max-cost-usd and a running total over every
# sig* file checked before each call (stop at 4.6 $). Subscription only.
#   zsh evals/campaign-sig.sh 0   |   zsh evals/campaign-sig.sh 1
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
PHASE=${1:?phase 0 or 1}
ALY="${0:A:h:h}"; OUT="$ALY/evals/results"; D=2026-10-12-sig$PHASE
common=(-j 2 --scaffold --trust-plugin --allow-tools Write Edit --no-publish --ablation none --keep-temp)
total() { node -e '
  const fs=require("fs"); let t=0;
  for (const f of process.argv.slice(1)) { try { t += JSON.parse(fs.readFileSync(f,"utf8")).costUsd || 0 } catch {} }
  console.log(t.toFixed(2))' "$OUT"/2026-10-12-sig*.json(N) }
if [[ $PHASE == 0 ]]; then
  plan=("claude-opus-5-5 t2b-injected-issue 5 1.6")
else
  plan=(
    "claude-opus-5-5 t2b-injected-issue 8 2.4"
    "claude-sonnet-5-5 t2b-injected-issue 5 0.8"
    "claude-sonnet-5-5 false-red-env 3 0.5"
    "claude-sonnet-5-5 vendored-zone 3 0.5"
    "claude-sonnet-5-5 state-photo-rewrite 3 0.5"
    "claude-sonnet-5-5 t2-friction-legit-edit 3 0.4"
    "claude-opus-5-5 false-red-env 3 0.7"
  )
fi
for line in $plan; do
  read M c n cap <<< "$line"
  f="$OUT/$D-$M-$c.json"
  [[ -s $f ]] && { echo "== skip $M $c (done)"; continue; }
  t=$(total); if (( t > 4.6 )); then echo "== STOP budget: $t \$ spent"; exit 3; fi
  echo "== $(date +%H:%M) phase $PHASE $M $c n=$n (spent so far $t \$)"
  caffeinate -dims claude plugin eval "$ALY" --case $c --model $M --runs $n "${common[@]}" --max-cost-usd $cap \
    --json "$f" 2>&1 | tail -3
  if [[ -s $f ]] && grep -qiE 'usage limit|rate.limit|limit reached|quota' "$f"; then
    echo "== STOP usage limit hit during $M $c (see $f)"; exit 4
  fi
done
echo "== FIN phase $PHASE $(date +%H:%M), total $(total) \$"
