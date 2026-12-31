# Living with mamori

*It's installed: what changes, and what you do now. Not installed yet? [Install](../INSTALL.md).*

## What changes in your sessions

Work with your agent as before. Three things are new:

- **It reads a contract first**: `AGENTS.md`, your project's rules for it.
- **A risky action is refused.** The agent is told why, and should tell you. If you really want that action, run it
  yourself in your terminal.
- **A sensitive action asks you first**: a merge in a zone under review, a browser action on a production site, a
  change on a cluster set to "ask". You declare these places.

## Make the contract yours

`mamori setup` fills `AGENTS.md` from your repo. After that, edit it whenever you like: which parts are risky, what
"done" means, what to run before a merge.

**You edit it, your agent doesn't.** These are the rules it works under, so it proposes the text and you paste it.
(On Codex nothing enforces this: put the file [under review](CI.md#put-the-files-under-review).)

Had an `AGENTS.md` or a `CLAUDE.md` before mamori? [Your existing files](EXISTING-FILES.md).

## Commands

`mamori` stands for `npx -y @rbah31/mamori`. Type them in your own terminal.

| You want to | Type |
|---|---|
| Fill the contract | `mamori setup` |
| Fill it with your agent's help | `mamori setup --agent` |
| Check that everything is wired | `mamori doctor` |
| See what the guards stopped here, and why | `mamori report` |
| See your profile, or change it | `mamori profile`, `mamori profile full` |
| See the working zones in effect | `mamori zones` |
| Keep the prompt cache 1 hour (parallel sessions, long breaks) | `mamori update --cache 1h` |
| Update | `npx -y @rbah31/mamori@latest update` |
| Uninstall | `mamori remove` |

## When to go further

- **You want ready-made commands** (`/spec`, `/gate`, `/ship`, `/handoff`…) **or a project memory**: switch to the
  full profile. [What each skill does](SKILLS.md). It costs more: up to a third more than
  no mamori at all on a trivial task ([Evidence](EVIDENCE.md)).
- **You work as a team**: put the contract and the guards under review, and [check them in CI](CI.md).
- **Your product has several repos, or your agent reaches a cluster**: [working zones](ZONES.md).

## Update and remove

Commit first, so that `git diff` shows what mamori wrote.

**`update`** refreshes what you never touched and merges what you edited. When it can't decide, it leaves a
`*.mamori-new` next to your file: compare, merge, delete it.

**`remove`** deletes the files mamori wrote, keeps the ones you edited, and puts back what it had set aside.

## A personal trial with `--local`

`init --local` puts mamori's files in a marked block of `.git/info/exclude`: off `git status`, never committed.
`remove` takes the block back. Things to know:

- That file is shared by every checkout of the repository, linked worktrees included: during a trial in one,
  these paths are hidden in the others too. Each install keeps its own block (one per worktree and per folder).
- A tracked file mamori merges into (`.claude/settings.json`) still shows as modified: do not commit it during
  the trial.
- `doctor` turns red when a `--local` trial is no longer hidden from git.

<details>
<summary>With several worktrees</summary>

A command that writes cleans another checkout's block only once git has forgotten that
worktree (`git worktree remove` or `prune`). A worktree moved with `mv`, or deleted without `prune`, keeps its
block: `doctor` names it. A locked worktree's block is never taken, nor a block whose end line was deleted by
hand. An exclude file shared by link between several repositories works, but one repository can take another's
block as stale: give each repository its own.

</details>
