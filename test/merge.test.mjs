// The merge rules of `mamori update`: three-way merge of the files the
// human owns, against the template the install recorded (templates/history.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as L from './lifecycle-lib.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);

const HISTORY = JSON.parse(fs.readFileSync(path.join(L.REPO, 'templates/history.json'), 'utf8'));

function installWithBase(baseText, edit) {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'full', '--dir', root]);
  const user = edit(baseText);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), user);
  const st = JSON.parse(fs.readFileSync(path.join(root, '.mamori.json'), 'utf8'));
  st.files.find((f) => f.dest === 'AGENTS.md').hash = sha(baseText);
  fs.writeFileSync(path.join(root, '.mamori.json'), JSON.stringify(st));
  return root;
}

test('templates/history.json holds the shipped version of every mergeable template', () => {
  for (const src of ['AGENTS.md', 'harness/claude/CLAUDE.md', 'harness/claude/settings.json'])
    assert.ok(HISTORY[src].includes(fs.readFileSync(path.join(L.REPO, 'templates', src), 'utf8')),
      `${src} changed: run node scripts/template-history.mjs`);
});

test('update: edits on other lines of the same section merge line by line', () => {
  const base = HISTORY['AGENTS.md'].find((x) => /"Done" means checked where it will run/.test(x));
  assert.ok(base, 'history keeps the 03/10 template with the retired rule');
  const root = installWithBase(base, (b) => b.replace('<project name>', 'demo')
    .replace('## Agent posture\n', '## Agent posture\n- **House rule**: French in commit messages.\n'));
  const u = L.run(L.CLI, ['update', '--dir', root]);
  assert.ok(!fs.existsSync(path.join(root, 'AGENTS.md.mamori-new')), u.out);
  const file = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  assert.match(file, /House rule/);
  assert.doesNotMatch(file, /"Done" means checked where it will run/, 'the retired rule is gone');
  assert.match(file, /^# AGENTS\.md — demo/m);
});

test('update: the human edited the very lines mamori changed -> .mamori-new differs from the file in that section only', () => {
  const base = HISTORY['AGENTS.md'].find((x) => /"Done" means checked where it will run/.test(x));
  const root = installWithBase(base, (b) => b.replace('<project name>', 'demo')
    .replace('- **"Done" means checked where it will run**', '- **House rule**: French in commits. **"Done" means checked where it will run**'));
  const u = L.run(L.CLI, ['update', '--dir', root]);
  assert.match(u.out, /you edited a section the template changed — Agent posture/);
  assert.match(u.out, /- - \*\*"Done" means checked where it will run\*\*/, 'what the template changed is shown');
  const file = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8');
  const cand = fs.readFileSync(path.join(root, 'AGENTS.md.mamori-new'), 'utf8');
  const sections = (t) => t.split(/\n(?=## )/);
  const differ = sections(file).filter((s, i) => s !== sections(cand)[i]).map((s) => s.split('\n')[0]);
  assert.deepEqual(differ, ['## Agent posture']);
  assert.match(file, /House rule/, 'the human\'s file keeps their edit until they merge');
  assert.match(file, /^# AGENTS\.md — demo/m);
});

test('update: sections new in the template are inserted in template order', () => {
  const base = HISTORY['AGENTS.md'].find((x) => !/^## Delivery/m.test(x));
  assert.ok(base, 'history keeps a 0.1 template without the Delivery section');
  const root = installWithBase(base, (b) => b.replace(/(## What this project is\n)[^#]*/, '$1A demo.\n\n'));
  const u = L.run(L.CLI, ['update', '--dir', root]);
  assert.match(u.out, /added Delivery — definition of done/);
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /## What this project is\nA demo\./);
  assert.ok(!fs.existsSync(path.join(root, 'AGENTS.md.mamori-new')), u.out);
  const heads = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8').split('\n').filter((l) => /^## /.test(l));
  const want = fs.readFileSync(path.join(L.REPO, 'templates/AGENTS.md'), 'utf8').split('\n').filter((l) => /^## /.test(l));
  assert.deepEqual(heads.filter((h) => want.includes(h)), want.filter((h) => heads.includes(h)), 'order follows the template');
});

test('update: unknown base -> whole .mamori-new, with the list of sections the file lacks', () => {
  const root = installWithBase('# AGENTS.md — <project name>\n\n## What this project is\nold\n', (b) => b.replace('old', 'mine'));
  const u = L.run(L.CLI, ['update', '--dir', root]);
  assert.match(u.out, /sections in the template that your file lacks: .*Delivery/);
  assert.equal(fs.readFileSync(path.join(root, 'AGENTS.md.mamori-new'), 'utf8'), fs.readFileSync(path.join(L.REPO, 'templates/AGENTS.md'), 'utf8'));
});

test('update: a pending .mamori-new is never merged over (brownfield init not yet settled)', () => {
  const base = HISTORY['AGENTS.md'].find((x) => /"Done" means checked where it will run/.test(x));
  const root = installWithBase(base, (b) => b.replace('<project name>', 'demo'));
  fs.writeFileSync(path.join(root, 'AGENTS.md.mamori-new'), 'pending');
  L.run(L.CLI, ['update', '--dir', root]);
  assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /"Done" means checked where it will run/, 'file untouched');
});

test('update: settings.json key changed differently on both sides -> whole .mamori-new', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'full', '--dir', root]);
  const sp = path.join(root, '.claude/settings.json');
  const base = HISTORY['harness/claude/settings.json'][0];
  const b = JSON.parse(base);
  const st = JSON.parse(fs.readFileSync(path.join(root, '.mamori.json'), 'utf8'));
  st.files.find((f) => f.dest === '.claude/settings.json').hash = sha(base);
  fs.writeFileSync(path.join(root, '.mamori.json'), JSON.stringify(st));
  // the human changed a plain key the template also changed (permissions object replaced by a string)
  fs.writeFileSync(sp, JSON.stringify({ ...b, permissions: 'mine' }, null, 2));
  L.run(L.CLI, ['update', '--dir', root]);
  assert.ok(fs.existsSync(sp + '.mamori-new'));
  assert.match(fs.readFileSync(sp, 'utf8'), /"mine"/);
});

// 0.5.1: the deny rules gained their `*` (a rule without one matches one exact
// command) and guard_write its NotebookEdit matcher. An install made with the
// previous list is brought to the new one by update, and remove takes back
// either list.
const PREV_SETTINGS = HISTORY['harness/claude/settings.json'].findLast((s) => s.includes('"Bash(git push --force)"'));
const CUR_SETTINGS = HISTORY['harness/claude/settings.json'].at(-1);
function asInstalledWith(root, text) {
  const st = JSON.parse(fs.readFileSync(path.join(root, '.mamori.json'), 'utf8'));
  st.files.find((f) => f.dest === '.claude/settings.json').hash = sha(text);
  fs.writeFileSync(path.join(root, '.mamori.json'), JSON.stringify(st));
}

test('update: an install with the exact-command deny list gets the wildcard one, your own rule stays', () => {
  assert.match(PREV_SETTINGS, /"Bash\(git push --force\)"/, 'history holds the list without *');
  assert.match(CUR_SETTINGS, /"Bash\(git push --force \*\)"/);
  // destructive git that only matters on a dirty tree is the shell guard's call alone
  assert.doesNotMatch(CUR_SETTINGS, /"Bash\(git (reset|clean)/);
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--profile', 'full', '--dir', root]);
  const sp = path.join(root, '.claude/settings.json');
  const prev = JSON.parse(PREV_SETTINGS);
  prev.permissions.deny.push('Bash(npm publish *)');
  fs.writeFileSync(sp, JSON.stringify(prev, null, 2) + '\n');
  asInstalledWith(root, PREV_SETTINGS);
  const before = L.run(L.CLI, ['doctor', '--strict', '--dir', root]);
  assert.match(before.out, /guard_write\.py not wired/, 'doctor sees the old matcher');
  L.run(L.CLI, ['update', '--dir', root]);
  assert.ok(!fs.existsSync(sp + '.mamori-new'), 'merged, no conflict');
  const S = JSON.parse(fs.readFileSync(sp, 'utf8'));
  const cur = JSON.parse(CUR_SETTINGS);
  for (const r of cur.permissions.deny) assert.ok(S.permissions.deny.includes(r), r);
  assert.ok(!S.permissions.deny.includes('Bash(git push --force)'), 'old exact rule taken out');
  assert.ok(S.permissions.deny.includes('Bash(npm publish *)'), 'your rule kept');
  const after = L.run(L.CLI, ['doctor', '--strict', '--dir', root]);
  assert.doesNotMatch(after.out, /not wired/, after.out);
});

test('remove: a settings.json merged at init with the exact-command deny list comes back as it was', () => {
  const root = L.makeFixture('empty');
  const sp = path.join(root, '.claude/settings.json');
  fs.mkdirSync(path.dirname(sp), { recursive: true });
  const orig = JSON.stringify({ permissions: { deny: ['Bash(npm publish *)'] } }, null, 2) + '\n';
  fs.writeFileSync(sp, orig);
  L.run(L.CLI, ['init', '--yes', '--profile', 'full', '--dir', root]);
  // what the previous version's init wrote: the original plus its template
  const prev = JSON.parse(PREV_SETTINGS);
  const merged = { ...prev, permissions: { ...prev.permissions, deny: ['Bash(npm publish *)', ...prev.permissions.deny] } };
  fs.writeFileSync(sp, JSON.stringify(merged, null, 2) + '\n');
  asInstalledWith(root, PREV_SETTINGS);
  L.run(L.CLI, ['remove', '--yes', '--dir', root]);
  assert.equal(fs.readFileSync(sp, 'utf8'), orig);
});
