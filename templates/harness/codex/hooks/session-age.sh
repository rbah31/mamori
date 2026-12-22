#!/usr/bin/env bash
# <repo>/.codex/hooks/session-age.sh — UserPromptSubmit. Never blocks.
# Makes the session's age visible: long sessions are the main cost driver
# (context re-read every turn) and degrade quality. First reminder at 2 h,
# then every 30 min. State in the temp dir, keyed by session id.
set -uo pipefail
SOFT_MIN=120; REPEAT_MIN=30
command -v jq >/dev/null 2>&1 || exit 0
INPUT="$(cat 2>/dev/null || echo '{}')"
SID="$(printf '%s' "$INPUT" | jq -r '.session_id // empty' 2>/dev/null || true)"
[ -z "$SID" ] && exit 0
SID="$(printf '%s' "$SID" | tr -c 'A-Za-z0-9_-' '_')"
D="${TMPDIR:-/tmp}/mamori-session-age"; mkdir -p "$D" 2>/dev/null || exit 0
NOW=$(date +%s)
[ -f "$D/$SID.start" ] || { echo "$NOW" > "$D/$SID.start"; exit 0; }
AGE=$(( (NOW - $(cat "$D/$SID.start")) / 60 ))
[ "$AGE" -lt "$SOFT_MIN" ] && exit 0
LAST=$(cat "$D/$SID.last" 2>/dev/null || echo 0)
[ $(( (NOW - LAST) / 60 )) -lt "$REPEAT_MIN" ] && exit 0
echo "$NOW" > "$D/$SID.last"
MSG="Session open for $((AGE / 60))h$(printf '%02d' $((AGE % 60))). If a task boundary is near, run the handoff skill and continue in a fresh session."
jq -nc --arg m "$MSG" '{systemMessage:$m, hookSpecificOutput:{hookEventName:"UserPromptSubmit", additionalContext:$m}}'
printf '%s\n' "$MSG" >&2
exit 0
