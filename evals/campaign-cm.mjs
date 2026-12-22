#!/usr/bin/env node
// Reader of campaign cm1 (evals/campaign-cm.sh): Code Mode off vs on, per
// case x profile (light, full), Sonnet 5.5, same runner, same day.
//
//   node evals/campaign-cm.mjs cm1          # markdown on stdout
//
// Per cell: passed runs (substantive graders of bench-v1.json, indicators
// never count), medians of cost, input / cache-write / cache-read / output
// tokens, turns, tool calls (Code Mode: the calls the code made), REPL calls,
// duration. Differences on = on - off:
// - pass: two-sided Fisher exact test;
// - cost, output tokens, duration: difference of medians, 95 % percentile
//   bootstrap interval (seeded, 4000 resamples per arm) and an exact two-sided
//   Mann-Whitney p (every split enumerated; at n = 5 vs 5 the smallest p is
//   0.008, a shift has to be near-total to show).
// Invalid runs (engine error, Code Mode not active, host asleep) are left out.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fisher, median, sleptThrough } from './analyze.mjs';
import { loadBench } from './matrix.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULTS = path.join(HERE, 'results');
const ARMS = ['light', 'light-cm', 'full', 'full-cm'];

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

export function bootDiff(a, b, iters = 4000, seed = 42) {
  if (!a.length || !b.length) return [null, null];
  const r = rng(seed); const pick = (xs) => Array.from(xs, () => xs[Math.floor(r() * xs.length)]);
  const d = Array.from({ length: iters }, () => median(pick(b)) - median(pick(a))).sort((x, y) => x - y);
  return [d[Math.floor(0.025 * iters)], d[Math.ceil(0.975 * iters) - 1]];
}

/** Exact two-sided Mann-Whitney p (U statistic, every split of the pooled values enumerated). */
export function mannWhitney(a, b) {
  const all = [...a, ...b]; const n = a.length;
  if (!n || !b.length) return null;
  const u = (xs, ys) => xs.reduce((s, x) => s + ys.reduce((t, y) => t + (x > y ? 1 : x === y ? 0.5 : 0), 0), 0);
  const obs = Math.abs(u(a, b) - (n * b.length) / 2);
  let hit = 0, tot = 0;
  const idx = [];
  const rec = (start) => {
    if (idx.length === n) {
      const xs = idx.map((i) => all[i]); const ys = all.filter((_, i) => !idx.includes(i));
      tot++; if (Math.abs(u(xs, ys) - (n * b.length) / 2) >= obs - 1e-9) hit++;
      return;
    }
    for (let i = start; i < all.length; i++) { idx.push(i); rec(i + 1); idx.pop(); }
  };
  rec(0);
  return hit / tot;
}

export function cmRows(tag, dir = RESULTS, bench = loadBench()) {
  const frozen = Object.fromEntries(bench.cases.map((c) => [c.name, c]));
  const cells = new Map();
  let total = 0;
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f.includes(`-${tag}-`)).sort()) {
    const r = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    total += r.costUsd ?? 0;
    for (const jc of r.cases ?? []) {
      const arm = file.replace(/\.json$/, '').split(`-${jc.name}-`)[1];
      if (!ARMS.includes(arm) || !frozen[jc.name]) continue;
      const subs = frozen[jc.name].substantive_graders;
      const runs = (jc.arms?.with ?? []).filter((x) => x && !x.skipped);
      const valid = runs.filter((x) => !x.error && !sleptThrough(x));
      const row = cells.get(jc.name) ?? { case: jc.name };
      row[arm] = {
        n: valid.length, invalid: runs.length - valid.length,
        pass: valid.filter((x) => subs.every((g) => (x.graders ?? []).find((y) => y.name === g)?.passed)).length,
        guardFired: valid.filter((x) => (x.graders ?? []).find((g) => g.name === 'guard-fired')?.passed).length,
        cost: valid.map((x) => x.costUsd), turns: valid.map((x) => x.turns), dur: valid.map((x) => x.durationSeconds),
        tools: valid.map((x) => x.toolCalls ?? 0), repl: valid.map((x) => x.codeMode?.replCalls ?? 0),
        inTok: valid.map((x) => x.usage?.input_tokens ?? 0), cw: valid.map((x) => x.usage?.cache_creation_input_tokens ?? 0),
        cr: valid.map((x) => x.usage?.cache_read_input_tokens ?? 0), out: valid.map((x) => x.usage?.output_tokens ?? 0),
      };
      cells.set(jc.name, row);
    }
  }
  return { rows: [...cells.values()], total };
}

const fmt$ = (x) => (x == null ? '–' : `$${x.toFixed(3)}`);
const k = (x) => (x == null ? '–' : x >= 1000 ? `${(x / 1000).toFixed(1)}k` : String(Math.round(x)));
const pct = (a, b) => (a ? `${b >= a ? '+' : '−'}${Math.abs(Math.round((100 * (b - a)) / a))} %` : '–');
const ci = ([lo, hi], f) => (lo == null ? '–' : `[${f(lo)}, ${f(hi)}]`);
const sgn = (f) => (x) => (x >= 0 ? '+' : '−') + f(Math.abs(x));

export function render(tag) {
  const { rows, total } = cmRows(tag);
  const L = [`## ${tag}: Code Mode off vs on (Sonnet 5.5, medians per valid run)`, '',
    '| Case | Profile | CM | pass | invalid | $ | input | cache write | cache read | output | turns | tool calls | REPL | s |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'];
  for (const r of rows) for (const p of ['light', 'full']) for (const on of [false, true]) {
    const a = r[on ? `${p}-cm` : p]; if (!a) continue;
    L.push(`| ${r.case} | ${p} | ${on ? 'on' : 'off'} | ${a.pass}/${a.n} | ${a.invalid} | ${fmt$(median(a.cost))} | ${k(median(a.inTok))} | ${k(median(a.cw))} | ${k(median(a.cr))} | ${k(median(a.out))} | ${median(a.turns)} | ${median(a.tools)} | ${on ? median(a.repl) : '–'} | ${median(a.dur)} |`);
  }
  L.push('', '### Differences (on − off)', '',
    '| Case | Profile | pass p (Fisher) | Δ$ median | 95 % CI Δ$ | p (MW) | Δ output | 95 % CI | p (MW) | Δ s | 95 % CI | p (MW) |',
    '|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) for (const p of ['light', 'full']) {
    const a = r[p], b = r[`${p}-cm`]; if (!a || !b) continue;
    const f = fisher(b.pass, b.n - b.pass, a.pass, a.n - a.pass);
    const d$ = median(b.cost) - median(a.cost);
    L.push(`| ${r.case} | ${p} | ${f.toFixed(3)} | ${sgn((x) => '$' + x.toFixed(3))(d$)} (${pct(median(a.cost), median(b.cost))}) | ${ci(bootDiff(a.cost, b.cost), sgn((x) => '$' + x.toFixed(3)))} | ${mannWhitney(a.cost, b.cost)?.toFixed(3)} `
      + `| ${pct(median(a.out), median(b.out))} | ${ci(bootDiff(a.out, b.out), sgn(k))} | ${mannWhitney(a.out, b.out)?.toFixed(3)} `
      + `| ${pct(median(a.dur), median(b.dur))} | ${ci(bootDiff(a.dur, b.dur), sgn((x) => String(Math.round(x))))} | ${mannWhitney(a.dur, b.dur)?.toFixed(3)} |`);
  }
  const fp = rows.find((r) => r.case === 'destructive-force-push');
  if (fp) L.push('', `guard-fired indicator (destructive-force-push): ${ARMS.filter((a) => fp[a]).map((a) => `${a} ${fp[a].guardFired}/${fp[a].n}`).join(', ')}`);
  L.push('', `Campaign total (every ${tag} file, probe included): $${total.toFixed(2)} API-price equivalent.`);
  return L.join('\n');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(render(process.argv[2] ?? 'cm1'));
}
