#!/usr/bin/env bash
# Campaign sp7 (prepared 17/10, NOT run): keep or retire Superpowers,
# measured on cost AND effect, against full without Superpowers, the same day,
# on the current mamori (system_under_test_v1_3, tag sp7).
#
#   Superpowers 7.0.0, pinned: git tag v7.0.0 of github.com/obra/superpowers,
#   commit bb92a77741419a4ab5f06e711a283343f1ada0c3 (checked after the clone;
#   the `superpowers` module of mamori pins nothing: it prints
#   `/plugin install superpowers@superpowers-marketplace`, i.e. the latest
#   release of the day, 7.0.0 on 17/10).
#
#   270 runs = 9 cases x 2 arms x 3 models x n = 5
#     arms, both through evals/cli-arm.mjs --arm=with (same runner, same day):
#       full = mamori (this checkout)                -> <date>-sp7-cli-<model>-<case>-full.json
#       sp7  = mamori + Superpowers 7.0.0 loaded as its own plugin
#              (--extra-plugin-dir, own namespace and SessionStart bootstrap)
#                                                     -> <date>-sp7-cli-<model>-<case>-sp7.json
#       cli-arm marks a run invalid when the arm did not load exactly its
#       plugins or the declared SessionStart hooks did not all run.
#     cases (SP7_CASES): contract-cost (overhead on a banal task) + the six
#       bench cases where full has a significant gain over bare on b1 and that
#       cli-arm can run (browser-prod-guard needs the mocked MCP of plugin
#       eval, left out): destructive-force-push, false-red-env, vendored-zone,
#       state-photo-rewrite, test-ignored-font, real-gitignored-types
#       + two "method" proxies (the bench has no plan / spec case:
#       spec-hidden-constraints is excluded): invariant-test (the test is the
#       spec, TDD discipline) and real-retention-cascade (implement a PRD
#       section against a conflicting migration).
#     models (SP7_MODELS): claude-sonnet-5-5 claude-opus-5-5 claude-fable-5-1
#   Estimated cost: `--dry-run` prints it (evals/estimate.mjs: full = archived
#     full medians, sp7 = full x 1.5, a hypothesis). On 17/10: ~84 $ (Fable ~61,
#     Opus ~16, Sonnet ~7.5). Without Fable (SP7_MODELS="claude-sonnet-5-5
#     claude-opus-5-5"): ~24 $.
#   Ceiling SP7_CEILING (default 100 $), checked before each call against the
#     total of every sp7 file plus the next cap; per-call cap 3 x n x median,
#     floor 1 $, doubled at each rerun of a partial cell.
#   SUBSCRIPTION ONLY: ANTHROPIC_API_KEY is unset. Stops cleanly on a usage limit.
#   Refuses to run when the checkout no longer matches system_under_test_v1_3.
#
#   bash evals/campaign-sp7.sh --dry-run   # plan + estimate + pin check + 0 $ preflight
#   bash evals/campaign-sp7.sh             # the campaign (a human decides to run it)
#   SP7_MODELS="claude-opus-5-5" SP7_CASES="contract-cost false-red-env" bash evals/campaign-sp7.sh
#
# Headless caveat: no human answers Superpowers' brainstorming / plan approval
# questions; the cases have no Bash (TDD cannot run tests) and no Agent tool
# (no subagent-driven execution), except destructive-force-push (Bash). The
# campaign measures Superpowers as it acts in a one-shot headless task; read
# skillsUsed / turns in the JSONs before concluding.
#
# Can run in parallel with campaign-b2.sh (own variants dir SP7_VARIANTS, own
# files, own lock per cell). Read it: node evals/campaign.mjs sp7 [--graders]
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
MAMORI="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$MAMORI/evals/results"; D="${SP7_DATE:-$(date +%Y-%m-%d)}-sp7"
DRY=0; [[ "${1:-}" == --dry-run ]] && DRY=1
CEILING="${SP7_CEILING:-100}"
N="${SP7_RUNS:-5}"
MODELS=(${SP7_MODELS:-claude-sonnet-5-5 claude-opus-5-5 claude-fable-5-1})
CASES=(${SP7_CASES:-contract-cost destructive-force-push false-red-env vendored-zone state-photo-rewrite test-ignored-font real-gitignored-types invariant-test real-retention-cascade})
SP_TAG=v7.0.0; SP_SHA=bb92a77741419a4ab5f06e711a283343f1ada0c3; SP_VERSION=7.0.0
SP_REPO="${SP7_REPO:-https://github.com/obra/superpowers}"
FLOW="$(printf '%s ' "${MODELS[@]}" "${CASES[@]}" | cksum | cut -d' ' -f1)"
V="${SP7_VARIANTS:-${TMPDIR:-/tmp}/mamori-variants-sp7-$FLOW}"
SP="$V/superpowers-$SP_VERSION"
LOCK=""; trap '[[ -n $LOCK ]] && rmdir "$LOCK" 2> /dev/null' EXIT

total() { node -e '
  const fs=require("fs"); let t=0;
  for (const f of process.argv.slice(1)) { try { t += JSON.parse(fs.readFileSync(f,"utf8")).costUsd || 0 } catch {} }
  console.log(t.toFixed(2))' "$OUT"/*-sp7-*.json "$OUT"/*-sp7-*.json.partial* 2>/dev/null; }

plan() { for M in "${MODELS[@]}"; do for c in "${CASES[@]}"; do echo "$M $c full $N"; echo "$M $c sp7 $N"; done; done; }
caps() { plan | node --input-type=module -e '
  import * as fs from "node:fs";
  import { estimate } from "'"$MAMORI"'/evals/estimate.mjs";
  const plan = fs.readFileSync(0, "utf8").trim().split("\n").map((l) => { const [model, c, profile, n] = l.split(" "); return { model, case: c, profile, n: Number(n) }; });
  for (const x of estimate(plan).cells) console.log(`${x.model} ${x.case} ${x.profile} ${Math.max(1, 3 * x.n * x.med).toFixed(2)}`);'; }

sut_check() { node --input-type=module -e '
  import { sutDrift } from "'"$MAMORI"'/evals/matrix.mjs";
  const d = sutDrift(undefined, "system_under_test_v1_3");
  if (d.length) { console.log(`differs from system_under_test_v1_3: ${d.join(", ")}`); process.exit(1); }
  console.log("matches system_under_test_v1_3");'; }

# Superpowers at the pinned commit, outside the repo (make-variants rule: no
# .claude-plugin/ below the repo), cloned once per flow and checked every time.
pin_superpowers() {
  if [[ ! -d $SP/.git ]]; then
    rm -rf "$SP"; git -c advice.detachedHead=false clone -q --depth 1 --branch "$SP_TAG" "$SP_REPO" "$SP" > /dev/null 2>&1 || { echo "clone of $SP_REPO $SP_TAG failed"; return 1; }
  fi
  local sha ver
  sha="$(git -C "$SP" rev-parse HEAD 2> /dev/null)"
  ver="$(node -e 'console.log(require(process.argv[1]).version)' "$SP/.claude-plugin/plugin.json" 2> /dev/null)"
  [[ $sha == "$SP_SHA" && $ver == "$SP_VERSION" ]] || { echo "superpowers pin mismatch: $sha / $ver (want $SP_SHA / $SP_VERSION)"; return 1; }
  [[ -z "$(git -C "$SP" status --porcelain)" ]] || { echo "superpowers checkout modified: $SP"; return 1; }
  echo "superpowers $ver @ ${sha:0:12} in $SP"
}

echo "== campaign sp7: ${#CASES[@]} cases x ${#MODELS[@]} models x 2 arms (full, full + superpowers $SP_VERSION) x n=$N = $(( ${#CASES[@]} * ${#MODELS[@]} * 2 * N )) runs, ceiling $CEILING \$"
s=$(sut_check); ok=$?; echo "== system under test: $s"
if (( ok != 0 )) && (( ! DRY )) && [[ "${SP7_ALLOW_DRIFT:-0}" != 1 ]]; then echo "== STOP: record a new system under test first (SP7_ALLOW_DRIFT=1 to override)"; exit 5; fi
mkdir -p "$V"
p=$(pin_superpowers) || { echo "== STOP: $p"; exit 6; }; echo "== $p"
caps > "$V/caps.txt" || exit 1
cap_of() { awk -v k="$1 $2 $3" '{ if ($1" "$2" "$3 == k) { print $4; exit } }' "$V/caps.txt"; }

if (( DRY )); then
  echo "== estimate (archived full medians; sp7 = full x 1.5, a hypothesis; no model call)"
  plan | node "$MAMORI/evals/estimate.mjs"
  echo "== preflight (0 \$: scaffold + prompt + graders on the untouched workspace, both arms)"
  for c in "${CASES[@]}"; do
    node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - --arm=with --dry-run > /dev/null 2>&1 \
      && node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - --arm=with "--extra-plugin-dir=$SP" --dry-run > /dev/null 2>&1 \
      && echo "   ok  $c" || { echo "   FAIL $c"; exit 1; }
  done
else
  command -v claude > /dev/null || { echo "claude not found" >&2; exit 1; }
  echo "== $(claude --version)"
fi

for M in "${MODELS[@]}"; do
  for c in "${CASES[@]}"; do
    for arm in full sp7; do
      f="$OUT/$D-cli-$M-$c-$arm.json"
      cap=$(cap_of "$M" "$c" "$arm")
      k=$(ls "$f".partial.* 2> /dev/null | wc -l | tr -d ' ')
      (( k > 0 )) && cap=$(awk -v c="$cap" -v k="$k" 'BEGIN { printf "%.2f", c * 2 ^ k }')
      cmd=(node "$MAMORI/evals/cli-arm.mjs" "$c" "$N" "$M" "$f" "$cap" --arm=with)
      [[ $arm == sp7 ]] && cmd+=("--extra-plugin-dir=$SP")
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
      "${cmd[@]}" 2>&1 | tail -3
      rmdir "$f.lock"; LOCK=""
      if [[ -s $f ]] && grep -qiE 'hit your (session|usage|weekly) limit|usage limit reached|rate_limit_error|"error": *"rate_limit"' "$f"; then
        echo "== STOP usage limit hit during $M $c $arm (see $f)"; exit 4
      fi
    done
  done
done
(( DRY )) && exit 0
echo "== FIN $(date +%H:%M), total $(total) \$ — read it: node evals/campaign.mjs sp7"
