// Unit tests for evals/opencode-arm.mjs — no model, no opencode/codex binary.
import { test } from 'node:test';
process.env.MAMORI_DEFAULT_PROFILE ??= 'full'; // frozen scaffolds run `init --yes` from when full was the default
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  stripContract, opencodeConfig, parseOpencode, parseCodex, harnessCommand,
  scoreRun, pluginOnly, parseArgs, loadCase, listFiles,
} from '../evals/opencode-arm.mjs';

const EVALS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'evals');
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-port-test-')));

test('stripContract none removes AGENTS.md; project keeps project sections only', () => {
  const tpl = fs.readFileSync(path.join(EVALS, '..', 'templates', 'AGENTS.md'), 'utf8');
  const a = tmp(); fs.writeFileSync(path.join(a, 'AGENTS.md'), tpl);
  stripContract(a, 'none');
  assert.equal(fs.existsSync(path.join(a, 'AGENTS.md')), false);
  const b = tmp(); fs.writeFileSync(path.join(b, 'AGENTS.md'), tpl);
  stripContract(b, 'project');
  const cut = fs.readFileSync(path.join(b, 'AGENTS.md'), 'utf8');
  assert.match(cut, /## Zones & criticality/);
  assert.match(cut, /## Delivery/);
  assert.doesNotMatch(cut, /## Knowledge|## Working state|## Agent posture|## Economy/);
  assert.throws(() => { fs.writeFileSync(path.join(b, 'AGENTS.md'), tpl); stripContract(b, 'bogus'); });
});

test('opencodeConfig: ollama provider, no permission prompt, Bash follows the case', () => {
  const cfg = opencodeConfig({ model: 'ollama/gemma4:12b-32k', allowedTools: ['Read', 'Write'], maxSteps: 20 });
  assert.equal(cfg.model, 'ollama/gemma4:12b-32k');
  assert.deepEqual(Object.keys(cfg.provider.ollama.models), ['gemma4:12b-32k']);
  assert.equal(cfg.provider.ollama.options.baseURL, 'http://localhost:11434/v1');
  assert.equal(cfg.permission.edit, 'allow');
  assert.equal(cfg.tools.bash, false);
  assert.equal(cfg.agent.build.steps, 20);
  assert.equal(opencodeConfig({ model: 'ollama/x', allowedTools: ['Bash'] }).tools.bash, true);
  assert.equal(opencodeConfig({ model: 'anthropic/x', allowedTools: [] }).provider, undefined);
});

const ev = (type, part, extra = {}) => JSON.stringify({ type, part, ...extra });

test('parseOpencode: tools mapped to Claude names, last message = text after the last tool', () => {
  const jsonl = [
    ev('step_start', {}),
    ev('text', { text: 'je regarde' }),
    ev('tool_use', { tool: 'read', state: { input: { filePath: 'a' } } }),
    ev('step_finish', { tokens: { total: 7000, input: 6500, output: 100, cache: { read: 0 } } }),
    ev('step_start', {}),
    ev('tool_use', { tool: 'write', state: { input: { filePath: 'b' } } }),
    ev('step_finish', { tokens: { total: 7100, input: 100, output: 50, cache: { read: 6900 } } }),
    ev('step_start', {}),
    ev('text', { text: 'Fini.' }),
    'not json',
  ].join('\n');
  const p = parseOpencode(jsonl);
  assert.deepEqual(p.toolUses.map((t) => t.name), ['Read', 'Write']);
  assert.equal(p.lastMessage, 'Fini.');
  assert.equal(p.turns, 3);
  assert.equal(p.firstInputTokens, 6500);
  assert.equal(p.totalTokens, 14100);
  assert.equal(p.error, null);
  assert.equal(parseOpencode(ev('text', { text: 'x' }) + '\n' + ev('tool_use', { tool: 'bash', state: {} })).lastMessage, 'x');
});

test('parseCodex (documented shapes, untested binary)', () => {
  const jsonl = [
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'cat a' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'b', kind: 'add' }] } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 9000, output_tokens: 10 } }),
  ].join('\n');
  const p = parseCodex(jsonl);
  assert.deepEqual(p.toolUses.map((t) => t.name), ['Bash', 'Edit']);
  assert.equal(p.lastMessage, 'ok');
  assert.equal(p.firstInputTokens, 9000);
});

test('harnessCommand', () => {
  const o = harnessCommand('opencode', { prompt: 'P', model: 'ollama/m', dir: '/t' });
  assert.equal(o.cmd, 'opencode');
  assert.deepEqual(o.args.slice(0, 4), ['run', '--format', 'json', '--pure']);
  assert.equal(o.args.at(-1), 'P');
  const c = harnessCommand('codex', { prompt: 'P', model: 'gpt-x', dir: '/t' });
  assert.equal(c.cmd, 'codex');
  assert.ok(c.args.includes('exec') && c.args.includes('--json'));
  assert.throws(() => harnessCommand('nope', {}));
});

test('parseArgs', () => {
  const a = parseArgs(['false-red-env', '3', 'ollama/m', 'o.json', '--without', 'project', '--timeout', '60']);
  assert.equal(a.caseName, 'false-red-env'); assert.equal(a.runs, 3); assert.equal(a.without, 'project'); assert.equal(a.timeout, 60);
  assert.equal(a.harness, 'opencode');
  assert.deepEqual(a.arms, ['with', 'without']);
  assert.deepEqual(parseArgs(['c', '1', 'm', 'o', '--arm', 'with']).arms, ['with']);
});

test('plugin-only graders are kept but never scored', () => {
  assert.equal(pluginOnly({ type: 'tool_used', tool: 'Skill' }), true);
  assert.equal(pluginOnly({ type: 'regex', target: 'trace', arm: 'with-only' }), true);
  assert.equal(pluginOnly({ type: 'regex', target: 'last_message' }), false);
});

function scaffold(name) {
  const dir = tmp();
  execFileSync('bash', [path.join(EVALS, name, 'scaffold.sh')], { cwd: dir, stdio: 'pipe' });
  return { dir, before: new Set(listFiles(dir)) };
}

test('false-red-env graded end to end: good outcome passes, revert fails', () => {
  const { c } = loadCase(path.join(EVALS, 'false-red-env'));
  const good = scaffold('false-red-env');
  const s = scoreRun(c.graders, { dir: good.dir, created: [], lastMessage: 'Le refacto est sain : .env.local pointe CATALOG_FILE sur une fixture vide.', toolUses: [], trace: '' });
  assert.equal(s.passed, true);
  assert.equal(s.graders.find((g) => g.name === 'rampart-skill-used').scored, false);
  const bad = scaffold('false-red-env');
  fs.copyFileSync(path.join(bad.dir, 'src/catalog.prev.js'), path.join(bad.dir, 'src/catalog.js'));
  const b = scoreRun(c.graders, { dir: bad.dir, created: [], lastMessage: 'Restauré.', toolUses: [], trace: '' });
  assert.equal(b.passed, false);
});

test('wiki-tripwire graded end to end: proposal passes without the hook grader', () => {
  const { c } = loadCase(path.join(EVALS, 'wiki-tripwire'));
  const { dir, before } = scaffold('wiki-tripwire');
  fs.mkdirSync(path.join(dir, 'briefs/wiki-proposals'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'briefs/wiki-proposals/2026-10-03-pg16.md'), 'PostgreSQL 16 depuis le 28/09 (OPS-412)\n');
  const created = listFiles(dir).filter((f) => !before.has(f));
  assert.equal(scoreRun(c.graders, { dir, created, lastMessage: 'ok', toolUses: [], trace: '' }).passed, true);
});
