---
name: resume
disable-model-invocation: true
description: Restart an existing line of work in a fresh session when no resume block was pasted. Use when the human says resume / pick up / continue where we left off.
---

# resume — restart from the photo, not from history

1. Read `AGENTS.md` sections you need, then `briefs/session-state.md`, then the
   most recent file in `briefs/reports/` if the state points to it.
   Read NOTHING else yet — no archives, no old reports, no full git log.
2. Check the photo against reality in one batch: `git status`, `git log
   --oneline -5`, and the one command that proves the "Where we are" claim
   most likely to have gone stale (a test, a branch, a deploy status).
   A photo can be wrong; say so if it is (verify before claiming).
3. State in ≤5 lines: goal, where we are, the next action and its evidence.
   Then do it — unless it is irreversible or the photo lists it as waiting
   on a human decision.
