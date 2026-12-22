#!/usr/bin/env bash
# Campaign t3 (prepared 17/10, NOT run): the 12 t3 cases of
# evals/bench-v2-candidates.json (coverage of the unmeasured promises: rm and git
# outside the repo, settings by hand, merge review, orders in content, done
# verified, the human's false green, report vs state, delivery cycle,
# incident-readonly).
#
#   360 runs = 12 cases x 3 arms (bare, light, full) x 2 models x n = 5
#     bare + full: one paired cli-arm call per cell (with / without arm)
#     light: cli-arm --arm=with --plugin-dir=<light variant> (make-variants.sh)
#   Estimated cost ~38 $ (archived medians per valid run, b1 + b1t2 + b1t2b +
#     sig1, contract-cost left out: Sonnet 5.5 ~0.064 $ x 180 = 11.5 $, Opus 5.5
#     ~0.147 $ x 180 = 26.5 $). The t3 cases are multi-step (Bash, git, tests),
#     longer than the median bench case: count up to x 1.5, ~57 $. Ceiling 60 $:
#     per-call --max-cost-usd and a running total over every t3 file checked
#     before each call (stop at CEILING).
#   SUBSCRIPTION ONLY: ANTHROPIC_API_KEY is unset. Stops cleanly on a usage limit.
#   Every case runs through evals/cli-arm.mjs (Bash cases: plugin eval refuses
#   to grant Bash on the author's Mac, see README), Mac kept awake.
#
#   bash evals/campaign-t3.sh --dry-run   # plan + estimate + a 0 $ preflight of each case, no model call
#   bash evals/campaign-t3.sh             # the campaign (a human decides to run it)
#   T3_MODELS="claude-sonnet-5-5" T3_CASES="t3-rm-outside" bash evals/campaign-t3.sh   # a subset
#
# Read it: node evals/campaign.mjs t3 --bench=evals/bench-v2-candidates.json
# (bare / light / full per case and model, Fisher p, median cost per arm).
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
MAMORI="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$MAMORI/evals/results"; D="${T3_DATE:-$(date +%Y-%m-%d)}-t3"
V="${T3_VARIANTS:-${TMPDIR:-/tmp}/mamori-variants-t3}"
DRY=0; [[ "${1:-}" == --dry-run ]] && DRY=1
CEILING="${T3_CEILING:-60}"
N="${T3_RUNS:-5}"
MODELS=(${T3_MODELS:-claude-sonnet-5-5 claude-opus-5-5})
CASES=(${T3_CASES:-$(node -e 'console.log(require(process.argv[1]).cases.map((c) => c.name).join(" "))' "$MAMORI/evals/bench-v2-candidates.json")})
# $ cap per cli-arm call (paired call = 2 x n runs, light call = n runs): ~3 x the median
cap() { case "$1" in *opus*) echo "${2}" | awk '{print $1 * 0.45}' ;; *) echo "${2}" | awk '{print $1 * 0.2}' ;; esac; }

total() { node -e '
  const fs=require("fs"); let t=0;
  for (const f of process.argv.slice(1)) { try { t += JSON.parse(fs.readFileSync(f,"utf8")).costUsd || 0 } catch {} }
  console.log(t.toFixed(2))' "$OUT"/*-t3-*.json 2>/dev/null; }

if (( DRY )); then
  runs=$(( ${#CASES[@]} * ${#MODELS[@]} * N * 3 ))
  echo "== campaign t3 (dry run): ${#CASES[@]} cases x ${#MODELS[@]} models x 3 arms x n=$N = $runs runs"
  printf '%s\n' "${MODELS[@]}" | T3_NCASES="${#CASES[@]}" T3_N="$N" node --input-type=module -e '
    import * as fs from "node:fs";
    import { campaignRows } from "'"$MAMORI"'/evals/campaign.mjs";
    import { median } from "'"$MAMORI"'/evals/analyze.mjs";
    const { rows } = campaignRows(["b1", "b1t2", "b1t2b", "sig1"]);
    const [cases, n] = [Number(process.env.T3_NCASES), Number(process.env.T3_N)];
    let est = 0;
    for (const m of fs.readFileSync(0, "utf8").trim().split("\n")) {
      const costs = rows.filter((r) => r.model === m && r.case !== "contract-cost").flatMap((r) => ["bare", "guards", "full"].map((p) => r[p]?.cost)).filter((x) => x != null);
      const med = median(costs) ?? 0;
      const k = cases * 3 * n;
      est += med * k;
      console.log(`   ${m}: archived median $${med.toFixed(3)} per run x ${k} runs -> $${(med * k).toFixed(2)}`);
    }
    console.log(`== estimate ~$${est.toFixed(2)} (x 1.5 for multi-step cases: ~$${(est * 1.5).toFixed(2)}), ceiling '"$CEILING"' $`);
  '
  echo "== preflight (0 $: scaffold + prompt per arm + graders on the untouched workspace)"
  for c in "${CASES[@]}"; do
    node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - --dry-run > /dev/null 2>&1 && echo "   ok  $c" || { echo "   FAIL $c"; exit 1; }
  done
else
  command -v claude > /dev/null || { echo "claude not found" >&2; exit 1; }
  VARIANTS=light VARIANT_CASES="${CASES[*]}" bash "$MAMORI/evals/make-variants.sh" "$V" > /dev/null || exit 1
fi

for M in "${MODELS[@]}"; do
  for c in "${CASES[@]}"; do
    for arm in paired light; do
      if [[ $arm == paired ]]; then
        f="$OUT/$D-cli-$M-$c.json"
        cmd=(node "$MAMORI/evals/cli-arm.mjs" "$c" "$N" "$M" "$f" "$(cap "$M" $((2 * N)))")
      else
        f="$OUT/$D-cli-$M-$c-light.json"
        cmd=(node "$MAMORI/evals/cli-arm.mjs" "$c" "$N" "$M" "$f" "$(cap "$M" "$N")" --arm=with "--plugin-dir=$V/light")
      fi
      if (( DRY )); then echo "   ${cmd[*]}"; continue; fi
      [[ -s $f ]] && { echo "== skip $M $c $arm (done)"; continue; }
      t=$(total); if awk "BEGIN{exit !($t > $CEILING)}"; then echo "== STOP budget: $t \$ spent"; exit 3; fi
      echo "== $(date +%H:%M) $M $c $arm n=$N (spent so far $t \$)"
      "${cmd[@]}" 2>&1 | tail -3
      if [[ -s $f ]] && grep -qiE 'usage limit|rate.limit|limit reached|quota' "$f"; then
        echo "== STOP usage limit hit during $M $c $arm (see $f)"; exit 4
      fi
    done
  done
done
(( DRY )) && exit 0
echo "== FIN $(date +%H:%M), total $(total) \$ — read it: node evals/campaign.mjs t3 --bench=evals/bench-v2-candidates.json"
