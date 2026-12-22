#!/usr/bin/env bash
# <repo>/.codex/hooks/bound-output.sh — PreToolUse (matcher "^Bash$").
# Refuses unbounded output forms and teaches the bounded one. Every KB that
# enters the context is re-read on every later turn: measured as the largest
# tool-output cost on a real Codex setup (76.7 % of output volume came from
# results >= 10k — logs, plans, cluster-wide listings).
# Contract: deny = exit 2 + JSON permissionDecision; never exit 1.
set -uo pipefail
allow() { exit 0; }
deny() {
  jq -nc --arg r "$1" \
    '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}' \
    2>/dev/null || true
  printf '%s\n' "$1" >&2
  exit 2
}
command -v jq >/dev/null 2>&1 || allow   # bounding is an economy rule: fail open
INPUT="$(cat 2>/dev/null || echo '{}')"
CMD="$(printf '%s' "$INPUT" | jq -r '.tool_input.command // .command // empty' 2>/dev/null || true)"
[ -z "$CMD" ] && allow

# A command segment starts at the beginning or after ; & | ( — so
# `grep -r 'kubectl logs' docs/` or `echo journalctl` are not matched.
SEG='(^|[;&|(]\s*)'
# Output already bounded by a pipe or a real redirection (not 2>&1).
BOUNDED_PIPE='\|\s*(head|tail|grep|wc|less)\b'
REDIRECT='(^|[^0-9&])>{1,2}\s*[^&[:space:]]'
bounded() { printf '%s' "$CMD" | grep -qE "$BOUNDED_PIPE" || printf '%s' "$CMD" | grep -qE "$REDIRECT"; }

if printf '%s' "$CMD" | grep -qE "${SEG}(kubectl|oc)\b[^;&|]*\slogs\b" && \
   ! printf '%s' "$CMD" | grep -qE -- '--(tail|since)[= ]' && ! bounded; then
  deny "BLOCKED: unbounded 'kubectl logs'. Add --since=15m --tail=300 (or pipe to tail)."
fi
if printf '%s' "$CMD" | grep -qE "${SEG}docker\s+(compose\s+)?logs\b" && \
   ! printf '%s' "$CMD" | grep -qE -- '--(tail|since)[= ]' && ! bounded; then
  deny "BLOCKED: unbounded 'docker logs'. Add --tail=300 or --since=15m."
fi
if printf '%s' "$CMD" | grep -qE "${SEG}journalctl\b" && \
   ! printf '%s' "$CMD" | grep -qE -- '(-n\s*[0-9]|--lines|--since)' && ! bounded; then
  deny "BLOCKED: unbounded journalctl. Add --since or -n 300."
fi
if printf '%s' "$CMD" | grep -qE "${SEG}kubectl\b[^;&|]*\sget\b[^;&|]*(\s-A\b|--all-namespaces)" && \
   ! printf '%s' "$CMD" | grep -qE -- '(-l\s|--selector|--field-selector|-o\s*name)' && ! bounded; then
  deny "BLOCKED: cluster-wide 'kubectl get' without a selector. Add -l/--field-selector, or -o name."
fi
if printf '%s' "$CMD" | grep -qE "${SEG}(terraform|tofu)\s+(plan|show)\b" && ! bounded; then
  deny "BLOCKED: full terraform/tofu output in context. Redirect (… > plan.txt) and read the relevant sections."
fi
allow
