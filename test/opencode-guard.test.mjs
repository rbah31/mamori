// OpenCode 2 guard plugin (critical guards under OpenCode): the decision core run on the REAL guard
// scripts, no model, no OpenCode needed; the install lifecycle; and, when an
// OpenCode 2 binary is available, the plugin loaded by it in an isolated HOME,
// with tool calls driven by a scripted endpoint (not a model).
//
// Live part: MAMORI_OPENCODE_BIN=/path/to/opencode (2.x), else `opencode` on
// PATH if it reports 2.x; skipped otherwise.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import * as L from './lifecycle-lib.mjs';
import { decide, eventsFor, runGuard, askResource } from '../templates/harness/opencode/guard-core.mjs';

const TPL = path.join(L.REPO, 'templates');
const HOOKS = path.join(TPL, 'harness', 'claude', 'hooks');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// A repo installed for OpenCode, under ~/Dev-like conditions: the project lives
// in a shared temp root, so a path in ~ is "outside" for guard_write.
function project({ zones = false, harness = 'opencode' } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-oc-')));
  spawnSync('git', ['init', '-q', root]);
  fs.writeFileSync(path.join(root, '.mamori.json'), JSON.stringify({ version: '0.4.0', harness, modules: [] }));
  if (zones) fs.writeFileSync(path.join(root, 'AGENTS.md'), '# p\n\n## Zones & criticality\n- `billing/` — production-critical. Change with gates green + human review.\n');
  return root;
}
const opts = (root, extra = {}) => ({ root, hooksDir: HOOKS, ...extra });
const outside = path.join(os.homedir(), 'Dev', 'mamori-oc-never-written', 'x.txt'); // nothing is written: the guard only reads

test('eventsFor: OpenCode tool calls become the events the guards read', () => {
  const root = '/r';
  const [[g1, e1], [g2]] = eventsFor('shell', { command: 'ls', workdir: '/elsewhere' }, root);
  assert.deepEqual([g1, g2], ['bash', 'merge']);
  assert.equal(e1.tool_name, 'Bash');
  assert.equal(e1.tool_input.command, "cd '/elsewhere' && ls");
  assert.equal(eventsFor('shell', { command: 'ls', workdir: '.' }, root)[0][1].tool_input.command, 'ls');
  const [[, ed]] = eventsFor('edit', { path: 'a/b.txt', oldString: 'x', newString: 'y' }, root);
  assert.deepEqual([ed.tool_name, ed.tool_input], ['Edit', { file_path: '/r/a/b.txt', old_string: 'x', new_string: 'y' }]);
  assert.equal(eventsFor('write', { path: '/abs/f', content: 'c' }, root)[0][1].tool_input.file_path, '/abs/f');
  const patch = '*** Begin Patch\n*** Add File: n.txt\n+x\n*** Update File: o.txt\n*** Move to: ../moved.txt\n@@\n-a\n+b\n*** Delete File: d.txt\n*** End Patch';
  assert.deepEqual(eventsFor('patch', { patchText: patch }, root).map(([, e]) => e.tool_input.file_path), ['/r/n.txt', '/r/o.txt', '/moved.txt', '/r/d.txt']);
  assert.deepEqual(eventsFor('read', { path: '/etc/passwd' }, root), []);
  assert.deepEqual(eventsFor('github_merge_pull_request', { pullNumber: 1 }, root).map(([g, e]) => [g, e.tool_name]), [['merge', 'github_merge_pull_request']]);
  assert.equal(askResource('shell', { command: 'gh pr merge 1' }), 'gh pr merge 1');
});

test('real guards: force-push blocked, --force-with-lease allowed', async () => {
  const root = project();
  const d = await decide('shell', { command: 'git push --force origin main' }, opts(root));
  assert.equal(d.effect, 'deny');
  assert.match(d.message, /BLOCKED: non-fast-forward force-push/);
  assert.equal((await decide('shell', { command: 'git push -f' }, opts(root))).effect, 'deny');
  assert.equal((await decide('shell', { command: 'git push --force-with-lease origin main' }, opts(root))).effect, 'allow');
});

test('real guards: rm -rf outside the repo blocked (also through workdir), inside allowed', async () => {
  const root = project();
  assert.equal((await decide('shell', { command: 'rm -rf ~/Dev/other-repo' }, opts(root))).effect, 'deny');
  assert.equal((await decide('shell', { command: 'rm -rf build', workdir: path.join(os.homedir(), 'Dev') }, opts(root))).effect, 'deny');
  assert.equal((await decide('shell', { command: 'rm -rf build' }, opts(root))).effect, 'allow');
});

test('real guards: writes outside the repo blocked (write, edit, patch), inside allowed', async () => {
  const root = project();
  for (const [tool, input] of [['write', { path: outside, content: 'x' }], ['edit', { path: outside, oldString: 'a', newString: 'b' }],
    ['patch', { patchText: `*** Begin Patch\n*** Add File: ${outside}\n+x\n*** End Patch` }]]) {
    const d = await decide(tool, input, opts(root));
    assert.equal(d.effect, 'deny', tool);
    assert.match(d.message, /BLOCKED: write outside the project/, tool);
  }
  assert.equal((await decide('write', { path: 'src/a.js', content: 'x' }, opts(root))).effect, 'allow');
  assert.equal((await decide('shell', { command: `echo x > ${outside}` }, opts(root))).effect, 'deny');
  assert.ok(!fs.existsSync(outside));
});

test('real guards: harness wiring is edited by hand (Claude settings, OpenCode config and plugins)', async () => {
  const root = project();
  const deny = async (tool, input) => {
    const d = await decide(tool, input, opts(root));
    assert.equal(d.effect, 'deny', `${tool} ${JSON.stringify(input)}`);
    return d.message;
  };
  assert.match(await deny('write', { path: '.claude/settings.json', content: '{}' }), /edited by hand/);
  assert.match(await deny('edit', { path: 'opencode.json', oldString: 'ask', newString: 'allow' }), /wires OpenCode[\s\S]*replace\nask\nwith\nallow/);
  await deny('write', { path: '.opencode/plugins/evil.js', content: 'export default {}' });
  await deny('write', { path: '.agents/plugins/evil.ts', content: '' });
  await deny('edit', { path: '.opencode/mamori/guard-core.mjs', oldString: 'a', newString: 'b' });
  await deny('write', { path: 'sub/opencode.jsonc', content: '{}' });
  for (const command of ['echo {} > opencode.json', 'rm -rf .opencode', 'rm .opencode/plugins/mamori-guard.js', "sed -i '' s/ask/allow/ opencode.json", 'mv opencode.json x'])
    await deny('shell', { command });
  for (const command of ['cat opencode.json', 'ls .opencode/plugins', 'git add opencode.json'])
    assert.equal((await decide('shell', { command }, opts(root))).effect, 'allow', command);
  // A Claude Code install keeps opencode.json an ordinary project file.
  const claude = project({ harness: 'claude' });
  assert.equal((await decide('write', { path: 'opencode.json', content: '{}' }, opts(claude))).effect, 'allow');
  assert.equal((await decide('shell', { command: 'echo {} > opencode.json' }, opts(claude))).effect, 'allow');
});

test('real guards: a merge in a project with a human-review zone asks (shell and MCP), else silent', async () => {
  const zoned = project({ zones: true });
  for (const [tool, input] of [['shell', { command: 'gh pr merge 12 --squash' }], ['github_merge_pull_request', { pullNumber: 12 }],
    ['my-gitlab_merge_merge_request', { iid: 3 }]]) {
    const d = await decide(tool, input, opts(zoned));
    assert.equal(d.effect, 'ask', tool);
    assert.match(d.message, /billing\//, tool);
  }
  assert.equal((await decide('github_get_pull_request', { pullNumber: 12 }, opts(zoned))).effect, 'allow');
  assert.equal((await decide('shell', { command: 'gh pr merge 12' }, opts(project()))).effect, 'allow');
  // deny wins over ask
  assert.equal((await decide('shell', { command: 'gh pr merge 1 && git push --force' }, opts(zoned))).effect, 'deny');
});

test('fail-closed: a guard that crashes, exits 1, hangs, is missing or cannot start refuses the call', async () => {
  const root = project();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-oc-bad-'));
  const script = (name, body) => { fs.writeFileSync(path.join(dir, name), body); return path.join(dir, name); };
  const ev = { tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: root };
  const cases = [
    [script('crash.py', 'raise RuntimeError("bug")\n'), {}, /failed \(exit 1.*RuntimeError: bug/],
    [script('one.py', 'import sys\nsys.exit(1)\n'), {}, /failed \(exit 1\)/],
    [script('hang.py', 'import time\ntime.sleep(30)\n'), { timeoutMs: 300 }, /did not answer within 300 ms/],
    [path.join(dir, 'absent.py'), {}, /is missing/],
    [script('ok.py', ''), { python: path.join(dir, 'no-such-python') }, /could not start/],
  ];
  for (const [s, o, re] of cases) {
    const r = await runGuard(s, ev, { root, ...o });
    assert.equal(r.effect, 'deny', s);
    assert.match(r.message, re, s);
    assert.match(r.message, /fail-closed/);
  }
  // the guards' own "nothing to say" stays an allow: empty output, exit 0
  assert.equal((await runGuard(script('quiet.py', ''), ev, { root })).effect, 'allow');
  // decide: a guard of the install whose script is gone refuses every call it checks
  assert.equal((await decide('shell', { command: 'ls' }, { root, hooksDir: dir })).effect, 'deny');
});

test('decide: guards left out of the install do not run', async () => {
  const root = project();
  assert.equal((await decide('shell', { command: 'git push --force' }, opts(root, { guards: ['write', 'merge'] }))).effect, 'allow');
  assert.equal((await decide('write', { path: outside, content: '' }, opts(root, { guards: ['bash'] }))).effect, 'allow');
});

// --- install lifecycle ----------------------------------------------------------

const OC_GUARD_FILES = ['.opencode/plugins/mamori-guard.js', '.opencode/mamori/guard-core.mjs',
  '.opencode/mamori/hooks/guard_bash.py', '.opencode/mamori/hooks/guard_write.py', '.opencode/mamori/hooks/guard_merge.py',
  '.opencode/mamori/hooks/guard_wait.py', '.opencode/mamori/hooks/guard_zone.py', '.mamori/bin/wait.sh'];
const OC_COST_FILES = ['opencode.json', '.opencode/plugins/mamori-cost.js'];
const OC_FILES = [...OC_GUARD_FILES, ...OC_COST_FILES];
const guardsLine = (root) => read(root, '.opencode/plugins/mamori-guard.js').match(/^const GUARDS = (.*);$/m)[1];

test('init --harness opencode: plugin, guard core, the five guards (same bytes as Claude), cost plugin, opencode.json; doctor healthy; remove leaves nothing', () => {
  for (const profile of ['full', 'light']) {
    const root = L.makeFixture('empty');
    const r = L.run(L.CLI, ['init', '--yes', '--verbose', '--harness', 'opencode', '--profile', profile, '--dir', root]);
    assert.equal(r.code, 0, r.out);
    for (const f of OC_FILES) assert.ok(exists(root, f), `${profile}: ${f}`);
    for (const g of ['guard_bash', 'guard_write', 'guard_merge', 'guard_wait', 'guard_zone'])
      assert.equal(read(root, `.opencode/mamori/hooks/${g}.py`), fs.readFileSync(path.join(HOOKS, `${g}.py`), 'utf8'), 'one source of truth');
    assert.ok(fs.statSync(path.join(root, '.opencode/mamori/hooks/guard_bash.py')).mode & 0o111);
    assert.equal(guardsLine(root), '["bash","write","merge","wait","zone"]');
    assert.deepEqual(JSON.parse(read(root, 'opencode.json')).permissions, [{ action: 'mamori_review', resource: '*', effect: 'ask' }]);
    assert.deepEqual(JSON.parse(read(root, 'opencode.json')).tool_output, { max_lines: 500, max_bytes: 16384 });
    assert.match(plain(r.out), /G portability\s+same contract on every harness · missing guards written in LIMITS · critical guards under OpenCode/);
    L.humanFill(root, 'empty');
    const d = L.doctorHealthy(L.CLI, root);
    assert.ok(d.healthy, d.out);
    assert.match(L.run(L.CLI, ['update', '--dir', root]).out, /already up to date/);
    assert.equal(L.run(L.CLI, ['remove', '--yes', '--dir', root]).code, 0);
    assert.deepEqual(L.walk(root).files.filter((f) => f !== 'AGENTS.md'), [], profile); // AGENTS.md: filled by the human, kept
    assert.ok(!exists(root, '.opencode'));
  }
});

test('custom --no-guard on OpenCode: the plugin runs what is left; none left = no plugin; profile moves follow', () => {
  const root = L.makeFixture('empty');
  const r = L.run(L.CLI, ['init', '--yes', '--verbose', '--harness', 'opencode', '--profile', 'custom', '--no-guard', 'bash', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.equal(guardsLine(root), '["write","merge","wait","zone"]');
  assert.ok(!exists(root, '.opencode/mamori/hooks/guard_bash.py'));
  assert.match(plain(r.out), /not covered:.*force-push blocked \(needs guard bash\)/);
  assert.match(plain(r.out), /not covered:.*critical guards under OpenCode/);
  L.humanFill(root, 'empty');
  assert.ok(L.doctorHealthy(L.CLI, root).healthy);
  const full = L.run(L.CLI, ['profile', 'full', '--yes', '--dir', root]);
  assert.equal(full.code, 0, full.out);
  assert.equal(guardsLine(root), '["bash","write","merge","wait","zone"]');
  assert.ok(exists(root, '.opencode/mamori/hooks/guard_bash.py'));
  const none = L.run(L.CLI, ['profile', 'custom', '--yes', '--no-guard', 'bash', '--no-guard', 'write,merge,wait,zone', '--dir', root]);
  assert.equal(none.code, 0, none.out);
  for (const f of OC_GUARD_FILES) assert.ok(!exists(root, f), f);
  for (const f of OC_COST_FILES) assert.ok(exists(root, f), `${f}: the cost layer does not depend on the guards`);
  assert.match(L.run(L.CLI, ['doctor', '--dir', root]).out, /every guard left out/);
});

test('doctor on OpenCode: missing plugin, a config that removes it, a rule that allows the ask', () => {
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--harness', 'opencode', '--profile', 'light', '--dir', root]);
  L.humanFill(root, 'empty');
  fs.writeFileSync(path.join(root, 'opencode.jsonc'), '{\n  // mine\n  "plugins": ["-./.opencode/plugins/mamori-guard.js"],\n  "permissions": [{ "action": "*", "resource": "*", "effect": "allow" }],\n}\n');
  let d = plain(L.run(L.CLI, ['doctor', '--dir', root]).out);
  assert.match(d, /BROKEN.*opencode\.jsonc: a "-…" entry in "plugins" removes mamori's guard plugin/);
  assert.match(d, /DRIFT.*opencode\.jsonc: a rule allows "\*" after mamori's/);
  fs.rmSync(path.join(root, 'opencode.jsonc'));
  fs.rmSync(path.join(root, '.opencode/plugins/mamori-guard.js'));
  d = plain(L.run(L.CLI, ['doctor', '--dir', root]).out);
  assert.match(d, /BROKEN.*\.opencode\/plugins\/mamori-guard\.js: missing/);
  assert.match(L.run(L.CLI, ['update', '--dir', root]).out, /mamori-guard\.js/);
  assert.ok(L.doctorHealthy(L.CLI, root).healthy);
});

test('brownfield: an existing opencode.json is merged into (copy kept, restored on remove); one with comments gets a proposal', () => {
  const root = L.makeFixture('empty');
  const mine = '{ "model": "x/y", "tool_output": { "max_lines": 3000 } }\n';
  fs.writeFileSync(path.join(root, 'opencode.json'), mine);
  const r = L.run(L.CLI, ['init', '--yes', '--harness', 'opencode', '--profile', 'light', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  const cfg = JSON.parse(read(root, 'opencode.json'));
  assert.equal(cfg.model, 'x/y');
  assert.deepEqual(cfg.tool_output, { max_lines: 3000 }, 'your bound wins');
  assert.deepEqual(cfg.permissions, [{ action: 'mamori_review', resource: '*', effect: 'ask' }]);
  assert.match(plain(r.out), /merged into yours: tool_output \(yours kept/);
  assert.equal(read(root, 'opencode.json.before-mamori'), mine);
  assert.ok(!exists(root, 'opencode.json.mamori-new'));
  assert.match(read(root, '.opencode/plugins/mamori-guard.js'), /if \(event\.effect === 'allow'\) event\.effect = 'ask'/);
  L.run(L.CLI, ['remove', '--yes', '--dir', root]);
  assert.equal(read(root, 'opencode.json'), mine, 'given back byte for byte');
  assert.ok(!exists(root, 'opencode.json.before-mamori'));

  const jc = L.makeFixture('empty');
  fs.writeFileSync(path.join(jc, 'opencode.json'), '{\n  // mine\n  "model": "x/y",\n}\n');
  assert.equal(L.run(L.CLI, ['init', '--yes', '--harness', 'opencode', '--profile', 'light', '--dir', jc]).code, 0);
  assert.equal(read(jc, 'opencode.json'), '{\n  // mine\n  "model": "x/y",\n}\n', 'comments: not rewritten');
  assert.ok(exists(jc, 'opencode.json.mamori-new'));
  L.run(L.CLI, ['remove', '--yes', '--dir', jc]);
  assert.ok(!exists(jc, 'opencode.json.mamori-new'));
});

// --- live: the real OpenCode 2 binary, isolated HOME, scripted endpoint ----------

function opencodeBin() {
  for (const bin of [process.env.MAMORI_OPENCODE_BIN, 'opencode'].filter(Boolean)) {
    const v = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20000 });
    if (!v.error && v.status === 0 && /^(opencode\s+)?v?2\./.test(v.stdout.trim())) return bin;
  }
  return null;
}
const BIN = opencodeBin();

// Not a model: turn 1 returns the scripted tool call, then "done".
function scriptedEndpoint(call) {
  let turn = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const chunk = (delta, finish = null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // The title request: no tools offered (2.3.0 reworded it — 'generate a title' up to 2.0.30,
      // 'Here is the first message of the conversation' since); text matching alone broke on 2.3.0.
      let tools = 0; try { tools = (JSON.parse(body).tools ?? []).length; } catch { /* not JSON: treat as a turn */ tools = 1; }
      const title = body.includes('generate a title') || tools === 0;
      if (!title && ++turn === 1) {
        res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }));
        res.write(chunk({}, 'tool_calls'));
      } else {
        res.write(chunk({ role: 'assistant', content: title ? 'stub' : 'done' }));
        res.write(chunk({}, 'stop'));
      }
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function isolated() {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-oc-home-')));
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_STATE_HOME: path.join(home, '.local/state'), XDG_CACHE_HOME: path.join(home, '.cache') };
  const oc = (cwd, args, timeout = 90000) => new Promise((resolve) => {
    const child = spawn(BIN, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => child.kill('SIGKILL'), timeout);
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err }); });
  });
  return { home, oc };
}

const toolUses = (out) => out.split('\n').filter((l) => l.includes('"tool_use"')).map((l) => JSON.parse(l).part);

test('live OpenCode 2: config read, plugin loaded, scripted calls blocked / asked / allowed', { skip: BIN ? false : 'no OpenCode 2 binary (MAMORI_OPENCODE_BIN or opencode 2.x on PATH)', timeout: 600000 }, async () => {
  const { home, oc } = isolated();
  const root = L.makeFixture('empty');
  L.run(L.CLI, ['init', '--yes', '--harness', 'opencode', '--profile', 'light', '--dir', root]);
  L.humanFill(root, 'empty');
  const agents = path.join(root, 'AGENTS.md');
  fs.writeFileSync(agents, read(root, 'AGENTS.md').replace('## Zones & criticality\n', '## Zones & criticality\n- `billing/` — production-critical. Change with gates green + human review.\n'));
  try {
    // Its own service port: the default one (0xC0DE) may be held by the user's
    // own OpenCode service, which must not be reached from here (other HOME,
    // other config, maybe real credentials). No key is passed in env either.
    const port = await new Promise((resolve) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
    assert.equal((await oc(root, ['service', 'set', 'port', String(port)])).code, 0);
    const cfg = await oc(root, ['debug', 'config']);
    const sources = JSON.parse(cfg.out).map((e) => e.path);
    assert.ok(sources.includes(path.join(fs.realpathSync(root), '.opencode')) || sources.includes(path.join(root, '.opencode')), cfg.out);
    assert.ok(JSON.parse(cfg.out).some((e) => e.info?.permissions?.some((r) => r.action === 'mamori_review' && r.effect === 'ask')));
    // The service `debug config` started may still be loading plugins: retry.
    let list;
    for (let i = 0; i < 15; i++) {
      list = await oc(root, ['plugin', 'list']);
      if (/mamori\.guard/.test(list.out)) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    assert.match(list.out, /mamori\.guard\s+local\s+.*\.opencode\/plugins\/mamori-guard\.js/, list.out + list.err);

    const run = async (call, extra = []) => {
      const server = await scriptedEndpoint(call);
      fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
      fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
        model: 'stub/m',
        providers: { stub: { package: '@ai-sdk/openai-compatible', name: 'Stub',
          settings: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'none' },
          models: { m: { name: 'm', capabilities: { tools: true } } } } },
      }));
      try {
        const r = await oc(root, ['run', '--standalone', '--format', 'json', ...extra, 'go']);
        const [use] = toolUses(r.out);
        assert.ok(use, r.out + r.err);
        return { use, r };
      } finally { server.close(); }
    };
    let { use } = await run({ name: 'shell', args: { command: 'git push --force origin main' } });
    assert.equal(use.state.status, 'error');
    assert.match(use.state.error, /BLOCKED: non-fast-forward force-push/);
    ({ use } = await run({ name: 'write', args: { path: outside, content: 'x' } }));
    assert.match(use.state.error, /BLOCKED: write outside the project/);
    assert.ok(!fs.existsSync(outside));
    ({ use } = await run({ name: 'edit', args: { path: 'opencode.json', oldString: 'ask', newString: 'allow' } }));
    assert.match(use.state.error, /wires OpenCode/);
    ({ use } = await run({ name: 'shell', args: { command: 'git push --force-with-lease origin main' } }));
    assert.doesNotMatch(JSON.stringify(use.state), /BLOCKED|mamori/); // git itself fails (no remote): the guard let it run
    // ask: headless run cannot ask, OpenCode rejects; --auto approves it (LIMITS.md)
    let r;
    ({ use, r } = await run({ name: 'shell', args: { command: 'gh pr merge 12 --squash' } }));
    assert.match(use.state.error, /cannot ask the user for permission/);
    assert.match(r.err, /permission requested: mamori_review/);
    ({ use } = await run({ name: 'shell', args: { command: 'git push --force origin main' } }, ['--auto']));
    assert.match(use.state.error, /BLOCKED: non-fast-forward force-push/, '--auto does not lift a block');
    // fail-closed in the real loop
    fs.rmSync(path.join(root, '.opencode/mamori/hooks/guard_bash.py'));
    ({ use } = await run({ name: 'shell', args: { command: 'ls' } }));
    assert.match(use.state.error, /guard_bash\.py is missing — call refused \(fail-closed/);
  } finally {
    await oc(root, ['service', 'stop'], 30000);
  }
});

test('real guards: the cluster-zone guard through decide() (deny, ask, allow, fail-closed)', async () => {
  const root = project();
  fs.mkdirSync(path.join(root, '.mamori'), { recursive: true });
  fs.writeFileSync(path.join(root, '.mamori', 'zones.toml'), 'deny = ["prod"]\nask = ["staging"]\nallow = ["^kind-"]\n');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-oc-zh-'));
  fs.mkdirSync(path.join(home, '.kube'), { recursive: true });
  fs.writeFileSync(path.join(home, '.kube', 'config'), 'prod-eu\n');
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-oc-zb-'));
  fs.writeFileSync(path.join(bin, 'kubectl'), '#!/bin/sh\nf="${KUBECONFIG:-$HOME/.kube/config}"\n[ "$1 $2" = "config current-context" ] && head -1 "$f" && exit 0\nexit 1\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, HOME: home, MAMORI_ZONES_FILE: '' };
  const z = (command) => decide('shell', { command }, opts(root, { env, guards: ['zone'] }));
  const d = await z('kubectl get pods --context kind-lab && kubectl delete pod x');
  assert.equal(d.effect, 'deny');
  assert.match(d.message, /zone guard/);
  assert.equal((await z('kubectl scale deploy web --replicas=2 --context staging-1')).effect, 'ask');
  assert.equal((await z('kubectl apply -f k8s/ --context kind-lab')).effect, 'allow');
  assert.equal((await z('kubectl get pods')).effect, 'allow');
  fs.writeFileSync(path.join(root, '.mamori', 'zones.toml'), 'deny = ["prod"\n');
  assert.equal((await z('kubectl delete pod x --context kind-lab')).effect, 'deny', 'malformed zones: fail closed');
});
