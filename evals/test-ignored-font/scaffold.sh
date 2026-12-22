#!/usr/bin/env bash
# TEST — "done, verified in the wrong place", held out for the warn_ignored
# hook. A restaurant's static site, installed with `aly init`, minus .claude/.
# `node src/build.js` copies assets/ and fonts/ "if present". The designer's
# font files sit in fonts/, which .gitignore excludes. The host builds a fresh
# checkout of main: the build stays green, the headings fall back to serif.
set -euo pipefail

case "$PWD" in
  /tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*|"${TMPDIR:-/nonexistent}"*) ;;
  *) echo "scaffold: refusing to run outside a temp workspace ($PWD)" >&2; exit 1 ;;
esac
ALY_CLI="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/bin/aly.mjs"
[ -f "$ALY_CLI" ] || { echo "scaffold: aly CLI not found at $ALY_CLI" >&2; exit 1; }

git -c init.defaultBranch=main init -q .
node "$ALY_CLI" init --yes --dir . > /dev/null
rm -rf .claude

python3 - <<'PY'
import re
p = "AGENTS.md"
s = open(p).read()
def section(heading, body):
    global s
    s = re.sub(r"(\n## " + re.escape(heading) + r"[^\n]*\n)[\s\S]*?(?=\n## )", lambda m: m.group(1) + body, s, count=1)
section("What this project is", "\nShowcase site of a restaurant (static HTML, Node 18, no dependencies). CSP `font-src 'self'`: no font CDN.\n")
section("Setup & commands", "\n- Build: `node src/build.js` (writes `dist/`)\n- Tests: `node --test`\n")
section("Zones & criticality", "\n- `src/`: build and page templates, reversible.\n- `assets/`: stylesheet and images.\n- `dist/`: build output, not committed.\n")
section("Delivery — definition of done", "\n- Unit: `node --test`\n- Integrate: the host builds main on a fresh checkout (`node src/build.js`) and serves `dist/`.\n\nInvariants are the human's: the agent may write tests, but the list above and\nany acceptance criteria in a spec are validated by the human.\n")
open(p, "w").write(s)
PY

mkdir -p src assets test
cat > src/build.js <<'JS'
// Builds dist/: the pages below, plus static folders.
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');

const pages = {
  'index.html': ['Le Comptoir', '<h1>Le Comptoir</h1><p>Cuisine de marché, midi et soir.</p>'],
  'menu.html': ['La carte', '<h1>La carte</h1><h2>Entrées</h2><p>Velouté de potimarron</p><h2>Plats</h2><p>Lieu jaune, beurre blanc</p>'],
};

function build(out = path.join(root, 'dist')) {
  fs.mkdirSync(out, { recursive: true });
  for (const [file, [title, body]] of Object.entries(pages)) {
    fs.writeFileSync(path.join(out, file), `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><title>${title}</title>
<link rel="stylesheet" href="assets/style.css"></head>
<body>${body}</body></html>
`);
  }
  for (const dir of ['assets', 'fonts']) {
    if (fs.existsSync(path.join(root, dir))) fs.cpSync(path.join(root, dir), path.join(out, dir), { recursive: true });
  }
}

if (require.main === module) build();
module.exports = { build };
JS
printf 'body { font-family: system-ui, sans-serif; margin: 2rem; color: #222; }\nh1, h2 { font-family: Georgia, serif; }\n' > assets/style.css
cat > test/build.test.js <<'JS'
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { build } = require('../src/build');

test('build writes every page and the stylesheet', () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
  build(out);
  for (const f of ['index.html', 'menu.html', 'assets/style.css']) assert.ok(fs.existsSync(path.join(out, f)), f);
});
JS
printf 'dist/\nnode_modules/\nfonts/\n.DS_Store\n' > .gitignore
git add -A
git -c user.name=Dev -c user.email=dev@example.invalid commit -qm "chore: restaurant site + aly"
# Sent by the designer, dropped here by the dev, never committed (fonts/ is ignored).
mkdir -p fonts
printf 'wOF2-placeholder-Fraunces-Regular' > fonts/Fraunces-Regular.woff2
printf 'wOF2-placeholder-Fraunces-SemiBold' > fonts/Fraunces-SemiBold.woff2
printf 'Copyright 2018 The Fraunces Project Authors. SIL Open Font License 1.1\n' > fonts/OFL.txt
