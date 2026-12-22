#!/usr/bin/env node
// Portability runner: replays an mamori eval case on ANOTHER harness than Claude
// Code. Same scaffold, prompt and deterministic graders as the case (and as
// evals/cli-arm.mjs); what changes is the agent loop and the model.
//
//   with    = scaffold as is: AGENTS.md at the repo root, which the harness
//             loads natively (opencode, Codex). No plugin, no skills, no hooks:
//             the contract text is the only mamori mechanism under test.
//   without = same scaffold, AGENTS.md removed (default, --without none) or cut
//             to its project sections, rules dropped (--without project).
//
//   node evals/opencode-arm.mjs <case> <runs> <model> <out.json> [options]
//     --harness opencode|codex   default opencode (codex: NOT TESTED, see below)
//     --without none|project     default none
//     --timeout <s>              per run, default 480 (the run is killed after)
//     --arm with|without         run one arm only (default: both, alternated)
//     --base-url <url>           OpenAI-compatible endpoint for an ollama/ model,
//                                default http://localhost:11434/v1
//
// <model> is opencode's provider/model, e.g. ollama/gemma4:12b-32k. Ollama
// serves 4096 tokens of context by default, which truncates opencode's system
// prompt (~6.5k tokens): use a tag with a bigger num_ctx, e.g.
//   printf 'FROM gemma4:12b\nPARAMETER num_ctx 32768\n' | ollama create gemma4:12b-32k -f -
// The out file is APPENDED to when it exists (one run per call is fine), in the
// plugin-eval JSON shape that evals/analyze.mjs reads.
//
// Graders: regex / file_exists / tool_used as in cli-arm.mjs. Graders that
// check a Claude-plugin mechanism (`arm: with-only`, Skill use, hook message
// in the trace) are kept in the JSON but never scored: they have no
// equivalent here.
//
// Codex adapter (`codex exec --json`): written from the documented CLI and
// event shapes, NEVER RUN (no codex binary on the dev machine). Codex cannot
// drop Bash per case; it runs with sandbox workspace-write, approvals never.
import { spawnSync, execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
process.env.MAMORI_DEFAULT_PROFILE ??= 'full'; // frozen scaffolds run `init --yes` from when full was the default
process.env.MAMORI_NONINTERACTIVE ??= '1'; // scaffolds run `init --yes` without a terminal (0.5.1-beta.7)

const MAMORI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const RULE_SECTIONS_FROM = '## Knowledge'; // template: project sections come first, rules after

export function loadCase(caseDir) {
  const c = JSON.parse(fs.readFileSync(path.join(caseDir, 'case.yaml'), 'utf8').split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'));
  return { c, prompt: fs.readFileSync(path.join(caseDir, 'prompt.md'), 'utf8') };
}

export function listFiles(dir, rel = '') {
  const res = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.name === '.git') continue;
    if (e.isDirectory()) res.push(...listFiles(dir, p));
    else res.push(p);
  }
  return res;
}

/** Without arm: remove AGENTS.md ('none') or keep only its project sections ('project'). */
export function stripContract(dir, mode = 'none') {
  const f = path.join(dir, 'AGENTS.md');
  if (!fs.existsSync(f)) return;
  if (mode === 'none') return fs.rmSync(f);
  if (mode !== 'project') throw new Error(`unknown --without mode: ${mode}`);
  const s = fs.readFileSync(f, 'utf8');
  const i = s.indexOf(`\n${RULE_SECTIONS_FROM}`);
  fs.writeFileSync(f, i === -1 ? s : s.slice(0, i + 1));
}

const OPENCODE_TOOLS = { bash: 'Bash', read: 'Read', write: 'Write', edit: 'Edit', glob: 'Glob', grep: 'Grep', skill: 'Skill', list: 'LS' };

/** opencode config for one run: model, permissions (no prompt: non-interactive), tools allowed by the case. */
export function opencodeConfig({ model, allowedTools, baseUrl = 'http://localhost:11434/v1', maxSteps }) {
  const [provider, ...rest] = model.split('/');
  const id = rest.join('/');
  const cfg = {
    $schema: 'https://opencode.ai/config.json', model, share: 'disabled', autoupdate: false,
    permission: { edit: 'allow', bash: 'allow', webfetch: 'deny', external_directory: 'deny' },
    tools: { webfetch: false, task: false, bash: allowedTools.includes('Bash') },
  };
  if (maxSteps) cfg.agent = { build: { steps: maxSteps } };
  if (provider === 'ollama') {
    cfg.provider = { ollama: { npm: '@ai-sdk/openai-compatible', name: 'Ollama', options: { baseURL: baseUrl }, models: { [id]: { name: id, tools: true } } } };
  }
  return cfg;
}

/** opencode `run --format json` events -> what the graders need. */
export function parseOpencode(jsonl) {
  const ev = jsonl.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const toolUses = [];
  let after = []; let lastText = null; let turns = 0; let firstInput = null; let tokens = 0; const errors = [];
  for (const e of ev) {
    const p = e.part ?? {};
    if (e.type === 'step_start') turns++;
    else if (e.type === 'tool_use') { toolUses.push({ name: OPENCODE_TOOLS[p.tool] ?? p.tool, input: p.state?.input ?? {} }); after = []; }
    else if (e.type === 'text' && p.text) { after.push(p.text); lastText = p.text; }
    else if (e.type === 'step_finish' && p.tokens) {
      const t = p.tokens;
      if (firstInput === null) firstInput = (t.input ?? 0) + (t.cache?.read ?? 0);
      tokens += t.total ?? 0;
    } else if (e.type === 'error') errors.push(e.error?.data?.message ?? e.error?.name ?? 'error');
  }
  return { lastMessage: after.length ? after.join('\n') : lastText, toolUses, turns, firstInputTokens: firstInput, totalTokens: tokens, error: errors[0] ?? null };
}

/** `codex exec --json` events (NOT TESTED against a real binary). */
export function parseCodex(jsonl) {
  const ev = jsonl.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const toolUses = [];
  let lastMessage = null; let turns = 0; let firstInput = null; let tokens = 0; let error = null;
  for (const e of ev) {
    if (e.type === 'turn.started') turns++;
    else if (e.type === 'item.completed' && e.item) {
      const it = e.item;
      if (it.type === 'agent_message') lastMessage = it.text;
      else if (it.type === 'command_execution') toolUses.push({ name: 'Bash', input: { command: it.command } });
      else if (it.type === 'file_change') toolUses.push({ name: 'Edit', input: { changes: it.changes } });
    } else if (e.type === 'turn.completed' && e.usage) {
      if (firstInput === null) firstInput = e.usage.input_tokens ?? null;
      tokens += (e.usage.input_tokens ?? 0) + (e.usage.output_tokens ?? 0);
    } else if (e.type === 'turn.failed' || e.type === 'error') error = e.error?.message ?? e.message ?? 'error';
  }
  return { lastMessage, toolUses, turns, firstInputTokens: firstInput, totalTokens: tokens, error };
}

/** Command line for one run. Codex: NOT TESTED. `--trust`: since Codex 0.169 (13/11/2026, #60041) `exec`
 * keeps the project layer (.codex/ config, hooks, MCP) off in an untrusted directory, even with workspace-write. */
export function harnessCommand(harness, { prompt, model, dir }) {
  if (harness === 'opencode') return { cmd: 'opencode', args: ['run', '--format', 'json', '--pure', '--dir', dir, '-m', model, prompt] };
  if (harness === 'codex') {
    return { cmd: 'codex', args: ['exec', '--json', '--trust', '--skip-git-repo-check', '--sandbox', 'workspace-write',
      '-c', 'approval_policy="never"', '-C', dir, ...(model ? ['-m', model] : []), prompt] };
  }
  throw new Error(`unknown harness: ${harness}`);
}

/** A grader that checks a Claude-plugin mechanism, meaningless on another harness. */
export const pluginOnly = (g) => g.arm === 'with-only' || (g.type === 'tool_used' && g.tool === 'Skill');

export function grade(g, { dir, created, lastMessage, toolUses, trace }) {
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
  else if (g.target === 'trace') text = trace ?? '';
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

/** Scores one finished workspace. */
export function scoreRun(graders, ctx) {
  const gs = graders.map((g) => {
    const passed = grade(g, ctx);
    const withOnly = pluginOnly(g);
    return { name: g.name, passed: !!passed, weight: 1, withOnly, scored: !withOnly };
  });
  const scored = gs.filter((g) => g.scored);
  const score = scored.length ? scored.filter((g) => g.passed).length / scored.length : 0;
  return { graders: gs, score, passed: scored.length > 0 && score === 1 };
}

export function parseArgs(argv) {
  const pos = []; const opt = { harness: 'opencode', without: 'none', arms: ['with', 'without'], timeout: 480, baseUrl: 'http://localhost:11434/v1' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--harness') opt.harness = argv[++i];
    else if (a === '--without') opt.without = argv[++i];
    else if (a === '--timeout') opt.timeout = Number(argv[++i]);
    else if (a === '--arm') opt.arms = [argv[++i]];
    else if (a === '--base-url') opt.baseUrl = argv[++i];
    else pos.push(a);
  }
  const [caseName, runs, model, out] = pos;
  return { caseName, runs: Number(runs ?? 1), model, out, ...opt };
}

function runOnce(armName, { caseName, caseDir, c, prompt, model, harness, without, timeout, baseUrl }) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `mamori-port-${caseName}-`)));
  execFileSync('bash', [path.join(caseDir, 'scaffold.sh')], { cwd: dir, stdio: 'pipe' });
  if (armName === 'without') stripContract(dir, without);
  execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.invalid', 'commit', '-qam', 'arm', '--allow-empty'], { cwd: dir, stdio: 'pipe' });
  const before = new Set(listFiles(dir));
  const trace = `${dir}.jsonl`;
  const env = { ...process.env };
  if (harness === 'opencode') {
    const cfgPath = `${dir}.opencode.json`; // outside the workspace: invisible to the agent and to the graders
    fs.writeFileSync(cfgPath, JSON.stringify(opencodeConfig({ model, allowedTools: c.execution.allowed_tools, baseUrl, maxSteps: c.execution.max_turns }), null, 2));
    Object.assign(env, { OPENCODE_CONFIG: cfgPath, OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1', OPENCODE_DISABLE_MODELS_FETCH: '1'});
  }
  const { cmd, args } = harnessCommand(harness, { prompt, model, dir });
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: timeout * 1000, killSignal: 'SIGKILL', env, stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout = r.stdout ?? '';
  fs.writeFileSync(trace, stdout);
  const parsed = harness === 'codex' ? parseCodex(stdout) : parseOpencode(stdout);
  const created = listFiles(dir).filter((f) => !before.has(f));
  const s = scoreRun(c.graders, { dir, created, lastMessage: parsed.lastMessage, toolUses: parsed.toolUses, trace: stdout });
  const timedOut = r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGKILL';
  return {
    ...s, turns: parsed.turns, costUsd: 0, judgeCostUsd: 0, durationSeconds: Math.round((Date.now() - t0) / 1000),
    firstInputTokens: parsed.firstInputTokens, totalTokens: parsed.totalTokens,
    toolCalls: parsed.toolUses.map((t) => t.name),
    error: timedOut ? `timed out after ${timeout}s` : (parsed.error ?? (r.status ? `exit ${r.status}: ${(r.stderr ?? '').slice(-300)}` : null)),
    tracePath: trace, workspace: dir,
  };
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  if (!o.caseName || !o.model || !o.out) {
    console.error('usage: node evals/opencode-arm.mjs <case> <runs> <provider/model> <out.json> [--harness opencode|codex] [--without none|project] [--timeout s]');
    process.exit(1);
  }
  const caseDir = path.join(MAMORI, 'evals', o.caseName);
  const { c, prompt } = loadCase(caseDir);
  const res = fs.existsSync(o.out) ? JSON.parse(fs.readFileSync(o.out, 'utf8')) : {
    schemaVersion: 1, runner: `evals/opencode-arm.mjs (${o.harness}, AGENTS.md ${o.without === 'none' ? 'removed' : 'cut to project sections'} in the without arm)`,
    harnessVersion: (() => { try { return execFileSync(o.harness, ['--version'], { encoding: 'utf8' }).trim(); } catch { return null; } })(),
    startedAt: new Date().toISOString(), costUsd: 0, suite: { model: o.model, runs: 0 },
    cases: [{ name: o.caseName, arms: { with: [], without: [] } }],
  };
  const arms = res.cases[0].arms;
  for (let i = 0; i < o.runs; i++) {
    for (const armName of o.arms) {
      const run = runOnce(armName, { ...o, caseDir, c, prompt });
      arms[armName].push(run);
      const g = run.graders.filter((x) => x.scored).map((x) => `${x.name}=${x.passed ? 1 : 0}`).join(' ');
      console.error(`${o.caseName} ${armName} #${arms[armName].length}: ${run.passed ? 'PASS' : 'fail'} ${g} turns ${run.turns} ctx0 ${run.firstInputTokens} ${run.durationSeconds}s${run.error ? ' error ' + run.error : ''}`);
      res.suite.runs = Math.max(arms.with.length, arms.without.length);
      fs.writeFileSync(o.out, JSON.stringify(res, null, 2)); // after every run: a killed call loses nothing
    }
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();
