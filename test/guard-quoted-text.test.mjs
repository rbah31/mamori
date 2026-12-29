// guard_bash.py, 0.5.4: text that quotes a guarded file or a mamori command is not a write. Each case found by using
// mamori on itself has its dangerous twin, which stays refused. The text is only read, nothing below is run.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(REPO, 'templates/harness/claude/hooks/guard_bash.py');
const base = fs.mkdtempSync(path.join(os.homedir(), '.mamori-test-quoted-'));
after(() => fs.rmSync(base, { recursive: true, force: true }));
const dir = path.join(base, 'project');
fs.mkdirSync(path.join(dir, '.claude/hooks'), { recursive: true });
fs.writeFileSync(path.join(dir, '.mamori.json'), JSON.stringify({ harness: 'claude', modules: [], files: {} }));
fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# contract\n');
fs.writeFileSync(path.join(dir, 'notes.md'), 'notes\n');
spawnSync('git', ['init', '-q', dir]);

function guard(command) {
  const r = spawnSync('python3', ['-I', GUARD], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: dir }),
    encoding: 'utf8', cwd: dir, env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
  return { code: r.status, err: r.stderr || '' };
}

const PASS = [
  // a script or a note written by heredoc
  "cat > run.sh <<'EOF'\nmamori update\nEOF",
  "cat > notes.md <<'EOF'\nRun mamori update, then mamori init.\nEOF",
  "cat > notes.md <<'EOF'\necho x > AGENTS.md\ncp a AGENTS.md\nEOF",
  "cat > case.py <<'EOF'\nbad = ['cp -p /tmp/x AGENTS.md', 'rm .claude/settings.json']\nEOF",
  "python3 - <<'EOF'\nprint('mamori update')\nEOF",
  // inline Python that reads
  "python3 -c \"import re; print(re.findall(r'/Users/\\w+', open('notes.md').read()))\"",
  "python3 -c \"import re; s = open('notes.md').read(); print(re.sub(r'/Users/\\w+/', '~/', s))\"",
  // a note written by Python that quotes a settings file
  "python3 - <<'EOF'\nf = 'notes.md'\ns = open(f).read()\ns += 'see ~/.claude/settings.json and its copy'\nopen(f, 'w').write(s)\nEOF",
  "python3 - <<'EOF'\nfrom pathlib import Path\np = Path('notes.md')\np.write_text(p.read_text() + 'wired in ~/.claude/settings.json')\nEOF",
  // reading the contract, or naming it in a message
  'cp -p AGENTS.md /tmp/x', 'cp AGENTS.md /tmp/x', 'cp AGENTS.md notes.md /tmp/',
  "git commit -m 'install writes AGENTS.md'", 'git commit -m "setup, then cp to AGENTS.md"',
  "git commit -m 'refuse rm .claude/settings.json'", "echo 'a -> AGENTS.md'", 'echo "a -> AGENTS.md"',
  "grep -n 'rm AGENTS.md' notes.md",
];
for (const c of PASS) test(`passes: ${JSON.stringify(c)}`, () => { const r = guard(c); assert.equal(r.code, 0, r.err); });

const REFUSED = [
  "cat > run.sh <<'EOF' && mamori update\nx\nEOF", "bash <<'EOF'\nmamori update\nEOF", "cat <<'EOF' | bash\nmamori update\nEOF",
  "bash <<'EOF'\necho x > AGENTS.md\nEOF", "cat <<'EOF' | sh\ncp a AGENTS.md\nEOF", "cat > AGENTS.md <<'EOF'\nx\nEOF",
  "cat <<'EOF' > AGENTS.md\nx\nEOF", 'cat > run.sh <<EOF\n$(mamori update)\nEOF', 'cat > n.md <<EOF\n$(echo x > AGENTS.md)\nEOF',
  'mamori update', 'bash -c "mamori update"', 'bash -c "echo x > AGENTS.md"', "sh -c 'cp a AGENTS.md'", "eval 'rm AGENTS.md'",
  "python3 -c \"open('AGENTS.md', 'w').write('x')\"",
  "python3 - <<'EOF'\nimport os\nf = os.path.expanduser('~/.claude/settings.json')\nopen(f, 'w').write('{}')\nEOF",
  "python3 - <<'EOF'\nfrom pathlib import Path\nPath('.claude/settings.json').write_text('{}')\nEOF",
  "python3 -c \"import os; open(os.path.expanduser('~/.zshrc'), 'a').write('x')\"",
  'cp -p /tmp/x AGENTS.md', 'cp /tmp/AGENTS.md .', 'cp -t . /tmp/AGENTS.md', 'install -m 644 /tmp/x AGENTS.md', 'cp a "AGENTS.md"', "cp a 'AGENTS.md'",
  "echo 'a' > AGENTS.md", 'echo a -> AGENTS.md', "echo 'a -> b' > AGENTS.md", 'echo x > "AGENTS.md"', 'echo x >"./AGENTS.md"', 'tee "AGENTS.md" < a',
  "git commit -m 'x' && cp /tmp/x AGENTS.md", 'mv AGENTS.md /tmp/x', 'rm "AGENTS.md"', 'sed -i "" s/a/b/ AGENTS.md', "sed -i 's/a b/c/' AGENTS.md",
  "xargs rm < list AGENTS.md", 'echo "$(rm AGENTS.md)"', 'echo "$(echo x > AGENTS.md)"',
];
for (const c of REFUSED) test(`refused: ${JSON.stringify(c)}`, () => { const r = guard(c); assert.equal(r.code, 2, 'passed'); });
