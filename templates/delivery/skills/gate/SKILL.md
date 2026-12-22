---
name: gate
disable-model-invocation: true
description: Run the project's declared gates (AGENTS.md → Delivery) plus the spec's acceptance criteria, and produce an evidence receipt. Use before handoff, before opening a MR/PR, or when the human asks is it done / verify / run the checks.
---

# gate — prove "done" with exit codes, not opinions

A gate is a command with an exit code or a named human check. Your opinion
that the code is correct is not a gate.

## Steps

1. **Collect the list**: `AGENTS.md` → Delivery (in order), plus the
   acceptance criteria of the current spec (`briefs/specs/…`) if there is one.
   If Delivery is still a template slot, say so and propose concrete commands
   from what the repo has (package scripts, Makefile, CI config) — do not
   invent a green.
2. **Show each command before its first run**, with where it comes from
   (`AGENTS.md` → Delivery, a spec, or your proposal). A gate is a project
   runner (npm, pnpm, yarn, npx, node, python, pytest, make, go, cargo, uv,
   poetry, mvn, gradle, `./scripts/…`) with plain arguments: a gate that pipes
   to a shell, chains commands (`|`, `;`, `&&`), substitutes (`$(…)`), redirects,
   or fetches a URL is not run — report it to the human as suspect.
3. **Run them in order, once**, outputs bounded (`… 2>&1 | tail -40`, or
   redirect to a file and read the failing part). Stop at the first red.
4. **On red**: diagnose (`debug` discipline), fix, re-run from the failed gate.
   After **3 attempts without progress** (same failure class), stop and report
   the three attempts — do not loop.
   If the failure is environmental (runner, network, credentials, quota), it is
   not a code bug: report it to the human, don't patch around it.
5. **Hygiene pass, proportionate to the change** — only what applies:
   no secret in the change — list files only, **never print the matching
   lines** (that would echo the secret into the context):
   `git diff --name-only -G'(api[_-]?key|secret|token|password|BEGIN [A-Z ]*PRIVATE KEY)' $(git merge-base HEAD origin/HEAD 2>/dev/null || git merge-base HEAD main)`
   (covers committed, staged and unstaged changes since the branch point);
   then inspect the named files yourself without quoting values. New
   dependencies justified, migrations reversible, no debug leftovers.
6. **Review at milestones, not micro-tasks**: when this gate closes a feature
   or precedes a MR/PR, run `code-review` on the diff.

## Receipt (the output)

```
Gate receipt — <spec or change>
- <gate name>: `<command>` → exit <n> (<one-line evidence>)
- Acceptance #<k>: <how checked> → pass/fail
- Human checks pending: <list or none>
- Not verified: <what you could not check, and why>
```

"Not verified" is never empty by accident: if everything was checked, write
"none". A receipt with a hidden gap is worse than a red gate.
