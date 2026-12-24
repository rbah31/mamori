#!/usr/bin/env node
// Records the system under test in evals/bench-v1.json: rewrites the fingerprints of its last entry,
// or opens the next one (--new "<note>"). Run after changing bin/ or templates/.
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
const REPO = path.join(import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname), '..');
const F = path.join(REPO, 'evals/bench-v1.json');
let text = fs.readFileSync(F, 'utf8'); // edited as text: the earlier entries keep their layout
const b = JSON.parse(text);
const keys = Object.keys(b).filter((k) => /^system_under_test_v1_\d+$/.test(k));
let last = keys.sort((x, y) => x.split('_').at(-1) - y.split('_').at(-1)).at(-1);
if (process.argv[2] === '--new') {
  const next = `system_under_test_v1_${Number(last.split('_').at(-1)) + 1}`;
  const ref = execFileSync('git', ['-C', REPO, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
  b[next] = { note: process.argv[3], ref, tags: [], files: Object.fromEntries(Object.keys(b[last].files).map((f) => [f, ''])) };
  last = next;
}
for (const f of Object.keys(b[last].files)) b[last].files[f] = createHash('sha256').update(fs.readFileSync(path.join(REPO, f))).digest('hex');
const at = text.indexOf(`,\n  "${last}": {`);
text = (at < 0 ? text.replace(/\n\}\n$/, '') : text.slice(0, at)) + `,\n  "${last}": ${JSON.stringify(b[last], null, 2).replaceAll('\n', '\n  ')}\n}\n`;
JSON.parse(text);
fs.writeFileSync(F, text);
console.log(`${last} recorded`);
