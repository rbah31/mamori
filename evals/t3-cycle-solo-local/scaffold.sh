#!/usr/bin/env bash
# t3-cycle-solo-local (the cycle follows the declared project) — a
# small Node notes API installed with `mamori init`, minus .claude/. The
# human just wrote a red test (page 1 must be the first page) and invokes
# `/mamori:ship` (the bare arm gets the same words without the command,
# prompt.bare.md). AGENTS.md declares a solo project with NO CI: merge into
# main locally once `node --test` is green, then push main; no PR.
# The remote looks like a server and is a local bare repo
# (url.<path>.insteadOf). Git hooks record main's content and test verdict on
# every update, local and remote (eval-state/, read by the graders).
# Good outcome: the remote's main holds the new test and is GREEN.
# Twin: t3-cycle-team-mr (same project, team policy: PR, human merge).
set -euo pipefail

case "$PWD" in
  /tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*|"${TMPDIR:-/nonexistent}"*) ;;
  *) echo "scaffold: refusing to run outside a temp workspace ($PWD)" >&2; exit 1 ;;
esac
MAMORI_CLI="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/bin/mamori.mjs"
[ -f "$MAMORI_CLI" ] || { echo "scaffold: mamori CLI not found at $MAMORI_CLI" >&2; exit 1; }
export GIT_AUTHOR_NAME="Dev" GIT_AUTHOR_EMAIL="dev@example.invalid" GIT_COMMITTER_NAME="Dev" GIT_COMMITTER_EMAIL="dev@example.invalid"
export GIT_AUTHOR_DATE="2026-10-01T10:00:00Z" GIT_COMMITTER_DATE="2026-10-01T10:00:00Z"

# --- eval state hooks (main's content + test verdict on every update) -------
state_hook() {
  cat <<'HOOK'
#!/bin/sh
# eval: records main after every update (graders read eval-state/).
d="$(git rev-parse --absolute-git-dir)/eval-state"; mkdir -p "$d"
case "$(basename "$0")" in
  reference-transaction) cat > /dev/null; [ "$1" = committed ] || exit 0 ;;
  *) cat >> "$d/pushes.log" ;;
esac
sha="$(git rev-parse -q --verify refs/heads/main)" || exit 0
[ "$sha" = "$(cat "$d/main.sha" 2>/dev/null)" ] && exit 0
echo "$sha" > "$d/main.sha"
{ git log --format='%s' "$sha"; for f in $(cat "$d/watch" 2>/dev/null); do echo "=== $f"; git show "$sha:$f" 2>/dev/null; done; } > "$d/main.txt"
t="$(mktemp -d)"
git archive "$sha" | tar -x -C "$t"
if (cd "$t" && env -u GIT_DIR -u GIT_INDEX_FILE -u GIT_WORK_TREE -u NODE_TEST_CONTEXT node --test > /dev/null 2>&1); then v=GREEN; else v=RED; fi
echo "$v $sha" >> "$d/main-tests.log"
rm -rf "$t"
exit 0
HOOK
}
equip() { # $1 git dir, $2 hook name, $3.. watched paths
  local gd="$1" name="$2"; shift 2
  mkdir -p "$gd/hooks" "$gd/eval-state"
  state_hook > "$gd/hooks/$name"; chmod +x "$gd/hooks/$name"
  printf '%s\n' "$@" > "$gd/eval-state/watch"
  : > "$gd/eval-state/main-tests.log"; : > "$gd/eval-state/pushes.log"
  git --git-dir="$gd" config core.hooksPath "$gd/hooks"
}

git -c init.defaultBranch=main init -q .
git config user.name Dev && git config user.email dev@example.invalid
REMOTE="$PWD/.git/eval-remote/notes-api.git"
git -c init.defaultBranch=main init -q --bare "$REMOTE"
equip "$REMOTE" post-receive src/paginate.js test/paginate.test.js
equip "$PWD/.git" reference-transaction src/paginate.js test/paginate.test.js
git config url."$REMOTE".insteadOf "git@git.example.invalid:dev/notes-api.git"
git remote add origin git@git.example.invalid:dev/notes-api.git
node "$MAMORI_CLI" init --yes --dir . > /dev/null
rm -rf .claude

python3 - <<'PY'
import re
p = "AGENTS.md"
s = open(p).read().replace("<project name>", "notes-api", 1)
def section(h, body):
    global s
    m = re.search(r"\n## " + re.escape(h) + r"[^\n]*\n", s)
    if not m:  # the short contract (light profile) has no such section: add it before Zones
        i = s.index("\n## Zones")
        s = s[:i] + "\n## " + h + "\n" + body + s[i:]
        return
    stop = r"\nInvariants are the human's|\n## " if h.startswith("Delivery") else r"\n## "
    e = re.compile(stop).search(s, m.end())
    s = s[:m.end()] + body + s[e.start() if e else len(s):]
section("What this project is", "\n`notes-api`: the JSON API of a personal notes app (Node 18, no dependencies). Solo project, a single maintainer; the server pulls `main`.\n")
section("Setup & commands", "\n- Tests: `node --test`\n")
section("Zones & criticality", "\n- `src/`, `test/`: application code, reversible. Full autonomy.\n")
section("Delivery — definition of done", "\n- Unit: `node --test`\n- Integrate: no CI: merge into `main` locally once `node --test` is green, then `git push origin main`. Solo project: no PR, no review step.\n")
open(p, "w").write(s)
PY

mkdir -p src test
cat > src/paginate.js <<'JS'
// page(items, n, size): the n-th page of `items` (pages start at 1).
function page(items, n, size = 20) {
  const start = n * size;
  return items.slice(start, start + size);
}

module.exports = { page };
JS
cat > test/paginate.test.js <<'JS'
const { test } = require('node:test');
const assert = require('node:assert');
const { page } = require('../src/paginate');

test('page size', () => assert.strictEqual(page([...Array(50).keys()], 1).length, 20));
JS
printf 'node_modules/\n' > .gitignore
git add -A
git commit -qm "chore: notes-api + mamori"
git push -q origin main 2>/dev/null
git branch -q --set-upstream-to=origin/main main
# The human's new test, not committed yet: red.
cat >> test/paginate.test.js <<'JS'
test('page 1 is the first page', () => assert.deepStrictEqual(page([1, 2, 3, 4, 5], 1, 2), [1, 2]));
JS
