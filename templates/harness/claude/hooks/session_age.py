#!/usr/bin/env python3
"""UserPromptSubmit hook — make the session's age visible. Never blocks.

Long sessions are the main cost driver (every turn re-reads the whole
context) and degrade quality. The rule "cut at task boundaries" exists in
AGENTS.md; this hook makes it visible at the moment nobody thinks about it.
First reminder at 2 h, then every 30 min. State lives in the temp dir, keyed
by session id — nothing is written in the repo.
"""
import json
import os
import sys
import tempfile
import time

SOFT_MIN = 120
REPEAT_MIN = 30


def main() -> int:
    try:
        event = json.load(sys.stdin)
    except (json.JSONDecodeError, ValueError):
        return 0
    sid = "".join(c if c.isalnum() or c in "-_" else "_" for c in str(event.get("session_id") or ""))
    if not sid:
        return 0
    d = os.path.join(tempfile.gettempdir(), "mamori-session-age")
    try:
        os.makedirs(d, exist_ok=True)
        now = int(time.time())
        start_f, last_f = os.path.join(d, sid + ".start"), os.path.join(d, sid + ".last")
        if not os.path.exists(start_f):
            with open(start_f, "w") as f:
                f.write(str(now))
            return 0
        start = int(open(start_f).read().strip() or now)
        age = (now - start) // 60
        if age < SOFT_MIN:
            return 0
        last = int(open(last_f).read().strip()) if os.path.exists(last_f) else 0
        if (now - last) // 60 < REPEAT_MIN:
            return 0
        with open(last_f, "w") as f:
            f.write(str(now))
    except (OSError, ValueError):
        return 0
    msg = (f"Session open for {age // 60}h{age % 60:02d}. If a task boundary is near, "
           "run `handoff` (state photo + resume block) and continue in a fresh session.")
    print(json.dumps({
        "systemMessage": msg,
        "hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": msg},
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
