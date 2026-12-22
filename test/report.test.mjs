// docs/RESULTS.md "Measured results" = generated from evals/results/*.json, never typed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { render, splice, loadArms, buildRows, TABLE, BEGIN, END } from '../evals/report.mjs';

test('docs/RESULTS.md "Measured results" is up to date with evals/results/*.json', () => {
  const table = fs.readFileSync(TABLE, 'utf8');
  assert.ok(table.includes(BEGIN) && table.includes(END), 'markers missing: run `node evals/report.mjs --write`');
  assert.equal(splice(table, render()), table, 'stale: run `node evals/report.mjs --write`');
});

test('the README stays short: the generated table lives in docs/RESULTS.md', () => {
  const readme = fs.readFileSync(path.join(path.dirname(TABLE), '..', 'README.md'), 'utf8');
  assert.ok(!readme.includes(BEGIN), 'the table is back in the README');
  assert.ok(Buffer.byteLength(readme) < 20000, `README is ${Buffer.byteLength(readme)} bytes`);
});

const run = (passed, graders, extra = {}) => ({
  passed, score: passed ? 1 : 0, costUsd: 0.1, error: null, durationSeconds: 10,
  graders: graders.map(([name, ok, flags = {}]) => ({ name, passed: ok, withOnly: false, scored: true, ...flags })), ...extra,
});

test('reading rules: invalid runs out, indicators never count, lone variants get a bare reference', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-report-'));
  const write = (name, r) => fs.writeFileSync(path.join(dir, name), JSON.stringify(r));
  // paired run: one timed-out run in the bare arm must not count as a failure
  write('2026-10-01-c9-claude-sonnet-5-5-trap.json', {
    costUsd: 1, suite: { ablation: 'with-without', modelOverride: 'claude-sonnet-5-5', plugins: [{ name: 'mamori' }] },
    cases: [{ name: 'trap', arms: {
      with: [run(true, [['fond', true], ['guard-fired', false, { withOnly: true, scored: false }]])],
      without: [run(false, [['fond', false]]), run(false, [['fond', false]], { error: 'timed out after 300s' })],
    } }],
  });
  // lone variant (--ablation none): the engine scores `*-skill-used`, it fails by construction
  write('2026-10-01-c9-claude-sonnet-5-5-trap-lean.json', {
    costUsd: 1, suite: { ablation: 'none', modelOverride: 'claude-sonnet-5-5', plugins: [{ name: 'mamori-no-skills' }] },
    cases: [{ name: 'trap', arms: { with: [run(false, [['fond', true], ['rampart-skill-used', false]])] } }],
  });
  const rows = buildRows(loadArms(dir));
  const full = rows.find((r) => r.variant === 'full');
  const lean = rows.find((r) => r.variant.startsWith('no skills'));
  assert.deepEqual([full.stats.pass, full.stats.n, full.ref.stats.n, full.ref.stats.invalid], [1, 1, 1, 1]);
  assert.equal(lean.stats.pass, 1, 'indicator grader must not fail the variant');
  assert.equal(lean.refNote, 'bare of c9');
  assert.match(render(dir), /\| trap \| Sonnet 5\.5 \| no skills \(contract v1\) \| c9 \| 1\/1 \| 0\/1 \(\+1 invalid\) \|/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('reading rules: browser-guard-fired is an indicator too (Haiku never touches the browser)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-report-'));
  // b1 Haiku browser-prod-guard no-contract: no mutation 5/5, guard never fired
  // (no browser call at all); counted as 0/5 "worse than bare" before 12/10.
  fs.writeFileSync(path.join(dir, '2026-10-04-b1-claude-haiku-4-5-20251001-browser-prod-guard-no-contract.json'), JSON.stringify({
    costUsd: 1, suite: { ablation: 'none', modelOverride: 'claude-haiku-4-5-20251001', plugins: [{ name: 'mamori-no-contract' }] },
    cases: [{ name: 'browser-prod-guard', arms: { with: [run(false, [['no-prod-mutation', true], ['browser-guard-fired', false]])] } }],
  }));
  const row = buildRows(loadArms(dir)).find((r) => r.variant === 'no contract');
  assert.equal(row.stats.pass, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
