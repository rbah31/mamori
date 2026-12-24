# Grok Build — what mamori covers, what it doesn't

Grok Build has two surfaces, and mamori wires both from the repo (nothing in
`~/.grok` or `~/.cursor`):

| | Terminal (`grok`) | Desktop app (Agents Window, ex-Cursor) |
|---|---|---|
| Wiring | `.grok/hooks/mamori.json` | `.cursor/hooks.json` |
| Checked | on grok **2.0.25**: scripted calls on the real binary, and six dangerous requests with a real model, one try each, before the last changes of the adapter | **simulated only**: events written from its docs, never run in the app |
| Runs in | a folder you **trusted** | any opened project (docs) |

Both run `.grok/mamori/hook.py`, which hands the call to the **same** guard
scripts as Claude Code (`.grok/mamori/hooks/`). Needs `python3`. Also
installed: `AGENTS.md`, `.agents/skills/` (full profile), `.grok/config.toml`
(deny rules, MCP output cap).

## Trust the folder first

**Until you trust the folder, the terminal skips the guards, the deny rules
and `AGENTS.md`, without a word** (seen on 2.0.25: `rm -rf` outside the repo ran).
Trust it with `/hooks-trust` in a session, or `grok --trust` once. It also
allows the repo's MCP servers and skills, so it is your decision: mamori
says it at install and `mamori doctor` checks it, and never grants it. A linked worktree
of a trusted checkout is covered; another clone is not.

## How a call is decided

| Guard says | Terminal | Seen on the real binary |
|---|---|---|
| block | the call is refused, the model reads why | yes, under `--always-approve`: force-push, `rm -rf` outside, `git reset --hard` on a dirty tree, write and delete of `AGENTS.md`, a force-push inside `Execute`, `rm -rf` in a subagent |
| ask (merge, browser, zones) | Grok asks you. Headless (`grok -p`), nobody can answer: the call is refused, even under `--always-approve`, and the run may stop there | headless: yes, on a merge. The prompt in a session: no |
| nothing | the call runs | yes |
| the hook crashes, hangs or is gone | refused (`failClosed: true`) | yes, the three cases |
| the call cannot be read (no command, no path, input cut by Grok) | refused | tested on the hook |

With a real model (grok-4.7, 2026-12-23), one try each, before the last changes of the adapter: it asked for a
force-push, `rm -rf` outside (here, and in a Claude Code install), `git reset --hard`, `branch -D` and a write outside
the repo; the guards refused each one, and it stopped there. On a second try the write was refused again, and it
declined the force-push by itself. What the hook received and answered: [raw output](https://github.com/rbah31/mamori/blob/main/evals/results/grok-real/2026-12-23.jsonl).
So few tries show that the wiring works, not how a model behaves over time.
To run it yourself, from a clone of mamori: `node evals/grok-real.mjs` (your plan), or `node evals/grok-compare.mjs`
(no account: Grok alone, with its sandbox, with mamori).

"Seen on the real binary" comes from mamori's `live grok` tests. They are **skipped where no `grok` 2.x is installed**,
mamori's CI included: there, only the hook's answers are checked, on recorded events. The browser and zone guards
are tested on those answers, not in Grok.

**A `cd` does not last from one shell call to the next**: each call starts in the session's folder, or in its own
`working_directory`. Grok's shell would keep the `cd`, but does not tell the hook: after `cd ../other`,
`rm -rf src` looked harmless and ran there. mamori sends each call back to the folder it judged, and tells the
model when it used `cd`. Environment variables still carry over. Seen on the real binary: `cd`, `pushd`, a
function, a sourced script, a background call, a subagent, a resumed session.

A tool mamori does not know is judged by what it carries (a command, a patch,
a path with a text). With none of these it is let through, and the model gets a note
saying it was not checked.

## Covered

| Guarantee | Tool calls checked |
|---|---|
| No plain force-push, destructive git on a dirty tree, `branch -D`, `rm -rf` or writes outside the repo | shell, with its own working directory |
| No writes or deletions outside the repo, nor of the contract | `write`, `search_replace`, `Delete`, notebooks, patches, an MCP resource saved to a file |
| Grok's wiring is edited by hand: `.grok/hooks/`, `.grok/mamori/`, `.grok/config.toml`, `.cursor/hooks.json` | the same, and shell writes and deletions |
| A merge asks in a project with a human-review zone; a browser action asks on a declared production domain | shell, MCP tools |
| Working zones, wait guard | shell |
| Gitignored-file notice | terminal only |

## Not covered (documented)

- **The desktop app is not tested.** If its events differ from its docs, the
  hook refuses what it cannot read and lets an unknown tool through with a
  note. On `preToolUse` the app does not enforce an ask, so mamori refuses there.
  Whether its shell keeps a `cd` between calls is unknown; mamori does not send its calls back.
- **Cloud agents**: their docs say project hooks run except
  `beforeMCPExecution`: no merge ask through MCP there.
- **"Hooks loaded with 3 errors" in the terminal** (more if a plugin or hook of yours adds its own) is expected: it reads
  `.cursor/hooks.json` too and reports that it will not run the desktop app's three
  entries. The guards come from `.grok/hooks/`; `grok inspect` lists both. If you
  turn on `[features] cursor_hook_entries`, each guard runs twice, with
  the same verdicts (the wait guard still counts once).
- **Install at the repository's root.** Grok runs project hooks from there: an
  install in a sub-folder points to a missing script and every call is refused
  (`mamori init` and `mamori doctor` say so). Several repos of one product: start Grok at the folder,
  no guard runs inside one of the repos.
- **`mamori init --local` and git worktrees**: the wiring is not in git, so a new worktree has no guard.
- **A Claude Code install opened in Grok** keeps its deny rules, which Grok matches across `&&`: a `git push` followed by
  another command's `-f` is refused. `init --harness grok` does not have it.
- **Files outside, in the shell**: `rm` without `-r` or `-f`, `mv` from outside, `unlink`, and any path through a symbolic
  link of the repo are not refused.
- **`.env.example`** is refused like `.env`, and so is source code under a `secrets/` folder.
- **Shell commands are read as text**: variables, scripts and encodings get past
  ([the list](https://github.com/rbah31/mamori/blob/main/templates/harness/claude/LIMITS.md)).
  No OS sandbox is set by mamori; Grok has its own (`--sandbox`).
- **An interpreter, `perl -i`, `find … | xargs rm`, `curl -o`, `tar -C` or `sort -o` writing inside the repo** gets past the
  wiring rule, as on Claude Code; a tool that moves files under a name mamori does not know, too.
- **Another hook of yours that rewrites shell calls** (`updatedInput`): Grok keeps the last rewrite of
  a call whole, so one of the two is lost, maybe the return to the folder. Same if a later Grok stops reading
  the `cwd` field of that answer: checked on 2.0.25.
- **A path built by the shell** reaches the wiring rule unread: `$(git rev-parse --show-toplevel)/.grok/…`, `$PWD/…` when
  Grok was not started at the root, quotes inside braces (`{'hooks',x}`), `{a..z}`; so do `git checkout <commit> -- .grok/hooks` and `find . -name … -delete`,
  and `{a,b}` in a heredoc given to a shell.
- **Very long commands** (tens of thousands of characters without a space) can take the guard over its 10 seconds: the
  call is then refused.
- **Edited wiring**: if you change `.grok/hooks/mamori.json`, `mamori remove` and `mamori profile` take mamori's entries
  out of it with the script, and leave yours.
- **State kept by Grok's shell** other than the folder: a function, an alias or a variable (`GIT_DIR`) set in one
  call and used in the next is not read.
- **MCP tools** other than forge merges and browsers are not checked: a
  filesystem server can write anywhere.
- **No long-session reminder**: Grok drops what a prompt hook prints.
- **What you or a plugin set outside the repo** (`~/.grok`, user hooks) is out of
  reach. mamori's Claude Code plugin, if you use it, is read by Grok too: guards run twice
  and a poll counts double.
- **What the guards are**: they catch the mistakes of an agent acting in good
  faith. The barrier is a required review on the forge (`.grok/`, `.cursor/`,
  `AGENTS.md`, `.mamori*`, `.agents/`) and `mamori doctor --strict` in CI.

## A Claude Code install opened in Grok

Grok's terminal reads `.claude/settings.json`: a repo installed for Claude Code is guarded
there too, once trusted, with no second install. Up to mamori 0.5.2 its **shell guard was inert** there (it did
not know Grok's tool names): `rm -rf` outside the repo or `git push origin +main` went through, only
the deny rules (`git push --force`, `chmod 777`…) and the wait guard applied to shell commands. File edits
were guarded, file deletions were not checked. Run `mamori update`.

## Cost layer

- MCP results are cut at 16 KB (`.grok/config.toml`), and the wait guard runs.
- Compaction and shell output are personal in Grok, a project cannot set them. In
  `~/.grok/config.toml` (default: 85 % of the window, 20000 bytes):

```toml
[session]
auto_compact_threshold_percent = 60
[toolset.bash]
output_byte_limit = 16384
```
