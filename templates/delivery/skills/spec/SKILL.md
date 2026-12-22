---
name: spec
disable-model-invocation: true
description: Turn an intent into a spec + plan before building — for a small feature (a 20-line spec) or a heavy piece of work (after repo-audit, a long spec). Use when the human asks for a feature, a change, a refactor, or says plan / spec / design this. Ends with a human validation checkpoint.
---

# spec — intent → acceptance → plan

The spec is where the human keeps control once the code goes faster than
anyone can read it. The human brings the goal and the constraints they know;
your job is to add the constraints they don't know, and to make "done"
checkable. Use the strongest model available for this step.

## Size it first

- **Small** (one concern, a few files, reversible): spec inline in the chat or
  `briefs/specs/<slug>.md`, 10-30 lines. Validate, then build.
- **Heavy** (new system, migration, V2, cross-cutting change, production
  risk): run `repo-audit` first if the repo exists, then write
  `briefs/specs/<slug>.md` — as long as needed, no longer.

Same sections either way; depth varies, steps don't.

## Sections

1. **Goal** — the outcome in the human's words, and who it serves.
2. **Known constraints** — what the human said (stack, deadline, budget, zones).
3. **Constraints you add** — what the human did not mention but the change
   touches. Walk this list and keep only what applies, each with one line of
   why: security (authn/z, secrets, input validation, supply chain), data
   (migrations, retention, PII), performance, cost (tokens, infra, egress),
   operability (logs, metrics, rollback), compatibility (APIs, clients,
   versions), tests that don't exist yet. This is the part people used to skip
   for lack of time — it is now the cheap part.
4. **Acceptance criteria** — numbered, each checkable by a command, a test,
   or a named human check. These are invariants: **the human validates them**.
   Map each one to a gate in `AGENTS.md` → Delivery, or add the missing gate.
5. **Plan** — tasks in dependency order. For each: files/areas touched,
   evidence expected, and whether it can run in parallel (disjoint files).
   Mark which tasks need judgment (strong model) vs execution (cheaper model).
6. **Out of scope** — what this change deliberately does not do.
7. **Risks & open questions** — what needs a human call before or during build.

## Checkpoint

Stop and present: acceptance criteria + constraints you added + open
questions. Build starts on the human's go — not before. For a small spec, one
message and a yes is enough.

## Handing to workers

Build with the harness's native mechanism (subagents, workflows, a second
session). Each worker gets: the spec path, its task, the files it owns, the
evidence expected — not the whole conversation. Before composing parallel
results, run `coherence-cross-audit`. Then `gate`.
