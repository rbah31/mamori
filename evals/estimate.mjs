// Cost estimate of a campaign plan from the archived medians (no model call).
// Used by the --dry-run of evals/campaign-b2.sh and evals/campaign-sp7.sh.
//
//   printf '%s\n' "<model> <case> <profile> <n>" ... | node evals/estimate.mjs [--t3=<results dir>]
//
// Per planned cell, the median $ per valid run of the same case, model and
// profile in the reference tags (REF_TAGS); light without a light median
// falls back on full, then bare. When the model has no run of that case:
// - claude-haiku-5-5 (never run on the bench): the Sonnet 5.5 median x the
//   Haiku 5.5 / Sonnet 5.5 ratio measured on the t3 cases (median over the
//   cases both ran, read from --t3=<dir>, read only), else HAIKU55_RATIO;
// - claude-fable-5-1 (11 bench cells only): the Opus 5.5 median x the
//   Fable / Opus ratio over the cells both ran;
// - sp7 (Superpowers on top of full, never measured): the full median x
//   SP7_FACTOR, a hypothesis (bootstrap of ~1.5-1.8 k tokens always loaded
//   plus the skills it fires, docs/COMPARISONS.md), to be replaced by the
//   first sp7 medians.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { median } from './analyze.mjs';
import { campaignRows } from './campaign.mjs';

export const REF_TAGS = ['b1', 'b1t2', 'b1t2b', 'sig1', 'c18', 'c19', 'c20', 'l1'];
export const HAIKU55_RATIO = 0.1; // hypothesis when the t3 files are absent (t3 17/10: ~0.004 $ vs ~0.047 $ per run)
export const SP7_FACTOR = 1.5;

/** Median Haiku 5.5 / Sonnet 5.5 cost ratio over the t3 cases both ran (cli-arm JSONs of `dir`), or null. */
export function haiku55Ratio(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const costs = {};
  for (const f of fs.readdirSync(dir).filter((x) => /-t3-.*\.json$/.test(x))) {
    let r; try { r = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    const m = r.suite?.model ?? r.suite?.modelOverride;
    if (m !== 'claude-haiku-5-5' && m !== 'claude-sonnet-5-5') continue;
    for (const c of r.cases ?? []) for (const runs of Object.values(c.arms ?? {}))
      for (const x of runs ?? []) if (x && !x.error && !x.skipped) ((costs[c.name] ??= {})[m] ??= []).push(x.costUsd ?? 0);
  }
  const ratios = Object.values(costs).filter((v) => v['claude-haiku-5-5'] && v['claude-sonnet-5-5'])
    .map((v) => median(v['claude-haiku-5-5']) / median(v['claude-sonnet-5-5']));
  return ratios.length ? median(ratios) : null;
}

/** {cells: [{model, case, profile, n, med, source}], byModel: {model: $}, total, assumptions: [..]} */
export function estimate(plan, { rows = campaignRows(REF_TAGS).rows, t3Dir = null } = {}) {
  const cell = (m, c) => rows.find((r) => r.model === m && r.case === c);
  const cost = (r, p) => {
    if (!r) return null;
    const pick = (q) => (r[q]?.n ? r[q].cost : null);
    if (p === 'sp7') return pick('full') === null ? null : pick('full') * SP7_FACTOR;
    return pick(p) ?? (p === 'light' ? pick('full') : null) ?? pick('full') ?? pick('bare');
  };
  const shared = (a, b) => {
    const rs = rows.filter((r) => r.model === a).map((r) => [cost(r, 'full'), cost(cell(b, r.case), 'full')]).filter(([x, y]) => x && y);
    return rs.length ? median(rs.map(([x, y]) => x / y)) : null;
  };
  const fableRatio = shared('claude-fable-5-1', 'claude-opus-5-5');
  const measured = haiku55Ratio(t3Dir);
  const h55 = measured ?? HAIKU55_RATIO;
  const assumptions = [
    `Haiku 5.5 = Sonnet 5.5 x ${h55.toFixed(3)} (${measured !== null ? 'median ratio on the t3 cases' : 'hypothesis, t3 files not found'})`,
    `Fable 5.1 cell without a median = Opus 5.5 x ${fableRatio?.toFixed(2) ?? '?'} (median ratio over the cells both ran)`,
    `sp7 = full median x ${SP7_FACTOR} (hypothesis, never measured)`,
  ];
  const cells = [];
  for (const { model, case: c, profile, n } of plan) {
    let med = cost(cell(model, c), profile); let source = 'archived';
    if (med === null && model === 'claude-haiku-5-5') { const s = cost(cell('claude-sonnet-5-5', c), profile); if (s !== null) { med = s * h55; source = 'Sonnet x ratio'; } }
    if (med === null && model === 'claude-fable-5-1' && fableRatio) { const o = cost(cell('claude-opus-5-5', c), profile); if (o !== null) { med = o * fableRatio; source = 'Opus x ratio'; } }
    if (med === null) { med = 0; source = 'no reference'; }
    cells.push({ model, case: c, profile, n, med, source });
  }
  const byModel = {};
  for (const x of cells) byModel[x.model] = (byModel[x.model] ?? 0) + x.med * x.n;
  return { cells, byModel, total: Object.values(byModel).reduce((a, b) => a + b, 0), assumptions };
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const t3Dir = process.argv.find((a) => a.startsWith('--t3='))?.slice(5) ?? null;
  const plan = fs.readFileSync(0, 'utf8').trim().split('\n').filter(Boolean).map((l) => {
    const [model, c, profile, n] = l.trim().split(/\s+/);
    return { model, case: c, profile, n: Number(n) };
  });
  const e = estimate(plan, { t3Dir });
  const runs = plan.reduce((a, x) => a + x.n, 0);
  for (const [m, t] of Object.entries(e.byModel)) {
    const mine = e.cells.filter((x) => x.model === m);
    const proxied = mine.filter((x) => x.source !== 'archived').length;
    const none = mine.filter((x) => x.source === 'no reference').map((x) => `${x.case}/${x.profile}`);
    console.log(`   ${m}: ${mine.reduce((a, x) => a + x.n, 0)} runs -> ~$${t.toFixed(2)}${proxied ? ` (${proxied}/${mine.length} cells by proxy)` : ''}${none.length ? `; no reference: ${none.join(', ')}` : ''}`);
  }
  const has = (re) => plan.some((x) => re.test(`${x.model} ${x.profile}`));
  for (const a of e.assumptions) if (has(/^Haiku/.test(a) ? /haiku-5-5/ : /^Fable/.test(a) ? /fable/ : / sp7$/)) console.log(`   assumption: ${a}`);
  console.log(`== ${runs} runs, estimate ~$${e.total.toFixed(2)}`);
}
