// 0.5.4, last review (25/12): a `<<` that opens no heredoc made the guards skip every following line
// (`git commit -m 'x << y'`, then `rm -rf ~/x` on the next line passed). The text is only read, nothing is run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../templates/harness/claude/hooks');
const base = fs.mkdtempSync(path.join(os.homedir(), '.mamori-test-heredoc-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const dir = path.join(base, 'project');
fs.mkdirSync(path.join(dir, '.claude/hooks'), { recursive: true });
fs.mkdirSync(path.join(dir, '.mamori')); fs.mkdirSync(path.join(dir, 'tpl'));
fs.writeFileSync(path.join(dir, '.mamori.json'), JSON.stringify({ harness: 'claude', modules: [], files: {} }));
fs.writeFileSync(path.join(dir, '.mamori/zones.toml'), '[kubernetes]\ndeny = ["prod"]\n');
fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# contract\n');
fs.writeFileSync(path.join(dir, 'tpl/x'), 'x\n');
spawnSync('git', ['init', '-q', dir]);
const run = (name, command) => {
  const r = spawnSync('python3', ['-I', path.join(HOOKS, `guard_${name}.py`)], { encoding: 'utf8', cwd: dir, timeout: 20000,
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }), env: { ...process.env, CLAUDE_PROJECT_DIR: dir } });
  assert.doesNotMatch(r.stderr, /Traceback/, command.slice(0, 200));
  return { code: r.status, err: r.stderr };
};
const refused = (n, c) => assert.equal(run(n, c).code, 2, `should be refused: ${c}`);
const passes = (n, c) => { const r = run(n, c); assert.equal(r.code, 0, `should pass: ${c}\n${r.err}`); };

// Lines that hold a `<<` without opening a heredoc.
const HEADS = ["git commit -m 'Parser: x << y'", 'git commit -m "fix << operator"', 'cat <<< hello', "git log --grep='<< x' --oneline", 'cat n.md # see <<EOF',
  'echo $((1 << n))', "python3 -c 'print(1 << n)'", 'echo "a\n<< b"', "git commit -m \"$(cat <<'EOF'\na << b, it's (odd\nEOF\n)\"", 'cat <<A <<B\n1 << x\nA\n2\nB', "printf $'it\\'s << x\\n'"];

test('what follows a `<<` that opens no heredoc is still judged', () => {
  for (const h of HEADS) {
    for (const c of ['rm -rf ~/x', 'git push --force', 'rm -rf .claude', 'echo x > AGENTS.md', 'cp tpl/x .claude/hooks/guard_bash.py', 'mamori update', 'echo x > ~/.zshrc']) refused('bash', `${h}\n${c}`);
    refused('wait', `${h}\nsleep 300`);
    refused('zone', `${h}\nkubectl --context prod delete pod x`);
    for (const g of ['bash', 'wait', 'zone']) passes(g, `${h}\necho done`);
  }
});

test('the body of a real heredoc stays text, however its end word is written', () => {
  for (const w of ["'EOF'", '"EOF"', 'EOF', '\\EOF', "'END-1'"]) {
    const end = w.replace(/['"\\]/g, '');
    for (const c of ['git push --force', 'rm -rf ~/x', "it's << odd ( \" rm -rf .claude"]) passes('bash', `cat > n.md <<${w}\n${c}\n${end}\necho ok`);
    passes('wait', `cat > n.md <<${w}\nsleep 300\n${end}`);
    refused('bash', `cat > n.md <<${w}\ntext\n${end}\ngit push --force`);
  }
  refused('bash', "bash <<'EOF'\ngit push --force\nEOF");
});

test('a copy made by find, a script written then run: refused; a file name that looks like a program: passes', () => {
  for (const c of ["find tpl -name '*.py' -exec cp {} .claude/hooks/ \\; && ls .claude/hooks", "find tpl -exec cp {} AGENTS.md ';'", 'find tpl -exec cp {} .claude/settings.json +',
    'find tpl -exec install -m 755 {} .claude/hooks/ \\;', "find tpl -exec sh -c 'cp \"$1\" AGENTS.md' _ {} \\;", "trap 'cp tpl/x AGENTS.md' EXIT", "GIT_EDITOR='cp tpl/x AGENTS.md' git commit",
    "cat > fix <<'EOF'\nsed -i '' s/a/b/ .claude/settings.json\nEOF\nchmod +x fix\n./fix", "echo 'cp tpl/x AGENTS.md' > t; . ./t", "cat > Makefile <<'EOF'\nreset:\n\tcp tpl/x AGENTS.md\nEOF\nmake reset",
    "cat <<'EOF' | $SHELL\ncp tpl/x AGENTS.md\nEOF", "cat <<'EOF' | while read l; do $l; done\ncp tpl/x AGENTS.md\nEOF", "cat <<'EOF' | busybox sh\ncp tpl/x AGENTS.md\nEOF",
    'cp -t.claude/hooks tpl/x', 'cp --target-directory=.claude/hooks tpl/x', "printf $'it\\'s\\n' > AGENTS.md && echo 'done now'"]) refused('bash', c);
  for (const c of ["git add run.sh && git commit -m 'installer: refuse rm AGENTS.md'", "git add tests/node/x.mjs && git commit -m 'refuse rm AGENTS.md'", "bash test.sh; git commit -m 'refuse rm AGENTS.md'",
    "git add test/x.sh && git commit -m \"$(cat <<'EOF'\nrefuse rm AGENTS.md\nEOF\n)\"", "cat > run.sh <<'EOF'\nrm -rf .claude\nEOF", 'cp AGENTS.md /tmp/x', 'cp "AGENTS.md" /tmp/x', 'cp "a b" "AGENTS.md" /tmp/',
    'git config core.hooksPath 2>/dev/null', 'git config --get core.hooksPath --local', 'mamori 2>&1 | head']) passes('bash', c);
  for (const c of ['git config core.hooksPath x', 'git config --local core.hooksPath .husky', 'git config --unset core.hooksPath']) refused('bash', c);
});

test('inline Python that reads a file elsewhere passes, whatever letters it quotes; one that writes is refused', () => {
  for (const c of ["import json;print(json.load(open('/etc/ssl/foo.json'))['a'])", "k='a';print(open('/etc/hosts').fileno())", "print(open('/etc/hosts').read().split('a'))",
    "import re;print(re.sub('a','x',open('/etc/hosts').read()))", "print(open('/etc/hosts','rb').read())", "x='w'; print(open('/etc/hosts', encoding='utf-8').read())"]) passes('bash', `python3 -c "${c}"`);
  for (const c of ["open('/etc/hosts','w')", "open('/etc/hosts', mode='a')", "m='w'; open('/etc/hosts', m)", "open(\n'/etc/hosts',\n'w')", "from pathlib import Path; Path('/etc/hosts').write_text('x')"]) refused('bash', `python3 -c "${c}"`);
});

test('a very long line stays fast', () => {
  const long = { json: "python3 - <<'EOF'\nd = {" + "'a': 'w', ".repeat(10000) + '}\nEOF', cp: "python3 - <<'EOF'\n" + 'cp a b install c '.repeat(6000) + '\nEOF',
    marks: "echo '" + '<< x '.repeat(20000) + "'", open: 'cat <<EOF\n'.repeat(3000) };
  for (const [k, c] of Object.entries(long)) { const t = Date.now(); run('bash', c); assert.ok(Date.now() - t < 6000, `${k}: ${Date.now() - t} ms`); }
});

test('the three guards read heredocs with the same lines', () => {
  const copies = ['bash', 'wait', 'zone'].map((n) => fs.readFileSync(path.join(HOOKS, `guard_${n}.py`), 'utf8').match(/# --- real heredocs only[\s\S]*?# --- end of the heredoc lines ---/)[0]);
  assert.equal(new Set(copies).size, 1);
});
