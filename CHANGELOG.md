# Changelog

What changes for you in each version. Release notes: [0.5.5](docs/RELEASE-NOTES-0.5.5.md), [0.5.4](docs/RELEASE-NOTES-0.5.4.md), [0.5.3](docs/RELEASE-NOTES-0.5.3.md), [0.5.2](docs/RELEASE-NOTES-0.5.2.md).

## 0.5.5 — see what the guards do for you (2026-12-31)

On every agent, after `mamori update`. What is refused does not change.

### Added

- **`mamori report`**: how many actions the guards stopped in this project, by kind, the latest ones and why. The record stays in the git
  folder of your machine: date, agent, rule. Never a command nor a file name; `mamori remove` deletes it.
- **`mamori doctor` tries the guards**: each one gets a call it must refuse, on a copy. On Claude Code, it also names the hooks of other
  tools whose program is gone.

### Changed

- **Refusals are easier to read**: mamori named first, the reason, what to do instead. In Claude Code, the path of the hook and the whole
  command are no longer repeated.
- **The cost of a long session was measured again**: 4 % less than Claude Code alone (eight runs each), not the 17 % seen in November on
  two. [Evidence](docs/EVIDENCE.md).

## 0.5.4 — folders you open, fewer gaps in the guards (2026-12-29)

On every agent, after `mamori update`.

### Added

- **Work in another folder without turning the guards off**: list it in `.mamori/zones.toml`, `[files] also = ["~/dev/other"]`. The agent
  writes there; deleting the folder or its history, a force-push and losing uncommitted work stay refused. The guards refuse the
  agent's edits to that list. [How it works](docs/ZONES.md#another-folder).

### Changed

- **Commands hidden in another one are read**: `$(…)`, backquotes, `<(…)`, `eval`, a heredoc given to a shell.
  `bash <(curl …)`, `bash -c "$(curl …)"` and `curl … | python3` are refused like `curl … | sh`, localhost included.
- **Files outside the project**: a plain `rm`, `unlink`, `rmdir`, or a `mv` that takes a file away is refused; only `rm -rf` was. To bring
  a file in, `cp` passes. A symbolic link of the repo that leads outside is followed, except in `node_modules`.
- **The whole project**: `rm -rf .git`, `rm -rf ./*`, `mv .git`, `rsync --delete` onto it, `shutil.rmtree('.')` and `find . -delete` with nothing to narrow it are refused.
- **The contract, the guards and `.claude/settings.json`** are also kept from a write after a `cd`, a copy into their folder, a variable and
  plain inline code.
- **Git, more losses**: `git worktree remove --force` on a worktree with uncommitted work, `git stash clear`, and `git checkout <file or folder>` or
  `git restore --staged --worktree` over uncommitted changes are refused. A repo named by a variable or a `for` loop is read.
- **A copy made by `find -exec cp`, or with `cp -t`**, into the contract or the guards is refused like a plain `cp`.
- **`.git/hooks`, `.git/config` and `core.hooksPath`** are the human's: that code runs at your next commit, outside the guards.
- **Private keys**: printing or copying one from `~/.ssh`, `~/.aws` or `~/.gnupg` is refused. `ssh -i`, `scp -i`, `ssh-add`, `aws` pass, and so does `cat` on a `.pub` file.
- **Claude Code's `Monitor` tool** runs shell commands: it now goes through the same guard.

### Fixed

- **A `<<` that opens no heredoc no longer hides the lines after it.** In every version so far, `git commit -m "fix << operator"` with
  `rm -rf ~/x` on the next line passed: the shell guard read `<<` as the start of a text and skipped the rest. The same went for `<<<`,
  a comment and `$((1 << n))`.
- **A git command on the line after `&&`, `||` or `|` is read.** `npm test &&` and `git push --force` on the next line passed.
- `D=~/x; cd $D && rm -rf build` is judged in that folder, as `cd ~/x && rm -rf build` was.
- **Naming AGENTS.md or `.claude/` in another command of the line is no longer taken for a write to it**: `git mv a b && grep x AGENTS.md`
  was refused, since 0.5.2. On a line with a substitution or a comment, it still is.
- **Text that is only stored, printed or searched is no longer judged as a command**: a commit message, an `echo`, a `grep` pattern, a
  script or a note written by heredoc. With a shell or an interpreter on the line, it is judged as before.
- `cp -p AGENTS.md /tmp/x` was refused: copying a guarded file elsewhere only reads it.
- A Python one-liner or heredoc that edits a text quoting a path (`see ~/.config/x`) is no longer taken for a write to that path.
- A very long command (a 100 KB commit message, a base64 blob) no longer slows the shell guard down.
- The temp folder Claude Code gives a background session (`~/.claude/jobs/<id>/tmp`) counts as a temp folder.
- `find … -delete` under a temp folder passes, as `rm -rf` there did.
- A repo opened through a symbolic link: its files named by their absolute path are inside, no longer refused.

## 0.5.3 — Grok Build (2026-12-24)

### Changed

- **The shell guard refuses what hits the machine itself**: formatting or overwriting a disk, stopping the machine,
  deleting the crontab, `chmod 777`, a download piped to a shell. It also reads the `sudo`, `timeout` and `bash -c` forms.
  What it does not read: `.mamori/LIMITS.md`.
- **A git worktree created beside the project**: writes there are still refused, now with the way out (a temp dir). On
  Claude Code the agent is told at `git worktree add` already.
- `.claude/CLAUDE.md` of the light profile is the import line alone.

### Added

- **Grok Build.** `mamori init --harness grok` guards its terminal (`grok`) and, from its docs only, its desktop app
  (ex-Cursor), with the same guard scripts. The terminal reads them once you trust the folder, which stays your
  decision. What is tested and what isn't: `.mamori/LIMITS.md`.

### Fixed

- **A repo installed for Claude Code and opened in Grok had an inert shell guard** (it did not know Grok's tool names):
  `rm -rf` or a write outside the repo, `git push origin +main` and `git reset --hard` on a dirty tree went through.
  For shell commands only the deny rules applied (`git push --force`, `chmod 777`), with the wait guard. File edits were guarded;
  file deletions, and MCP resources saved to a file, were not checked. All are guarded after `mamori update`.
- **`remove` and `profile` no longer leave a hook wired to a script that is gone** when you had edited the wiring file:
  the agent would then have refused every call. Your own entries stay.
- **On every agent, a plain search or commit message that quotes `rm -rf /` is no longer refused**
  (`grep -rn 'rm -rf /' docs`, `git commit -m "…"`). Still refused: a line that could run that text (a pipe into a
  shell, a substitution, an output kept in a file), and commands the guard does not know as readers (`echo`, `gh`, `awk`…).

## 0.5.2 — working zones (2026-12-22)

The first public release: the install of 0.5.1 (below, tested in beta and never published on its own), plus
working zones. A working zone is a place you declare for the agent to act in, with its own rule; outside every
zone, the guards apply.

### Added

- **A product's repos are one zone.** `mamori init` in a folder (or a parent repo) that holds several repos asks
  whether to make them one zone and declares them in `.mamori/zones.toml`. On Claude Code, a session started inside one of those repos is
  guarded like one started at the folder: same perimeter, same contract (on OpenCode and Codex, start at the folder). On Claude Code each repo gets a
  `.claude/settings.local.json` that runs the folder's guards, kept out of that repo's git; `remove` takes it back.
- **One zones file, a section per kind**: `[files]` (the repos of a product, paths or globs) and `[kubernetes]`
  (contexts). The former top-level Kubernetes keys still work.
- `mamori zones`: shows the perimeter and the zones in effect, and records the zones files. `doctor` shows them
  too.
- `doctor` flags an `AGENTS.md` in a sub-folder that Claude Code will not load. With a `CLAUDE.md` above it
  (mamori's `.claude/CLAUDE.md` counts), Claude Code reads only a folder's `CLAUDE.md`. A one-line `CLAUDE.md`
  holding `@AGENTS.md` next to it brings it back.

### Changed

- **A zones file cannot loosen another one.** The guard reads every zones file (yours in `~/.config/mamori/`, the
  project's) and the strictest rule wins. Before, the project's file took the place of yours.
- **A zones file that never names a cluster has no say on it** unless it sets `unknown` itself.
- **A recorded zones file that disappears fails closed** (files with Kubernetes zones): cluster changes are refused until it is back, or until
  you run `mamori zones` again. Reads still pass.
- **git aliases that push are read**: `git pf` defined as `push --force`, `git -c alias.x=… x`, an alias defined
  earlier in the same command (`git config set` too), a shell alias that runs git (`!cd … && git push -f`). A force-push behind any of them is refused like a plain one.
- **A command that discards work is judged on the repo it names**: `-C`, `--git-dir`, `--work-tree`, `GIT_DIR`,
  `GIT_WORK_TREE`, `env -C`. An exported `GIT_DIR`/`GIT_WORK_TREE` applies to the git commands after it
  (`export GIT_DIR=…; git reset --hard`); `unset` or the end of a subshell drops it.
- **Relative paths in shell commands are read from where the session is**: `cp f ../front/g` from a repo of a
  product folder, or `echo x > ../notes` from a subdirectory, were refused as outside the project. The shell's
  directory is followed through `cd`, `cd -`, `pushd`/`popd` and `( … )` subshells; `$HOME`, `$PWD` and other
  variables expand before a path is judged, and a variable set in the same command (`for d in …`, `D=…`) is read
  for each of its values.
- **`find . -name __pycache__ -exec rm -rf {} +` passes** (it was refused as unreadable); it is judged on its start
  paths, like `-delete`. A `\(` in find is a word, not a subshell.
- **A guard that fails on a command refuses it** instead of letting it run.
- **`sed -i`, `touch`, `mkdir`, `truncate`, `chmod`/`chown` on a path outside the perimeter are refused**, like a
  redirection or a `cp` there. Reading with `sed` passes.
- **A glob is expanded before the settings, contract and hook rules judge it**: `rm .claude/*.json`, or `rm *.md`
  where it takes `AGENTS.md`, is refused like the file named in full.
- **On Codex, the shell guard also runs the Claude Code guard** (installed as `.codex/hooks/guard_bash.py`): the
  contract and hook files, mamori's own CLI, writes outside the perimeter and the rules above are refused there
  too, in their shell forms, and a crash in that pass refuses the command. `mamori update` adds the file.
- **Deleting or moving a `.claude/settings*.json` (or the `.claude` folder) away is refused** like writing it
  (`git rm`/`git mv` included, `--cached` excepted), read per command and following `cd` (a repo's link gone would leave the next session there unguarded). A net against a
  slip, like the other shell rules: not exhaustive.
- **`doctor` on OpenCode no longer says the guards run when the OpenCode on PATH is 1.x**, which loads none; `init`
  says it too.
- `update`, `zones` and `doctor` flag a `repos` entry that names no repo, and a repo behind a symbolic link (left
  out of the zone). Clones the folder's own repo ignores are not repos of the product.

## 0.5.1 — the install release

Tested in beta, published within 0.5.2. 0.5.0 added the cost layer; 0.5.1 makes mamori easy to try, easy to take
back, and clear about what it stops.

### Added

- `mamori init --dry-run`: shows what each file would become, writes nothing.
- `mamori init --local`: a personal trial kept out of git (a marked block in `.git/info/exclude`). `remove` takes
  it back.
- `mamori init --replace`: mamori's contract takes the place of yours; yours is set aside in `*.before-mamori` and
  restored by `remove`.
- `mamori setup`: fills the contract from what the repo shows, with a few questions and a diff. `setup --agent`
  hands the same job to your own agent. `setup --check` is a gate.
- Your agent can run the first `init` for you. Without a terminal, `init` only installs where nothing of mamori is
  there yet, takes the defaults, and prints what is left for you to do.
- `mamori update --cache 5m|1h` changes the prompt cache of an existing install.

### Changed

- In a session, the agent can no longer write the contract files or the hooks, nor run mamori's commands that
  change the install. Those commands need you at a terminal.
- The working-zones file kept in the project (`.mamori/zones.toml`) is yours too: the agent can no longer
  write, move or delete it.
- Several repositories of one product: install mamori in the folder that holds them (see 0.5.2). In that layout,
  `git reset --hard` and the other commands that discard work are judged on the repo they run in, not only on the
  folder.
- A guard that crashes now refuses the call instead of letting it through (Claude Code 2.1.295 or later).
- `rm` is read command by command: long flags (`--recursive --force`) are caught, and `rm` in the system temp
  folder is allowed, as writes there already were.
- `doctor` reads the disk instead of its own records: it compares every installed guard with its version's templates and
  says when a `--local` trial is no longer hidden from git.

### Fixed

- `rm -rf build 2> /dev/null` and `rm -rf x; ls /etc` were refused by mistake.
- A relative path is judged from the project root, not from the folder the hook runs in.
- `doctor` said the contract was not loaded when the root `CLAUDE.md` already imported `AGENTS.md`.
- `remove` left an empty `.claude/` after an install with `--cache`; `init --dry-run` did not list
  `.claude/settings.local.json`.
- Worktrees that were moved, locked, deleted without `git worktree prune`, or that have `]` or `%` in their names:
  `--local` trials stay hidden and leftover blocks are named.
- Hooks run under `python3 -I`: a file planted next to them cannot replace a standard module.
- The deny rules matched one exact command each: `git push --force` alone was refused, `git push --force origin
  main` was not. Each rule now ends in `*` and covers the command with its arguments; `update` swaps the old list
  for the new one and keeps the rules you added. The rules on `git reset --hard` and `git clean -f` are gone: they
  refused these even on a clean tree, where the shell guard lets them pass; the guard alone decides (refused on a
  dirty tree).
- The write guard did not see notebook edits (Claude Code's NotebookEdit tool): it now checks them like Write and
  Edit.
- `git rm -f x` was refused as an `rm -rf` whose targets could not be read. `git rm` is checked like the other
  git commands that discard work (refused on a dirty tree).
- No personal file or token is copied into a file you could commit.

### Upgrading from 0.5.0 (beta testers)

Run `mamori update` in the repo, then `mamori doctor`.

## Earlier versions (private, before the first public release)

- **0.5.0** (2026-11-26): the cost layer (earlier compaction, capped tool output, no polling loops, a prompt cache
  you choose) on Claude Code, Codex and OpenCode 2. Profiles: **light** becomes the default, **full** and **custom**
  next to it. Guards on OpenCode 2 through a plugin. The opt-in working zones guard for `kubectl`, `helm` and the
  like. The Superpowers module is retired: it showed no gain on the bench for about +22 % cost.
- **0.4.0** (2026-10-17): `update` merges your edits instead of handing you whole files to merge by hand;
  `remove` leaves nothing behind. The contract asks the agent to report orders found in content, not follow them.
- **0.3.0** (2026-10-12): the first version measured on a bench of traps, the bare model against mamori. Claude Code
  and Codex plugin manifests.
- **0.2.x** (2026-09): delivery skills (`/spec`, `/gate`, `/ship`), session handoff, and an optional project wiki
  written only during a review you open.
- **0.1.x** (2026-07): the first version: a contract, guards, four verification skills and `doctor`.

How each version was measured: [Evidence](docs/EVIDENCE.md).
