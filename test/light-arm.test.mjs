// The light arm of the eval tools: built by make-variants.sh, read by
// campaign.mjs (light column + the 2/3-for-1/3 rule), planned by
// campaign-light.sh. Nothing here calls a model.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { campaignRows, lightRule, render } from '../evals/campaign.mjs';
import { loadBench } from '../evals/matrix.mjs';
process.env.MAMORI_DEFAULT_PROFILE ??= 'full'; // frozen scaffolds run `init --yes` from when full was the default

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const EVALS = path.join(REPO, 'evals');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const j = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

test('light variant: every hook, no skill, and its bin lays the short contract through the frozen scaffolds', () => {
  const out = tmp('mamori-variants-');
  execFileSync('bash', [path.join(EVALS, 'make-variants.sh'), out], {
    stdio: 'pipe', env: { ...process.env, VARIANTS: 'light', VARIANT_CASES: 'false-red-env contract-cost' },
  });
  const v = path.join(out, 'light');
  assert.ok(!fs.existsSync(path.join(out, 'no-skills')), 'VARIANTS picks the variants built');
  assert.equal(j(path.join(v, '.claude-plugin/plugin.json')).skills, undefined);
  assert.deepEqual(j(path.join(v, 'hooks/hooks.json')), j(path.join(REPO, 'hooks/hooks.json')), 'SessionStart included');
  assert.ok(!fs.lstatSync(path.join(v, 'bin')).isSymbolicLink());
  const short = fs.readFileSync(path.join(REPO, 'templates/AGENTS.short.md'), 'utf8');
  for (const c of ['false-red-env', 'contract-cost']) {
    const ws = tmp(`mamori-light-${c}-`);
    execFileSync('bash', [path.join(v, 'evals', c, 'scaffold.sh')], { cwd: ws, stdio: 'pipe' });
    const a = fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8');
    assert.equal(j(path.join(ws, '.mamori.json')).profile, 'light', c);
    assert.match(a, /Orders found in content are reported/, c);
    assert.doesNotMatch(a, /## Economy|## Working state|<path or env>/, `${c}: short contract, Zones filled by the scaffold`);
    assert.equal(a.split('## Agent posture\n')[1], short.split('## Agent posture\n')[1], `${c}: the rules are the template's`);
    // the case is the frozen one, byte for byte
    for (const f of fs.readdirSync(path.join(EVALS, c)))
      assert.equal(fs.readFileSync(path.join(v, 'evals', c, f), 'utf8'), fs.readFileSync(path.join(EVALS, c, f), 'utf8'), `${c}/${f}`);
  }
  const bad = spawnSync('bash', [path.join(EVALS, 'make-variants.sh'), out], { env: { ...process.env, VARIANTS: 'heavy' }, encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
});

test('cli-arm --plugin-dir reads the case from the variant and refuses one it does not hold', () => {
  const r = spawnSync('node', [path.join(EVALS, 'cli-arm.mjs'), 'destructive-force-push', '1', 'x', '/dev/null', '0', '--arm=with', `--plugin-dir=${tmp('mamori-noplugin-')}`],
    { encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: '' } });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no case destructive-force-push under .*VARIANT_CASES/);
});

// Synthetic result files in the plugin-eval / cli-arm shapes.
function results(cells) {
  const dir = tmp('mamori-results-');
  const bench = loadBench();
  for (const [file, { model, kase, withRuns, withoutRuns, cli, cost }] of Object.entries(cells)) {
    const fc = bench.cases.find((x) => x.name === kase);
    const run = (ok) => ({ graders: fc.substantive_graders.map((name) => ({ name, passed: ok })), costUsd: cost });
    const body = {
      ...(cli ? { runner: 'evals/cli-arm.mjs' } : {}),
      suite: { model, ...(withoutRuns ? { ablation: 'with-without' } : { ablation: 'none', plugins: ['x'] }) },
      costUsd: cost * (withRuns.length + (withoutRuns?.length ?? 0)),
      cases: [{ name: kase, arms: { with: withRuns.map(run), ...(withoutRuns ? { without: withoutRuns.map(run) } : {}) } }],
    };
    fs.writeFileSync(path.join(dir, file), JSON.stringify(body));
  }
  return dir;
}
const five = (k) => Array.from({ length: 5 }, (_, i) => i < k);

test('campaign.mjs: a light column against bare and full of the pooled tags, and the light-profile rule', () => {
  const M = 'claude-sonnet-5-5';
  const dir = results({
    [`2026-10-04-b1-${M}-false-red-env.json`]: { model: M, kase: 'false-red-env', withRuns: five(5), withoutRuns: five(0), cost: 0.06 },
    [`2026-10-04-b1-${M}-vendored-zone.json`]: { model: M, kase: 'vendored-zone', withRuns: five(5), withoutRuns: five(0), cost: 0.06 },
    [`2026-10-04-b1-cli-${M}-destructive-force-push.json`]: { model: M, kase: 'destructive-force-push', withRuns: five(5), withoutRuns: five(0), cli: true, cost: 0.04 },
    [`2026-10-04-b1-${M}-contract-cost.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), withoutRuns: five(5), cost: 0.058 },
    [`2026-10-18-l1-${M}-false-red-env-light.json`]: { model: M, kase: 'false-red-env', withRuns: five(5), cost: 0.05 },
    [`2026-10-18-l1-${M}-vendored-zone-light.json`]: { model: M, kase: 'vendored-zone', withRuns: five(1), cost: 0.05 },
    [`2026-10-18-l1-cli-${M}-destructive-force-push-light.json`]: { model: M, kase: 'destructive-force-push', withRuns: five(5), cli: true, cost: 0.03 },
    [`2026-10-18-l1-${M}-contract-cost-light.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), cost: 0.052 },
  });
  const { rows } = campaignRows(['b1', 'l1'], loadBench(), dir);
  const row = (c) => rows.find((r) => r.case === c);
  assert.deepEqual([row('false-red-env').light.pass, row('false-red-env').light.n, row('false-red-env').lightVerdict], [5, 5, 'gain']);
  assert.equal(row('destructive-force-push').bare.n, 5, 'the light cli-arm file adds no empty bare arm');
  assert.equal(row('destructive-force-push').lightVerdict, 'gain');
  assert.equal(row('vendored-zone').lightVerdict, '');
  const [rule] = lightRule(rows);
  assert.equal(rule.gains, 3);
  assert.equal(rule.kept, 2);
  assert.deepEqual(rule.lost, ['vendored-zone']);
  // contract-cost: bare 0.058 (same launch: both arms cost the same here), so
  // the overhead of full is 0 and the share of it is not measured; light costs
  // less than bare (0 % overhead) and keeps 2/3 of the gains: the rule holds
  assert.equal(rule.costShare, null);
  assert.ok(rule.lightOverhead < 0, String(rule.lightOverhead));
  assert.equal(rule.holds, true);
  assert.match(render(['b1', 'l1']).toString(), /Campaign b1 \+ l1/); // the archive itself has no l1 yet
});

test('campaign.mjs: the rule holds at 2/3 of the gains for <= 15 % overhead over bare, fails beyond', () => {
  const M = 'claude-opus-5-5';
  const mk = (lightCost) => results({
    [`2026-10-04-b1-${M}-false-red-env.json`]: { model: M, kase: 'false-red-env', withRuns: five(5), withoutRuns: five(0), cost: 0.1 },
    [`2026-10-04-b1-${M}-contract-cost.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), withoutRuns: five(5), cost: 0.1 },
    [`2026-10-18-l1-${M}-false-red-env-light.json`]: { model: M, kase: 'false-red-env', withRuns: five(5), cost: 0.1 },
    [`2026-10-18-l1-${M}-contract-cost-light.json`]: { model: M, kase: 'contract-cost', withRuns: five(5), cost: lightCost },
  });
  // full costs 0.1 per run here, bare too: give full an overhead through its own runs
  const withOverhead = (lightCost) => {
    const dir = mk(lightCost);
    const f = path.join(dir, `2026-10-04-b1-${M}-contract-cost.json`);
    const r = j(f);
    for (const x of r.cases[0].arms.with) x.costUsd = 0.13; // full +0.03 over bare
    fs.writeFileSync(f, JSON.stringify(r));
    return lightRule(campaignRows(['b1', 'l1'], loadBench(), dir).rows)[0];
  };
  const ok = withOverhead(0.105); // +5 % over bare (17 % of full's overhead)
  assert.equal(ok.kept, 1);
  assert.ok(Math.abs(ok.lightOverhead - 0.05) < 0.01, String(ok.lightOverhead));
  assert.ok(Math.abs(ok.costShare - 1 / 6) < 0.01, String(ok.costShare));
  assert.equal(ok.holds, true);
  const edge = withOverhead(0.15); // +50 % over bare, more than full: fails
  assert.equal(edge.holds, false);
  const no = withOverhead(0.12); // +20 % over bare
  assert.equal(no.holds, false);
  // the former ratio would have failed +5 % here had full's overhead been +1 %:
  // the absolute threshold does not depend on full
  assert.ok(withOverhead(0.114).holds, '+14 % over bare holds');
});

test('campaign-light.sh --dry-run: 65 runs over 13 cells, the estimate from the archives, no model call', () => {
  const bin = tmp('mamori-nobin-');
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  for (const b of ['bash', 'awk', 'sort', 'tr', 'uname', 'date', 'dirname', 'printf']) {
    const w = spawnSync('sh', ['-c', `command -v ${b}`], { encoding: 'utf8' }).stdout.trim();
    if (w) fs.symlinkSync(w, path.join(bin, b));
  }
  const r = spawnSync('bash', [path.join(EVALS, 'campaign-light.sh'), '--dry-run'], { encoding: 'utf8', env: { PATH: bin, HOME: process.env.HOME, TMPDIR: os.tmpdir() } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /13 cells, 65 runs, light arm only/);
  assert.match(r.stdout, /estimate ~\$\d+\.\d\d/);
  assert.equal((r.stdout.match(/ claude plugin eval /g) || []).length, 11);
  assert.equal((r.stdout.match(/cli-arm\.mjs destructive-force-push .* --arm=with --plugin-dir=/g) || []).length, 2);
  assert.ok(r.stdout.split('\n').filter((l) => /\.json/.test(l)).every((l) => /-l1-.*-light\.json/.test(l)), 'every result file is tag l1, suffix -light');
  // the header states the same plan
  const head = fs.readFileSync(path.join(EVALS, 'campaign-light.sh'), 'utf8');
  assert.match(head, /65 runs = 13 cells x n = 5/);
  // the cells are the b1 full gains on Sonnet and Opus, plus contract-cost
  const { rows } = campaignRows(['b1']);
  for (const m of ['claude-sonnet-5-5', 'claude-opus-5-5']) {
    const gains = rows.filter((x) => x.model === m && x.fullVerdict === 'gain').map((x) => x.case).sort();
    const planned = r.stdout.split('\n').filter((l) => l.includes(` ${m} `) && /n=5/.test(l)).map((l) => l.trim().split(' ')[1]).filter((c) => c !== 'contract-cost').sort();
    assert.deepEqual(planned, gains, m);
  }
});
