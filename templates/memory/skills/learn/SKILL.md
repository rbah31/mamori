---
name: learn
disable-model-invocation: true
description: Turn a procedure that just worked — and will come back — into a proposed skill for human review. Use after a complex or repeated task (the same kind of work done 2-3 times), or when the human says learn this / make it a skill.
---

# learn — the agent proposes, the human merges

Self-writing agents accumulate skills nobody reviewed. Here the agent drafts,
the human decides — same gate as the wiki.

## When it's worth it

Propose a skill only if all three hold: the procedure has **non-obvious
steps** (a strong model would not do it right unprompted), it **will recur**
in this project, and it has **a checkable end** (an exit code, an artifact).
Otherwise, a one-line wiki note or nothing.

## Draft

Write `briefs/skill-proposals/<name>/SKILL.md` (never directly into the
harness skill directory):

```
---
name: <kebab-case, functional — what it does, not who made it>
description: <when to use it, when not — ≤ 2 lines; this is what triggers it>
---
# <name>
<steps as they actually worked this time — commands, paths, the check
that proves it's done, the traps hit on the way>
```

Keep it under ~60 lines. Before proposing, check the existing skills: if one
is close, propose an edit to it instead of a new one.

Then tell the human in one line: "Proposed skill `<name>` in
briefs/skill-proposals/ — review with wiki-review."
