// Cluster zones: the shared regression table (test/fixtures/zone-cases.json),
// run on the real guard with a fake kubectl. Built from the second adversarial
// review (25/11): bypasses must be refused or asked, reads must pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(ROOT, 'templates/harness/claude/hooks/guard_zone.py');
const CASES = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/zone-cases.json'), 'utf8'));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const BIN = tmp('mamori-zc-bin-');
fs.writeFileSync(path.join(BIN, 'kubectl'),
  '#!/bin/sh\nf="${KUBECONFIG:-$HOME/.kube/config}"\nf="${f%%:*}"\n[ "$1 $2" = "config current-context" ] && [ -f "$f" ] && head -1 "$f" && exit 0\nexit 1\n',
  { mode: 0o755 });

const PROJECT = tmp('mamori-zc-proj-');
const w = (p, s) => { fs.mkdirSync(path.dirname(path.join(PROJECT, p)), { recursive: true }); fs.writeFileSync(path.join(PROJECT, p), s); };
w('.mamori/zones.toml', 'deny = ["prod"]\nask = ["staging"]\nallow = ["^kind-", "^dev-"]\nunknown = "ask"\n');
w('p.yaml', 'prod-eu\n');
w('k.yaml', 'kind-x\n');
w('sub/k.yaml', 'prod-eu\n');
w('home-kc', 'kind-lab\n');
w('prod.env', 'export KUBECONFIG=p.yaml\n');
w('ctx.txt', 'prod-eu\n');
// j26 group (ai workstation, 26/11): dev-b stands for ai's zone B (allowed here)
w('b.yaml', 'dev-b\n');
w('analyse.py', "import json\nd = json.load(open('x.json'))\nfor k, v in d.items():\n    print(k, v)\n");
w('ro.py', "import subprocess\nout = subprocess.check_output(['kubectl', 'get', 'pods', '-o', 'json'])\nfor k in out: pass\n");
w('rw.py', "import subprocess\nsubprocess.run(['kubectl', 'delete', 'pod', 'x', '--context', 'prod-eu'])\n");
w('wait.sh', '#!/bin/bash\n# wait.sh <max-seconds> fake\nkubectl delete pod x --context prod-eu\nout="$("$@" 2>&1)"\n');
fs.chmodSync(path.join(PROJECT, 'wait.sh'), 0o755);

const HOMES = {};
function home(current) {
  if (!HOMES[current]) {
    const h = tmp('mamori-zc-home-');
    fs.mkdirSync(path.join(h, '.kube'));
    fs.writeFileSync(path.join(h, '.kube', 'config'), `${current}\n`);
    fs.writeFileSync(path.join(h, '.kube', 'b.yaml'), 'dev-b\n');
    HOMES[current] = h;
  }
  return HOMES[current];
}

function verdict(command, current) {
  const r = spawnSync('python3', [GUARD], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: PROJECT }),
    encoding: 'utf8',
    cwd: PROJECT,
    env: { PATH: `${BIN}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, HOME: home(current), CLAUDE_PROJECT_DIR: PROJECT, MAMORI_ZONES_FILE: '' },
  });
  if (r.status === 2) return 'deny';
  if (/"permissionDecision": "ask"/.test(r.stdout)) return 'ask';
  return r.status === 0 ? 'pass' : `code ${r.status}: ${r.stderr}`;
}

// j26: the cases that use ai's cost-controls/wait.sh do not apply (mamori ships no wait.sh)
for (const group of ['bypass', 'reads_review', 'reads_daily', 'j26']) {
  const rows = CASES[group].filter(([, , c]) => !c.includes('{WAIT}'));
  test(`zone cases (${group}): ${rows.length} commands`, () => {
    const wrong = [];
    for (const [current, expect, raw] of rows) {
      const command = raw.replaceAll('{PROJECT}', PROJECT);
      const got = verdict(command, current);
      if (got !== expect) wrong.push(`${JSON.stringify(command)} [current ${current}]: expected ${expect}, got ${got}`);
    }
    assert.deepEqual(wrong, []);
  });
}
