// Campaign cm1 (Code Mode off vs on): the reader's statistics, the campaign
// plan, and cli-arm accepting --code-mode. Nothing here calls a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mannWhitney, bootDiff } from '../evals/campaign-cm.mjs';

const EVALS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'evals');

test('campaign-cm: exact Mann-Whitney p and a seeded bootstrap interval', () => {
  assert.equal(mannWhitney([1, 2, 3, 4, 5], [6, 7, 8, 9, 10]).toFixed(4), (2 / 252).toFixed(4), 'full separation, 5 vs 5');
  assert.equal(mannWhitney([1, 2, 3], [1, 2, 3]), 1);
  const [lo, hi] = bootDiff([1, 1, 1, 1, 1], [3, 3, 3, 3, 3]);
  assert.equal(lo, 2); assert.equal(hi, 2);
  assert.deepEqual(bootDiff([1, 2, 3, 4, 5], [2, 4, 6, 8, 10]), bootDiff([1, 2, 3, 4, 5], [2, 4, 6, 8, 10]), 'seeded: same interval every time');
});

test('campaign-cm.sh --dry-run: 4 arms per case, Code Mode only on the -cm arms, every call capped', () => {
  const r = spawnSync('bash', [path.join(EVALS, 'campaign-cm.sh'), '--dry-run'], { encoding: 'utf8', env: { ...process.env, CM_CASES: 'contract-cost', CM_VARIANTS: fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-cm-v-'))) } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const calls = r.stdout.split('\n').filter((l) => /^ {3}node .*cli-arm\.mjs /.test(l));
  assert.equal(calls.length, 4);
  assert.deepEqual(calls.map((l) => /--code-mode/.test(l)), [false, true, false, true]);
  assert.deepEqual(calls.map((l) => /--plugin-dir=\S+\/light/.test(l)), [true, true, false, false]);
  assert.ok(calls.every((l) => /cli-arm\.mjs \S+ 5 \S+ \S+ \d+ --arm=with/.test(l)));
});

test('cli-arm --code-mode --dry-run: accepted, no model call', () => {
  const r = spawnSync(process.execPath, [path.join(EVALS, 'cli-arm.mjs'), 'contract-cost', '1', 'x', '-', '--arm=with', '--code-mode', '--dry-run'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /contract-cost with \(dry run\)/);
});
