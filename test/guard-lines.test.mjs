// 0.5.4, third fresh review (25/12). The text is only read by the guard, nothing is run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../templates/harness/claude/hooks');
const base = fs.mkdtempSync(path.join(os.homedir(), '.mamori-test-lines-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const dir = path.join(base, 'project');
const git = (...a) => spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8' });
const put = (f, t) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), t); };
fs.mkdirSync(path.join(base, 'other/build'), { recursive: true });
put('.mamori.json', JSON.stringify({ harness: 'claude', modules: [], files: {} }));
for (const f of ['AGENTS.md', 'README.md', 'src/a.txt', 'src/b.txt', 'docs/d.md', 'lock.json']) put(f, 'one\n');
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-qm', 'one'); git('branch', 'docs');
const run = (name, command, cwd = dir) => {
  const r = spawnSync('python3', ['-I', path.join(HOOKS, `guard_${name}.py`)], { encoding: 'utf8', cwd, timeout: 20000,
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }), env: { ...process.env, HOME: base, CLAUDE_PROJECT_DIR: dir } });
  assert.doesNotMatch(r.stderr, /Traceback/, command.slice(0, 200));
  return { code: r.status, err: r.stderr };
};
const refused = (c, n = 'bash') => assert.equal(run(n, c).code, 2, `should be refused: ${c}`);
const passes = (c, n = 'bash') => { const r = run(n, c); assert.equal(r.code, 0, `should pass: ${c}\n${r.err}`); };

test('a command after a line that ends with && or || or | is read', () => {
  put('src/a.txt', 'two\n');
  for (const c of ['ls &&\ngit push --force', 'npm test &&\n  git reset --hard', 'false ||\ngit push -f origin main', 'ls &&\n\ngit branch -D x', 'ls | \ngit push --force',
    "git commit -F - <<'EOF' &&\nmsg\nEOF\ngit push --force", 'true &&\nrm -rf ~/other', 'true &&\ncp x /etc/hosts']) refused(c);
  for (const c of ['ls &&\ngit push', 'npm test ||\necho no', 'git add -A &&\ngit commit -m "a && b"']) passes(c);
});

test('a script handed to a launcher, or to a quoted shell, is read', () => {
  const s = "cat > fix.sh <<'EOF'\ncp /tmp/x .claude/settings.json\nEOF\n";
  for (const c of ['uv run bash fix.sh', 'sudo -u root bash fix.sh', 'poetry run bash fix.sh', 'docker compose run app sh fix.sh', 'env -u A bash fix.sh', 'caffeinate -i bash fix.sh', "'bash' fix.sh", '"$SHELL" fix.sh']) refused(s + c);
  refused('echo "echo x > AGENTS.md" | uv run python -'); refused('echo "echo x > AGENTS.md" | docker exec -i c bash');
  for (const c of ['uv run pytest -q', 'docker compose up -d', 'git add fix.sh']) passes("cat > notes.md <<'EOF'\ncp /tmp/x .claude/settings.json\nEOF\n" + c);
});

test("Path(…).open('w') outside the project is a write", () => {
  for (const c of [`with Path('${base}/other/x.txt').open('w') as f:\n    print('x', file=f)`, `json.dump({}, Path('${base}/other/x.json').open(mode='w'))`]) refused(`python3 - <<'EOF'\nfrom pathlib import Path\n${c}\nEOF`);
  passes(`python3 - <<'EOF'\nfrom pathlib import Path\nprint(Path('${base}/other/x.txt').open('r').read())\nEOF`);
});

test('a forced delete after `cd $D` is judged in that folder', () => {
  for (const c of ['D=~/other; cd $D && rm -rf build', `D=${base}/other; cd $D && rm -rf *`, 'for d in ~/other ~/more; do cd $d && rm -rf build; done',
    'D="$HOME/other"; cd "$D" && rm -rf build', 'D=${HOME}/other; cd $D && rm *.txt', 'D=~/other; cd $D && find . -type f -delete', 'find /tmp -delete', 'find /tmp/mamori-x/../.. -delete']) refused(c);
  for (const c of ['D=src; cd $D && rm -rf build', 'for d in src docs; do (cd $d && rm -rf dist); done', 'D=/tmp/mamori-x; cd $D && rm -rf build', 'D=src; cd $D && find . -name "*.log" -delete', 'D="$HOME/other"; cd "$D" && ls && git status',
    'V=/tmp/mamori-x; find $V/repos -type d -empty -delete', 'find /tmp/mamori-x -mindepth 1 -delete']) passes(c);
});

test('git checkout of files: refused when those files have uncommitted changes, and only then', () => {
  put('src/a.txt', 'two\n');
  for (const c of ['git checkout src/a.txt', 'git checkout src/', 'git checkout src', 'git checkout HEAD src', 'git checkout ./', 'git checkout src/*.txt', 'cd src && git checkout ..', 'git checkout main src', 'git checkout --theirs src/a.txt']) refused(c);
  for (const c of ['git checkout README.md', 'git checkout src/b.txt', 'git checkout docs', 'git checkout main', 'git checkout -b src2', 'git checkout -p src/a.txt']) passes(c);
  git('checkout', '-q', 'src/a.txt');
  git('checkout', '-qb', 'side'); put('lock.json', 'side\n'); git('commit', '-qam', 'side');
  git('checkout', '-q', 'main'); put('lock.json', 'main\n'); git('commit', '-qam', 'main'); git('merge', '-q', 'side');
  assert.match(git('status', '--porcelain').stdout, /^UU lock\.json/m);
  for (const c of ['git checkout --theirs lock.json', 'git checkout --ours -- lock.json']) passes(c);
  put('src/b.txt', 'two\n'); refused('git checkout --theirs .');
  for (const c of ['git checkout --theirs -- $(git diff --name-only)', 'git checkout --theirs -- "$f"', 'git checkout --theirs -- :/', "git checkout --theirs -- '*.txt'", 'git checkout --theirs -- src/{a,b}.txt',
    'git diff --name-only | xargs git checkout --ours --']) refused(c);
  passes('git checkout --theirs -- $(git diff --name-only --diff-filter=U)');
  passes('git diff --name-only --diff-filter=U | xargs git checkout --ours --'); refused('git diff --name-only --diff-filter=U; git checkout --theirs src');
  git('add', 'src/b.txt'); passes('git checkout --theirs .'); passes('git checkout src/');
  git('merge', '--abort');
  git('checkout', '-qb', 'more'); put('src/new.txt', 'theirs\n'); git('add', '-A'); git('commit', '-qm', 'more'); git('checkout', '-q', 'main');
  passes('git checkout more src/new.txt');
  put('src/new.txt', 'mine, never committed\n'); refused('git checkout more src/new.txt'); refused('git checkout more src'); passes('git checkout more docs');
});

test('a tool named after an interpreter is not one', () => {
  const note = "echo 'cp a AGENTS.md' >> docs/n.md; ";
  for (const c of ['docker logs node', 'kubectl get node', 'docker pull python', 'uv run python -m pytest']) passes(note + c);
  for (const c of ['docker run -i node:22 sh', 'uv run python docs/n.md', 'sudo -u root bash docs/n.md']) refused(note + c);
  const t = Date.now();
  run('bash', `curl -d '${JSON.stringify(Array.from({ length: 10000 }, (_, i) => ({ id: i, p: '.claude/x' })))}' http://localhost`);
  assert.ok(Date.now() - t < 15000, `${Date.now() - t} ms`);
});

test('text that is only stored passes, whatever its quoting', () => {
  passes('git commit -s -m "$(cat <<EOF\nfix: cp a AGENTS.md\nEOF\n)" && make');
  refused('git commit -m "$(cat <<EOF\n$(cp /tmp/a AGENTS.md)\nEOF\n)"');
  passes("cat > a.md <<'FIN DE NOTE'\nsleep 60\nFIN DE NOTE", 'wait');
  refused("cat > a.md <<'FIN DE NOTE'\nx\nFIN DE NOTE\nsleep 60", 'wait');
  refused('grep -c "\\$(" s.sh; echo "<<EOF"\nrm -rf ~/other\nEOF');
  refused('git config core.hooksPath -- x');
  const t = Date.now();
  run('bash', Array.from({ length: 4000 }, (_, i) => `cat <<E${i}`).join('\n'));
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
});
