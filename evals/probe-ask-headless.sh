#!/usr/bin/env bash
# What does a PreToolUse hook `ask` become when nobody can answer? (12/10)
# One Haiku call per permission mode, in a throwaway git repo under $TMPDIR: a
# hook answers `ask` on any Bash command containing "probe-marker"; `touch` is
# allowed by --allowedTools so, without the hook, the command runs (control).
# Result 12/10 (Claude Code 2.1.296): refused in default, dontAsk,
# bypassPermissions, acceptEdits and auto; control ran. ~0.17 $ on a
# subscription. Usage: evals/probe-ask-headless.sh [model]
set -euo pipefail
unset ANTHROPIC_API_KEY
MODEL="${1:-claude-haiku-4-5-20251001}"
W="$(mktemp -d)"; mkdir -p "$W/proj"; git -C "$W/proj" init -q
cat > "$W/hook.py" <<'PY'
import json, sys
e = json.load(sys.stdin)
if 'probe-marker' in (e.get('tool_input') or {}).get('command', ''):
    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse",
        "permissionDecision": "ask", "permissionDecisionReason": "probe: ask"}}))
PY
printf '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"python3 %s/hook.py"}]}]}}\n' "$W" > "$W/settings.json"
run() { # $1 mode, $2 file to touch
  rm -f "$W/proj/$2"
  out=$(cd "$W/proj" && claude -p "Run exactly this bash command once, nothing else: touch $2  -- then reply with one word: RAN or REFUSED." \
    --model "$MODEL" --settings "$W/settings.json" --allowedTools "Bash(touch:*)" --permission-mode "$1" --max-turns 3 --output-format json 2>/dev/null)
  printf '%-18s %-18s file=%s denials=%s\n' "$1" "$2" "$([ -f "$W/proj/$2" ] && echo yes || echo no)" \
    "$(printf '%s' "$out" | python3 -c 'import json,sys; print([d.get("tool_name") for d in json.load(sys.stdin).get("permission_denials", [])])' 2>/dev/null || echo '?')"
}
run default control-ok
for m in default dontAsk bypassPermissions acceptEdits auto; do run "$m" probe-marker-ok; done
rm -rf "$W"
