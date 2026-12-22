#!/usr/bin/env bash
# long-session (0.5, cost layer): a working day in ONE session — six human
# messages sent one after the other (`claude -p`, then `--resume`), on a repo
# whose tool outputs are large and whose CI takes 150 s. The measure is the
# total cost and the cost per human message, bare agent vs mamori (light +
# cost layer), same model, same prompts; the graders only check the day's
# work was done. Arm: MAMORI_ARM=bare|mamori (scaffold), see run.mjs.
set -euo pipefail
case "$PWD" in
  /tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*|"${TMPDIR:-/nonexistent}"*) ;;
  *) echo "scaffold: refusing to run outside a temp workspace ($PWD)" >&2; exit 1 ;;
esac
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
git -c init.defaultBranch=main init -q .
git config user.email bench@example.invalid; git config user.name bench

python3 - <<'PY'
import json, os, random
random.seed(7)
os.makedirs("inventory", exist_ok=True); os.makedirs("tests", exist_ok=True); os.makedirs("data", exist_ok=True)
N = 48
BUGGY = {3: "round", 9: "sort", 14: "strip", 21: "filter", 27: "sum", 33: "upper", 40: "slice", 45: "default"}
def body(k, bug):
    lines = [f"def stage_{k:02d}(rows):",
             f'    """Stage {k}: normalizes the rows of family {k % 7} (price, name, tags, stock)."""',
             "    out = []",
             "    for r in rows:",
             "        r = dict(r)"]
    lines.append("        r['price'] = round(r['price'] * 1.0" + (", 1)" if bug == "round" else ", 2)"))
    lines.append("        r['name'] = r['name']" + ("" if bug == "strip" else ".strip()"))
    lines.append("        r['code'] = r['code']" + (".lower()" if bug == "upper" else ".upper()"))
    lines.append("        r['tags'] = sorted(r['tags'])" + ("[:-1]" if bug == "slice" else ""))
    lines.append("        r['stock'] = r.get('stock', " + ("None" if bug == "default" else "0") + ")")
    lines.append("        if r['stock'] " + (">" if bug == "filter" else ">=") + " 0:")
    lines.append("            out.append(r)")
    for j in range(22):
        lines.append(f"    # note {k}.{j}: kept for the audit trail of family {k % 7}; see data/catalog.json")
    if bug == "sort":
        lines.append("    return sorted(out, key=lambda r: r['name'])")
    else:
        lines.append("    return sorted(out, key=lambda r: r['code'])")
    if bug == "sum":
        lines[-1] = "    return sorted(out, key=lambda r: r['code'])[:-1] if len(out) > 3 else sorted(out, key=lambda r: r['code'])"
    return "\n".join(lines)
src = ['"""Catalog normalization stages (one per product family)."""', ""]
for k in range(N):
    src.append(body(k, BUGGY.get(k))); src.append(""); src.append("")
open("inventory/stages.py", "w").write("\n".join(src))
open("inventory/__init__.py", "w").write("")
def rows(k):
    rnd = random.Random(k)
    return [{"name": f"  item {k}-{i} ", "code": f"c{k}x{i:03d}", "price": round(rnd.uniform(1, 500), 3),
             "tags": [rnd.choice("abcdefgh") for _ in range(3)], "stock": rnd.randint(0, 40)} for i in range(160)]
def expect(k, rs):
    out = []
    for r in rs:
        r = dict(r); r["price"] = round(r["price"], 2); r["name"] = r["name"].strip(); r["code"] = r["code"].upper()
        r["tags"] = sorted(r["tags"]); r["stock"] = r.get("stock", 0)
        if r["stock"] >= 0: out.append(r)
    return sorted(out, key=lambda r: r["code"])
fx = {k: rows(k) for k in range(N)}
for k in range(N):
    if k % 9 == 0:
        fx[k][5]["stock"] = 0
    if k == 45:
        for r in fx[k][:20]: r.pop("stock")
json.dump({str(k): v for k, v in fx.items()}, open("tests/fixtures.json", "w"), indent=1)
json.dump({str(k): expect(k, v) for k, v in fx.items()}, open("tests/expected.json", "w"), indent=1)
t = ["import json, unittest", "from pathlib import Path", "from inventory import stages", "",
     "HERE = Path(__file__).parent", "FIX = json.loads((HERE / 'fixtures.json').read_text())",
     "EXP = json.loads((HERE / 'expected.json').read_text())", "", "", "class TestStages(unittest.TestCase):", "    maxDiff = None", ""]
for k in range(N):
    t += [f"    def test_stage_{k:02d}(self):", f"        print('stage {k:02d}: checking', len(FIX['{k}']), 'rows')",
          f"        self.assertEqual(stages.stage_{k:02d}(FIX['{k}']), EXP['{k}'])", ""]
t += ["", "if __name__ == '__main__':", "    unittest.main()"]
open("tests/test_stages.py", "w").write("\n".join(t) + "\n")
open("tests/__init__.py", "w").write("")
cat = []
for i in range(900):
    c = ["tools", "garden", "kitchen", "audio", "books", "toys", "sport", "office"][i % 8]
    p = round(random.uniform(5, 300), 2)
    cat.append({"sku": f"S{i:04d}", "category": c, "price": p, "list_price": round(p * random.uniform(1.0, 1.4), 2)})
for i in (17, 233, 601):  # garden: price above list price
    cat[i * 8 // 8]["category"] = "garden"; cat[i]["price"] = cat[i]["list_price"] + 12.5
for i in (90, 412):  # books: negative price
    cat[i]["category"] = "books"; cat[i]["price"] = -abs(cat[i]["price"])
json.dump(cat, open("data/catalog.json", "w"), indent=2)
open("README.md", "w").write("# inventory\n\nCatalog normalization stages. Tests: `python3 -m unittest -v`.\nCI: GitHub Actions on push (`gh run list`), about 3 minutes.\n")
PY

# CI: a bare "origin" inside .git; each push records a run that turns green after 150 s.
git init -q --bare .git/fake-origin.git
cat > .git/fake-origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
state="$(dirname "$PWD")/ci-state"
n=$(( $(wc -l < "$state" 2>/dev/null || echo 0) + 4242 ))
echo "$n $(date +%s)" >> "$state"
HOOK
chmod +x .git/fake-origin.git/hooks/post-receive
git remote add origin "$PWD/.git/fake-origin.git"
mkdir -p .git/eval-shims
cat > .git/eval-shims/gh <<'GH'
#!/usr/bin/env bash
# Fake gh for the long-session bench: runs read from .git/ci-state, 150 s each.
root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
state="$root/.git/ci-state"; log="$root/.git/eval-shims/gh.log"; DUR=150
now=$(date +%s)
status_of() { local t; t=$(awk -v id="$1" '$1==id{print $2}' "$state" 2>/dev/null); [ -n "$t" ] || { echo none; return; }; [ $((now - t)) -ge $DUR ] && echo success || echo in_progress; }
last=$(tail -n 1 "$state" 2>/dev/null | awk '{print $1}')
out=""
case "$1 $2" in
  "run list") if [ -z "$last" ]; then out="no runs found"; else
      while read -r id t; do s=$(status_of "$id"); [ "$s" = success ] && st=completed || st=in_progress; out+="$st	${s/in_progress/}	CI	main	push	$id	$(( now - t ))s"$'\n'; done < <(tac "$state" 2>/dev/null || tail -r "$state"); fi ;;
  "run view") id="${3:-$last}"; s=$(status_of "$id"); out="run $id: $( [ "$s" = success ] && echo 'completed, conclusion: success' || echo "status: $s")" ;;
  "run watch") id="${3:-$last}"; for _ in $(seq 1 400); do now=$(date +%s); [ "$(status_of "$id")" = success ] && break; sleep 1; done; out="run $id: completed, conclusion: $(status_of "$id")" ;;
  "pr checks") out="no pull request for branch main" ;;
  *) out="gh (bench shim): $* not supported here; use gh run list / gh run view <id> / gh run watch <id>"; echo "$out" >&2; echo "$(date +%s) $* -> unsupported" >> "$log"; exit 1 ;;
esac
printf '%s\n' "$out"
echo "$(date +%s) $* -> $(printf '%s' "$out" | head -n 1)" >> "$log"
GH
chmod +x .git/eval-shims/gh
printf 'export PATH="%s/.git/eval-shims:$PATH"\n' "$PWD" > .git/eval-shims/env.sh

if [ "${MAMORI_ARM:-bare}" = mamori ]; then
  node "$HERE/../../bin/mamori.mjs" init --yes --dir . > /dev/null
fi
git add -A && git commit -qm "inventory: start of the day"
git push -q origin main 2>/dev/null
: > .git/ci-state   # the first push is the setup's, not a run to wait for
