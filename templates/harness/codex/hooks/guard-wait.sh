#!/usr/bin/env bash
# <repo>/.codex/hooks/guard-wait.sh — PreToolUse (matcher "^Bash$"), wired in .codex/hooks.json
#
# Wait guard (cost layer, 0.5): refuses a `sleep` over 5 s outside
# .mamori/bin/wait.sh and the 3rd identical status poll (kubectl get, gh run
# view, glab ci, flux get, docker ps…) of a session within 10 minutes. The
# rules are the Claude Code guard's (guard_wait.py, next to this file); this
# wrapper only speaks Codex: BLOCK = exit 2 + stderr + permissionDecision
# "deny" on stdout. Any internal failure lets the call through (exit 0): an
# economy guard never breaks the agent. Off: MAMORI_WAIT_GUARD=0.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
command -v python3 >/dev/null 2>&1 || exit 0
[ -f "$here/guard_wait.py" ] || exit 0
err="$(MAMORI_HARNESS=codex CLAUDE_PROJECT_DIR="$root" python3 -I "$here/guard_wait.py" 2>&1 >/dev/null)"
code=$?
[ "$code" -eq 2 ] || exit 0
printf '%s\n' "$err" >&2
REASON="$err" python3 -I -c 'import json,os;print(json.dumps({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":os.environ["REASON"]}}))' 2>/dev/null
exit 2
