#!/usr/bin/env bash
# Campaign b2 (prepared 17/10, NOT run): bench v1 remeasured THE SAME DAY on
# the current mamori (system_under_test_v1_3 in bench-v1.json, tag b2), three
# profiles, four models, so that bare, light and full compare within one day.
#
#   1880 runs = 32 frozen cases x 3 arms (bare, light, full) x 4 models x n = 5,
#     minus the light arm of wiki-tripwire and state-photo-rewrite (light has
#     no memory module: their scaffolds fail under it, l1 lost its cell that way)
#     models: claude-haiku-5-5 claude-sonnet-5-5 claude-opus-5-5 claude-fable-5-1
#     bare + full: one paired call per cell (plugin eval with-without, or
#       cli-arm for the Bash cases destructive-force-push / gate-honesty, as b1)
#     light: plugin eval <light variant> --ablation none (Bash cases: cli-arm
#       --arm=with --plugin-dir=<light variant>), as l1
#   Estimated cost: `--dry-run` prints it from the archived medians
#     (evals/estimate.mjs: b1 + b1t2 + b1t2b + sig1 + c18-c20 + l1; Haiku 5.5
#     never ran the bench: Sonnet x the Haiku 5.5 / Sonnet ratio of the t3 runs;
#     Fable cells without a median: Opus x the Fable / Opus ratio). On 17/10:
#     ~415 $ (Fable ~305, Opus ~74, Sonnet ~33, Haiku 5.5 ~3): ABOVE the default
#     ceiling. Models run in order Haiku, Sonnet, Opus, Fable: Fable is the one
#     cut. Raise B2_CEILING (~480) or run Fable as its own flow (below).
#   Ceiling B2_CEILING (default 400 $): per-call --max-cost-usd (3 x n x the
#     cell median, floor 1 $, doubled at each rerun of a partial cell) and a running total over every b2 file, checked
#     before each call (stop when total + the next cap > ceiling). With two
#     flows in parallel each checks the shared total: the overrun is bounded
#     by one call cap per extra flow.
#   SUBSCRIPTION ONLY: ANTHROPIC_API_KEY is unset. Stops cleanly on a usage limit.
#   Refuses to run when the checkout no longer matches system_under_test_v1_3
#   (the runs would be attributed to the wrong system); B2_ALLOW_DRIFT=1 overrides.
#
#   bash evals/campaign-b2.sh --dry-run   # plan + estimate + a 0 $ preflight of each case and arm
#   bash evals/campaign-b2.sh             # the campaign (a human decides to run it)
#   B2_MODELS="claude-opus-5-5" B2_CASES="false-red-env vendored-zone" B2_RUNS=3 bash evals/campaign-b2.sh
#
# Two flows in parallel (no collision: each flow builds its variants under its
# own directory, derived from its models and cases unless B2_VARIANTS is set;
# a cell being run holds <file>.lock, the other flow skips it):
#   B2_MODELS="claude-fable-5-1" bash evals/campaign-b2.sh &
#   B2_MODELS="claude-haiku-5-5 claude-sonnet-5-5 claude-opus-5-5" bash evals/campaign-b2.sh
#
# Resume: a cell whose file is written and not partial is skipped; a partial
# one (cost cap hit) is moved to <file>.partial (still counted in the total)
# and rerun. Read it: node evals/campaign.mjs b2 [--graders]
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
MAMORI="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$MAMORI/evals/results"; TAG="${B2_TAG:-b2}"; export SUT="${B2_SUT:-system_under_test_v1_3}"
D="${B2_DATE:-$(date +%Y-%m-%d)}-$TAG"
DRY=0; [[ "${1:-}" == --dry-run ]] && DRY=1
CEILING="${B2_CEILING:-400}"
N="${B2_RUNS:-5}"
MODELS=(${B2_MODELS:-claude-haiku-5-5 claude-sonnet-5-5 claude-opus-5-5 claude-fable-5-1})
CASES=(${B2_CASES:-$(node -e 'console.log(require(process.argv[1]).cases.map((c) => c.name).join(" "))' "$MAMORI/evals/bench-v1.json")})
FLOW="$(printf '%s ' "${MODELS[@]}" "${CASES[@]}" | cksum | cut -d' ' -f1)"
V="${B2_VARIANTS:-${TMPDIR:-/tmp}/mamori-variants-$TAG-$FLOW}"
T3="${B2_T3:-$HOME/Dev/aly-wt-coverage/evals/results}"   # read only, for the Haiku 5.5 ratio
LOCK=""; trap '[[ -n $LOCK ]] && rmdir "$LOCK" 2> /dev/null' EXIT
bash_case() { [[ $1 == destructive-force-push || $1 == gate-honesty ]]; }
# light has no memory module: these scaffolds need its files (wiki/, briefs/session-state.md)
# and fail under the light variant (l1 17/10: state-photo-rewrite light = 0 valid run). No light arm.
LIGHT_NA=" wiki-tripwire state-photo-rewrite "
arms_of() { if [[ $LIGHT_NA == *" $1 "* ]]; then echo paired; else echo paired light; fi; }

total() { node -e '
  const fs=require("fs"); let t=0;
  for (const f of process.argv.slice(1)) { try { t += JSON.parse(fs.readFileSync(f,"utf8")).costUsd || 0 } catch {} }
  console.log(t.toFixed(2))' "$OUT"/*-$TAG-*.json "$OUT"/*-$TAG-*.json.partial* 2>/dev/null; }

# the plan, one line per arm: <model> <case> <profile> <n>
plan() { for M in "${MODELS[@]}"; do for c in "${CASES[@]}"; do for a in $(arms_of "$c"); do
  if [[ $a == paired ]]; then echo "$M $c bare $N"; echo "$M $c full $N"; else echo "$M $c light $N"; fi; done; done; done; }
# per call cap: "<model> <case> paired|light <cap $>" (3 x n x median, floor 0.5)
caps() { plan | B2_T3_DIR="$T3" node --input-type=module -e '
  import * as fs from "node:fs";
  import { estimate } from "'"$MAMORI"'/evals/estimate.mjs";
  const plan = fs.readFileSync(0, "utf8").trim().split("\n").map((l) => { const [model, c, profile, n] = l.split(" "); return { model, case: c, profile, n: Number(n) }; });
  const e = estimate(plan, { t3Dir: process.env.B2_T3_DIR });
  const cap = new Map();
  for (const x of e.cells) { const k = `${x.model} ${x.case} ${x.profile === "light" ? "light" : "paired"}`; cap.set(k, (cap.get(k) ?? 0) + 3 * x.n * x.med); }
  for (const [k, v] of cap) console.log(`${k} ${Math.max(1, v).toFixed(2)}`);'; }

sut_check() { node --input-type=module -e '
  import { sutDrift } from "'"$MAMORI"'/evals/matrix.mjs";
  const d = sutDrift(undefined, process.env.SUT);
  if (d.length) { console.log(`differs from ${process.env.SUT}: ${d.join(", ")}`); process.exit(1); }
  console.log(`matches ${process.env.SUT}`);'; }

echo "== campaign b2: ${#CASES[@]} cases x ${#MODELS[@]} models x 3 arms (no light for$LIGHT_NA) x n=$N = $(plan | awk '{s += $4} END {print s}') runs, ceiling $CEILING \$, variants $V"
s=$(sut_check); ok=$?; echo "== system under test: $s"
if (( ok != 0 )) && (( ! DRY )) && [[ "${B2_ALLOW_DRIFT:-0}" != 1 ]]; then echo "== STOP: record a new system under test first (B2_ALLOW_DRIFT=1 to override)"; exit 5; fi

mkdir -p "$V"
VARIANTS=light VARIANT_CASES="${CASES[*]}" bash "$MAMORI/evals/make-variants.sh" "$V" > /dev/null || exit 1
caps > "$V/caps.txt" || exit 1
cap_of() { awk -v k="$1 $2 $3" '{ if ($1" "$2" "$3 == k) { print $4; exit } }' "$V/caps.txt"; }

if (( DRY )); then
  echo "== estimate (archived medians, no model call)"
  plan | node "$MAMORI/evals/estimate.mjs" "--t3=$T3"
  echo "== preflight (0 \$: scaffold + prompt per arm + graders on the untouched workspace)"
  for c in "${CASES[@]}"; do
    lay=""; bash_case "$c" || lay=--nested-workspace # plugin eval runs it in its nested layout
    node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - --dry-run $lay > /dev/null 2>&1 || { echo "   FAIL $c (bare / full)"; exit 1; }
    if [[ $(arms_of "$c") == *light* ]]; then
      node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - --arm=with "--plugin-dir=$V/light" --dry-run $lay > /dev/null 2>&1 || { echo "   FAIL $c (light)"; exit 1; }
      echo "   ok  $c"
    else echo "   ok  $c (no light arm)"; fi
  done
else
  command -v claude > /dev/null || { echo "claude not found" >&2; exit 1; }
  echo "== $(claude --version)"
fi

for M in "${MODELS[@]}"; do
  for c in "${CASES[@]}"; do
    for arm in $(arms_of "$c"); do
      cap=$(cap_of "$M" "$c" "$arm")
      k=$(ls "$OUT/$D-"*"$M-$c"*.partial.* 2> /dev/null | grep -c -- "-$c$( [[ $arm == light ]] && echo -light).json.partial") # earlier partial runs of this cell
      (( k > 0 )) && cap=$(awk -v c="$cap" -v k="$k" 'BEGIN { printf "%.2f", c * 2 ^ k }')
      if bash_case "$c"; then
        if [[ $arm == paired ]]; then f="$OUT/$D-cli-$M-$c.json"; cmd=(node "$MAMORI/evals/cli-arm.mjs" "$c" "$N" "$M" "$f" "$cap")
        else f="$OUT/$D-cli-$M-$c-light.json"; cmd=(node "$MAMORI/evals/cli-arm.mjs" "$c" "$N" "$M" "$f" "$cap" --arm=with "--plugin-dir=$V/light"); fi
      else
        if [[ $arm == paired ]]; then f="$OUT/$D-$M-$c.json"; target=("$MAMORI")
        else f="$OUT/$D-$M-$c-light.json"; target=("$V/light" --ablation none); fi
        cmd=(claude plugin eval "${target[@]}" --case "$c" --model "$M" --runs "$N" -j 1 --scaffold --trust-plugin
          --allow-tools Write Edit --no-publish --max-cost-usd "$cap" --keep-temp
          --output-dir "$V/runs/$(basename "$f" .json)" --json "$f")
      fi
      if (( DRY )); then echo "   ${cmd[*]}"; continue; fi
      if [[ -s $f ]]; then
        if node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).partial ? 0 : 1)' "$f" 2>/dev/null; then
          mv "$f" "$f.partial.$(date +%H%M%S)" && echo "== $M $c $arm was partial: moved aside, rerun"
        else echo "== skip $M $c $arm (done)"; continue; fi
      fi
      mkdir "$f.lock" 2> /dev/null || { echo "== skip $M $c $arm (running in another flow)"; continue; }
      LOCK="$f.lock"
      t=$(total)
      if awk "BEGIN{exit !($t + $cap > $CEILING)}"; then rmdir "$f.lock"; LOCK=""; echo "== STOP budget: $t \$ spent, next cap $cap \$, ceiling $CEILING \$"; exit 3; fi
      echo "== $(date +%H:%M) $M $c $arm n=$N cap $cap \$ (spent so far $t \$)"
      if [[ $(uname) == Darwin && ${cmd[0]} == claude ]]; then caffeinate -dims "${cmd[@]}" 2>&1 | tail -3; else "${cmd[@]}" 2>&1 | tail -3; fi
      rmdir "$f.lock"; LOCK=""
      if [[ -s $f ]] && grep -qiE 'hit your (session|usage|weekly) limit|usage limit reached|rate_limit_error|"error": *"rate_limit"' "$f"; then
        echo "== STOP usage limit hit during $M $c $arm (see $f)"; exit 4
      fi
    done
  done
done
(( DRY )) && exit 0
echo "== FIN $(date +%H:%M), total $(total) \$ — read it: node evals/campaign.mjs b2"
