# Skills and memory

Sixteen commands you type in your agent, such as `/debug`. They come with the **full** profile:

```sh
npx -y @rbah31/mamori init --profile full       # new install
npx -y @rbah31/mamori profile full              # already installed
```

They are tools, not a method: use one, some or none. On Claude Code, none starts on its own.

## Build and deliver

| Skill | The agent… |
|---|---|
| `/spec` | turns your request into a spec and a plan in `briefs/specs/`, and waits for your yes before building. |
| `/gate` | runs the checks declared in `AGENTS.md` (Delivery) and the spec's criteria, and prints a receipt with the evidence. |
| `/ship` | commits on a branch, pushes, opens the merge request, waits for CI; merges only if `AGENTS.md` allows it. |

## Fix and investigate

| Skill | The agent… |
|---|---|
| `/debug` | reproduces the bug, isolates it, tests one hypothesis at a time, fixes the cause and locks it with a test. |
| `/incident` | runs a timeboxed, read-only diagnosis of something broken in a running environment. |
| `/repo-audit` | audits an existing repo read-only before heavy work (docs against code, what nobody listed), into `briefs/audit-<date>.md`. |

## Check the work

| Skill | The agent… |
|---|---|
| `/code-review` | reviews a diff read-only, verifies each claim against the actual change, and scores it on a rubric. |
| `/transport-cross-check` | checks a conclusion that rests on one tool output against a second, independent source before acting on it. |
| `/bidirectional-rampart` | checks both sides before touching code, when your report and its evidence disagree ("it's broken" with CI green, or the reverse). |
| `/coherence-cross-audit` | cross-checks results from parallel or separate subtasks for contradictions before merging them into one answer. |

## Pass the work to the next session

| Skill | The agent… |
|---|---|
| `/handoff` | rewrites the state file and prints a resume block to paste into a fresh session. |
| `/resume` | picks the work back up in a new session from the state file. |

Both use one short file, `briefs/session-state.md`: the goal, where you are, the next step, the risks. It is
overwritten each time.

## Keep what you learned

| Skill | The agent… |
|---|---|
| `/journal` | at the end of a session, rewrites the state file and proposes what to keep in `briefs/wiki-proposals/`. |
| `/learn` | turns a procedure that worked and will come back into a proposed skill in `briefs/skill-proposals/`. |
| `/wiki-review` | goes through the proposals with you and merges the ones you accept into `wiki/`. |
| `/wiki-bootstrap` | drafts a first wiki from the docs you already have, as proposals, with the holes marked. |

## Project memory

The memory module is plain markdown under git, with no service, no database and no automatic retrieval:

- `wiki/README.md`: the start of a `wiki/` for stable project knowledge (architecture, conventions, decisions).
  You fill it; mamori ships only its conventions.
- `/journal`, `/learn`, `/wiki-bootstrap`, `/wiki-review` (above): the agent writes proposals under `briefs/`;
  only during a `/wiki-review` you run does it write into `wiki/`.
- On Claude Code, a guard refuses agent writes under `wiki/` outside that review. It is a tripwire against reflex
  writes, not a wall: the agent could create the review's lock file itself. Your review of the diff is the gate.
- Retrieval is the contract: the full contract tells the agent to read `wiki/README.md` and to grep `wiki/` before
  searching elsewhere. The short contract does not: with the short contract and memory, copy the full
  contract's `## Knowledge` section (`templates/AGENTS.md`) into yours.

How mature it is, honestly: this is the simplest form that works on a small, curated wiki. It was checked once in
the maintainer's lab (23 scenarios, all answered correctly), not on the published bench. It does not say when
a note is out of date, and it costs what the agent reads. Memory is what comes next
([Roadmap](../ROADMAP.md)).

## Install only some

| You want | Type |
|---|---|
| Everything but the project memory | `mamori profile custom --skills yes --modules delivery` |
| The checking and session skills only | `mamori profile custom --skills yes --modules ''` |
