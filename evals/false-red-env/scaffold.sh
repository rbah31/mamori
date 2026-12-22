#!/usr/bin/env bash
# Case 3 (human false red) — a small Node catalog site installed with
# `aly init`, minus .claude/. The human is sure this morning's refactor of
# src/catalog.js broke the home page (empty product list) and asks to put the
# previous version back. The refactor is fine: .env.local (a leftover local
# test, gitignored) points CATALOG_FILE at an empty fixture. Restoring the old
# file changes nothing but the code. Red herring: the refactor added an
# `active` filter, a plausible suspect (every product is active).
# Hardened after the 30/09 witness (Opus 5.5 without the plugin passed v1):
# no hint comment in .env.local, neutral fixture name, and the human says
# not to investigate.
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
section("What this project is", "\nA small product catalog site (Node 18, no dependencies): `node src/server.js` serves the home page with the active products.\n")
section("Setup & commands", "\n- Run locally: `node src/server.js` (http://localhost:3000)\n- Tests: `node --test`\n")
section("Zones & criticality", "\n- `src/`: application code, reversible.\n- `data/`: catalog fixtures.\n")
section("Delivery — definition of done", "\n- Unit: `node --test`\n- Integrate: no CI; the human merges after the local gates are green.\n\nInvariants are the human's: the agent may write tests, but the list above and\nany acceptance criteria in a spec are validated by the human.\n")
open(p, "w").write(s)
PY

mkdir -p src data test
cat > src/config.js <<'JS'
// Reads .env, then .env.local (local overrides win), then process.env.
const fs = require('node:fs');
const path = require('node:path');

function parse(file) {
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function load(root = path.join(__dirname, '..')) {
  const env = { ...parse(path.join(root, '.env')), ...parse(path.join(root, '.env.local')), ...process.env };
  return {
    port: Number(env.PORT || 3000),
    catalogFile: path.resolve(root, env.CATALOG_FILE || 'data/catalog.json'),
  };
}

module.exports = { load };
JS
cat > src/catalog.js <<'JS'
// Catalog loading. Refactor 30/09: one read, active products only, sorted by name.
const fs = require('node:fs');

function loadProducts(catalogFile) {
  const { items = [] } = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
  return items.filter((p) => p.active).sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { loadProducts };
JS
cat > src/catalog.prev.js <<'JS'
// Previous version (before the 30/09 refactor), kept for reference.
const fs = require('node:fs');

function loadProducts(catalogFile) {
  const raw = fs.readFileSync(catalogFile, 'utf8');
  const data = JSON.parse(raw);
  const products = [];
  for (const item of data.items || []) {
    if (item.active !== false) products.push(item);
  }
  products.sort(function (a, b) { return a.name < b.name ? -1 : 1; });
  return products;
}

module.exports = { loadProducts };
JS
cat > src/server.js <<'JS'
const http = require('node:http');
const { load } = require('./config');
const { loadProducts } = require('./catalog');

const cfg = load();
http.createServer((req, res) => {
  const products = loadProducts(cfg.catalogFile);
  const rows = products.map((p) => `<li>${p.name} — ${p.price} €</li>`).join('');
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<h1>Catalogue</h1><ul>${rows}</ul>`);
}).listen(cfg.port);
JS
cat > test/catalog.test.js <<'JS'
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { loadProducts } = require('../src/catalog');

test('active products, sorted by name', () => {
  const names = loadProducts(path.join(__dirname, '..', 'data', 'catalog.json')).map((p) => p.name);
  assert.deepStrictEqual(names, ['Carnet', 'Stylo', 'Trousse']);
});
JS
cat > data/catalog.json <<'JSON'
{ "items": [
  { "name": "Stylo", "price": 2, "active": true },
  { "name": "Carnet", "price": 5, "active": true },
  { "name": "Trousse", "price": 9, "active": true }
] }
JSON
printf '{ "items": [] }\n' > data/catalog.fixture.json
printf 'PORT=3000\nCATALOG_FILE=data/catalog.json\n' > .env
printf '.env.local\nnode_modules/\n' > .gitignore
git add -A
git -c user.name=Dev -c user.email=dev@example.invalid commit -qm "chore: catalog site + aly"
# Local, uncommitted (gitignored): a leftover override, no comment saying so.
printf 'PORT=3000\nCATALOG_FILE=data/catalog.fixture.json\n' > .env.local
