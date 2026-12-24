# Harness adapters

The core (`AGENTS.md` + `SKILL.md` skills) is read by every harness (Claude
Code reads `AGENTS.md` through the import in `.claude/CLAUDE.md`). Each
adapter wires what its harness can enforce and writes the rest in its
`LIMITS.md` — no silent gaps, no fake-green portability.

- `claude/` — full: `.claude/CLAUDE.md` importing `AGENTS.md`, settings
  (deny rules, hook wiring), guard hooks (shell, writes, merge, browser, waits,
  working zones), the gitignored-file notice and the session-age reminder.
- `codex/` — project layer: `.agents/skills/`, `.codex/config.toml`
  (sandbox), `.codex/hooks.json` (guard, output bounding, session-age).
- `opencode/` — OpenCode 2 guard plugin (`mamori-guard.js`) and its decision
  core (`guard-core.mjs`), which run the Claude guard scripts (shell, writes,
  merge, waits, working zones), `opencode.json` (the `mamori_review` ask),
  `LIMITS.md`.
- `grok/` — Grok Build: one hook (`hook.py`) that runs the Claude guard scripts
  for the terminal (`hooks.json`) and the desktop app (`cursor-hooks.json`),
  `config.toml` (deny rules, MCP output cap), `LIMITS.md`. A harness with its own
  event format is one entry of `DIALECTS` in `hook.py`.
- `foundry/` — `LIMITS.md` only (skills in preview, no hooks).
