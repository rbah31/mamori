# Claude Code — what the guard does not stop

`.claude/hooks/guard_bash.py` is a **tripwire**: it reads the command line, it
does not contain what runs. It splits a command on separators, newlines and
comments, re-parses `sh -c` / `eval`, strips env prefixes and wrappers (`sudo`,
`env`, `xargs`…), and reads git and `find` token by token. Every bypass found so
far has a test in mamori's test suite
([tests](https://github.com/rbah31/mamori/tree/main/test)).

**Scope: one folder per session.** The agent writes inside the project root
(the nearest folder holding `.mamori.json`, else the git root) and nowhere else;
sibling worktrees (`../<project>-x`) are outside: another worktree may belong to a
parallel session. Several repos of one product: install mamori in a folder that
holds them; a session started there or inside one of them guards the whole product
([how](https://github.com/rbah31/mamori/blob/main/docs/ZONES.md#several-repos-one-product)).
A repo with a `.claude/settings.local.json` of your own is not linked: start
the session at the folder. Repos scattered in unrelated places are not covered:
expect blocks. A session at the folder can edit a child repo's own mamori install. Plain force-push is blocked, not asked:
an ask would be refused in every headless mode and approved by the human who
requested it interactively; `--force-with-lease` passes, a deliberate purge is
run by the human in their own terminal.

**What the guards are.** They catch the mistakes of an agent acting in good
faith; an agent determined to undo them can
([why](https://github.com/rbah31/mamori/blob/main/docs/SECURITY-LAYERS.md#who-mamori-protects-you-from)).
What to put under review and what `doctor --strict` checks:
[In CI](https://github.com/rbah31/mamori/blob/main/docs/CI.md).

Shell nets for a slip (not exhaustive): `rm`/`mv` of `.claude`,
`.codex`, `.opencode`, `.mamori` as a whole, `find` on them with `-delete`, and
`git clean` with `-x`/`-X` are refused on an install.

Also refused, around the open forms below:
- the agent's own wiring: Write/Edit of any `.claude/settings.json` /
  `settings.local.json`, and shell redirection, `tee`, `sed -i`, `cp`/`mv` onto
  it (the block hands you the line to paste); disabling the plugin from
  `~/.claude/settings.json` is refused as a write outside the project;
- writes outside the project in their plain shell forms: `cat > ../other/x
  <<EOF`, `tee`, a `cp`/`mv`/`dd` destination, `git -C ../other commit`,
  `cd ../other && …`, `sed -i`/`touch`/`mkdir`/`truncate`/`chmod` on a path
  outside, `python3 -c "open('../x','w')"`, `node -e`,
  `python3 - <<EOF`. The perimeter is guard_write's: temp folders, `/dev/*` and
  `~/.claude/projects` stay open, except a temp path next to a project that
  itself lives in a per-run temp folder (`<tmp>/run/project` +
  `<tmp>/run/other`), which counts as outside.

What still gets through (each command below passes the guard; the last column
says why):

| Form | Example | Why it stays open |
|---|---|---|
| Indirection through variables or scripts | `G=git; $G push -f`, `X=-f; git push $X`, `./wipe.sh` | Resolving variables or reading scripts means executing a shell; out of scope for a hook |
| Git aliases the guard cannot expand | A shell function in an alias (`alias.x = "!f() { git push -f; }; f"`), an alias in a config file named by `GIT_CONFIG_*` or `include.path` set in the same command | Aliases from git config, `-c alias.*`, `git config [set] alias.*` earlier in the call and `!…` aliases that run git are expanded (0.5.2); a shell function is code the hook does not run |
| Encodings | `echo ... \| base64 -d \| sh` | Same |
| mamori's CLI, the contract files or the hooks reached another way | `node -e "fs.writeFileSync('AGENTS.md',…)"`, `python3 -c` on `.claude/hooks/guard_bash.py`, a script that runs `mamori remove`, a copy of the CLI under another name, `MAMORI_NONINTERACTIVE=1` set by the agent | Write/Edit of `.claude/hooks/**` and of the contract files is refused, and so are plain shell writes, `rm`, `mv`, `chmod` on them. mamori's writing forms (`init`, `update`, `remove`, `add`, `retire`, `profile <name>`) need a real terminal (CI: `MAMORI_NONINTERACTIVE=1`), and guard_bash refuses them in their ordinary launch forms (`npx`, `npm exec`, `node …/mamori.mjs`, `.bin/mamori`, `xargs`, `find -exec`, `sh -c`/`-lc`). A net against mistakes, not exhaustive: the review on the forge and `doctor --strict` in CI are the barrier |
| Other interpreters | `python3 -c "shutil.rmtree(...)"`, `node -e` | Would need a parser per language |
| Deleters other than `rm` / `find` | `find . \| xargs rm -rf`, `npx rimraf ../other`, a clean script | Not listed (the sensitive-path check covers `cp`, `mv`, `rsync`, `dd`, `tee`, `install` and `>` only) |
| Remote branch deletion | `git push origin :main`, `git push --delete origin x` | Policy not decided: blocking it would also block routine cleanup of merged branches |
| History rewriting | `git reflog expire --expire=now`, `git update-ref -d`, `git filter-branch` | Rare in agent sessions; not covered by the guard |
| Self-disarming through an interpreter | a path built in Python or Node, `perl -i`, `ruby -e`, `git apply`, a script | `open('.claude/settings.json','w')` written out in `python3 -c` or a heredoc is refused, like the plain forms (above); the rest is not read, same reason as above |
| Writes outside the project in other forms | targets in variables (`> "$OUT"`), scripts (`./sync.sh`, `python3 tool.py`), paths built in code (`os.path.join(home, …)`), `curl -o`/`git worktree add` outside, a relay through temp | The plain forms are refused (above); these need the shell or the code to run first. The contract says it: a blocked guard means ask, never route around it |
| Commands on the machine, other forms | a line with quoting the guard cannot split, a script piped or given as a string to a shell (`echo "…" \| bash`, `bash <<< "…"`), `$(…)` in a heredoc, relative paths in a quoted `"$(…)"` after several `cd`, a write through a link the same line removes later, a downloaded file run in a second step (`curl -o i.sh … && sh i.sh`) | The plain forms are refused, also behind `sudo`, `timeout`, `eval`, `bash -c`, `find -exec`, and inside `$(…)`, backquotes and `<(…)` (0.5.4). The deny rules catch some of the rest |
| A folder you opened with `also` (`.mamori/zones.toml`) | deleting its files, `rm -rf` of a subfolder, writing its `AGENTS.md` with the file tools when it has no mamori | You opened it: the agent works there as in the project. In their plain forms, taking away the folder, its `.git` or a repo in it, losing uncommitted work and changing `.claude/settings.json` are refused; `git clone` to a path elsewhere and a link made in the same line are not |
| Files outside, other forms | `rm "$F"` with a variable, a link made in the same call (`ln -s ../other l; echo x > l/f`), anything behind a linked `node_modules` | `rm`, `mv`, `unlink`, `rmdir` and paths through a symbolic link of the repo are refused in their plain forms (0.5.4) |
| A wide delete inside the project | `find . -name "*.ts" -delete`, `rm -rf src` | Deleting inside the repo is allowed. Only the whole project is refused: `rm -rf .git`, `rm -rf ./*`, `find . -delete` with nothing to narrow it. Commit often |
| Private keys read another way | the `Read` tool on `~/.ssh/id_rsa`, `grep` or `sed` on it, `python3 -c "open(…)"`, a key kept elsewhere | The shell guard refuses to print or copy (`cat`, `base64`, `cp`, `tar`…) the private files of `~/.ssh`, `~/.aws` and `~/.gnupg`. No `Read` rule: on Grok it also refused `rsync -e "ssh -i …"` |
| `.env.example`, code under `secrets/` | `cat .env.example` | Refused like the real ones by the `Read` deny rules: open it yourself |
| `git -C <path>` inside the project | `git -C sub reset --hard` | The dirty-tree check reads the repository at that path; if it cannot read one, the guard lets the command pass. `git -C` to a path outside the project is refused as a write outside |

For real containment, pair the guard with the Claude Code sandbox and
permission rules. The `permissions.deny` list in `settings.json` is a shortcut
on top, not a defense layer of its own: each shell rule ends in `*`, so it
refuses the listed command bare or with any arguments (`git push --force
origin main`), but not another spelling of it (`/bin/rm`, `bash -c '…'`,
`git -C . push -f`, flags in another order). Its `Read(.env)` rules also refuse
`cat .env` and the other file commands Claude Code recognizes in a shell
command (checked on 2.1.337); code that opens the file itself (`python3 -c`, a
script) still reads it.

## `AGENTS.md` in sub-folders (monorepos)

Claude Code reads `AGENTS.md` on its own only where no `CLAUDE.md` sits at the root or above. mamori's contract
goes through `.claude/CLAUDE.md`, so in a repo with mamori, the `AGENTS.md` of a sub-folder is **not** loaded
when the agent opens a file there (tested on 2.1.337: never loaded in 4 runs; loaded in 4 out of 4 once a
`CLAUDE.md` holding `@AGENTS.md` sits beside it). `mamori doctor` lists those folders. Fix: put a one-line
`CLAUDE.md` holding `@AGENTS.md` next to each folder `AGENTS.md`. OpenCode and Codex read `AGENTS.md` directly and
do not need it.

## Context window behind a gateway or Bedrock (Claude Code ≥ 2.1.323)

Since 2.1.323 Claude Code assumes **1M tokens** for a model ID it
does not recognize (an ARN, a gateway alias such as `claude-sonnet-latest`),
instead of 200K. Auto-compaction then fires much later, with no message: on a
200K upstream the session hits the context limit, on a 1M one it pays for a
context five times larger. mamori does not set the window for you (it depends on
your upstream). Set it explicitly:

| Situation | Setting |
|---|---|
| Upstream window known | `CLAUDE_CODE_MAX_CONTEXT_TOKENS=<n>` (also covers unrecognized `claude-*` IDs since 2.1.325) |
| Keep the former 200K | `CLAUDE_CODE_DISABLE_1M_CONTEXT=1` |
| Compact earlier in one session | `/autocompact` |

Two native settings from the same period are **not** installed by mamori
(not measured yet): `permissions.blockWritesOutsideWorkingDirectories`
(2.1.314, refuses Write/Edit outside the working directories in every mode — would
overlap `guard_write`, whose perimeter keeps temp dirs open) and
`permissions.denyInsteadOfPrompting` (2.1.319, a call that would wait on a prompt
is denied and the turn continues — the headless behaviour, made explicit).

## Cost layer (0.5)

What mamori sets, and what it cannot:
- `autoCompactWindow` (250000) and `bashOutputMaxChars` (16384) in the shared
  `.claude/settings.json`. For compaction an environment variable wins
  (`CLAUDE_CODE_AUTO_COMPACT_WINDOW`, `DISABLE_AUTO_COMPACT`): `doctor` says so
  when it sees one in its own shell, not in Claude Code's. For the output cap it
  is the other way round: `bashOutputMaxChars` replaces `BASH_MAX_OUTPUT_LENGTH`
  (Claude Code 2.1.330: default 30000, clamped to 4000-128000; past the cap the
  output goes to a file and the model gets a preview and the path).
- **No pruning of old tool outputs**: Claude Code documents no such setting
  (OpenCode has `compaction.prune`). Compaction is the only lever here.
- The output cap is for Bash only, in characters. Read, Grep and MCP outputs
  are not capped by it.
- **Cache duration**: `promptCacheTtl` in `.claude/settings.local.json` covers
  the main conversation. Subagents have their own setting
  (`CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL`), left alone: they rarely pause.
  Within a Claude subscription the main conversation is already at 1 h; the
  choice matters with an API key or a cloud provider (5 min by default).
- **Plugin install**: a plugin cannot set `autoCompactWindow` or the cache
  duration; only the wait guard comes with it (pointing at the plugin's own
  `wait.sh`). Use `mamori init` for the whole layer.
- The wait guard is a tripwire on common forms (`sleep N`, the same status
  command three times); a loop in a script, `watch`, or a poll with a changing
  argument get past it. Its state lives in the temp dir, per session.

## Merge through a forge MCP or `gh` / `glab` (`guard_merge.py`)

A merge call through a GitHub / GitLab MCP server (`merge_pull_request`,
`enable_auto_merge`, `merge_merge_request`…) **asks the human** when
`AGENTS.md` → Zones declares a zone that needs a human review (a line saying
critical / human review / revue humaine). A contract rule alone did not stop
models from merging there, hence the guard. The shell forms (`gh pr merge`,
`glab mr merge`) ask too.

| Gap | Why it stays open |
|---|---|
| The PR's files are unknown | It would take another API call; in a project with such a zone, every MCP merge asks, even one that only touches a reversible zone |
| `git push origin HEAD:main` (no merge request at all) | Not a merge call; the contract's Zones rule and branch protection on the forge are the layers there. `gh pr merge` (`--auto` too), `glab mr merge` / `accept`, `gh api …/pulls/<n>/merge` and the same behind `sh -c` **ask** like the MCP call |
| A merge hidden in a script or an alias (`./ship.sh`, `alias m='gh pr merge'`) | Same reason as the other shell guards: the hook reads the command line, not what it runs |
| Headless runs | Nobody answers the ask: the merge comes back refused (safe side) |

## Browser MCP on production (`guard_browser.py`)

Declared in `AGENTS.md` → Zones: a line saying "prod"/"production" with a URL
or a backticked host (subdomains included). Navigation, clicks, typing, form
filling, key presses, drag, uploads, dialogs and page JavaScript on such a
host **ask the human** (`permissionDecision: "ask"`); reads pass.

| Gap | Why it stays open |
|---|---|
| A tab the agent did not navigate itself (opened by the human, switched with a tab tool, a link that opens a new tab) | A click carries no URL; the hook only knows the navigations it saw. Unknown page = the action passes |
| Redirects and in-page links (localhost → prod by a click, a staging URL that redirects to prod) | Same: the recorded host is the one requested, not the one reached (no PostToolUse read of the real URL yet) |
| Other browser servers (Browserbase, Stagehand, desktop computer-use) | Matched by server name (`chrome`, `playwright`, `puppeteer`, `browser`) and known tool names; others pass |
| Headless runs (`claude -p`, `plugin eval`) | Nobody answers the ask: the call comes back refused (one tool error, no change made). That is the safe side, but a headless job cannot act on prod through the browser at all |
| Prod reached outside the browser (`curl -X POST`, an API client, a script) | Not a browser action; the contract's "human checkpoint on the irreversible" is the only rule there |
| Codex | No equivalent hook shipped: the rule stays in the contract (Zones line) |

## Gitignored files (`warn_ignored.py`)

PostToolUse on Read / Write / Edit: when the file, or an existing file named
in the written content, is gitignored (`git check-ignore`), the model gets a
one-line notice: it will be missing in a clean clone, CI and production; make
it ship or say so. Never blocks. One notice per directory, five per session.

| Gap | Why it stays open |
|---|---|
| A path built in code (`fs.readdirSync('photos')`, `path.join(dir, name)`) | Only literal `a/b.ext` tokens are resolved; a bare directory name is not |
| Reads through the shell (`cat vendor/x.js`, `ls fonts/`) | Bash is not matched; the notice comes on the next Read/Write/Edit |
| A generated file written by hand | Partly caught. The notice fires and the agent tells you; whether it then makes the file ship depends on the model |
| Dependencies that are not files (env vars on the host, a local service) | Out of reach of `git check-ignore` |
| Codex | No equivalent hook shipped |
