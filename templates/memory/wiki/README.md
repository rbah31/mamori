# Wiki — project knowledge base

> Curated long-term memory for this project. The agent contract
> (`AGENTS.md` / `CLAUDE.md`) instructs the agent to read this file
> silently at session start (wiki-first).

## Conventions

- **One page = one stable topic.** A page exists because it has one
  clear reason to exist. No placeholders, no stubs "for later".
- **Human-curated, never a dump.** An insight enters the wiki when it
  is stable — validated in practice or the product of a finished
  reflection — not because it was mentioned once.
- **Short beats complete.** Pages are read at session start; every
  line costs context. Prune as you merge.

## Entry rule — capture → proposal → human review

The agent **never writes into `wiki/` directly**. The write path is:

1. Agent captures an insight as a proposal file (e.g.
   `briefs/wiki-proposals/<topic>.md`).
2. Human reviews periodically, merges what is stable, discards the rest.

On Claude Code, mamori's hooks refuse agent writes under `wiki/` (Write/Edit,
and shell redirections, `tee`, `sed -i`, `cp`/`mv` into it) unless
`.mamori/wiki-review.lock` exists — the `wiki-review` skill creates it at the
start of a human-supervised review and removes it at the end. Be clear on
what this is: a **tripwire against reflex writes**, not a security wall — the
agent can create the lock itself, and shell indirection is not analyzed. The
real gate is the human reviewing the diff. Other harnesses: see `LIMITS.md`.

## Suggested starting structure

Adapt to the project — start minimal, grow only when a page earns it:

- `architecture.md` — how the system fits together, key decisions.
- `conventions.md` — code style, naming, project-specific rules.
- `decisions/` — one page per significant decision, with rationale.
- `lessons/` — postmortems and validated lessons from real incidents.

## Read-first list

List here the 2–3 pages the agent must read at session start, in
order. Keep this list short — it is the always-on context cost.

1. `architecture.md`
2. (add as the wiki grows)
