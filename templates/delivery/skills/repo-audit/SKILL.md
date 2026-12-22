---
name: repo-audit
disable-model-invocation: true
description: Audit an existing repo before heavy work (V2, migration, big refactor, taking over a project). Verifies docs against code, surfaces what nobody listed, asks the questions that change the plan, proposes cleanup. Use before a heavy spec on an existing codebase, or when joining a repo.
---

# repo-audit — know the ground before building on it

Output: `briefs/audit-<date>.md`, which the `spec` skill consumes. Read-only:
you change nothing during the audit.

## Steps

1. **Map (bounded)**: top-level layout, languages, entry points, build/test
   commands that actually work (run them — a documented command that fails is
   a finding), CI config, deploy path, dependencies and their age.
2. **Docs vs code**: for each claim in README/docs that the upcoming work
   depends on, check it against the code. Tag each: *true*, *stale*, *false*,
   *unverifiable*. Docs are evidence of what someone believed, not of what is.
3. **Elephants**: what the human did not mention but will hit — dead code on
   the critical path, missing tests around what will change, secrets in the
   repo, security debt, single points of failure, TODO/FIXME clusters,
   generated code edited by hand, conflicting conventions.
4. **Questions that change the plan** (≤7): only questions whose answer would
   change scope, architecture or risk. Not curiosity.
5. **Cleanup proposal**: what to fix *before* the work starts (cheap now,
   expensive later), each with effort and whether it blocks.

## Report format

Sections: Map · Docs vs code (table) · Elephants (severity-ranked) ·
Questions · Cleanup proposal · Not verified. Cite `path:line` for every
factual claim. If you fan out subagents for a large repo, run
`coherence-cross-audit` before writing the report.
