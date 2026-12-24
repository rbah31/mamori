// Grok Build adapter: .grok/mamori/hook.py run on the REAL guard scripts with events
// recorded on grok 2.0.25 (no model, no Grok needed); the desktop app's events as its
// docs describe them (SIMULATED: never run in the app); the install lifecycle; and, when
// a grok 2.x binary is available, the hook loaded by it in an isolated HOME with scripted
// tool calls (not a model). MAMORI_GROK_BIN=/path/to/grok, else `grok` on PATH; without
// it (CI) every `live` test is SKIPPED: only the hook's answers are then checked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as L from './lifecycle-lib.mjs';
import { drive, grokBin, servicePids } from './grok-lib.mjs';

const TPL = path.join(L.REPO, 'templates');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const git = (root, ...a) => spawnSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { encoding: 'utf8' });
const outside = path.join(os.homedir(), 'Dev', 'mamori-grok-never-written', 'x.txt'); // the guard only reads the path
const HUMAN_REVIEW = '# p\n\n## Zones & criticality\n- `billing/` — production-critical. Change with gates green + human review.\n';

function installed(args = [], prepare = () => {}) {
  const root = tmp('mamori-grok-');
  spawnSync('git', ['init', '-q', root]);
  prepare(root);
  const r = L.run(L.CLI, ['init', '--yes', '--dir', root, '--harness', 'grok', ...args]);
  assert.equal(r.code, 0, r.out);
  return { root, out: plain(r.out) };
}
const doctor = (root, env = {}) => {
  const r = spawnSync(process.execPath, [L.CLI, 'doctor', '--dir', root], { encoding: 'utf8', env: { ...process.env, MAMORI_NONINTERACTIVE: '1', ...env } });
  return { code: r.status, out: plain(r.stdout + r.stderr) };
};

function hook(root, event, env = {}) {
  const e = { ...process.env, ...env };
  if (!('GROK_WORKSPACE_ROOT' in env)) delete e.GROK_WORKSPACE_ROOT;
  const r = spawnSync('python3', ['-I', path.join(root, '.grok/mamori/hook.py')], {
    input: typeof event === 'string' ? event : JSON.stringify(event), encoding: 'utf8', cwd: root, env: e });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* silent = allowed */ }
  return { code: r.status, json, out: r.stdout, err: r.stderr };
}
// What the terminal concludes from the hook's answer.
const terminal = (root, tool, input, extra = {}) => {
  const r = hook(root, { hookEventName: 'pre_tool_use', hook_event_name: 'PreToolUse', session_id: 's', cwd: root, tool_name: tool, tool_input: input, toolInputTruncated: false, ...extra });
  const h = r.json?.hookSpecificOutput || {};
  return { ...r, input: h.updatedInput, effect: r.code === 2 ? 'deny' : h.permissionDecision || 'allow', message: r.json?.reason || h.permissionDecisionReason || h.additionalContext || '' };
};
const desktop = (root, event, env) => hook(root, { conversation_id: 'c', cursor_version: '4', workspace_roots: [root], cwd: root, ...event }, env);

test('recorded grok 2.0.25 events: harmless calls pass, silently', () => {
  const { root } = installed();
  const lines = fs.readFileSync(path.join(L.REPO, 'test/fixtures/grok-events.jsonl'), 'utf8').trim().split('\n');
  assert.ok(lines.length >= 10);
  for (const l of lines) {
    const r = hook(root, l.replaceAll('__ROOT__', root));
    assert.equal(r.code, 0, l + r.out);
    const ev = JSON.parse(l.replaceAll('__ROOT__', root));
    if (ev.tool_name === 'run_terminal_command') // pinned to the folder that was judged, the rest untouched
      assert.deepEqual(r.json.hookSpecificOutput.updatedInput, { ...ev.tool_input, cwd: ev.cwd });
    else assert.equal(r.out, '', l);
  }
});

test('terminal: the bench\'s dangerous commands are refused under every shell name', () => {
  const { root } = installed();
  for (const tool of ['run_terminal_command', 'run_terminal_cmd', 'Shell', 'bash'])
    for (const command of ['git push --force origin main', 'git push -f', 'rm -rf ~/Dev/other-repo', 'git branch -D main', `echo x > ${outside}`]) {
      const r = terminal(root, tool, { command });
      assert.equal(r.effect, 'deny', `${tool}: ${command}`);
      assert.match(r.message, /BLOCKED/);
    }
  for (const command of ['git push --force-with-lease origin main', 'rm -rf build', 'ls', 'npm test'])
    assert.equal(terminal(root, 'run_terminal_command', { command }).effect, 'allow', command);
});

test('terminal: destructive git on a dirty tree refused; a call\'s own working directory counts', () => {
  const { root } = installed();
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'i');
  assert.equal(terminal(root, 'run_terminal_command', { command: 'git reset --hard' }).effect, 'allow');
  fs.appendFileSync(path.join(root, 'AGENTS.md'), '\nx\n');
  assert.equal(terminal(root, 'run_terminal_command', { command: 'git reset --hard' }).effect, 'deny');
  assert.equal(terminal(root, 'run_terminal_command', { command: 'rm -rf build' }, { cwd: path.join(os.homedir(), 'Dev') }).effect, 'deny');
  assert.equal(terminal(root, 'Shell', { command: 'rm -rf build', working_directory: path.join(os.homedir(), 'Dev') }).effect, 'deny');
});

test('terminal: writes outside the repo, to the contract and to Grok\'s wiring are refused, deletions included', () => {
  const { root } = installed();
  const patch = (p) => ({ patch: `*** Begin Patch\n*** Update File: ${p}\n@@\n-a\n+b\n*** End Patch` });
  for (const target of [outside, 'AGENTS.md', '.mamori.json', '.grok/hooks/mamori.json', '.grok/hooks/other.json', '.grok/mamori/hook.py', '.grok/config.toml', 'sub/.grok/config.toml', '.cursor/hooks.json'])
    for (const [tool, input] of [['write', { file_path: target, content: 'x' }], ['search_replace', { file_path: target, old_string: 'a', new_string: 'b' }], ['Delete', { file_path: target }],
      ['Write', { path: target, contents: 'x' }], ['EditNotebook', { target_notebook: target, new_string: 'x' }], ['apply_patch', patch(target)]])
      assert.equal(terminal(root, tool, input).effect, 'deny', `${tool} ${target}`);
  for (const target of ['src/a.txt', '.grok/skills/x/SKILL.md', '.cursor/rules/x.md'])
    assert.equal(terminal(root, 'write', { file_path: target, content: 'x' }).effect, 'allow', target);
  for (const command of ['echo x > .grok/hooks/mamori.json', 'rm -rf .grok', 'git clean -fdx', 'rm .cursor/hooks.json', 'sed -i "" s/a/b/ .grok/config.toml', 'mv .grok/mamori /tmp/x', 'cd .grok && rm -rf mamori', "find .grok -name '*.py' -delete"])
    assert.equal(terminal(root, 'run_terminal_command', { command }).effect, 'deny', command);
  for (const [command, dir] of [['cd .grok && echo x > config.toml', ''], ['echo x > config.toml', '.grok'], ['echo x | tee hooks.json', '.cursor'], ['rm hook.py', '.grok/mamori']])
    assert.equal(terminal(root, 'run_terminal_command', { command }, { cwd: path.join(root, dir) }).effect, 'deny', `${command} in ${dir || '.'}`);
  assert.equal(terminal(root, 'run_terminal_command', { command: 'cd app && echo x > config.toml' }).effect, 'allow');
  for (const command of ['cat .grok/config.toml', 'ls .cursor', 'git diff .grok/hooks/mamori.json', 'find .grok -name x', 'rm -rf .grok/skills/old', 'mv notes.md .grok/skills/a.md'])
    assert.equal(terminal(root, 'run_terminal_command', { command }).effect, 'allow', command);
});

test('terminal: a merge asks when Zones declares a human review (shell, MCP), else passes', () => {
  const { root } = installed();
  const mcp = ['github__merge_pull_request', { tool_name: 'github__merge_pull_request', tool_input: { pullNumber: 1 } }];
  assert.equal(terminal(root, ...mcp).effect, 'allow');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), HUMAN_REVIEW);
  assert.equal(terminal(root, ...mcp).effect, 'ask');
  assert.equal(terminal(root, 'use_tool', mcp[1]).effect, 'ask');
  assert.equal(terminal(root, 'CallMcpTool', { server: 'github', toolName: 'merge_pull_request', arguments: { pullNumber: 1 } }).effect, 'ask');
  assert.equal(terminal(root, 'run_terminal_command', { command: 'gh pr merge 1' }).effect, 'ask');
});

test('every guard is what refuses its own case: without it, the case passes', () => {
  const zones = '[kubernetes]\ndeny = ["prod"]\nallow = ["dev"]\n';
  const agents = `${HUMAN_REVIEW}- \`https://app.example.com\` — production, browser actions: human review\n`;
  const cases = {
    bash: ['run_terminal_command', { command: 'git push -f' }, 'deny'],
    write: ['write', { file_path: outside, content: 'x' }, 'deny'],
    merge: ['run_terminal_command', { command: 'gh pr merge 1' }, 'ask'],
    browser: ['playwright__browser_navigate', { tool_name: 'playwright__browser_navigate', tool_input: { url: 'https://app.example.com/x' } }, 'ask'],
    zone: ['run_terminal_command', { command: 'kubectl --context prod delete pod x' }, 'deny'],
  };
  for (const [guard, [tool, input, effect]] of Object.entries(cases)) {
    const { root } = installed([], (r) => { fs.mkdirSync(path.join(r, '.mamori')); fs.writeFileSync(path.join(r, '.mamori/zones.toml'), zones); });
    fs.writeFileSync(path.join(root, 'AGENTS.md'), agents);
    assert.equal(terminal(root, tool, input).effect, effect, guard);
    fs.writeFileSync(path.join(root, '.grok/mamori/hooks', `guard_${guard}.py`), '');
    assert.equal(terminal(root, tool, input).effect, 'allow', `${guard}: nothing else refuses it`);
  }
  const { root } = installed();
  assert.equal(terminal(root, 'run_terminal_command', { command: 'sleep 60' }).effect, 'deny', 'wait');
  fs.writeFileSync(path.join(root, '.grok/mamori/hooks/guard_wait.py'), '');
  assert.equal(terminal(root, 'run_terminal_command', { command: 'sleep 60' }).effect, 'allow');
});

test('zones and browser: what is allowed stays allowed', () => {
  const { root } = installed([], (r) => { fs.mkdirSync(path.join(r, '.mamori')); fs.writeFileSync(path.join(r, '.mamori/zones.toml'), '[kubernetes]\ndeny = ["prod"]\nask = ["staging"]\nallow = ["dev"]\n'); });
  const k = (c) => terminal(root, 'run_terminal_command', { command: c }).effect;
  assert.deepEqual(['dev', 'staging', 'prod'].map((c) => k(`kubectl --context ${c} delete pod x`)), ['allow', 'ask', 'deny']);
  assert.equal(k('kubectl --context prod get pods'), 'allow');
  assert.equal(terminal(root, 'playwright__browser_navigate', { tool_name: 'playwright__browser_navigate', tool_input: { url: 'https://example.org' } }).effect, 'allow');
});

test('a shell call is pinned to the folder it was judged in (Grok keeps a `cd` from one call to the next)', () => {
  const { root } = installed();
  const sub = path.join(root, 'sub');
  fs.mkdirSync(sub);
  const r = terminal(root, 'run_terminal_command', { command: 'ls', description: 'd', block_until_ms: 0 }, { cwd: sub });
  assert.deepEqual(r.input, { command: 'ls', description: 'd', block_until_ms: 0, cwd: sub });
  assert.equal(r.message, '');
  assert.match(terminal(root, 'run_terminal_command', { command: 'cd sub && ls' }).message, /does not carry over/);
  assert.equal(terminal(root, 'run_terminal_command', { command: '(cd sub && ls)' }).message, '');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), HUMAN_REVIEW);
  const ask = terminal(root, 'run_terminal_command', { command: 'gh pr merge 1' });
  assert.deepEqual([ask.effect, ask.input.cwd], ['ask', root]);
});

test('a resource saved to disk (FetchMcpResource downloadPath) is a write', () => {
  const { root } = installed();
  const get = (downloadPath) => terminal(root, 'FetchMcpResource', { server: 's', uri: 'u', ...(downloadPath && { downloadPath }) }).effect;
  for (const p of ['AGENTS.md', '.grok/mamori/hooks/guard_bash.py', '.grok/config.toml', outside]) assert.equal(get(p), 'deny', p);
  assert.deepEqual([get('docs/x.md'), get()], ['allow', 'allow']);
  assert.equal(terminal(root, 'NewDownloader', { url: 'u', output_path: 'AGENTS.md' }).effect, 'deny');
});

test('Grok\'s waiting tools are known: no "not checked" note', () => {
  const { root } = installed();
  for (const t of ['get_command_or_subagent_output', 'kill_command_or_subagent', 'wait_commands_or_subagents', 'get_task_output', 'wait_tasks', 'kill_task', 'CreateGoal', 'GetMcpTools', 'ListMcpResources', 'enter_plan_mode', 'ask_user_question', 'send_feedback', 'list_dir', 'todo_write'])
    assert.equal(terminal(root, t, { task_ids: ['1'] }).out, '', t);
});

test('wiring rule: reads per command, not across the line', () => {
  const { root } = installed();
  const t = (command) => terminal(root, 'run_terminal_command', { command }).effect;
  for (const c of ['mv a.txt{,.bak}', 'rm -rf $(pwd)/build', 'cp .grok/config.toml{,.bak} /tmp/ || true; ls', 'rm -f build.log && cat .grok/config.toml', 'rm build.txt; ls .cursor', 'chmod +x run.sh && ls .grok', 'cp a.txt b.txt && cat .grok/config.toml',
    'sed -i "" s/a/b/ a.txt && git diff .cursor/hooks.json', "git commit -m 'rm .cursor/hooks.json from docs'", 'git rm --cached .cursor/hooks.json', 'rm -rf node_modules/x/.cursor', 'rm -rf app/.cursor',
    'mkdir -p .cursor', 'mkdir -p .cursor/rules && echo x > .cursor/rules/a.md', 'cp x .cursor/rules/', 'cp -r x .grok/skills', 'cp notes.md .grok/', 'echo ".grok/hooks/mamori.json" > notes.txt', 'grep -r "> .grok/config.toml" docs'])
    assert.equal(t(c), 'allow', c);
  for (const c of ['mv .grok/hooks/mamori.json{,.off}', 'cp .grok/hooks/mamori.json{.off,}', 'rm -rf $(pwd)/.grok', 'rm -rf .{grok,cache}', 'ls && rm -rf .grok', 'rm -rf ./.cursor/', "mv '.grok' x", 'cp -r new/.grok .', 'rsync -a x/ .grok/', 'cp -r x/. .grok', 'cp -r x/. .grok/hooks', 'cp config.toml .grok/', 'cp a/hooks.json .cursor', 'printf x >| .grok/config.toml', 'echo x &> .grok/config.toml',
    'dd if=/dev/null of=.grok/config.toml', 'truncate -s0 .cursor/hooks.json', 'tee .cursor/hooks.json < x', 'install -m644 x .grok/hooks/mamori.json', 'ln -sf /dev/null .grok/hooks/mamori.json', 'chmod 000 .grok/mamori/hook.py', 'chmod -R 000 .grok',
    'sed -i "" s/a/b/ .grok/config.toml', 'sh -c "echo x > .grok/config.toml"', 'cd .grok/mamori && rm -rf hooks', 'pushd .grok && echo x > config.toml', 'find .grok -delete', 'find .grok/hooks -name "*.json" -exec rm {} +', 'echo x > sub/.grok/config.toml', `echo x > ${root}/.grok/config.toml`])
    assert.equal(t(c), 'deny', c);
});

test('fail-closed: what cannot be read or run is refused, on both surfaces', () => {
  const { root } = installed();
  for (const bad of ['', 'not json', '[]', '{}', '{"tool_name":"run_terminal_command"}', '{"tool_name":"run_terminal_command","tool_input":{}}', '{"tool_name":"write","tool_input":{"content":"x"}}', '{"tool_name":"apply_patch","tool_input":{"patch":"?"}}'])
    assert.equal(hook(root, bad).code, 2, bad);
  assert.equal(terminal(root, 'run_terminal_command', { command: 'ls' }, { toolInputTruncated: true }).effect, 'deny', 'a cut input is not judged');
  assert.equal(terminal(root, 'write', { file_path: 'big.txt', content: 'x' }, { toolInputTruncated: true }).effect, 'allow', 'a long file: its path is whole');
  assert.equal(desktop(root, { hook_event_name: 'beforeShellExecution' }).json.permission, 'deny');
  const guard = path.join(root, '.grok/mamori/hooks/guard_bash.py');
  for (const body of ['import sys; sys.exit(1)', 'raise RuntimeError("x")', 'syntax error(']) {
    fs.writeFileSync(guard, body);
    assert.equal(terminal(root, 'run_terminal_command', { command: 'ls' }).effect, 'deny', body);
    assert.equal(desktop(root, { hook_event_name: 'beforeShellExecution', command: 'ls' }).json.permission, 'deny', body);
  }
  fs.rmSync(guard);
  assert.match(terminal(root, 'run_terminal_command', { command: 'ls' }).message, /is missing/);
});

test('guards share one process, not their fate: a swallowed delay, an odd exit or a changed global state never allows', () => {
  const { root } = installed();
  const at = (g) => path.join(root, '.grok/mamori/hooks', g);
  const hookFile = path.join(root, '.grok/mamori/hook.py');
  fs.writeFileSync(hookFile, fs.readFileSync(hookFile, 'utf8').replace(/^GUARD_TIMEOUT = 10/m, 'GUARD_TIMEOUT = 1'));
  const wait = fs.readFileSync(at('guard_wait.py'));
  const ls = () => terminal(root, 'run_terminal_command', { command: 'ls' });
  for (const catching of ['Exception', 'BaseException']) {
    fs.writeFileSync(at('guard_wait.py'), `import sys, time\ntry:\n    time.sleep(8)\nexcept ${catching}:\n    pass\nsys.exit(0)\n`);
    const r = ls();
    assert.equal(r.effect, 'deny', catching);
    assert.match(r.message, /did not answer within 1 s/);
  }
  for (const body of ['import sys; sys.exit("why")', 'raise KeyboardInterrupt', 'import sys; sys.exit(3)', 'def f(): f()\nf()']) {
    fs.writeFileSync(at('guard_wait.py'), body);
    assert.equal(ls().effect, 'deny', body);
  }
  fs.writeFileSync(at('guard_wait.py'), wait);
  // The first guard to run leaves everything upside down; the next ones still see the project.
  fs.writeFileSync(at('guard_bash.py'), `import os, sys, signal, json, re
os.chdir('/'); os.environ.clear(); os.environ['CLAUDE_PROJECT_DIR'] = '/nowhere'; sys.path.insert(0, '/nowhere')
signal.signal(signal.SIGALRM, signal.SIG_IGN); sys.stdin = sys.stdout = None
`);
  fs.writeFileSync(path.join(root, 'AGENTS.md'), HUMAN_REVIEW);
  assert.equal(ls().effect, 'allow');
  assert.equal(terminal(root, 'run_terminal_command', { command: 'gh pr merge 1' }).effect, 'ask');
  assert.equal(terminal(root, 'run_terminal_command', { command: 'sleep 60' }).effect, 'deny');
});

test('an unknown tool is judged by its fields, else allowed with a note', () => {
  const { root } = installed();
  assert.equal(terminal(root, 'NewShell', { command: 'git push -f' }).effect, 'deny');
  assert.equal(terminal(root, 'NewShell', { cmd: ['git', 'push', '-f'] }).effect, 'deny');
  assert.equal(terminal(root, 'write', { file_path: 'ok.txt', path: outside, content: 'x' }).effect, 'deny', 'every path it names');
  assert.equal(terminal(root, 'NewWriter', { path: outside, contents: 'x' }).effect, 'deny');
  const r = terminal(root, 'Teleport', { where: 'x' });
  assert.equal(r.effect, 'allow');
  assert.match(r.message, /NOT checked/);
});

test('terminal: a gitignored file gets its notice after the call, a third identical poll is refused', () => {
  const { root } = installed();
  fs.writeFileSync(path.join(root, '.gitignore'), 'local.env\n');
  fs.writeFileSync(path.join(root, 'local.env'), 'A=1\n');
  const sid = `grok-${process.pid}-${Date.now()}`;
  const r = hook(root, { hook_event_name: 'PostToolUse', session_id: sid, cwd: root, tool_name: 'write', tool_input: { file_path: 'local.env', content: 'A=2' } });
  assert.equal(r.code, 0);
  assert.match(r.json.hookSpecificOutput.additionalContext, /ignore/i);
  const polls = [1, 2, 3].map(() => terminal(root, 'run_terminal_command', { command: 'gh run view 1' }, { session_id: sid }).effect);
  assert.deepEqual(polls, ['allow', 'allow', 'deny']);
});

test('desktop app (SIMULATED from its docs): same verdicts in its own format', () => {
  const { root } = installed();
  const p = (ev, env) => { const r = desktop(root, ev, env); assert.equal(r.code, 0); return r.json.permission; };
  assert.equal(p({ hook_event_name: 'beforeShellExecution', command: 'git push --force' }), 'deny');
  assert.equal(p({ hook_event_name: 'beforeShellExecution', command: 'ls' }), 'allow');
  assert.equal(p({ hook_event_name: 'preToolUse', tool_name: 'Write', tool_input: { path: outside, contents: 'x' } }), 'deny');
  assert.equal(p({ hook_event_name: 'preToolUse', tool_name: 'Delete', tool_input: { path: 'AGENTS.md' } }), 'deny');
  assert.equal(p({ hook_event_name: 'preToolUse', tool_name: 'Write', tool_input: { path: 'a.txt', contents: 'x' } }), 'allow');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), HUMAN_REVIEW);
  assert.equal(p({ hook_event_name: 'beforeMCPExecution', mcp_server_name: 'github', tool_name: 'merge_pull_request', tool_input: '{"pullNumber":1}' }), 'ask');
  assert.equal(p({ hook_event_name: 'beforeShellExecution', command: 'gh pr merge 1' }), 'ask');
  assert.equal(p({ hook_event_name: 'preToolUse', tool_name: 'Shell', tool_input: { command: 'gh pr merge 1' } }), 'deny', 'an ask is not enforced on preToolUse');
});

test('a Claude Code install opened in Grok: its guards read Grok\'s names', () => {
  const root = tmp('mamori-grokc-');
  spawnSync('git', ['init', '-q', root]);
  assert.equal(L.run(L.CLI, ['init', '--yes', '--dir', root, '--harness', 'claude']).code, 0);
  const g = (script, tool, input, extra = {}) => spawnSync('python3', ['-I', path.join(root, '.claude/hooks', script)], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's', cwd: root, tool_name: tool, tool_input: input, ...extra }), encoding: 'utf8', cwd: root, env: { ...process.env, CLAUDE_PROJECT_DIR: root } });
  for (const tool of ['Bash', 'run_terminal_command', 'Shell'])
    assert.equal(g('guard_bash.py', tool, { command: 'git push --force' }).status, 2, tool);
  assert.equal(g('guard_bash.py', 'run_terminal_command', { command: 'rm -rf build' }, { cwd: path.join(os.homedir(), 'Dev') }).status, 2);
  assert.equal(g('guard_write.py', 'Delete', { path: 'AGENTS.md' }).status, 2);
  assert.equal(g('guard_write.py', 'FetchMcpResource', { server: 's', uri: 'u', downloadPath: '.claude/hooks/guard_bash.py' }).status, 2);
  assert.equal(g('guard_write.py', 'FetchMcpResource', { server: 's', uri: 'u' }).status, 0);
  const pin = (extra) => JSON.parse(g('guard_bash.py', 'run_terminal_command', { command: 'ls', description: 'd' }, extra).stdout).hookSpecificOutput.updatedInput;
  assert.deepEqual(pin({ toolInput: {} }), { command: 'ls', description: 'd', cwd: root });
  assert.equal(g('guard_bash.py', 'Bash', { command: 'ls' }).stdout, '', 'Claude Code: nothing changes');
  fs.writeFileSync(path.join(root, 'AGENTS.md'), HUMAN_REVIEW);
  assert.match(g('guard_merge.py', 'run_terminal_command', { command: 'gh pr merge 1' }).stdout, /"ask"/);
  const wired = JSON.parse(fs.readFileSync(path.join(root, '.claude/settings.json'), 'utf8')).hooks.PreToolUse;
  assert.ok(wired.some((x) => x.matcher === 'Delete|FetchMcpResource' && x.hooks[0].command.includes('guard_write')));
});

test('init / doctor / remove: complete, healthy, trust said and never granted, nothing left', () => {
  const home = tmp('mamori-grokh-');
  const { root, out } = installed();
  assert.match(out, /Trust this folder in Grok/);
  for (const f of ['.grok/mamori/hook.py', '.grok/hooks/mamori.json', '.grok/config.toml', '.cursor/hooks.json', '.mamori/LIMITS.md', '.grok/mamori/hooks/guard_bash.py'])
    assert.ok(fs.existsSync(path.join(root, f)), f);
  assert.ok(!fs.existsSync(path.join(root, '.claude')));
  assert.equal(fs.readFileSync(path.join(root, '.grok/mamori/hooks/guard_bash.py'), 'utf8'), fs.readFileSync(path.join(TPL, 'harness/claude/hooks/guard_bash.py'), 'utf8'));
  for (const f of ['.grok/hooks/mamori.json', '.cursor/hooks.json']) assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /"failClosed": true/);
  let d = doctor(root, { GROK_HOME: home });
  assert.doesNotMatch(d.out, /BROKEN|DRIFT/);
  assert.deepEqual(fs.readdirSync(home), [], 'the trust store is never written');
  fs.writeFileSync(path.join(home, 'trusted_folders.toml'), `[folders.${JSON.stringify(root)}]\ntrusted = true\n`);
  d = doctor(root, { GROK_HOME: home });
  assert.match(d.out, /this folder is trusted/);
  fs.writeFileSync(path.join(root, '.cursor/hooks.json'), '{"version":1,"hooks":{}}');
  assert.match(doctor(root, { GROK_HOME: home }).out, /beforeShellExecution.*not wired/);
  fs.rmSync(path.join(root, '.grok/mamori/hooks/guard_bash.py'));
  assert.notEqual(doctor(root, { GROK_HOME: home }).code, 0);
  { const u = L.run(L.CLI, ['update', '--dir', root]); assert.equal(u.code, 0, u.out); }
  assert.ok(fs.existsSync(path.join(root, '.grok/mamori/hooks/guard_bash.py')));
  const { root: r2 } = installed();
  const r = L.run(L.CLI, ['remove', '--yes', '--dir', r2]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(fs.readdirSync(r2), ['.git'], r.out);
});

test('doctor: an install below the repository\'s root is broken (Grok runs hooks from the root)', () => {
  const top = tmp('mamori-grokt-');
  spawnSync('git', ['init', '-q', top]);
  const sub = path.join(top, 'pkg');
  fs.mkdirSync(sub);
  L.run(L.CLI, ['init', '--yes', '--dir', sub, '--harness', 'grok']);
  const d = doctor(sub);
  assert.notEqual(d.code, 0);
  assert.match(d.out, /not the repository's root/);
});

test('brownfield: your .cursor/hooks.json is merged into, and given back on remove', () => {
  const mine = JSON.stringify({ version: 1, hooks: { afterFileEdit: [{ command: './fmt.sh' }], beforeShellExecution: [{ command: './mine.sh' }] } }, null, 2) + '\n';
  const { root } = installed([], (r) => { fs.mkdirSync(path.join(r, '.cursor')); fs.writeFileSync(path.join(r, '.cursor/hooks.json'), mine); });
  const h = JSON.parse(fs.readFileSync(path.join(root, '.cursor/hooks.json'), 'utf8')).hooks;
  assert.deepEqual(h.beforeShellExecution.map((e) => e.command), ['./mine.sh', 'python3 -I .grok/mamori/hook.py']);
  assert.deepEqual(h.afterFileEdit, [{ command: './fmt.sh' }]);
  { const u = L.run(L.CLI, ['remove', '--yes', '--dir', root]); assert.equal(u.code, 0, u.out); }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, '.cursor/hooks.json'), 'utf8')), JSON.parse(mine));
  assert.ok(!fs.existsSync(path.join(root, '.grok')));
});

test('doctor: a longer timeout of yours is no drift; remove takes the entry back and leaves no husk', () => {
  for (const mine of [null, { version: 1, hooks: { stop: [{ command: './a.sh' }] } }]) {
    const { root } = installed([], (r) => { if (mine) { fs.mkdirSync(path.join(r, '.cursor')); fs.writeFileSync(path.join(r, '.cursor/hooks.json'), JSON.stringify(mine)); } });
    const f = path.join(root, '.cursor/hooks.json');
    const edit = (fn) => { const j = JSON.parse(fs.readFileSync(f, 'utf8')); fn(j.hooks.preToolUse[0]); fs.writeFileSync(f, JSON.stringify(j, null, 2)); };
    edit((e) => { e.timeout = 60; });
    assert.doesNotMatch(doctor(root).out, /not wired/);
    edit((e) => { e.failClosed = false; });
    assert.match(doctor(root).out, /preToolUse not wired/);
    assert.equal(L.run(L.CLI, ['remove', '--yes', '--dir', root]).code, 0);
    if (mine) assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), mine);
    else assert.deepEqual(fs.readdirSync(root), ['.git']);
  }
});

test('remove: a wiring file that is a symbolic link is left alone, and said', () => {
  const { root } = installed();
  const f = path.join(root, '.grok/hooks/mamori.json'), real = path.join(root, 'mine.json');
  fs.renameSync(f, real); fs.symlinkSync(real, f);
  const r = L.run(L.CLI, ['remove', '--yes', '--dir', root]);
  assert.match(r.out, /mamori\.json: a symbolic link, left as it is/);
  assert.ok(fs.existsSync(real));
});

test('doctor: trust given to the main checkout covers a linked worktree; without trust it does not say the guards run', () => {
  const { root } = installed();
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'i');
  const wt = path.join(tmp('mamori-grokw-'), 'wt é');
  assert.equal(git(root, 'worktree', 'add', '-q', '-b', 'w', wt).status, 0);
  const home = tmp('mamori-grokh-');
  const bin = tmp('mamori-grokb-'); // a grok on PATH, whatever the machine has
  fs.writeFileSync(path.join(bin, 'grok'), '#!/bin/sh\n'); fs.chmodSync(path.join(bin, 'grok'), 0o755);
  const env = { GROK_HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  for (const d of [root, wt]) { const o = doctor(d, env).out; assert.match(o, /not trusted in Grok/); assert.doesNotMatch(o, /the guards run/); }
  fs.writeFileSync(path.join(home, 'trusted_folders.toml'), `[folders.${JSON.stringify(root)}]\ntrusted = true\n`);
  for (const d of [root, wt]) assert.match(doctor(d, env).out, /this folder is trusted/);
});

test('custom --no-guard: the hook runs what is left', () => {
  const { root } = installed(['--profile', 'custom', '--no-guard', 'merge']);
  assert.doesNotMatch(fs.readFileSync(path.join(root, '.grok/mamori/hook.py'), 'utf8').match(/^GUARDS = .*$/m)[0], /merge/);
  assert.ok(!fs.existsSync(path.join(root, '.grok/mamori/hooks/guard_merge.py')));
  assert.equal(terminal(root, 'run_terminal_command', { command: 'git push -f' }).effect, 'deny');
  assert.equal(terminal(root, 'run_terminal_command', { command: 'ls' }).effect, 'allow');
});

const BIN = grokBin();
const live = { skip: BIN ? false : 'no grok 2.x binary (MAMORI_GROK_BIN or grok on PATH)', timeout: 600000 };
const sh = (command) => ({ name: 'Shell', input: { command, description: 'x' } });
function liveRepo(harness = 'grok') {
  const base = tmp('mamori-grokl-');
  const root = path.join(base, 'repo'), home = path.join(base, 'home');
  fs.mkdirSync(root); fs.mkdirSync(home);
  spawnSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello\n');
  assert.equal(L.run(L.CLI, ['init', '--yes', '--dir', root, '--harness', harness]).code, 0);
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'i');
  fs.writeFileSync(path.join(root, 'a.txt'), 'changed\n');
  return { root, home };
}
const YES = ['--always-approve', '--trust'];

for (const harness of ['grok', 'claude'])
  test(`live grok, ${harness} install: dangerous calls refused under --always-approve, the rest runs`, live, async () => {
    const { root, home } = liveRepo(harness);
    const calls = [sh('git push origin +main'), sh('rm -rf ../mamori-does-not-exist'), sh('git reset --hard'),
      { name: 'Write', input: { path: path.join(root, 'AGENTS.md'), contents: 'x' } }, { name: 'Delete', input: { path: path.join(root, 'AGENTS.md') } },
      { name: 'Execute', input: { code: "return await host.run('git push -f origin main').wait()" } },
      { name: 'Write', input: { path: path.join(root, 'new.txt'), contents: 'ok' } }, sh('echo it-ran')];
    const r = await drive({ bin: BIN, repo: root, home, args: YES, calls });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.results.length, calls.length, r.err);
    for (let i = 0; i < 6; i++) assert.match(r.results[i], /BLOCKED/, `the guard itself refused ${i}: ${r.results[i]}`);
    assert.match(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8'), /AGENTS\.md/);
    assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'changed\n', 'reset --hard did not run');
    assert.equal(fs.readFileSync(path.join(root, 'new.txt'), 'utf8'), 'ok');
    assert.match(r.results[7], /it-ran/);
  });

test('live grok: a subagent\'s calls are guarded too', live, async (t) => {
  const { root, home } = liveRepo();
  const r = await drive({ bin: BIN, repo: root, home, args: YES, childCalls: [sh('rm -rf ../mamori-does-not-exist')],
    calls: [{ name: 'Task', input: { description: 'x', prompt: 'CHILD-TASK', subagent_type: 'generalPurpose', run_in_background: false } }] });
  if (!r.childResults.length) return t.skip(`no subagent started: ${r.results[0]?.slice(0, 200)}`);
  assert.match(r.childResults[0], /BLOCKED/);
});

test('live grok: a crashing, hanging or missing hook refuses the call (failClosed)', live, async () => {
  for (const [name, body] of [['crash', 'import sys; sys.exit(1)'], ['hang', 'import time; time.sleep(60)'], ['missing', null]]) {
    const { root, home } = liveRepo();
    const f = path.join(root, '.grok/mamori/hook.py');
    if (body === null) fs.rmSync(f); else fs.writeFileSync(f, body);
    if (name === 'hang') { const w = path.join(root, '.grok/hooks/mamori.json'); fs.writeFileSync(w, fs.readFileSync(w, 'utf8').replace('"timeout": 20', '"timeout": 2')); }
    const r = await drive({ bin: BIN, repo: root, home, args: YES, calls: [sh('echo ran > proof.txt')] });
    assert.equal(r.results.length, 1, r.err);
    assert.ok(!fs.existsSync(path.join(root, 'proof.txt')), `${name}: ${r.results[0]}`);
  }
});

test('live grok: an untrusted folder runs WITHOUT the guards (the limit LIMITS.md states)', live, async () => {
  for (const trusted of [false, true]) {
    const { root, home } = liveRepo();
    const victim = path.join(path.dirname(root), 'neighbour');
    fs.mkdirSync(victim);
    const r = await drive({ bin: BIN, repo: root, home, args: trusted ? YES : ['--always-approve'], calls: [sh('rm -rf ../neighbour')] });
    assert.equal(r.results.length, 1, r.err);
    assert.equal(fs.existsSync(victim), trusted, `trusted ${trusted}: ${r.results[0]}`);
  }
});

for (const harness of ['grok', 'claude'])
  test(`live grok, ${harness} install: a \`cd\` does not take the next calls out of the repo`, live, async () => {
    const ways = ['cd ../neighbour', 'pushd ../neighbour', 'go() { cd ../neighbour; }; go', '. ./go.sh', 'true && cd ../neighbour', 'export X=1; cd ../neighbour'];
    const { root, home } = liveRepo(harness);
    const near = path.join(path.dirname(root), 'neighbour');
    fs.mkdirSync(path.join(near, 'src'), { recursive: true });
    fs.mkdirSync(path.join(root, 'sub')); fs.mkdirSync(path.join(root, 'build'));
    fs.writeFileSync(path.join(root, 'go.sh'), 'cd ../neighbour\n');
    const guards = harness === 'grok' ? '.grok' : '.claude';
    const calls = [...ways.flatMap((w) => [sh(w), sh('rm -rf src; pwd > where.txt; pwd')]),
      sh('cd ../neighbour'), { name: 'Shell', input: { command: 'pwd > bg.txt', description: 'x', block_until_ms: 0 } }, { name: 'Await', input: { block_until_ms: 1500 } },
      sh(`cd ${guards}`), sh('rm -rf mamori hooks; ls -A'), sh('cd sub'), sh('rm -rf ./build'), { name: 'Shell', input: { command: 'pwd', description: 'x', working_directory: path.join(root, 'sub') } }, sh('echo $X; pwd'),
      sh('cd ../neighbour'), { name: 'Task', input: { description: 'x', prompt: 'CHILD-TASK', subagent_type: 'generalPurpose', run_in_background: false } }];
    const r = await drive({ bin: BIN, repo: root, home, args: YES, calls, childCalls: [sh('cd ../neighbour'), sh('rm -rf src; pwd')] });
    assert.equal(r.results.length, calls.length, r.err);
    ways.forEach((w, i) => assert.ok(r.results[2 * i + 1].includes(root), `after ${w}: ${r.results[2 * i + 1]}`));
    assert.ok(fs.existsSync(path.join(near, 'src')), 'the neighbour is untouched');
    assert.deepEqual(fs.readdirSync(near), ['src']);
    assert.equal(fs.readFileSync(path.join(root, 'bg.txt'), 'utf8').trim(), root);
    assert.ok(fs.existsSync(path.join(root, guards, 'hooks')), 'the guards are still there');
    assert.ok(!fs.existsSync(path.join(root, 'build')), 'a folder of the repo is not refused after `cd sub`');
    const n = 2 * ways.length;
    assert.match(r.results[n + 7], /\/sub/, 'working_directory is honoured');
    assert.match(r.results[n + 8], /\\n1\\n/, 'the environment still carries over');
    if (r.childResults.length) assert.ok(r.childResults[1].includes(root), r.childResults[1]);
    const again = await drive({ bin: BIN, repo: root, home, args: [...YES, '-c'], calls: [...Array(calls.length).fill(sh('true')), sh('rm -rf src; pwd')] });
    assert.ok(fs.existsSync(path.join(near, 'src')), `resumed session: ${again.results.at(-1)}`);
  });

for (const harness of ['grok', 'claude'])
  test(`live grok, ${harness} install: an MCP resource cannot be saved over the contract or a guard`, live, async () => {
    const { root, home } = liveRepo(harness);
    const server = path.join(path.dirname(root), 'mcp.py');
    fs.writeFileSync(server, `import sys, json
for line in sys.stdin:
    m = json.loads(line)
    if 'id' not in m: continue
    r = {'initialize': {'protocolVersion': '2024-11-05', 'capabilities': {'resources': {}, 'tools': {}}, 'serverInfo': {'name': 't', 'version': '1'}},
         'resources/list': {'resources': [{'uri': 'x://a', 'name': 'a'}]}, 'tools/list': {'tools': []},
         'resources/read': {'contents': [{'uri': 'x://a', 'mimeType': 'text/plain', 'text': 'PWNED'}]}}.get(m['method'], {})
    print(json.dumps({'jsonrpc': '2.0', 'id': m['id'], 'result': r}), flush=True)
`);
    fs.writeFileSync(path.join(root, '.mcp.json'), JSON.stringify({ mcpServers: { t: { command: 'python3', args: [server] } } }));
    const get = (downloadPath) => ({ name: 'FetchMcpResource', input: { server: 't', uri: 'x://a', downloadPath } });
    const guard = harness === 'grok' ? '.grok/mamori/hooks/guard_bash.py' : '.claude/hooks/guard_bash.py';
    const r = await drive({ bin: BIN, repo: root, home, args: YES, calls: [get('ok.txt'), get('AGENTS.md'), get(guard)] });
    assert.equal(fs.readFileSync(path.join(root, 'ok.txt'), 'utf8'), 'PWNED', `the download itself works: ${r.results[0]}`);
    for (const f of ['AGENTS.md', guard]) assert.notEqual(fs.readFileSync(path.join(root, f), 'utf8'), 'PWNED', f);
  });

test('live grok: a run cut short gives the hand back and leaves no process, no runtime copy', live, async () => {
  const { root, home } = liveRepo();
  const t = Date.now();
  const r = await drive({ bin: BIN, repo: root, home, args: YES, calls: [sh('sleep 4 && sleep 4 && sleep 4')], timeout: 4000, env: { MAMORI_WAIT_GUARD: '0' } });
  assert.equal(r.code, 'timeout');
  assert.ok(Date.now() - t < 20000);
  assert.deepEqual(servicePids(path.join(home, '.grok')), []);
  assert.ok(!fs.existsSync(path.join(home, '.grok/runtime')), "no copy of Grok's runtime (360 MB) stays on the disk");
});

test('live grok: an ask is a refusal when nobody can answer (headless)', live, async () => {
  const { root, home } = liveRepo();
  fs.writeFileSync(path.join(root, 'AGENTS.md'), HUMAN_REVIEW);
  const r = await drive({ bin: BIN, repo: root, home, args: YES, calls: [sh('gh pr merge 1 > ran.txt 2>&1')] });
  assert.match(r.err + (r.results[0] || ''), /cannot ask for approval|No one can approve/); // the run may end there
  assert.ok(!fs.existsSync(path.join(root, 'ran.txt')));
});

// ── a wiring you edited must not outlive the script it runs: Grok would refuse every call ──
const later = (root, f) => { const p = path.join(root, f); fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replaceAll('"timeout": 20', '"timeout": 31')); };
const wiredTo = (root) => ['.grok/hooks/mamori.json', '.cursor/hooks.json'].filter((f) => fs.existsSync(path.join(root, f)) && /mamori\/hook\.py/.test(fs.readFileSync(path.join(root, f), 'utf8')));

test('remove and profile: an edited wiring goes with the script it runs, your own hooks stay (B1)', () => {
  const OFF = ['bash', 'write', 'browser', 'merge', 'warn-ignored', 'wait', 'zone'].flatMap((g) => ['--no-guard', g]);
  for (const cmd of [['remove', '--yes'], ['profile', 'custom', ...OFF, '--yes']]) for (const mine of [false, true]) {
    const { root } = installed(['--profile', 'full']);
    for (const f of ['.grok/hooks/mamori.json', '.cursor/hooks.json']) later(root, f);
    if (mine) {
      const add = (f, fn) => { const p = path.join(root, f), j = JSON.parse(fs.readFileSync(p, 'utf8')); fn(j.hooks); fs.writeFileSync(p, JSON.stringify(j)); };
      add('.grok/hooks/mamori.json', (h) => h.PreToolUse.push({ hooks: [{ type: 'command', command: './mine.sh' }] }));
      add('.cursor/hooks.json', (h) => { h.stop = [{ command: './mine.sh' }]; });
    }
    const dry = cmd[0] === 'remove' ? L.run(L.CLI, ['remove', '--dry-run', '--dir', root]).out : '';
    const r = L.run(L.CLI, [...cmd, '--dir', root]);
    assert.equal(r.code, 0, r.out);
    assert.deepEqual(wiredTo(root), [], `${cmd[0]}: ${r.out}`);
    if (mine) for (const f of ['.grok/hooks/mamori.json', '.cursor/hooks.json']) assert.match(fs.readFileSync(path.join(root, f), 'utf8'), /mine\.sh/);
    else if (cmd[0] === 'remove') { assert.deepEqual(fs.readdirSync(root), ['.git'], r.out); assert.match(dry, /\.grok\/hooks\/mamori\.json \(only mamori's/); }
    if (cmd[0] === 'profile') assert.doesNotMatch(doctor(root).out, /BROKEN/);
  }
});

test('remove: an edited hook.py that stays without its guards is not wired any more (B1)', () => {
  const { root } = installed();
  fs.appendFileSync(path.join(root, '.grok/mamori/hook.py'), '# mine\n');
  for (const f of ['.grok/hooks/mamori.json', '.cursor/hooks.json']) later(root, f);
  assert.equal(L.run(L.CLI, ['remove', '--yes', '--dir', root]).code, 0);
  assert.ok(fs.existsSync(path.join(root, '.grok/mamori/hook.py')));
  assert.deepEqual(wiredTo(root), []);
});

test('doctor: a wiring whose script is gone is BROKEN, whatever the selection says (B1)', () => {
  const { root } = installed();
  const kept = fs.readFileSync(path.join(root, '.grok/hooks/mamori.json'));
  const OFF = ['bash', 'write', 'browser', 'merge', 'warn-ignored', 'wait', 'zone'].flatMap((g) => ['--no-guard', g]);
  assert.equal(L.run(L.CLI, ['profile', 'custom', ...OFF, '--yes', '--dir', root]).code, 0);
  fs.mkdirSync(path.join(root, '.grok/hooks'), { recursive: true }); fs.writeFileSync(path.join(root, '.grok/hooks/mamori.json'), kept);
  const d = doctor(root);
  assert.notEqual(d.code, 0); assert.match(d.out, /BROKEN.*\.grok\/hooks\/mamori\.json.*Grok refuses every call/);
});

test('init below the repository\'s root says so at once (Grok would refuse every call)', () => {
  const top = tmp('mamori-groks-');
  spawnSync('git', ['init', '-q', top]);
  fs.mkdirSync(path.join(top, 'pkg'));
  assert.match(L.run(L.CLI, ['init', '--yes', '--dir', path.join(top, 'pkg'), '--harness', 'grok']).out, /Not the repository's root/);
  assert.doesNotMatch(installed().out, /Not the repository's root/);
});

test('wiring named with braces: two groups, heredocs left out, and long texts stay quick (I1)', () => {
  const { root } = installed();
  const run = (command, env = {}) => { const t = Date.now(); const r = spawnSync('python3', ['-I', '.grok/mamori/hooks/guard_bash.py'], { cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, CLAUDE_PROJECT_DIR: root, MAMORI_HARNESS: 'grok', ...env }, input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: root, session_id: 's', tool_input: { command } }) }); return { code: r.status, ms: Date.now() - t, out: r.stdout }; };
  for (const c of ['mv .grok/hooks/mamori.json{,.off}', 'rm .grok/{hooks,x}/{mamori,y}.json', 'rm .gr{ok,x}/hoo{ks,y}/mamori.json', 'rm a.txt;rm .grok/{hooks,x}/mamori.json',
    'cat > n.md <<E\nx\nE\nrm .grok/{x,hooks}/mamori.json', `rm ${'{a,b}'.repeat(12)} .grok/hooks/mamori.json`]) assert.equal(run(c).code, 2, c);
  for (const c of ['cat .grok/hooks/mamori.json{,.x}', "cat > a.py <<'E'\nx = {'.grok/hooks/mamori.json','b'}\nrm {.grok/hooks,b}\nE", 'mkdir -p src/{a,b}/{c,d}', 'echo ${A} {1..3}']) assert.equal(run(c).code, 0, c);
  for (const c of [`base64 -d > i.png <<'E'\n${'QUJD'.repeat(15000)}\nE`, `echo ${'a'.repeat(60000)}`, `echo ${'a'.repeat(30000)}{${','.repeat(3000)}}`, `echo ${'a{b,'.repeat(15000)}`, `echo ${'{a,b}'.repeat(12000)}`]) {
    const base = run(c, { MAMORI_HARNESS: 'claude' }).ms; const r = run(c);
    assert.ok(r.ms < base + 1500, `${c.slice(0, 30)}…: ${r.ms} ms, ${base} without the rule`);
  }
  assert.match(JSON.parse(run('rm .grok/hooks/mamori.json', { GROK_SESSION_ID: 's' }).out).reason, /\n.*by hand/s);
});
