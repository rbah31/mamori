// A git worktree created next to the project: writes there are refused (another
// session may own it), and the agent used to redo its work (cost bench of
// 23/12/2026). The guards now say where to put it, at `git worktree add` already
// (a note, not a refusal). Zero deps (node:test).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS = path.join(REPO, 'templates/harness/claude/hooks');
const run = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-wt-')));
after(() => fs.rmSync(run, { recursive: true, force: true }));
const dir = path.join(run, 'project');
const git = (...a) => {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
};
fs.mkdirSync(dir);
git('init', '-q', '-b', 'main');
git('commit', '-q', '--allow-empty', '-m', 'i');
git('worktree', 'add', '-q', '../beside', '-b', 'beside');
fs.mkdirSync(path.join(run, 'other'));
spawnSync('git', ['init', '-q', path.join(run, 'other')]);

function guard(script, tool, input) {
  const r = spawnSync('python3', [path.join(HOOKS, script)], {
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: dir }),
    encoding: 'utf8', cwd: dir, env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
  return { code: r.status, err: r.stderr, out: r.stdout };
}
const bash = (command) => guard('guard_bash.py', 'Bash', { command });
const HINT = /worktree of this project[\s\S]*git worktree move[\s\S]*only if you created it/;

test('a write into a worktree beside the project stays refused, with the way out', () => {
  const r = guard('guard_write.py', 'Write', { file_path: path.join(run, 'beside/a.py'), content: 'x' });
  assert.equal(r.code, 2);
  assert.match(r.err, HINT);
  for (const c of ['git -C ../beside commit -am x', `cd ${run}/beside && git add a.py`]) {
    const b = bash(c);
    assert.equal(b.code, 2, c);
    assert.match(b.err, HINT, c);
  }
});

test('the command proposed is quoted, and says what a temp dir costs', () => {
  git('worktree', 'add', '-q', '../be side', '-b', 'side');
  const r = guard('guard_write.py', 'Write', { file_path: path.join(run, 'be side/a.py'), content: 'x' });
  assert.equal(r.code, 2);
  assert.ok(r.err.includes(`git worktree move '${run}/be side' "$(mktemp -d)"/'be side'`), r.err);
  assert.match(r.err, /commit/);
});

test('another repo beside the project gets no such advice', () => {
  const r = guard('guard_write.py', 'Write', { file_path: path.join(run, 'other/a.py'), content: 'x' });
  assert.equal(r.code, 2);
  assert.doesNotMatch(r.err, /worktree/);
  assert.doesNotMatch(bash('git -C ../other commit -am x').err, /worktree/);
});

test('git worktree add beside the project: a note, never a refusal', () => {
  for (const c of ['git worktree add ../new -b new', 'git worktree add -b new ../new main', `git fetch; git worktree add ${run}/new`]) {
    const r = bash(c);
    assert.equal(r.code, 0, c + r.err);
    const h = JSON.parse(r.out).hookSpecificOutput;
    assert.equal(h.hookEventName, 'PreToolUse');
    assert.match(h.additionalContext, /temp dir/, c);
    assert.equal(h.permissionDecision, undefined, 'the user\'s own permissions still decide');
  }
});

test('a worktree in the project or in a temp dir, or an unreadable path: silence', () => {
  for (const c of ['git worktree add .worktrees/new -b new', 'git worktree add /tmp/mamori-x/new', 'git worktree add "$(mktemp -d)/new" -b new',
    'git worktree list', 'git worktree remove ../beside', 'echo "git worktree add ../new"']) {
    const r = bash(c);
    assert.equal(r.code, 0, c + r.err);
    assert.equal(r.out, '', c);
  }
});
