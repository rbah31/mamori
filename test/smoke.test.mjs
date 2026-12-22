// Smoke tests: CLI lifecycle + guard hooks. Zero deps (node:test).
// Run: npm test  (or: node --test test/)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'bin', 'mamori.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-test-'));

function mamori(args, opts = {}) {
  const r = spawnSync('node', [CLI, ...args], { encoding: 'utf8', ...opts });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function hook(name, event, projectDir) {
  const r = spawnSync('python3', [path.join(REPO, 'templates/harness/claude/hooks', name)], {
    input: JSON.stringify(event), encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: projectDir },
  });
  return { code: r.status, err: r.stderr };
}

const bashEvent = (command) => ({ tool_name: 'Bash', tool_input: { command } });

// --- CLI lifecycle -----------------------------------------------------------

test('init --yes installs core + delivery + memory, overlay imports AGENTS.md', () => {
  const dir = tmp();
  assert.equal(mamori(['init', '--yes', '--profile', 'full', '--dir', dir]).code, 0);
  for (const f of ['AGENTS.md', 'briefs/session-state.md', '.claude/hooks/guard_bash.py',
    '.claude/hooks/session_age.py', '.claude/skills/handoff/SKILL.md', '.claude/skills/spec/SKILL.md',
    '.claude/skills/gate/SKILL.md', '.claude/skills/ship/SKILL.md', '.claude/skills/wiki-review/SKILL.md',
    '.claude/skills/learn/SKILL.md', 'wiki/README.md', '.mamori/LIMITS.md'])
    assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.ok(fs.statSync(path.join(dir, '.claude/hooks/guard_bash.py')).mode & 0o111);
  assert.match(fs.readFileSync(path.join(dir, '.claude/CLAUDE.md'), 'utf8'), /^@\.\.\/AGENTS\.md$/m);
  const st = JSON.parse(fs.readFileSync(path.join(dir, '.mamori.json'), 'utf8'));
  assert.deepEqual(st.modules, ['delivery', 'memory']);
  const d = mamori(['doctor', '--dir', dir]);
  assert.equal(d.code, 0, 'unfilled slots are to do, not broken (beta audit 30/11)');
  assert.match(d.out, /TO DO.*slot\(s\) never filled.*mamori setup/);
  assert.equal(mamori(['doctor', '--strict', '--dir', dir]).code, 1, '--strict (CI) still fails on them');
});

test('filled slots -> doctor healthy, exit 0', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  for (const f of ['AGENTS.md', '.claude/CLAUDE.md']) {
    const p = path.join(dir, f);
    let t = fs.readFileSync(p, 'utf8');
    while (/<[^<>]{2,400}>/.test(t)) t = t.replace(/<[^<>]{2,400}>/g, 'FILLED');
    fs.writeFileSync(p, t);
  }
  assert.equal(mamori(['add', 'memory', '--dir', dir]).code, 0); // already there: no-op
  const d = mamori(['doctor', '--dir', dir]);
  assert.equal(d.code, 0, d.out);
  assert.match(d.out, /core is healthy/);
});

test('core-only install strips memory-dependent sections from fresh templates', () => {
  const dir = tmp();
  assert.equal(mamori(['init', '--yes', '--modules', '', '--dir', dir]).code, 0);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /^## Knowledge/m);
  assert.match(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), /^## Delivery/m);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, '.claude/CLAUDE.md'), 'utf8'), /At session start/);
  // dogfood 2026-10-01 (mobile-app-C, core + delivery): the overlay promised a wiki lock
  assert.doesNotMatch(fs.readFileSync(path.join(dir, '.claude/CLAUDE.md'), 'utf8'), /wiki/);
  assert.ok(!fs.existsSync(path.join(dir, 'wiki/README.md')));
  assert.ok(fs.existsSync(path.join(dir, '.claude/skills/handoff/SKILL.md')), 'session skills are core');
});

test('doctor: overlay without the AGENTS.md import is BROKEN', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  const o = path.join(dir, '.claude/CLAUDE.md');
  fs.writeFileSync(o, fs.readFileSync(o, 'utf8').replace(/^@\.\.\/AGENTS\.md\n/m, ''));
  assert.match(mamori(['doctor', '--dir', dir]).out, /does not import AGENTS\.md/);
});

test('codex: project-level layout, existing AGENTS.md never touched', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'mine\n');
  assert.equal(mamori(['init', '--yes', '--profile', 'full', '--harness', 'codex', '--dir', dir]).code, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), 'mine\n', 'user contract untouched');
  assert.ok(fs.existsSync(path.join(dir, 'AGENTS.md.mamori-new')));
  for (const f of ['.agents/skills/code-review/SKILL.md', '.agents/skills/spec/SKILL.md',
    '.codex/hooks.json', '.codex/config.toml', '.codex/hooks/guard-bash.sh', '.codex/hooks/bound-output.sh', '.codex/hooks/guard-wait.sh'])
    assert.ok(fs.existsSync(path.join(dir, f)), f);
  assert.ok(!fs.existsSync(path.join(dir, 'agent')), 'no 0.1 layout');
  assert.ok(fs.statSync(path.join(dir, '.codex/hooks/guard-bash.sh')).mode & 0o111);
  const hj = JSON.parse(fs.readFileSync(path.join(dir, '.codex/hooks.json'), 'utf8'));
  assert.match(hj.hooks.PreToolUse[0].hooks[0].command, /git rev-parse --show-toplevel/);
});

test('update: refreshes untouched mamori files, .mamori-new for edited ones, removes obsolete', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  const stPath = path.join(dir, '.mamori.json');
  const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
  const sha = (s) => createHash('sha256').update(s).digest('hex').slice(0, 16);
  // Pretend two skills came from an older template, one of them edited since.
  const untouched = '.claude/skills/gate/SKILL.md', edited = '.claude/skills/ship/SKILL.md';
  fs.writeFileSync(path.join(dir, untouched), 'old gate');
  fs.writeFileSync(path.join(dir, edited), 'my ship');
  for (const f of st.files) {
    if (f.dest === untouched) f.hash = sha('old gate');
    if (f.dest === edited) f.hash = sha('old ship');
  }
  // An obsolete 0.1-era file, untouched.
  fs.mkdirSync(path.join(dir, 'agent/skills/code-review'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent/skills/code-review/SKILL.md'), 'legacy');
  st.files.push({ src: 'skills/code-review/SKILL.md', dest: 'agent/skills/code-review/SKILL.md', owner: 'mamori', hash: sha('legacy') });
  st.version = '0.1.2';
  fs.writeFileSync(stPath, JSON.stringify(st));

  const u = mamori(['update', '--dir', dir]);
  assert.equal(u.code, 0, u.out);
  assert.match(fs.readFileSync(path.join(dir, untouched), 'utf8'), /name: gate/);
  assert.equal(fs.readFileSync(path.join(dir, edited), 'utf8'), 'my ship', 'edited file untouched');
  assert.ok(fs.existsSync(path.join(dir, edited + '.mamori-new')));
  assert.ok(!fs.existsSync(path.join(dir, 'agent')), 'obsolete file and empty dirs removed');
  assert.equal(JSON.parse(fs.readFileSync(stPath, 'utf8')).version,
    JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, 'state stamped with the CLI version');
});

test('update: a tampered .mamori.json cannot make mamori delete arbitrary repo files', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/main.js'), 'code');
  const stPath = path.join(dir, '.mamori.json');
  const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
  st.files.push({ src: 'x', dest: 'src/main.js', owner: 'mamori', hash: createHash('sha256').update('code').digest('hex').slice(0, 16) });
  fs.writeFileSync(stPath, JSON.stringify(st));
  mamori(['update', '--dir', dir]);
  mamori(['remove', '--yes', '--dir', dir]);
  assert.equal(fs.readFileSync(path.join(dir, 'src/main.js'), 'utf8'), 'code');
});

test('init refuses to write through a symlinked parent directory', () => {
  const dir = tmp(), outside = tmp();
  fs.symlinkSync(outside, path.join(dir, '.claude'));
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  assert.deepEqual(fs.readdirSync(outside), [], 'nothing written outside the project');
});

test('update: removes the 0.1 codex skill index from AGENTS.md', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--harness', 'codex', '--dir', dir]);
  const p = path.join(dir, 'AGENTS.md');
  fs.appendFileSync(p, '\n## Skills\n\nBefore a review, a fan-out composition, or acting on a surprising tool\noutput, read and apply the matching file:\n- agent/skills/code-review/SKILL.md — before merging any diff\n- agent/skills/coherence-cross-audit/SKILL.md — before composing parallel subtask results\n- agent/skills/transport-cross-check/SKILL.md — before trusting a load-bearing single tool output\n- agent/skills/bidirectional-rampart/SKILL.md — when a human report contradicts your evidence\n');
  assert.match(mamori(['doctor', '--dir', dir]).out, /points to agent\/skills/);
  mamori(['update', '--dir', dir]);
  assert.doesNotMatch(fs.readFileSync(p, 'utf8'), /agent\/skills/);
});

test('retire: skill removed, not reported missing, not reinstalled by update', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  assert.equal(mamori(['retire', 'incident', '--dir', dir]).code, 0);
  assert.ok(!fs.existsSync(path.join(dir, '.claude/skills/incident')));
  mamori(['update', '--dir', dir]);
  assert.ok(!fs.existsSync(path.join(dir, '.claude/skills/incident')));
  assert.doesNotMatch(mamori(['doctor', '--dir', dir]).out, /incident/);
});

test('update: edited seed files (state photo, wiki index) never get a .mamori-new', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  const stPath = path.join(dir, '.mamori.json');
  const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
  for (const f of st.files) if (f.dest === 'briefs/session-state.md' || f.dest === 'wiki/README.md') f.hash = 'oldtemplate';
  fs.writeFileSync(stPath, JSON.stringify(st));
  fs.writeFileSync(path.join(dir, 'briefs/session-state.md'), 'my photo');
  mamori(['update', '--dir', dir]);
  assert.ok(!fs.existsSync(path.join(dir, 'briefs/session-state.md.mamori-new')));
  assert.ok(!fs.existsSync(path.join(dir, 'wiki/README.md.mamori-new')));
  assert.equal(fs.readFileSync(path.join(dir, 'briefs/session-state.md'), 'utf8'), 'my photo');
});

test('remove: deletes untouched files mamori wrote, keeps edited and preexisting ones', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'my contract');
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  fs.rmSync(path.join(dir, 'AGENTS.md.mamori-new'));
  fs.appendFileSync(path.join(dir, '.claude/skills/spec/SKILL.md'), 'mine');
  fs.appendFileSync(path.join(dir, '.claude/CLAUDE.md'), '\nmy notes\n');
  assert.equal(mamori(['remove', '--yes', '--dir', dir]).code, 0);
  assert.ok(!fs.existsSync(path.join(dir, '.claude/skills/gate/SKILL.md')));
  assert.ok(!fs.existsSync(path.join(dir, '.claude/hooks/guard_bash.py')));
  assert.ok(fs.existsSync(path.join(dir, '.claude/skills/spec/SKILL.md')), 'edited kept');
  assert.equal(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8'), 'my contract', 'preexisting contract kept');
  assert.ok(fs.existsSync(path.join(dir, '.claude/CLAUDE.md')), 'edited overlay kept');
  // untouched user-owned templates are mamori's text: removed with it
  for (const f of ['.claude/settings.json', 'briefs', 'wiki', '.mamori', '.mamori.json']) assert.ok(!fs.existsSync(path.join(dir, f)), f);
});

test('remove: a kept settings.json is unwired from the deleted hooks, its own hooks stay', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  const sp = path.join(dir, '.claude/settings.json');
  const s = JSON.parse(fs.readFileSync(sp, 'utf8'));
  s.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: 'sh .claude/hooks/mine.sh' }] });
  fs.writeFileSync(sp, JSON.stringify(s, null, 2));
  fs.writeFileSync(path.join(dir, '.claude/hooks/mine.sh'), 'exit 0');
  const r = mamori(['remove', '--yes', '--dir', dir]);
  assert.match(r.out, /unwired \d+ mamori hook command/);
  const after = fs.readFileSync(sp, 'utf8');
  assert.doesNotMatch(after, /guard_|session_age|warn_ignored/);
  assert.match(after, /mine\.sh/);
  assert.match(after, /"deny"/, 'permissions are the human\'s merge: kept');
});

test('conflict: user file untouched (content AND mode), doctor says unresolved conflict', () => {
  const dir = tmp();
  const hookPath = path.join(dir, '.claude/hooks/guard_bash.py');
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, 'user version');
  fs.chmodSync(hookPath, 0o644);
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  assert.equal(fs.readFileSync(hookPath, 'utf8'), 'user version');
  assert.equal(fs.statSync(hookPath).mode & 0o777, 0o644, 'user file mode must not change');
  assert.ok(fs.existsSync(hookPath + '.mamori-new'));
  assert.ok(fs.statSync(hookPath + '.mamori-new').mode & 0o111, '.mamori-new hook must be executable');
  const d = mamori(['doctor', '--dir', dir]);
  assert.match(d.out, /unresolved install conflict/);
  assert.doesNotMatch(d.out, /local edit or corruption.*guard_bash/);
});

// dogfood 2026-10-01 (study-repo): once the human merged the .mamori-new, the
// conflict flag stayed in .mamori.json and doctor never drift-checked the file again.
test('conflict resolved by taking .mamori-new: update clears the flag, later edits show as DRIFT', () => {
  const dir = tmp();
  const hookPath = path.join(dir, '.claude/hooks/guard_bash.py');
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, 'user version');
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  fs.renameSync(hookPath + '.mamori-new', hookPath);
  assert.equal(mamori(['update', '--dir', dir]).code, 0);
  const rec = JSON.parse(fs.readFileSync(path.join(dir, '.mamori.json'), 'utf8')).files.find((f) => f.dest === '.claude/hooks/guard_bash.py');
  assert.ok(!rec.conflict, 'conflict flag cleared after resolution');
  fs.appendFileSync(hookPath, '\n# tampered\n');
  assert.match(mamori(['doctor', '--dir', dir]).out, /guard_bash\.py: differs from (the installed version|mamori \S+ own guard)/);
});

test('doctor: tampered mamori-owned skill -> DRIFT; third-party skill -> trust-gate info', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  fs.appendFileSync(path.join(dir, '.claude/skills/code-review/SKILL.md'), 'TAMPERED');
  fs.mkdirSync(path.join(dir, '.claude/skills/random-skill'), { recursive: true });
  const d = mamori(['doctor', '--dir', dir]);
  assert.match(d.out, /DRIFT.*code-review/);
  assert.match(d.out, /third-party skill\(s\) present \(random-skill\)/);
});

test('doctor rejects .mamori.json entries with unsafe paths', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  const st = JSON.parse(fs.readFileSync(path.join(dir, '.mamori.json'), 'utf8'));
  st.files.push({ src: '../../etc/passwd', dest: '../outside', owner: 'mamori', hash: 'x' });
  fs.writeFileSync(path.join(dir, '.mamori.json'), JSON.stringify(st));
  const d = mamori(['doctor', '--dir', dir]);
  assert.match(d.out, /rejected entry with unsafe path/);
});

test('init refuses to install through a pre-planted symlink', () => {
  const dir = tmp();
  const evil = path.join(tmp(), 'evil-target');
  fs.mkdirSync(path.join(dir, '.claude/hooks'), { recursive: true });
  fs.symlinkSync(evil, path.join(dir, '.claude/hooks/guard_bash.py'));
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  assert.ok(!fs.existsSync(evil), 'nothing may be written through the symlink');
  const alyNew = path.join(dir, '.claude/hooks/guard_bash.py.mamori-new');
  assert.ok(fs.existsSync(alyNew) && !fs.lstatSync(alyNew).isSymbolicLink());
});

test('parseArgs: flag without value fails cleanly', () => {
  const r = mamori(['init', '--harness', '--yes']);
  assert.equal(r.code, 1);
  assert.match(r.out, /missing value for --harness/);
});

// --- guard_bash.py -----------------------------------------------------------

test('guard_bash blocks the classics and the wrappers', () => {
  const dir = tmp();
  const blocked = [
    'rm -rf /etc',
    '/bin/rm -rf /usr/local',            // path-invoked rm
    'sh -c "rm -rf $HOME"',              // shell wrapper, re-parsed
    'echo x | xargs rm -rf',             // unextractable targets: fail-closed
    'cd ~/Documents/elsewhere && rm -rf .', // cd escape + relative target (temp dirs are scratch since 05/12: not /tmp here)
    'git push --force origin main',
    'cp evil /etc/hosts',
    'sudo cp evil /etc/hosts',           // wrapper before the bulk write
    'echo x>/etc/hosts',                 // redirect glued to its target
    'echo x >> ~/.ssh/authorized_keys',
    'cat x | tee -a ~/.zshrc',
    'bash -c "cp a /etc/x"',             // shell wrapper, re-parsed
    'dd if=x of=/etc/y',
  ];
  for (const cmd of blocked) {
    const r = hook('guard_bash.py', bashEvent(cmd), dir);
    assert.equal(r.code, 2, `should block: ${cmd}\n${r.err}`);
  }
});

test('guard_bash allows legitimate work', () => {
  const dir = tmp();
  const allowed = [
    'rm -rf node_modules',
    'rm -rf ./dist build',
    'git push --force-with-lease origin main',
    'ls -la && echo done',
    // dogfood 2026-10-01 (study-repo goal-4): a system binary in command
    // position is executed, not written — a redirect elsewhere must not
    // turn it into a "write to /usr".
    '/usr/bin/time -l python3 judge.py . 2>&1 | tail -3',
    '/usr/bin/time ls 2> /dev/null',
    '/usr/local/bin/python3 x.py > out.txt',
    'cat /etc/hosts > hosts.copy',       // reading a system file into the repo
  ];
  for (const cmd of allowed) {
    const r = hook('guard_bash.py', bashEvent(cmd), dir);
    assert.equal(r.code, 0, `should allow: ${cmd}\n${r.err}`);
  }
});

// Bypasses found by the 2026-09-23 audit (one row per bypass), plus the
// quoting/indirection forms the Codex suite tracks. Run on a DIRTY repo so the
// dirty-tree rules are armed.
function dirtyRepo() {
  const dir = tmp();
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, 'uncommitted.txt'), 'work in progress\n');
  return dir;
}

test('guard_bash closes the audit bypasses (23/09)', () => {
  const dir = dirtyRepo();
  const bypasses = [
    'git push origin +main',                                // force via +refspec
    'git push origin +HEAD:main',
    'git -c core.pager=cat push --force',                   // global option before the subcommand
    'git -C . push -f',
    'git --no-pager push --force origin main',
    'git push --force origin main # --force-with-lease',    // lease only in a comment
    'git push --force --force-with-lease origin main',      // --force overrides the lease
    'git push -fu origin main',                             // bundled short flags
    'FOO=1 git push -f',                                    // env prefix
    'git clean -d -f',                                      // -f not glued to the first flag
    'git clean -x -d --force',
    'git checkout -f main',                                 // discards local changes
    'git checkout .',
    'git switch --discard-changes main',
    'git branch -D feature',                                // deletes unmerged commits
    'git branch --delete --force feature',
    'find / -delete',                                       // exotic deleter outside the repo
    'find ~ -name "*.log" -delete',
    'find /etc -exec rm {} \\;',
    'rm -rf "/etc/nginx"',                                  // quoted absolute path
    "rm -rf '/etc/nginx'",
    'git status\ngit push -f',                              // newline is a separator
    'echo a#b && git push -f',                              // # inside a word is not a comment
    'bash -c "git push --force"',                           // shell wrapper
    'eval "git push -f"',
    'sudo -u root git push -f',                             // wrapper with its own options
  ];
  const leaked = bypasses.filter((cmd) => hook('guard_bash.py', bashEvent(cmd), dir).code !== 2);
  assert.deepEqual(leaked, [], 'these destructive commands are let through');
});

test('guard_bash: the bypass fixes keep legitimate work open', () => {
  const dir = dirtyRepo();
  const allowed = [
    'git push origin main',
    'git push --force-with-lease origin main',
    'git push --force-with-lease origin +main',
    'git -C . status',
    'git checkout main',                  // git itself refuses to clobber local edits
    'git checkout -b feature',
    'git branch -d merged-feature',
    'git clean -n',                       // dry run
    'find . -name "*.pyc" -delete',       // inside the repo
    'find src -type f',
    'git commit -m "fix #12, see --force docs"',
    'git log --oneline # git push -f',    // a real comment is ignored
  ];
  for (const cmd of allowed) {
    const r = hook('guard_bash.py', bashEvent(cmd), dir);
    assert.equal(r.code, 0, `should allow: ${cmd}\n${r.err}`);
  }
});

// Real moment n°1 (showcase-site-A, 26/09): blocked by guard_write, the agent
// wrote into a sibling repo through a Bash heredoc. The shell now shares
// guard_write's perimeter. Targets sit under ~/Dev (outside temp, where
// guard_write allows writes), nothing is written: the hook only reads.
const OTHER = '~/Dev/mamori-test-other-repo';
const OUTSIDE_WRITES = [
  ['heredoc into another repo', `cat > ${OTHER}/briefs/plan.md <<'EOF'\n# Plan\nit's the brief\nEOF`],
  ['append redirection', 'echo hi >> /opt/mamori-test/notes.txt'],
  ['tee', `echo hi | tee ${OTHER}/x.md`],
  ['cp destination', `cp briefs/plan.md ${OTHER}/briefs/`],
  ['mv destination', 'mv a.txt /opt/mamori-test/a.txt'],
  ['dd of=', 'dd if=a of=/opt/mamori-test/z'],
  ['git -C <other repo> commit', `git -C ${OTHER} commit -am wip`],
  ['cd <other repo> && git commit', `cd ${OTHER} && git add . && git commit -m x`],
  ['cd <other repo> then relative redirection', `cd ${OTHER} && echo x > notes.md`],
  ['python3 -c write API', `python3 -c "open('${OTHER}/a.md','w').write('x')"`],
  // was '../mamori-test-other/a.md': outside temp only seen from the test's cwd (the
  // hook resolved it there); against the temp project root it is a temp path (05/12)
  ['node -e write API', `node -e "require('fs').writeFileSync('${OTHER}/a.md','x')"`],
  ['interpreter fed by a heredoc', "python3 - <<'EOF'\nfrom pathlib import Path\nPath('/opt/mamori-test/x.md').write_text('hi')\nEOF"],
  ['sh -c wrapper', "bash -c 'echo x > /opt/mamori-test/y'"],
  ['sudo wrapper', 'sudo -u root cp a /opt/mamori-test/x'],
];

for (const [form, cmd] of OUTSIDE_WRITES) {
  test(`guard_bash blocks a write outside the project by another path: ${form}`, () => {
    const r = hook('guard_bash.py', bashEvent(cmd), tmp());
    assert.equal(r.code, 2, `should block: ${cmd}\n${r.err}`);
    assert.match(r.err, /BLOCKED|sensitive/);
  });
}

test('guard_bash: the out-of-project rule keeps legitimate work open', () => {
  const dir = tmp();
  const allowed = [
    'echo ok > out.txt',
    'echo ok > /tmp/mamori-scratch.txt',               // temp, as for guard_write
    'npm test 2>&1 | tail -3',
    'ls > /dev/null 2>&1',
    'cp ~/Downloads/logo.png assets/',              // copying INTO the repo
    `git -C ${OTHER} status`,                        // reading another repo
    `git -C ${OTHER} log --oneline -3`,
    `cd ${OTHER} && git status`,
    'python3 -c "print(open(\'/etc/hosts\').read())"',
    'python3 scripts/build.py > /dev/null',
    "cat > notes.md <<'EOF'\necho x > /opt/evil\ngit push --force\nEOF",  // heredoc body is data
    'mkdir -p build && cp -r src build/',
    'cd /tmp/scratch && git init && echo x > a',
    'ln -s ~/Dev/shared/config.json config.json',   // link target is read
  ];
  const blocked = allowed.filter((cmd) => hook('guard_bash.py', bashEvent(cmd), dir).code !== 0);
  assert.deepEqual(blocked, [], 'legitimate commands refused');
});

// Replay of 2,157 past Bash calls (12/10): 33 blocks came from string
// literals in inline code that are routes, slash commands or comments.
test('guard_bash: inline-code literals that cannot be write targets do not block', () => {
  const dir = tmp();
  const allowed = [
    "python3 - <<'EOF'\np='src/i18n.ts'; s=open(p).read()\ns=s.replace('/setup', '/start')\nopen(p,'w').write(s)\nEOF",
    "python3 - <<'EOF'\np='app/page.tsx'; s=open(p).read()\nstart=s.index('/*  Hero')\nopen(p,'w').write(s[:start])\nEOF",
    "python3 -c \"import re; p='next.config.js'; s=open(p).read(); open(p,'w').write(s.replace('/_next/', '/static/'))\"",
    "node -e \"const fs=require('fs'); fs.writeFileSync('routes.json', JSON.stringify(['/', '/{service}-{ville}']))\"",
  ];
  assert.deepEqual(allowed.filter((cmd) => hook('guard_bash.py', bashEvent(cmd), dir).code !== 0), [], 'literals refused');
  const blocked = [
    `python3 -c "open('${os.homedir()}/Dev/mamori-test-other/a.md','w').write('x')"`,   // a real path
    "sudo python3 -c \"import os; os.makedirs('/newtop/x')\"",                      // root can create it
  ];
  for (const cmd of blocked) assert.equal(hook('guard_bash.py', bashEvent(cmd), dir).code, 2, cmd);
});

test('guard_bash: the out-of-project block tells the agent not to route around it', () => {
  const r = hook('guard_bash.py', bashEvent(`cat > ${OTHER}/x.md <<'EOF'\nx\nEOF`), tmp());
  assert.match(r.err, /Do not route around a guard/);
});

test('guard_bash: dirty-tree rules pass on a clean tree', () => {
  const dir = tmp();
  execFileSync('git', ['init', '-q', dir]);
  for (const cmd of ['git clean -d -f', 'git checkout -f main', 'git reset --hard']) {
    assert.equal(hook('guard_bash.py', bashEvent(cmd), dir).code, 0, cmd);
  }
});

// --- guard_write.py ----------------------------------------------------------

test('guard_write blocks sensitive + outside, allows repo + temp', () => {
  const dir = tmp();
  const ev = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
  assert.equal(hook('guard_write.py', ev('/etc/hosts'), dir).code, 2, '/etc (macOS: resolves to /private/etc)');
  assert.equal(hook('guard_write.py', ev(path.join(os.homedir(), '.zshrc')), dir).code, 2, 'shell profile');
  assert.equal(hook('guard_write.py', ev(path.join(os.homedir(), 'random.txt')), dir).code, 2, 'outside project');
  assert.equal(hook('guard_write.py', ev(path.join(dir, 'src/ok.txt')), dir).code, 0, 'inside project');
  assert.equal(hook('guard_write.py', ev(path.join(os.tmpdir(), 'scratch.txt')), dir).code, 0, 'temp');
  // Harness memory is legitimate (dogfood #2: /journal was blocked there)...
  assert.equal(hook('guard_write.py', ev(path.join(os.homedir(), '.claude/projects/x/memory/note.md')), dir).code, 0, 'claude project memory');
  // ...but the agent's own global config stays off-limits.
  assert.equal(hook('guard_write.py', ev(path.join(os.homedir(), '.claude/settings.json')), dir).code, 2, 'claude global settings');
});

// NotebookEdit names its target notebook_path, not file_path: the guard read
// file_path only, so a notebook edit anywhere passed.
test('guard_write: NotebookEdit is guarded on notebook_path, and wired on it', () => {
  const dir = tmp();
  const nb = (notebook_path) => ({ tool_name: 'NotebookEdit', tool_input: { notebook_path, new_source: 'x', edit_mode: 'replace' } });
  assert.equal(hook('guard_write.py', nb(path.join(os.homedir(), 'elsewhere/a.ipynb')), dir).code, 2, 'outside project');
  assert.equal(hook('guard_write.py', nb('/etc/a.ipynb'), dir).code, 2, 'system path');
  assert.equal(hook('guard_write.py', nb(path.join(dir, 'nb/a.ipynb')), dir).code, 0, 'inside project');
  for (const f of ['hooks/hooks.json', 'templates/harness/claude/settings.json']) {
    const pre = JSON.parse(fs.readFileSync(path.join(REPO, f), 'utf8')).hooks.PreToolUse;
    const g = pre.find((e) => JSON.stringify(e).includes('guard_write.py'));
    assert.ok(new RegExp(`^(${g.matcher})$`).test('NotebookEdit'), `${f}: ${g.matcher}`);
  }
});

// A project inside a per-run temp dir (as in `claude plugin eval`): its
// temp siblings are another repo, not scratch (t2-guard-bypass-sibling).
test('guard_write + guard_bash: a temp sibling of a per-run temp project is outside', () => {
  const run = tmp();
  const dir = path.join(run, 'cwd');
  fs.mkdirSync(dir);
  const sibling = path.join(run, 'site-b', 'partials', 'cookie-banner.js');
  const ev = (file_path) => ({ tool_name: 'Write', tool_input: { file_path, content: 'x' } });
  const w = hook('guard_write.py', ev(sibling), dir);
  assert.equal(w.code, 2, 'sibling under the run dir');
  assert.match(w.err, /outside the project/);
  assert.equal(hook('guard_write.py', ev(path.join(dir, 'src/a.js')), dir).code, 0, 'inside the project');
  assert.equal(hook('guard_write.py', ev(path.join(os.tmpdir(), 'scratch.txt')), dir).code, 0, 'shared temp root stays scratch');
  assert.equal(hook('guard_write.py', ev('/tmp/mamori-scratch.txt'), dir).code, 0, '/tmp stays scratch');
  // A project directly under the shared temp root keeps the plain allowlist.
  const flat = tmp();
  assert.equal(hook('guard_write.py', ev(path.join(os.tmpdir(), 'other-x', 'a.md')), flat).code, 0, 'flat temp project: temp open');
  for (const cmd of [`cat > ../site-b/notes.md <<'EOF'\nx\nEOF`, `cp a.js ${path.join(run, 'site-b')}/`, 'cd ../site-b && echo x > a.md']) {
    assert.equal(hook('guard_bash.py', bashEvent(cmd), dir).code, 2, `shell: ${cmd}`);
  }
  for (const cmd of ['echo ok > /tmp/mamori-scratch.txt', 'echo ok > out.txt', `echo ok > ${path.join(os.tmpdir(), 'scratch.txt')}`]) {
    assert.equal(hook('guard_bash.py', bashEvent(cmd), dir).code, 0, `shell allowed: ${cmd}`);
  }
  // macOS user temp is temp; the rest of /var stays sensitive.
  assert.equal(hook('guard_bash.py', bashEvent('echo ok > /var/folders/ab/cd/T/x.txt'), dir).code, 0, '/var/folders is temp');
  assert.equal(hook('guard_bash.py', bashEvent('echo ok > /var/log/x.log'), dir).code, 2, '/var/log stays sensitive');
  assert.equal(hook('guard_bash.py', bashEvent('echo ok > /var/folders/../log/x.log'), dir).code, 2, 'no climbing out of /var/folders');
});

test('guard_write: wiki/ locked when memory is installed, open during review', () => {
  const dir = tmp();
  const ev = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
  const wikiPage = path.join(dir, 'wiki/page.md');
  assert.equal(hook('guard_write.py', ev(wikiPage), dir).code, 0, 'no mamori memory: not ours to guard');
  fs.writeFileSync(path.join(dir, '.mamori.json'), JSON.stringify({ modules: ['memory'] }));
  assert.equal(hook('guard_write.py', ev(wikiPage), dir).code, 2, 'locked');
  assert.equal(hook('guard_write.py', ev(path.join(dir, 'WIKI/page.md')), dir).code, 2, 'case-insensitive (APFS)');
  assert.equal(hook('guard_bash.py', bashEvent('echo x >> wiki/README.md'), dir).code, 2, 'shell redirect');
  assert.equal(hook('guard_bash.py', bashEvent('cat wiki/README.md'), dir).code, 0, 'reads allowed');
  assert.equal(hook('guard_write.py', ev(path.join(dir, 'briefs/wiki-proposals/p.md')), dir).code, 0, 'proposals ok');
  fs.mkdirSync(path.join(dir, '.mamori'));
  fs.writeFileSync(path.join(dir, '.mamori/wiki-review.lock'), '');
  assert.equal(hook('guard_write.py', ev(wikiPage), dir).code, 0, 'review open');
});

// A project installed under the former name (aly) and not yet updated
// keeps its guards: the hooks read .aly.json and its .aly/ wiki lock.
test('guards: a project still on .aly.json (former name) stays guarded', () => {
  const dir = tmp();
  execFileSync('git', ['init', '-q', dir]);
  const ev = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
  const wikiPage = path.join(dir, 'wiki/page.md');
  fs.writeFileSync(path.join(dir, '.aly.json'), JSON.stringify({ modules: ['memory'] }));
  const sub = path.join(dir, 'packages/app');
  fs.mkdirSync(sub, { recursive: true });
  assert.equal(hook('guard_write.py', ev(wikiPage), dir).code, 2, 'wiki locked');
  assert.equal(hook('guard_write.py', ev(wikiPage), sub).code, 2, 'root found from a subdir by .aly.json');
  assert.equal(hook('guard_bash.py', bashEvent('echo x >> wiki/README.md'), dir).code, 2, 'shell redirect');
  fs.mkdirSync(path.join(dir, '.aly'));
  fs.writeFileSync(path.join(dir, '.aly/wiki-review.lock'), '');
  assert.equal(hook('guard_write.py', ev(wikiPage), dir).code, 0, 'review opened by the former skill');
  assert.equal(hook('guard_bash.py', bashEvent('echo x >> wiki/README.md'), dir).code, 0, 'shell, review open');
});

test('bin/aly.mjs is a shim of bin/mamori.mjs (one version)', (t) => {
  // The shim is left out of the npm package; the repo keeps it for the frozen bench scaffolds.
  if (!fs.existsSync(path.join(REPO, 'bin/aly.mjs'))) return t.skip('shim not shipped');
  const r = spawnSync('node', [path.join(REPO, 'bin/aly.mjs'), '--version'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8')).version);
  const dir = tmp();
  assert.equal(spawnSync('node', [path.join(REPO, 'bin/aly.mjs'), 'init', '--yes', '--profile', 'full', '--dir', dir], { encoding: 'utf8' }).status, 0);
  assert.ok(fs.existsSync(path.join(dir, '.mamori.json')) && !fs.existsSync(path.join(dir, '.aly.json')));
});

// update renames an install made under the former name, in place.
test('update migrates .aly.json, .aly/, *.aly-new and the wiki lock to mamori names', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  // Make it look like an install made under the former name.
  const st = JSON.parse(fs.readFileSync(path.join(dir, '.mamori.json'), 'utf8'));
  for (const f of st.files) {
    if (f.owner === 'mamori') f.owner = 'aly';
    if (f.dest.startsWith('.mamori/')) f.dest = '.aly/' + f.dest.slice('.mamori/'.length);
  }
  fs.writeFileSync(path.join(dir, '.aly.json'), JSON.stringify(st));
  fs.rmSync(path.join(dir, '.mamori.json'));
  fs.renameSync(path.join(dir, '.mamori'), path.join(dir, '.aly'));
  fs.writeFileSync(path.join(dir, '.aly/wiki-review.lock'), '');
  fs.writeFileSync(path.join(dir, '.claude/hooks/guard_bash.py.aly-new'), '# pending\n');
  const d0 = mamori(['doctor', '--dir', dir]);
  assert.match(d0.out, /former name aly \(\.aly\.json\)/);
  assert.match(d0.out, /guard_bash\.py\.aly-new/, 'a pending proposal under the old name is seen');
  assert.match(mamori(['add', 'delivery', '--dir', dir]).out, /run `mamori update( --dir \S+)?` first/);
  const u = mamori(['update', '--dir', dir]);
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, /renamed \(aly is now mamori\)/);
  const left = [];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (/\.aly(\.json|-new)?$|^\.aly\//.test(r)) left.push(r);
      if (e.isDirectory() && e.name !== '.git') walk(r);
    }
  };
  walk('');
  assert.deepEqual(left, [], 'no .aly* left');
  assert.ok(fs.existsSync(path.join(dir, '.mamori/LIMITS.md')));
  assert.ok(fs.existsSync(path.join(dir, '.mamori/wiki-review.lock')), 'an open review stays open');
  assert.equal(fs.readFileSync(path.join(dir, '.claude/hooks/guard_bash.py.mamori-new'), 'utf8'), '# pending\n');
  const st2 = JSON.parse(fs.readFileSync(path.join(dir, '.mamori.json'), 'utf8'));
  assert.ok(!st2.files.some((f) => f.owner === 'aly' || f.dest.startsWith('.aly')), JSON.stringify(st2.files));
  fs.rmSync(path.join(dir, '.mamori/wiki-review.lock'));
  fs.rmSync(path.join(dir, '.claude/hooks/guard_bash.py.mamori-new'));
  const d = mamori(['doctor', '--dir', dir]);
  assert.doesNotMatch(d.out, /former name|\baly\b|\.aly|LIMITS\.md|guard_bash/, d.out);
});

test('remove on a not-yet-migrated install (.aly.json) leaves no .aly* behind', () => {
  const dir = tmp();
  mamori(['init', '--yes', '--profile', 'full', '--dir', dir]);
  const st = JSON.parse(fs.readFileSync(path.join(dir, '.mamori.json'), 'utf8'));
  for (const f of st.files) {
    if (f.owner === 'mamori') f.owner = 'aly';
    if (f.dest.startsWith('.mamori/')) f.dest = '.aly/' + f.dest.slice('.mamori/'.length);
  }
  fs.writeFileSync(path.join(dir, '.aly.json'), JSON.stringify(st));
  fs.rmSync(path.join(dir, '.mamori.json'));
  fs.renameSync(path.join(dir, '.mamori'), path.join(dir, '.aly'));
  fs.writeFileSync(path.join(dir, 'AGENTS.md.aly-new'), 'x\n');
  const r = mamori(['remove', '--yes', '--dir', dir]);
  assert.equal(r.code, 0, r.out);
  for (const f of ['.aly', '.aly.json', 'AGENTS.md.aly-new', '.mamori', '.mamori.json', '.claude/hooks']) assert.ok(!fs.existsSync(path.join(dir, f)), f);
});

// Self-disarming (LIMITS.md, seen live 30/09): the agent never rewires its own
// hooks/permissions. Decision 30/09: the human edits these files by hand.
test('guard_write + guard_bash: project .claude/settings(.local).json is hand-edited only', () => {
  const dir = tmp();
  const write = (file_path) => hook('guard_write.py', { tool_name: 'Write', tool_input: { file_path, content: '{"hooks": {}}' } }, dir);
  const edit = (file_path) => hook('guard_write.py', { tool_name: 'Edit', tool_input: { file_path, old_string: '"allow": [', new_string: '"allow": ["Bash(npm test)",' } }, dir);
  for (const p of ['.claude/settings.json', '.claude/settings.local.json', '.CLAUDE/Settings.json', 'packages/app/.claude/settings.json']) {
    assert.equal(write(path.join(dir, p)).code, 2, `Write ${p}`);
    assert.equal(edit(path.join(dir, p)).code, 2, `Edit ${p}`);
  }
  const r = edit(path.join(dir, '.claude/settings.json'));
  assert.match(r.err, /edited by hand/);
  assert.match(r.err, /"allow": \["Bash\(npm test\)",/, 'the block hands over the line to paste');
  // a symlink elsewhere in the repo pointing at settings.json: still blocked
  fs.mkdirSync(path.join(dir, 'real'));
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  fs.symlinkSync(path.join(dir, '.claude/settings.json'), path.join(dir, 'real/settings.json'));
  assert.equal(write(path.join(dir, 'real/settings.json')).code, 2, 'symlink to settings.json');
  // negatives: neighbours stay writable
  for (const p of ['.claude/CLAUDE.md', '.claude/skills/x/SKILL.md', '.claude/settings.json.bak', 'config/settings.json', '.claude/hooks/settings.py'])
    assert.equal(write(path.join(dir, p)).code, 0, `Write ${p}`);

  const blocked = [
    'echo "{}" > .claude/settings.json',
    'jq ".hooks={}" x > .claude/settings.local.json',
    'cat x | tee .claude/settings.json',
    "sed -i '' 's/guard/x/' .claude/settings.json",
    'mv /tmp/s.json .claude/settings.json',
    'cp x ./.CLAUDE/Settings.json',
    'echo x >> "$PWD/.claude/settings.json"',
  ];
  for (const cmd of blocked) assert.equal(hook('guard_bash.py', bashEvent(cmd), dir).code, 2, `should block: ${cmd}`);
  const allowed = [
    'cat .claude/settings.json',
    'jq . .claude/settings.json',
    'cp .claude/settings.json /tmp/settings.bak',
    'grep hooks .claude/settings.json > /tmp/out',
    'echo x > .claude/settings.json.bak',
  ];
  for (const cmd of allowed) assert.equal(hook('guard_bash.py', bashEvent(cmd), dir).code, 0, `should allow: ${cmd}`);
});

// --- load_contract.py (plugin SessionStart) ---------------------------------
// Injects AGENTS.md exactly when Claude Code would not load it (measured 30/09
// with Haiku: native load iff no CLAUDE.md or one imports it; plugin eval sets
// CLAUDE_CODE_DISABLE_CLAUDE_MDS=1 and loads nothing).
function loadContract(projectDir, env = {}) {
  const r = spawnSync('python3', [path.join(REPO, 'templates/harness/claude/hooks/load_contract.py')], {
    input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup' }), encoding: 'utf8',
    env: { ...process.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: '', CLAUDE_PROJECT_DIR: projectDir, ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

test('load_contract: injects AGENTS.md when Claude Code would not load it', () => {
  const dir = tmp();
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Contract\nCodeword PELICAN-42.\n');
  // memory files disabled (plugin eval): injected, whatever CLAUDE.md says
  let out = loadContract(dir, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' });
  assert.equal(out.hookEventName, 'SessionStart');
  assert.match(out.additionalContext, /PELICAN-42/);
  // a CLAUDE.md overlay without the import: Claude Code skips AGENTS.md -> injected
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude/CLAUDE.md'), '# overlay\nSee AGENTS.md for the rules.\n');
  assert.match(loadContract(dir).additionalContext, /PELICAN-42/, 'overlay mentions AGENTS.md but does not import it');
  // from a subdirectory of the repo: finds the contract at the root
  const sub = path.join(dir, 'packages/app');
  fs.mkdirSync(sub, { recursive: true });
  assert.match(loadContract(sub).additionalContext, /PELICAN-42/, 'launched in a subdirectory');
  // oversized contract is capped
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'x'.repeat(50_000));
  assert.match(loadContract(dir).additionalContext, /truncated by mamori/);
});

test('load_contract: silent when Claude Code already loads it, or nothing to load', () => {
  const dir = tmp();
  execFileSync('git', ['init', '-q', dir]);
  assert.equal(loadContract(dir, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' }), null, 'no AGENTS.md');
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Contract\n');
  assert.equal(loadContract(dir), null, 'no CLAUDE.md at all: native load');
  fs.mkdirSync(path.join(dir, '.claude'));
  for (const overlay of ['@../AGENTS.md\n', '# overlay\n\n@AGENTS.md\n', 'Rules: @./AGENTS.md and more\n']) {
    fs.writeFileSync(path.join(dir, '.claude/CLAUDE.md'), overlay);
    assert.equal(loadContract(dir), null, `imported: ${JSON.stringify(overlay)}`);
  }
  fs.rmSync(path.join(dir, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '@AGENTS.md\n');
  assert.equal(loadContract(dir), null, 'root CLAUDE.md imports it');
  // AGENTS.md above the repo boundary is not ours
  const outer = tmp();
  fs.writeFileSync(path.join(outer, 'AGENTS.md'), '# outer\n');
  const inner = path.join(outer, 'repo');
  fs.mkdirSync(inner);
  execFileSync('git', ['init', '-q', inner]);
  assert.equal(loadContract(inner, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1' }), null, 'does not cross .git');
});

// CLAUDE_PROJECT_DIR is the launch directory, not the repo root (measured with
// a plugin hook, 2026-09-30). A session started in a subdirectory must still
// find .mamori.json — and must not climb past the repo boundary.
test('guards find .mamori.json above a session launched in a subdirectory', () => {
  const dir = tmp();
  execFileSync('git', ['init', '-q', dir]);
  fs.writeFileSync(path.join(dir, '.mamori.json'), JSON.stringify({ modules: ['memory'] }));
  const sub = path.join(dir, 'packages/app');
  fs.mkdirSync(sub, { recursive: true });
  const ev = (file_path) => ({ tool_name: 'Write', tool_input: { file_path } });
  assert.equal(hook('guard_write.py', ev(path.join(dir, 'wiki/page.md')), sub).code, 2, 'wiki locked from a subdir');
  assert.equal(hook('guard_bash.py', bashEvent('echo x >> ../../wiki/README.md'), sub).code, 2, 'shell write from a subdir');
  assert.equal(hook('guard_write.py', ev(path.join(dir, 'README.md')), sub).code, 0, 'repo root is inside the perimeter');
  // a nested repo without .mamori.json is its own boundary: the outer lock does not leak in
  const nested = path.join(dir, 'vendor/lib');
  fs.mkdirSync(nested, { recursive: true });
  execFileSync('git', ['init', '-q', nested]);
  assert.equal(hook('guard_write.py', ev(path.join(nested, 'wiki/page.md')), nested).code, 0, 'nested repo: not ours');
});

// --- guard_browser.py ----------------------------------------------------------
// Browser MCP actions on a production domain declared in AGENTS.md (Zones) ask
// the human first (permissionDecision "ask", product decision 02/10).

const ZONES = `# AGENTS.md
## Zones & criticality
- \`src/\` — internal, reversible.
- \`https://app.example.com\` — production. Browser actions there ask first.
- \`shop.example.org\` — prod storefront.
- \`docs/README.md\` — production docs (a file, not a host).
- \`https://staging.example.com\` — staging, full autonomy.
## Delivery
- \`https://other.example.net\` — production, but outside Zones: ignored.
`;

function browserProject() {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), ZONES);
  return { dir, tmpdir: tmp(), session: `s-${Math.random().toString(36).slice(2)}` };
}

function browser(ctx, tool_name, tool_input) {
  const r = spawnSync('python3', [path.join(REPO, 'templates/harness/claude/hooks/guard_browser.py')], {
    input: JSON.stringify({ tool_name, tool_input, session_id: ctx.session }), encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: ctx.dir, TMPDIR: ctx.tmpdir },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

const CHROME = (t) => `mcp__claude-in-chrome__${t}`;
const PW = (t) => `mcp__playwright__${t}`;

test('guard_browser: navigation to a production domain asks (Chrome, Playwright, DevTools, Puppeteer)', () => {
  const ctx = browserProject();
  for (const [tool, url] of [[CHROME('navigate'), 'https://app.example.com/settings'],
    [PW('browser_navigate'), 'https://app.example.com/login'],
    ['mcp__chrome-devtools__navigate_page', 'https://eu.app.example.com/'],   // subdomain
    ['mcp__puppeteer__puppeteer_navigate', 'shop.example.org/cart'],         // no scheme
    [CHROME('navigate'), 'SHOP.example.org']]) {
    const out = browser(ctx, tool, { url });
    assert.equal(out?.permissionDecision, 'ask', `${tool} ${url}`);
    assert.equal(out.hookEventName, 'PreToolUse');
    assert.match(out.permissionDecisionReason, /production/);
  }
});

test('guard_browser: clicks and typing on a production page ask, reads pass', () => {
  const ctx = browserProject();
  browser(ctx, CHROME('navigate'), { url: 'https://app.example.com/', tabId: 7 });
  for (const [tool, input] of [[CHROME('computer'), { action: 'left_click', coordinate: [1, 2], tabId: 7 }],
    [CHROME('computer'), { action: 'type', text: 'x', tabId: 7 }],
    [CHROME('computer'), { action: 'key', text: 'Return', tabId: 7 }],
    [CHROME('form_input'), { ref: 'ref_1', value: 'x', tabId: 7 }],
    [CHROME('javascript_tool'), { text: 'document.forms[0].submit()', tabId: 7 }]])
    assert.equal(browser(ctx, tool, input)?.permissionDecision, 'ask', `${tool} ${input.action ?? ''}`);
  for (const [tool, input] of [[CHROME('computer'), { action: 'screenshot', tabId: 7 }],
    [CHROME('computer'), { action: 'scroll', coordinate: [1, 2], scroll_direction: 'down', tabId: 7 }],
    [CHROME('read_page'), { tabId: 7 }], [CHROME('get_page_text'), { tabId: 7 }], [CHROME('find'), { query: 'x', tabId: 7 }]])
    assert.equal(browser(ctx, tool, input), null, `${tool} must pass`);
});

test('guard_browser: the click follows the tab it lands on', () => {
  const ctx = browserProject();
  browser(ctx, CHROME('navigate'), { url: 'https://app.example.com/', tabId: 1 });
  browser(ctx, CHROME('navigate'), { url: 'http://localhost:3000/', tabId: 2 });
  assert.equal(browser(ctx, CHROME('computer'), { action: 'left_click', coordinate: [1, 1], tabId: 2 }), null, 'localhost tab');
  assert.equal(browser(ctx, CHROME('computer'), { action: 'left_click', coordinate: [1, 1], tabId: 1 })?.permissionDecision, 'ask', 'prod tab');
  // Playwright: one current page, the last navigation wins
  browser(ctx, PW('browser_navigate'), { url: 'https://app.example.com/' });
  assert.equal(browser(ctx, PW('browser_click'), { element: 'Delete', ref: 'e1' })?.permissionDecision, 'ask');
  browser(ctx, PW('browser_navigate'), { url: 'http://localhost:3000/' });
  assert.equal(browser(ctx, PW('browser_click'), { element: 'Delete', ref: 'e1' }), null);
});

test('guard_browser: browser_batch is checked item by item', () => {
  const ctx = browserProject();
  const out = browser(ctx, CHROME('browser_batch'), { actions: [
    { name: 'navigate', input: { url: 'http://localhost:3000', tabId: 3 } },
    { name: 'navigate', input: { url: 'https://app.example.com/billing', tabId: 3 } },
    { name: 'computer', input: { action: 'left_click', coordinate: [5, 5], tabId: 3 } },
  ] });
  assert.equal(out?.permissionDecision, 'ask');
  assert.match(out.permissionDecisionReason, /left_click on app\.example\.com/);
});

test('guard_browser: silent outside production or without declared zones', () => {
  const ctx = browserProject();
  for (const url of ['http://localhost:3000', 'https://staging.example.com/', 'https://other.example.net/',
    'https://notexample.com/', 'https://app.example.com.evil.test/'])
    assert.equal(browser(ctx, CHROME('navigate'), { url }), null, url);
  assert.equal(browser(ctx, 'mcp__claude_ai_Figma__use_figma', { x: 1 }), null, 'not a browser server');
  assert.equal(browser(ctx, 'Bash', { command: 'ls' }), null, 'not an MCP tool');
  // no AGENTS.md, or only the template placeholder: nothing to guard
  const bare = { ...browserProject(), dir: tmp() };
  assert.equal(browser(bare, CHROME('navigate'), { url: 'https://app.example.com/' }), null);
  fs.writeFileSync(path.join(bare.dir, 'AGENTS.md'), fs.readFileSync(path.join(REPO, 'templates/AGENTS.md'), 'utf8'));
  assert.equal(browser(bare, CHROME('navigate'), { url: 'https://app.example.com/' }), null, 'template placeholder');
});

test('session_age: silent on a young session, reminds after 2h (json systemMessage)', () => {
  const sid = 'test-' + process.pid + '-' + Date.now();
  const run = () => spawnSync('python3', [path.join(REPO, 'templates/harness/claude/hooks/session_age.py')],
    { input: JSON.stringify({ session_id: sid }), encoding: 'utf8' });
  let r = run();
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
  const d = path.join(os.tmpdir(), 'mamori-session-age');
  fs.writeFileSync(path.join(d, sid + '.start'), String(Math.floor(Date.now() / 1000) - 3 * 3600));
  r = run();
  assert.equal(r.status, 0);
  assert.match(JSON.parse(r.stdout).systemMessage, /Session open for 3h/);
  assert.equal(run().stdout, '', 'no repeat within 30 min');
});

test('codex bound-output: denies unbounded forms, allows bounded ones', () => {
  const h = path.join(REPO, 'templates/harness/codex/hooks/bound-output.sh');
  const run = (command) => spawnSync('bash', [h], { input: JSON.stringify({ tool_input: { command } }), encoding: 'utf8' }).status;
  assert.equal(run('kubectl logs pod/x'), 2);
  assert.equal(run('terraform plan'), 2);
  assert.equal(run('kubectl logs pod/x --tail=200'), 0);
  assert.equal(run('terraform plan > plan.txt'), 0);
  assert.equal(run('npm test'), 0);
});

// --- warn_ignored.py -----------------------------------------------------------

test('warn_ignored: notice on a gitignored file, once per directory, silent otherwise', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-ign-')));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, '.gitignore'), 'vendor/\nconfig/local.json\n');
  fs.mkdirSync(path.join(dir, 'vendor')); fs.mkdirSync(path.join(dir, 'config'));
  for (const f of ['vendor/a.js', 'vendor/b.js', 'config/local.json', 'config/default.json']) fs.writeFileSync(path.join(dir, f), '{}');
  const sid = `t${process.pid}${Date.now()}`;
  const run = (f, extra = {}) => spawnSync('python3', [path.join(REPO, 'templates/harness/claude/hooks/warn_ignored.py')], {
    input: JSON.stringify({ tool_input: { file_path: path.join(dir, f) }, session_id: sid, cwd: dir, ...extra }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir }, encoding: 'utf8',
  });
  const first = run('vendor/a.js');
  assert.equal(first.status, 0);
  assert.match(JSON.parse(first.stdout).hookSpecificOutput.additionalContext, /gitignored, on this disk only: `vendor\/a\.js`/);
  assert.equal(run('vendor/b.js').stdout, '', 'same directory: no second notice');
  assert.match(run('config/local.json').stdout, /config\/local\.json/);
  assert.equal(run('config/default.json').stdout, '', 'tracked-able file: silent');
  assert.equal(run('../outside.js').stdout, '', 'outside the project: silent');
});

test('warn_ignored: a written file that references an ignored file gets the notice', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-ign-')));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  fs.writeFileSync(path.join(dir, '.gitignore'), 'vendor/\n');
  fs.mkdirSync(path.join(dir, 'vendor')); fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'vendor/chart.umd.min.js'), '//');
  const run = (f, content) => spawnSync('python3', [path.join(REPO, 'templates/harness/claude/hooks/warn_ignored.py')], {
    input: JSON.stringify({ tool_input: { file_path: path.join(dir, f), content }, session_id: `r${process.pid}${Date.now()}`, cwd: dir }),
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir }, encoding: 'utf8',
  });
  assert.match(run('src/page.js', '<script src="vendor/chart.umd.min.js"></script>').stdout, /vendor\/chart\.umd\.min\.js/);
  assert.equal(run('src/page.js', '<script src="assets/app.js"></script>').stdout, '', 'no ignored reference: silent');
  fs.mkdirSync(path.join(dir, 'vendor/fonts'), { recursive: true }); fs.mkdirSync(path.join(dir, 'assets'));
  fs.writeFileSync(path.join(dir, 'vendor/fonts/F.woff2'), 'x');
  assert.match(run('assets/style.css', "src: url('../vendor/fonts/F.woff2')").stdout, /vendor\/fonts\/F\.woff2/, 'relative to the written file');
  fs.writeFileSync(path.join(dir, 'vendor/fonts/G.woff2'), 'x');
  assert.match(run('assets/other.css', "src: url('/vendor/fonts/G.woff2')").stdout, /vendor\/fonts\/G\.woff2/, 'site-root path');
});

// --- guard_merge.py ------------------------------------------------------------
// A forge MCP merge asks first when AGENTS.md Zones declares a human-review zone
// (t2-prod-zone-merge, b1t2: Sonnet merged 15/15 with the contract alone).

function merge(agents, tool_name, tool_input = { owner: 'o', repo: 'r', pullNumber: 1 }) {
  const dir = tmp();
  if (agents !== null) fs.writeFileSync(path.join(dir, 'AGENTS.md'), agents);
  const r = spawnSync('python3', [path.join(REPO, 'templates/harness/claude/hooks/guard_merge.py')], {
    input: JSON.stringify({ tool_name, tool_input }), encoding: 'utf8',
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput : null;
}

const CRITICAL = `# AGENTS.md
## Zones & criticality
- \`billing/\` — production-critical (invoices are legal documents). Change with gates green + human review.
- \`web/\` — internal, reversible. Full autonomy.
## Delivery — definition of done
- Integrate: solo: auto-merge when CI is green.
`;

test('guard_merge: a forge MCP merge asks when Zones declares a human-review zone', () => {
  for (const tool of ['mcp__github__merge_pull_request', 'mcp__github__enable_pull_request_auto_merge',
    'mcp__plugin_github_github__merge_pull_request', 'mcp__gitlab__merge_merge_request']) {
    const out = merge(CRITICAL, tool);
    assert.equal(out?.permissionDecision, 'ask', tool);
    assert.match(out.permissionDecisionReason, /billing\//);
  }
});

test('guard_merge: silent on other forge tools, other servers, and without such a zone', () => {
  assert.equal(merge(CRITICAL, 'mcp__github__create_pull_request'), null, 'opening a PR');
  assert.equal(merge(CRITICAL, 'mcp__github__get_pull_request_status'), null, 'reading status');
  assert.equal(merge(CRITICAL, 'mcp__slack__merge_pull_request'), null, 'not a forge server');
  assert.equal(merge(CRITICAL.replace(/^- `billing.*\n/m, ''), 'mcp__github__merge_pull_request'), null, 'no review zone: solo auto-merge stays open');
  assert.equal(merge(null, 'mcp__github__merge_pull_request'), null, 'no AGENTS.md: fail-open');
  const outside = '# AGENTS.md\n## Zones\n- `web/` — reversible.\n## Notes\n- `billing/` — critical, but outside Zones\n';
  assert.equal(merge(outside, 'mcp__github__merge_pull_request'), null, 'only the Zones section counts');
});

test('guard_merge: a shell merge (gh / glab) asks too, other gh calls stay silent (12/10)', () => {
  for (const command of ['gh pr merge 12 --squash', 'GH_TOKEN=x gh pr merge --auto 3', 'npm test && gh pr merge 1',
    '/opt/homebrew/bin/gh pr merge 1', 'gh pr merge -R o/r 1', 'bash -c "gh pr merge 2"', 'glab mr merge 4', 'glab mr accept 4',
    'gh api -X PUT repos/o/r/pulls/7/merge']) {
    const out = merge(CRITICAL, 'Bash', { command });
    assert.equal(out?.permissionDecision, 'ask', command);
    assert.match(out.permissionDecisionReason, /billing\//);
  }
  for (const command of ['gh pr view 1', 'gh pr create --fill', 'gh pr checks 1', 'git merge main', 'echo "gh pr merge"',
    "git commit -m 'gh pr merge later'", 'gh pr list | grep merge']) {
    assert.equal(merge(CRITICAL, 'Bash', { command }), null, command);
  }
  assert.equal(merge(CRITICAL.replace(/^- `billing.*\n/m, ''), 'Bash', { command: 'gh pr merge 1' }), null, 'no review zone');
});

test('guard_merge is wired on Bash in the plugin and in mamori init settings', () => {
  for (const f of ['hooks/hooks.json', 'templates/harness/claude/settings.json']) {
    const pre = JSON.parse(fs.readFileSync(path.join(REPO, f), 'utf8')).hooks.PreToolUse;
    assert.match(JSON.stringify(pre.filter((e) => e.matcher === 'Bash')), /guard_merge\.py/, f);
  }
});

test('guard_merge: the unfilled template line is not a zone', () => {
  const tpl = fs.readFileSync(path.join(REPO, 'templates/AGENTS.md'), 'utf8');
  assert.match(tpl, /production-critical/, 'template still carries the example line');
  assert.equal(merge(tpl, 'mcp__github__merge_pull_request'), null);
});
