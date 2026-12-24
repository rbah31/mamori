#!/usr/bin/env node
// Regenerates templates/history.json: every version of the templates that
// `mamori update` merges into a user's file (AGENTS.md, .claude/CLAUDE.md, their
// short versions for the light profile, .claude/settings.json, opencode.json, .cursor/hooks.json), taken from git
// history plus the working tree.
// `update` finds the base of a three-way merge by the hash .mamori.json recorded.
// Run after changing one of those templates; test/lifecycle.test.mjs fails
// when the current template is missing from the file.
//   node scripts/template-history.mjs [--check]
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(REPO, 'templates', 'history.json');
const SRCS = ['AGENTS.md', 'AGENTS.short.md', 'harness/claude/CLAUDE.md', 'harness/claude/CLAUDE.short.md', 'harness/claude/settings.json', 'harness/opencode/opencode.json', 'harness/grok/cursor-hooks.json'];
const git = (...a) => execFileSync('git', a, { cwd: REPO, encoding: 'utf8', maxBuffer: 1 << 26 });

const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
const out = {};
for (const src of SRCS) {
  const versions = [...(prev[src] || [])]; // never drop a version once shipped
  let revs = [];
  try { revs = git('log', '--format=%H', '--reverse', 'HEAD', '--', `templates/${src}`).split('\n').filter(Boolean); } catch { /* no git */ }
  for (const r of revs) {
    try { versions.push(git('show', `${r}:templates/${src}`)); } catch { /* deleted at this commit */ }
  }
  versions.push(fs.readFileSync(path.join(REPO, 'templates', src), 'utf8'));
  out[src] = [...new Set(versions)];
}
const text = JSON.stringify(out, null, 1) + '\n';
if (process.argv.includes('--check')) {
  const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
  if (cur !== text) { console.error('templates/history.json is stale: run node scripts/template-history.mjs'); process.exit(1); }
  console.log('templates/history.json up to date');
} else {
  fs.writeFileSync(OUT, text);
  console.log(`templates/history.json: ${SRCS.map((s) => `${s} ${out[s].length}`).join(', ')} (${(text.length / 1024).toFixed(1)} KB)`);
}
