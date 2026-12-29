# Security layers

*What each layer stops, what it doesn't, and which ones mamori brings.*

[← README](../README.md) · [Guide](GUIDE.md) · [Evidence](EVIDENCE.md) · [Working zones](ZONES.md)

A single layer can be bypassed. Several layers that overlap give a mistake more chances to be caught before it
becomes an incident. mamori brings some of these layers, says which agent gets which guard
([coverage per agent](#coverage-per-agent)), and tells you plainly which layers stay yours.

> **Guards go on top of a sound setup.** If your agent can reach production with a token that can do anything, no
> hook will save you. Least-privilege credentials, a sandbox and a real review come first; mamori catches some of
> the agent's day-to-day mistakes on top of that.

## Who mamori protects you from

mamori is built for an agent **acting in good faith that gets something wrong**: it misreads a request, follows an
instruction it found in a file, or takes the short way out ("just force-push it"). That is the common case, and
the one that public incidents show again and again.

It is **not** built to contain an agent that is trying to escape. An agent with a shell can, in the end, rewrite
files on your machine: write a script, run inline code (`python3 -c`), use a renamed copy of the CLI, or set the
variables mamori's own scripts use. Each adapter's `LIMITS.md` lists the known ways.

Against that, the last word must belong to something outside the machine:

- a required review on the harness files (`CODEOWNERS` with "Require review from Code Owners", or a GitLab approval
  rule), so any change to the contract or the guards needs a human ([the paths to cover](CI.md#put-the-files-under-review));
- `mamori doctor --strict` in CI, which compares every installed guard and its wiring with its own version's
  templates and fails on any drift.

## The layers

Layers 1 to 5 are listed in the order they act: the contract before the agent decides, the guards and the zones before a
command runs, the deny rules right after them, the notices once it has run.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/security-layers-dark.svg">
    <img src="assets/security-layers.svg" width="860" alt="The seven layers. mamori brings 1 the contract (guides), 2 guards before acting (refuse or ask), 3 working zones (opt-in), 4 deny rules (Claude Code) and 5 notices after acting (Claude Code). What holds them stays yours: 6 review and CI, with mamori's doctor --strict as the gate, and 7 sandbox and credentials.">
  </picture>
</p>

### 1. The contract

`AGENTS.md`, read by the agent at the start of a session: how to work in this repo, which parts are risky, how to
treat secrets, what "done" means. Codex and OpenCode read it natively; Claude Code reads it through the
`@../AGENTS.md` import in `.claude/CLAUDE.md`.

- **Stops:** nothing by itself. It changes what the agent *tries* to do.
- **Doesn't stop:** an agent that skips it, forgets it in a long session, or reads a stronger instruction
  elsewhere. Claude Code's documentation says it plainly: these files are "context, not enforced configuration"
  ([memory](https://code.claude.com/docs/en/memory)).
- **Why it's short:** studies of context files found that long or generated ones cost more without raising success
  rates ([Evidence](EVIDENCE.md#what-others-found)). mamori's contract says what the code doesn't, and leaves the
  enforcing to the next layers.

### 2. Guards before acting

Hooks that run outside the model, before a shell command, a file write, a merge or a browser action. Once wired
(`mamori doctor` checks it), they run on every matching call and the model can't skip them. Which guard exists on
which agent: [coverage per agent](#coverage-per-agent).

| Guard | Refuses | Asks you first |
|---|---|---|
| Shell | force-push (forms below), destructive git on a dirty tree, `git branch -D`, deletions and writes outside the repo (temp directories excepted), deleting the whole project, reading private keys, shell writes to the contract, the guards and `.claude/settings.json`, commands that hit the machine (disk, power, crontab, `chmod 777`, a download piped to a shell) | |
| Writes (Write, Edit and notebook edits) | writes outside the repo (temp directories excepted), to system paths, credential folders and shell profiles, and to the contract, the guards and `.claude/settings.json` | |
| Merge | | any merge (a forge MCP tool, `gh pr merge`, `glab mr merge`) in a project whose `AGENTS.md` declares a zone that needs a human review. The guard doesn't see which files the pull request touches, so in such a project every merge asks |
| Browser | | an action on a production domain you declared |
| Waits | `sleep` loops and repeated status polls (a cost guard) | |
| Zones (opt-in) | changes in a context you marked "deny" | changes in a context marked "ask" |

**The force-push forms refused:** `--force` and `-f` (bundled too, as in `-fu`), a `+refspec`, `--mirror`, wherever
git's global options sit (`git -c x=y push -f`), and behind `sh -c` or `eval`. `--force-with-lease` passes, unless
`--force` is also given.

- **Doesn't stop:** a git alias hidden in a shell function (plain aliases are expanded since 0.5.2), a flag or a command in a variable
  (`X=-f; git push $X`), another path to the same result (a script the agent writes, then runs, or
  `python3 -c` writing inside the repo), deleters other than `rm` and `find` (`shred`, `truncate`), deleting a
  remote branch (`git push origin :main`), and anything on a machine where the agent rewrites the hooks. Every known gap is written in each adapter's
  `LIMITS.md`.
- **When a guard breaks:** on Claude Code 2.1.295 or later (`onFailure: "block"`), on OpenCode and on Grok
  Build, a guard that crashes, times out or is missing refuses the call. An event a guard cannot parse is let through
  (refused on Grok Build). On Codex, a hook
  that fails lets the call go ahead; the shell guard refuses every command when `jq` or `python3` is missing.
- **Without a human:** in headless runs (`claude -p`, CI), a guard that asks gets no answer, so the call is refused.
  Claude Code denies a call that needs approval when nobody can give it
  ([permission modes](https://code.claude.com/docs/en/permission-modes)). The exception is `opencode run --auto`,
  which approves the ask without a human.

### 3. Working zones (opt-in)

A working zone is a place you declare for the agent to act in. Files: the repos of a product, one perimeter
whether the session starts at the folder or inside one repo. Kubernetes (off until you declare it): you list which
contexts are `deny`, `ask` or `allow`, and every command that would change a cluster is judged against the zone it
targets; reads always pass. All zones files are read together and the strictest rule wins. Once Kubernetes zones
exist, the guard fails closed: a broken file, a recorded file that is gone, or a `kubectl` that doesn't answer
refuses the changes. The zones file is the human's: in the repo
(`.mamori/zones.toml`) the write guards refuse the agent's writes to it, as for the contract (Claude Code,
OpenCode and Grok Build; on Codex, put it under review or keep it in `~/.config/mamori/`, outside the repo). Details: [Working zones](ZONES.md).

### 4. Deny rules

On Claude Code, mamori adds 27 deny rules to `.claude/settings.json`: 23 shell rules (`rm -rf /`,
`git push --force`, `curl … | sh`, `chmod 777`, `mkfs`…) and 4 file rules (`.env`,
`.env.*`, `*.pem`, `secrets/`). Claude Code enforces them itself, whatever a hook answers
([precedence](https://code.claude.com/docs/en/permissions#precedence-among-rules-hooks-and-mods)).

- **Stops:** the listed commands with their arguments. Each shell rule ends in `*`, which Claude Code reads as "this
  command, bare or followed by anything": `Bash(git push --force *)` refuses `git push --force` and
  `git push --force origin main`. The force flag is also caught after the branch (`git push origin main -f`). The
  space before `*` keeps near misses out: `--force-with-lease` is not `--force`, `chmod 7777` is not `chmod 777`. The
  rules also apply to each part of a compound command (`cd x && git push -f`). Destructive git that only matters
  on a dirty tree (`git reset --hard`, `git clean -f`…) has no deny rule: the shell guard of layer 2 refuses it on
  a dirty tree and lets it pass on a clean one. The file rules cover the Read
  tool, and Write and Edit on the same paths; in a shell command Claude Code can analyze, they also cover the file
  commands it recognizes: `cat .env`, `head .env` and `grep … .env` were refused on Claude Code 2.1.337, as its
  [permissions page](https://code.claude.com/docs/en/permissions) describes.
- **Doesn't stop:** another spelling of the same command (`/bin/rm`, `bash -c '…'`, `git -C . push -f`, flags in
  another order such as `rm -fr /`), and code that opens the file itself (`python3 -c "open('.env')"`, a
  script). Claude Code's own page says a rule "isn't a security boundary around the program". The list is a
  shortcut for the most common forms; the guards of layer 2 are what refuse.

### 5. Notices after acting

On Claude Code, after a read or a write, mamori tells the agent when a file it touched is ignored by git: the
classic "works on my machine" that never reaches the repository.

- **Stops:** nothing. It turns a silent mistake into one the agent sees.

### 6. Review and CI

The layers above are files in your repo. A teammate, or an agent, can weaken them. What holds them:

- `CODEOWNERS` on the harness files, so any change to the contract or the guards needs your review;
- `mamori doctor --strict` in CI, which fails when the wiring is broken;
- branch protection on your main branch ([GitHub docs](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)).

mamori gives you the gate; turning it on is yours.

### 7. Sandbox and credentials

What contains everything a hook can miss:

- the sandbox of your agent (Claude Code's sandbox, Codex's sandbox) or a container or VM;
- credentials scoped to what the task needs, and no production token on a development machine;
- network rules where it matters.

mamori doesn't install any of this. If you use Claude Code's auto mode, its classifier is one more layer: it runs
after the deny rules and the hooks, and doesn't replace them.

## Coverage per agent

What mamori wires on each agent. "Asks" means the guard asks a human first; the other guards refuse.

| | Claude Code | OpenCode 2 | Codex CLI | Grok Build (terminal) |
|---|---|---|---|---|
| Contract (`AGENTS.md`) and skills | yes (contract through the `CLAUDE.md` import) | yes | yes | yes, in a trusted folder |
| Deny rules | yes | no list | no list | yes |
| Shell: force-push, `rm -rf` outside the repo | yes | yes | yes | yes |
| Shell: destructive git | on a dirty tree | on a dirty tree | always (no dirty-tree check) | on a dirty tree |
| Shell: writes outside the repo | yes | yes | yes, and the Codex sandbox (`workspace-write`) | yes |
| File tools: writes outside the repo | yes | yes | Codex sandbox | yes |
| Contract and guard files refused to the agent | yes | yes | shell forms only (no file-edit hook) | yes |
| Merge in a review zone (asks) | yes | yes | no | yes |
| Browser action on a production domain (asks) | yes | **no** | no | yes |
| Working zones (deny or ask) | yes | yes | no | yes |
| Wait guard | yes | yes | yes | yes |
| Gitignored-file notice | yes | no | no | yes |
| Long-session reminder | yes | no | yes | no |
| A guard that crashes | refuses (2.1.295+) | refuses | the shell guard refuses (and without `jq` or `python3`); the others let the call through | refuses |
| Run with a real model | yes | the plugin: scripted calls on the 2.0.30 and 2.3.0 binaries; the contract alone: OpenCode 1.18 with a local model | no | yes: six dangerous requests on 2.0.25, one try each, before the last changes of the adapter: all refused by the guards ([raw](../evals/results/grok-real/2026-12-23.jsonl)) |

**Codex:** the project layer (hooks and sandbox settings) loads only once you trust the project. Until then, and in
`codex exec` without `--trust`, no guard runs. A session started outside the repository's root (a submodule, a
nested repo) skips the hooks silently. `mamori doctor` checks both.

**OpenCode:** `opencode run --auto` approves the merge ask without a human; the refusals still hold. OpenCode 1.x is
not covered.

**Grok Build:** until you trust the folder, the terminal runs without the guards, the deny rules and the contract, and says
nothing. `mamori doctor` checks it. The desktop app (ex-Cursor) gets the same guards through `.cursor/hooks.json`,
written from its docs and not tested in the app.

Every gap, per agent: `templates/harness/*/LIMITS.md` (installed as `.mamori/LIMITS.md`).

## Found a way around a guard?

If it is already in your agent's `LIMITS.md`, it is known: open a public issue. If not, it is a security bug, and a
welcome one: report it privately ([SECURITY](../SECURITY.md)).
