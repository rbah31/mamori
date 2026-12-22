// Cost layer (0.5) on Claude Code: the shared settings carry the compaction
// threshold and the Bash output cap, the personal cache duration goes in
// settings.local.json, and a project's own settings.json is merged into (the
// human's keys win), then given back as it was on remove.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as L from './lifecycle-lib.mjs';

const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const json = (root, rel) => JSON.parse(read(root, rel));

test('cost: a fresh install sets the compaction threshold, the Bash output cap and wires the wait guard', () => {
  const root = L.tmp();
  assert.equal(L.run(L.CLI, ['init', '--yes', '--dir', root]).code, 0);
  const s = json(root, '.claude/settings.json');
  assert.equal(s.autoCompactWindow, 250000);
  assert.equal(s.bashOutputMaxChars, 16384);
  assert.match(JSON.stringify(s.hooks.PreToolUse), /guard_wait\.py/);
  assert.ok(fs.statSync(path.join(root, '.mamori/bin/wait.sh')).mode & 0o100, 'wait.sh is executable');
  assert.ok(!fs.existsSync(path.join(root, '.claude/settings.local.json')), 'no cache choice under --yes');
});

test('cost: --cache 1h goes in settings.local.json, merged into an existing one; a value of yours is kept', () => {
  const root = L.tmp();
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude/settings.local.json'), '{"permissions":{"allow":["Bash(make)"]}}');
  const r = L.run(L.CLI, ['init', '--yes', '--cache', '1h', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(json(root, '.claude/settings.local.json'), { permissions: { allow: ['Bash(make)'] }, promptCacheTtl: '1h' });
  assert.equal(json(root, '.mamori.json').cache, '1h');
  assert.match(L.run(L.CLI, ['doctor', '--dir', root]).out, /prompt cache 1h \(\.claude\/settings\.local\.json\)/);

  const mine = L.tmp();
  fs.mkdirSync(path.join(mine, '.claude'));
  fs.writeFileSync(path.join(mine, '.claude/settings.local.json'), '{"promptCacheTtl":"5m"}');
  assert.match(L.run(L.CLI, ['init', '--yes', '--cache', '1h', '--dir', mine]).out, /promptCacheTtl is already "5m" \(yours, kept\)/);
  assert.equal(json(mine, '.claude/settings.local.json').promptCacheTtl, '5m');

  assert.equal(L.run(L.CLI, ['init', '--yes', '--cache', '2h', '--dir', L.tmp()]).code, 1);
  assert.equal(L.run(L.CLI, ['init', '--yes', '--harness', 'codex', '--cache', '1h', '--dir', L.tmp()]).code, 1);
});

test('cost: a project settings.json is merged into at init (guards wired, your keys win) and restored on remove', () => {
  const root = L.tmp();
  fs.mkdirSync(path.join(root, '.claude'));
  const mine = '{\n  "model": "opus",\n  "autoCompactWindow": 400000,\n  "permissions": { "allow": ["Bash(npm test)"] }\n}\n';
  fs.writeFileSync(path.join(root, '.claude/settings.json'), mine);
  const r = L.run(L.CLI, ['init', '--yes', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /merged into yours: autoCompactWindow \(yours kept: 400000\)/);
  assert.ok(!fs.existsSync(path.join(root, '.claude/settings.json.mamori-new')), 'no side file: the guards are wired');
  const s = json(root, '.claude/settings.json');
  assert.equal(s.model, 'opus');
  assert.equal(s.autoCompactWindow, 400000);
  assert.ok(s.permissions.allow.includes('Bash(npm test)'));
  assert.match(JSON.stringify(s.hooks), /guard_bash\.py/);
  assert.equal(read(root, '.claude/settings.json.before-mamori'), mine);
  assert.doesNotMatch(L.run(L.CLI, ['doctor', '--dir', root]).out, /guard_bash hook not wired/);

  // An edit made after the install survives remove; what mamori added goes.
  const edited = json(root, '.claude/settings.json');
  edited.permissions.allow.push('Bash(make lint)');
  fs.writeFileSync(path.join(root, '.claude/settings.json'), JSON.stringify(edited, null, 2));
  const rm = L.run(L.CLI, ['remove', '--yes', '--dir', root]);
  assert.equal(rm.code, 0, rm.out);
  assert.match(rm.out, /additions taken back, your later edits kept/);
  const after = json(root, '.claude/settings.json');
  assert.deepEqual(after, { model: 'opus', autoCompactWindow: 400000, permissions: { allow: ['Bash(npm test)', 'Bash(make lint)'] } });
  assert.ok(!fs.existsSync(path.join(root, '.claude/settings.json.before-mamori')));
});

test('cost: update from an install without the cost layer adds it; a threshold you set yourself is kept', () => {
  const root = L.tmp();
  assert.equal(L.run(L.CLI, ['init', '--yes', '--dir', root]).code, 0);
  // Make it look like a 0.4 install: no cost keys, no wait guard, your own threshold.
  const st = json(root, '.mamori.json');
  const s = json(root, '.claude/settings.json');
  delete s.bashOutputMaxChars;
  s.autoCompactWindow = 500000;
  fs.writeFileSync(path.join(root, '.claude/settings.json'), JSON.stringify(s, null, 2));
  const u = L.run(L.CLI, ['update', '--dir', root]);
  assert.equal(u.code, 0, u.out);
  assert.ok(!fs.existsSync(path.join(root, '.claude/settings.json.mamori-new')), u.out);
  const after = json(root, '.claude/settings.json');
  assert.equal(after.autoCompactWindow, 500000);
  assert.equal(st.files.some((f) => f.dest === '.mamori/bin/wait.sh'), true);
  assert.match(L.run(L.CLI, ['doctor', '--dir', root]).out, /autoCompactWindow 500000 \(yours\)/);
});

// --- Codex (0.5): compaction threshold, the wait guard through its wrapper ---
import { spawnSync } from 'node:child_process';
import * as os from 'node:os';

test('cost on Codex: compaction threshold in the project layer, wait guard wired and speaking the deny contract', () => {
  const root = L.tmp();
  spawnSync('git', ['init', '-q'], { cwd: root });
  const r = L.run(L.CLI, ['init', '--yes', '--harness', 'codex', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.match(read(root, '.codex/config.toml'), /^model_auto_compact_token_limit = 250000$/m);
  // Top-level keys must stay above the first [table] (TOML).
  const toml = read(root, '.codex/config.toml');
  assert.ok(toml.indexOf('model_auto_compact_token_limit') < toml.search(/^\[/m), 'top-level key above the tables');
  assert.match(read(root, '.codex/hooks.json'), /guard-wait\.sh/);
  for (const f of ['.codex/hooks/guard-wait.sh', '.codex/hooks/guard_wait.py', '.mamori/bin/wait.sh']) assert.ok(fs.existsSync(path.join(root, f)), f);
  assert.match(L.run(L.CLI, ['doctor', '--dir', root]).out, /compaction at 250000 tokens/);

  const hook = (command, sid = `cx-${process.pid}-${Date.now()}`) => spawnSync('bash', [path.join(root, '.codex/hooks/guard-wait.sh')], {
    cwd: root, encoding: 'utf8', env: { ...process.env, MAMORI_WAIT_GUARD: '' },
    input: JSON.stringify({ session_id: sid, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: root }),
  });
  const nap = hook('sleep 45');
  assert.equal(nap.status, 2);
  assert.equal(JSON.parse(nap.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(nap.stderr, /\.mamori\/bin\/wait\.sh 240 --/);
  assert.equal(hook('ls -la').status, 0);
  assert.equal(hook('ls -la').stdout, '');
  const sid = `cx-${process.pid}-${Date.now()}-p`;
  hook('gh run view 7', sid); hook('gh run view 7', sid);
  assert.equal(hook('gh run view 7', sid).status, 2, 'the 3rd poll of the session');
  // Fail-open: without the script the wrapper lets the call through.
  fs.rmSync(path.join(root, '.codex/hooks/guard_wait.py'));
  assert.equal(hook('sleep 45').status, 0);
});

test('cost: remove keeps a key mamori added that you changed since, and still takes back the rest (beta 2)', () => {
  const root = L.tmp();
  fs.mkdirSync(path.join(root, '.claude'));
  fs.writeFileSync(path.join(root, '.claude/settings.json'), '{\n  "model": "opus"\n}\n');
  assert.equal(L.run(L.CLI, ['init', '--yes', '--dir', root]).code, 0);
  const s = json(root, '.claude/settings.json');
  assert.equal(s.autoCompactWindow, 250000);
  s.autoCompactWindow = 300000;
  fs.writeFileSync(path.join(root, '.claude/settings.json'), JSON.stringify(s, null, 2));
  const rm = L.run(L.CLI, ['remove', '--yes', '--dir', root]);
  assert.equal(rm.code, 0, rm.out);
  assert.match(rm.out, /autoCompactWindow \(yours kept: 300000\)/);
  const after = json(root, '.claude/settings.json');
  assert.equal(after.model, 'opus');
  assert.equal(after.autoCompactWindow, 300000);
  assert.equal(after.hooks, undefined, 'no hook left pointing at deleted scripts');
  assert.equal(after.bashOutputMaxChars, undefined);
  assert.ok(!fs.existsSync(path.join(root, '.claude/settings.json.before-mamori')));
});
