---
name: coherence-cross-audit
disable-model-invocation: true
description: Use before composing results from parallel or isolated subtasks — subagent reports, fan-out research, split investigations — into one deliverable, synthesis, or decision. Also use when reviewing any document assembled from multiple independent sources.
---

# Coherence Cross-Audit

## Overview

Parallelizing work across isolated subtasks improves depth and destroys
coherence: each worker is blind to the others, so contradictions, duplicates
and unit mismatches survive into the composed result — where they read as
verified facts.

Core principle: **an audit pass across all subtask outputs is mandatory
BEFORE composition, every time.** Fan-out without cross-audit is not
parallelism; it is distributed inconsistency.

## The Audit Pass

Run on the full set of outputs, before writing one line of synthesis:

1. **Extract cross-cutting claims** — every fact asserted by more than one
   report, or load-bearing for the decision (licenses, versions, limits,
   prices, names, counts).
2. **Diff them** — same entity, same value? Flag every mismatch.
3. **Classify each mismatch:**
   - **Decision-critical contradiction** (e.g. GPL vs MIT when licensing
     decides go/no-go) → blocks the deliverable until resolved on a
     **primary source**, not on either report.
   - **Factual divergence** (10 vs 100 req/s) → resolve or carry as an
     explicit open point — never average, never silently pick one.
   - **Duplicate** (same item under two names) → merge before counting;
     duplicates inflate totals and fake consensus.
4. **Mark confidence** — claims only one report verified stay labeled
   "unverified by others" in the synthesis.

## What to Scan For

| Defect | Typical form |
|---|---|
| Contradiction | Report B: GPL-3.0 · Report C: MIT |
| Unit/version mismatch | Numbers ×10 apart — someone read a different doc version |
| Double-count | One project listed twice under different names |
| False consensus | Three reports "agree" but two copied the same secondary source |
| Coverage hole | A dimension no subtask actually verified, presented as covered |

## Rationalizations

| Excuse | Reality |
|---|---|
| "The reports mostly agree" | The decision-killers hide in the 5% that don't. Diff them. |
| "Deadline — compose now, note discrepancies later" | A synthesis that launders a contradiction is worse than a late one. Being decisive means blocking on what's unresolved, not picking a side silently. |
| "I'll mention the discrepancy in passing" | A contradiction that decides go/no-go is a blocker, not a footnote. |
| "Each subagent verified its own facts" | Each verified *in isolation*. Cross-subtask consistency is exactly what none of them could see. |

**Real-world origin:** repeated fan-out research runs where the composed
corpus double-counted a project under two names and carried star-counts and
license claims that contradicted across reports — caught only by a dedicated
cross-audit pass, never by the individual workers.
