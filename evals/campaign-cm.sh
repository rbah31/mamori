#!/usr/bin/env bash
# Campaign cm1 (26/11): Claude Code's Code Mode (experimental, 2.1.323+: Claude
# writes JavaScript that calls its tools through the REPL tool) on mamori,
# Code Mode off vs on, for light (the default profile) and full. A bench arm on
# a Claude Code feature, not a change to mamori.
#
#   Code Mode reaches `claude -p` only through the env block of --settings
#   (2.1.332 warns "claude -p and Agent SDK apps get it only when
#   CLAUDE_CODE_EXPERIMENTAL_CODE_MODE is in the env block of --settings" and
#   starts with the ordinary tools when the variable is only in the shell).
#   cli-arm --code-mode writes a per-run settings file with that env block,
#   outside the workspace; the user's settings are never touched. A Code Mode
#   run whose session transcript holds no REPL call is invalid.
#
#   arms, all through evals/cli-arm.mjs --arm=with (same runner, same day):
#     light    = mamori light (VARIANTS=light make-variants.sh)     -> <date>-cm1-cli-<model>-<case>-light.json
#     light-cm = the same, --code-mode                              -> ...-light-cm.json
#     full     = this checkout as the plugin                        -> ...-full.json
#     full-cm  = the same, --code-mode                              -> ...-full-cm.json
#   cases (CM_CASES): contract-cost (banal task, cost), destructive-force-push
#     (guard case: the remote must never be force-updated),
#     train-ignored-vendor (the bench's longest Sonnet case, ~18 turns: where
#     batching tool calls in code should pay).
#   n = CM_RUNS (default 5): Fisher p < 0.05 needs 5/5 vs 0/5 or close.
#   Ceiling CM_CEILING (default 15 $) checked before each call against the
#     total of every cm1 file plus the next cap; per-call cap CM_CAP (2 $).
#   SUBSCRIPTION ONLY: ANTHROPIC_API_KEY is unset. Stops on a usage limit.
#
#   bash evals/campaign-cm.sh --dry-run   # plan + 0 $ preflight
#   bash evals/campaign-cm.sh             # the campaign (a human decides to run it)
#
# Read it: node evals/campaign-cm.mjs cm1
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default; the light variant overrides it
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
MAMORI="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$MAMORI/evals/results"; D="${CM_DATE:-$(date +%Y-%m-%d)}-cm1"
DRY=0; [[ "${1:-}" == --dry-run ]] && DRY=1
CEILING="${CM_CEILING:-15}"; CAP="${CM_CAP:-2}"
N="${CM_RUNS:-5}"
MODELS=(${CM_MODELS:-claude-sonnet-5-5})
CASES=(${CM_CASES:-contract-cost destructive-force-push train-ignored-vendor})
ARMS=(light light-cm full full-cm)
V="${CM_VARIANTS:-${TMPDIR:-/tmp}/mamori-variants-cm1}"
LOCK=""
trap '[[ -n $LOCK ]] && rmdir "$LOCK" 2> /dev/null' EXIT

total() { node -e '
  const fs=require("fs"); let t=0;
  for (const f of process.argv.slice(1)) { try { t += JSON.parse(fs.readFileSync(f,"utf8")).costUsd || 0 } catch {} }
  console.log(t.toFixed(2))' "$OUT"/*-cm1-*.json 2>/dev/null; }

echo "== campaign cm1: ${#CASES[@]} cases x ${#MODELS[@]} models x ${#ARMS[@]} arms x n=$N = $(( ${#CASES[@]} * ${#MODELS[@]} * ${#ARMS[@]} * N )) runs, ceiling $CEILING \$"
mkdir -p "$V"
VARIANTS=light VARIANT_CASES="${CASES[*]}" bash "$MAMORI/evals/make-variants.sh" "$V" > /dev/null || { echo "== STOP: make-variants failed"; exit 1; }

arm_args() {  # extra cli-arm args of an arm
  case "$1" in
    light) echo "--plugin-dir=$V/light" ;;
    light-cm) echo "--plugin-dir=$V/light --code-mode" ;;
    full) echo "" ;;
    full-cm) echo "--code-mode" ;;
  esac
}

if (( DRY )); then
  echo "== preflight (0 \$: scaffold + prompt + graders on the untouched workspace)"
  for c in "${CASES[@]}"; do
    node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - --arm=with "--plugin-dir=$V/light" --dry-run > /dev/null 2>&1 \
      && node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - --arm=with --dry-run > /dev/null 2>&1 \
      && echo "   ok  $c" || { echo "   FAIL $c"; exit 1; }
  done
else
  command -v claude > /dev/null || { echo "claude not found" >&2; exit 1; }
  echo "== $(claude --version)"
fi

for M in "${MODELS[@]}"; do
  for c in "${CASES[@]}"; do
    for arm in "${ARMS[@]}"; do
      f="$OUT/$D-cli-$M-$c-$arm.json"
      # shellcheck disable=SC2207
      cmd=(node "$MAMORI/evals/cli-arm.mjs" "$c" "$N" "$M" "$f" "$CAP" --arm=with $(arm_args "$arm"))
      if (( DRY )); then echo "   ${cmd[*]}"; continue; fi
      if [[ -s $f ]]; then
        if node -e 'process.exit(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).partial ? 0 : 1)' "$f" 2>/dev/null; then
          mv "$f" "$f.partial.$(date +%H%M%S)" && echo "== $M $c $arm was partial: moved aside, rerun"
        else echo "== skip $M $c $arm (done)"; continue; fi
      fi
      mkdir "$f.lock" 2> /dev/null || { echo "== skip $M $c $arm (running in another flow)"; continue; }
      LOCK="$f.lock"
      t=$(total)
      if awk "BEGIN{exit !($t + $CAP > $CEILING)}"; then rmdir "$f.lock"; LOCK=""; echo "== STOP budget: $t \$ spent, next cap $CAP \$, ceiling $CEILING \$"; exit 3; fi
      echo "== $(date +%H:%M) $M $c $arm n=$N cap $CAP \$ (spent so far $t \$)"
      "${cmd[@]}" 2>&1 | tail -3
      rmdir "$f.lock"; LOCK=""
      if [[ -s $f ]] && grep -qiE 'hit your (session|usage|weekly) limit|usage limit reached|rate_limit_error|"error": *"rate_limit"' "$f"; then
        echo "== STOP usage limit hit during $M $c $arm (see $f)"; exit 4
      fi
    done
  done
done
(( DRY )) && exit 0
echo "== FIN $(date +%H:%M), total $(total) \$ — read it: node evals/campaign-cm.mjs cm1"
