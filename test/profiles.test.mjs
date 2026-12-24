// Profiles: light / full / custom. init, update, doctor, add, remove per
// profile; a change of profile leaves nothing of the old one; the short
// contract is the full contract's text, rule for rule.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as L from './lifecycle-lib.mjs';

const TPL = path.join(L.REPO, 'templates');
const read = (root, f) => fs.readFileSync(path.join(root, f), 'utf8');
const exists = (root, f) => fs.existsSync(path.join(root, f));
const state = (root) => JSON.parse(read(root, '.mamori.json'));
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

const LIGHT_FILES = ['AGENTS.md', '.claude/CLAUDE.md', '.claude/settings.json', '.mamori/LIMITS.md', '.mamori.json', '.mamori/bin/wait.sh',
  ...['guard_bash', 'guard_write', 'guard_browser', 'guard_merge', 'session_age', 'warn_ignored', 'guard_wait', 'guard_zone'].map((h) => `.claude/hooks/${h}.py`)];

// --- the short contract ---------------------------------------------------------

const COMMENT = /^\s*<!--.*-->\s*$/;
const SLOT = /<(?!!--)[^<>]{2,400}>/g;
// Lines of a template outside its preamble, HTML comment lines dropped, slots
// reduced to `<>` (a slot is the human's to replace; its wording may differ).
function bodyLines(text) {
  const body = text.slice(text.indexOf('\n## ') + 1).replace(SLOT, '<>');
  return body.split('\n').filter((l) => l.trim() && !COMMENT.test(l));
}

test('short contract: every line it shares with the full contract is the same text, rule for rule', () => {
  const full = fs.readFileSync(path.join(TPL, 'AGENTS.md'), 'utf8');
  const short = fs.readFileSync(path.join(TPL, 'AGENTS.short.md'), 'utf8');
  const fullLines = new Set(bodyLines(full));
  for (const l of bodyLines(short)) assert.ok(fullLines.has(l), `not in the full contract, word for word: ${l}`);
  // each rule (a bullet with its continuation lines) is a contiguous block of the full contract
  const rules = short.split('\n## Agent posture\n')[1].split('\n').filter((l) => !COMMENT.test(l)).join('\n').split(/\n(?=- \*\*)/);
  for (const r of rules.map((x) => x.trim()).filter(Boolean)) assert.ok(full.includes(r), `rule differs from the full contract:\n${r}`);
  assert.equal(short.split('\n')[0], full.split('\n')[0], 'same title line');
});

test('short contract: 10-21 rule lines, no comment in the installed file', () => {
  const short = fs.readFileSync(path.join(TPL, 'AGENTS.short.md'), 'utf8');
  assert.ok(!short.includes('<!--'), 'what the human and the model read is the rules only');
  const ruleLines = short.split('\n## Agent posture\n')[1].split('\n').filter((l) => l.trim());
  assert.ok(ruleLines.length >= 10 && ruleLines.length <= 22, `${ruleLines.length} rule lines`); // 21 since the premise sentence of Verify (17/11), 22 since Autonomy on the reversible (29/11)
  for (const absent of ['## Knowledge', '## Working state', '## Economy', 'Peer, not executor', 'skill']) assert.ok(!short.includes(absent), absent);
});

// The decision log stays in the private repository: the public snapshot does
// not have it, so this cross-check is skipped there, with the reason.
const DECISIONS = path.join(L.REPO, 'docs/DECISIONS.md');
test('short contract: each section and rule has its row in the light-profile decision', {
  skip: fs.existsSync(DECISIONS) ? false : 'docs/DECISIONS.md is not in this repository (public snapshot): the cross-check with the decision log runs in the private one',
}, () => {
  const short = fs.readFileSync(path.join(TPL, 'AGENTS.short.md'), 'utf8');
  const decisions = fs.readFileSync(DECISIONS, 'utf8');
  // the light-profile decision: the section whose title names the three profiles
  const d38 = decisions.split('\n### ').find((sec) => /light, full, custom/.test(sec.split('\n')[0]));
  assert.ok(d38, 'no light-profile decision in docs/DECISIONS.md');
  const rows = d38.split('\n').filter((l) => /^\s*\| /.test(l)).map((l) => l.trim().split('|')[1].trim());
  const titles = [
    ...[...short.matchAll(/^## (.+)$/gm)].map((m) => m[1]).filter((h) => h !== 'Agent posture'),
    ...[...short.matchAll(/^- \*\*(.+?)\*\*/gm)].map((m) => m[1]),
  ];
  assert.equal(titles.length, 10, titles.join(' / '));
  for (const t of titles) {
    const row = d38.split('\n').find((l) => { if (!/^\s*\| /.test(l)) return false; const c = l.trim().split('|')[1].trim(); return c.startsWith(t) || t.startsWith(c); });
    assert.ok(row, `no row in the light-profile decision for: ${t} (rows: ${rows.join(' / ')})`);
    assert.match(row.split('|')[2], /`[a-z0-9-]+`|D-\d+/, `${t}: its row names a case or a decision`);
  }
});

test('short contract: the guards read its Zones lines like the full contract\'s', () => {
  const r = L.run(L.CLI, ['init', '--yes', '--profile', 'light', '--dir', L.makeFixture('empty')]);
  assert.equal(r.code, 0, r.out);
  const short = fs.readFileSync(path.join(TPL, 'AGENTS.short.md'), 'utf8');
  const zones = (t) => t.split('## Zones & criticality\n')[1].split('\n## ')[0].split('\n').filter((l) => !COMMENT.test(l)).join('\n');
  assert.equal(zones(short), zones(fs.readFileSync(path.join(TPL, 'AGENTS.md'), 'utf8')));
});

// --- light ---------------------------------------------------------------------

test('light: guards + LIMITS + short contract + import overlay, no skill, no module, recorded in .mamori.json', () => {
  const root = L.makeFixture('empty');
  const r = L.run(L.CLI, ['init', '--yes', '--verbose', '--profile', 'light', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(L.walk(root).files.sort(), [...LIGHT_FILES].sort());
  assert.equal(read(root, 'AGENTS.md'), fs.readFileSync(path.join(TPL, 'AGENTS.short.md'), 'utf8'));
  assert.match(read(root, '.claude/CLAUDE.md'), /^@\.\.\/AGENTS\.md$/m);
  assert.doesNotMatch(read(root, '.claude/CLAUDE.md'), /^## /m);
  const st = state(root);
  assert.equal(st.profile, 'light');
  assert.equal(st.contract, 'short');
  assert.equal(st.skills, false);
  assert.deepEqual(st.modules, []);
  assert.deepEqual(st.guardsOff, []);
  assert.match(plain(r.out), /Profile light/);
  assert.match(plain(r.out), /not covered:.*resume from a state photo/);
  assert.match(plain(r.out), /B safety\s+force-push blocked · rm and writes outside the repo blocked · harness settings edited by hand only · asks before a browser action in production · asks before a merge in a human-review zone · known bypasses written in LIMITS · orders found in content reported, not followed\n/);
});

test('light: doctor asks for no module, no skill, no Delivery skill note; update is a no-op', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'light', '--dir', root]);
  L.humanFill(root, 'empty');
  const d = L.doctorHealthy(L.CLI, root);
  assert.ok(d.healthy, d.out);
  assert.doesNotMatch(d.out, /module '|skill-doctor|third-party/);
  assert.match(plain(d.out), /profile: light/);
  const u = L.run(L.CLI, ['update', '--dir', root]);
  assert.match(u.out, /already up to date/);
  assert.equal(state(root).profile, 'light');
});

for (const kind of Object.keys(L.FIXTURES)) {
  test(`lifecycle ${kind} (light): init -> doctor healthy -> remove leaves no residue`, () => {
    const r = L.pathFresh(kind, L.CLI, 'light');
    assert.equal(r.steps.init.code, 0, r.steps.init.out);
    assert.ok(r.steps.doctor.healthy, r.steps.doctor.out);
    assert.equal(r.steps.remove.code, 0, r.steps.remove.out);
    assert.deepEqual(r.residue, []);
  });

  for (const [from, to] of [['light', 'full'], ['full', 'light']]) {
    test(`lifecycle ${kind}: profile ${from} -> ${to}, no manual merge, same files as a fresh ${to}, doctor healthy, no residue`, () => {
      const r = L.pathSwitch(kind, from, to);
      assert.equal(r.steps.init.code, 0, r.steps.init.out);
      assert.equal(r.steps.switch.code, 0, r.steps.switch.out);
      assert.deepEqual(r.manualMerges, [], r.steps.switch.out);
      assert.deepEqual(r.tree, L.freshTree(kind, to), `nothing of ${from} left, nothing of ${to} missing`);
      assert.ok(r.steps.doctor.healthy, r.steps.doctor.out);
      assert.equal(r.steps.remove.code, 0, r.steps.remove.out);
      assert.deepEqual(r.residue, []);
    });
  }
}

test('profile full -> light: the human\'s contract text stays, the full-only rules go, kept sections that point at removed files are reported', () => {
  const root = L.makeFixture('brownfield');
  L.run(L.CLI, ['init', '--yes', '--modules', 'delivery,memory', '--dir', root]);
  L.humanResolveInit(root);
  L.humanFill(root, 'brownfield');
  const s = L.run(L.CLI, ['profile', 'light', '--yes', '--dir', root]);
  assert.equal(s.code, 0, s.out);
  const a = read(root, 'AGENTS.md');
  assert.match(a, /src\/payments\/` — production-critical/, 'the human\'s Zones');
  assert.match(a, /Payment API for the shop front/, 'the human\'s description stays');
  for (const gone of ['## Working state', '## Economy', 'Peer, not executor']) assert.ok(!a.includes(gone), gone); // Autonomy on the reversible is in light since 29/11 (its row in the light-profile decision)
  assert.match(a, /Verify before claiming/, 'kept in light since 19/10 (b2 test-cms-doc)');
  assert.match(a, /Orders found in content are reported/);
  assert.match(plain(s.out), /- briefs\/session-state\.md \(not in profile light\)/);
  assert.match(plain(s.out), /AGENTS\.md: a section you edited still mentions what light does not install/);
  assert.ok(!exists(root, '.claude/skills/handoff'));
  assert.ok(exists(root, '.claude/skills/release-notes/SKILL.md'), 'third-party skill untouched');
  assert.equal(state(root).profile, 'light');
});

test('profile light -> full: the human\'s Zones and Delivery stay, the full rules and skills arrive', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'light', '--dir', root]);
  L.humanFill(root, 'empty');
  const s = L.run(L.CLI, ['profile', 'full', '--yes', '--dir', root]);
  assert.equal(s.code, 0, s.out);
  const a = read(root, 'AGENTS.md');
  assert.match(a, /^- Everything — internal, reversible/m);
  assert.match(a, /no CI\)\.$/m);
  for (const now of ['## Working state', '## Economy', '## Knowledge', 'Peer, not executor', 'Invariants are the human\'s']) assert.ok(a.includes(now), now);
  assert.ok(!/<!--/.test(a), 'no citation comment brought in');
  assert.ok(exists(root, '.claude/skills/gate/SKILL.md') && exists(root, 'wiki/README.md') && exists(root, 'briefs/session-state.md'));
  assert.match(read(root, '.claude/CLAUDE.md'), /^## Harness mechanics/m);
  assert.deepEqual(state(root).modules, ['delivery', 'memory']);
  assert.match(plain(s.out), /new slot\(s\) to fill/);
});

test('profile: no argument shows the selection and what it covers; same profile changes nothing', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'full', '--dir', root]);
  const show = L.run(L.CLI, ['profile', '--dir', root]);
  assert.equal(show.code, 0);
  assert.match(plain(show.out), /Profile full \(contract full · core skills yes · modules delivery, memory · every guard\)/);
  assert.doesNotMatch(plain(show.out), /not covered/);
  const same = L.run(L.CLI, ['profile', 'full', '--yes', '--dir', root]);
  assert.match(same.out, /nothing to change/);
  assert.equal(L.run(L.CLI, ['profile', 'heavy', '--dir', root]).code, 1);
});

test('init on an installed repo with --profile points at `mamori profile`', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--dir', root]);
  const r = L.run(L.CLI, ['init', '--yes', '--profile', 'light', '--dir', root]);
  assert.equal(r.code, 1);
  assert.match(plain(r.out), /mamori profile light/);
});

// --- defaults (light for a new install; full for one made before profiles) ---

test('light is the default of a new install; --modules alone means full; the bench variable keeps full', () => {
  const env = { ...process.env }; delete env.MAMORI_DEFAULT_PROFILE;
  const init = (root, extra = [], e = env) => spawnSync('node', [L.CLI, 'init', '--yes', ...extra, '--dir', root], { encoding: 'utf8', env: e });
  const a = L.makeFixture('empty');
  assert.equal(init(a).status, 0);
  assert.deepEqual([state(a).profile, state(a).contract, state(a).skills, state(a).modules], ['light', 'short', false, []]);
  const b = L.makeFixture('empty');
  assert.equal(init(b, ['--modules', 'delivery']).status, 0);
  assert.deepEqual([state(b).profile, state(b).modules], ['full', ['delivery']]);
  const c = L.makeFixture('empty');
  assert.equal(init(c, [], { ...env, MAMORI_DEFAULT_PROFILE: 'full' }).status, 0);
  assert.equal(state(c).profile, 'full');
});

test('superpowers retired: add refuses with the measurement, an old install drops it on update', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'full', '--dir', root]);
  L.humanFill(root, 'empty');
  const add = L.run(L.CLI, ['add', 'superpowers', '--dir', root]);
  assert.equal(add.code, 1);
  assert.match(plain(add.out), /superpowers retired from mamori \(0\.5\).*no gain/);
  const st = state(root); st.modules = ['delivery', 'memory', 'superpowers'];
  fs.writeFileSync(path.join(root, '.mamori.json'), JSON.stringify(st));
  assert.match(plain(L.run(L.CLI, ['doctor', '--dir', root]).out), /superpowers retired/);
  assert.match(plain(L.run(L.CLI, ['update', '--dir', root]).out), /\/plugin uninstall superpowers/);
  assert.deepEqual(state(root).modules, ['delivery', 'memory']);
});

test('full records itself; an install made before profiles reads as full', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'full', '--dir', root]);
  const st = state(root);
  assert.deepEqual([st.profile, st.contract, st.skills, st.modules, st.guardsOff], ['full', 'full', true, ['delivery', 'memory'], []]);
  assert.equal(read(root, 'AGENTS.md'), fs.readFileSync(path.join(TPL, 'AGENTS.md'), 'utf8'));
  // a 0.4.0 state file, without the selection keys
  for (const k of ['profile', 'contract', 'skills', 'guardsOff']) delete st[k];
  fs.writeFileSync(path.join(root, '.mamori.json'), JSON.stringify(st));
  L.humanFill(root, 'empty');
  const d = L.run(L.CLI, ['doctor', '--dir', root]);
  assert.match(plain(d.out), /profile: full \(contract full\)/);
  assert.match(L.run(L.CLI, ['update', '--dir', root]).out, /already up to date/);
  assert.equal(state(root).profile, 'full');
});

// --- custom --------------------------------------------------------------------

test('custom: contract none, no core skill, two guards off — nothing of them installed, settings unwired, doctor healthy, remove clean', () => {
  const root = L.makeFixture('empty');
  const pre = L.snapshot(root);
  const r = L.run(L.CLI, ['init', '--yes', '--verbose', '--profile', 'custom', '--contract', 'none', '--skills', 'no', '--modules', '',
    '--no-guard', 'browser', '--no-guard', 'merge,session-age', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(L.walk(root).files.sort(), ['.claude/hooks/guard_bash.py', '.claude/hooks/guard_wait.py', '.claude/hooks/guard_write.py', '.claude/hooks/guard_zone.py', '.claude/hooks/warn_ignored.py',
    '.claude/settings.json', '.mamori.json', '.mamori/LIMITS.md', '.mamori/bin/wait.sh']);
  const settings = read(root, '.claude/settings.json');
  assert.doesNotMatch(settings, /guard_browser|guard_merge|session_age/);
  assert.match(settings, /guard_bash/);
  assert.doesNotMatch(settings, /"UserPromptSubmit"/, 'an event left without hook is dropped');
  assert.deepEqual(state(root).guardsOff, ['browser', 'merge', 'session-age']);
  const out = plain(r.out);
  assert.match(out, /Profile custom \(contract none · core skills no · modules none · guards off: browser, merge, session-age\)/);
  assert.match(out, /not covered:.*asks before a browser action in production \(needs guard browser\) · asks before a merge in a human-review zone \(needs guard merge\)/);
  const d = L.doctorHealthy(L.CLI, root);
  assert.ok(d.healthy, d.out);
  assert.match(d.out, /contract none and no AGENTS\.md/);
  assert.match(d.out, /guards left out by this selection: browser, merge, session-age/);
  assert.match(L.run(L.CLI, ['update', '--dir', root]).out, /already up to date/);
  L.run(L.CLI, ['remove', '--yes', '--dir', root]);
  assert.deepEqual(L.residue(root, pre), []);
});

test('custom: a project that keeps its own AGENTS.md (contract none) — mamori never touches it', () => {
  const root = L.makeFixture('monorepo');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), '# mono\n\n## Zones\n- `https://mono.example.test` — production.\n');
  const before = read(root, 'AGENTS.md');
  const r = L.run(L.CLI, ['init', '--yes', '--contract', 'none', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.equal(state(root).profile, 'custom', 'a piece option means custom');
  assert.equal(read(root, 'AGENTS.md'), before);
  assert.ok(!exists(root, 'AGENTS.md.mamori-new') && !exists(root, '.claude/CLAUDE.md'));
  assert.ok(exists(root, '.claude/skills/handoff/SKILL.md'), 'custom starts from full: core skills unless --skills no');
  L.run(L.CLI, ['remove', '--yes', '--dir', root]);
  assert.equal(read(root, 'AGENTS.md'), before);
});

test('custom: a guard turned back on is installed and wired again; turned off, its script goes and settings follow', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'light', '--dir', root]);
  L.humanFill(root, 'empty');
  let r = L.run(L.CLI, ['profile', 'custom', '--yes', '--no-guard', 'browser', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.ok(!exists(root, '.claude/hooks/guard_browser.py'));
  assert.doesNotMatch(read(root, '.claude/settings.json'), /guard_browser/);
  assert.equal(read(root, 'AGENTS.md').includes('Everything — internal'), true, 'contract untouched');
  assert.equal(state(root).contract, 'short', 'custom starts from the current selection');
  r = L.run(L.CLI, ['profile', 'light', '--yes', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.ok(exists(root, '.claude/hooks/guard_browser.py'));
  assert.match(read(root, '.claude/settings.json'), /guard_browser/);
  assert.equal(L.pendingNew(root).length, 0);
  assert.ok(L.doctorHealthy(L.CLI, root).healthy);
});

test('custom: a guard off in a settings.json the human edited is unwired by the three-way merge', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'light', '--dir', root]);
  const sp = path.join(root, '.claude/settings.json');
  const s = JSON.parse(fs.readFileSync(sp, 'utf8'));
  s.permissions.allow.push('Bash(npm test)');
  fs.writeFileSync(sp, JSON.stringify(s, null, 2) + '\n');
  const r = L.run(L.CLI, ['profile', 'custom', '--yes', '--no-guard', 'merge', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  const after = fs.readFileSync(sp, 'utf8');
  assert.doesNotMatch(after, /guard_merge/);
  assert.match(after, /Bash\(npm test\)/, 'the human\'s permission stays');
  assert.equal(L.pendingNew(root).length, 0);
});

test('custom: option errors', () => {
  const root = L.makeFixture('empty');
  const bad = (args, re) => { const r = L.run(L.CLI, ['init', '--yes', ...args, '--dir', root]); assert.equal(r.code, 1, args.join(' ')); assert.match(plain(r.out), re); };
  bad(['--profile', 'light', '--modules', 'delivery'], /light has fixed pieces/);
  bad(['--profile', 'full', '--contract', 'short'], /use --profile custom/);
  bad(['--profile', 'custom', '--contract', 'tiny'], /--contract must be/);
  bad(['--profile', 'custom', '--skills', 'maybe'], /--skills must be yes or no/);
  bad(['--profile', 'custom', '--no-guard', 'force'], /unknown guard/);
  bad(['--harness', 'codex', '--profile', 'custom', '--no-guard', 'bash'], /Claude Code, OpenCode and Grok Build only/);
  bad(['--harness', 'opencode', '--profile', 'custom', '--no-guard', 'browser'], /no such guard on opencode/);
  bad(['--profile', 'heavy'], /unknown profile/);
  assert.ok(!exists(root, '.mamori.json'));
});

test('custom: interactive questions (piped answers)', () => {
  const root = L.makeFixture('empty');
  // harness, profile, contract, core skills, delivery, memory, every guard?, then per guard
  const answers = ['claude', 'custom', 'short', 'n', 'y', 'n', 'n', 'y', 'y', 'n', 'y', 'y', 'y', ''].join('\n');
  const r = spawnSync('node', [L.CLI, 'init', '--dir', root], { input: answers, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const st = state(root);
  assert.deepEqual([st.profile, st.contract, st.skills, st.modules, st.guardsOff], ['custom', 'short', false, ['delivery'], ['browser']]);
  assert.ok(exists(root, '.claude/skills/gate/SKILL.md') && exists(root, '.claude/skills/CREDITS.md'));
  assert.ok(!exists(root, '.claude/skills/handoff') && !exists(root, 'briefs'));
});

// --- add / codex / opencode ---------------------------------------------------------

test('add delivery on light: profile becomes custom, the module and its CREDITS arrive, light goes back without residue', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'light', '--dir', root]);
  L.humanFill(root, 'empty');
  const a = L.run(L.CLI, ['add', 'delivery', '--dir', root]);
  assert.equal(a.code, 0, a.out);
  assert.match(a.out, /profile light → custom/);
  const st = state(root);
  assert.deepEqual([st.profile, st.contract, st.skills, st.modules], ['custom', 'short', false, ['delivery']]);
  assert.ok(exists(root, '.claude/skills/ship/SKILL.md') && exists(root, '.claude/skills/CREDITS.md'));
  assert.ok(L.doctorHealthy(L.CLI, root).healthy);
  assert.match(L.run(L.CLI, ['update', '--dir', root]).out, /already up to date/);
  const back = L.run(L.CLI, ['profile', 'light', '--yes', '--dir', root]);
  assert.equal(back.code, 0, back.out);
  assert.ok(!exists(root, '.claude/skills'));
  assert.deepEqual(L.walk(root).files.sort(), [...LIGHT_FILES].sort());
});

test('light on Codex and OpenCode: short contract + the harness layer, no skill', () => {
  for (const h of ['codex', 'opencode']) {
    const root = L.makeFixture('empty');
    const r = L.run(L.CLI, ['init', '--yes', '--verbose', '--harness', h, '--profile', 'light', '--dir', root]);
    assert.equal(r.code, 0, r.out);
    assert.equal(read(root, 'AGENTS.md'), fs.readFileSync(path.join(TPL, 'AGENTS.short.md'), 'utf8'));
    assert.ok(!exists(root, '.agents'), `${h}: no skill`);
    assert.ok(exists(root, '.mamori/LIMITS.md'));
    if (h === 'codex') assert.ok(exists(root, '.codex/hooks/guard-bash.sh'));
    if (h === 'opencode') for (const f of ['.opencode/plugins/mamori-guard.js', '.opencode/mamori/guard-core.mjs', 'opencode.json',
      ...['guard_bash', 'guard_write', 'guard_merge'].map((g) => `.opencode/mamori/hooks/${g}.py`)]) assert.ok(exists(root, f), f);
    const out = plain(r.out);
    assert.match(out, /not covered:.*asks before a browser action in production \(needs guard browser\)/);
    if (h === 'opencode') assert.match(out, /G portability\s+same contract on every harness · missing guards written in LIMITS · critical guards under OpenCode/);
    assert.equal(L.run(L.CLI, ['remove', '--yes', '--dir', root]).code, 0);
    assert.deepEqual(L.walk(root).files.filter((f) => !f.startsWith('.git/')), []);
  }
});
