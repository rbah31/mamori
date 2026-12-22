---
name: journal
disable-model-invocation: true
description: End-of-session capture. Rewrites the state photo, proposes wiki additions for stable insights, and routes every lesson to its destination (the Learn loop). Use at the end of a working session or when the human says journal / wrap up and capture.
---

# journal — end of session

Pin the session down before it evaporates, for whoever comes next — you in a
fresh session, another agent, or a colleague.

## Steps

1. **Rewrite `briefs/session-state.md` as a photo** (the `handoff` format:
   Goal / Where we are / Next step / Risks, ≤120 lines, rewrite — never
   append). The chronology goes nowhere; the diff and git log already have it.
2. **Route every lesson** — a lesson without a destination is lost:

   | The lesson is… | → becomes | Gate |
   |---|---|---|
   | a **trigger** (when to pull what) | edit of the contract or a skill description | human reviews the diff |
   | **knowledge** (fact, decision, postmortem) | `briefs/wiki-proposals/<topic>.md` | `wiki-review` |
   | a **recurring procedure** | `learn` → `briefs/skill-proposals/` | `wiki-review` |
   | a **checkable invariant** | a gate in `AGENTS.md` → Delivery, a test, or a hook | the gate runs |
   | **ephemeral** | nothing | — |

3. **Decisions with lasting consequences** (architecture, dependency, data
   model): propose them as `briefs/wiki-proposals/decision-<slug>.md` —
   context, decision, alternatives rejected, consequences. This is what a
   colleague's agent will need in six months.
4. **Print the resume block** (see `handoff`).

## Rules

- Never write `wiki/` directly (proposal + human review only).
- Concise, factual, bullets. If it fits in 3 lines, don't make it 10.
