// Cost layer (0.5): the wait guard refuses long sleeps and repeated status
// polls; wait.sh waits in one tool call. Real scripts, real processes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(ROOT, 'templates/harness/claude/hooks/guard_wait.py');
const WAIT = path.join(ROOT, 'templates/bin/wait.sh');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
let n = 0;
const session = () => `test-${process.pid}-${Date.now()}-${n++}`;

function guard(command, { sid = session(), env = {}, project } = {}) {
  const r = spawnSync('python3', [GUARD], {
    input: JSON.stringify({ session_id: sid, tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: project ?? tmp('mamori-wg-'), MAMORI_WAIT_GUARD: '', ...env },
  });
  return { code: r.status, err: r.stderr };
}

test('wait guard: a sleep over 5 s is refused and the one-call wait is offered', () => {
  const r = guard('sleep 30 && kubectl get pods');
  assert.equal(r.code, 2);
  assert.match(r.err, /wait\.sh 240 --/);
  assert.equal(guard('sleep 1m').code, 2, 'units count');
  assert.equal(guard('echo a; sleep 10').code, 2, 'after a separator');
});

test('wait guard: short sleeps, sleeps inside wait.sh and words that are not sleep pass', () => {
  assert.equal(guard('sleep 3').code, 0);
  assert.equal(guard('sleep 0.5 && curl -s localhost:3000').code, 0);
  assert.equal(guard('.mamori/bin/wait.sh 240 -- sh -c "sleep 20; true"').code, 0, 'what follows wait.sh is its own command');
  assert.equal(guard('grep -rn "nosleep 30" src').code, 0);
  assert.equal(guard('echo wait.sh; sleep 600').code, 2, 'wait.sh counts in command position only');
});

test('wait guard: gh run watch blocks until done, so repeating it is not polling', () => {
  const sid = session();
  for (let i = 0; i < 3; i++) assert.equal(guard('gh run watch 42 --exit-status', { sid }).code, 0);
});

test('wait.sh and timeout are wrappers for guard_bash and guard_merge (review of 0.5.0-beta.1)', () => {
  const project = tmp('mamori-wrap-');
  spawnSync('git', ['init', '-q'], { cwd: project });
  const hook = (name, command) => spawnSync('python3', [path.join(ROOT, 'templates/harness/claude/hooks', name)], {
    input: JSON.stringify({ session_id: session(), tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8', cwd: project, env: { ...process.env, CLAUDE_PROJECT_DIR: project },
  }).status;
  assert.equal(hook('guard_bash.py', '.mamori/bin/wait.sh 60 -- git push --force origin main'), 2);
  assert.equal(hook('guard_bash.py', 'timeout 30 git push -f origin main'), 2);
  assert.equal(hook('guard_bash.py', '.mamori/bin/wait.sh 60 -- git status'), 0);
  const merge = (c) => spawnSync('python3', ['-c', `import sys; sys.path.insert(0, ${JSON.stringify(path.join(ROOT, 'templates/harness/claude/hooks'))}); import guard_merge as g; print(g.shell_merge(${JSON.stringify(c)}))`], { encoding: 'utf8' }).stdout.trim();
  assert.equal(merge('.mamori/bin/wait.sh 60 -- gh pr merge 12'), 'True');
  assert.equal(merge('timeout 30 gh pr merge 12'), 'True');
  assert.equal(merge('.mamori/bin/wait.sh 60 -- gh run view 12'), 'False');
  const codex = spawnSync('bash', [path.join(ROOT, 'templates/harness/codex/hooks/guard-bash.sh')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: '.mamori/bin/wait.sh 60 -- git push --force origin main' }, cwd: project }), encoding: 'utf8',
  });
  assert.equal(codex.status, 2, 'Codex guard too');
});

test('wait guard: the 3rd identical status poll in a session is refused, others pass', () => {
  const sid = session();
  assert.equal(guard('kubectl get pods -n app', { sid }).code, 0);
  assert.equal(guard('kubectl  get pods   -n app', { sid }).code, 0, 'whitespace does not make it different');
  const third = guard('kubectl get pods -n app', { sid });
  assert.equal(third.code, 2);
  assert.match(third.err, /already ran 2 times/);
  assert.equal(guard('kubectl get pods -n other', { sid }).code, 0, 'another command is another count');
  assert.equal(guard('kubectl get pods -n app', { sid: session() }).code, 0, 'another session starts at zero');
  for (let i = 0; i < 3; i++) assert.equal(guard('git status', { sid }).code, 0, 'not a state poll');
  const gh = session();
  guard('gh run view 42', { sid: gh }); guard('gh run view 42', { sid: gh });
  assert.equal(guard('gh run view 42', { sid: gh }).code, 2, 'CI polling counts too');
});

test('wait guard: off with MAMORI_WAIT_GUARD=0, fail-open on bad input', () => {
  assert.equal(guard('sleep 300', { env: { MAMORI_WAIT_GUARD: '0' } }).code, 0);
  const r = spawnSync('python3', [GUARD], { input: 'not json', encoding: 'utf8' });
  assert.equal(r.status, 0);
  const e = spawnSync('python3', [GUARD], { input: JSON.stringify({ tool_input: {} }), encoding: 'utf8' });
  assert.equal(e.status, 0);
});

test('wait guard: points at the installed wait.sh, or the plugin copy when nothing is installed', () => {
  const project = tmp('mamori-wg-');
  fs.mkdirSync(path.join(project, '.mamori/bin'), { recursive: true });
  fs.copyFileSync(WAIT, path.join(project, '.mamori/bin/wait.sh'));
  assert.match(guard('sleep 30', { project }).err, new RegExp(`${project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/\\.mamori/bin/wait\\.sh`));
  assert.match(guard('sleep 30', { env: { CLAUDE_PLUGIN_ROOT: ROOT } }).err, /templates\/bin\/wait\.sh/);
});

test('wait.sh: ready, not ready in time, usage', () => {
  const d = tmp('mamori-ws-');
  const flag = path.join(d, 'flag');
  const ok = spawnSync('bash', [WAIT, '10', '1', '--', 'sh', '-c', `test -f ${flag} || { touch ${flag}; exit 1; }; echo up`], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /READY after \d+ s \(2 tries\)\nup/);
  const no = spawnSync('bash', [WAIT, '2', '1', '--', 'false'], { encoding: 'utf8' });
  assert.equal(no.status, 1);
  assert.match(no.stdout, /NOT READY/);
  assert.equal(spawnSync('bash', [WAIT], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync('bash', [WAIT, 'x', '--', 'true'], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync('bash', [WAIT, '5', '0', '--', 'true'], { encoding: 'utf8' }).status, 2, 'interval 0 would spin');
});

test('wait guard: text that is not run does not count, text a shell runs does (beta 2)', () => {
  assert.equal(guard('git commit -m "retry: sleep 30 before the second call"').code, 0, 'commit message');
  assert.equal(guard("git commit -F - <<'EOF'\nfix: sleep 60 removed\nEOF").code, 0, 'heredoc body');
  assert.equal(guard('grep -rn "sleep 30" src').code, 0);
  assert.equal(guard('bash -c "sleep 60"').code, 2, 'sh -c runs its string');
  assert.equal(guard('eval "sleep 20"').code, 2);
  assert.equal(guard('echo "$(sleep 60)"').code, 2, 'command substitution inside double quotes runs');
  assert.equal(guard('bash <<EOF\nsleep 60\nEOF').code, 2, 'heredoc fed to a shell');
  const sid = session();
  for (let i = 0; i < 3; i++) assert.equal(guard(`git commit -m "kubectl get pods ${i}"`, { sid }).code, 0, 'a quoted status command is not a poll');
});

test('wait.sh: each try gets the time left, a command that cannot run is not retried (beta 2)', () => {
  const t0 = Date.now();
  const r = spawnSync('bash', [WAIT, '2', '1', '--', 'sleep', '30'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /NOT READY/);
  assert.match(r.stdout, /stopped at the time limit/);
  assert.ok(Date.now() - t0 < 6000, 'a hanging try is stopped at the limit');
  const nf = spawnSync('bash', [WAIT, '30', '1', '--', 'mamori-no-such-command'], { encoding: 'utf8' });
  assert.equal(nf.status, 2);
  assert.match(nf.stdout, /CANNOT RUN \(exit 127/);
});

test('wait guard: grouped shell flags, piped text, heredocs and ssh run their text (review of #17)', () => {
  for (const c of [
    'bash -lc "kubectl get pods; sleep 60"',
    "sh -xc 'sleep 60'",
    'bash -c -- "sleep 60"',
    'zsh -ic "sleep 60"',
    'bash -lc "until kubectl get x; do sleep 10; done"',
    'echo "x; sleep 60" | sh',
    "printf 'sleep 60\\n' | bash",
    'cat <<EOF | bash\nsleep 60\nEOF',
    "bash <<EOF\n# don't\nsleep 60\nEOF",
    'ssh host "cd x; sleep 60"',
    "ssh -o BatchMode=yes host 'sleep 60'",
    'ssh host <<EOF\nsleep 60\nEOF',
  ]) assert.equal(guard(c).code, 2, c);
});

test('wait guard: -c of other tools and quoted text still pass (review of #17)', () => {
  for (const c of [
    'grep -c "sleep 30" f',
    'git commit -c HEAD -m "sleep 30 removed"',
    'echo "sleep 60"',
    'git commit -m "retry: sleep 30 before the second call"',
    'git commit -m "$(cat <<\'EOF\'\nfix: no more sleep 30\nEOF\n)"',
    'echo "sleep 60" > notes.txt',
  ]) assert.equal(guard(c).code, 0, c);
});

test('wait guard: a status command run through a shell or ssh is counted (review of #17)', () => {
  const sid = session();
  assert.equal(guard('bash -lc "kubectl get pods -n app"', { sid }).code, 0);
  assert.equal(guard('bash -lc "kubectl get pods -n app"', { sid }).code, 0);
  assert.equal(guard('bash -lc "kubectl get pods -n app"', { sid }).code, 2);
  const s2 = session();
  for (let i = 0; i < 2; i++) assert.equal(guard('ssh h "kubectl get pods"', { sid: s2 }).code, 0);
  assert.equal(guard('ssh h "kubectl get pods"', { sid: s2 }).code, 2);
});

test('wait.sh: killed itself, it takes its command and its watchdog with it (review of #17)', async () => {
  const { spawn } = await import('node:child_process');
  const mark = `9${process.pid % 1000}.25`; // a sleep length nobody else uses
  const p = spawn('bash', [WAIT, '60', '1', '--', 'sleep', mark], { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 800));
  process.kill(p.pid, 'SIGTERM');
  await new Promise((r) => p.on('exit', r));
  await new Promise((r) => setTimeout(r, 500));
  const left = spawnSync('pgrep', ['-f', `^sleep ${mark}`], { encoding: 'utf8' }).stdout.trim();
  assert.equal(left, '', 'no orphan left behind');
});
