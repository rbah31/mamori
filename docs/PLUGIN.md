# mamori as a plugin (preview)

*Most people want [Install](../INSTALL.md) instead: a plugin cannot write the contract.*

The repository is also a plugin for Claude Code and Codex: one tree, two manifests, the same skill files the CLI
installs.

| | Claude Code | Codex CLI |
|---|---|---|
| Manifest | `.claude-plugin/plugin.json` (+ `marketplace.json`) | `.codex-plugin/plugin.json` (+ `.agents/plugins/marketplace.json`) |
| Skills | the 16 skills | the same, declared, not verified on a live Codex |
| Hooks | `hooks/hooks.json`: the same guards as `init` (bash, write, merge, wait, zones, browser), the session-age reminder, the gitignored-file notice, and a contract loader | none: Codex guards come from `mamori init --harness codex` |

```
/plugin marketplace add rbah31/mamori      # or a local path to this repo
/plugin install mamori@mamori
```

On Claude Code 2.1.275 or later, one step: `/plugin install mamori --marketplace rbah31/mamori`.

A plugin cannot lay down `AGENTS.md`, the `.claude/CLAUDE.md` import, `wiki/`, `briefs/session-state.md` or
`.mamori.json`: that stays with `mamori init`. **Pick one source for skills and hooks**: today `init` also installs
`.claude/skills/` and `.claude/hooks/`, so with the plugin on top every hook runs twice and every skill is listed
twice. A plugin-only `init` is not written yet.

The plugin's guards keep the same record of what they stopped as `init` does, in the git folder of the project.
`mamori remove` only cleans what `init` installed: with the plugin alone, delete `.git/mamori-refusals.tsv` yourself.
