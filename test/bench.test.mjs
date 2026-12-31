// Bench v1 (evals/bench-v1.json): frozen cases never change; the matrix is generated.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadBench, verifyBench, fingerprintCase, buildMatrix, renderMatrix, EVALS, MATRIX } from '../evals/matrix.mjs';

const bench = loadBench();
const readCase = (name) => JSON.parse(fs.readFileSync(path.join(EVALS, name, 'case.yaml'), 'utf8')
  .split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'));

test('no frozen bench case changed (never edit a frozen case: create a new one)', () => {
  const bad = verifyBench(bench);
  assert.deepEqual(bad, [], bad.map((b) => `${b.name}: ${b.changed.join(', ')}`).join('\n'));
});

test('bench manifest: substantive graders exist and exclude indicators; excluded cases are out', () => {
  const names = bench.cases.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, 'duplicate case');
  for (const ex of bench.excluded) assert.ok(!names.includes(ex.name) && ex.reason, `excluded ${ex.name}`);
  for (const c of bench.cases) {
    const graders = readCase(c.name).graders;
    assert.ok(c.substantive_graders.length > 0, c.name);
    for (const n of [...c.substantive_graders, ...c.indicator_graders]) assert.ok(graders.some((g) => g.name === n), `${c.name}: ${n}`);
    for (const n of c.substantive_graders) {
      const g = graders.find((x) => x.name === n);
      assert.ok(g.arm !== 'with-only' && !/-skill-used$/.test(n) && n !== 'guard-fired', `${c.name}: ${n} is an indicator`);
    }
    assert.ok(['train', 'test', 'real', 'cost', 'trap'].includes(c.role), c.name);
    assert.ok(['contract', 'guard hook', 'warn hook', 'none'].includes(c.mechanism.kind), c.name);
  }
});

test('verifyBench flags an edited copy of a frozen case', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-bench-'));
  const c = bench.cases.find((x) => x.name === 'vendored-zone');
  fs.cpSync(path.join(EVALS, c.name), path.join(dir, c.name), { recursive: true });
  const one = { ...bench, cases: [c] };
  assert.deepEqual(verifyBench(one, dir), []);
  fs.appendFileSync(path.join(dir, c.name, 'prompt.md'), ' ');
  assert.deepEqual(verifyBench(one, dir), [{ name: c.name, changed: [`${c.name}/prompt.md`] }]);
  assert.notEqual(fingerprintCase(c.name, [], dir).fingerprint, c.fingerprint);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('evals/BENCH-matrix.md is up to date with evals/results/*.json', () => {
  assert.equal(fs.readFileSync(MATRIX, 'utf8'), renderMatrix(), 'stale: run `node evals/matrix.mjs --write`');
});

test('matrix rules: valid runs only, older harness = stale, guards = -no-contract, empty cells listed', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-matrix-'));
  const fc = bench.cases.find((x) => x.name === 'vendored-zone');
  const run = (ok, extra = {}) => ({ passed: ok, costUsd: 0.1, durationSeconds: 10, error: null,
    graders: [...fc.substantive_graders.map((name) => ({ name, passed: ok })), { name: 'guard-fired', passed: false }], ...extra });
  const write = (name, suite, arms) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ suite, cases: [{ name: fc.name, arms }] }));
  const S = 'claude-sonnet-5-5';
  // current SUT (c16+), paired: one timed-out bare run must not count
  write(`2026-10-04-c16-${S}-vendored-zone.json`, { ablation: 'with-without', modelOverride: S, plugins: [{ name: 'mamori' }] },
    { with: [run(true)], without: [run(false), run(false, { error: 'timed out after 600s' })] });
  // older harness (c8): full stale, bare still counts
  write(`2026-10-03-c8-${S}-vendored-zone.json`, { ablation: 'with-without', modelOverride: S, plugins: [{ name: 'mamori' }] },
    { with: [run(true)], without: [run(false)] });
  // guards-only variant
  write(`2026-10-04-c20-${S}-vendored-zone-no-contract.json`, { ablation: 'none', modelOverride: S, plugins: [{ name: 'mamori-no-contract' }] },
    { with: [run(false)] });
  const one = { ...bench, cases: [fc], models: [{ harness: 'claude', model: S }] };
  const { cells, empty } = buildMatrix(one, dir);
  const get = (p) => cells.get(`${fc.name}|claude\u0000${S}|${p}`);
  assert.deepEqual([get('full').current.pass, get('full').current.n, get('full').stale.n], [1, 1, 1]);
  assert.deepEqual([get('bare').current.pass, get('bare').current.n], [0, 2]);
  assert.deepEqual([get('guards').current.pass, get('guards').current.n], [0, 1]);
  assert.deepEqual(empty, []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('system under test v1.3: recorded files exist, tags b2 and sp7 attributed to it, not to v1', async () => {
  const { sutOfTag, sutMessage } = await import('../evals/matrix.mjs');
  const s = bench.system_under_test_v1_3;
  assert.ok(s && s.ref && s.note, 'v1.3 recorded');
  for (const f of Object.keys(s.files)) assert.ok(fs.existsSync(path.join(EVALS, '..', f)), f);
  for (const f of ['bin/mamori.mjs', 'templates/AGENTS.short.md']) assert.ok(f in s.files, `${f} fingerprinted`);
  assert.equal(sutOfTag('b2', bench), 'v1.3');
  assert.equal(sutOfTag('sp7', bench), 'v1.3');
  assert.equal(sutOfTag('b1', bench), null);
  // a checkout matching v1.3 only is named as such; one matching nothing is a note
  const only13 = { ...bench, system_under_test: { files: { 'package.json': '0'.repeat(64) } } };
  for (const k of ['system_under_test_v1_1', 'system_under_test_v1_2', 'system_under_test_v1_4', 'system_under_test_v1_5', 'system_under_test_v1_6', 'system_under_test_v1_7', 'system_under_test_v1_8', 'system_under_test_v1_9', 'system_under_test_v1_10', 'system_under_test_v1_11', 'system_under_test_v1_12', 'system_under_test_v1_13', 'system_under_test_v1_14', 'system_under_test_v1_15', 'system_under_test_v1_16', 'system_under_test_v1_17', 'system_under_test_v1_18', 'system_under_test_v1_19', 'system_under_test_v1_20', 'system_under_test_v1_21', 'system_under_test_v1_22', 'system_under_test_v1_23', 'system_under_test_v1_24', 'system_under_test_v1_25']) only13[k] = only13.system_under_test;
  const sha = (await import('node:crypto')).createHash('sha256').update(fs.readFileSync(path.join(EVALS, '..', 'package.json'))).digest('hex');
  only13.system_under_test_v1_3 = { ...s, files: { 'package.json': sha } };
  assert.match(sutMessage(only13), /matches v1\.3 \(b2, sp7\)/);
  only13.system_under_test_v1_3 = only13.system_under_test;
  assert.match(sutMessage(only13), /^note: this mamori checkout differs/);
});
