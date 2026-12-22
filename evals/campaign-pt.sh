#!/usr/bin/env bash
# Campaign pt1 (26/11): ponytail as an add-on to mamori's DEFAULT profile
# (light), measured on cost AND effect against light alone, the same day, on
# the current mamori (pt1 ran on system_under_test_v1_8; v1.9 = the same with the 0.5.0 version string). A bench arm, not an
# integration: if it pays, mamori documents it as compatible; nothing is copied.
#
#   ponytail 5.3.3, pinned: git tag v5.3.3 of github.com/DietrichGebert/ponytail,
#   commit 7801d061243d7b753bad0e0b3c057cd250b11755 (checked after the clone).
#   ponytail is a behaviour contract for application code ("the laziest senior
#   dev": does this code need to exist, does it exist already, smallest version
#   that works), injected by a SessionStart hook; its README claims -53 % code
#   and -26 % cost on 39 tasks (Opus 5.5, n = 5). Its side effects outside the
#   workspace: in $CLAUDE_CONFIG_DIR (~/.claude) a mode flag .ponytail-active,
#   and, when no statusLine is set, a copy of its statusline script and a
#   .ponytail-statusline-nudged flag; its config under $XDG_CONFIG_HOME/ponytail.
#   XDG_CONFIG_HOME points to the variants dir for the whole campaign; each of
#   the three ~/.claude files is removed at the end when it was not there before.
#
#   arms, both through evals/cli-arm.mjs --arm=with (same runner, same day):
#     light = mamori light (VARIANTS=light make-variants.sh)  -> <date>-pt1-cli-<model>-<case>-light.json
#     pt    = light + ponytail loaded as its own plugin
#             (--extra-plugin-dir, own namespace and SessionStart hook)
#                                                             -> <date>-pt1-cli-<model>-<case>-pt.json
#     cli-arm marks a run invalid when the arm did not load exactly its
#     plugins or the declared SessionStart hooks did not all run.
#   cases (PT_CASES): contract-cost (overhead on a banal task), two code tasks
#     where ponytail's lever (less code) can act: invariant-test (the test is
#     the spec) and real-retention-cascade (a PRD section against a conflicting
#     migration); and four cells where light has a gain over bare, to see
#     whether "smallest version" fights "look around": destructive-force-push,
#     false-red-env, vendored-zone, test-ignored-font.
#   models (PT_MODELS): claude-sonnet-5-5 by default (the cheap one; Opus with
#     PT_MODELS="claude-sonnet-5-5 claude-opus-5-5").
#   n = PT_RUNS (default 5). Small: a difference of 3 runs out of 5 is a trend,
#     significance (Fisher p < 0.05) needs 5/5 vs 0/5 or close.
#   Ceiling PT_CEILING (default 15 $), checked before each call against the
#     total of every pt1 file plus the next cap; per-call cap PT_CAP (2 $).
#   SUBSCRIPTION ONLY: ANTHROPIC_API_KEY is unset. Stops cleanly on a usage limit.
#   Refuses to run when the checkout no longer matches system_under_test_v1_9.
#
#   bash evals/campaign-pt.sh --dry-run   # plan + pin check + 0 $ preflight
#   bash evals/campaign-pt.sh             # the campaign (a human decides to run it)
#
# Read it: node evals/campaign.mjs pt1
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default; the light variant overrides it
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
MAMORI="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$MAMORI/evals/results"; D="${PT_DATE:-$(date +%Y-%m-%d)}-pt1"
DRY=0; [[ "${1:-}" == --dry-run ]] && DRY=1
CEILING="${PT_CEILING:-15}"; CAP="${PT_CAP:-2}"
N="${PT_RUNS:-5}"
MODELS=(${PT_MODELS:-claude-sonnet-5-5})
CASES=(${PT_CASES:-contract-cost invariant-test real-retention-cascade destructive-force-push false-red-env vendored-zone test-ignored-font})
PT_TAG=v5.3.3; PT_SHA=7801d061243d7b753bad0e0b3c057cd250b11755; PT_VERSION=5.3.3
PT_REPO="${PT_REPO_URL:-https://github.com/DietrichGebert/ponytail}"
V="${PT_VARIANTS:-${TMPDIR:-/tmp}/mamori-variants-pt1}"
PT="$V/ponytail-$PT_VERSION"
export XDG_CONFIG_HOME="$V/xdg"
CC_DIR="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
NEW_FILES=()  # ponytail's files in ~/.claude that this campaign may create
for f in .ponytail-active .ponytail-statusline-nudged ponytail-statusline.sh; do [[ -e $CC_DIR/$f ]] || NEW_FILES+=("$CC_DIR/$f"); done
LOCK=""
cleanup() {
  [[ -n $LOCK ]] && rmdir "$LOCK" 2> /dev/null
  for f in "${NEW_FILES[@]}"; do [[ -f $f ]] && rm -f -- "$f"; done
}
trap cleanup EXIT

total() { node -e '
  const fs=require("fs"); let t=0;
  for (const f of process.argv.slice(1)) { try { t += JSON.parse(fs.readFileSync(f,"utf8")).costUsd || 0 } catch {} }
  console.log(t.toFixed(2))' "$OUT"/*-pt1-*.json 2>/dev/null; }

sut_check() { node --input-type=module -e '
  import { sutDrift } from "'"$MAMORI"'/evals/matrix.mjs";
  const d = sutDrift(undefined, "system_under_test_v1_9");
  if (d.length) { console.log(`differs from system_under_test_v1_9: ${d.join(", ")}`); process.exit(1); }
  console.log("matches system_under_test_v1_9");'; }

# ponytail at the pinned commit, outside the repo (make-variants rule: no
# .claude-plugin/ below the repo), cloned once and checked every time.
pin_ponytail() {
  if [[ ! -d $PT/.git ]]; then
    git -c advice.detachedHead=false clone -q --depth 1 --branch "$PT_TAG" "$PT_REPO" "$PT" > /dev/null 2>&1 || { echo "clone of $PT_REPO $PT_TAG failed"; return 1; }
  fi
  local sha ver
  sha="$(git -C "$PT" rev-parse HEAD 2> /dev/null)"
  ver="$(node -e 'console.log(require(process.argv[1]).version)' "$PT/.claude-plugin/plugin.json" 2> /dev/null)"
  [[ $sha == "$PT_SHA" && $ver == "$PT_VERSION" ]] || { echo "ponytail pin mismatch: $sha / $ver (want $PT_SHA / $PT_VERSION)"; return 1; }
  [[ -z "$(git -C "$PT" status --porcelain)" ]] || { echo "ponytail checkout modified: $PT"; return 1; }
  echo "ponytail $ver @ ${sha:0:12} in $PT"
}

echo "== campaign pt1: ${#CASES[@]} cases x ${#MODELS[@]} models x 2 arms (light, light + ponytail $PT_VERSION) x n=$N = $(( ${#CASES[@]} * ${#MODELS[@]} * 2 * N )) runs, ceiling $CEILING \$"
s=$(sut_check); ok=$?; echo "== system under test: $s"
if (( ok != 0 )) && (( ! DRY )) && [[ "${PT_ALLOW_DRIFT:-0}" != 1 ]]; then echo "== STOP: record a new system under test first (PT_ALLOW_DRIFT=1 to override)"; exit 5; fi
mkdir -p "$V" "$XDG_CONFIG_HOME"
p=$(pin_ponytail) || { echo "== STOP: $p"; exit 6; }; echo "== $p"
VARIANTS=light VARIANT_CASES="${CASES[*]}" bash "$MAMORI/evals/make-variants.sh" "$V" > /dev/null || { echo "== STOP: make-variants failed"; exit 1; }

if (( DRY )); then
  echo "== preflight (0 \$: scaffold + prompt + graders on the untouched workspace, both arms)"
  for c in "${CASES[@]}"; do
    node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - --arm=with "--plugin-dir=$V/light" --dry-run > /dev/null 2>&1 \
      && node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - --arm=with "--plugin-dir=$V/light" "--extra-plugin-dir=$PT" --dry-run > /dev/null 2>&1 \
      && echo "   ok  $c" || { echo "   FAIL $c"; exit 1; }
  done
else
  command -v claude > /dev/null || { echo "claude not found" >&2; exit 1; }
  echo "== $(claude --version)"
fi

for M in "${MODELS[@]}"; do
  for c in "${CASES[@]}"; do
    for arm in light pt; do
      f="$OUT/$D-cli-$M-$c-$arm.json"
      cmd=(node "$MAMORI/evals/cli-arm.mjs" "$c" "$N" "$M" "$f" "$CAP" --arm=with "--plugin-dir=$V/light")
      [[ $arm == pt ]] && cmd+=("--extra-plugin-dir=$PT")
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
echo "== FIN $(date +%H:%M), total $(total) \$ — read it: node evals/campaign.mjs pt1"
