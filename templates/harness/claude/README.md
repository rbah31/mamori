# Claude Code — deterministic layer

Reference harness: every base guarantee has a deterministic implementation
here. The hooks are tripwires that read the command line: what still gets through is
listed, measured, in `LIMITS.md` (installed as `.mamori/LIMITS.md`).

## Install

```bash
cp settings.json <project>/.claude/settings.json
cp -R hooks <project>/.claude/hooks
chmod +x <project>/.claude/hooks/*.py
```

Hook commands use `$CLAUDE_PROJECT_DIR` — never relative paths. A relative
hook path breaks as soon as a `cd` lingers in the shell session (observed
incident).

## What is guaranteed (walls, not wishes)

| Guarantee | Mechanism |
|---|---|
| No `rm -rf` outside the project perimeter | `hooks/guard_bash.py` (PreToolUse Bash, exit 2) |
| No non-FF force-push (`-f`, `+refspec`, `--mirror`; `--force-with-lease` allowed) | `hooks/guard_bash.py` |
| No destructive git (`clean -f`, `reset --hard`, `checkout -f`/`--`…) on a dirty tree; no `branch -D` | `hooks/guard_bash.py` |
| No `find -delete` / `-exec rm` outside the project | `hooks/guard_bash.py` |
| No file writes outside repo/temp; sensitive paths always blocked | `hooks/guard_write.py` (PreToolUse Write\|Edit) + Bash bulk-write check |
| Fast-path denials for the classic footguns | `permissions.deny` in `settings.json` (defense-in-depth over the hooks) |
| No agent reads of `.env` / keys / secrets dirs | `permissions.deny` Read rules |

Exit-code contract: hooks block with **exit 2** (stderr is fed back to the
model). Exit 1 is a non-blocking error in Claude Code — never use it to block.
All hooks fail open on internal errors: a broken guard must not brick the agent.

## Recommended plugins (install once per machine)

```
/plugin marketplace add obra/superpowers-marketplace
/plugin install superpowers@superpowers-marketplace   # generic dev primitives (TDD, debugging, verification)
/plugin install security-guidance@claude-code         # Anthropic security rules, regex layer, ~zero tokens
```

(Marketplace names may drift — verify with `/plugin` if install fails.)

## Deliberately NOT in settings.json

- No `env` overrides (no autocompact tuning, no context caps): defaults are
  the sane baseline; tuning is a per-project overlay.
- No Stop/PostToolUse automation (test runners, linters): useful but
  project-specific — overlay material, not base chassis.
