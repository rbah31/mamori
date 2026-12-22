---
name: handoff
disable-model-invocation: true
description: Cut a session cleanly. Use when the human says handoff / wrap up / new session, at a milestone boundary, or around ~2 h of session or the first compaction. Rewrites the state photo and prints a self-sufficient resume block for a fresh session.
---

# handoff — cut the session, keep the thread

Long sessions are the most expensive thing an agent does: every turn re-reads
the whole context, and quality drops as it grows. Continuity belongs in files.
Run these steps in order, without asking:

1. **Rewrite `briefs/session-state.md` as a photo** (≤120 lines, rewrite the
   sections, never append):
   - **Goal** — what this line of work is for, 2-3 lines.
   - **Where we are** — facts established, decisions taken (not a chronology).
   - **Next step** — ONE action, who does it, the evidence that proves it done.
   - **Risks & open questions** — what can block, what waits on a human call.
   Narrative and history go to a dated report (`briefs/reports/<date>-<slug>.md`,
   ≤150 lines) only if something non-obvious happened; otherwise nowhere.
2. **Print the resume block** — the human pastes it into the next session
   as-is. It must be self-sufficient; the next session guesses nothing:

   ```
   Resume <line of work>.
   Read (and nothing else): briefs/session-state.md [+ exact path of a file
   the next action needs, only if needed].
   Action: <single next action> · Evidence expected: <command/output or check>.
   Context (≤3 lines): <known traps, decisions not to replay, current constraint>.
   ```

Do not load archives or history beyond these files. If the memory module is
installed and a stable insight emerged, run `journal` instead — it includes
this photo and routes the lessons.
