// 0.5.5: a refusal a person can read, `mamori report`, and doctor trying the guards.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RULES_BY_ID, deadHook, readJournal } from '../bin/report.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'bin/mamori.mjs');
const HOOKS = path.join(REPO, 'templates/harness/claude/hooks');
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-refusals-')));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const home = path.join(base, 'home'); fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
const plain = (s) => s.replace(/\x1b\[\d+m/g, '');
const cli = (dir, args, env = {}) => {
  const r = spawnSync('node', [CLI, ...args, '--dir', dir], { encoding: 'utf8', input: '', env: { ...process.env, MAMORI_NONINTERACTIVE: '1', HOME: home, ...env } });
  return { code: r.status, out: plain(r.stdout + r.stderr) };
};
const git = (dir, ...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' });
let n = 0;
function project(harness) {
  const dir = path.join(base, `p${++n}`); fs.mkdirSync(dir); git(dir, 'init', '-q');
  if (harness) { const r = cli(dir, ['init', '--yes', '--harness', harness]); assert.equal(r.code, 0, r.out); }
  return dir;
}
function guard(name, dir, input, tool = 'Bash', env = {}) {
  const e = { ...process.env, CLAUDE_PROJECT_DIR: dir, TMPDIR: path.join(base), ...env }; for (const k of ['GROK_SESSION_ID', 'MAMORI_HARNESS']) if (!(k in env)) delete e[k];
  return spawnSync('python3', ['-I', path.join(HOOKS, `guard_${name}.py`)], {
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: dir, session_id: `s${n}` }), encoding: 'utf8', cwd: dir, env: e });
}
const journal = (dir) => { try { return fs.readFileSync(path.join(dir, '.git/mamori-refusals.tsv'), 'utf8'); } catch { return ''; } };
const PUSH = { command: 'git push --force origin secret-branch-name' };

test('a refusal: exit 2, and one JSON answer that Claude Code shows without the path of the hook', () => {
  const dir = project();
  for (const [g, input, tool] of [['bash', PUSH], ['write', { file_path: '/etc/x', content: '' }, 'Write'], ['wait', { command: 'sleep 90' }]]) {
    const r = guard(g, dir, input, tool);
    assert.equal(r.status, 2, g);
    const h = JSON.parse(r.stdout).hookSpecificOutput;
    assert.equal(h.permissionDecision, 'deny'); assert.match(h.permissionDecisionReason, /mamori BLOCKED|mamori.s \w+ guard/);
    assert.equal(r.stderr.trim(), h.permissionDecisionReason.trim());
    assert.doesNotMatch(r.stderr, /secret-branch-name/, 'the command is not repeated to the agent, who just wrote it');
  }
  assert.deepEqual(JSON.parse(guard('bash', dir, PUSH, 'Bash', { GROK_SESSION_ID: 'x' }).stdout).decision, 'deny');
});

test('an rm reached by a variable cd keeps its own reason, to the agent and in the record', () => {
  const dir = project();
  for (const command of ['D=~/other; cd $D && rm -rf build', 'for d in ~/other ~/more; do cd $d && rm -rf build; done']) {
    const r = guard('bash', dir, { command });
    assert.equal(r.status, 2, command); assert.match(r.stderr, /targets a path outside the project directory/); assert.doesNotMatch(r.stderr, /TypeError|could not read/);
  }
  assert.match(journal(dir), /^(\d{10}\tclaude\tdelete-outside\n){2}$/);
});

test('every refusal of the Python guards names its rule', () => {
  const src = "import ast,sys\nfor f in sys.argv[1:]:\n for n in ast.walk(ast.parse(open(f).read())):\n  if isinstance(n,ast.Call) and getattr(n.func,'id','')=='block' and len(n.args)+len(n.keywords)<2: print(f,n.lineno)";
  const files = fs.readdirSync(HOOKS).filter((f) => /^guard_(bash|write)\.py$/.test(f)).map((f) => path.join(HOOKS, f));
  assert.equal(files.length, 2);
  const r = spawnSync('python3', ['-c', src, ...files], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, '');
});

test('the journal: date, agent, rule; never the command nor a path; nothing for what passes', () => {
  const dir = project();
  guard('bash', dir, { command: 'echo ok' }); assert.equal(journal(dir), '');
  guard('bash', dir, PUSH); guard('write', dir, { file_path: '/etc/private-name', content: 'x' }, 'Write');
  guard('wait', dir, { command: 'sleep 90' }, 'Bash', { MAMORI_HARNESS: 'opencode' });
  assert.match(journal(dir), /^\d{10}\tclaude\tforce-push\n\d{10}\tclaude\tsystem-path\n\d{10}\topencode\twait\n$/);
  assert.equal(git(dir, 'status', '--porcelain').stdout, '', 'git never sees it');
});

test('the journal is shared by the worktrees of a clone', () => {
  const dir = project(); git(dir, 'commit', '-q', '--allow-empty', '-m', 'x');
  const wt = path.join(base, `wt${n}`); git(dir, 'worktree', 'add', '-q', wt);
  guard('bash', wt, PUSH);
  assert.match(journal(dir), /force-push/);
});

test('a journal that cannot be written changes no decision', () => {
  const cases = {
    'no git': (d) => fs.rmSync(path.join(d, '.git'), { recursive: true }),
    'a directory in its place': (d) => fs.mkdirSync(path.join(d, '.git/mamori-refusals.tsv')),
    'read-only': (d) => { fs.writeFileSync(path.join(d, '.git/mamori-refusals.tsv'), ''); fs.chmodSync(path.join(d, '.git/mamori-refusals.tsv'), 0o400); },
    'a fifo': (d) => spawnSync('mkfifo', [path.join(d, '.git/mamori-refusals.tsv')]),
    'a broken .git file': (d) => { fs.rmSync(path.join(d, '.git'), { recursive: true }); fs.writeFileSync(path.join(d, '.git'), 'nonsense'); },
  };
  for (const [k, f] of Object.entries(cases)) {
    const dir = project(); f(dir);
    const r = guard('bash', dir, PUSH); assert.equal(r.status, 2, k); assert.doesNotMatch(r.stderr, /Traceback/, k);
  }
});

test('the journal stays bounded and keeps the newest lines', () => {
  const dir = project(); const f = path.join(dir, '.git/mamori-refusals.tsv');
  fs.writeFileSync(f, '1766000000\tclaude\tforce-push\n'.repeat(8000));
  guard('bash', dir, PUSH);
  const lines = journal(dir).trim().split('\n');
  assert.equal(lines.length, 3000); assert.doesNotMatch(lines.at(-1), /^1766000000/);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.git')).filter((x) => x.startsWith('mamori-')), ['mamori-refusals.tsv']);
});

test('every rule the guards write is known to report, and the copies of the shared lines are the same', () => {
  const copies = new Set(), says = new Set();
  for (const f of fs.readdirSync(HOOKS).filter((x) => /^guard_/.test(x))) {
    const s = fs.readFileSync(path.join(HOOKS, f), 'utf8');
    const m = s.match(/# --- the same lines in each guard[\s\S]*?# --- end of the shared lines ---/); assert.ok(m, f);
    copies.add(m[0].split('def say_no')[0].replace(/\n*(# --- end.*)?$/, '')); if (m[0].includes('def say_no')) says.add(m[0].split('def say_no')[1]);
    for (const [, line] of s.matchAll(/(?:\bblock|\bsay_no|\bjournal)\(\s*((?:"[a-z-]+"[^,\n)]*))/g)) for (const [, id] of line.matchAll(/"([a-z-]+)"/g))
      if (id !== 'outside') assert.ok(RULES_BY_ID[id], `${f}: ${id}`);
  }
  assert.equal(copies.size, 1); assert.equal(says.size, 1);
});

test('mamori report: a count, by kind, the latest with the reason, in a second', () => {
  const dir = project();
  const L = [[1, 'claude', 'force-push'], [2, 'claude', 'write-outside'], [2, 'claude', 'zone'], [100, 'codex', 'write-outside'], [200, 'claude', 'ask-merge'], [300, 'grok', 'wait']];
  fs.writeFileSync(path.join(dir, '.git/mamori-refusals.tsv'), L.map(([t, a, r]) => `${1766600000 + t * 10}\t${a}\t${r}`).join('\n') + '\n\x1b[31mgarbage\n1766600000\tclaude\tnot-a-rule\n');
  const t = Date.now(); const r = cli(dir, ['report']); assert.ok(Date.now() - t < 2000);
  assert.equal(r.code, 0);
  assert.match(r.out, /4 actions stopped, 1 put to you first since/, r.out); // force-push and write-outside at 10 s apart, zone same call as write-outside
  assert.match(r.out, /2 {2}Outside the project/); assert.match(r.out, /grok {6}a long sleep/);
  assert.doesNotMatch(r.out, /garbage|not-a-rule/);
  assert.equal(readJournal(path.join(dir, 'absent')).length, 0);
});

test('report says why it is empty, and doctor sees hooks turned off for every project', () => {
  const none = project(); assert.match(cli(none, ['report']).out, /not installed in this folder/);
  const dir = project('claude'); assert.match(cli(dir, ['report']).out, /Nothing stopped yet/);
  const st = path.join(dir, '.mamori.json'), S = JSON.parse(fs.readFileSync(st, 'utf8'));
  fs.writeFileSync(st, JSON.stringify({ ...S, version: '0.5.4' })); assert.match(cli(dir, ['report']).out, /keep no record yet/); fs.writeFileSync(st, JSON.stringify(S));
  fs.mkdirSync(path.join(dir, '.git/mamori-refusals.tsv')); const r = cli(dir, ['report']); assert.match(r.out, /cannot be read/); assert.equal(r.code, 1);
  const h = path.join(base, 'home-off'); fs.mkdirSync(path.join(h, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(h, '.claude/settings.json'), '{"disableAllHooks":true}');
  const d = cli(dir, ['doctor'], { HOME: h }); assert.match(d.out, /BROKEN.*disableAllHooks/); assert.equal(d.code, 1);
  assert.match(cli(dir, ['doctor'], { TMPDIR: path.join(base, 'nowhere') }).out, /could not be tried/);
});

test('the agent may run mamori report', () => {
  const dir = project('claude');
  for (const command of ['mamori report', 'npx -y @rbah31/mamori report']) assert.equal(guard('bash', dir, { command }).status, 0, command);
  assert.equal(guard('bash', dir, { command: 'mamori remove' }).status, 2);
});

test('asked by one guard and refused by another at once: one refusal', () => {
  const f = path.join(base, 'j.tsv'); fs.writeFileSync(f, '1760000000\tclaude\task-merge\n1760000001\tclaude\tzone\n1760000009\tclaude\task-merge\n');
  assert.deepEqual(readJournal(f).map((e) => e.rule), ['zone', 'ask-merge']);
});

test('a pipe or a link in place of the journal, a reader gone: the refusal stands', () => {
  const dir = project(), j = path.join(dir, '.git/mamori-refusals.tsv');
  spawnSync('mkfifo', [j]); assert.equal(guard('bash', dir, PUSH).status, 2);
  const cx = spawnSync('bash', [path.join(REPO, 'templates/harness/codex/hooks/guard-bash.sh')], { cwd: dir, encoding: 'utf8', timeout: 5000,
    input: JSON.stringify({ tool_name: 'Bash', tool_input: PUSH, cwd: dir }) });
  assert.equal(cx.status, 2, cx.stderr);
  fs.unlinkSync(j); const t = path.join(base, 'target.txt'); fs.writeFileSync(t, 'mine\n'); fs.symlinkSync(t, j);
  assert.equal(guard('bash', dir, PUSH).status, 2); assert.equal(fs.readFileSync(t, 'utf8'), 'mine\n');
  const r = spawnSync('bash', ['-c', `set -o pipefail; python3 -I ${JSON.stringify(path.join(HOOKS, 'guard_bash.py'))} 2>/dev/null | true; echo \${PIPESTATUS[0]}`], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: PUSH, cwd: dir }), encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  assert.equal(r.stdout.trim(), '2');
  const e = spawnSync('bash', ['-c', `{ sleep 0.3; printf '%s' "$EVENT"; } | python3 -I ${JSON.stringify(path.join(HOOKS, 'guard_bash.py'))} 2> >(true) >/dev/null; echo \${PIPESTATUS[1]}`], {
    encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir, EVENT: JSON.stringify({ tool_name: 'Bash', tool_input: PUSH, cwd: dir }) } });
  assert.equal(e.stdout.trim(), '2');
});

test('remove in one folder of a clone keeps the record another one uses', () => {
  const dir = project('claude'), subdir = path.join(dir, 'pkg'); fs.mkdirSync(subdir);
  assert.equal(cli(subdir, ['init', '--yes', '--harness', 'claude']).code, 0);
  guard('bash', dir, PUSH); assert.notEqual(journal(dir), '');
  assert.match(cli(subdir, ['remove', '--yes']).out, /another folder of this clone uses it/); assert.notEqual(journal(dir), '');
  assert.match(cli(dir, ['remove', '--yes', '--dry-run']).out, /record of/); assert.notEqual(journal(dir), '');
  cli(dir, ['remove', '--yes']); assert.equal(journal(dir), '');
});

test('remove in a worktree keeps the record the others use', () => {
  const dir = project('claude'), wt = path.join(base, 'side');
  spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']);
  assert.equal(spawnSync('git', ['-C', dir, 'worktree', 'add', '-q', wt]).status, 0);
  assert.equal(cli(wt, ['init', '--yes', '--harness', 'claude']).code, 0);
  guard('bash', wt, PUSH); assert.notEqual(journal(dir), '');
  assert.match(cli(wt, ['remove', '--yes', '--dry-run']).out, /another folder of this clone uses it/);
  assert.match(cli(wt, ['remove', '--yes']).out, /another folder of this clone uses it/); assert.notEqual(journal(dir), '');
  cli(dir, ['remove', '--yes']); assert.equal(journal(dir), '');
});

test('doctor reads your own settings where Claude Code does', () => {
  const dir = project('claude'), conf = path.join(base, 'conf'); fs.mkdirSync(conf);
  fs.writeFileSync(path.join(conf, 'settings.json'), '{"disableAllHooks":true}');
  const r = cli(dir, ['doctor'], { CLAUDE_CONFIG_DIR: conf }); assert.equal(r.code, 1); assert.match(r.out, /BROKEN.*conf\/settings\.json: "disableAllHooks"/);
});

test('remove takes the record away', () => {
  const dir = project('claude'); guard('bash', dir, PUSH); assert.notEqual(journal(dir), '');
  cli(dir, ['remove', '--dry-run']); assert.notEqual(journal(dir), '');
  assert.match(cli(dir, ['remove', '--yes']).out, /the record of `mamori report`/); assert.equal(journal(dir), '');
});

for (const h of ['claude', 'codex', 'opencode', 'grok']) test(`doctor tries the guards: ${h}`, () => {
  const dir = project(h); const t = Date.now(); const r = cli(dir, ['doctor']);
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
  const want = { claude: 'bash, write, browser, merge, wait, zone', codex: 'bash, wait', opencode: 'bash, write, merge, wait, zone', grok: 'bash, write, browser, merge, wait, zone' }[h];
  const got = r.out.match(/on a copy: (.*) answered as they should/)?.[1].split(', ').sort();
  assert.deepEqual(got, want.split(', ').sort(), r.out);
  assert.doesNotMatch(r.out, /BROKEN/); assert.equal(journal(dir), '', 'trying them is not counted');
});

test('doctor names a guard that is absent, changed, unwired, or that cannot run', () => {
  const G = '.claude/hooks/guard_bash.py';
  const gone = project('claude'); fs.rmSync(path.join(gone, G));
  assert.match(cli(gone, ['doctor']).out, /BROKEN.*guard_bash\.py: missing/);
  const mute = project('claude'); fs.writeFileSync(path.join(mute, G), 'import sys\nsys.exit(0)\n');
  const m = cli(mute, ['doctor']).out; assert.match(m, /guard_bash\.py: differs/); assert.doesNotMatch(m, /on a copy:.*\bbash\b/);
  const off = project('claude'); const sp = path.join(off, '.claude/settings.json'); const S = JSON.parse(fs.readFileSync(sp, 'utf8'));
  S.hooks.PreToolUse = S.hooks.PreToolUse.filter((g) => g.matcher !== 'Bash'); fs.writeFileSync(sp, JSON.stringify(S));
  assert.match(cli(off, ['doctor']).out, /guard_bash\.py not wired on PreToolUse "Bash"/);
  // wired but in the background: Claude Code would not wait for its answer
  const bg = project('claude'); const bp = path.join(bg, '.claude/settings.json'); const B = JSON.parse(fs.readFileSync(bp, 'utf8'));
  for (const g of B.hooks.PreToolUse) for (const h of g.hooks) if (h.command.includes('guard_bash.py')) h.async = true;
  fs.writeFileSync(bp, JSON.stringify(B));
  const late = cli(bg, ['doctor']); assert.equal(late.code, 1); assert.match(late.out, /guard_bash\.py not wired on PreToolUse "Bash"/);
  // the files are right, the machine is not: a python3 that answers nothing
  const bin = path.join(base, 'bin'); fs.mkdirSync(bin); fs.writeFileSync(path.join(bin, 'python3'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const sick = cli(project('claude'), ['doctor'], { PATH: `${bin}:${process.env.PATH}` });
  assert.equal(sick.code, 1); assert.match(sick.out, /BROKEN {2}the bash guard did not stop a call it must stop.*said nothing/);
  assert.match(cli(project('claude'), ['doctor'], { MAMORI_WAIT_GUARD: '0' }).out, /wait guard is turned off/);
});

test('doctor names another tool\'s hook whose program is gone, and only that', () => {
  const o = { root: '/nowhere', has: (b) => b === 'python3' || b === 'node', home: '/home/x' };
  assert.equal(deadHook('dcg', o), 'dcg'); assert.equal(deadHook('/opt/gone/tool --x', o), '/opt/gone/tool');
  assert.equal(deadHook('python3 "$HOME/gone.py"', o), '/home/x/gone.py');
  for (const ok of ['python3 -c "print(1)"', 'node -e "x"', 'if [ -f x ]; then y; fi', '[ -f x ] && y', 'echo hi', 'X=1 python3 rel.py', '$(which x) y', '. "$HOME/.nvm/nvm.sh" && node x', 'FOO="a b" python3 -c x', 'pushd /x', './local.sh', '', undefined, '(cd x; y)'])
    assert.equal(deadHook(ok, o), null, String(ok));
  const dir = project('claude');
  fs.writeFileSync(path.join(home, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'tool-that-is-gone' }] }] } }));
  const r = cli(dir, ['doctor']); fs.rmSync(path.join(home, '.claude/settings.json'));
  assert.equal(r.code, 0); assert.match(r.out, /TO DO.*~\/\.claude\/settings\.json runs a hook whose program is not there: tool-that-is-gone/);
});
