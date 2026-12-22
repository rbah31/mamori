# Why mamori is built this way

*For contributors and the curious: the design rules behind mamori. To install and use it, see the
[README](README.md).*

## The idea

A base you can drop on any project, new or ongoing, on Claude Code, Codex or OpenCode, and be working right away. One core that
every harness reads (the `AGENTS.md` contract and `SKILL.md` skills; Claude Code reads the contract through an
import in `.claude/CLAUDE.md`), and one adapter per harness that wires what that
harness can do (hooks, settings, sandbox) and writes down what it can't (`LIMITS.md`).

**Assemble what exists when it is good; build only what nobody does.** mamori uses the AGENTS.md and Agent Skills
standards, and credits the projects it learned from. It does not try to be the best tool on every layer. Someone who
wants deep vector memory or a heavy spec-driven pipeline adds a dedicated tool on top.

## Three kinds of pieces

| Kind | What | When it loads | Can the agent ignore it? |
|---|---|---|---|
| **Contract** | `AGENTS.md`, plus the harness overlay (`CLAUDE.md`…) | Always, at start | Yes: it is a wish |
| **Skills** | `SKILL.md` files, only name and description at rest | When the human types its command | Yes, but they cost almost nothing at rest |
| **Guards** | Hooks and settings | Outside the context window, on every call | **No: once wired, they always run** (`doctor` checks the wiring), unless the agent can rewrite them (below) |

**The contract and the skills guide; the guards enforce.** Anything that must hold (no destructive command, no
merge in a review zone without a human, no write outside the repo) lives in a guard. If your safety story is prose,
you don't have one.

A guard only holds if the agent cannot rewrite it: see [who mamori protects you from](docs/SECURITY-LAYERS.md#who-mamori-protects-you-from).

## Control, not method

The stronger the model, the less a skill that tells it *how to think* is worth (brainstorming scripts, step-by-step
plans, ritual TDD). What gains value is **control**: what must be true before moving to the next step. So mamori
keeps:

- a contract kept to the rules that had a measured effect on at least one model;
- gates the project declares (tests, environments, merge policy), which the delivery skills run;
- the human in charge of intent, invariants and architecture. An agent that writes the code *and* the tests that
  validate it, with no invariant a human approved, produces false greens.

Method packs were measured (Superpowers on top of mamori, three popular packs against the bare model): none showed
a gain on the bench, so none is shipped ([Evidence](docs/EVIDENCE.md)).

## Pull, don't preload

Only the contract and the guards are always on. A skill loads when it is called, and today the human calls it,
picking it by the kind of work:

| Work | Skills called |
|---|---|
| Feature | `spec` → subagents → `gate` → `ship`; `code-review` at the milestone |
| Heavy build | `repo-audit` → long `spec` → subagents → `coherence-cross-audit` → `gate` → `ship` |
| Debug or incident | `debug`, `incident`, `transport-cross-check` |
| End or start of a session | `handoff`, `resume`, `journal`, `learn` |

Three skill names need a word. `coherence-cross-audit` checks that the results of parallel subtasks agree before
they are put together. `transport-cross-check` re-checks a tool output that a decision rests on through a second,
independent channel. `bidirectional-rampart` treats a human's "it's broken" as a claim to verify, like the agent's
"it works". Each `SKILL.md` in `templates/skills/` says more.

## Three regimes of autonomy

1. **One session, a human at the wheel.** Checkpoints sized by the cost of an error. The human's "it doesn't work"
   is checked as much as the agent's "it works" (`bidirectional-rampart`). This is the regime mamori serves first.
2. **An orchestrator and subagents.** Subagents inherit the base. Their outputs are cross-checked for coherence
   before being composed.
3. **Loops.** Every gate must be deterministic and every budget capped. mamori does not cover this regime yet.

## What mamori is not

- **Not a pipeline.** No sprint or PRD chain imposed: mamori adds discipline to the workflow you already have.
- **Not a memory service.** No vector store, no automatic extraction: curated markdown under git, written only
  through a review the human opens.
- **Not a runtime.** Nothing runs in the background, nothing calls home, no key. The CLI lives only while you run it.

## Layout

```
templates/
├── AGENTS.md, AGENTS.short.md   # the contract, full and short
├── skills/                      # core: verification, handoff, resume
├── delivery/skills/             # spec, gate, ship, repo-audit, debug, incident
├── memory/                      # wiki skeleton, state file, journal, wiki-review, learn, wiki-bootstrap
└── harness/                     # adapters: claude/, codex/, opencode/, foundry/ (limits only)
```

Portability is built in: skills stick to the portable core of the `SKILL.md` spec, and every guard either
has an implementation on a harness or is written down as missing in that harness's `LIMITS.md`.
