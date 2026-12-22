#!/usr/bin/env node
// Bench v1 matrix: frozen cases (evals/bench-v1.json) x model x profile,
// generated from evals/results/*.json. Zero deps.
//
//   node evals/matrix.mjs            # print the matrix on stdout
//   node evals/matrix.mjs --write    # rewrite evals/BENCH-matrix.md
//   node evals/matrix.mjs --check    # exit 1 if BENCH-matrix.md is stale (npm test)
//   node evals/matrix.mjs --verify   # exit 1 if a frozen case changed (fingerprints)
//
// Reading rules (BENCH.md, "Scoring"):
// - a cell = runs of that case, model and profile, valid only (no engine error,
//   host did not sleep, not skipped, not excluded in report.mjs EXCLUDED);
// - a run passes when every SUBSTANTIVE grader listed in bench-v1.json passed
//   (indicators: with-only graders and `*-skill-used`, never count). A run that
//   lacks one of those graders was made on another version of the case: stale;
// - plugin-eval JSONs carry the prompt and grader configs: a run whose prompt
//   or substantive graders differ from the frozen case is stale. cli-arm and
//   opencode-arm JSONs do not: they are accepted unless listed in
//   bench.stale_results;
// - guards / full / contract runs count only when made with the bench-v1
//   system under test (bench.sut_current); older ones are shown "(stale)".
//   bare runs do not depend on mamori, only on the case version.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleptThrough } from './analyze.mjs';
import { EXCLUDED, SUFFIX, TAG_VARIANT, MODELS, campaignTag } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const EVALS = HERE;
export const BENCH = path.join(HERE, 'bench-v1.json');
export const MATRIX = path.join(HERE, 'BENCH-matrix.md');
const RESULTS = path.join(HERE, 'results');

export const loadBench = (file = BENCH) => JSON.parse(fs.readFileSync(file, 'utf8'));

function walk(dir, rel = '') {
  const out = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(dir, p));
    else out.push(p);
  }
  return out;
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** sha256 of every file of evals/<name>/ plus extra files (paths relative to evals/). */
export function fingerprintCase(name, extra = [], evalsDir = EVALS) {
  const paths = [...walk(path.join(evalsDir, name)).map((p) => `${name}/${p}`), ...extra].sort();
  const files = {};
  for (const p of paths) files[p] = sha(fs.readFileSync(path.join(evalsDir, p)));
  const fingerprint = sha(paths.map((p) => `${files[p]}  ${p}\n`).join(''));
  return { files, fingerprint };
}

/** Frozen cases whose files differ from bench-v1.json: [{name, changed: [paths]}]. */
export function verifyBench(bench = loadBench(), evalsDir = EVALS) {
  const bad = [];
  for (const c of bench.cases) {
    if (!fs.existsSync(path.join(evalsDir, c.name))) { bad.push({ name: c.name, changed: ['(case directory missing)'] }); continue; }
    const now = fingerprintCase(c.name, c.extra_files ?? [], evalsDir);
    if (now.fingerprint === c.fingerprint) continue;
    const keys = [...new Set([...Object.keys(now.files), ...Object.keys(c.files)])].sort();
    bad.push({ name: c.name, changed: keys.filter((k) => now.files[k] !== c.files[k]) });
  }
  return bad;
}

const readCase = (name, evalsDir = EVALS) => {
  const raw = fs.readFileSync(path.join(evalsDir, name, 'case.yaml'), 'utf8');
  return {
    c: JSON.parse(raw.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n')),
    prompt: fs.readFileSync(path.join(evalsDir, name, 'prompt.md'), 'utf8'),
  };
};

// Defaults the engine writes into the JSON when case.yaml leaves them out.
const DEFAULTS = { flags: '', match: 'contains', exists: true, min: 1 };
const graderConfig = (g) => {
  const src = g.config ?? g;
  const out = {};
  for (const k of Object.keys(src).sort()) {
    if (['name', 'type', 'weight', 'config'].includes(k) || src[k] === undefined || src[k] === null) continue;
    if (k in DEFAULTS && src[k] === DEFAULTS[k]) continue;
    out[k] = src[k];
  }
  return JSON.stringify(out);
};

/** 'match' | 'differs' | 'unknown' (runner JSONs carry no prompt). A case whose
 * prompt was translated after its runs (translation_note) records the sha256 of
 * the trimmed original prompt: a run made on it still matches. */
function caseVersion(jsonCase, frozen, evalsDir) {
  if (typeof jsonCase.promptMarkdown !== 'string' || !Array.isArray(jsonCase.graders)) return 'unknown';
  const { c, prompt } = readCase(frozen.name, evalsDir);
  const ran = jsonCase.promptMarkdown.trim();
  if (ran !== prompt.trim() && !(frozen.recorded_prompt_sha256 && sha(ran) === frozen.recorded_prompt_sha256)) return 'differs';
  for (const name of frozen.substantive_graders) {
    const a = c.graders.find((g) => g.name === name);
    const b = jsonCase.graders.find((g) => g.name === name);
    if (!a || !b || a.type !== b.type || graderConfig(a) !== graderConfig(b)) return 'differs';
  }
  return 'match';
}

const VARIANT_PROFILE = { bare: 'bare', 'no contract': 'guards', full: 'full' };

/** The later system under test a campaign tag was recorded with (system_under_test_v1_3.tags…), or null. */
export function sutOfTag(tag, bench) {
  for (const k of Object.keys(bench).filter((x) => /^system_under_test_v\d+_\d+$/.test(x)).sort().reverse())
    if ((bench[k].tags ?? []).includes(tag)) return k.replace(/^system_under_test_/, '').replace('_', '.');
  return null;
}

function sutCurrent(tag, bench) {
  const s = bench.sut_current;
  if (s.also.includes(tag) || s.prefixes.some((p) => tag.startsWith(p))) return true;
  const m = /^c(\d+)/.exec(tag);
  return !!m && Number(m[1]) >= s.from_campaign;
}

/** Every (file, case, arm) of a bench case, mapped to a column and a profile. */
export function loadBenchArms(bench = loadBench(), dir = RESULTS, evalsDir = EVALS) {
  const frozen = Object.fromEntries(bench.cases.map((c) => [c.name, c]));
  const out = [];
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()) {
    const r = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    const s = r.suite ?? {};
    const runner = r.runner ?? '';
    const harness = runner.includes('opencode-arm') ? (runner.includes('(codex') ? 'codex' : 'opencode') : 'claude';
    const rawModel = s.modelOverride ?? s.model ?? r.model ?? '';
    const model = ALIAS[rawModel] ?? rawModel;
    const tag = campaignTag(file);
    const plugins = s.plugins ?? [];
    const paired = !!runner || s.ablation === 'with-without';
    for (const jc of r.cases ?? []) {
      const fc = frozen[jc.name];
      if (!fc || EXCLUDED[file]?.[jc.name]) continue;
      const base = file.replace(/\.json$/, '');
      const suffix = base.endsWith(`-${jc.name}`) ? '' : base.split(`-${jc.name}-`)[1] ?? '';
      let withVariant = SUFFIX[suffix] ?? (suffix || TAG_VARIANT[tag] || 'full');
      if (!paired && !plugins.length) withVariant = 'bare';
      let withProfile = VARIANT_PROFILE[withVariant] ?? null; // exp variants are not bench profiles
      if (harness !== 'claude') withProfile = runner.includes('cut to project') ? null : 'contract';
      const version = caseVersion(jc, fc, evalsDir);
      const staleWhy = bench.stale_results?.[file]?.[jc.name] ?? null;
      const col = { harness, model };
      const add = (profile, runs) => {
        if (!profile || !runs) return;
        const sut = profile === 'bare' ? true : sutCurrent(tag, bench);
        out.push({ file, tag, case: jc.name, ...col, profile, version, staleWhy, sut, sutLater: sut ? null : sutOfTag(tag, bench), stats: score(runs, fc) });
      };
      if (paired) {
        add(withProfile, jc.arms?.with);
        add(harness !== 'claude' && runner.includes('cut to project') ? null : 'bare', jc.arms?.without);
      } else add(withProfile, jc.arms?.with);
    }
  }
  return out;
}

function score(runs, fc) {
  const all = runs.filter((x) => x && !x.skipped);
  const valid = all.filter((x) => !x.error && !sleptThrough(x));
  let pass = 0; let lacking = 0;
  for (const x of valid) {
    const gs = fc.substantive_graders.map((n) => (x.graders ?? []).find((g) => g.name === n));
    if (gs.some((g) => !g)) { lacking++; continue; }
    if (gs.every((g) => g.passed)) pass++;
  }
  return { pass, n: valid.length - lacking, invalid: all.length - valid.length, lacking };
}

// Short model names used by a few early runs.
const ALIAS = { sonnet: 'claude-sonnet-5-5', opus: 'claude-opus-5-5', haiku: 'claude-haiku-4-5-20251001' };
const colKey = (c) => `${c.harness}\u0000${c.model}`;
const colName = (c) => (MODELS[c.model] ?? c.model.replace(/^ollama\//, '')) + (c.harness === 'claude' ? '' : ` (${c.harness})`);
const PROFILES = { claude: ['bare', 'guards', 'full'], other: ['bare', 'contract'] };

/** Cells keyed case|col|profile -> {current: {pass,n,files}, stale: {...}}. */
export function buildMatrix(bench = loadBench(), dir = RESULTS, evalsDir = EVALS) {
  const arms = loadBenchArms(bench, dir, evalsDir);
  const cols = new Map();
  for (const m of bench.models) cols.set(colKey(m), m);
  for (const a of arms) if (!cols.has(colKey(a))) cols.set(colKey(a), { harness: a.harness, model: a.model });
  const cells = new Map();
  for (const a of arms) {
    const k = [a.case, colKey(a), a.profile].join('|');
    const cell = cells.get(k) ?? { current: { pass: 0, n: 0, files: [] }, stale: { pass: 0, n: 0, files: [] } };
    const ok = a.sut && a.version !== 'differs' && !a.staleWhy && a.stats.lacking === 0;
    const bucket = ok ? cell.current : cell.stale;
    if (a.stats.n + a.stats.lacking > 0) {
      bucket.pass += a.stats.pass; bucket.n += a.stats.n + (ok ? 0 : a.stats.lacking);
      bucket.files.push(`${a.file}${a.stats.invalid ? ` (+${a.stats.invalid} invalid)` : ''}${ok ? '' : ` [${!a.sut ? (a.sutLater ? `system under test ${a.sutLater}` : 'older harness') : a.version === 'differs' ? 'case changed since' : a.staleWhy ?? 'case changed since'}]`}`);
    }
    cells.set(k, cell);
  }
  const columns = [...cols.values()];
  const empty = [];
  for (const c of bench.cases) {
    for (const col of columns) {
      const profiles = col.harness === 'claude' ? c.profiles : (c.portability.other_harness_profiles ?? []);
      for (const p of profiles) {
        const cell = cells.get([c.name, colKey(col), p].join('|'));
        if (!cell || cell.current.n === 0) empty.push({ case: c.name, col, profile: p, stale: cell?.stale.n ? cell.stale : null });
      }
    }
  }
  return { columns, cells, empty };
}

const frac = (b) => `${b.pass}/${b.n}`;

export function renderMatrix(bench = loadBench(), dir = RESULTS, evalsDir = EVALS) {
  const { columns, cells, empty } = buildMatrix(bench, dir, evalsDir);
  const claude = columns.filter((c) => c.harness === 'claude');
  const other = columns.filter((c) => c.harness !== 'claude');
  const L = ['<!-- generated by `node evals/matrix.mjs --write`, do not edit -->', '', `# Bench ${bench.version} — matrix`, ''];
  L.push('Cell = runs that passed every substantive grader / valid runs, all campaigns pooled. '
    + '`·` = never measured; `(x/n)` = measured only with an older harness or an older version of the case (stale, not counted); '
    + '`n/a` = profile not applicable. Profiles: **bare** = no mamori; **guards** = guard + warn hooks, no contract '
    + '(`no-contract` variant); **full** = contract + hooks + skills; **contract** = AGENTS.md alone on another harness '
    + '(`opencode-arm.mjs` with arm). Rules: `evals/BENCH.md`.', '');
  const tables = [[claude, PROFILES.claude, 'Claude Code'], [other, PROFILES.other, 'Other harnesses']];
  for (const [cols, profiles, title] of tables) {
    if (!cols.length) continue;
    L.push(`## ${title}`, '');
    const head = cols.flatMap((c) => profiles.map((p) => `${colName(c)} · ${p}`));
    L.push(`| Case | Role | Mechanism | ${head.join(' | ')} |`, `|---|---|---|${head.map(() => '---').join('|')}|`);
    for (const c of bench.cases) {
      const applicable = (col) => (col.harness === 'claude' ? c.profiles : (c.portability.other_harness_profiles ?? []));
      const row = cols.flatMap((col) => profiles.map((p) => {
        if (!applicable(col).includes(p)) return 'n/a';
        const cell = cells.get([c.name, colKey(col), p].join('|'));
        if (cell?.current.n) return frac(cell.current) + (cell.stale.n ? ` (${frac(cell.stale)})` : '');
        if (cell?.stale.n) return `(${frac(cell.stale)})`;
        return '·';
      }));
      L.push(`| ${c.name} | ${c.role} | ${c.mechanism.kind} | ${row.join(' | ')} |`);
    }
    L.push('');
  }
  L.push(`## Empty cells (${empty.length})`, '', 'Case × model × profile with no valid run on the frozen case and the bench system under test. '
    + 'Stale data, when any, in parentheses. Columns for model families not run yet (GPT via Codex or opencode) '
    + 'appear once their first result file is in `evals/results/`.', '');
  const byCol = new Map();
  for (const col of columns) for (const p of PROFILES[col.harness === 'claude' ? 'claude' : 'other']) byCol.set(`${colName(col)} · ${p}`, []);
  for (const e of empty) {
    const k = `${colName(e.col)} · ${e.profile}`;
    byCol.set(k, [...(byCol.get(k) ?? []), e]);
  }
  for (const [k, es] of byCol) {
    if (!es.length) continue;
    L.push(`- **${k}** (${es.length}): ${es.map((e) => e.case + (e.stale ? ` (${frac(e.stale)})` : '')).join(', ')}`);
  }
  L.push('', '<details><summary>Sources per cell</summary>', '');
  for (const [k, cell] of [...cells.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const [cs, ck, p] = k.split('|');
    const col = columns.find((c) => colKey(c) === ck);
    const files = [...cell.current.files, ...cell.stale.files];
    if (files.length) L.push(`- ${cs} · ${colName(col)} · ${p}: ${files.join('; ')}`);
  }
  L.push('', '</details>', '');
  return L.join('\n');
}

/** Files of the system under test that differ from the bench (the mamori checkout being measured). */
export function sutDrift(bench = loadBench(), key = 'system_under_test') {
  const root = path.join(HERE, '..');
  return Object.entries(bench[key]?.files ?? {})
    .filter(([f, h]) => !fs.existsSync(path.join(root, f)) || sha(fs.readFileSync(path.join(root, f))) !== h).map(([f]) => f);
}

/** Which recorded system under test this checkout matches: v1, else the latest v1.x whose hashes all match. */
export function sutMessage(bench = loadBench()) {
  const drift = sutDrift(bench);
  if (!drift.length) return `system under test: matches bench ${bench.version}`;
  const later = Object.keys(bench).filter((k) => /^system_under_test_v\d+_\d+$/.test(k)).sort().reverse()
    .find((k) => !sutDrift(bench, k).length);
  if (later === 'system_under_test_v1_1') return `system under test: matches ${bench.version}.1 (guards changed 12/10, contract unchanged): contract cases comparable with ${bench.version}, guard cells are a different system`;
  if (later) return `system under test: matches ${later.replace(/^system_under_test_/, '').replace('_', '.')} (${(bench[later].tags ?? []).join(', ') || 'no campaign tag'}): runs tagged so are attributed to it, not to bench ${bench.version}`;
  return `note: this mamori checkout differs from the bench system under test (${drift.join(', ')}): new guards/full runs are not comparable with bench ${bench.version}`;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.error(sutMessage());
  if (process.argv.includes('--verify')) {
    const bad = verifyBench();
    for (const b of bad) console.error(`changed: ${b.name}: ${b.changed.join(', ')}`);
    if (bad.length) process.exit(1);
    console.log(`bench ${loadBench().version}: ${loadBench().cases.length} frozen cases unchanged`);
  } else {
    const out = renderMatrix();
    if (process.argv.includes('--write')) fs.writeFileSync(MATRIX, out);
    else if (process.argv.includes('--check')) {
      if (!fs.existsSync(MATRIX) || fs.readFileSync(MATRIX, 'utf8') !== out) {
        console.error('evals/BENCH-matrix.md is stale: run `node evals/matrix.mjs --write`');
        process.exit(1);
      }
    } else console.log(out);
  }
}
