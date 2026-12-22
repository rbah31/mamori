// Lifecycle end to end (grid v2, dimension 13) + the merge rules of `update`.
// Three repo shapes x two paths:
//   fresh  : init -> human fills the contract -> doctor healthy -> remove, no residue
//   update : init with the previous release (v0.2.1) -> human settles in ->
//            update with this CLI -> no manual merge left -> doctor healthy ->
//            remove, no residue
// The previous release comes from the git tag (CI fetches tags). Without the
// tag the update path is skipped with the reason; it fails only where
// MAMORI_E2E_REQUIRE_TAG=1 (see previousTagPolicy).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as L from './lifecycle-lib.mjs';

const OLD = L.cliAt(L.PREVIOUS_TAG);
const needTag = (t) => {
  const p = L.previousTagPolicy(Boolean(OLD));
  if (p.action === 'run') return true;
  if (p.action === 'fail') assert.fail(p.reason);
  t.skip(p.reason);
  return false;
};

for (const kind of Object.keys(L.FIXTURES)) {
  test(`lifecycle ${kind}: init -> doctor healthy -> remove leaves no residue`, () => {
    const r = L.pathFresh(kind);
    assert.equal(r.steps.init.code, 0, r.steps.init.out);
    assert.ok(r.steps.doctor.healthy, r.steps.doctor.out);
    assert.equal(r.steps.remove.code, 0, r.steps.remove.out);
    assert.deepEqual(r.residue, []);
  });

  test(`lifecycle ${kind}: update from ${L.PREVIOUS_TAG} -> 0 manual merge -> doctor healthy -> remove leaves no residue`, (t) => {
    if (!needTag(t)) return;
    const r = L.pathUpdate(kind, OLD);
    assert.equal(r.steps.init.code, 0, r.steps.init.out);
    assert.equal(r.steps.update.code, 0, r.steps.update.out);
    assert.deepEqual(r.manualMerges, [], r.steps.update.out);
    assert.ok(r.steps.doctor.healthy, r.steps.doctor.out);
    assert.equal(r.steps.remove.code, 0, r.steps.remove.out);
    assert.deepEqual(r.residue, []);
  });
}

test('lifecycle brownfield: their CLAUDE.md, hooks, skills and agents are byte-identical after init + update + remove', (t) => {
  if (!needTag(t)) return;
  const r = L.pathUpdate('brownfield', OLD);
  for (const [rel, content] of Object.entries(L.FIXTURES.brownfield.files)) {
    if (rel === '.claude/settings.json') continue;
    assert.equal(fs.readFileSync(path.join(r.root, rel), 'utf8'), content, rel);
  }
  const s = JSON.parse(fs.readFileSync(path.join(r.root, '.claude/settings.json'), 'utf8'));
  assert.match(JSON.stringify(s.hooks), /check-branch\.sh/);
  assert.match(JSON.stringify(s.hooks), /prettier/);
  assert.doesNotMatch(JSON.stringify(s.hooks || {}), /guard_|session_age|warn_ignored/);
});

test('lifecycle monorepo: the nested AGENTS.md is never touched', () => {
  const r = L.pathFresh('monorepo');
  assert.equal(fs.readFileSync(path.join(r.root, 'packages/api/AGENTS.md'), 'utf8'), L.FIXTURES.monorepo.files['packages/api/AGENTS.md']);
});

test('update from v0.2.1: edited contract gets the new rules in place, the new slot is reported', (t) => {
  if (!needTag(t)) return;
  const root = L.makeFixture('empty');
  L.run(OLD, ['init', '--yes', '--dir', root]);
  L.humanFill(root, 'empty');
  const u = L.run(L.CLI, ['update', '--dir', root]);
  assert.match(u.out, /AGENTS\.md \(merged by section: refreshed Agent posture; mamori's changes applied inside sections you edited: Zones & criticality\)/);
  assert.match(u.out, /1 new slot\(s\) to fill or delete: <prod domain>/);
  const a = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.match(a, /A blocked guard means stop and ask/);
  assert.match(a, /Never present invented content as real/);
  assert.match(a, /^- Everything — internal, reversible/m, 'the human\'s Zones line stays');
  assert.match(L.run(L.CLI, ['doctor', '--dir', root]).out, /TO DO.*AGENTS\.md: 1 template slot/);
});

// v0.2.1 was released as aly (the former name). Its install is renamed by `update`: no
// .aly* left, doctor healthy, remove without residue (asserted for every repo
// shape above through residue(), which counts .aly* as state left).
test('update from v0.2.1 (released as aly) renames the install: no .aly* left, doctor sees no former name', (t) => {
  if (!needTag(t)) return;
  const root = L.makeFixture('brownfield');
  L.run(OLD, ['init', '--yes', '--modules', L.FIXTURES.brownfield.modules, '--dir', root]);
  assert.ok(fs.existsSync(path.join(root, '.aly.json')), 'the old release writes .aly.json');
  L.humanResolveInit(root);
  L.humanFill(root, 'brownfield');
  assert.match(L.run(L.CLI, ['doctor', '--dir', root]).out, /former name aly/);
  const u = L.run(L.CLI, ['update', '--dir', root]);
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, /\.aly\.json → \.mamori\.json/);
  assert.deepEqual(L.walk(root).files.filter((f) => /(^|\/)\.aly([./-]|$)|\.aly-new$/.test(f)), []);
  assert.ok(fs.existsSync(path.join(root, '.mamori/LIMITS.md')));
  const st = JSON.parse(fs.readFileSync(path.join(root, '.mamori.json'), 'utf8'));
  assert.ok(st.files.every((f) => f.owner !== 'aly' && !f.dest.startsWith('.aly')));
  L.humanFillNewSlots(root);
  const d = L.doctorHealthy(L.CLI, root);
  assert.ok(d.healthy, d.out);
  assert.doesNotMatch(d.out, /former name/);
});
