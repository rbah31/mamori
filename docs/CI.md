# mamori in CI

*One check on each pull request: the contract and the guards are still there, unchanged and wired. The workflow file
to copy is in [Install](../INSTALL.md#in-ci).*

## The command

Pin the version the repo was installed with:

```sh
npx -y @rbah31/mamori@0.5.5 doctor --strict
# or from GitHub
npx -y 'github:rbah31/mamori#v0.5.5' doctor --strict
# no network: put the archive where CI can read it
npx -y --package=./ci/mamori-0.5.5.tgz mamori doctor --strict
```

## What `doctor --strict` checks

It exits 1 on anything broken, any drift, a slot left, a contract
`setup --check` refuses, or an install of another version. It trusts neither the files nor what `.mamori.json`
records: it compares every installed guard byte for byte with its own version's templates, along with the hook
wiring in `.claude/settings.json`, `disableAllHooks`, Codex's `sandbox_mode`, and installed files git ignores.
Every guard runs under `python3 -I`, so a file planted next to them replaces nothing. It also gives each guard, on a
copy, a call it must refuse, and fails if one lets it through.

It does not read a root `CLAUDE.md`, `CLAUDE.local.md`, `.claude/rules/`, skills or other OpenCode plugins: the review
covers those. In the user settings (`~/.claude/settings.json`) it looks only at `disableAllHooks` and at hooks whose
program is gone.

## When it is red

| Red because | Way out |
|---|---|
| A pending `*.mamori-new` | Merge it, delete it |
| `AGENTS.md` has no `## Zones` section | Add one by hand: the review zones and production URLs the merge and browser guards read (not the Kubernetes [working zones](ZONES.md)) |
| Slots left | `mamori setup` |
| A mamori line changed, or a section of yours | If on purpose and reviewed, run `setup --check --own-sections` in CI |
| A skill, `LIMITS.md`, a guard or its wiring edited | `mamori update` puts the guard and its wiring back; your own hooks stay |
| A guard the profile leaves out | `mamori profile`, or `--accept-guards-off` if the team chose it |
| Installed files git ignores | `git add -f`, or `--local` for a personal trial |
| CI on another version | Pin it |

Without `--strict`, `doctor` exits 0 on drift and TO DO. It needs no terminal. The variable
`MAMORI_NONINTERACTIVE` belongs to scripts the human owns (the eval runners); an agent never sets it, and the
review on the forge is what catches one that does.

## Put the files under review

Ask for a required review on the contract and the guards, with `CODEOWNERS` and "Require review from Code Owners" (or a
GitLab MR approval rule). Cover: `/AGENTS.md`, `/CLAUDE.md`, `/CLAUDE.local.md`, `/.claude/`, `/.mamori.json`,
`/.mamori/`, `/.github/`, `/.gitlab-ci.yml`, `/.gitlab/`, `/CODEOWNERS`, `/.npmrc`, `/ci/`, `/.codex/`,
`/.opencode/`, `/opencode.json(c)`, `/.grok/`, `/.cursor/`, `/.agents/`. The CI files and CODEOWNERS are part of the barrier; `.npmrc` can
make `npx` load code, and `ci/` holds the archive that judges.
