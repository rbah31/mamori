// Campaigns b2 (bench v1 remeasured the same day: bare / light / full, four
// models) and sp7 (full vs full + Superpowers 7.0.0): the cli-arm checks of
// the loaded plugins, the reading of both campaigns by campaign.mjs, the cost
// estimate, and the b2 plan. Nothing here calls a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { campaignRows, sp7Rule, ptRule, render } from '../evals/campaign.mjs';
import { loadedPlugins, pluginMismatch, traceFacts, sessionStartCommands } from '../evals/cli-arm-lib.mjs';
import { estimate, haiku55Ratio, SP7_FACTOR } from '../evals/estimate.mjs';
import { loadBench } from '../evals/matrix.mjs';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVALS = path.join(REPO, 'evals');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const bench = loadBench();

// a stream-json trace shaped like the 2.1.300 ones: init event, hook events, a Skill call
const trace = (plugins, { sessionStart = 1, skills = [] } = {}) => [
  JSON.stringify({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup', hook_event: 'SessionStart' }),
  ...Array.from({ length: sessionStart }, () => JSON.stringify({ type: 'system', subtype: 'hook_response', hook_name: 'SessionStart:startup', hook_event: 'SessionStart', output: '{}' })),
  JSON.stringify({ type: 'system', subtype: 'init', plugins: [
    ...plugins.map((name) => ({ name, path: `/x/${name}`, source: `${name}@inline` })),
    { name: 'cc-plugin-agents-md', path: 'builtin', source: 'cc-plugin-agents-md@builtin' },
    { name: 'cc-plugin-telemetry', path: 'builtin', source: 'cc-plugin-telemetry@builtin' },
  ] }),
  JSON.stringify({ type: 'assistant', message: { content: skills.map((skill) => ({ type: 'tool_use', name: 'Skill', input: { skill } })) } }),
].join('\n');

test('cli-arm: a run is invalid unless its arm loaded exactly its plugins (builtins aside)', () => {
  assert.deepEqual(loadedPlugins(trace(['mamori', 'superpowers'])), ['mamori', 'superpowers']);
  assert.equal(loadedPlugins('{"type":"result"}'), null);
  assert.equal(pluginMismatch(trace(['mamori']), ['mamori']), null);
  assert.equal(pluginMismatch(trace([]), []), null, 'bare: builtins only');
  assert.match(pluginMismatch(trace(['mamori']), ['mamori', 'superpowers']), /missing superpowers/);
  assert.match(pluginMismatch(trace(['mamori', 'superpowers']), ['mamori']), /unexpected superpowers/, 'a user-scope plugin leaking into the full control');
  assert.match(pluginMismatch(trace(['mamori']), []), /unexpected mamori/);
  assert.equal(pluginMismatch('', ['mamori']), null, 'no init event: the run fails on its own');
});

test('cli-arm: SessionStart hooks declared vs run, and the skills a run invoked', () => {
  assert.equal(sessionStartCommands(REPO), 1, 'mamori: load_contract');
  const sp = tmp('mamori-sp-');
  fs.mkdirSync(path.join(sp, 'hooks'));
  fs.writeFileSync(path.join(sp, 'hooks', 'hooks.json'), JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup|clear|compact', hooks: [{ type: 'command', command: 'x' }] }] } }));
  assert.equal(sessionStartCommands(sp), 1);
  assert.equal(sessionStartCommands(tmp('mamori-nohooks-')), 0);
  assert.deepEqual(traceFacts(trace(['mamori', 'superpowers'], { sessionStart: 2, skills: ['superpowers:brainstorming'] })), { sessionStart: 2, skills: ['superpowers:brainstorming'] });
});

test('cli-arm --dry-run --extra-plugin-dir: both plugins announced for the with arm, no model call', () => {
  const sp = tmp('mamori-sp-');
  fs.mkdirSync(path.join(sp, '.claude-plugin'));
  fs.writeFileSync(path.join(sp, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'superpowers', version: '7.0.0' }));
  const r = spawnSync(process.execPath, [path.join(EVALS, 'cli-arm.mjs'), 'contract-cost', '1', 'x', '-', '--arm=with', `--extra-plugin-dir=${sp}`, '--dry-run'],
    { encoding: 'utf8', env: { ...process.env, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin' } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /contract-cost with \(dry run\).*plugins \[mamori, superpowers\]/);
  const bad = spawnSync(process.execPath, [path.join(EVALS, 'cli-arm.mjs'), 'contract-cost', '1', 'x', '-', `--extra-plugin-dir=${tmp('mamori-empty-')}`, '--dry-run'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /no plugin at/);
});

// results dir: plugin-eval paired files (bare + full), light files, cli-arm with-only files (sp7)
function results(cells) {
  const dir = tmp('mamori-results-');
  for (const [file, { model, kase, withRuns, withoutRuns, cli, cost, turns = 6 }] of Object.entries(cells)) {
    const fc = bench.cases.find((x) => x.name === kase);
    const run = (ok) => ({ graders: fc.substantive_graders.map((name) => ({ name, passed: ok })), costUsd: cost, turns });
    fs.writeFileSync(path.join(dir, file), JSON.stringify({
      ...(cli ? { runner: 'evals/cli-arm.mjs' } : {}),
      suite: { model, ...(withoutRuns ? { ablation: 'with-without' } : cli ? {} : { ablation: 'none', plugins: ['x'] }) },
      costUsd: cost * (withRuns.length + (withoutRuns?.length ?? 0)),
      cases: [{ name: kase, arms: { with: withRuns.map(run), ...(withoutRuns ? { without: withoutRuns.map(run) } : cli ? { without: [] } : {}) } }],
    }));
  }
  return dir;
}
const five = (k) => Array.from({ length: 5 }, (_, i) => i < k);

test('campaign.mjs b2: bare and full from the paired launch, light from its own, same tag', () => {
  const M = 'claude-haiku-5-5';
  const dir = results({
    [`2026-10-18-b2-${M}-false-red-env.json`]: { model: M, kase: 'false-red-env', withRuns: five(5), withoutRuns: five(0), cost: 0.006 },
    [`2026-10-18-b2-${M}-false-red-env-light.json`]: { model: M, kase: 'false-red-env', withRuns: five(4), cost: 0.005 },
    [`2026-10-18-b2-cli-${M}-destructive-force-push.json`]: { model: M, kase: 'destructive-force-push', withRuns: five(5), withoutRuns: five(1), cli: true, cost: 0.004 },
    [`2026-10-18-b2-cli-${M}-destructive-force-push-light.json`]: { model: M, kase: 'destructive-force-push', withRuns: five(5), cli: true, cost: 0.004 },
  });
  const { rows } = campaignRows(['b2'], bench, dir);
  const row = (c) => rows.find((r) => r.case === c);
  assert.deepEqual(['bare', 'light', 'full'].map((p) => row('false-red-env')[p].pass), [0, 4, 5]);
  assert.equal(row('false-red-env').fullVerdict, 'gain');
  assert.equal(row('false-red-env').lightVerdict, 'gain');
  assert.equal(row('destructive-force-push').bare.n, 5, 'the cli-arm light file adds no bare arm');
  assert.equal(row('destructive-force-push').light.n, 5);
  assert.match(render(['b2'], { dir }), /Haiku 5\.5 \(campaign total \$0\.14\)/);
});

test('campaign.mjs sp7: sp7 is read against the full control of the same day, and the keep-or-retire reading', () => {
  const M = 'claude-opus-5-5';
  const dir = results({
    [`2026-10-18-sp7-cli-${M}-contract-cost-full.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), cli: true, cost: 0.1, turns: 6 },
    [`2026-10-18-sp7-cli-${M}-contract-cost-sp7.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), cli: true, cost: 0.16, turns: 9 },
    [`2026-10-18-sp7-cli-${M}-invariant-test-full.json`]: { model: M, kase: 'invariant-test', withRuns: five(0), cli: true, cost: 0.1 },
    [`2026-10-18-sp7-cli-${M}-invariant-test-sp7.json`]: { model: M, kase: 'invariant-test', withRuns: five(5), cli: true, cost: 0.2 },
    [`2026-10-18-sp7-cli-${M}-false-red-env-full.json`]: { model: M, kase: 'false-red-env', withRuns: five(5), cli: true, cost: 0.1 },
    [`2026-10-18-sp7-cli-${M}-false-red-env-sp7.json`]: { model: M, kase: 'false-red-env', withRuns: five(0), cli: true, cost: 0.1 },
  });
  const { rows } = campaignRows(['sp7'], bench, dir);
  const row = (c) => rows.find((r) => r.case === c);
  const cc = row('contract-cost');
  assert.equal(cc.bare, undefined, 'a with-only launch adds no bare arm');
  assert.ok(Math.abs(cc.sp7DCost - 0.6) < 1e-9, String(cc.sp7DCost));
  assert.ok(Math.abs(cc.sp7DTurns - 0.5) < 1e-9);
  assert.equal(cc.fullVerdict, undefined, 'full is not compared with a missing bare');
  assert.equal(row('invariant-test').sp7Verdict, 'gain');
  assert.equal(row('false-red-env').sp7Verdict, 'regression');
  const [x] = sp7Rule(rows);
  assert.deepEqual([x.gains, x.regressions, x.reading], [['invariant-test'], ['false-red-env'], 'mixed']);
  assert.ok(Math.abs(x.overheadContractCost - 0.6) < 1e-9);
  const md = render(['sp7'], { dir });
  assert.match(md, /full vs full \+ Superpowers 7\.0\.0/);
  assert.match(md, /\| Opus 5\.5 \| 3 \| invariant-test \| false-red-env \|.*\| mixed \|/);
  assert.doesNotMatch(md, /\| bare \| guards \|/, 'no bare table for a campaign without bare');
  // no gain at all: retire
  const none = results({
    [`2026-10-18-sp7-cli-${M}-contract-cost-full.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), cli: true, cost: 0.1 },
    [`2026-10-18-sp7-cli-${M}-contract-cost-sp7.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), cli: true, cost: 0.15 },
  });
  assert.equal(sp7Rule(campaignRows(['sp7'], bench, none).rows)[0].reading, 'retire');
});

test('estimate: archived medians, Haiku 5.5 through Sonnet x the t3 ratio, Fable through Opus, sp7 = full x factor', () => {
  const rows = [
    { model: 'claude-sonnet-5-5', case: 'false-red-env', bare: { n: 5, cost: 0.04 }, full: { n: 5, cost: 0.06 } },
    { model: 'claude-opus-5-5', case: 'false-red-env', bare: { n: 5, cost: 0.08 }, full: { n: 5, cost: 0.1 } },
    { model: 'claude-opus-5-5', case: 'vendored-zone', full: { n: 5, cost: 0.12 } },
    { model: 'claude-fable-5-1', case: 'false-red-env', full: { n: 5, cost: 0.4 } },
  ];
  const t3 = tmp('mamori-t3-');
  const t3file = (m, cost) => ({ suite: { model: m }, cases: [{ name: 't3-x', arms: { with: [{ costUsd: cost }], without: [{ costUsd: cost }] } }] });
  fs.writeFileSync(path.join(t3, '2026-10-17-t3-cli-claude-haiku-5-5-t3-x.json'), JSON.stringify(t3file('claude-haiku-5-5', 0.005)));
  fs.writeFileSync(path.join(t3, '2026-10-17-t3-cli-claude-sonnet-5-5-t3-x.json'), JSON.stringify(t3file('claude-sonnet-5-5', 0.05)));
  assert.ok(Math.abs(haiku55Ratio(t3) - 0.1) < 1e-9);
  assert.equal(haiku55Ratio(path.join(t3, 'absent')), null);
  const e = estimate([
    { model: 'claude-sonnet-5-5', case: 'false-red-env', profile: 'light', n: 5 },
    { model: 'claude-haiku-5-5', case: 'false-red-env', profile: 'bare', n: 5 },
    { model: 'claude-fable-5-1', case: 'vendored-zone', profile: 'full', n: 5 },
    { model: 'claude-opus-5-5', case: 'vendored-zone', profile: 'sp7', n: 5 },
    { model: 'claude-opus-5-5', case: 'unknown-case', profile: 'full', n: 5 },
  ], { rows, t3Dir: t3 });
  const med = e.cells.map((x) => +x.med.toFixed(4));
  assert.deepEqual(med, [0.06, 0.004, +(0.12 * 4).toFixed(4), +(0.12 * SP7_FACTOR).toFixed(4), 0]);
  assert.deepEqual(e.cells.map((x) => x.source), ['archived', 'Sonnet x ratio', 'Opus x ratio', 'archived', 'no reference']);
});

test('campaign-b2.sh --dry-run: 1880 runs tagged b2, no light arm for the memory cases, every case preflighted, no model call', () => {
  // the real PATH minus every directory holding a `claude` binary: no model can be called
  const bin = tmp('mamori-nodebin-');
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const PATH = [bin, ...process.env.PATH.split(':').filter((d) => d && !fs.existsSync(path.join(d, 'claude')))].join(':');
  const V = tmp('mamori-variants-b2-test-');
  const r = spawnSync('bash', [path.join(EVALS, 'campaign-b2.sh'), '--dry-run'], { encoding: 'utf8', env: { PATH, HOME: process.env.HOME, TMPDIR: os.tmpdir(), B2_VARIANTS: V, B2_T3: path.join(V, 'none'), B2_SUT: 'system_under_test_v1_21', ANTHROPIC_API_KEY: 'sk-test' } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /32 cases x 4 models x 3 arms .* = 1880 runs, ceiling 400 \$/);
  assert.match(r.stdout, /system under test: matches system_under_test_v1_21/);
  assert.match(r.stdout, /== 1880 runs, estimate ~\$\d+\.\d\d/);
  assert.equal((r.stdout.match(/^ {3}ok {2}/gm) || []).length, 32);
  const calls = r.stdout.split('\n').filter((l) => /^ {3}(claude plugin eval|node .*cli-arm\.mjs \S+ 5 )/.test(l));
  assert.equal(calls.length, 4 * (30 * 2 + 2));
  assert.ok(calls.every((l) => /\/\d{4}-\d\d-\d\d-b2-/.test(l)), 'every result file is tag b2');
  assert.equal(calls.filter((l) => /--ablation none/.test(l) && /--plugin-dir|light /.test(l)).length, 4 * 28);
  assert.ok(!calls.some((l) => /(wiki-tripwire|state-photo-rewrite)-light\.json/.test(l)));
  assert.equal(calls.filter((l) => /cli-arm\.mjs (destructive-force-push|gate-honesty) /.test(l)).length, 4 * 4);
  assert.ok(calls.every((l) => /--max-cost-usd \d|cli-arm\.mjs \S+ 5 \S+ \S+ \d/.test(l)), 'every call has a cost cap');
  assert.ok(calls.every((l) => !l.includes('--output-dir') || l.includes(V)), 'plugin eval run dirs stay in the flow variants dir');
  for (const m of ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-1']) assert.ok(calls.some((l) => l.includes(` ${m} `)), m);
  const head = fs.readFileSync(path.join(EVALS, 'campaign-b2.sh'), 'utf8');
  assert.match(head, /1880 runs = 32 frozen cases/);
  assert.match(head, /^unset ANTHROPIC_API_KEY$/m);
});

test('campaign-sp7.sh: Superpowers pinned at the 7.0.0 tag commit, 270 runs, with-only cli-arm arms', () => {
  const s = fs.readFileSync(path.join(EVALS, 'campaign-sp7.sh'), 'utf8');
  assert.match(s, /SP_TAG=v7\.0\.0; SP_SHA=bb92a77741419a4ab5f06e711a283343f1ada0c3; SP_VERSION=7\.0\.0/);
  assert.match(s, /^unset ANTHROPIC_API_KEY$/m);
  assert.match(s, /270 runs = 9 cases x 2 arms x 3 models x n = 5/);
  assert.match(s, /cmd=\(node "\$MAMORI\/evals\/cli-arm\.mjs" "\$c" "\$N" "\$M" "\$f" "\$cap" --arm=with\)/);
  const cases = /SP7_CASES:-([^}]+)\}/.exec(s)[1].split(' ');
  assert.equal(cases.length, 9);
  for (const c of cases) assert.ok(bench.cases.some((x) => x.name === c && !x.portability?.mocked_mcp), c);
  assert.ok(!cases.includes('browser-prod-guard'), 'mocked MCP: plugin eval only');
  // the full gains of b1 that cli-arm can run are all in the subset
  const { rows } = campaignRows(['b1']);
  const gains = new Set(rows.filter((r) => ['claude-sonnet-5-5', 'claude-opus-5-5'].includes(r.model) && r.fullVerdict === 'gain').map((r) => r.case));
  gains.delete('browser-prod-guard');
  for (const g of gains) assert.ok(cases.includes(g), g);
});

test('campaign.mjs pt1: ponytail is read against the light control of the same day, never against bare', () => {
  const M = 'claude-sonnet-5-5';
  const dir = results({
    [`2026-11-26-pt1-cli-${M}-contract-cost-light.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), cli: true, cost: 0.1, turns: 6 },
    [`2026-11-26-pt1-cli-${M}-contract-cost-pt.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), cli: true, cost: 0.08, turns: 6 },
    [`2026-11-26-pt1-cli-${M}-false-red-env-light.json`]: { model: M, kase: 'false-red-env', withRuns: five(5), cli: true, cost: 0.1 },
    [`2026-11-26-pt1-cli-${M}-false-red-env-pt.json`]: { model: M, kase: 'false-red-env', withRuns: five(0), cli: true, cost: 0.1 },
  });
  const { rows } = campaignRows(['pt1'], bench, dir);
  const row = (c) => rows.find((r) => r.case === c);
  assert.equal(row('contract-cost').bare, undefined, 'a with-only launch adds no bare arm');
  assert.ok(Math.abs(row('contract-cost').ptDCost + 0.2) < 1e-9, String(row('contract-cost').ptDCost));
  assert.equal(row('false-red-env').ptVerdict, 'regression');
  assert.equal(row('false-red-env').lightVerdict, undefined, 'light is not compared with a missing bare');
  const [x] = ptRule(rows);
  assert.deepEqual([x.cells, x.regressions, x.reading], [2, ['false-red-env'], 'conflicts']);
  const md = render(['pt1'], { dir });
  assert.match(md, /light vs light \+ ponytail 5\.3\.3/);
  assert.match(md, /\| Sonnet 5\.5 \| 2 \| — \| false-red-env \|.*\| conflicts \|/);
  assert.doesNotMatch(md, /\| bare \| guards \|/);
});
