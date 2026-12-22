---
name: wiki-review
disable-model-invocation: true
description: Curate the project wiki with the human — review pending proposals in briefs/wiki-proposals/ and briefs/skill-proposals/, merge the stable ones, archive the rest. Use when the human says wiki-review / curate / review the proposals, or when proposals pile up.
---

# wiki-review — the human gate on project memory

The wiki is what any agent or colleague arriving later relies on. It stays
small and true only because nothing enters it without a human decision.

## Steps

1. **Open the gate**: create `.mamori/wiki-review.lock` (the write guard lets
   `wiki/` writes through only while it exists). Remove it at the end, even on
   interruption — say so if you couldn't. Never create this file outside a
   review the human asked for: the lock is a tripwire, the human is the gate.
2. **List** `briefs/wiki-proposals/*.md` and `briefs/skill-proposals/*/`.
3. **For each proposal**: 2-3 lines — what, where it came from, where it
   would go. Verify any factual claim that the wiki would then assert
   (a stale claim merged is worse than none). Ask: **merge**, **reformulate**,
   **defer**, **reject**.
4. **Merge**: write into `wiki/` at the agreed place (skills: move the
   folder into the harness skill directory). Prune while merging — a page
   that grows should also lose what is no longer true.
5. **Defer**: leave it, add a one-line "revisit when …". **Reject**: move to
   `briefs/wiki-proposals/archive/` with the reason.
6. **Update `wiki/README.md`** if the structure or the read-first list changed.
7. **Close the gate**: delete `.mamori/wiki-review.lock`.

## Principles

- A wiki too full is unread; too empty is useless. Each page earns its place.
- A rejected proposal is the filter working, not a failure.
- No placeholder pages. The wiki follows usage, not anticipation.
- Staleness is a finding: pages nobody cites and nobody updates get flagged
  for archive in the same pass.
