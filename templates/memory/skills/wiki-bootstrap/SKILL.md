---
name: wiki-bootstrap
disable-model-invocation: true
description: Build a project wiki from EXISTING documentation (scattered, partial, possibly stale). Use when a project has docs but no curated knowledge base — inventory what exists, verify what is still true, propose pages with evidence anchors, and make the holes explicit instead of papering over them.
---

# wiki-bootstrap — from scattered docs to a verifiable wiki

Most projects are not greenfield: they already have a README, design notes,
maybe a `docs/`, all written at different times, none curated. Starting a wiki
by ignoring that corpus wastes it; starting by *trusting* it imports its rot.
This skill does neither. **Inventory → verify → propose → curate**, and the
wiki that comes out is verifiable by construction.

Ground rules, non-negotiable:

- **Proposal-first.** You draft pages under `briefs/wiki-proposals/` (or the
  project's equivalent). A human merges into `wiki/`. Never write `wiki/`
  directly during bootstrap — bulk-importing unverified claims is how a wiki
  is born already rotten.
- **Never modify the source documents.** They are evidence. A bootstrap that
  "cleans up as it goes" destroys the record of what was claimed when.
- **A hole shown is worth more than a hole hidden.** The failure mode of
  agent wikis is confident completeness (pages that read whole but source
  nothing). Every unknown gets written down as unknown.

## Phase 1 — Inventory (mechanical, ~5 min)

List every doc file with its last-modified date **from git, not mtime**:

```bash
find . -name "*.md" -not -path "*/node_modules/*" -not -path "*/.git/*" \
  | while read f; do echo "$(git log -1 --format=%cs -- "$f")  $f"; done | sort
```

Produce a one-table map: file, date, one-line topic, cluster (README-level /
design notes / archived / generated). Anything under an `archive/` or clearly
superseded directory is **evidence, never source**: it can explain history,
it must not seed pages.

## Phase 2 — Liveness scan (evidence, not reading)

Docs lie in a specific way: they reference files, commands and values that
have since moved or died. Before extracting any claim, test the references:

- Every file path mentioned in a doc → does it exist? ⚠️ **Resolve relative
  to the DOC's own directory first, then repo root.** A naive root-only check
  produces false DEAD verdicts (measured on a real repo: half the "dead" refs
  were alive, referenced relative to their doc).
- Every command shown → does `--help` / a dry-run still accept it?
- Dates and versions → flag anything that names a deadline, a version, or a
  count; these are the claims that rot first.

Output: per doc, a liveness ratio and the list of dead refs. A doc under
~50 % live references is quarantined: mine it for topics, trust none of its
claims without re-verification.

## Phase 3 — Coverage map: where the holes are

Cross the code's top-level structure against the docs:

```bash
ls -d */ | grep -vE "node_modules|\.git"   # zones
# for each zone: which docs mention it at all?
```

Three lists come out — and the third is the deliverable people skip:

1. **Covered**: zone has current doc → candidate wiki source.
2. **Stale-covered**: zone has doc, but code moved since (git dates) → page
   must be rebuilt from code, doc is only a starting outline.
3. **Uncovered**: zone has no doc at all → goes to `HOLES.md`, not to a page.

## Phase 4 — Draft pages, every claim anchored

One page = one stable topic. Short beats complete. For each proposed page:

- **Anchor every load-bearing claim** with a machine-checkable comment,
  extracted from evidence you actually gathered — never written from memory
  (measured: 10 % of hand-written anchors were wrong; the remedy creates the
  disease):

  ```markdown
  The auth flow lives in `src/auth/`. <!-- ^ exists src/auth -->
  Sessions are stored in Supabase. <!-- ^ contains src/auth/session.ts supabase -->
  ```

- **Date every claim** that can rot: `(verified 2026-07-27)`. Absolute dates
  only — "recently" is unfalsifiable.
- **Mark single-source claims** as such: `[single-source: README]`.
- **Corrections are additive.** If the bootstrap finds a doc claim that is
  now false, the page says `previously documented as X, now Y (verified
  <date>)` — the old value stays visible. An in-place correction destroys
  the evidence that verification works (measured: our best regression case
  became untestable exactly this way).

## Phase 5 — HOLES.md: what this wiki does not know

A dedicated page listing, bluntly: uncovered zones, quarantined docs,
claims found contradictory during bootstrap, questions the docs raise but
never answer. Each entry is a future page with an owner (human decides).
This page is the wiki's honesty budget — if it is empty, the bootstrap was
not looking.

## Phase 6 — Hand off to curation

- Propose a read-first list (2–3 pages max — every line is session-start
  context someone pays for).
- Human merges proposals page by page; discards freely.
- From then on the standard entry rule applies: capture → proposal → review.

## What comes later (not this skill)

A bootstrapped wiki built this way is **verifiable by construction**: anchors
re-resolve mechanically, dated claims can be re-checked, contradictions
between pages are detectable. Continuous verification (anchor re-resolution,
divergence detection between wiki and code) is a separate concern — this
skill only guarantees the wiki is born checkable.
