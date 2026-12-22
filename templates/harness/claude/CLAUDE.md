# CLAUDE.md — Claude Code overlay

@../AGENTS.md

> The project contract is imported above from `AGENTS.md` (Claude Code only
> reads `AGENTS.md` by itself when no CLAUDE.md exists — keep the import).
> This file holds ONLY Claude-specific mechanics; never restate the contract.

## At session start
<If the memory module is installed: read wiki/README.md and
briefs/session-state.md silently. Otherwise delete this section.>

## Harness mechanics
- Hooks in `.claude/hooks/`, wired in `.claude/settings.json`: destructive
  commands and out-of-repo writes are blocked, reflex writes to `wiki/` are refused
  outside `wiki-review`, and a reminder appears when a session gets long. Do not
  unwire them; `mamori doctor` checks them.
- Workers: for a `spec` plan, use subagents (or a workflow for large plans)
  with the task, owned files and expected evidence — not the conversation.
- Model routing: plan and review on the strongest model, execution on a
  cheaper one (subagent `model:` or `CLAUDE_CODE_SUBAGENT_MODEL`).

## Project-specific Claude notes
<Plugins in use, model/effort preferences, MCP servers. Delete if empty.>
