---
name: ship
disable-model-invocation: true
description: Integrate a change once gates are green — branch, commits, push, MR/PR, wait for CI in the shell, then merge only if AGENTS.md → Delivery allows it. Use when the human says ship / open the MR / PR / merge / push this.
---

# ship — from green gates to integrated

Precondition: a `gate` receipt with no red and no unexplained "not verified".
If there isn't one, run `gate` first. Read `AGENTS.md` → Delivery →
Integrate: if it still holds the template text (`<draft MR/PR, human merge |
solo: …>`), the policy is undecided — ask the human, and until then treat it
as *human merge*.

## Steps

1. **Branch**: never commit to `main`/`master`. `git switch -c <type>/<slug>`
   (`feat/`, `fix/`, `refactor/`, `chore/`).
2. **Commits**: follow the style in `git log --oneline -10` (Conventional
   Commits if the repo uses them). One logical change per commit.
3. **Push**: `git push -u origin HEAD`. Never `--force` on a shared branch;
   `--force-with-lease` only on your own branch before review.
4. **Open the MR/PR** — `--draft` under *human merge* (marked ready once CI is green),
   ready (no `--draft`) under *solo auto-merge* (drafts can't merge, and many
   CIs skip them): `gh pr create [--draft]` / `glab mr create [--draft]`.
   Body: context (spec path), what it does, what it doesn't, the gate receipt,
   risks and rollback. No tool installed → print the URL + body.
5. **Wait for CI in the shell, not in the model** — one blocking command, no
   polling by inference (each check would be a paid turn):
   - GitHub: `gh pr checks --watch --fail-fast`
   - GitLab: `glab ci status --live` (or a small loop with backoff + timeout)
   If the command reports **no checks at all**, that is not red: the repo has
   no CI on this branch — follow the *No CI* policy, or report if none is
   declared. Otherwise branch on the verdict:
   - **green** → step 6.
   - **red** → read the failing job's log (bounded), fix, push, wait again.
     Max 3 rounds without progress, then report.
   - **infra** (runner, registry, timeout, credentials) → report to the human;
     it is not a code bug.
6. **Merge per policy** (`AGENTS.md` → Delivery → Integrate):
   - *Human merge* (default, teams): mark ready for review (`gh pr ready`), assign, stop — the human merges.
   - *Solo auto-merge*: allowed only if the policy says so AND the receipt is
     complete AND CI is green — `gh pr merge --auto --squash` (or the repo's
     merge style). Anything touching a production-critical zone still waits
     for the human, whatever the policy.
   - *No CI*: merge after local gates only if the policy says so.
7. **Close the loop**: update `briefs/session-state.md` (what shipped, what's
   next). Deploys are not part of `ship` unless Delivery declares them.
