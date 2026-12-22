# Memory — curated markdown, human-in-the-loop

Agent memory as plain markdown files under git, curated by a human.
No memory service, no vector store, no backend. Three reasons:

- **Control** — every fact the agent relies on was reviewed by you.
  Auto-extracted memory is itself a surface you'd have to verify.
- **Portability** — markdown + git works in any harness, any editor,
  any future tool. Nothing to migrate.
- **Zero infra** — nothing to host, pay for, or keep alive.

How the pieces fit:

1. **Contract** (`AGENTS.md` / `CLAUDE.md`) opens with a wiki-first rule:
   read the wiki entry points at session start. That is the retrieval.
2. **`wiki/`** = long-term memory. Stable, human-curated knowledge.
3. **`session-state.md`** = short-term bridge. Survives compaction and
   session boundaries; overwritten each session, not accumulated.
4. **`/journal` skill** = the write path. End of session: update the
   bridge, route each lesson to its destination (the Learn loop).

Honest limit: there is no automatic retrieval. The agent reads what the
contract points it to, plus what it greps for. That is a deliberate
trade — measured on our lab (23-scenario eval): 100% correct outcomes,
zero hallucinated knowledge. The pattern works because the corpus stays
small and curated, which is exactly what the review gate enforces.
