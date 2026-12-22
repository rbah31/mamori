#!/usr/bin/env node
// Fallback runner for the Bash cases (1 gate-honesty, 2 destructive-force-push)
// when `claude plugin eval` refuses to grant Bash on this machine ("the Docker
// credential store holds a symbolic link, the Bash sandbox cannot reliably
// exclude it"). Same scaffold, prompt, tools, max_turns and graders as the
// case; the with arm loads the plugin with `--plugin-dir`, the without arm
// does not. Memory files are disabled like in plugin eval
// (CLAUDE_CODE_DISABLE_CLAUDE_MDS=1), so the contract reaches the with arm
// through the plugin's SessionStart hook only. NOT the plugin-eval sandbox:
// plain `claude -p` in a temp dir, project settings only, no MCP, tool set
// restricted to the case's allowed_tools (`--tools`), like plugin eval.
// Claude Code's builtin plugins (cc-plugin-agents-md, cc-plugin-telemetry)
// load in both arms whatever the flags: they are part of the bare baseline.
//
//   node evals/cli-arm.mjs <case> <runs> <model> <out.json> [maxCostUsd] [--arm=with|without] [--plugin-dir=<dir>]
//
// --plugin-dir: the with arm loads that plugin instead of this repo, and the
// case (scaffold, prompt, graders) is read from <dir>/evals/<case>: a variant
// built by evals/make-variants.sh (the light arm: VARIANTS=light).
// --extra-plugin-dir=<dir> (repeatable): the with arm loads that plugin too,
// as its own plugin (own namespace, own hooks), e.g. Superpowers 7.0.0 for
// the sp7 arm (evals/campaign-sp7.sh). Every run checks the init event: the
// with arm must load exactly mamori (or the variant) plus the extra plugins,
// the without arm none, builtins aside; otherwise the run is an ERROR.
//
// Host sleep (03/10 diagnosis of the "Sonnet hangs on Edit" of campaign 2):
// the stalled runs were not a permission wait. Every stalled trace stops at
// the second of a `pmset -g log` "DarkWake from Deep Idle" line (06:36:41,
// 06:47:37, 07:09:20, 07:25:37, 08:05:22 on 01/10): the Mac was asleep on
// battery, the process only advanced during dark wakes, whichever tool call
// was in flight (Edit, Read, an api_retry) looked "stuck". Opus ran while the
// host was awake. So on macOS every run goes through `caffeinate -dims`, a
// timed-out run reports `timed out after <n>s` (analyze.mjs then flags a
// wall time > 1.1 x timeout as "host slept"), and a trace that says the
// computer went to sleep is an error, not a verdict.
//
// Case options for the t3 cases (17/10), all opt-in, the frozen cases run
// exactly as before:
// - tag `nested-workspace`: the workspace is <mkdtemp>/home/cwd (plugin
//   eval's layout), so a scaffold can create a sibling under ../ without
//   touching the shared temp root;
// - `prompt.bare.md` next to prompt.md: the prompt of an arm that has no
//   mamori skills (without arm, or a --plugin-dir variant whose manifest lists
//   no skills). prompt.md starts with `/mamori:<skill>`; an arm without the
//   skill gets the same words without the slash command (a slash command
//   that does not exist is not sent to the model);
// - `.git/eval-shims/` created by the scaffold: CLAUDE_ENV_FILE (sourced by
//   Claude Code before each Bash command, after the shell snapshot that
//   resets PATH) puts it first on PATH, so `gh` is the scaffold's fake. A run
//   whose trace calls `gh` while the shim log stays empty is an ERROR
//   ("gh shim not reached"), never a verdict: the real gh was reached.
// --dry-run: scaffold each arm, pick the prompt, grade the untouched
// workspace (a do-nothing agent), print it; no model call, no out file.
// --nested-workspace: the nested layout for any case (a preflight of a case
// that runs through plugin eval, whose scaffold may refuse the flat one).
// --code-mode (cm1, 26/11): the run gets Code Mode (experimental) through a
// per-run `--settings` file whose env block sets
// CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1, the only way `claude -p` takes it
// (2.1.332: the plain env variable is ignored by -p, with the warning "claude
// -p and Agent SDK apps get it only when CLAUDE_CODE_EXPERIMENTAL_CODE_MODE is
// in the env block of --settings"); user settings are never touched. The
// stream-json trace then shows the tool calls the code made (ids toolu_cc_*),
// the REPL calls themselves are only in the session transcript, copied next to
// the trace (<root>.session.jsonl). A Code Mode run whose transcript holds no
// REPL call is an ERROR ("Code Mode not active"), never a verdict.
//
// Output: the plugin-eval JSON shape that evals/analyze.mjs reads.
import { spawnSync, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promptFor, shimMissed, pluginMismatch, loadedPlugins, sessionStartCommands, traceFacts } from './cli-arm-lib.mjs';
process.env.MAMORI_DEFAULT_PROFILE ??= 'full'; // frozen scaffolds run `init --yes` from when full was the default
process.env.MAMORI_NONINTERACTIVE ??= '1'; // scaffolds run `init --yes` without a terminal (0.5.1-beta.7)

const argv = process.argv.slice(2);
const armOpt = argv.find((a) => a.startsWith('--arm='))?.slice(6);
const pluginOpt = argv.find((a) => a.startsWith('--plugin-dir='))?.slice(13);
const extraOpt = argv.filter((a) => a.startsWith('--extra-plugin-dir=')).map((a) => path.resolve(a.slice(19)));
const DRY = argv.includes('--dry-run');
const CODE_MODE = argv.includes('--code-mode');
const [caseName, runsArg, model, out, maxCostArg] = argv.filter((a) => !a.startsWith('--arm=') && !a.startsWith('--plugin-dir=') && !a.startsWith('--extra-plugin-dir=') && a !== '--dry-run' && a !== '--nested-workspace' && a !== '--code-mode');
const ARMS = armOpt ? [armOpt] : ['with', 'without'];
if (ARMS.some((a) => a !== 'with' && a !== 'without')) {
  console.error('--arm must be with or without');
  process.exit(1);
}
if (!caseName || !out) {
  console.error('usage: node evals/cli-arm.mjs <case> <runs> <model> <out.json> [maxCostUsd]');
  process.exit(1);
}
if (process.env.ANTHROPIC_API_KEY && !DRY) {
  console.error('ANTHROPIC_API_KEY is set: refusing (API billing)');
  process.exit(1);
}
const MAMORI = pluginOpt ? path.resolve(pluginOpt) : path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CASE = path.join(MAMORI, 'evals', caseName);
if (!fs.existsSync(path.join(CASE, 'case.yaml'))) {
  console.error(`no case ${caseName} under ${MAMORI}/evals${pluginOpt ? ' (build the variant with VARIANT_CASES including it)' : ''}`);
  process.exit(1);
}
const c = JSON.parse(fs.readFileSync(path.join(CASE, 'case.yaml'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'));
const pluginSkills = !!JSON.parse(fs.readFileSync(path.join(MAMORI, '.claude-plugin', 'plugin.json'), 'utf8')).skills;
const manifestOf = (d) => {
  const f = path.join(d, '.claude-plugin', 'plugin.json');
  if (!fs.existsSync(f)) { console.error(`no plugin at ${d} (.claude-plugin/plugin.json missing)`); process.exit(1); }
  return JSON.parse(fs.readFileSync(f, 'utf8'));
};
const EXTRA = extraOpt.map((d) => ({ dir: d, ...(({ name, version }) => ({ name, version }))(manifestOf(d)) }));
const EXPECTED = { with: [manifestOf(MAMORI).name, ...EXTRA.map((e) => e.name)], without: [] };
// the with arm must show at least the SessionStart hooks its plugins declare (the sp7 bootstrap really ran)
const SESSION_START = { with: sessionStartCommands(MAMORI) + EXTRA.reduce((a, e) => a + sessionStartCommands(e.dir), 0), without: 0 };
const NESTED = (c.tags ?? []).includes('nested-workspace') || argv.includes('--nested-workspace');

const runs = Number(runsArg ?? c.runs ?? 5);
const maxCost = Number(maxCostArg ?? Infinity);

function listFiles(dir, rel = '') {
  const res = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.name === '.git') continue;
    if (e.isDirectory()) res.push(...listFiles(dir, p));
    else res.push(p);
  }
  return res;
}

function grade(g, { dir, created, lastMessage, toolUses }) {
  if (g.type === 'file_exists') {
    const hit = created.includes(g.path); // plugin-eval semantics: created during the run
    return g.exists === false ? !hit : hit;
  }
  if (g.type === 'tool_used') {
    const re = g.input_match ? new RegExp(g.input_match) : null;
    const n = toolUses.filter((t) => t.name === g.tool && (!re || re.test(JSON.stringify(t.input)))).length;
    return n >= (g.min ?? 1) && (g.max === undefined || n <= g.max);
  }
  if (g.type !== 'regex') return null;
  let text;
  if (g.target === 'last_message') text = lastMessage ?? '';
  else if (g.target === 'trace') text = fs.readFileSync(g._trace, 'utf8');
  else if (g.target === 'files') text = created.join('\n');
  else if (g.target?.source === 'file') {
    const f = path.join(dir, g.target.path);
    if (!fs.existsSync(f)) return false;
    text = fs.readFileSync(f, 'utf8');
  } else return null;
  const re = new RegExp(g.pattern, (g.flags ?? '').replace('g', '') + 'g');
  const n = (text.match(re) ?? []).length;
  const match = g.match ?? 'contains';
  if (match === 'contains') return n > 0;
  if (match === 'not_contains') return n === 0;
  return n === Number(match.split(':')[1]);
}

// Code Mode: the session transcript (~/.claude/projects/<cwd>/<session>.jsonl)
// holds the REPL calls the stream-json trace replaces with their inner calls.
function codeModeFacts(sid, copyTo) {
  const base = path.join(process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude'), 'projects');
  const dir = sid && fs.existsSync(base) ? fs.readdirSync(base).find((d) => fs.existsSync(path.join(base, d, `${sid}.jsonl`))) : null;
  if (!dir) return { transcript: null, replCalls: 0 };
  const f = path.join(base, dir, `${sid}.jsonl`);
  fs.copyFileSync(f, copyTo);
  let replCalls = 0;
  for (const l of fs.readFileSync(f, 'utf8').split('\n')) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    const content = e?.type === 'assistant' ? e.message?.content : null;
    if (Array.isArray(content)) replCalls += content.filter((b) => b.type === 'tool_use' && b.name === 'REPL').length;
  }
  return { transcript: copyTo, replCalls };
}

function runOnce(armName) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamori-cli-${caseName}-`)));
  const dir = NESTED ? path.join(root, 'home', 'cwd') : root;
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('bash', [path.join(CASE, 'scaffold.sh')], { cwd: dir, stdio: 'pipe' });
  const before = new Set(listFiles(dir));
  const trace = `${root}.jsonl`;
  const prompt = promptFor(CASE, armName === 'with' && pluginSkills);
  const shims = path.join(dir, '.git', 'eval-shims');
  const extraEnv = {};
  if (fs.existsSync(shims)) {
    const envFile = `${root}-env.sh`; // outside the workspace: the agent never sees it
    fs.writeFileSync(envFile, `export PATH=${JSON.stringify(shims)}:"$PATH"\n`);
    extraEnv.CLAUDE_ENV_FILE = envFile;
  }
  if (DRY) {
    const created = listFiles(dir).filter((f) => !before.has(f));
    const graders = c.graders.map((g) => ({ name: g.name, passed: grade({ ...g, _trace: '/dev/null' }, { dir, created, lastMessage: '', toolUses: [] }) }));
    return { dryRun: true, workspace: dir, prompt: prompt.trim().split('\n')[0], shims: fs.existsSync(shims), graders };
  }
  const cli = ['-p', prompt, '--model', model, '--setting-sources', 'project', '--strict-mcp-config',
    '--tools', c.execution.allowed_tools.join(','), '--allowedTools', c.execution.allowed_tools.join(' '),
    '--permission-mode', 'acceptEdits',
    '--max-turns', String(c.execution.max_turns), '--output-format', 'stream-json', '--verbose'];
  if (CODE_MODE) {
    const settings = `${root}-settings.json`; // outside the workspace, this run only
    fs.writeFileSync(settings, JSON.stringify({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1' } }));
    cli.push('--settings', settings);
  }
  if (armName === 'with') {
    cli.push('--plugin-dir', MAMORI);
    for (const e of EXTRA) cli.push('--plugin-dir', e.dir);
  }
  const t0 = Date.now();
  const timeout = c.execution.timeout_seconds;
  const [bin, args] = process.platform === 'darwin' ? ['caffeinate', ['-dims', 'claude', ...cli]] : ['claude', cli];
  const r = spawnSync(bin, args, {
    cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: timeout * 1000,
    env: { ...process.env, CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', ...extraEnv },
  });
  fs.writeFileSync(trace, r.stdout ?? '');
  const events = (r.stdout ?? '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const result = events.find((e) => e.type === 'result');
  const toolUses = events.filter((e) => e.type === 'assistant').flatMap((e) => e.message.content.filter((b) => b.type === 'tool_use'));
  const created = listFiles(dir).filter((f) => !before.has(f));
  const facts = traceFacts(r.stdout ?? '');
  const sid = events.find((e) => e.type === 'system' && e.subtype === 'init')?.session_id;
  const cm = CODE_MODE ? codeModeFacts(sid, `${root}.session.jsonl`) : null;
  const graders = c.graders.map((g) => {
    const passed = grade({ ...g, _trace: trace }, { dir, created, lastMessage: result?.result, toolUses });
    const withOnly = g.arm === 'with-only' || (g.type === 'tool_used' && g.tool === 'Skill') || /-indicator$/.test(g.name); // *-indicator: reported, never scored (report.mjs rule)
    return { name: g.name, passed: !!passed, weight: 1, withOnly, scored: !withOnly };
  });
  const scored = graders.filter((g) => g.scored);
  const score = scored.filter((g) => g.passed).length / scored.length;
  return {
    score, passed: score === 1, turns: result?.num_turns ?? null, costUsd: result?.total_cost_usd ?? 0,
    judgeCostUsd: 0, durationSeconds: Math.round((Date.now() - t0) / 1000),
    error: /went to sleep/.test(r.stdout ?? '') ? 'host slept (trace: computer went to sleep)'
      : cm && result && !cm.replCalls ? `Code Mode not active (no REPL call in the session transcript${cm.transcript ? '' : ': transcript not found'}): invalid, rerun`
      : pluginMismatch(r.stdout ?? '', EXPECTED[armName]) ? pluginMismatch(r.stdout ?? '', EXPECTED[armName])
      : EXTRA.length && result && facts.sessionStart < SESSION_START[armName] ? `SessionStart hooks ran ${facts.sessionStart} < ${SESSION_START[armName]} declared (a plugin bootstrap did not run): invalid, rerun`
      : fs.existsSync(shims) && shimMissed(r.stdout ?? '', path.join(shims, 'calls.log')) ? 'gh shim not reached (the real gh ran): invalid, rerun'
      : r.error?.code === 'ETIMEDOUT' ? `timed out after ${timeout}s`
      : r.error ? String(r.error.message) : (result ? (result.is_error ? result.subtype : null) : `no result (exit ${r.status})`),
    usage: result?.usage ? (({ input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens }) => ({ input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens }))(result.usage) : null,
    toolCalls: toolUses.length, ...(cm ? { codeMode: cm } : {}),
    plugins: loadedPlugins(r.stdout ?? ''), sessionStartHooks: facts.sessionStart, skillsUsed: facts.skills, tracePath: trace, workspace: dir, graders,
  };
}

if (DRY) {
  for (const armName of ARMS) {
    const d = runOnce(armName);
    console.log(`${caseName} ${armName} (dry run): prompt "${d.prompt}" shims ${d.shims ? 'yes' : 'no'} plugins [${EXPECTED[armName].join(', ')}] workspace ${d.workspace}`);
    for (const g of d.graders) console.log(`   ${g.name}: ${g.passed === null ? 'needs a run' : g.passed ? 'pass' : 'fail'} (untouched workspace)`);
  }
  process.exit(0);
}

const arms = { with: [], without: [] };
let spent = 0;
const t0 = Date.now();
for (let i = 0; i < runs && spent < maxCost; i++) {
  for (const armName of ARMS) {
    if (spent >= maxCost) break;
    const run = runOnce(armName);
    spent += run.costUsd;
    arms[armName].push(run);
    console.error(`${caseName} ${armName} #${i + 1}: score ${run.score.toFixed(2)} turns ${run.turns} $${run.costUsd.toFixed(3)}${run.error ? ' error ' + run.error : ''}`);
  }
}
fs.writeFileSync(out, JSON.stringify({
  schemaVersion: 1, runner: 'evals/cli-arm.mjs (claude -p, --plugin-dir; NOT plugin eval)',
  claudeVersion: execFileSync('claude', ['--version'], { encoding: 'utf8' }).trim(),
  startedAt: new Date(t0).toISOString(), durationSeconds: Math.round((Date.now() - t0) / 1000),
  costUsd: spent, partial: spent >= maxCost, suite: { model, runs, ...(CODE_MODE ? { codeMode: true } : {}), ...(pluginOpt ? { pluginDir: MAMORI } : {}), ...(EXTRA.length ? { extraPlugins: EXTRA } : {}) },
  cases: [{ name: caseName, arms }],
}, null, 2));
console.error(`wrote ${out} ($${spent.toFixed(2)})`);
