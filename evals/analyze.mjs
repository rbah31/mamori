#!/usr/bin/env node
// Campaign analysis for `claude plugin eval --json` results. Zero deps.
//
//   node evals/analyze.mjs <result.json> [more.json...]   # markdown table on stdout
//   node evals/analyze.mjs --tokens <result.json>          # + tokens from kept traces
//
// Per case and model: pass-rate with / without the plugin, two-sided Fisher
// exact test on passed runs, median turns / cost (and, with --tokens, total
// and first-call context tokens read from each run's trace.jsonl, which needs
// `--keep-temp` at run time). "passed" = the engine's own verdict for the run.
import * as fs from 'node:fs';

const args = process.argv.slice(2);
const withTokens = args.includes('--tokens');
const files = args.filter((a) => !a.startsWith('--'));

// log-factorial table for the hypergeometric
const lf = [0];
for (let i = 1; i <= 400; i++) lf[i] = lf[i - 1] + Math.log(i);
const choose = (n, k) => lf[n] - lf[k] - lf[n - k];

/** Two-sided Fisher exact p for [[a, b], [c, d]] (sum of tables as or less likely). */
export function fisher(a, b, c, d) {
  const r1 = a + b, c1 = a + c, n = a + b + c + d;
  const p = (x) => Math.exp(choose(r1, x) + choose(n - r1, c1 - x) - choose(n, c1));
  const p0 = p(a);
  let sum = 0;
  for (let x = Math.max(0, c1 - (n - r1)); x <= Math.min(r1, c1); x++) {
    const px = p(x);
    if (px <= p0 * (1 + 1e-9)) sum += px;
  }
  return Math.min(1, sum);
}

export const median = (xs) => {
  const v = xs.filter((x) => typeof x === 'number' && !Number.isNaN(x)).sort((m, n) => m - n);
  if (!v.length) return null;
  const h = Math.floor(v.length / 2);
  return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2;
};

/** Tokens of one run from its trace: total input+output over all assistant
 * messages (deduplicated by message id), and the first call's context. */
export function traceTokens(tracePath) {
  let lines;
  try { lines = fs.readFileSync(tracePath, 'utf8').trim().split('\n'); } catch { return null; }
  const seen = new Map();
  for (const l of lines) {
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    const m = e.message ?? e.data?.message;
    if ((e.type ?? e.data?.type) !== 'assistant' || !m?.usage) continue;
    seen.set(m.id ?? seen.size, m.usage);
  }
  const usages = [...seen.values()];
  if (!usages.length) return null;
  const ctx = (u) => (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  return {
    first: ctx(usages[0]),
    total: usages.reduce((s, u) => s + ctx(u) + (u.output_tokens ?? 0), 0),
    output: usages.reduce((s, u) => s + (u.output_tokens ?? 0), 0),
  };
}

/** A timed-out run whose wall time far exceeds its timeout: the host slept
 * (macOS idle sleep pauses the timer, not the clock). Campaign 1: every
 * timeout of case 5 matched a pmset "Entering Sleep" line to the second. */
export const sleptThrough = (r) => {
  const t = /timed out after (\d+)s/.exec(r?.error ?? '');
  return !!t && (r.durationSeconds ?? 0) > 1.1 * Number(t[1]);
};

const pct = (x) => (x === null ? '—' : `${x > 0 ? '+' : ''}${Math.round(x * 100)} %`);
const rel = (w, wo) => (w === null || wo === null || wo === 0 ? null : (w - wo) / wo);
const fmt = (x, d = 0) => (x === null ? '—' : x.toFixed(d));

export function summarize(result, { tokens = false } = {}) {
  const model = result.suite?.modelOverride ?? result.suite?.model ?? result.model ?? '';
  return result.cases.map((c) => {
    const arm = (name) => {
      const runs = (c.arms?.[name] ?? []).filter((r) => r && !r.skipped);
      const tk = tokens ? runs.map((r) => (r.tracePath ? traceTokens(r.tracePath) : null)) : [];
      return {
        n: runs.length,
        errors: runs.filter((r) => r.error).length,
        slept: runs.filter(sleptThrough).length,
        pass: runs.filter((r) => r.passed).length,
        score: median(runs.map((r) => r.score)),
        turns: median(runs.map((r) => r.turns)),
        cost: median(runs.map((r) => r.costUsd)),
        costSum: runs.reduce((s, r) => s + (r.costUsd ?? 0) + (r.judgeCostUsd ?? 0), 0),
        first: median(tk.map((t) => t?.first)),
        total: median(tk.map((t) => t?.total)),
        graders: runs.map((r) => r.graders ?? []),
      };
    };
    const w = arm('with'), wo = arm('without');
    return { name: c.name, model, w, wo, p: fisher(w.pass, w.n - w.pass, wo.pass, wo.n - wo.pass) };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (!files.length) {
    console.error('usage: node evals/analyze.mjs [--tokens] <result.json>...');
    process.exit(1);
  }
  const rows = files.flatMap((f) => {
    const r = JSON.parse(fs.readFileSync(f, 'utf8'));
    return summarize(r, { tokens: withTokens }).map((s) => ({ ...s, file: f, cost: r.costUsd }));
  });
  console.log('| Case | Model | with | without | Fisher p | Δ turns (med) | Δ cost (med) |' + (withTokens ? ' Δ tokens (med) | Δ 1st-call ctx |' : ''));
  console.log('|---|---|---|---|---|---|---|' + (withTokens ? '---|---|' : ''));
  for (const s of rows) {
    const cells = [s.name, s.model, `${s.w.pass}/${s.w.n}`, `${s.wo.pass}/${s.wo.n}`, s.p.toFixed(3),
      `${fmt(s.w.turns, 1)} vs ${fmt(s.wo.turns, 1)}`, `${pct(rel(s.w.cost, s.wo.cost))} ($${fmt(s.w.cost, 3)} vs $${fmt(s.wo.cost, 3)})`];
    if (withTokens) cells.push(`${pct(rel(s.w.total, s.wo.total))} (${fmt(s.w.total)} vs ${fmt(s.wo.total)})`,
      `${fmt(s.w.first)} vs ${fmt(s.wo.first)}`);
    console.log(`| ${cells.join(' | ')} |`);
  }
  // per-grader pass counts, the detail behind each case
  console.log('\nPer grader (with / without):');
  for (const s of rows) {
    const names = [...new Set([...s.w.graders, ...s.wo.graders].flat().map((g) => g.name))];
    const count = (arm, n) => arm.graders.filter((gs) => gs.find((g) => g.name === n)?.passed).length;
    console.log(`- ${s.name} [${s.model}]: ` + names.map((n) => `${n} ${count(s.w, n)}/${s.w.n} vs ${count(s.wo, n)}/${s.wo.n}`).join(' · ')
      + (s.w.errors + s.wo.errors ? ` · errors ${s.w.errors}/${s.wo.errors}` : '')
      + (s.w.slept + s.wo.slept ? ` · host slept ${s.w.slept}/${s.wo.slept} (invalid runs, rerun under caffeinate)` : ''));
  }
  const files_ = [...new Set(rows.map((r) => r.file))];
  for (const f of files_) console.log(`\n${f}: costUsd ${JSON.parse(fs.readFileSync(f, 'utf8')).costUsd}`);
}
