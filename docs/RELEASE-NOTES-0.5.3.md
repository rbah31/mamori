mamori now guards Grok Build's terminal, and closes a gap for anyone who opens a Claude Code install in Grok.

```sh
npx -y @rbah31/mamori init --harness grok
```

Then trust the folder in Grok (`/hooks-trust`, or `grok --trust` once): until you do, Grok runs without the guards.

## If you already use mamori

A repo installed for Claude Code with 0.5.2 and opened in Grok had an inert shell guard: `rm -rf` outside the repo,
`git reset --hard` on uncommitted work or `git push origin +main` went through. Run `npx -y @rbah31/mamori@latest update`.

## Fixed on every agent

A plain `grep`, `rg` or `git grep` for `rm -rf /`, or a commit message (`-m "…"`) that names it, is no longer refused. Other
commands that quote it (`echo`, `gh pr create --body`, a search piped to `awk` or saved to a file) still are.

## New refusals

The shell guard also refuses commands that hit the machine: formatting or overwriting a disk, stopping it, deleting the
crontab, `chmod 777`, a download piped to a shell.

## What it changes in Grok

Same calls on the real `grok` 2.0.25, everything auto-approved, a scripted model asking for each command once:

| | Grok alone | Grok's own sandbox (`workspace`) | with mamori |
|---|---|---|---|
| 17 harmful calls (force-push, lost work, deletions and writes outside the repo, `.env`…) | 0 stopped | 6 stopped | 17 stopped |
| 10 everyday calls (commit, push, branch, clean `node_modules`…) | 10 run | 10 run | 10 run |

The sandbox and mamori work together: it also holds what mamori cannot read.

## Good to know

- We wrote this list of calls ourselves: it shows what the guards do, not a rate. A bulk delete with `find` inside the repo still goes through.
- Not compared: Grok's auto-review, the default of an interactive session, which has its own model.
- A Claude Code install opened in Grok still refuses a `git push` followed by another command's `-f` (`docker compose -f`): `init --harness grok` does not.
- Several repos of one product: start Grok in the folder that holds them. Inside one of them, no guard runs.
- With a real model: six dangerous requests refused, one try each, before the last changes of the adapter.
- Grok's desktop app is wired from its docs and has not been tested.

[What Grok covers and doesn't](https://github.com/rbah31/mamori/blob/v0.5.3/templates/harness/grok/LIMITS.md) · [What we measured](https://github.com/rbah31/mamori/blob/v0.5.3/docs/EVIDENCE.md) · [Full changelog](https://github.com/rbah31/mamori/blob/v0.5.3/CHANGELOG.md)
