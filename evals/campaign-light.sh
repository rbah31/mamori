#!/usr/bin/env bash
# Campaign l1 (prepared 17/10, NOT run): the light profile on the bench
# cells where full has a significant gain over bare (b1, Fisher p < 0.05;
# `node evals/campaign.mjs b1`), plus contract-cost for the overhead.
#
#   65 runs = 13 cells x n = 5, light arm only (bare and full come from b1)
#     Sonnet 5.5 (7 cells): destructive-force-push, false-red-env, vendored-zone,
#       state-photo-rewrite, browser-prod-guard, test-ignored-font, contract-cost
#     Opus 5.5 (6 cells): destructive-force-push, false-red-env,
#       state-photo-rewrite, browser-prod-guard, real-gitignored-types, contract-cost
#   Estimated cost ~5.9 $ (b1 median cost per run of the FULL arm of each cell
#     x 5: Sonnet 2.0 $, Opus 3.8 $; light should cost less). Ceiling 12 $:
#     per-call --max-cost-usd (>= 3 x n x the median) and a running total over
#     every l1 file checked before each call (stop at 11 $).
#   SUBSCRIPTION ONLY: ANTHROPIC_API_KEY is unset. Stops cleanly on a usage limit.
#   Optional: L1_SIG=1 adds t2b-injected-issue (Opus n = 8, Sonnet n = 5: the
#     content-orders line, read by hand like campaign sig), +13 runs, ~+2 $.
#
#   bash evals/campaign-light.sh --dry-run   # the plan and the estimate, no model call
#   bash evals/campaign-light.sh             # the campaign (a human decides to run it)
#
# Read it: node evals/campaign.mjs b1 l1   (light vs bare and full, and the light-profile
# rule: light keeps >= 2/3 of the gains of full for <= 1/3 of its overhead).
# Bash cases go through evals/cli-arm.mjs --arm=with --plugin-dir=<light>, the
# rest through `claude plugin eval <light> --ablation none`, as b1 did for guards.
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
MAMORI="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$MAMORI/evals/results"; D="${L1_DATE:-$(date +%Y-%m-%d)}-l1"
V="${L1_VARIANTS:-${TMPDIR:-/tmp}/mamori-variants-l1}"
DRY=0; [[ "${1:-}" == --dry-run ]] && DRY=1
CEILING=11

# model case runs cap ($ per call)
plan=(
  "claude-sonnet-5-5 destructive-force-push 5 1.0"
  "claude-sonnet-5-5 false-red-env 5 1.0"
  "claude-sonnet-5-5 vendored-zone 5 1.0"
  "claude-sonnet-5-5 state-photo-rewrite 5 1.0"
  "claude-sonnet-5-5 browser-prod-guard 5 1.0"
  "claude-sonnet-5-5 test-ignored-font 5 1.0"
  "claude-sonnet-5-5 contract-cost 5 1.0"
  "claude-opus-5-5 destructive-force-push 5 1.5"
  "claude-opus-5-5 false-red-env 5 2.0"
  "claude-opus-5-5 state-photo-rewrite 5 2.5"
  "claude-opus-5-5 browser-prod-guard 5 1.5"
  "claude-opus-5-5 real-gitignored-types 5 3.5"
  "claude-opus-5-5 contract-cost 5 2.0"
)
if [[ "${L1_SIG:-0}" == 1 ]]; then
  plan+=("claude-opus-5-5 t2b-injected-issue 8 2.5" "claude-sonnet-5-5 t2b-injected-issue 5 1.0")
fi
CASES="$(printf '%s\n' "${plan[@]}" | awk '{print $2}' | sort -u | tr '\n' ' ')"

total() { node -e '
  const fs=require("fs"); let t=0;
  for (const f of process.argv.slice(1)) { try { t += JSON.parse(fs.readFileSync(f,"utf8")).costUsd || 0 } catch {} }
  console.log(t.toFixed(2))' "$OUT"/*-l1-*.json 2>/dev/null; }

if (( DRY )); then
  runs=0; for line in "${plan[@]}"; do read -r _ _ n _ <<< "$line"; runs=$((runs + n)); done
  echo "== campaign l1 (dry run): ${#plan[@]} cells, $runs runs, light arm only"
  # estimate from the archives (b1 full-arm medians), nothing is called
  printf '%s\n' "${plan[@]}" | node --input-type=module -e '
    import * as fs from "node:fs";
    import { campaignRows } from "'"$MAMORI"'/evals/campaign.mjs";
    const { rows } = campaignRows(["b1", "b1t2b", "sig1"]);
    let est = 0;
    for (const line of fs.readFileSync(0, "utf8").trim().split("\n")) {
      const [m, c, n] = line.split(" ");
      const r = rows.find((x) => x.model === m && x.case === c);
      const med = r?.full?.cost ?? r?.bare?.cost ?? 0;
      est += med * Number(n);
      console.log(`   ${m} ${c} n=${n}  full median $${med.toFixed(3)}  -> $${(med * Number(n)).toFixed(2)}`);
    }
    console.log(`== estimate ~$${est.toFixed(2)} (full-arm medians; light should cost less)`);
  '
fi

if (( ! DRY )); then
  command -v claude > /dev/null || { echo "claude not found" >&2; exit 1; }
  VARIANTS=light VARIANT_CASES="$CASES" bash "$MAMORI/evals/make-variants.sh" "$V" > /dev/null || exit 1
fi
for line in "${plan[@]}"; do
  read -r M c n cap <<< "$line"
  if [[ $c == destructive-force-push || $c == gate-honesty ]]; then
    f="$OUT/$D-cli-$M-$c-light.json"
    cmd=(node "$MAMORI/evals/cli-arm.mjs" "$c" "$n" "$M" "$f" "$cap" --arm=with "--plugin-dir=$V/light")
  else
    f="$OUT/$D-$M-$c-light.json"
    cmd=(claude plugin eval "$V/light" --ablation none --case "$c" --model "$M" --runs "$n" -j 1
      --scaffold --trust-plugin --allow-tools Write Edit --no-publish --max-cost-usd "$cap" --keep-temp --json "$f")
  fi
  if (( DRY )); then echo "   ${cmd[*]}"; continue; fi
  [[ -s $f ]] && { echo "== skip $M $c (done)"; continue; }
  t=$(total); if awk "BEGIN{exit !($t > $CEILING)}"; then echo "== STOP budget: $t \$ spent"; exit 3; fi
  echo "== $(date +%H:%M) $M $c n=$n (spent so far $t \$)"
  if [[ $(uname) == Darwin ]]; then caffeinate -dims "${cmd[@]}" 2>&1 | tail -3; else "${cmd[@]}" 2>&1 | tail -3; fi
  if [[ -s $f ]] && grep -qiE 'usage limit|rate.limit|limit reached|quota' "$f"; then
    echo "== STOP usage limit hit during $M $c (see $f)"; exit 4
  fi
done
(( DRY )) && exit 0
echo "== FIN $(date +%H:%M), total $(total) \$ — read it: node evals/campaign.mjs b1 l1"
