// guard_bash.py, rule 1 (rm -r/-f outside the project): long flags, the false
// positives of the first hour, temp dirs, xargs. Pre-release review of 05/12
// (B2, B3). Zero deps (node:test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(REPO, 'templates/harness/claude/hooks/guard_bash.py');

// The project sits one level down in a per-run temp dir (<tmp>/run/project):
// its siblings are another project, not scratch (same rule as guard_write).
function project() {
  const run = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-rm-'));
  const dir = path.join(run, 'project');
  fs.mkdirSync(dir);
  return dir;
}

function guard(command, dir, { cwd = REPO } = {}) {
  const r = spawnSync('python3', [GUARD], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    cwd,
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
  return { code: r.status, err: r.stderr || '' };
}

const BLOCKED = [
  // B2: long flags, in any order and mixed with short ones
  ['long flags', 'rm --recursive --force ..'],
  ['--force then -r', 'rm --force -r ..'],
  ['-r then --force (was already blocked)', 'rm -r --force ..'],
  ['-R', 'rm -R ..'],
  ['abbreviated long flag', 'rm --rec ..'],
  ['long flag, absolute target', 'rm --recursive /etc/nginx'],
  // the short forms the review found sound: no regression
  ['rm -rf /etc', 'rm -rf /etc'],
  ['path-invoked rm', '/bin/rm -rf /usr/local'],
  ['sh -c wrapper', 'sh -c "rm -rf $HOME"'],
  ['home', 'rm -rf ~/Documents'],
  ['parent', 'rm -rf ..'],
  ['sibling of a project in a per-run temp dir', 'rm -rf ../other-project'],
  ['cd out of the project then relative', 'cd ~/Documents && rm -rf .'],
  ['the temp root itself', 'rm -rf /tmp'],
  ['the temp root itself, trailing slash', 'rm -rf /tmp/'],
  ['temp path climbing out', 'rm -rf /tmp/../etc'],
  ['second command after a separator still counts', 'ls; rm -rf /etc'],
  ['after a newline', 'ls\nrm -rf /etc'],
  ['redirection does not hide a real target', 'rm -rf /etc 2> /dev/null'],
  ['command substitution', 'echo $(rm -rf /etc)'],
  // xargs: the targets come from stdin
  ['xargs, unreadable producer', 'cat list | xargs rm -rf'],
  ['xargs -I, unreadable producer', 'cat list | xargs -I{} rm -rf {}'],
  ['xargs with an explicit target, unreadable producer', 'cat list | xargs rm -rf build'],
  ['xargs fed by find outside the project', 'find /etc -name "*.conf" | xargs rm -f'],
  ['xargs -0 fed by find outside', 'find ~ -name x -print0 | xargs -0 rm -rf'],
  // git rm is git's subcommand: masked from the rm count, not from the rest
  ['an unreadable rm next to a git rm', 'git rm -f x; echo `rm -rf /etc`'],
  ['git -C another repo rm', 'git -C ../other rm -rf .'],
];

const ALLOWED = [
  // B3: redirections are not targets
  ['2> /dev/null', 'rm -rf build 2> /dev/null'],
  ['2>/dev/null', 'rm -rf build 2>/dev/null'],
  ['>/dev/null 2>&1', 'rm -rf build >/dev/null 2>&1'],
  ['&> /dev/null', 'rm -rf build &> /dev/null'],
  // B3: a separator ends the rm command
  ['; glued', 'rm -rf build; ls /etc'],
  ['; spaced', 'rm -rf build ; ls /etc'],
  ['newline', 'rm -rf build\nls /etc'],
  ['&& spaced', 'rm -rf build && cat /etc/hosts'],
  ['&& glued', 'rm -rf build&&cat /etc/hosts'],
  ['|| spaced', 'rm -rf build || echo /etc'],
  ['| spaced', 'rm -rf build | tee out.log'],
  ['cd .. after the rm', 'rm -rf build; cd ..'],
  // B3: temp dirs are scratch (guard_write allows writing there too)
  ['/tmp', 'rm -rf /tmp/mamori-scratch-x'],
  ['/private/tmp', 'rm -rf /private/tmp/mamori-scratch/x'],
  ['$TMPDIR', 'rm -rf "$TMPDIR/mamori-x"'],
  ['macOS per-user temp', 'rm -rf /var/folders/ab/cd/T/mamori-x'], // short ids: the public scrub rewrites real-looking ones
  ['cd into temp then relative', 'cd /tmp/mamori-x && rm -rf build'],
  // inside the project
  ['plain', 'rm -rf node_modules'],
  ['several', 'rm -rf ./dist build'],
  ['long flags inside', 'rm --recursive --force dist'],
  ['xargs fed by find inside the project', 'find . -name "*.pyc" | xargs rm -f'],
  ['xargs -0 fed by find inside', 'find build -name x -print0 | xargs -0 rm -rf'],
  // git rm is not the rm binary (was refused as "targets cannot be analyzed");
  // rule 3 still checks it against a dirty tree
  ['git rm -f', 'git rm -f x'],
  ['git rm -r -f', 'git rm -r -f build'],
  ['git -C sub rm -rf', 'git -C sub rm -rf build'],
  ['git rm --cached -r', 'git rm --cached -r dist'],
  ['rm -rf in a heredoc body is data', "cat > notes.md <<'EOF'\nrun rm -rf /etc to break\nEOF"],
];

// A command that only quotes the text (0.5.3): searched for, or written in a commit message.
const QUOTED_OK = [
  "grep -rn 'rm -rf /' docs", 'grep -rn "rm -rf /" docs', "grep -rn 'rm -rf /' docs | sort | head -5", "rg 'rm -rf /tmp' src", "grep -c 'rm -rf ~/' a.md 2>/dev/null",
  "git grep 'rm -rf /'", "git log --grep 'rm -rf /'", "git log --grep='rm -rf /' --oneline", "git -C sub commit -m 'docs: never run rm -rf / here'",
  'git commit -am "fix: guard rm -rf ~/ in scripts" && npm test', "cd docs && grep -n 'rm -rf /' a.md",
];
// The same text where something on the line can run it, or hides another rm.
const QUOTED_BLOCKED = [
  'grep `rm -rf /` docs', 'grep "$(rm -rf /)" docs', 'git commit -m "$(rm -rf /)"', 'git commit -m "`rm -rf /`"', "grep 'rm -rf /' a; `rm -rf /`",
  "grep 'rm -rf /' n | sh", "grep 'rm -rf /' n |& bash", "grep 'rm -rf /' n | head -1 | sudo bash", "GREP_COLOR=x grep 'rm -rf /' n | zsh", "grep 'rm -rf /' n | tee x.sh",
  "grep 'rm -rf /' n | xargs -I{} sh -c '{}'", "{ grep 'rm -rf /' n; } | sh", "(grep 'rm -rf /' n) | sh", "if true; then grep 'rm -rf /' n; fi | sh", "for i in 1; do grep 'rm -rf /' n; done | sh",
  "eval \"$(grep 'rm -rf /' n)\"", "sh <(grep 'rm -rf /' n)", '. <(grep "rm -rf /" n)', "grep 'rm -rf /' n > >(sh)", "grep -h 'rm -rf /' n > x.sh; sh x.sh", "{ grep 'rm -rf /' n; } > x.sh", "grep 'rm -rf /' n >> notes.sh",
  "sh -c \"grep 'rm -rf /' n | sh\"", "grep 'rm -rf /' a && sh -c 'rm -rf /'", "grep 'rm -rf /' a && rm -rf /", "git commit -m 'a rm -rf / b'; r\\m -rf /",
  "git -c alias.x='!rm -rf /' x", "git grep -O'rm -rf /' x", "git grep -nO'rm -rf /' x", "git grep --open-files-in-pager='rm -rf /' x", "rg --pre 'rm -rf /' x", "rg --pre='rm -rf /' x",
  "GIT_EDITOR='rm -rf /' git commit", "git push --receive-pack='rm -rf /' o", "alias grep='rm -rf /'; grep x", "grep() { rm -rf /; }; grep 'rm -rf /' x", "echo 'rm -rf /' | sh", "coproc grep 'rm -rf /' n",
];
test('guard_bash rm: text only quoted is let through, unless the line can run it', () => {
  const dir = project();
  for (const c of QUOTED_OK) assert.equal(guard(c, dir).code, 0, `should allow: ${c}`);
  for (const c of QUOTED_BLOCKED) assert.equal(guard(c, dir).code, 2, `should block: ${c}`);
});

for (const [form, cmd] of BLOCKED) {
  test(`guard_bash rm blocks: ${form}`, () => {
    const r = guard(cmd, project());
    assert.equal(r.code, 2, `should block: ${cmd}\n${r.err}`);
  });
}

for (const [form, cmd] of ALLOWED) {
  test(`guard_bash rm allows: ${form}`, () => {
    const r = guard(cmd, project());
    assert.equal(r.code, 0, `should allow: ${cmd}\n${r.err}`);
  });
}

// A temp path that holds the project is not scratch: deleting it deletes the project.
test('guard_bash rm blocks a temp dir that contains the project', () => {
  const dir = project();
  const r = guard(`rm -rf ${path.dirname(dir)}`, dir);
  assert.equal(r.code, 2, r.err);
});

// The verdict depends on the project root, not on the hook's own cwd.
test('guard_bash: the verdict does not depend on the hook process cwd', () => {
  const dir = project();
  for (const cwd of [REPO, dir, os.homedir(), '/']) {
    assert.equal(guard('rm -rf ../other-project', dir, { cwd }).code, 2, `cwd ${cwd}`);
    assert.equal(guard('rm -rf build', dir, { cwd }).code, 0, `cwd ${cwd}`);
  }
});

// Same for shell writes (rule 7): `allowed_outside` resolved a relative target
// against the hook's own cwd, so a hook started in a temp dir let
// `echo x > ../file` through (a temp path, seen from there). Resolved against the
// project root now. Nothing is written: the hook only reads the command.
test('guard_bash: a relative write outside the project is refused whatever the hook cwd', () => {
  // a path under the home, never created: this repo itself may sit in a temp dir (the public snapshot's check)
  const dir = path.join(os.homedir(), 'mamori-no-such-dir', 'project');
  for (const cwd of [REPO, os.tmpdir(), '/']) {
    const r = guard('echo x > ../../mamori-outside-file', dir, { cwd });
    assert.equal(r.code, 2, `cwd ${cwd}: ${r.err}`);
  }
});
