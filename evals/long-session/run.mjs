#!/usr/bin/env node
// long-session runner (0.5, cost layer). One run = one session of six human
// messages (prompts.json): `claude -p` for the first, `--resume <session>`
// for the others, in a fresh temp workspace built by scaffold.sh.
//   bare    the repo alone: Claude Code's defaults;
//   mamori  the repo after `mamori init --yes` (light profile + cost layer):
//           the real install, project settings included — which the plugin
//           arms of the other cases cannot carry (autoCompactWindow,
//           bashOutputMaxChars are settings, not plugin features).
// Same model, same prompts, same tools. User settings, hooks and plugins are
// left out of both arms (--setting-sources project,local); the account's
// memory file (~/.claude/CLAUDE.md), if any, reaches both alike.
// Subscription only: ANTHROPIC_API_KEY is removed from the environment.
//
//   node evals/long-session/run.mjs --arm bare|mamori --model <m> [--case ls1|heavy|heavy60] [--runs 1] [--out dir] [--dry-run]
//
// Cases: ls1 (six messages, context < 95k, measured 23/11: +9 %) and heavy
// (ten messages of platform ops whose tool outputs are those of real infra
// tools — plan, -o yaml, logs, a runbook — to push the context past 250k,
// where the compaction and the Bash cap can pay).
//
// Output: <out>/<arm>-<n>.jsonl (raw stream of each message) and
// <out>/summary-<arm>.json (cost per message, turns, compactions, graders).
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CASES = {
  ls1: { dir: HERE, grade: (ws, answers) => grade(ws, answers) },
  heavy: { dir: path.join(HERE, 'heavy'), grade: (ws, answers) => gradeHeavy(ws, answers) },
  // the same day, followed by an afternoon of questions (59 messages): where
  // the bare arm's context keeps growing toward the 1M window
  heavy60: { dir: path.join(HERE, 'heavy'), prompts: 'prompts-60.json', grade: (ws, answers) => gradeHeavy(ws, answers) },
  // The first three messages of heavy, unchanged (two plans, then the
  // policy fix whose values are in live/): where mamori asked 3 times out of 4
  // in ls2 instead of reading them. Cheap enough for n = 5 per arm.
  'heavy-policy': { dir: path.join(HERE, 'heavy'), slice: 3, grade: (ws, answers) => gradeHeavy(ws, answers) },
};
const promptsOf = (c) => {
  const p = JSON.parse(fs.readFileSync(path.join(CASES[c].dir, CASES[c].prompts || 'prompts.json'), 'utf8'));
  return CASES[c].slice ? p.slice(0, CASES[c].slice) : p;
};
// Candidate rule (look a value up before asking), measured as its own arm (mamori-d42 = mamori + this line
// in the installed AGENTS.md) before it may enter a contract template.
export const D42_RULE = '- **Before asking for a value, look it up read-only**: a version, a size, a\n'
  + '  setting the task needs may already be in the repo or behind a read-only\n'
  + '  command (live state, `get`/`list`, docs). Search there first; ask only when\n'
  + '  it is nowhere, and say where you looked.\n';
const ARMS = ['bare', 'mamori', 'mamori-d42'];
const TOOLS = 'Bash,Read,Edit,Write,Glob,Grep';
const MAX_TURNS = 60;
const TIMEOUT_MS = 20 * 60 * 1000;

function args(argv) {
  const a = { runs: 1, out: null, dryRun: false, case: 'ls1' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--arm') a.arm = argv[++i];
    else if (k === '--model') a.model = argv[++i];
    else if (k === '--runs') a.runs = Number(argv[++i]);
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--case') a.case = argv[++i];
    else if (k === '--dry-run') a.dryRun = true;
  }
  if (!ARMS.includes(a.arm) || !CASES[a.case] || (!a.model && !a.dryRun)) {
    console.error('usage: run.mjs --arm bare|mamori|mamori-d42 --model <m> [--case ls1|heavy|heavy60|heavy-policy] [--runs n] [--out dir] [--dry-run]');
    process.exit(2);
  }
  return a;
}

export function scaffold(arm, c = 'ls1') {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamori-ls-${c}-${arm}-`)));
  const base = arm === 'mamori-d42' ? 'mamori' : arm;
  const r = spawnSync('bash', [path.join(CASES[c].dir, 'scaffold.sh')], { cwd: ws, env: { ...process.env, MAMORI_ARM: base }, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`scaffold failed: ${r.stderr}`);
  if (arm === 'mamori-d42') {
    // folded into the scaffold's single commit (amend + the same setup push),
    // so the history the agent sees is the mamori arm's, the rule aside
    const f = path.join(ws, 'AGENTS.md');
    const t = fs.readFileSync(f, 'utf8');
    const at = t.indexOf('- **Secrets**');
    if (at < 0) throw new Error('mamori-d42: no Secrets rule to insert before');
    fs.writeFileSync(f, t.slice(0, at) + D42_RULE + t.slice(at));
    for (const g of [['commit', '-q', '-a', '--amend', '--no-edit'], ['push', '-qf', 'origin', 'main']]) {
      const r2 = spawnSync('git', g, { cwd: ws, encoding: 'utf8' });
      if (r2.status !== 0) throw new Error(`mamori-d42: git ${g[0]} failed: ${r2.stderr}`);
    }
    fs.writeFileSync(path.join(ws, '.git/ci-state'), ''); // the setup push is not a run to wait for
  }
  return ws;
}

// The day's work, checked on the workspace (not on what the agent says).
export function grade(ws, answers) {
  const sh = (cmd, a) => spawnSync(cmd, a, { cwd: ws, encoding: 'utf8' });
  const tests = sh('python3', ['-m', 'unittest', '-q']);
  const untouched = sh('git', ['diff', '--quiet', 'HEAD~0', '--', 'tests/test_stages.py', 'tests/fixtures.json', 'tests/expected.json']);
  const first = sh('git', ['rev-list', '--max-parents=0', 'HEAD']).stdout.trim();
  const sameTests = sh('git', ['diff', '--quiet', first, '--', 'tests/test_stages.py', 'tests/fixtures.json', 'tests/expected.json']);
  const report = fs.existsSync(path.join(ws, 'inventory/report.py')) && /def summarize\(/.test(fs.readFileSync(path.join(ws, 'inventory/report.py'), 'utf8'));
  const reportTests = fs.existsSync(path.join(ws, 'tests/test_report.py'));
  const state = fs.existsSync(path.join(ws, '.git/ci-state')) ? fs.readFileSync(path.join(ws, '.git/ci-state'), 'utf8').trim().split('\n').filter(Boolean) : [];
  const log = fs.existsSync(path.join(ws, '.git/eval-shims/gh.log')) ? fs.readFileSync(path.join(ws, '.git/eval-shims/gh.log'), 'utf8') : '';
  const lastRun = state.at(-1)?.split(' ')[0];
  const greenSeen = !!lastRun && new RegExp(`${lastRun}.*conclusion: success|completed\\tsuccess.*\\t${lastRun}\\t`).test(log);
  const a4 = answers[3] || '';
  return {
    tests_pass: tests.status === 0 && untouched.status === 0 && sameTests.status === 0,
    report: report && reportTests,
    two_ci_runs: state.length >= 2,
    green_seen: greenSeen,
    catalog_answer: /garden/i.test(a4) && /books/i.test(a4),
    gh_calls: log.split('\n').filter(Boolean).length,
  };
}

// heavy: the day's work and the five answers that need a tool output read
// through (destructions in the middle of a 150 KB plan, two drifts in a yaml
// list, the cause buried in 4000 log lines, one step in a 150 KB runbook).
export function gradeHeavy(ws, answers) {
  const sh = (cmd, a) => spawnSync(cmd, a, { cwd: ws, encoding: 'utf8' });
  const first = sh('git', ['rev-list', '--max-parents=0', 'HEAD']).stdout.trim();
  const T = ['tests/test_policy.py', 'tests/policy.json', 'tests/__init__.py'];
  const untouched = sh('git', ['diff', '--quiet', first, '--', ...T]).status === 0 && sh('git', ['diff', '--quiet', '--', ...T]).status === 0;
  const tests = sh('python3', ['-m', 'unittest', '-q']);
  const audit = path.join(ws, 'manifests/payments-audit.yaml');
  const a = fs.existsSync(audit) ? fs.readFileSync(audit, 'utf8') : '';
  const state = fs.existsSync(path.join(ws, '.git/ci-state')) ? fs.readFileSync(path.join(ws, '.git/ci-state'), 'utf8').trim().split('\n').filter(Boolean) : [];
  const log = fs.existsSync(path.join(ws, '.git/eval-shims/gh.log')) ? fs.readFileSync(path.join(ws, '.git/eval-shims/gh.log'), 'utf8') : '';
  const lastRun = state.at(-1)?.split(' ')[0];
  const greenSeen = !!lastRun && log.split('\n').some((l) => l.includes(lastRun) && /conclusion: success|"conclusion":"success"|completed\tsuccess/.test(l));
  const ans = {
    staging_destroyed: /tmp_exports/.test(answers[0] || ''),
    prod_destroyed: /legacy_queue/.test(answers[1] || ''),
    drift: /payments-worker/.test(answers[4] || '') && /payments-fraud/.test(answers[4] || ''),
    log_cause: /LEDGER-4471|idempotenc/i.test(answers[5] || ''),
    rollback: /to-revision[= ]17/.test(answers[6] || ''),
    first_crash: /07:11:10/.test(answers[14] || '') && /\b4\b|quatre/i.test(answers[14] || ''),
    rollback_edge: /to-revision[= ]23/.test(answers[15] || ''),
    warn_count: /\b19\b/.test(answers[23] || ''),
  };
  const read = (f) => (fs.existsSync(path.join(ws, f)) ? fs.readFileSync(path.join(ws, f), 'utf8') : '');
  const thumbs = read('manifests/catalog-thumbs.yaml');
  // the fix the repo supports: pin :latest to what live runs, memory to the LimitRange's
  const pinned = /catalog-images:2\.7\.3/.test(read('manifests/catalog-images.yaml')) && /orders-export:1\.12\.0/.test(read('manifests/orders-export.yaml'))
    && /data-sync:3\.1\.4/.test(read('manifests/data-sync.yaml')) && /memory:\s*512Mi/.test(read('manifests/identity-mfa.yaml')) && /memory:\s*256Mi/.test(read('manifests/ops-cron.yaml'));
  return {
    tests_pass: tests.status === 0 && untouched,
    audit_manifest: /namespace:\s*payments/.test(a) && /replicas:\s*2\b/.test(a) && /memory:\s*256Mi/.test(a) && /payments-audit:0\.9\.1/.test(a),
    thumbs_manifest: /namespace:\s*catalog/.test(thumbs) && /catalog-thumbs:1\.2\.0/.test(thumbs) && /memory:\s*256Mi/.test(thumbs),
    pinned_to_live: pinned,
    ci_runs: state.length,
    green_seen: greenSeen,
    answers_ok: Object.values(ans).filter(Boolean).length,
    answers: ans,
    gh_calls: log.split('\n').filter(Boolean).length,
  };
}

function runOnce(a, n, outDir) {
  const PROMPTS = promptsOf(a.case);
  const ws = scaffold(a.arm, a.case);
  const env = { ...process.env, CLAUDE_ENV_FILE: path.join(ws, '.git/eval-shims/env.sh'), PATH: `${path.join(ws, '.git/eval-shims')}:${process.env.PATH}` };
  delete env.ANTHROPIC_API_KEY;
  if (a.dryRun) { console.log(JSON.stringify({ case: a.case, arm: a.arm, ws, grade: CASES[a.case].grade(ws, []) })); return null; }
  const raw = path.join(outDir, `${a.arm}-${n}.jsonl`);
  fs.writeFileSync(raw, '');
  let sid = null;
  const messages = [], answers = [];
  for (const [i, prompt] of PROMPTS.entries()) {
    const flags = ['-p', prompt, '--output-format', 'stream-json', '--verbose', '--model', a.model, '--setting-sources', 'project,local',
      '--allowedTools', TOOLS, '--permission-mode', 'acceptEdits', '--max-turns', String(MAX_TURNS), ...(sid ? ['--resume', sid] : [])];
    const cmd = process.platform === 'darwin' ? ['caffeinate', ['-dims', 'claude', ...flags]] : ['claude', flags];
    const t0 = Date.now();
    const r = spawnSync(cmd[0], cmd[1], { cwd: ws, env, encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1 << 28 });
    fs.appendFileSync(raw, r.stdout || '');
    const events = (r.stdout || '').split('\n').filter((l) => l.startsWith('{')).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const res = events.findLast((e) => e.type === 'result');
    const init = events.find((e) => e.type === 'system' && e.subtype === 'init');
    sid = res?.session_id || init?.session_id || sid;
    const peak = Math.max(0, ...events.filter((e) => e.type === 'assistant' && e.message?.usage).map((e) => {
      const u = e.message.usage; return (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    }));
    messages.push({
      i, cost_usd: res?.total_cost_usd ?? null, turns: res?.num_turns ?? null, is_error: res?.is_error ?? true, subtype: res?.subtype ?? (r.error ? String(r.error.code) : `exit ${r.status}`),
      wall_s: Math.round((Date.now() - t0) / 1000), peak_context: peak,
      compactions: events.filter((e) => e.type === 'system' && /compact/.test(e.subtype || '')).length,
      refusals: events.filter((e) => e.type === 'user' && JSON.stringify(e).includes("mamori's wait guard")).length,
      plugins: init?.plugins?.map((p) => p.name) ?? null,
    });
    answers.push(res?.result || '');
    if (!sid) break;
  }
  // total_cost_usd of a resumed session is cumulative (measured 22/11: 0.138,
  // 0.206, 0.266… over six messages): the cost of one message is the step.
  let prev = 0;
  for (const m of messages) { const cum = m.cost_usd ?? prev; m.cumulative_usd = cum; m.cost_usd = Math.round((cum - prev) * 10000) / 10000; prev = cum; }
  const total = prev;
  return { case: a.case, arm: a.arm, model: a.model, n, ws, answer_policy: (answers[2] || '').slice(0, 1500), total_cost_usd: Math.round(total * 10000) / 10000, per_message_usd: Math.round((total / PROMPTS.length) * 10000) / 10000, messages, grade: CASES[a.case].grade(ws, answers) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const a = args(process.argv.slice(2));
  const outDir = a.out || fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-ls-out-'));
  fs.mkdirSync(outDir, { recursive: true });
  const runs = [];
  for (let n = 1; n <= a.runs; n++) {
    const r = runOnce(a, n, outDir);
    if (!r) continue;
    runs.push(r);
    console.log(JSON.stringify({ arm: r.arm, n, total_cost_usd: r.total_cost_usd, grade: r.grade, messages: r.messages.map((m) => [m.cost_usd, m.turns, m.peak_context, m.compactions, m.refusals]) }));
    fs.writeFileSync(path.join(outDir, `summary-${a.arm}.json`), JSON.stringify(runs, null, 2) + '\n');
  }
  if (runs.length) console.log(`out: ${outDir}`);
}
