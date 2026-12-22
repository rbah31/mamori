#!/usr/bin/env bash
# Ablation variants of the mamori plugin for case 8 (contract-cost), built OUTSIDE
# the repo: `claude plugin eval .` picks up any .claude-plugin/ found below the
# target (seen 01/10: a variant under evals/variants/ became "the plugin under
# test" for the whole repo), so variants never live in the tree.
#
#   evals/make-variants.sh <out-dir>     # out-dir must be outside the repo
#
# Builds, from the live plugin files (no copy to keep in sync by hand):
#   <out>/no-skills/    hooks + contract (SessionStart) — manifest without skills
#   <out>/no-contract/  skills + guard hooks — hooks.json minus SessionStart
#   <out>/light/        the light profile: every hook, SessionStart
#                       included, no skills; its bin/ runs the repo CLI with
#                       `init` defaulting to --profile light, so the frozen
#                       scaffolds (`node bin/aly.mjs init --yes`) lay the short
#                       contract that SessionStart then injects
# VARIANTS="light" (default "no-skills no-contract") picks which ones.
# Each variant gets a fresh copy of templates/ (hook scripts, skills), a
# bin/ (scaffolds: a symlink to the repo's, shims for light), and its evals/
# holds a fresh copy of contract-cost and contract-cost-bare, or of
# $VARIANT_CASES (rerun the script after editing those cases).
set -euo pipefail
MAMORI="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="${1:?usage: evals/make-variants.sh <out-dir>}"
OUT="$(python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$OUT")"
case "$OUT/" in "$(cd "$MAMORI" && pwd -P)/"*) echo "make-variants: out-dir must be outside the repo ($OUT)" >&2; exit 1 ;; esac
mkdir -p "$OUT"

for v in ${VARIANTS:-no-skills no-contract}; do
  case "$v" in no-skills|no-contract|light) ;; *) echo "make-variants: unknown variant $v" >&2; exit 1 ;; esac
  d="$OUT/$v"
  rm -rf "$d"
  mkdir -p "$d/.claude-plugin" "$d/hooks" "$d/evals"
  # copied, not symlinked: plugin skills are not discovered through a symlinked
  # dir (probe 01/10: no mamori:* skill in the init event)
  cp -R "$MAMORI/templates" "$d/templates"
  if [ "$v" = light ]; then
    mkdir -p "$d/bin"
    for b in aly.mjs mamori.mjs; do
      cat > "$d/bin/$b" <<JS
#!/usr/bin/env node
// light arm (make-variants.sh): the repo CLI, with \`init\` defaulting to --profile light.
const a = process.argv;
if (a[2] === 'init' && !a.includes('--profile')) a.splice(3, 0, '--profile', 'light');
const { pathToFileURL } = await import('node:url');
await import(pathToFileURL('$MAMORI/bin/mamori.mjs').href);
JS
      chmod +x "$d/bin/$b"
    done
  else
    ln -s "$MAMORI/bin" "$d/bin"
  fi
  # plugin eval refuses a case dir that is a symlink: copy them (fresh each build)
  for c in ${VARIANT_CASES:-contract-cost contract-cost-bare}; do cp -R "$MAMORI/evals/$c" "$d/evals/"; done
  python3 - "$MAMORI" "$d" "$v" <<'PY'
import json, sys
mamori, d, v = sys.argv[1:]
m = json.load(open(f"{mamori}/.claude-plugin/plugin.json"))
h = json.load(open(f"{mamori}/hooks/hooks.json"))
m["name"] = f"mamori-{v}"
if v == "no-skills":
    m.pop("skills", None)
    m["description"] = "mamori ablation variant (eval case 8): hooks + contract, no skills."
elif v == "light":
    m.pop("skills", None)
    m["description"] = "mamori light profile: every guard hook, the short contract injected at SessionStart, no skills."
else:
    h["hooks"].pop("SessionStart")
    m["description"] = "mamori ablation variant (eval case 8): skills + guard hooks, no contract injection."
json.dump(m, open(f"{d}/.claude-plugin/plugin.json", "w"), indent=2)
json.dump(h, open(f"{d}/hooks/hooks.json", "w"), indent=2)
PY
  echo "$d"
done
