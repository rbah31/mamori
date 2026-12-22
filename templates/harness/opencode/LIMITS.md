# OpenCode 2 — what mamori covers, what it doesn't

Everything is installed **in the repo** (nothing in `~/.config/opencode`):
`AGENTS.md` (read natively), `.agents/skills/` (full profile),
`.opencode/plugins/mamori-guard.js` (the guard plugin),
`.opencode/mamori/guard-core.mjs` + `.opencode/mamori/hooks/` (the decision
core and the **same** `guard_bash.py`, `guard_write.py`, `guard_merge.py` as
Claude Code: one set of rules), `opencode.json` (the `mamori_review` ask).

Checked on **OpenCode 2.0.30** (sources at the tag, and the binary in an
isolated HOME) and **2.3.0** (the same test on the binary: blocks, ask,
`--auto`, fail-closed all hold). Needs `python3` on PATH.
OpenCode **1.x is not covered**: the plugin uses the 2.x API
(`ctx.tool.hook("execute.before")`); under 1.x it is not expected to load,
and the guards are then prose in `AGENTS.md`.

## How a call is decided

Every tool call goes through `execute.before`. The plugin turns it into the
event a Claude Code hook reads on stdin and runs the guards:

| Guard says | Plugin does | Seen on the real binary (scripted calls, no model) |
|---|---|---|
| exit 2 (block) | throws: the call fails, the model reads the guard's message | yes: force-push, `rm -rf` outside, write/edit/patch outside, editing `opencode.json` |
| `ask` (guard_merge) | `ctx.permission.assert` on action `mamori_review` | yes: `opencode run` asks, then rejects ("cannot ask the user") |
| nothing | the call runs | yes: `--force-with-lease`, writes inside the repo |
| crash, exit other than 0/2, no answer in 10 s, script missing, python3 missing | **refused (fail-closed)** | yes: crash and missing script |

Fail-closed, as on Claude Code (where mamori sets `onFailure: "block"`, read
by Claude Code 2.1.295 or later): a broken guard blocks every call it checks
until it is fixed (`mamori doctor`, `mamori update`). The guards' own
deliberate leniency stays theirs (an event they cannot parse is allowed by the
script, not by the plugin).

## Covered

| Guarantee | Tool calls checked | Mechanism |
|---|---|---|
| No non-FF force-push, destructive git on a dirty tree, `branch -D`, `rm -rf` / `find -delete` outside the repo, shell writes outside the repo | `shell` (its `workdir` is passed to the guard as a `cd`) | `guard_bash.py` |
| No writes outside the repo (temp dirs allowed), nor to system paths, credentials, shell profiles | `write`, `edit`, `patch` (every `Add`/`Update`/`Delete`/`Move to` path) | `guard_write.py` |
| The harness wiring is edited by hand: `opencode.json(c)` anywhere in the repo, the `plugin(s)/` directories of `.opencode/`, `.agents/` and `.claude/`, `.opencode/mamori/`, `.claude/settings.json` | `write`, `edit`, `patch`; `shell` writes, `rm`/`mv` of them | `guard_write.py`, `guard_bash.py` (OpenCode installs only) |
| The contract (`AGENTS.md`, `.claude/CLAUDE.md`, `.mamori.json`, `*.before-mamori`) is edited by hand; mamori's writing CLI forms (`init`, `update`, `remove`, `add`, `retire`, `profile <name>`) are the human's | `write`, `edit`, `patch`; `shell` writes, `rm`/`mv`, the ordinary launch forms of mamori (`npx`, `npm exec`, `node …/mamori.mjs`, `.bin/mamori`, `xargs`, `find -exec`, `sh -c`) — and those forms need a real terminal (CI: `MAMORI_NONINTERACTIVE=1`) | `guard_write.py`, `guard_bash.py`, the CLI itself |
| A merge asks the human when `AGENTS.md` → Zones declares a human-review zone | `shell` (`gh pr merge`, `glab mr merge`, `gh api …/merge`), MCP `<server>_merge_pull_request` and the other forge merge tools | `guard_merge.py` → `mamori_review` ask |
| Contract and skills | — | `AGENTS.md`, `.agents/skills/` (core `SKILL.md` spec) |

The `mamori_review` ask holds even if a rule elsewhere allows that action:
the plugin's `permission` `evaluate` hook turns an `allow` back into `ask`. A
`deny` rule wins (stricter). `save: []`: no "always allow" for it.

Profiles: `--profile custom --no-guard bash|write|merge|wait|zone` leaves a
guard out (the plugin's guard list is rendered from `.mamori.json`); with all
five left out, no plugin is installed.

## Not covered (documented)

- **Product folder (several repos, one zone)**: start OpenCode at the folder.
  A session started inside one of the repos loads that repo's config only, so
  the folder's guards do not run there (Claude Code gets a link per repo;
  OpenCode does not, yet).
- **`opencode run --auto` (and any client set to auto-approve) approves the
  `mamori_review` ask without a human** (seen on 2.0.30: `gh pr merge` ran).
  The blocks still hold under `--auto`. A merge in a review zone is only
  guarded in a session where a human answers the prompts.
- **No session with a real model has been run on the plugin** (the contract
  alone ran on OpenCode 1.18 with a local model, without effect either way:
  [Evidence](https://github.com/rbah31/mamori/blob/main/docs/EVIDENCE.md)). The live test drives the
  real binary with a scripted endpoint returning fixed tool calls: it shows
  the plugin loads, blocks, asks and fails closed, not how a model reacts to
  a block (whether it stops and asks, or tries another path).
- **Shell commands are read as text** (same tripwire as Claude Code, see the
  [Claude Code bypass list](https://github.com/rbah31/mamori/blob/main/templates/harness/claude/LIMITS.md)): variables (`G=git; $G push -f`,
  `X=-f; git push $X`), git aliases (`git fp` with `alias.fp = push -f`),
  scripts, encodings and exotic deleters get past `guard_bash`. OpenCode 2's
  default permissions allow every action, `external_directory` included:
  there is **no OS sandbox** behind the tripwire (Codex has `workspace-write`).
- **What the guards are**: they catch the mistakes of an agent acting in
  good faith; an agent determined to undo them can
  ([why](https://github.com/rbah31/mamori/blob/main/docs/SECURITY-LAYERS.md#who-mamori-protects-you-from)).
  The barrier is a required review on the forge (CODEOWNERS on `AGENTS.md`,
  `.mamori.json`, `.mamori/`, `.opencode/`, `opencode.json(c)`, `.agents/`,
  and the CI itself) and `mamori doctor --strict` in CI. Doctor does not read
  other plugins: one in `.agents/plugins/` can flip the ask back to allow, and
  the review is what sees it. Shell nets against a slip (`rm`/`mv` of
  `.opencode` or `.mamori` as a whole, `git clean -x`) are not exhaustive.
- **Tools not mapped**: MCP tools other than forge merges (a filesystem MCP
  server can write anywhere), `webfetch`, custom tools from other plugins,
  `opencode` namespace tools (worktrees…). Calls made inside `subagent` and
  code mode (`execute`) go through `execute.before` one by one (sources);
  not exercised live.
- **Another plugin can weaken the ask**: a plugin's `evaluate` hook that runs
  after mamori's can flip `mamori_review` back to `allow`. Writing such a
  plugin into the repo is blocked (plugin directories are wiring), but a
  global plugin in `~/.config/opencode/plugins/` is outside mamori's reach.
  Global or managed `policies` and a global `plugins` entry `-…` can also
  remove or override the project plugin.
  Since 2.2.3 a managed `integration.use` rule no longer covers
  MCP servers, skills or plugins: they have their own `mcp.use`, `skill.use`
  and `plugin.use` actions. A bare `integration.use` deny written for 2.2.2 or
  earlier stops applying to plugins — check managed policies after an upgrade.
- **Background subagents (2.3.0)**: subagents now always run in the
  background and report back when idle; `opencode run` waits for background
  jobs with no time limit (2.2.6). The guard runs per call (`execute.before`),
  so it should still apply inside a subagent; the live test (2.0.30 and 2.3.0)
  scripts calls in the main session only, **a call made by a background
  subagent is not exercised**. Bound `opencode run` with an outer timeout in CI.
- **No browser guard, no warnings fed back**: `guard_browser` (production
  domains) has no OpenCode tool to watch; `warn_ignored` (gitignored files)
  and `session_age` (long sessions) inject context after a call or on a
  prompt in Claude Code — not ported. So no question before a browser action in production, and no
  reminder when the agent hand-edits a git-ignored file.
- **Wiki lock**: the same rule as Claude Code when the memory module is
  installed (same scripts); shell writes into `wiki/` are a pattern match.
- **Live reload**: OpenCode watches the plugin and its imports; a change on
  disk takes effect without a restart. A deletion made outside the agent's
  tools (by the human, by a script) disarms the plugin silently until
  `mamori doctor` reports it.
- **`mamori doctor` does not run OpenCode**: `opencode debug config` and
  `opencode plugin list` start OpenCode's background service (2.0.30), so
  doctor reads the files (plugin, guard list, config parsed as JSON with
  comments) and the version on PATH, and tells you to run `opencode plugin
  list` yourself.

## Cost layer (0.5)

Checked on OpenCode 2.3.0 (sources and the real binary's model list):
- **Early compaction** (`.opencode/plugins/mamori-cost.js`): any model whose
  window exceeds 250k gets `limit.input` 250000; OpenCode then compacts with
  its own margin (15 %, at least 16k free), so near 212k. A smaller window,
  or a lower `limit.input` you set, is left alone. `MAMORI_COMPACT_AT=<tokens>`
  changes it, `0` turns it off. `compaction.buffer` in your config still
  applies on top.
- **No pruning**: `compaction.prune` (and `tail_turns`) were OpenCode 1
  settings; OpenCode 2 drops them as unsupported legacy. Compaction summaries
  cut old tool outputs themselves; nothing else to set.
- **Bounded tool output**: `tool_output` in `opencode.json` (500 lines, 16 KB;
  OpenCode's default is 2000 lines, 50 KB). Your own `tool_output` wins.
- **Cache duration**: OpenCode sends none by default (5 min on Anthropic and
  Bedrock). `mamori init --cache 1h` writes `.opencode/mamori/local.json`
  (personal: keep it out of git); the plugin sets `cache.ttl` on Claude models
  only (Anthropic and Bedrock take `5m` and `1h`), never over a `cache.ttl`
  you set. `MAMORI_CACHE_TTL` overrides the file. Other providers: their own
  default, mamori does not guess what they accept.
- **Wait guard**: `guard_wait.py` runs through the guard plugin like the
  others (shell calls, counted per OpenCode session). Like every guard here
  it is fail-closed on a crash of the plugin core (python3 missing = shell
  refused), while the script itself lets a call through on bad input.
- **OpenCode 1.x**: none of this loads (plugin API 2). The equivalent on 1.x
  is `limit.input` per model in `opencode.json` and `compaction.prune: true`.

## Operating consequence

OpenCode with this plugin gets the same **deterministic blocks** as Claude
Code on the critical calls (force-push, outside the repo, harness wiring),
checked on the real binary. It is fit for **attended sessions** and for
unattended runs **without `--auto`** (asks are then refused, the safe side).
Under `--auto`, the merge ask is gone: keep merges in review zones for a
human. How real models behave facing the block is not measured yet.
