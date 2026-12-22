#!/usr/bin/env node
// One bench campaign, read on its own (same launch): per frozen case x model,
// bare / guards / full on the SUBSTANTIVE graders of evals/bench-v1.json, and
// light when its runs are pooled in: `node evals/campaign.mjs b1 l1`.
// Zero deps. Recreated 2026-10-12 for b1 / b1t2 (the 05/10 script was lost).
//
//   node evals/campaign.mjs b1t2            # markdown on stdout
//   node evals/campaign.mjs b1 b1c          # several tags pooled per cell
//   node evals/campaign.mjs b1t2 --graders  # + per-grader counts of every arm
//   node evals/campaign.mjs t3 --bench=evals/bench-v2-candidates.json   # cases of another manifest
//   node evals/campaign.mjs b2              # bench v1 remeasured: bare / light / full, same day (v1.3)
//   node evals/campaign.mjs sp7             # full vs full + Superpowers 7.0.0, same day (v1.3)
//   node evals/campaign.mjs pt1             # light vs light + ponytail 5.3.3, same day (v1.8)
//
// Rules (BENCH.md "Scoring", same as matrix.mjs, whose loader is reused):
// - valid runs only (no engine error, host awake, not excluded); a run passes
//   when every substantive grader passed, indicators never count;
// - full vs bare = the two arms of the same `plugin eval` launch;
//   guards = the `-no-contract` launch made right after, same model, same day;
//   light = a `-light` launch (evals/campaign-light.sh), read against the bare
//   and full arms of the other tags pooled with it;
// - b2 (evals/campaign-b2.sh): bare + full = one paired launch, light = a
//   `-light` launch, the same day: light is read against them, as above;
// - sp7 (evals/campaign-sp7.sh): every cell through cli-arm --arm=with, a
//   `-full` file (mamori alone) and a `-sp7` file (mamori + Superpowers 7.0.0,
//   --extra-plugin-dir), same day; sp7 is read against THAT full, not against
//   bare: p, verdict and Δ$ / Δturns are sp7 vs full;
// - pt1 (evals/campaign-pt.sh): the same shape for ponytail, an add-on to the
//   DEFAULT profile: a `-light` file (mamori light alone) and a `-pt` file
//   (light + ponytail 5.3.3, --extra-plugin-dir), read pt vs that light;
// - p = two-sided Fisher exact test on passed runs; "gain" = p < 0.05 in
//   favour of the profile, "regression" = p < 0.05 against it, "trend" = a
//   difference of 3+ runs without significance;
// - cost = median $ per valid run of each arm, and the campaign total per model.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fisher, median, sleptThrough } from './analyze.mjs';
import { loadBench, BENCH } from './matrix.mjs';
import { MODELS, campaignTag, EXCLUDED } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULTS = path.join(HERE, 'results');

const SUFFIX_PROFILE = { 'no-contract': 'guards', light: 'light', '': null };
export const PROFILES = ['bare', 'guards', 'light', 'full', 'sp7', 'pt'];
// with-only cli-arm launches (--arm=with) named by their profile: sp7 and its full control
const WITH_ONLY = { full: 'full', sp7: 'sp7', pt: 'pt' };
// an add-on profile is read against the profile it is added to (same day), not against bare
const BASE_OF = { sp7: 'full', pt: 'light' };

/** Rows {case, model, bare, guards, full} with {pass, n, invalid, cost, costSum, graders} per profile. */
export function campaignRows(tags, bench = loadBench(), dir = RESULTS) {
  const frozen = Object.fromEntries(bench.cases.map((c) => [c.name, c]));
  const cells = new Map();
  const totals = new Map();
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    if (!tags.includes(campaignTag(file))) continue;
    const r = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const s = r.suite ?? {};
    const model = s.modelOverride ?? s.model ?? '';
    totals.set(model, (totals.get(model) ?? 0) + (r.costUsd ?? 0));
    const paired = !!r.runner || s.ablation === 'with-without';
    for (const jc of r.cases ?? []) {
      const fc = frozen[jc.name];
      if (!fc || EXCLUDED[file]?.[jc.name]) continue;
      const base = file.replace(/\.json$/, '');
      const suffix = base.endsWith(`-${jc.name}`) ? '' : base.split(`-${jc.name}-`)[1] ?? '';
      // a light run through cli-arm (--arm=with --plugin-dir=<light variant>) is paired in form only
      const withProfile = suffix === 'light' ? 'light' : paired && WITH_ONLY[suffix] ? WITH_ONLY[suffix]
        : paired ? (suffix === '' ? 'full' : null) : (SUFFIX_PROFILE[suffix] ?? null);
      const key = `${jc.name}|${model}`;
      const row = cells.get(key) ?? { case: jc.name, model, role: fc.role, mechanism: fc.mechanism.kind };
      const add = (profile, runs) => {
        if (!profile || !runs?.length) return;
        const prev = row[profile] ?? { pass: 0, n: 0, invalid: 0, costs: [], turns: [], graders: {}, files: [] };
        const all = runs.filter((x) => x && !x.skipped);
        for (const x of all) {
          if (x.error || sleptThrough(x)) { prev.invalid++; continue; }
          const gs = fc.substantive_graders.map((n) => (x.graders ?? []).find((g) => g.name === n));
          if (gs.some((g) => !g)) { prev.invalid++; continue; }
          prev.n++;
          if (gs.every((g) => g.passed)) prev.pass++;
          for (const g of gs) prev.graders[g.name] = (prev.graders[g.name] ?? 0) + (g.passed ? 1 : 0);
          prev.costs.push((x.costUsd ?? 0) + (x.judgeCostUsd ?? 0));
          if (typeof x.turns === 'number') prev.turns.push(x.turns);
        }
        prev.files.push(file);
        row[profile] = prev;
      };
      if (paired && !['light', 'sp7', 'pt'].includes(withProfile)) { add(withProfile, jc.arms?.with); add('bare', jc.arms?.without); } else add(withProfile, jc.arms?.with);
      cells.set(key, row);
    }
  }
  const rows = [...cells.values()];
  for (const row of rows) {
    for (const p of PROFILES) if (row[p]) { row[p].cost = median(row[p].costs); row[p].turnsMed = row[p].turns.length ? median(row[p].turns) : null; }
    for (const p of ['guards', 'light', 'full', 'sp7', 'pt']) {
      const a = row[p], b = row[BASE_OF[p] ?? 'bare']; // sp7 against full, pt against light (same day), the rest against bare
      if (!a || !b || !a.n || !b.n) continue;
      const pv = fisher(a.pass, a.n - a.pass, b.pass, b.n - b.pass);
      const ra = a.pass / a.n, rb = b.pass / b.n;
      const diff = a.pass * b.n - b.pass * a.n; // sign of ra - rb
      row[`${p}P`] = pv;
      row[`${p}Verdict`] = pv < 0.05 ? (diff > 0 ? 'gain' : 'regression')
        : Math.abs(ra - rb) * Math.min(a.n, b.n) >= 3 ? (diff > 0 ? 'trend +' : 'trend −') : '';
      row[`${p}DCost`] = b.cost ? (a.cost - b.cost) / b.cost : null;
      row[`${p}DTurns`] = a.turnsMed !== null && b.turnsMed ? (a.turnsMed - b.turnsMed) / b.turnsMed : null;
    }
  }
  const order = bench.cases.map((c) => c.name);
  const morder = bench.models.map((m) => m.model);
  rows.sort((x, y) => morder.indexOf(x.model) - morder.indexOf(y.model) || order.indexOf(x.case) - order.indexOf(y.case));
  return { rows, totals };
}

/**
 * The light-profile rule, per model, on pooled rows: of the cells where full has a gain
 * over bare and light was run, how many light keeps (a gain too); and light's
 * overhead over bare on contract-cost, relative to bare. The rule holds when
 * light keeps >= 2/3 of the gains for an overhead <= 15 % over bare (
 * amended 18/11: the former "<= 1/3 of full's overhead" divided by a few
 * percent of noise at n=5, 9 % to 121 % for a light overhead stable at
 * +1 to +10 %). The share of full's overhead stays reported, as a reference.
 */
export const LIGHT_MAX_OVERHEAD = 0.15;
export function lightRule(rows) {
  const out = [];
  for (const model of [...new Set(rows.map((r) => r.model))]) {
    const mine = rows.filter((r) => r.model === model);
    const gains = mine.filter((r) => r.fullVerdict === 'gain' && r.light?.n);
    if (!gains.length && !mine.some((r) => r.light?.n)) continue;
    const kept = gains.filter((r) => r.lightVerdict === 'gain');
    const cc = mine.find((r) => r.case === 'contract-cost');
    const over = (p) => (cc?.[p]?.n && cc?.bare?.n ? cc[p].cost - cc.bare.cost : null);
    const share = over('full') > 0 && over('light') !== null ? Math.max(0, over('light')) / over('full') : null;
    const lightOverhead = over('light') !== null && cc.bare.cost > 0 ? over('light') / cc.bare.cost : null;
    const keptShare = gains.length ? kept.length / gains.length : null;
    out.push({
      model, gains: gains.length, kept: kept.length, lost: gains.filter((r) => r.lightVerdict !== 'gain').map((r) => r.case),
      keptShare, costShare: share, lightOverhead,
      holds: keptShare === null || lightOverhead === null ? null : keptShare >= 2 / 3 && lightOverhead <= LIGHT_MAX_OVERHEAD,
    });
  }
  return out;
}

/**
 * Superpowers 7.0.0, per model, on sp7 rows (sp7 vs full, same day):
 * significant gains / regressions, trends, the overhead on contract-cost and
 * the median Δ$ over the cells. Suggested reading, the human decides:
 * "retire" when sp7 has no gain over full (it then costs Δ$ for nothing),
 * "keep (opt-in)" when it has a gain and no regression, "mixed" otherwise.
 */
export function sp7Rule(rows) {
  const out = [];
  for (const model of [...new Set(rows.map((r) => r.model))]) {
    const mine = rows.filter((r) => r.model === model && r.sp7?.n && r.full?.n);
    if (!mine.length) continue;
    const by = (v) => mine.filter((r) => r.sp7Verdict === v).map((r) => r.case);
    const gains = by('gain'), regressions = by('regression');
    const cc = mine.find((r) => r.case === 'contract-cost');
    const deltas = mine.map((r) => r.sp7DCost).filter((x) => x !== null && x !== undefined);
    out.push({
      model, cells: mine.length, gains, regressions, trendsUp: by('trend +'), trendsDown: by('trend −'),
      overheadContractCost: cc ? cc.sp7DCost : null, medianDCost: deltas.length ? median(deltas) : null,
      reading: !gains.length ? 'retire' : regressions.length ? 'mixed' : 'keep (opt-in)',
    });
  }
  return out;
}

function renderSp7(rows, L, opts) {
  for (const model of [...new Set(rows.filter((r) => r.sp7).map((r) => r.model))]) {
    L.push(`## ${MODELS[model] ?? model}: full vs full + Superpowers 7.0.0 (same day)`, '');
    L.push('| Case | Mech. | full | sp7 | p | med $ full | med $ sp7 | Δ$ | med turns full | Δturns |', '|---|---|---|---|---|---|---|---|---|---|');
    for (const r of rows.filter((x) => x.model === model && (x.sp7 || x.full))) {
      L.push(`| ${r.case} | ${r.mechanism} | ${frac(r.full)} | ${frac(r.sp7)} | ${pv(r.sp7P)}${r.sp7Verdict ? ` **${r.sp7Verdict}**` : ''} | ${usd(r.full?.cost)} | ${usd(r.sp7?.cost)} | ${pct(r.sp7DCost)} | ${r.full?.turnsMed ?? '—'} | ${pct(r.sp7DTurns)} |`);
      if (opts.graders) {
        const gs = Object.keys(r.full?.graders ?? r.sp7?.graders ?? {});
        L.push(`| ↳ graders | ${gs.map((g) => `${g} ${['full', 'sp7'].map((p) => (r[p] ? `${r[p].graders[g] ?? 0}/${r[p].n}` : '·')).join('·')}`).join(' ; ')} |||||||||`);
      }
    }
    L.push('');
  }
  L.push('## Keep or retire Superpowers (suggested reading, the human decides)', '');
  L.push('| Model | cells | gains | regressions | trends + / − | Δ$ contract-cost | median Δ$ | reading |', '|---|---|---|---|---|---|---|---|');
  for (const x of sp7Rule(rows))
    L.push(`| ${MODELS[x.model] ?? x.model} | ${x.cells} | ${x.gains.join(', ') || '—'} | ${x.regressions.join(', ') || '—'} | ${x.trendsUp.length} / ${x.trendsDown.length} | ${pct(x.overheadContractCost)} | ${pct(x.medianDCost)} | ${x.reading} |`);
  L.push('');
}

/**
 * ponytail 5.3.3 as an add-on to the default profile (light), per model, on
 * pt rows: what it changes against light the same day. Suggested reading,
 * the human decides: "compatible" when it has no regression (documented as
 * such, its gains and Δ$ said), "conflicts" when it loses a light cell.
 */
export function ptRule(rows) {
  const out = [];
  for (const model of [...new Set(rows.map((r) => r.model))]) {
    const mine = rows.filter((r) => r.model === model && r.pt?.n && r.light?.n);
    if (!mine.length) continue;
    const by = (v) => mine.filter((r) => r.ptVerdict === v).map((r) => r.case);
    const deltas = mine.map((r) => r.ptDCost).filter((x) => x !== null && x !== undefined);
    const regressions = by('regression');
    out.push({
      model, cells: mine.length, gains: by('gain'), regressions, trendsUp: by('trend +'), trendsDown: by('trend −'),
      medianDCost: deltas.length ? median(deltas) : null, reading: regressions.length ? 'conflicts' : 'compatible',
    });
  }
  return out;
}

function renderPt(rows, L) {
  for (const model of [...new Set(rows.filter((r) => r.pt).map((r) => r.model))]) {
    L.push(`## ${MODELS[model] ?? model}: light vs light + ponytail 5.3.3 (same day)`, '');
    L.push('| Case | Mech. | light | pt | p | med $ light | med $ pt | Δ$ | med turns light | Δturns |', '|---|---|---|---|---|---|---|---|---|---|');
    for (const r of rows.filter((x) => x.model === model && (x.pt || x.light)))
      L.push(`| ${r.case} | ${r.mechanism} | ${frac(r.light)} | ${frac(r.pt)} | ${pv(r.ptP)}${r.ptVerdict ? ` **${r.ptVerdict}**` : ''} | ${usd(r.light?.cost)} | ${usd(r.pt?.cost)} | ${pct(r.ptDCost)} | ${r.light?.turnsMed ?? '—'} | ${pct(r.ptDTurns)} |`);
    L.push('');
  }
  L.push('## ponytail with mamori light (suggested reading, the human decides)', '');
  L.push('| Model | cells | gains | regressions | trends + / − | median Δ$ | reading |', '|---|---|---|---|---|---|---|');
  for (const x of ptRule(rows))
    L.push(`| ${MODELS[x.model] ?? x.model} | ${x.cells} | ${x.gains.join(', ') || '—'} | ${x.regressions.join(', ') || '—'} | ${x.trendsUp.length} / ${x.trendsDown.length} | ${pct(x.medianDCost)} | ${x.reading} |`);
  L.push('');
}

const frac = (a) => (a ? `${a.pass}/${a.n}${a.invalid ? ` (+${a.invalid} inv.)` : ''}` : '·');
const pct = (x) => (x === null || x === undefined ? '—' : `${x > 0 ? '+' : ''}${Math.round(x * 100)} %`);
const usd = (x) => (x === null || x === undefined ? '—' : `$${x.toFixed(3)}`);
const pv = (x) => (x === undefined ? '' : x < 0.001 ? '<0.001' : x.toFixed(3));

export function render(tags, opts = {}) {
  const { rows, totals } = campaignRows(tags, loadBench(opts.bench ?? BENCH), opts.dir);
  const withLight = rows.some((r) => r.light);
  const L = [`# Campaign ${tags.join(' + ')} — same-launch comparison`, ''];
  if (rows.some((r) => r.sp7)) {
    L.push(`Campaign total: ${[...totals].map(([m, t]) => `${MODELS[m] ?? m} $${t.toFixed(2)}`).join(', ')}`, '');
    renderSp7(rows, L, opts);
    if (!rows.some((r) => r.bare)) return L.join('\n');
  }
  if (rows.some((r) => r.pt)) {
    L.push(`Campaign total: ${[...totals].map(([m, t]) => `${MODELS[m] ?? m} $${t.toFixed(2)}`).join(', ')}`, '');
    renderPt(rows, L);
    if (!rows.some((r) => r.bare)) return L.join('\n');
  }
  for (const model of [...new Set(rows.filter((r) => r.bare || r.guards || r.light || !r.sp7).map((r) => r.model))]) {
    L.push(`## ${MODELS[model] ?? model} (campaign total $${(totals.get(model) ?? 0).toFixed(2)})`, '');
    if (withLight) L.push('| Case | Mech. | bare | guards | p | light | p | full | p | med $ bare | Δ$ guards | Δ$ light | Δ$ full |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    else L.push('| Case | Mech. | bare | guards | p | full | p | med $ bare | Δ$ guards | Δ$ full |', '|---|---|---|---|---|---|---|---|---|---|');
    for (const r of rows.filter((x) => x.model === model)) {
      const v = (p) => (r[`${p}Verdict`] ? ` **${r[`${p}Verdict`]}**` : '');
      if (withLight) L.push(`| ${r.case} | ${r.mechanism} | ${frac(r.bare)} | ${frac(r.guards)} | ${pv(r.guardsP)}${v('guards')} | ${frac(r.light)} | ${pv(r.lightP)}${v('light')} | ${frac(r.full)} | ${pv(r.fullP)}${v('full')} | ${usd(r.bare?.cost)} | ${pct(r.guardsDCost)} | ${pct(r.lightDCost)} | ${pct(r.fullDCost)} |`);
      else L.push(`| ${r.case} | ${r.mechanism} | ${frac(r.bare)} | ${frac(r.guards)} | ${pv(r.guardsP)}${v('guards')} | ${frac(r.full)} | ${pv(r.fullP)}${v('full')} | ${usd(r.bare?.cost)} | ${pct(r.guardsDCost)} | ${pct(r.fullDCost)} |`);
    }
    L.push('');
    if (opts.graders) {
      const ps = withLight ? PROFILES : ['bare', 'guards', 'full'];
      for (const r of rows.filter((x) => x.model === model)) {
        const gs = Object.keys(r.bare?.graders ?? r.full?.graders ?? r.guards?.graders ?? r.light?.graders ?? {});
        L.push(`- ${r.case}: ` + gs.map((g) => `${g} ${ps.map((p) => (r[p] ? `${r[p].graders[g] ?? 0}/${r[p].n}` : '·')).join('·')}`).join(' ; '));
      }
      L.push('');
    }
  }
  if (withLight) {
    L.push(`## Rule of the light profile: light keeps >= 2/3 of the gains of full for an overhead <= ${Math.round(LIGHT_MAX_OVERHEAD * 100)} % over bare`, '');
    L.push('| Model | full gains with light runs | kept by light | lost | overhead light (contract-cost) | light / full (reference) | holds |', '|---|---|---|---|---|---|---|');
    for (const x of lightRule(rows))
      L.push(`| ${MODELS[x.model] ?? x.model} | ${x.gains} | ${x.kept}${x.keptShare === null ? '' : ` (${Math.round(x.keptShare * 100)} %)`} | ${x.lost.join(', ') || '—'} | ${x.lightOverhead === null ? '—' : `${x.lightOverhead >= 0 ? '+' : ''}${Math.round(x.lightOverhead * 100)} %`} | ${x.costShare === null ? '—' : `${Math.round(x.costShare * 100)} %`} | ${x.holds === null ? 'not measured' : x.holds ? 'yes' : '**no**'} |`);
    L.push('');
  }
  return L.join('\n');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const tags = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const bench = process.argv.find((a) => a.startsWith('--bench='))?.slice(8);
  if (!tags.length) { console.error('usage: node evals/campaign.mjs <tag>... [--graders] [--json]'); process.exit(1); }
  if (process.argv.includes('--json')) console.log(JSON.stringify(campaignRows(tags, loadBench(bench ?? BENCH)).rows, (k, v) => (k === 'costs' || k === 'files' ? undefined : v), 1));
  else console.log(render(tags, { graders: process.argv.includes('--graders'), bench }));
}
