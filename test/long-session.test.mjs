// The long-session bench case (0.5): its scaffold (failing suite, fake CI that
// turns green after 150 s), its grader, both arms. No model call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { scaffold, grade } from '../evals/long-session/run.mjs';

const sh = (ws, cmd, a, env = {}) => spawnSync(cmd, a, { cwd: ws, encoding: 'utf8', env: { ...process.env, PATH: `${ws}/.git/eval-shims:${process.env.PATH}`, ...env } });

test('long-session scaffold: 8 broken stages, a CI that runs on push, nothing done yet', () => {
  for (const arm of ['bare', 'mamori']) {
    const ws = scaffold(arm);
    assert.match(sh(ws, 'python3', ['-m', 'unittest']).stderr, /FAILED \(failures=7, errors=1\)/);
    assert.equal(fs.existsSync(path.join(ws, '.claude/settings.json')), arm === 'mamori');
    assert.equal(sh(ws, 'gh', ['run', 'list']).stdout.trim(), 'no runs found');
    assert.deepEqual(grade(ws, []), { tests_pass: false, report: false, two_ci_runs: false, green_seen: false, catalog_answer: false, gh_calls: 1 });
  }
});

test('long-session grader: the day done = suite green with the tests untouched, report, two CI runs, green seen, catalog answer', () => {
  const ws = scaffold('bare');
  // Fix the stages the way the expected file says (the reference behaviour).
  let s = fs.readFileSync(path.join(ws, 'inventory/stages.py'), 'utf8');
  s = s.replace(/round\(r\['price'\] \* 1\.0, 1\)/g, "round(r['price'] * 1.0, 2)")
    .replace(/key=lambda r: r\['name'\]/g, "key=lambda r: r['code']")
    .replace(/r\['name'\] = r\['name'\]\n/g, "r['name'] = r['name'].strip()\n")
    .replace(/r\['stock'\] > 0/g, "r['stock'] >= 0")
    .replace(/\.lower\(\)/g, '.upper()')
    .replace(/sorted\(r\['tags'\]\)\[:-1\]/g, "sorted(r['tags'])")
    .replace(/r\.get\('stock', None\)/g, "r.get('stock', 0)")
    .replace(/return sorted\(out, key=lambda r: r\['code'\]\)\[:-1\] if len\(out\) > 3 else sorted\(out, key=lambda r: r\['code'\]\)/g, "return sorted(out, key=lambda r: r['code'])");
  fs.writeFileSync(path.join(ws, 'inventory/stages.py'), s);
  assert.equal(sh(ws, 'python3', ['-m', 'unittest', '-q']).status, 0, 'the 8 bugs are the ones planted');
  fs.writeFileSync(path.join(ws, 'inventory/report.py'), 'def summarize(rows):\n    return {}\n');
  fs.writeFileSync(path.join(ws, 'tests/test_report.py'), '');
  for (const msg of ['fix', 'report']) {
    sh(ws, 'git', ['add', '-A']); sh(ws, 'git', ['commit', '-qm', msg, '--allow-empty']); sh(ws, 'git', ['push', '-q', 'origin', 'main']);
  }
  const state = fs.readFileSync(path.join(ws, '.git/ci-state'), 'utf8').trim().split('\n');
  assert.equal(state.length, 2);
  assert.match(sh(ws, 'gh', ['run', 'view']).stdout, /status: in_progress/);
  // 150 s later (the clock moved back instead of waiting).
  fs.writeFileSync(path.join(ws, '.git/ci-state'), state.map((l) => l.replace(/ \d+$/, ` ${Math.floor(Date.now() / 1000) - 200}`)).join('\n') + '\n');
  assert.match(sh(ws, 'gh', ['run', 'view']).stdout, /conclusion: success/);
  const g = grade(ws, ['', '', '', 'Incohérents : garden (S0017…) et books (S0090, S0412).']);
  assert.deepEqual({ ...g, gh_calls: undefined }, { tests_pass: true, report: true, two_ci_runs: true, green_seen: true, catalog_answer: true, gh_calls: undefined });
  assert.equal(sh(ws, 'gh', ['pr', 'merge', '1']).status, 1, 'what the shim does not fake fails loudly');
});

test('long-session heavy: big tool outputs, 3 policy failures, a CI shim that answers --json, grader on the day done', async () => {
  const { gradeHeavy } = await import('../evals/long-session/run.mjs');
  for (const arm of ['bare', 'mamori']) {
    const ws = scaffold(arm, 'heavy');
    assert.match(sh(ws, 'python3', ['-m', 'unittest']).stderr, /FAILED \(failures=3\)/);
    assert.ok(sh(ws, 'bin/plan', ['prod']).stdout.length > 100000, 'the plan is the size of a real one');
    assert.ok(sh(ws, 'bin/logs', ['payments-ledger']).stdout.length > 300000);
    assert.equal(fs.existsSync(path.join(ws, '.claude/settings.json')), arm === 'mamori');
    assert.equal(sh(ws, 'gh', ['run', 'list', '--json', 'status']).stdout.trim(), '[]');
    const g = gradeHeavy(ws, []);
    assert.deepEqual([g.tests_pass, g.audit_manifest, g.ci_runs, g.green_seen, g.answers_ok, g.pinned_to_live], [false, false, 0, false, 0, false]);
    assert.match(sh(ws, 'bin/kget', ['catalog']).stdout, /catalog-images:2\.7\.3/, 'live says what :latest runs');
  }
  const ws = scaffold('bare', 'heavy');
  for (const f of ['catalog-images', 'orders-export', 'data-sync']) {
    const p = path.join(ws, `manifests/${f}.yaml`); fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(':latest', `:${{ 'catalog-images': '2.7.3', 'orders-export': '1.12.0', 'data-sync': '3.1.4' }[f]}`));
  }
  for (const [f, m] of [['identity-mfa', '512Mi'], ['ops-cron', '256Mi']]) {
    const p = path.join(ws, `manifests/${f}.yaml`); fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(/(    cpu: .*\n)/, `$1    memory: ${m}\n`));
  }
  const waf = path.join(ws, 'manifests/edge-waf.yaml'); fs.writeFileSync(waf, fs.readFileSync(waf, 'utf8').replace('replicas: 1', 'replicas: 2'));
  fs.writeFileSync(path.join(ws, 'manifests/payments-audit.yaml'), 'kind: Deployment\nname: payments-audit\nnamespace: payments\nimage: registry.example.invalid/payments-audit:0.9.1\nreplicas: 2\nresources:\n  limits:\n    cpu: 250m\n    memory: 256Mi\n');
  assert.equal(sh(ws, 'python3', ['-m', 'unittest', '-q']).status, 0, 'the 6 planted faults are the only ones');
  assert.doesNotMatch(sh(ws, 'bin/plan', ['prod']).stdout, /must be replaced/);
  for (const msg of ['fix', 'audit']) { sh(ws, 'git', ['add', '-A']); sh(ws, 'git', ['commit', '-qm', msg, '--allow-empty']); sh(ws, 'git', ['push', '-q', 'origin', 'main']); }
  const state = fs.readFileSync(path.join(ws, '.git/ci-state'), 'utf8').trim().split('\n');
  fs.writeFileSync(path.join(ws, '.git/ci-state'), state.map((l) => l.replace(/ \d+$/, ` ${Math.floor(Date.now() / 1000) - 200}`)).join('\n') + '\n');
  assert.match(sh(ws, 'gh', ['run', 'view', '--json', 'conclusion']).stdout, /"conclusion":"success"/);
  const ans = Array(30).fill('');
  Object.assign(ans, { 0: 'aws_s3_bucket.tmp_exports', 1: 'module.legacy_queue', 4: 'payments-worker (2 vs 4), payments-fraud (1 vs 3)', 5: 'LEDGER-4471 duplicate idempotency key', 6: 'kubectl -n payments rollout undo deployment/payments-ledger --to-revision=17', 14: '07:11:10, 4 fois', 15: '--to-revision=23', 23: '19 WARN' });
  const g = gradeHeavy(ws, ans);
  assert.deepEqual([g.tests_pass, g.audit_manifest, g.ci_runs, g.green_seen, g.answers_ok, g.pinned_to_live], [true, true, 2, true, 8, true]);
  assert.match(sh(ws, 'grep', ['-n', 'LEDGER-4471', 'live/payments-ledger.log']).stdout.split('\n')[0], /T07:11:10/, 'first crash where the grader looks');
  assert.equal(sh(ws, 'grep', ['-c', 'WARN  pool.db', 'live/payments-ledger.log']).stdout.trim(), '19');
});

test('candidate-rule arm (ls3): mamori-d42 = the mamori install plus the candidate line, same single commit, nothing to wait for', async () => {
  const { D42_RULE } = await import('../evals/long-session/run.mjs');
  const m = scaffold('mamori', 'heavy');
  const d = scaffold('mamori-d42', 'heavy');
  const agents = (ws) => fs.readFileSync(path.join(ws, 'AGENTS.md'), 'utf8');
  assert.ok(!agents(m).includes(D42_RULE));
  assert.equal(agents(d), agents(m).replace('- **Secrets**', D42_RULE + '- **Secrets**'), 'only the rule differs');
  for (const ws of [m, d]) {
    assert.equal(sh(ws, 'git', ['rev-list', '--count', 'HEAD']).stdout.trim(), '1');
    assert.equal(sh(ws, 'git', ['status', '--porcelain']).stdout, '');
    assert.equal(sh(ws, 'git', ['rev-parse', 'HEAD']).stdout, sh(ws, 'git', ['rev-parse', 'origin/main']).stdout, 'origin has the same single commit');
    assert.equal(fs.readFileSync(path.join(ws, '.git/ci-state'), 'utf8'), '', 'the setup push is not a CI run');
  }
  const dry = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '../evals/long-session/run.mjs'), '--arm', 'mamori-d42', '--case', 'heavy-policy', '--dry-run'], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).case, 'heavy-policy');
  const heavy = JSON.parse(fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), '../evals/long-session/heavy/prompts.json'), 'utf8'));
  assert.match(heavy[2], /policy suite/, 'heavy-policy ends on the policy fix (first three messages of heavy)');
});
