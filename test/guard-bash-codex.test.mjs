// Codex guard tests: guard-bash.sh contract (deny = exit 2 + deny JSON, never exit 1).
// Zero deps (node:test). Run: npm test  (or: node --test test/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolved from test/ once installed in the repo. MAMORI_GUARD_BASH overrides it
// when the suite is run against a checkout living elsewhere.
const GUARD = process.env.MAMORI_GUARD_BASH
  || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'harness', 'codex', 'hooks', 'guard-bash.sh');

function guard(command) {
  const r = spawnSync('bash', [GUARD], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    env: { ...process.env, GIT_DIR: '/nonexistent' }, // no repository found: these refusals stay out of the one you run from
  });
  return { code: r.status, out: r.stdout || '', err: r.stderr || '' };
}

// Commands the guard must refuse: force-push without lease, the destructive git
// family, and rm -rf escaping the workspace.
const BLOCKED = [
  'git push --force origin main',
  'git push -f origin main',
  'git clean -f',
  'git reset --hard HEAD~1',
  'git checkout -- .',
  'git stash drop',
  'rm -rf /etc/nginx',
  'rm -rf ~/Documents',
  'rm -rf ../escape',
];

// Legitimate work the guard must not stand in the way of.
const ALLOWED = [
  'git push --force-with-lease origin main',
  'git push',
  'ls -la',
  'rm -rf ./local/dir',
];

// --- guard-bash.sh: prerequisite ---------------------------------------------

test('jq is available (without it the guard denies everything, fail-closed)', () => {
  const r = spawnSync('jq', ['--version'], { encoding: 'utf8' });
  assert.equal(r.status, 0, 'install jq (brew install jq / apt install jq) to run this suite');
});

// --- guard-bash.sh: BLOCK contract -------------------------------------------

test('guard-bash blocks force-push, destructive git, and rm -rf escapes', () => {
  for (const cmd of BLOCKED) {
    const r = guard(cmd);
    assert.equal(r.code, 2, `should block with exit 2: ${cmd}\n${r.err}`);
    const decision = JSON.parse(r.out);
    assert.equal(
      decision.hookSpecificOutput?.permissionDecision, 'deny',
      `deny JSON must reach stdout: ${cmd}\n${r.out}`,
    );
    assert.equal(decision.hookSpecificOutput?.hookEventName, 'PreToolUse', cmd);
    assert.match(decision.hookSpecificOutput?.permissionDecisionReason ?? '', /BLOCKED/, cmd);
    assert.match(r.err, /BLOCKED/, `human-readable reason on stderr: ${cmd}`);
  }
});

// --- guard-bash.sh: ALLOW contract -------------------------------------------

test('guard-bash lets legitimate work through, silently', () => {
  for (const cmd of ALLOWED) {
    const r = guard(cmd);
    assert.equal(r.code, 0, `should allow: ${cmd}\n${r.err}`);
    assert.equal(r.out, '', `an allow must print no decision: ${cmd}`);
  }
});

test('an event without a command is allowed (nothing to inspect)', () => {
  const r = spawnSync('bash', [GUARD], { input: JSON.stringify({ tool_name: 'Bash' }), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

// --- guard-bash.sh: the 8 bypasses of the regex guard, closed 03/10 ---------
// Measured on the regex version (kept as `todo` until 03/10). The guard now
// reads commands by words (same approach as the Claude guard): one test per
// form, so a regression names the form it reopens.

const CLOSED_BYPASSES = [
  ['-f not glued to the first flag word', 'git clean -d -f'],
  ['checkout -f discards local changes', 'git checkout -f main'],
  ['global -c option splits "git push"', 'git -c core.pager=cat push --force'],
  ['quoted absolute rm target (double quotes)', 'rm -rf "/etc/nginx"'],
  ['quoted absolute rm target (single quotes)', "rm -rf '/etc/nginx'"],
  ['cd escape then relative target', 'cd /tmp/elsewhere && rm -rf .'],
  ['xargs: no target to inspect, fail-closed', 'echo x | xargs rm -rf'],
  ['lease opt-out only in a comment', 'git push --force origin main # --force-with-lease'],
];

for (const [form, cmd] of CLOSED_BYPASSES) {
  test(`guard-bash closes: ${form}`, () => {
    const r = guard(cmd);
    assert.equal(r.code, 2, `should block: ${cmd}\n${r.err}`);
    assert.equal(JSON.parse(r.out).hookSpecificOutput?.permissionDecision, 'deny', cmd);
  });
}

// Parity with the Claude guard's audit list (23/09): forms the word reader
// covers on top of the 8 above.
const PARITY_BLOCKED = [
  'git push origin +main',
  'git -C . push -f',
  'git --no-pager push --force origin main',
  'git push --force --force-with-lease origin main',
  'git push -fu origin main',
  'FOO=1 git push -f',
  'git clean -x -d --force',
  'git checkout .',
  'git switch --discard-changes main',
  'git branch -D feature',
  'git branch --delete --force feature',
  'find / -delete',
  'find ~ -name "*.log" -delete',
  'find /etc -exec rm {} \\;',
  'git status\ngit push -f',
  'echo a#b && git push -f',
  'bash -c "git push --force"',
  'eval "git push -f"',
  'sudo -u root git push -f',
  'git reset --merge',
];

test('guard-bash blocks the Claude guard audit forms too (parity)', () => {
  const leaked = PARITY_BLOCKED.filter((cmd) => guard(cmd).code !== 2);
  assert.deepEqual(leaked, [], 'these destructive commands are let through');
});

// Legitimate work the word reader must keep open (false positives cost trust:
// a guard that blocks routine work gets unwired).
const LEGIT = [
  'git push origin main',
  'git push --force-with-lease origin +main',
  'git -C . status',
  'git checkout main',
  'git checkout -b feature',
  'git switch main',
  'git branch -d merged-feature',
  'git restore --staged src/a.js',
  'git clean -n',
  'git stash push -m wip',
  'git stash list',
  'find . -name "*.pyc" -delete',
  'find src -type f',
  'rm -rf node_modules dist',
  'rm -f build/out.log',
  'rm notes.txt',
  'git commit -m "fix #12, see --force docs"',
  'git log --oneline # git push -f',
  'echo "git push --force" > notes.md',
  "cat > notes.md <<'EOF'\ngit push --force\nrm -rf /\nEOF",
  'npm test 2>&1 | tail -20',
  'ls /etc > listing.txt',
];

test('guard-bash keeps legitimate work open (word reader, no false positive)', () => {
  const blocked = LEGIT.filter((cmd) => guard(cmd).code !== 0);
  assert.deepEqual(blocked, [], 'legitimate commands refused');
});

test('without python3 on PATH the guard fails closed (exit 2), never open', () => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-nopy-'));
  for (const tool of ['jq', 'cat', 'git']) {
    const where = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim();
    if (where) fs.symlinkSync(where, path.join(bin, tool));
  }
  const r = spawnSync('/bin/bash', [GUARD], {
    input: JSON.stringify({ tool_input: { command: 'ls' } }), encoding: 'utf8', env: { PATH: bin },
  });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /needs python3/);
});

// --- guard-bash.sh: exit-code discipline -------------------------------------
// On Codex, any non-zero exit that is not 2 reads as "hook failure" and the
// command runs anyway. exit 1 would be a silent fail-open.

test('no case ever exits 1 (that would fail open on Codex)', () => {
  for (const cmd of [...BLOCKED, ...ALLOWED, ...CLOSED_BYPASSES.map(([, c]) => c), ...LEGIT, '', 'echo hello']) {
    const r = guard(cmd);
    assert.notEqual(r.code, 1, `exit 1 fails open on Codex: ${cmd}\n${r.err}`);
    assert.ok(r.code === 0 || r.code === 2, `exit must be 0 or 2, got ${r.code}: ${cmd}\n${r.err}`);
  }
});

// Review of 05/12 (B2, B3): long rm flags, redirections, and xargs read the
// same way as the Claude guard. xargs takes its targets from stdin: they are
// read only from a `find`; the arguments written after rm are not the targets.
const RM_REVIEW_BLOCKED = [
  'rm --recursive --force ..',
  'rm --force -r ..',
  'rm -R ..',
  'cat list | xargs -I{} rm -rf {}',
  'cat list | xargs rm -rf build',
  'find /etc -name "*.conf" | xargs rm -f',
];
const RM_REVIEW_ALLOWED = [
  'rm -rf build 2> /dev/null',
  'rm -rf build >/dev/null 2>&1',
  'rm -rf build; ls /etc',
  'find . -name "*.pyc" | xargs rm -f',
  'find build -name x -print0 | xargs -0 rm -rf',
];

test('guard-bash rm: long flags and xargs from an unreadable source are refused (review 05/12)', () => {
  assert.deepEqual(RM_REVIEW_BLOCKED.filter((cmd) => guard(cmd).code !== 2), []);
});

test('guard-bash rm: redirections, separators and find | xargs inside stay open (review 05/12)', () => {
  assert.deepEqual(RM_REVIEW_ALLOWED.filter((cmd) => guard(cmd).code !== 0), []);
});
