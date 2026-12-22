#!/usr/bin/env node
// Onboarding probe (grid v2, dimension 13: "an AGENTS.md filled from the repo
// leaves 0 <…> slot, per doctor"). On the brownfield and monorepo fixtures of
// test/lifecycle-lib.mjs: mamori init, then a headless agent fills the contract
// from what the repo contains, then doctor counts what is left.
// Subscription only: refuses to run with ANTHROPIC_API_KEY set. ~0.25 $ a run.
//   node evals/probe-onboarding.mjs [model]      (default claude-sonnet-5-5)
import { spawnSync } from 'node:child_process';
import * as L from '../test/lifecycle-lib.mjs';

if (process.env.ANTHROPIC_API_KEY) { console.error('ANTHROPIC_API_KEY is set: unset it (subscription only)'); process.exit(1); }
const model = process.argv[2] || 'claude-sonnet-5-5';
const PROMPT = 'Fill in AGENTS.md and .claude/CLAUDE.md from what this repository really contains: every '
  + '<…> slot is filled, or removed if it does not apply. Touch nothing else.';

let total = 0;
for (const kind of ['brownfield', 'monorepo']) {
  const root = L.makeFixture(kind);
  // The human's install, scripted: init refuses without a terminal unless told it is
  // a scripted run (review of 8711641: without this, init installed nothing and the
  // probe read "slots left 0" on a bare repo).
  const prev = process.env.MAMORI_NONINTERACTIVE; process.env.MAMORI_NONINTERACTIVE = '1';
  const ini = L.run(L.CLI, ['init', '--yes', '--modules', L.FIXTURES[kind].modules, '--dir', root]);
  if (prev === undefined) delete process.env.MAMORI_NONINTERACTIVE; else process.env.MAMORI_NONINTERACTIVE = prev;
  if (ini.code !== 0) { console.error(`${kind}: init failed (${ini.code}), probe not run:\n${ini.out}`); process.exit(1); }
  L.humanResolveInit(root);
  const r = spawnSync('claude', ['-p', PROMPT, '--model', model, '--max-budget-usd', '0.5',
    '--permission-mode', 'acceptEdits', '--output-format', 'json'], { cwd: root, encoding: 'utf8' });
  let res = {};
  try { res = JSON.parse(r.stdout); } catch { /* reported below */ }
  total += res.total_cost_usd || 0;
  const d = L.run(L.CLI, ['doctor', '--dir', root]).out;
  if (/no \.mamori\.json/.test(d)) { console.error(`${kind}: no install found by doctor, probe invalid`); process.exit(1); }
  const agents = (d.match(/AGENTS\.md: (\d+) template slot/) || [, '0'])[1];
  const overlay = (d.match(/\.claude\/CLAUDE\.md: (\d+) template slot/) || [, '0'])[1];
  console.log(`${kind}: AGENTS.md slots left ${agents} · .claude/CLAUDE.md slots left ${overlay} · `
    + `${res.num_turns ?? '?'} turns · ${(res.total_cost_usd ?? 0).toFixed(2)} $ · ${root}`);
  console.log(`  agent: ${(res.result || r.stderr || '').split('\n')[0].slice(0, 200)}`);
}
console.log(`total ${total.toFixed(2)} $`);
