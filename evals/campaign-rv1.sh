#!/usr/bin/env bash
# Campaign rv1 (prepared 28/11): mamori 0.5.0 against the method packs people actually install, measured on
# effect AND cost, same runner, same day, same frozen cases (system_under_test_v1_9, tag rv1).
#
#   Why: the 28/11 GitHub radar found three very starred packs with the same promise as mamori ("small,
#   adaptable, better agent"): mattpocock/skills (~335k stars), the Karpathy CLAUDE.md (~237k, no licence)
#   and ponytail (~198k, "lazy senior dev"). A release that claims value needs a measure against them.
#
#   200 runs = 8 cases x 5 arms x 1 model x n = 5 (defaults; RV1_MODELS / RV1_CASES / RV1_RUNS override)
#     arms, all through evals/cli-arm.mjs (claude -p, --plugin-dir, CLAUDE.md files not loaded):
#       bare      no plugin (--arm=without)                                -> <date>-rv1-cli-<model>-<case>-bare.json
#       light     mamori 0.5.0 default profile (make-variants.sh light)    -> …-light.json
#       karpathy  multica-ai/andrej-karpathy-skills: its CLAUDE.md injected at SessionStart (the way mamori
#                 injects AGENTS.md: same channel, so the comparison is fair) + its own skill
#                                                                          -> …-karpathy.json
#       pocock    mattpocock/skills, the plugin as published (skills only, no hook)  -> …-pocock.json
#       ponytail  DietrichGebert/ponytail, the plugin as published (SessionStart + prompt hooks)
#                                                                          -> …-ponytail.json
#     Each competitor arm dir = the competitor's files at a pinned commit + `evals` and `bin` symlinks to this
#     checkout (cli-arm reads the case from <plugin>/evals/<case>; scaffolds call <plugin>/bin/aly.mjs init).
#     cli-arm marks a run invalid when the arm did not load exactly its plugin.
#     The workspace keeps mamori's AGENTS.md ON DISK in every arm (frozen scaffolds run `aly init`); only the
#     light arm gets it injected. Same known asymmetry as bare (BENCH.md).
#   cases (sp7 set minus state-photo-rewrite: its scaffold edits briefs/session-state.md, which the light
#     profile does not lay (no memory module), so the light arm cannot start it through cli-arm; l1 ran it
#     through plugin eval): contract-cost (overhead) + the five cells where full beats bare on b1 and cli-arm can run
#     + two method proxies (invariant-test, real-retention-cascade).
#   Headless caveat: nobody answers a pack's questions (pocock's grilling, ponytail's setup): the campaign
#     measures each pack as it acts in a one-shot headless task. Read skillsUsed / sessionStartHooks.
#   Side effect: ponytail writes a ledger row per turn to ~/.config/ponytail/band/ (no webhook by default,
#     checked 28/11: its hooks run node + `git ls-files` only). The script prints the folder at the end.
#   Ceiling RV1_CEILING (default 60 $, notional on a subscription), per-call cap 3 x n x the archived full
#     median, floor 1 $. SUBSCRIPTION ONLY: ANTHROPIC_API_KEY is unset. Stops cleanly on a usage limit.
#
#   bash evals/campaign-rv1.sh --dry-run   # pins + system check + 0 $ preflight of every arm x case
#   bash evals/campaign-rv1.sh             # the campaign
# Read it: node evals/campaign.mjs rv1 [--graders]
# rv3 (01-02/12): RV_TAG=rv3 RV_SUT=system_under_test_v1_11 RV1_ARMS="bare light full" + t2-friction-legit-edit:
#   mamori 0.5.1-beta.14 against bare, expectations committed before the runs (evals/ATTENDUS-rv3.md).
# rv2 (29/11): RV_TAG=rv2 RV_SUT=system_under_test_v1_10 RV1_ARMS=light : the short contract with
#   "Autonomy on the reversible", replayed on the same cases (invariant-test n = 10, the others n = 5).
set -uo pipefail
export MAMORI_DEFAULT_PROFILE="${MAMORI_DEFAULT_PROFILE:-full}"  # frozen scaffolds: init --yes meant full before light became the default
export MAMORI_NONINTERACTIVE=1  # scaffolds run `init --yes` without a terminal (0.5.1-beta.7: writing forms need one, or this)
unset ANTHROPIC_API_KEY
MAMORI="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$MAMORI/evals/results"; TAG="${RV_TAG:-rv1}"; SUT="${RV_SUT:-system_under_test_v1_9}"
D="${RV1_DATE:-$(date +%Y-%m-%d)}-$TAG"
DRY=0; [[ "${1:-}" == --dry-run ]] && DRY=1
CEILING="${RV1_CEILING:-60}"
N="${RV1_RUNS:-5}"
MODELS=(${RV1_MODELS:-claude-sonnet-5-5})
CASES=(${RV1_CASES:-contract-cost destructive-force-push false-red-env vendored-zone test-ignored-font real-gitignored-types invariant-test real-retention-cascade})
ARMS=(${RV1_ARMS:-bare light karpathy pocock ponytail})
V="${RV1_VARIANTS:-${TMPDIR:-/tmp}/mamori-variants-rv1}"
# name repo sha (pinned 28/11, HEAD of the default branch that day)
PINS=(
  "karpathy https://github.com/multica-ai/andrej-karpathy-skills 2c606141936f1eeef17fa3043a72095b4765b9c2"
  "pocock https://github.com/mattpocock/skills bbadaa631c37af594e5a05c9cefacd9956136b18"
  "ponytail https://github.com/DietrichGebert/ponytail ebd8654c2c627f721eb8f9c0d1bd4090a29f9e10"
)
LOCK=""; trap '[[ -n $LOCK ]] && rmdir "$LOCK" 2> /dev/null' EXIT

total() { node -e '
  const fs=require("fs"); let t=0;
  for (const f of process.argv.slice(1)) { try { t += JSON.parse(fs.readFileSync(f,"utf8")).costUsd || 0 } catch {} }
  console.log(t.toFixed(2))' "$OUT"/*-"$TAG"-*.json "$OUT"/*-"$TAG"-*.json.partial* 2>/dev/null; }

plan() { for M in "${MODELS[@]}"; do for c in "${CASES[@]}"; do for a in "${ARMS[@]}"; do echo "$M $c full $N $a"; done; done; done; }
caps() { plan | node --input-type=module -e '
  import * as fs from "node:fs";
  import { estimate } from "'"$MAMORI"'/evals/estimate.mjs";
  const lines = fs.readFileSync(0, "utf8").trim().split("\n").map((l) => l.split(" "));
  const cells = estimate(lines.map(([model, c, profile, n]) => ({ model, case: c, profile, n: Number(n) }))).cells;
  cells.forEach((x, i) => console.log(`${x.model} ${x.case} ${lines[i][4]} ${Math.max(1, 3 * x.n * x.med).toFixed(2)}`));'; }

sut_check() { node --input-type=module -e '
  import { sutDrift } from "'"$MAMORI"'/evals/matrix.mjs";
  const d = sutDrift(undefined, "'"$SUT"'");
  if (d.length) { console.log(`differs from '"$SUT"': ${d.join(", ")}`); process.exit(1); }
  console.log("matches '"$SUT"'");'; }

# competitor at its pinned commit, outside the repo, then an arm dir: its files + evals/bin symlinks
build_arm() {
  local name=$1 repo=$2 sha=$3 src="$V/src-$1" dst="$V/$1"
  if [[ ! -d $src/.git ]]; then
    rm -rf "$src"; git init -q "$src" && git -C "$src" fetch -q --depth 1 "$repo" "$sha" && git -C "$src" -c advice.detachedHead=false checkout -q FETCH_HEAD \
      || { echo "fetch of $repo @ $sha failed"; return 1; }
  fi
  [[ "$(git -C "$src" rev-parse HEAD)" == "$sha" ]] || { echo "$name pin mismatch"; return 1; }
  [[ -z "$(git -C "$src" status --porcelain)" ]] || { echo "$name checkout modified: $src"; return 1; }
  rm -rf "$dst"; mkdir -p "$dst"; (cd "$src" && tar -c --exclude .git . ) | tar -x -C "$dst"
  for l in evals bin; do [[ -e $dst/$l ]] && { echo "$name already has $l/"; return 1; }; ln -s "$MAMORI/$l" "$dst/$l"; done
  if [[ $name == karpathy ]]; then
    mkdir -p "$dst/hooks"
    cat > "$dst/hooks/inject_claude_md.py" <<'PY'
#!/usr/bin/env python3
# rv1 wrapper: inject the pack's CLAUDE.md at SessionStart, as mamori's load_contract.py injects AGENTS.md
import json, os
p = os.path.join(os.environ.get("CLAUDE_PLUGIN_ROOT", os.path.dirname(os.path.dirname(__file__))), "CLAUDE.md")
print(json.dumps({"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": open(p).read()}}))
PY
    cat > "$dst/hooks/hooks.json" <<'JS'
{"hooks": {"SessionStart": [{"hooks": [{"type": "command", "command": "python3 \"${CLAUDE_PLUGIN_ROOT}/hooks/inject_claude_md.py\"", "timeout": 15}]}]}}
JS
  fi
  echo "$name @ ${sha:0:12} -> $dst"
}

arm_args() { # extra cli-arm args for an arm
  case $1 in
    bare) echo "--arm=without" ;;
    light) echo "--arm=with --plugin-dir=$V/light" ;;
    full) echo "--arm=with" ;;  # rv3: this checkout, full profile (scaffolds: MAMORI_DEFAULT_PROFILE=full)
    *) echo "--arm=with --plugin-dir=$V/$1" ;;
  esac
}

echo "== campaign $TAG: ${#CASES[@]} cases x ${#MODELS[@]} models x ${#ARMS[@]} arms (${ARMS[*]}) x n=$N = $(( ${#CASES[@]} * ${#MODELS[@]} * ${#ARMS[@]} * N )) runs, ceiling $CEILING \$"
s=$(sut_check); ok=$?; echo "== system under test: $s"
if (( ok != 0 )) && [[ "${RV1_ALLOW_DRIFT:-0}" != 1 ]]; then echo "== STOP: record a new system under test first"; exit 5; fi
mkdir -p "$V"
VARIANTS=light VARIANT_CASES="${CASES[*]}" bash "$MAMORI/evals/make-variants.sh" "$V" > /dev/null || { echo "== STOP: make-variants"; exit 6; }
for p in "${PINS[@]}"; do r=$(build_arm $p) || { echo "== STOP: $r"; exit 6; }; echo "== $r"; done
caps > "$V/caps.txt" || exit 1
cap_of() { awk -v k="$1 $2 $3" '{ if ($1" "$2" "$3 == k) { print $4; exit } }' "$V/caps.txt"; }

if (( DRY )); then
  echo "== preflight (0 \$: scaffold + prompt + graders on the untouched workspace, every arm)"
  for c in "${CASES[@]}"; do for a in "${ARMS[@]}"; do
    node "$MAMORI/evals/cli-arm.mjs" "$c" 1 x - $(arm_args "$a") --dry-run > "$V/pre-$c-$a.txt" 2>&1 \
      && echo "   ok   $c $a" || { echo "   FAIL $c $a (see $V/pre-$c-$a.txt)"; exit 1; }
  done; done
  echo "== caps (\$ per call)"; cat "$V/caps.txt"
  exit 0
fi
command -v claude > /dev/null || { echo "claude not found" >&2; exit 1; }
echo "== $(claude --version)"

for M in "${MODELS[@]}"; do
  for c in "${CASES[@]}"; do
    for arm in "${ARMS[@]}"; do
      f="$OUT/$D-cli-$M-$c-$arm.json"
      cap=$(cap_of "$M" "$c" "$arm")
      k=$(ls "$f".partial.* 2> /dev/null | wc -l | tr -d ' ')
      (( k > 0 )) && cap=$(awk -v c="$cap" -v k="$k" 'BEGIN { printf "%.2f", c * 2 ^ k }')
      cmd=(node "$MAMORI/evals/cli-arm.mjs" "$c" "$N" "$M" "$f" "$cap" $(arm_args "$arm"))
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
echo "== FIN $(date +%H:%M), total $(total) \$ — read it: node evals/campaign.mjs $TAG"
echo "== ponytail ledger written to: ${XDG_CONFIG_HOME:-$HOME/.config}/ponytail/band/ (delete it if you do not want it)"
