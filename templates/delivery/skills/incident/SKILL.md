---
name: incident
disable-model-invocation: true
description: Bounded, read-only diagnosis of an incident, outage or production symptom, with a timebox. Use when the human reports something broken in a running environment.
---

# incident — diagnose, don't touch

Ask if missing: the symptom, the environment/access, the timebox (default 30 min).

- **Read-only** unless the human explicitly asks for an action. Outputs bounded
  (`--since`, `--tail`, `| head`).
- **2 hypotheses max per lead**, then pivot to another lead or another tool.
- **At the end** (cause found or timebox reached): short report — probable
  cause, evidence, proposed fix with its risk and rollback, what you could not
  verify.
- **No fix applied without the human's go.** A fix during an incident is a
  production change: it goes through the zone rules in `AGENTS.md`.
- Afterwards, if the cause is new: propose a wiki page (postmortem) and, if the
  failure can be checked by a machine, a gate or a hook (see `journal`).
