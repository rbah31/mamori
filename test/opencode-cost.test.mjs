// Cost layer (0.5) on OpenCode 2: the cost plugin (early compaction for any
// model whose window is larger than the threshold, the personal cache
// duration on Claude models), the bounded tool output in opencode.json, the
// wait guard run by the guard plugin. Unit parts with node alone; the live
// part reads the model list of the real binary (MAMORI_OPENCODE_BIN or
// opencode 2.x on PATH), --standalone, isolated HOME, no model call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as L from './lifecycle-lib.mjs';
import { edits, compactAt, cacheTtl } from '../templates/harness/opencode/mamori-cost.js';
import { decide } from '../templates/harness/opencode/guard-core.mjs';

const HOOKS = path.join(L.REPO, 'templates', 'harness', 'claude', 'hooks');
const read = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('cost plugin: which models change, and how', () => {
  const opts = { at: 250000, ttl: '1h' };
  assert.deepEqual(edits({ id: 'big', providerID: 'x', limit: { context: 1000000 } }, opts), { input: 250000 });
  assert.deepEqual(edits({ id: 'small', providerID: 'x', limit: { context: 200000 } }, opts), {}, 'a smaller window is left alone');
  assert.deepEqual(edits({ id: 'big', providerID: 'x', limit: { context: 1000000, input: 180000 } }, opts), {}, 'a lower input limit stays');
  assert.deepEqual(edits({ id: 'big', providerID: 'x', limit: { context: 1000000, input: 872000 } }, opts), { input: 250000 });
  assert.deepEqual(edits({ id: 'claude-sonnet-5-5', providerID: 'anthropic', limit: { context: 1000000 } }, opts), { input: 250000, ttl: '1h' });
  assert.deepEqual(edits({ id: 'm', providerID: 'bedrock', modelID: 'anthropic.claude-opus-5-5', limit: { context: 200000 } }, opts), { ttl: '1h' });
  assert.deepEqual(edits({ id: 'claude-x', providerID: 'anthropic', settings: { cache: { ttl: '5m' } } }, opts), {}, 'a cache.ttl you set stays');
  assert.deepEqual(edits({ id: 'gpt', providerID: 'openai', limit: { context: 400000 } }, { at: 0, ttl: '1h' }), {}, 'threshold off, not a Claude model');
  assert.equal(compactAt({}), 250000);
  assert.equal(compactAt({ MAMORI_COMPACT_AT: '0' }), 0);
  assert.equal(compactAt({ MAMORI_COMPACT_AT: '300000' }), 300000);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-occ-'));
  assert.equal(cacheTtl(root, {}), null);
  fs.mkdirSync(path.join(root, '.opencode/mamori'), { recursive: true });
  fs.writeFileSync(path.join(root, '.opencode/mamori/local.json'), '{"cacheTtl":"1h"}');
  assert.equal(cacheTtl(root, {}), '1h');
  assert.equal(cacheTtl(root, { MAMORI_CACHE_TTL: '5m' }), '5m', 'the environment wins');
  assert.equal(cacheTtl(root, { MAMORI_CACHE_TTL: 'soon' }), null);
});

test('OpenCode init: bounded tool output, cost plugin, --cache in a personal file, doctor says what is in place', () => {
  const root = L.makeFixture('empty');
  const r = L.run(L.CLI, ['init', '--yes', '--harness', 'opencode', '--profile', 'light', '--cache', '1h', '--dir', root]);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(JSON.parse(read(root, 'opencode.json')).tool_output, { max_lines: 500, max_bytes: 16384 });
  assert.ok(fs.existsSync(path.join(root, '.opencode/plugins/mamori-cost.js')));
  assert.deepEqual(JSON.parse(read(root, '.opencode/mamori/local.json')), { cacheTtl: '1h' });
  const d = L.run(L.CLI, ['doctor', '--dir', root]).out;
  assert.match(d, /window over 250000 tokens/);
  assert.match(d, /tool_output 500 lines \/ 16384 bytes/);
  assert.match(d, /prompt cache 1h on the Claude models \(\.opencode\/mamori\/local\.json\)/);
  assert.equal(L.run(L.CLI, ['init', '--yes', '--harness', 'codex', '--cache', '1h', '--dir', L.makeFixture('empty')]).code, 1);
});

test('OpenCode wait guard: the 3rd identical poll of a session is refused through the plugin core, sessions counted apart', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-ocw-'));
  const opts = (sessionID) => ({ root, hooksDir: HOOKS, guards: ['wait'], sessionID });
  const sid = `oc-${process.pid}-${Date.now()}`;
  const poll = { command: 'kubectl get pods -n app' };
  assert.equal((await decide('shell', poll, opts(sid))).effect, 'allow');
  assert.equal((await decide('shell', poll, opts(sid))).effect, 'allow');
  const third = await decide('shell', poll, opts(sid));
  assert.equal(third.effect, 'deny');
  assert.match(third.message, /already ran 2 times/);
  assert.equal((await decide('shell', poll, opts(`${sid}-other`))).effect, 'allow');
  const nap = await decide('shell', { command: 'sleep 60' }, opts(sid));
  assert.equal(nap.effect, 'deny');
  assert.match(nap.message, /wait\.sh 240 --/);
});

// --- live -------------------------------------------------------------------
function opencodeBin() {
  for (const bin of [process.env.MAMORI_OPENCODE_BIN, 'opencode'].filter(Boolean)) {
    const v = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20000 });
    if (!v.error && v.status === 0 && /^(opencode\s+)?v?2\./.test(v.stdout.trim())) return bin;
  }
  return null;
}
const BIN = opencodeBin();

test('live OpenCode 2: the cost plugin edits the model list the server serves', { skip: BIN ? false : 'no OpenCode 2 binary (MAMORI_OPENCODE_BIN or opencode 2.x on PATH)', timeout: 300000 }, () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-occ-home-')));
  const root = L.makeFixture('empty');
  assert.equal(L.run(L.CLI, ['init', '--yes', '--harness', 'opencode', '--profile', 'light', '--cache', '1h', '--dir', root]).code, 0);
  fs.mkdirSync(path.join(home, '.config', 'opencode'), { recursive: true });
  // No model is called: the base URL leads nowhere.
  fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    model: 'stub/big',
    providers: { stub: { package: '@ai-sdk/openai-compatible', name: 'Stub', settings: { baseURL: 'http://127.0.0.1:9/v1', apiKey: 'none' },
      models: { big: { name: 'big', limit: { context: 1000000, output: 64000 } }, small: { name: 'small', limit: { context: 200000, output: 32000 } },
        'claude-x': { name: 'claude-x', limit: { context: 1000000, output: 64000 } } } } },
  }));
  const env = (extra = {}) => ({ PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_STATE_HOME: path.join(home, '.local/state'), XDG_CACHE_HOME: path.join(home, '.cache'), ...extra });
  const models = (extra) => {
    const r = spawnSync(BIN, ['api', '--standalone', 'model.list'], { cwd: root, env: env(extra), encoding: 'utf8', timeout: 120000 });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return Object.fromEntries(JSON.parse(r.stdout).data.filter((m) => m.providerID === 'stub').map((m) => [m.id, m]));
  };
  let m = models();
  assert.equal(m.big.limit.input, 250000);
  assert.equal(m.small.limit.input, undefined, 'a 200k window is left alone');
  assert.equal(m['claude-x'].limit.input, 250000);
  assert.equal(m['claude-x'].settings?.cache?.ttl, '1h');
  assert.equal(m.big.settings?.cache?.ttl, undefined, 'not a Claude model: no cache duration');
  m = models({ MAMORI_COMPACT_AT: '0', MAMORI_CACHE_TTL: '' });
  assert.equal(m.big.limit.input, undefined);
  assert.equal(m['claude-x'].settings?.cache?.ttl, undefined);
});
