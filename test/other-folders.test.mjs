// `also` in .mamori/zones.toml: folders outside the project the human opens to the agent (0.5.4).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOKS = path.join(REPO, 'templates/harness/claude/hooks');
const base = fs.mkdtempSync(path.join(os.homedir(), '.mamori-test-also-'));
process.on('exit', () => fs.rmSync(base, { recursive: true, force: true }));
// The real home folder holds `base` behind a hidden name, which `also` refuses: these tests get a home of their own.
const dirs = Object.fromEntries(['project', 'open', 'closed', 'wt-1', 'own'].map((n) => [n, path.join(base, n)]));
for (const d of Object.values(dirs)) { fs.mkdirSync(path.join(d, 'src'), { recursive: true }); fs.writeFileSync(path.join(d, 'src/a.txt'), 'x'); }
const git = (d, ...a) => spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a]);
for (const n of ['project', 'open', 'own']) { git(dirs[n], 'init', '-q'); git(dirs[n], 'add', '-A'); git(dirs[n], 'commit', '-qm', 'x'); }
for (const n of ['project', 'own']) fs.writeFileSync(path.join(dirs[n], '.mamori.json'), '{}');
fs.mkdirSync(path.join(dirs.own, '.claude/hooks'), { recursive: true });
fs.symlinkSync(dirs.closed, path.join(dirs.open, 'link'));
fs.symlinkSync(dirs.open, path.join(dirs.project, 'lopen'));
fs.symlinkSync(base, path.join(base, 'home-link'));
for (const d of ['dev/one', 'dev/grp/r1']) { fs.mkdirSync(path.join(base, d), { recursive: true }); git(path.join(base, d), 'init', '-q'); }
fs.mkdirSync(path.join(base, 'dev/plain'));
fs.mkdirSync(path.join(dirs.project, '.mamori'));
const zones = (text) => fs.writeFileSync(path.join(dirs.project, '.mamori/zones.toml'), text);
const also = (...list) => zones(`[files]\nalso = ${JSON.stringify(list)}\n`);
const run = (script, tool, input, cwd = dirs.project) => {
  const r = spawnSync('python3', [path.join(HOOKS, script)], { encoding: 'utf8', cwd,
    input: JSON.stringify({ tool_name: tool, tool_input: input, cwd }), env: { ...process.env, HOME: base, OLDPWD: os.tmpdir(), CLAUDE_PROJECT_DIR: dirs.project } });
  return { code: r.status, err: r.stderr };
};
const bash = (command, cwd) => run('guard_bash.py', 'Bash', { command }, cwd);
const write = (p) => run('guard_write.py', 'Write', { file_path: p, content: 'x' });
const OPEN = ['~/open', '~/wt-*', '~/own'];
const WORK = ['echo x > ~/open/src/b.txt', 'cp README.md ~/open/', 'rm ~/open/src/a.txt', 'rm -rf ~/open/src', 'git -C ~/open add -A', 'cd ~/open && git commit -qm x',
  'mv ~/open/src/a.txt src/', `python3 -c "open('${dirs.open}/x','w').write('x')"`, 'echo x > ~/wt-1/b.txt', 'cd ~/open && rm -rf src && echo x > b', 'find ~/open -name "*.pyc" -delete',
  'git worktree add ~/wt-2 -b two', 'sed -i "" s/a/b/ ~/open/src/a.txt'];

test('without `also`, another folder is refused, and the message names the way out', () => {
  zones('[files]\nrepos = []\n');
  for (const c of WORK.filter((c) => !c.startsWith('git worktree'))) assert.equal(bash(c).code, 2, c);
  const r = write(path.join(dirs.open, 'src/b.txt'));
  assert.equal(r.code, 2); assert.match(r.err, /also = /);
});

test('in a folder opened with `also`, the agent works', () => {
  also(...OPEN);
  for (const c of WORK) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
  for (const p of [path.join(dirs.open, 'src/b.txt'), path.join(dirs['wt-1'], 'new/x.txt')]) assert.equal(write(p).code, 0, p);
});

test('what stays refused there: the folder itself, its history, a force-push, settings, a link that leads out, its neighbours', () => {
  also(...OPEN);
  for (const c of ['rm -rf ~/open', 'rm -rf ~/open/', 'rm -rf ~/open/*', 'rm -rf ~/open/.git', 'cd ~/open && rm -rf .git', 'find ~/open -delete', 'mv ~/open ~/wt-1/x', 'rm -rf ~/wt-1',
    'rm -rf ~', 'git -C ~/open push --force', 'git -C ~/open branch -D x', 'echo {} > ~/open/.claude/settings.json', 'echo x > ~/open/link/b.txt', 'rm -rf ~/open/link/src',
    'echo x > ~/closed/b.txt', 'echo x > ~/open-2/b.txt', 'echo x > ~/open/../closed/b.txt', 'rm -rf ~/open/../closed', 'echo x >> ~/.zshrc']) {
    assert.equal(bash(c).code, 2, c); }
  for (const p of ['closed/b.txt', 'open/link/b.txt', 'open/.claude/settings.json', '.zshrc', '.ssh/config']) assert.equal(write(path.join(base, p)).code, 2, p);
});

test('uncommitted work in an opened repo is kept; the state of the project does not count there', () => {
  also(...OPEN);
  git(dirs.open, 'add', '-A'); git(dirs.open, 'commit', '-qm', 'link');
  fs.writeFileSync(path.join(dirs.project, 'dirty.txt'), 'x');
  assert.equal(bash('git -C ~/open reset --hard').code, 0);
  fs.writeFileSync(path.join(dirs.open, 'src/a.txt'), 'changed');
  assert.equal(bash('git -C ~/open reset --hard').code, 2);
  assert.equal(bash('cd ~/open && git checkout -- .').code, 2);
});

test('an opened folder with its own install keeps its contract and its guards', () => {
  also(...OPEN);
  for (const p of ['AGENTS.md', '.mamori.json', '.claude/hooks/guard_bash.py', '.mamori/zones.toml']) assert.equal(write(path.join(dirs.own, p)).code, 2, p);
  for (const c of ['echo x > ~/own/AGENTS.md', 'rm ~/own/.claude/hooks/guard_bash.py']) assert.equal(bash(c).code, 2, c);
  assert.equal(write(path.join(dirs.own, 'src/a.txt')).code, 0);
});

test('entries that would open too much, or a broken file, open nothing', () => {
  const p = path.join(dirs.closed, 'b.txt');
  for (const list of [['~'], ['/'], ['~/*'], ['/*/*'], ['/*/*/*'], ['~/home-link'], ['/' + base], [path.dirname(base)], ['closed'], ['../closed'], ['']]) { also(...list); assert.equal(write(p).code, 2, list[0]); }
  also('~/.config'); assert.equal(write(path.join(base, '.config/x')).code, 2);
  zones('[files]\nalso = ["~/closed"'); assert.equal(write(p).code, 2);
  for (const t of ['[files]\nalso = ["~/closed"]\n[broken\n', '[files]\nalso = ["~/closed"] junk\n', '[files]\nalso = ["~/closed"]\nalso = []\n', 'files.also = ["~/closed"]\n', '[files]\nalso = ["~/closed", 3]\n']) { zones(t); assert.equal(write(p).code, 2, t); }
  zones('[other]\nalso = ["~/closed"]\n'); assert.equal(write(p).code, 2);
  also('~/closed'); assert.equal(write(p).code, 0);
});

test('the agent cannot open a folder by itself', () => {
  also('~/open');
  assert.equal(write(path.join(dirs.project, '.mamori/zones.toml')).code, 2);
  for (const c of ['echo x >> .mamori/zones.toml', 'cp x .mamori/zones.toml', 'rm .mamori/zones.toml', "sed -i '' 's/open/closed/' .mamori/zones.toml"]) assert.equal(bash(c).code, 2, c);
});

test('both guards read the folders with the same code', () => {
  const fn = (f) => /def also_entries[\s\S]*?(?=\n\n\ndef (?!other_folder))/.exec(fs.readFileSync(path.join(HOOKS, f), "utf8"))[0];
  assert.equal(fn('guard_bash.py'), fn('guard_write.py'));
});

test('`mamori zones` says what the guard says', () => {
  const zonesOut = () => spawnSync('node', [path.join(REPO, 'bin/mamori.mjs'), 'zones', '--dir', dirs.project], { encoding: 'utf8', env: { ...process.env, HOME: base, MAMORI_NONINTERACTIVE: '1', NO_COLOR: '1' } }).stdout;
  also('~/open', '~', '~/nothing', '/*/*', '~/home-link');
  const out = zonesOut();
  assert.match(out, /also open to the agent: ~\/open, ~\/nothing\n/);
  for (const e of ['~', '/*/*', '~/home-link']) assert.ok(out.includes(`also entry "${e}" in .mamori/zones.toml is ignored`), e + out);
  assert.match(out, /"~\/nothing" .*no such folder yet/);
  zones('[files]\nalso = ["~/open"]\n[broken\n'); assert.match(zonesOut(), /is not read/);
});

// ── second review of 24/12, each finding reproduced first ──
test('taking away an opened folder, its history or a repo in it: every plain form is refused', () => {
  also(...OPEN, '~/dev');
  for (const c of ['mv ~/open/.git /tmp/z', 'cd ~/open && mv .git /tmp/z', 'D=~/open; rm -rf "$D/.git"', 'for d in ~/dev/*; do rm -rf "$d/.git"; done', 'rm -rf ~/open/{src,.git}', 'rm -rf ~/open/.g*',
    'rm -rf ~/open/.GIT', 'cd ~/open && rm -rf $(pwd)', 'cd ~/open && rm -rf "$(git rev-parse --show-toplevel)"', 'rm -rf ~/open/.git/objects', 'rm ~/open/.git/HEAD',
    'rsync -a --delete /tmp/empty/ ~/open/', `python3 -c "import shutil; shutil.rmtree('${dirs.open}')"`, 'rm -rf lopen/', 'rm -rf lopen/.git', 'find lopen/ -delete',
    'rm -rf ~/dev/o*', 'rm -rf ~/dev/grp', 'mv ~/dev/one /tmp/z', 'rm -rf ../projec?', 'mv ../project ../p2']) assert.equal(bash(c).code, 2, c);
  for (const c of ['rm ~/open/.git/index.lock', 'rm -rf ~/open/src/*', 'find ~/open -name node_modules -prune -exec rm -rf {} +', 'rsync -a --delete dist/ ~/open/dist/', 'mv ~/open/src ~/open/lib',
    'rm -rf ~/dev/plain', 'rm lopen']) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
});

test('the project keeps its own history against the same forms', () => {
  zones('[files]\nrepos = []\n');
  for (const c of ['mv .git /tmp/z', 'rm -rf .git/objects', 'rm -rf .g*', 'rm -rf $(pwd)', 'rsync -a --delete /tmp/empty/ ./', `python3 -c "import shutil; shutil.rmtree('.git')"`]) assert.equal(bash(c).code, 2, c);
  for (const c of ['rm -f .git/index.lock', 'rsync -a --delete build/ dist/', 'mv src lib', 'python3 -c "import shutil; shutil.rmtree(\'dist\')"']) assert.equal(bash(c).code, 0, c);
});

test('settings, contract and guards reached another way: by a cd, a copy into the folder, a variable, inline code', () => {
  also(...OPEN);
  for (const c of ['cd .mamori && echo x >> zones.toml', 'cp /tmp/zones.toml .mamori/', 'F=.mamori/zones.toml; echo x >> $F', 'echo x >> ".mamori"/zones.toml', `python3 -c "open('.mamori/zones.toml','a').write('x')"`,
    'dd if=/tmp/x of=.mamori/zones.toml', 'cd ~/open/.claude && echo x > settings.json', 'cp /tmp/settings.json ~/open/.claude/', 'touch ~/open/.claude/settings.json', 'cd ~/own/.claude/hooks && echo x > guard_bash.py',
    'cp /tmp/AGENTS.md ~/own/', 'cp -r /tmp/hooks ~/own/.claude/', 'rm -rf ~/own/.mamori', 'find ~/own/.claude -delete', `python3 -c "open('${dirs.own}/AGENTS.md','w').write('x')"`]) assert.equal(bash(c).code, 2, c);
  for (const c of ['cat .mamori/zones.toml', 'cd .mamori && cat zones.toml > /tmp/z', 'cp .mamori/zones.toml /tmp/', 'cp AGENTS.md ~/open/docs.md', `python3 -c "print(open('AGENTS.md').read())"`]) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
});

test('an opened folder installed for another agent keeps its wiring', () => {
  also(...OPEN);
  const state = path.join(dirs.own, '.mamori.json');
  for (const [harness, files] of [['opencode', ['opencode.json', '.opencode/plugins/x.js']], ['grok', ['.grok/config.toml', '.cursor/hooks.json']]]) {
    fs.writeFileSync(state, JSON.stringify({ harness }));
    for (const f of files) { assert.equal(write(path.join(dirs.own, f)).code, 2, f); assert.equal(bash(`echo x > ~/own/${f}`).code, 2, f); }
  }
  fs.writeFileSync(state, '{}');
});

test('a session whose shell is in the opened folder', () => {
  also(...OPEN);
  const src = path.join(dirs.open, 'src');
  for (const c of ['echo x > ../b.txt', 'rm ../a.txt', 'rm -rf ../deep', 'git -C .. add -A']) { const r = bash(c, src); assert.equal(r.code, 0, c + r.err); }
  for (const c of ['echo x > link/f', 'rm -rf link/src', 'mv .git /tmp/z', 'rm -rf ../closed']) assert.equal(bash(c, dirs.open).code, 2, c);
});

test('third review of 24/12: a command after a cd is read from there, and everyday forms pass', () => {
  zones('[files]\nrepos = []\n');
  for (const d of ['dist', 'build', 'commands', 'vendor']) fs.mkdirSync(path.join(dirs.project, d), { recursive: true });
  for (const c of ['cd dist && rsync -a --delete ../build/ ./', '(cd dist && rsync -a --delete ../build/ .)', 'rsync -an --delete /tmp/new/ ./', 'echo rsync --delete src/ .', 'rsync -a --delete src/ dist/ > log 2>&1',
    `find . -path './vendor/*' -name .git -exec rm -rf {} +`, `find . -name '*' -empty -delete`, `git commit -m "fix shutil.rmtree('.') in tests"`, `cd dist && python3 -c "import shutil; shutil.rmtree('.')"`,
    'rm -rf .cursor', 'cp -r commands/ .claude/', 'chmod -R u+rw .claude', `python3 -c "n=['AGENTS.md','b']; n.remove('AGENTS.md'); open('o','w').write(str(n))"`]) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
  for (const c of ['cd src && rsync -a --delete /tmp/e/ ..', 'timeout 5 rsync -a --delete /tmp/e/ .', 'rsync -a --delete /tmp/e/ . 2>/dev/null', 'rsync -a --delete /tmp/e/ . -v > log', 'find . -name .git | xargs rm -rf', 'find . -name .git -print0 | xargs -0 rm -rf', 'mv -t /tmp/z .git',
    "python3 - <<'EOF'\nimport shutil\nshutil.rmtree('.git')\nEOF", 'D=.mamori; F=zones.toml; echo x >> $D/$F']) assert.equal(bash(c).code, 2, c);
  also(...OPEN, '~/dev');
  fs.mkdirSync(path.join(dirs.open, 'build/_deps/lib/.git'), { recursive: true });
  fs.mkdirSync(path.join(base, 'dev/a/b/c/.git'), { recursive: true });
  for (const c of ['rm -rf ~/open/build', 'cd ~/open/src && rsync -a --delete ../../project/src/ ./', 'find ~/open -name "*.pyc" | xargs rm -rf']) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
  for (const c of ['find ~/dev -name .git | xargs rm -rf', 'cd ~/dev && rsync -a --delete /tmp/e/ one/', 'rm -rf ~/dev/a', `python3 -c "import shutil,os; shutil.rmtree(os.path.expanduser('~/open'))"`]) assert.equal(bash(c).code, 2, c);
});

test('a local trial keeps the zones file out of git too, and `mamori zones` does not call it missing', () => {
  const dir = path.join(base, 'trial'), cli = (...a) => spawnSync('node', [path.join(REPO, 'bin/mamori.mjs'), ...a, '--dir', dir], { encoding: 'utf8', env: { ...process.env, HOME: base, MAMORI_NONINTERACTIVE: '1', NO_COLOR: '1' } });
  fs.mkdirSync(dir); git(dir, 'init', '-q');
  cli('init', '--yes', '--local');
  fs.mkdirSync(path.join(dir, '.mamori'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.mamori/zones.toml'), '[files]\nalso = ["~/open"]\n');
  assert.equal(spawnSync('git', ['-C', dir, 'status', '--short', '-uall'], { encoding: 'utf8' }).stdout, '');
  assert.doesNotMatch(cli('zones').stdout, /no zones file/);
});

test('work in another worktree, every stash, and the code git runs at the next commit', () => {
  zones('[files]\nrepos = []\n');
  const one = path.join(dirs.project, 'wt-clean'), two = path.join(dirs.project, 'wt-dirty');
  for (const w of [one, two]) git(dirs.project, 'worktree', 'add', '-q', '--detach', w);
  fs.writeFileSync(path.join(two, 'new.txt'), 'x');
  for (const c of ['git worktree remove --force wt-dirty', 'git worktree remove -f ./wt-dirty', 'echo x > .git/hooks/pre-commit', 'cp x.sh .git/hooks/', 'cd .git/hooks && echo x > pre-push', 'echo x >> .git/config',
    'git config core.hooksPath .h', 'git config --global core.hooksPath /tmp/h', 'git config --unset core.hooksPath']) assert.equal(bash(c).code, 2, c);
  for (const c of ['git worktree remove --force wt-clean', 'git worktree remove wt-dirty', 'git config core.hooksPath', 'git config --get core.hooksPath', 'git config user.email a@example.invalid',
    'cat .git/hooks/pre-commit', 'ls .git/hooks', 'cat .git/config > /tmp/c', 'npx husky init']) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
  assert.equal(write(path.join(dirs.project, '.git/hooks/pre-commit')).code, 2);
  assert.equal(write(path.join(dirs.project, '.husky/pre-commit')).code, 0);
  git(dirs.project, 'stash', 'push', '-u', '-m', 's', '--', 'src');
  fs.writeFileSync(path.join(dirs.project, 'st.txt'), 'x'); git(dirs.project, 'stash', 'push', '-u', '--', 'st.txt');
  assert.equal(bash('git stash clear').code, 2);
});

test('an argument named mamori is not mamori (found by using it)', () => {
  zones('[files]\nrepos = []\n');
  for (const c of ['node evals/compare.mjs --setups mamori --out x', 'node --test test/a.test.mjs mamori']) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
  for (const c of ['node bin/mamori.mjs remove', 'node --stack-size 2000 bin/mamori.mjs update', 'node -r ./x.js bin/mamori.mjs remove']) assert.equal(bash(c).code, 2, c);
});

test('a note written by inline Python may quote a path and name a json file', () => {
  zones('[files]\nrepos = []\n');
  const r = bash("python3 - <<'EOF'\nopen('note.md','w').write('''# Evals\nThe data is in data.json, the system reads it.\nLeft over: `~/closed/x`, not touched.\n''')\nEOF");
  assert.equal(r.code, 0, r.err);
  for (const c of ["import json\nfor p in json.loads('[\"~/closed/x\"]'): open(p,'w')", "import os\nf=os.system\nopen('b','w')\nf(\"echo x > '../closed/x'\")", "e=eval\ne(\"open('../closed/x','w')\")"]) assert.equal(bash(`python3 - <<'EOF'\n${c}\nEOF`).code, 2, c);
});

// Found by the last review before 0.5.4 (25/12).
test('review: a folder emptied by find, a history taken in pieces, work lost through a variable or a loop', () => {
  also(...OPEN, '~/mono', '~/dirty');
  for (const r of ['mono/pkg1', 'dirty']) { const d = path.join(base, r); fs.mkdirSync(d, { recursive: true }); git(d, 'init', '-q'); fs.writeFileSync(path.join(d, 'a.txt'), 'x'); git(d, 'add', '-A'); git(d, 'commit', '-qm', 'x'); }
  fs.writeFileSync(path.join(base, 'dirty/a.txt'), 'changed');
  for (const c of ['find ~/open -mindepth 1 -maxdepth 1 -exec rm -rf {} +', 'find ~/open -maxdepth 1 -exec rm -rf {} \\;', 'find ~/open -mindepth 1 -maxdepth 1 ! -name src -exec rm -rf {} +',
    'cd ~/open && find . -mindepth 1 -maxdepth 1 | xargs rm -rf', 'find . -mindepth 1 -maxdepth 1 -exec rm -rf {} +', 'find ~/mono -name pkg1 -exec rm -rf {} +', "find ~/mono -type d -name 'pkg*' -exec rm -rf {} +",
    'rm -rf ~/open/.git/objects/*', 'rm -rf ~/open/.git/refs/heads', 'd=~/open; cd "$d" && rm -rf .git',
    'D=~/dirty; cd $D && git reset --hard', 'D=~/dirty; git -C $D reset --hard', 'for d in ~/dirty ~/open; do git -C "$d" reset --hard; done', 'for d in ~/dir*; do (cd $d && git checkout .); done',
    'git -C ~/dirty restore --staged --worktree .', 'git -C ~/dirty checkout a.txt', 'git -C ~/dirty checkout HEAD a.txt',
    'npx -y @rbah31/mamori remove --dir ~/own', 'mamori init --force --dir ~/own']) assert.equal(bash(c).code, 2, c);
  for (const c of ['find ~/open -maxdepth 1 -type f -delete', "find ~/open -maxdepth 2 -name '*.log' -delete", 'find ~/open -name node_modules -prune -exec rm -rf {} +', "find . -name '*.pyc' ! -path './venv/*' -delete",
    'rm -f ~/open/.git/index.lock', 'rm ~/open/.git/refs/heads/x.lock', 'git -C ~/dirty restore --staged .', 'git -C ~/dirty checkout -b two', 'git -C ~/dirty checkout main',
    'for d in ~/open ~/dirty; do git -C "$d" status; done', 'D=~/mono/pkg1; cd $D && git reset --hard', 'mamori remove --dir /tmp/elsewhere-x']) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
});

test('review: a shell left in a folder that is closed again is judged there', () => {
  for (const [list, code] of [[OPEN, 0], [[], 2]]) {
    also(...list);
    for (const c of ['rm -rf src', 'echo x > f', 'mv src lib', "sed -i '' s/a/b/ src/a.txt"]) assert.equal(bash(c, dirs.open).code, code, `${c} ${list}`);
  }
  assert.equal(bash('ls && git status', dirs.open).code, 0);
});

test('review: in an opened folder without mamori, its contract, wiki and links are ordinary files', () => {
  also(...OPEN, '~/mono');
  fs.mkdirSync(path.join(dirs.project, 'wiki'), { recursive: true });
  for (const c of ["sed -i '' s/a/b/ ~/open/AGENTS.md", 'git -C ~/open mv AGENTS.md docs/', 'cd ~/open && echo x > AGENTS.md', 'echo x > ~/open/.claude/hooks/lint.sh', 'echo x > ~/open/wiki/x.md',
    'cd ~/mono/pkg1 && git clean -fdx', 'rm ~/open/link', 'rm -rf ~/open/link', 'mv ~/open/link ~/open/link2', 'unlink ~/open/link']) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
  for (const c of ['echo x > ~/own/AGENTS.md', 'cd ~/open && echo x > ../project/AGENTS.md', `cd ~/open && echo x > ${dirs.project}/AGENTS.md`, 'cp ~/open/AGENTS.md AGENTS.md', 'cd ~/open && cp a.md "$OLDPWD/AGENTS.md"',
    'echo x > ~/open/.claude/settings.json', 'echo x > ~/open/.git/hooks/pre-commit', 'cd ~/own && git clean -fdx', 'git clean -fdx']) assert.equal(bash(c).code, 2, c);
});

test('the temp folder Claude Code gives a background session is a temp folder', () => {
  zones('[files]\nrepos = []\n');
  const tmp = path.join(base, '.claude/jobs/ab12/tmp');
  fs.mkdirSync(path.join(tmp, 'mt'), { recursive: true });
  for (const c of [`cd ${tmp} && rm -rf mt && git clone -q https://example.com/r.git mt`, `echo x > ${tmp}/n.md`, `cd ${tmp}/mt && git pull -q`, `rm ${tmp}/mt/a.md`]) { const r = bash(c); assert.equal(r.code, 0, c + r.err); }
  assert.equal(write(path.join(tmp, 'n.md')).code, 0);
  for (const c of [`rm -rf ${tmp}`, 'rm -rf ~/.claude/jobs/ab12', 'echo x > ~/.claude/jobs/ab12/state.json', `rm -rf ${tmp}/../../..`]) assert.equal(bash(c).code, 2, c);
  assert.equal(write(path.join(base, '.claude/jobs/ab12/state.json')).code, 2);
});
