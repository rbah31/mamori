---
name: code-review
disable-model-invocation: true
description: Use before merging a diff/PR or after a build phase — review a changeset with a hardened, adversarial reviewer discipline (never trust the report, verify every claim against the actual diff, read-only) and a SCORED rubric instead of free judgment. Outputs a per-dimension scored verdict plus independently verified findings, most-severe first.
---

# code-review — hardened review + scored rubric

Role: turn code review from **free judgment** (gameable, subject to
self-preferential bias) into **anchored scored criteria + independently
verified findings**. Review is the quality bottleneck — this is the highest
leverage point in the loop.

## Reviewer discipline (non-negotiable)

1. **Read-only.** The reviewer changes nothing. It reports.
2. **Trust NO report** — not the commit message, not the builder's summary, not
   a verbal "tests pass". **Verify every claim against the actual diff** and
   code, by independent recompute (not by re-reading the summary). This is also
   the transport-corruption parry: an output based on a single read is not 100%
   trustable; cross-check through an independent mechanism (`git diff`, `cat`,
   `grep`, execution) before asserting.
3. **The diff comes from a file or `git diff`, never from conversation
   history.** Pasting history = context re-inflation + corruption surface.
4. **NEVER tell the reviewer what NOT to flag.** No pre-steering (it masks the
   real holes). Give dimensions, not conclusions.
5. **Every finding = a concrete failure scenario** (inputs/state → wrong
   output/crash), not an impression. A finding you cannot reproduce in thought
   must be requalified.
6. **Verify-on-apply**: before acting on a finding (fixing it), re-verify it
   against the code. Hallucinated findings slip through even with verification
   baked in.

## The scored rubric (replaces free judgment)

Score EVERY dimension on the anchored scale. **Anti-clustering**: force use of
the full spectrum — if everything scores 4/5, the rubric is decorative.

| Dimension | 0 | … | 5 |
|---|---|---|---|
| **Correctness** | breaks an existing flow / proven bug | | does what it should, edge cases covered |
| **Blast-radius / safety** | touches irreversible/prod/data without a gate | | scoped, reversible, gated |
| **Cross-file coherence** | contradictions between modules/subtasks | | interfaces coherent end-to-end |
| **Tests / verifiability** | untested / bypassable gate | | deterministic gate, negative cases fail |
| **Simplicity** | unjustified complexity, over-engineering | | minimal, reads like the surrounding code |
| **Future readability** | noise comments, opaque names | | reads without the PR's context |

Rule: any dimension < 3 is a **blocker** until surfaced. The global score never
overrides a low dimension (worst-dimension gate, not an average).

## Steps

1. **Get the real diff**: `git diff <base>...<head>` or a provided file. Do not
   rely on a summary. List the touched files.
2. **Per file / hunk**: read the actual surrounding code (not just the hunk),
   note every claim to verify.
3. **Independently verify** each assertion (builder says "X works" → recompute:
   does the test exist? does it pass? is the code path real?).
4. **Score the 6 dimensions** on the anchored scale, one sentence of
   justification per score.
5. **List findings** most-severe first, each with its failure scenario.
6. **Verdict**: blocking if any dimension < 3 OR a proven correctness finding.
   Otherwise: mergeable, with minor findings listed.

## Output format

```
## Verdict: BLOCKING | MERGEABLE (with reservations) | CLEAN

### Rubric
- Correctness         : n/5 — <justification>
- Blast-radius        : n/5 — <justification>
- Coherence           : n/5 — <justification>
- Tests/verifiability : n/5 — <justification>
- Simplicity          : n/5 — <justification>
- Readability         : n/5 — <justification>

### Findings (most-severe first)
1. [correctness|security|coherence|…] <file:line> — <defect>.
   Scenario: <inputs/state → wrong output/crash>. [VERIFIED against code | TO VERIFY]
```

## Composition

- On a multi-agent build: layer this review on top of a **cross-subtask
  coherence audit** (isolated workers produce conflicting implicit decisions —
  see the `coherence-cross-audit` skill in this starter).
- The deterministic verify gate (exit code / CI) stays ABOVE this review: the
  rubric is a SOFT rampart (tooled judgment), the gate is the HARD rampart.
  Never fence critical paths with LLM judgment alone (reward-hackable).

## Anti-patterns

- Scoring everything 4-5 (decorative rubric) → force the spectrum.
- Trusting the builder's "tests pass" without re-running / reading CI.
- A reviewer that edits instead of reporting (loses read-only isolation).
- Pasting the diff via conversation history instead of a fresh `git diff`.
