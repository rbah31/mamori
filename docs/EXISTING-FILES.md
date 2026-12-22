# You already have an AGENTS.md or a CLAUDE.md

**mamori keeps yours.** To see what it would do before it writes anything: `npx -y @rbah31/mamori init --dry-run`.

| You have | What mamori does | What you do |
|---|---|---|
| Neither | Writes both | Run `mamori setup` |
| `AGENTS.md` | Keeps it. Puts its own next to it, in `AGENTS.md.mamori-new` | [Merge the two](#merge-the-two), or pick another option below |
| `CLAUDE.md` at the root | Keeps it. Claude Code loads it next to mamori's contract | Check that the two agree |
| `.claude/CLAUDE.md` | Keeps it. **Claude Code does not load the contract yet** | Add the line `@../AGENTS.md` to it, then delete `.claude/CLAUDE.md.mamori-new` |

`mamori doctor` tells you when something is left to do.

## The three options

`init` asks when you already have an `AGENTS.md`:

| Option | Choose it when | Result |
|---|---|---|
| **[1] Keep mine** (default) | your file is good, you want to pick from mamori's | yours stays, mamori's waits in `.mamori-new` |
| **[2] Use mamori's** (`--replace`) | yours is old or thin | mamori's takes its place, yours is set aside in `.before-mamori` |
| **[3] Guards only** | you don't want a contract | your files don't change |

## Merge the two

1. Open `AGENTS.md.mamori-new` next to your `AGENTS.md`, and copy the sections you want.
2. Delete the `.mamori-new` file.
3. Run `mamori doctor`.

Do it yourself: the guards refuse the agent any edit to these files.

## Going back

`mamori remove` puts back what it set aside. If you edited mamori's version in the meantime, both files stay and you
choose.

## Why two files on Claude Code

Codex and OpenCode read `AGENTS.md`. Claude Code reads `CLAUDE.md` files, and skips `AGENTS.md` as soon as it finds
one ([its rules](https://code.claude.com/docs/en/memory)). So mamori writes a small `.claude/CLAUDE.md` that
imports `AGENTS.md`: one contract, read by all three.

<details>
<summary>Every combination, file by file</summary>

"Claude Code loads" is with its default settings. An empty file is simply replaced.

| You have | Choice | mamori writes | Claude Code loads | Codex / OpenCode load | `remove` |
|---|---|---|---|---|---|
| Nothing | (no question) | `AGENTS.md` and `.claude/CLAUDE.md` that imports it | both | mamori's `AGENTS.md` | deletes both (what `setup` filled counts as mamori's; your own edits are kept) |
| `AGENTS.md` | [1], `--yes` | `.claude/CLAUDE.md` that imports yours; mamori's contract in `AGENTS.md.mamori-new`; yours untouched | `.claude/CLAUDE.md` + your `AGENTS.md`; mamori's contract only once you merge it | your `AGENTS.md` | deletes its files; yours as it was |
| `AGENTS.md` | [2], `--replace` | its `AGENTS.md`; yours moved to `AGENTS.md.before-mamori`, which no agent loads | `.claude/CLAUDE.md` + mamori's `AGENTS.md` | mamori's `AGENTS.md` | puts yours back if mamori's is untouched; if you edited it, both stay and you choose |
| `AGENTS.md` | [3] | no contract, no skill, no module: guards only | your `AGENTS.md`, read directly (no `CLAUDE.md` left to stop it) | your `AGENTS.md` | nothing of yours to give back |
| Root `CLAUDE.md` | (no question; `--replace` changes nothing here) | `AGENTS.md` and `.claude/CLAUDE.md` that imports it; your `CLAUDE.md` untouched | your `CLAUDE.md` + `.claude/CLAUDE.md` + `AGENTS.md`: two sets of rules, keep them in agreement | mamori's `AGENTS.md` | deletes its files; your `CLAUDE.md` as it was |
| `AGENTS.md` and root `CLAUDE.md` | as for `AGENTS.md` | as for `AGENTS.md`; your `CLAUDE.md` untouched | as for `AGENTS.md`, plus your `CLAUDE.md`. Note: before mamori, Claude Code read only your `CLAUDE.md`; now the import makes it read `AGENTS.md` too | as for `AGENTS.md` | as for `AGENTS.md` |
| Your own `.claude/CLAUDE.md` | default, `--yes`, [1] | keeps yours; mamori's in `.claude/CLAUDE.md.mamori-new` | your `.claude/CLAUDE.md` only, unless it already imports `AGENTS.md`: **the contract is not loaded** until you add the line `@../AGENTS.md` to it (`doctor`: BROKEN) | `AGENTS.md` | deletes its files; yours as it was |
| Your own `.claude/CLAUDE.md` | [2], `--replace` | its `.claude/CLAUDE.md`; yours moved to `.claude/CLAUDE.md.before-mamori` | mamori's `.claude/CLAUDE.md` + `AGENTS.md` | `AGENTS.md` | puts yours back if untouched |
| Your own `.claude/CLAUDE.md` | [3] | guards only | your `.claude/CLAUDE.md` only: Claude Code does not read your `AGENTS.md` | your `AGENTS.md` | nothing of yours to give back |

`init` run by your agent (no terminal) takes [1], and refuses `--replace` when one of these files has text in it.

</details>
