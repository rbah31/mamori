# Codex CLI — what mamori covers, what it doesn't

**Status: written from the Codex sources and tested with scripted calls; not
yet run in a live Codex session.** What is marked "not verified" below may
behave differently on your Codex.

Everything is installed **in the repo** (no `~/.codex` changes):
`AGENTS.md` (read natively), `.agents/skills/` (native skill discovery),
`.codex/config.toml` + `.codex/hooks.json` + `.codex/hooks/` (project layer).

**The project layer loads only when you trust the project in Codex.** Until
then, hooks and sandbox settings are inert — `mamori doctor` reminds you.
Non-interactive runs too: since Codex 0.169, `codex exec` and
`codex review` keep `.codex/` and MCP servers off in an untrusted directory,
even with `--sandbox workspace-write`; pass `--trust` (it saves the trust) or
trust the project once interactively. A CI job without it runs with no guard.
Hooks need `jq`, `git` and `python3` on PATH (the guard fails closed without
`jq` or `python3`), and the session must start **inside this
repo** (not a submodule or nested repo): the hook paths are resolved with
`git rev-parse --show-toplevel`. Elsewhere a hook command fails and Codex
continues without it — silently. `mamori doctor` checks the git root.

## Covered

| Guarantee | Mechanism |
|---|---|
| No writes outside the workspace | `sandbox_mode = "workspace-write"` (enforced by the OS, whatever the form of the write) |
| No non-FF force-push (`-f`, `+refspec`, `--mirror`, global options), destructive git (`clean -f`, `reset --hard`, `checkout -f/--/.`, `switch -f`, `restore`, `stash drop`, `branch -D`), `rm -rf` / `find -delete` outside the repo | `hooks/guard-bash.sh` (exit 2 + deny JSON), commands read by words: quotes, comments, heredocs, `sh -c`, `eval`, wrappers, `cd` escapes |
| The same shell rules as on Claude Code: writes outside the repo (redirections, `tee`, `cp`/`mv`, `sed -i`, `touch`, `mkdir`, `git -C`), the contract and hook files, mamori's own CLI in its writing forms | `guard-bash.sh` then runs `hooks/guard_bash.py`, the Claude Code guard; a crash in it refuses the command |
| Bounded outputs (logs, journalctl, cluster-wide listings, terraform plans) | `hooks/bound-output.sh` + `tool_output_token_limit` |
| Session-age reminder (2 h, then every 30 min) | `hooks/session-age.sh` (UserPromptSubmit, never blocks) |
| Contract + all skills | `AGENTS.md` + `.agents/skills/` |

## Degraded vs Claude Code

- **Skills human-only: unverified.** Every `SKILL.md` carries
  `disable-model-invocation: true` (Claude Code: the model never loads the
  skill by itself, the human types `/name`). Codex reads the same files;
  whether it honours that field is not verified.

- **Destructive git blocked unconditionally** (no dirty-tree check): more
  friction, same safety.
- **The bypasses found in an earlier, pattern-based version are closed**
  (one test per form in mamori's
  [test suite](https://github.com/rbah31/mamori/blob/main/test/guard-bash-codex.test.mjs)).
  What still gets through is the same family as on Claude: variables
  (`G=git; $G push -f`, `X=-f; git push $X`), git aliases (`git fp` with
  `alias.fp = push -f`), scripts, encodings (`base64 -d | sh`), other
  interpreters (`python3 -c`), deleters other than `rm`/`find`. The sandbox
  still stops writes outside the workspace; inside it, the guard is only a
  tripwire.
- **Writes outside the workspace**: the shell guard refuses the plain forms
  (as on Claude Code); the `workspace-write` sandbox stops the rest at the OS
  level whatever the form. With `danger-full-access` or an approved escalation,
  only the plain shell forms are refused; the contract forbids routing around a
  guard.
- **`wiki/` is not write-protected against file edits**: mamori does not guard Codex's file edits yet (its docs now describe a hook on `apply_patch`; not tested here)
  equivalent to Claude's Write|Edit matcher (plain shell writes are refused while the lock is closed). The rule lives in the contract
  (proposal + `wiki-review`): a wish the agent can ignore.
- **Product folder (several repos, one zone)**: start Codex at the folder. A
  session started inside one of the repos does not run the folder's hooks.
  Working zones for Kubernetes are not wired on Codex yet (docs/ZONES.md).
- **No `Read(.env)` deny list**: secrets inside the workspace are readable.
  Keep them out of the repo, or use `shell_environment_policy`.
- **Not verified on a live Codex yet**: `tool_output_token_limit` in the
  *project* layer (confirmed in user config), and whether `systemMessage`
  from UserPromptSubmit is displayed (the reminder also goes to stderr and
  `additionalContext`).

## Cost layer (0.5)

From the Codex sources (openai/codex, `codex-rs`):
- **Early compaction**: `model_auto_compact_token_limit = 250000` in the
  project layer. The model's window stays a hard cap (95 % of it), so a
  smaller model still compacts before overflowing. A value in your user
  config or a profile can override it (Codex merges layers).
- **Bounded tool output**: `tool_output_token_limit = 12000` (already there).
- **No pruning setting** beyond compaction.
- **No cache duration setting**: Codex exposes no prompt-cache TTL; the
  provider's default applies (`mamori init --cache` is refused for Codex).
- **Wait guard**: `.codex/hooks/guard-wait.sh` runs the Claude Code script
  (`guard_wait.py`, same rules, counted per `session_id`) and speaks the
  Codex deny contract. Fail-open: python3 missing or a crash lets the call
  through. Off: `MAMORI_WAIT_GUARD=0`.

## Contract files

- On Claude Code and OpenCode, the write guards refuse the agent any write to
  `AGENTS.md`, `.claude/CLAUDE.md`, `.mamori.json` and `*.before-mamori`. On Codex
  the shell guard refuses the plain shell writes, moves and deletes on them, but
  mamori does not hook Codex's file edits yet: an edit through its own patch tool is not seen. The real barrier on any harness is a review rule on these files
  and on `.codex/` (CODEOWNERS or a required MR review), plus
  `mamori doctor --strict` in CI: it compares `.codex/hooks/` and the
  `sandbox_mode` of `.codex/config.toml` with its own version's templates
  (`danger-full-access` is BROKEN) and exits 1 on any DRIFT or another
  installed version. mamori's writing forms (`init`, `update`, `remove`…)
  need a real terminal (CI: `MAMORI_NONINTERACTIVE=1`): a guard against
  mistakes, which an agent that sets the variable itself gets past
  ([why](https://github.com/rbah31/mamori/blob/main/docs/SECURITY-LAYERS.md#who-mamori-protects-you-from)).

## Codex-specific extras (not installed — your call)

- Custom subagents (`~/.codex/agents/*.toml`): a `reviewer` with a short
  return budget (~2k chars) is the one with measured value.
- `[features.rollout_budget]` as a wide safety net on token spend.
- Profiles per model (cheap executor by default, strong model for plan/review).
