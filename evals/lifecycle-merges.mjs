#!/usr/bin/env node
// Lifecycle measurement (grid v2, dimension 13), 0 $: on the three repo
// shapes of test/lifecycle-lib.mjs, install with the previous release, let the
// scripted human settle in, update with the CLI under test, then count what
// still needs a human (manual merges = .mamori-new files left, new slots), check
// doctor, remove, and list the residue. Also the fresh path (init -> doctor ->
// remove) with the same CLI.
//   node evals/lifecycle-merges.mjs            # CLI under test = working tree
//   node evals/lifecycle-merges.mjs v0.3.0     # CLI under test = a tag (before/after)
import * as L from '../test/lifecycle-lib.mjs';

const tag = process.argv[2];
const cli = tag ? L.cliAt(tag) : L.CLI;
const old = L.cliAt(L.PREVIOUS_TAG);
if (!cli || !old) { console.error(`missing tag (${tag || ''} ${L.PREVIOUS_TAG}): fetch tags first`); process.exit(1); }

const rows = [];
for (const kind of Object.keys(L.FIXTURES)) {
  const a = L.pathFresh(kind, cli);
  const b = L.pathUpdate(kind, old, cli);
  rows.push({
    kind,
    initMerges: a.initMerged.length,
    freshDoctor: a.steps.doctor.healthy ? 'healthy' : 'NOT healthy',
    freshResidue: a.residue,
    updateMerges: b.manualMerges.map((f) => f.replace(/\.(mamori|aly)-new$/, '')),
    newSlots: b.slotsFilled,
    updateDoctor: b.steps.doctor.healthy ? 'healthy' : 'NOT healthy',
    updateResidue: b.residue,
  });
}
console.log(`CLI under test: ${tag || 'working tree'} · update from ${L.PREVIOUS_TAG}\n`);
console.log('| Repo | Init merges | Fresh: doctor | Fresh: residue after remove | Update: manual merges | Update: new slot | Update: doctor | Update: residue after remove |');
console.log('|---|---|---|---|---|---|---|---|');
for (const r of rows) {
  console.log(`| ${r.kind} | ${r.initMerges} | ${r.freshDoctor} | ${r.freshResidue.length || 0} | ${r.updateMerges.length}${r.updateMerges.length ? ` (${r.updateMerges.join(', ')})` : ''} | ${r.newSlots ? 'yes' : 'no'} | ${r.updateDoctor} | ${r.updateResidue.length || 0} |`);
}
const avg = rows.reduce((n, r) => n + r.updateMerges.length, 0) / rows.length;
console.log(`\nManual merges per update, mean: ${avg.toFixed(2)}`);
for (const r of rows) for (const x of [...r.freshResidue.map((s) => `fresh: ${s}`), ...r.updateResidue.map((s) => `update: ${s}`)]) console.log(`  residue ${r.kind} ${x}`);
