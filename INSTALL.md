# Installing mamori

You need Node 18+ and `python3`, on macOS or Linux.

- [On your machine](#on-your-machine): the agent works under the contract and the guards.
- [In CI](#in-ci): each pull request checks that they are still in place.

## On your machine

In your repository, with your work committed:

```sh
npx -y @rbah31/mamori init      # press Enter at each question
npx -y @rbah31/mamori setup     # fills the contract from your repo, shows a diff
npx -y @rbah31/mamori doctor    # checks the install
```

Then start a new agent session. That's it.

| Variant | Command |
|---|---|
| See what it would write, nothing written | `npx -y @rbah31/mamori init --dry-run` |
| Only for you, kept out of git | `npx -y @rbah31/mamori init --local` |
| Full contract, skills and memory | `npx -y @rbah31/mamori init --profile full` |
| Codex, OpenCode or Grok Build | `npx -y @rbah31/mamori init --harness codex` (or `opencode`, `grok`) |
| Your `AGENTS.md` set aside, mamori's in its place | `npx -y @rbah31/mamori init --replace` |
| Several repos of one product | the same `init`, in the folder that holds them ([working zones](docs/ZONES.md)) |
| Take it back | `npx -y @rbah31/mamori remove` |

You can also ask your agent to run `init`: it installs the defaults and tells you what is left to do.

## In CI

Install on your machine first and commit the files. CI installs nothing: it runs one check, which fails when the
contract or the guards are missing, changed or no longer wired.

```yaml
# .github/workflows/mamori.yml
name: mamori
on: pull_request
permissions:
  contents: read
jobs:
  doctor:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npx -y @rbah31/mamori@0.5.3 doctor --strict
```

On another CI, run that last line. Pin the version you installed with. A red check, no network, the files to put
under review: [mamori in CI](docs/CI.md).

## What lands where

| Piece | Profile | Claude Code | Codex CLI | OpenCode 2 | Grok Build |
|---|---|---|---|---|---|
| Contract | all | `AGENTS.md` + `.claude/CLAUDE.md`, which imports it | `AGENTS.md` | `AGENTS.md` | `AGENTS.md` |
| Guards | all | `.claude/settings.json` + `.claude/hooks/` | `.codex/` | `.opencode/` + `opencode.json` | `.grok/` (terminal) + `.cursor/hooks.json` (desktop) |
| Record and limits | all | `.mamori.json` + `.mamori/` | same | same | same |
| Skills | full | `.claude/skills/` | `.agents/skills/` | `.agents/skills/` | `.agents/skills/` |
| Memory | full | `briefs/session-state.md` + `wiki/README.md` | same | same | same |

In Grok's terminal, trust the folder (`/hooks-trust`, or `grok --trust` once): until then it runs without the guards
and the contract. mamori never does it for you.

In CI, nothing is written.

## Profiles

| Piece | light (default) | full | custom |
|---|---|---|---|
| Contract | short | full | `--contract full\|short\|none` |
| Skills and state file | none | all | `--skills yes\|no` |
| Modules | none | `delivery`, `memory` | `--modules delivery,memory` |
| Guards | all | all | all, or `--no-guard <name>` (repeatable) |

Change later with `npx -y @rbah31/mamori profile <light|full|custom>`.

<details>
<summary>Guard names for <code>--no-guard</code></summary>

Claude Code: `bash`, `write`, `browser`, `merge`, `session-age`, `warn-ignored`, `wait`, `zone`.
OpenCode: `bash`, `write`, `merge`, `wait`, `zone`.
Grok Build: `bash`, `write`, `browser`, `merge`, `warn-ignored`, `wait`, `zone`.

</details>

## Without the npm registry

- **From GitHub:** `npx -y 'github:rbah31/mamori#v0.5.3' init` (keep the quotes).
- **From the archive** of the [GitHub release](https://github.com/rbah31/mamori/releases/tag/v0.5.3):
  `npx -y --package=$HOME/Downloads/mamori-0.5.3.tgz mamori init`

## Next

- It's installed, now what? [Living with mamori](docs/GUIDE.md)
- You already have an `AGENTS.md` or a `CLAUDE.md`: [what happens to yours](docs/EXISTING-FILES.md)
- [Update and remove](docs/GUIDE.md#update-and-remove) · [a personal trial with `--local`](docs/GUIDE.md#a-personal-trial-with---local) · [as a plugin](docs/PLUGIN.md)
- [What the guards stop, and what they don't](docs/SECURITY-LAYERS.md)
