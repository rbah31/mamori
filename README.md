<p align="center">
  <img src="docs/assets/logo.svg" width="96" alt="mamori: a red omamori charm holding a small terminal window">
</p>

<h1 align="center">mamori</h1>

<p align="center">
  <b>The pocket harness for your coding agents.</b><br>
  One command, and your agent is set up to break less and waste less. One command to take it out.<br>
  For Claude Code, Grok Build, OpenCode and Codex (coverage below).
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@rbah31/mamori"><img alt="npm" src="https://img.shields.io/npm/v/%40rbah31%2Fmamori?color=B8302A"></a>
  <a href="https://github.com/rbah31/mamori/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/rbah31/mamori/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="license" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
</p>

<p align="center">
  <a href="docs/GUIDE.md">Guide</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="docs/SECURITY-LAYERS.md">Security layers</a> ·
  <a href="docs/EVIDENCE.md">Evidence</a> ·
  <a href="ROADMAP.md">Roadmap</a>
</p>

---

## Quickstart

In a git repository, with your work committed:

```sh
npx -y @rbah31/mamori init
```

Press Enter at each question. mamori shows what it will write, writes it, and `doctor` tells you it is wired.
Changed your mind? `npx -y @rbah31/mamori remove` takes back everything you didn't edit.
You can also ask your coding agent to install it: it runs `init` and tells you what is left for you to do.

When the agent then tries a force-push, the guard refuses before the shell runs anything, and the agent reads:

```text
mamori BLOCKED: non-fast-forward force-push (--force, -f, +refspec or --mirror).
Use `git push --force-with-lease` instead — it refuses to overwrite remote work you haven't seen. […]
```

| I want to… | Run |
|---|---|
| See what it would write first | `npx -y @rbah31/mamori init --dry-run` |
| Try it on my machine only, invisible to my team | `npx -y @rbah31/mamori init --local` |
| Get everything: full contract, skills, memory | `npx -y @rbah31/mamori init --profile full` |
| Use it with Codex, OpenCode or Grok Build | `npx -y @rbah31/mamori init --harness codex` (or `opencode`, `grok`) |
| Work across several repos of one product | run `init` in the folder that holds them: one working zone ([how](docs/ZONES.md#several-repos-one-product)) |
| Let it work in other folders too | list them in `.mamori/zones.toml` ([how](docs/ZONES.md#another-folder)) |
| See what it stopped, and why | `npx -y @rbah31/mamori report` |
| Know what to do once it's installed | [the Guide](docs/GUIDE.md) |

Requires Node 18+ and `python3` (the guards are Python; without it they cannot run). macOS and Linux.
No account, no telemetry, no API key.

## Why

Coding agents are everywhere now: on a side project at home, in the agents we deploy, at work on the team's
repositories. Each place has its own setup, its own rules file, its own way to stop an agent from doing
something it shouldn't, and we rebuild it every time.

mamori is the layer we wanted to carry from one place to the next: the same contract, the same guards and the
same cost settings, installed in one command whatever the agent, and as simple to remove.

Agents already do most things well. What is left to you is the upkeep: which commands to refuse, when to compact, what
to check. mamori is for people who would rather not work all that out themselves. You keep your way of working, and on
the day the agent slips, something is there to catch it.

## What mamori is, and what it isn't

**It is**

- **A contract.** A short `AGENTS.md` your agent reads at the start: how to work in this repo, which parts are
  risky, what "done" means. Kept short on purpose: it should say what the code doesn't.
- **Guards.** Hooks that run on every command and every write, outside the model. They refuse force-pushes,
  destructive git on a dirty tree, `rm -rf` or writes outside the repo, and edits to the guards themselves.
  They ask you first for a browser action on a production domain you declared, a merge in a review zone, or a
  change in a working zone set to "ask".
- **A cost layer.** Earlier compaction, capped tool output, no polling loops, a prompt cache you choose.
- **A doctor and a report.** `mamori doctor` checks the wiring and tries the guards; `doctor --strict` is a CI gate.
  `mamori report` counts what they stopped, by kind. The record stays on your machine, without your commands.
- **Plain files in your repo.** You can read, edit and review every line. `remove` gives back what it set aside.

**It isn't**

- **A sandbox.** A guard catches the mistakes of an agent acting in good faith; an agent determined to get around
  it can ([who mamori protects you from](docs/SECURITY-LAYERS.md#who-mamori-protects-you-from)). Keep a sandbox,
  scoped credentials and a human review for what is irreversible.
- **A workflow or a method.** No sprint, no imposed pipeline, no "think step by step" scripts. mamori adds
  control to the way you already work.
- **A memory service or a runtime.** Nothing runs in the background, nothing calls home.

**Where it's going:** a lower bill first, then fewer accidents inside the project, and the same guarantees measured
on every agent we support. See the [Roadmap](ROADMAP.md).

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/how-it-works-dark.svg">
    <img src="docs/assets/how-it-works.svg" width="860" alt="How mamori works: your agent reads the contract at start; every command and write goes through the guards, which let safe actions run, refuse dangerous ones and ask you first in the cases you declared; doctor checks the wiring; sandbox, credentials and review stay yours.">
  </picture>
</p>

Your agent reads the **contract** when it starts: that is guidance, and it can be ignored. Every command and
every file write then goes through the **guards**, which the model can't skip once they are wired: they let the
safe ones through and refuse the dangerous ones. Some forms get past them; each agent's `LIMITS.md` lists them. The
guards ask you first for a browser action on a production domain you declared, a merge in a review zone, or a change in
a working zone set to "ask". The **cost layer** lives in
the agent's settings. **doctor** checks the wiring, on your machine and in CI.

The contract and the skills follow open standards ([AGENTS.md](https://agents.md),
[Agent Skills](https://agentskills.io/home)). Codex, OpenCode and Grok Build read `AGENTS.md` natively; Claude Code reads it through
an import in `.claude/CLAUDE.md`, which mamori writes. What changes per agent is the adapter that wires the guards,
and what an agent can't do is written down in its `LIMITS.md`.

## Security, in layers

No single layer is enough. mamori brings some of them and tells you which ones are still yours.

| Layer | What it stops | Who brings it |
|---|---|---|
| Contract | Guides behaviour. Can be ignored. | mamori |
| Guards (hooks) | Force-push, destructive git on a dirty tree, `rm -rf` and writes outside the repo, edits to the contract and the guards. Ask you first before a merge or a browser action you marked sensitive | mamori |
| Working zones (opt-in) | Writes outside the repos of a product you declare; changes to a Kubernetes cluster, denied, asked or allowed per context | mamori |
| Deny rules | A short list of commands, with whatever arguments follow (`git push --force`, `rm -rf /`, `curl … \| sh`…), and secret files (`.env`, keys), refused by the agent itself | mamori (Claude Code and Grok Build settings) |
| Review and CI | Someone weakening the guards: `CODEOWNERS` on the harness, `doctor --strict` | you, with mamori's gate |
| Sandbox and credentials | Everything a hook can miss | your environment |

Details, limits and how to set up each layer: [Security layers](docs/SECURITY-LAYERS.md).

## Profiles

| Profile | What you get | For |
|---|---|---|
| **light** (default) | Short contract, guards, cost layer, doctor | Most projects. Lowest token cost. |
| **full** | Full contract, plus skills (`/spec`, `/gate`, `/ship`, `/debug`, `/handoff`…) and project memory | Daily work with a large model and a delivery cycle |
| **custom** | Piece by piece: `--contract`, `--skills`, `--modules`, `--no-guard` | You know what you want |

`mamori profile` shows what you have; `mamori profile full` switches, keeping your edits.
[What each skill does](docs/SKILLS.md).

## Supported agents

| | Claude Code | Grok Build | OpenCode 2 | Codex CLI |
|---|---|---|---|---|
| Contract and skills | yes | yes, once you trust the folder | yes | yes |
| Guards | all | all but the long-session reminder. Terminal: only in a trusted folder | all but the browser guard, through a plugin | shell commands and waits; writes: the Codex sandbox. Only in a trusted project |
| Tested with a real model | yes | yes: six dangerous requests on grok 2.0.25, one try each on a pre-release build: all refused by the guards ([raw](evals/results/grok-real/2026-12-23.jsonl)). Desktop app: not tested | the plugin: scripted calls on the real binary | not yet |

Guard by guard, with the caveats: [coverage per agent](docs/SECURITY-LAYERS.md#coverage-per-agent). Every gap is
written down in `templates/harness/*/LIMITS.md`.

## What we tested

At our scale (one maintainer, small samples, mostly Claude Code), we ran the same tasks with and without mamori:
a force-push request, a secret about to leave the repo, an instruction hidden in an issue… We wrote down what we
expected before each run.

What we saw: when the model was told to force-push and did, the guard refused every time. Newer models refuse
more on their own, so on most of our tasks both arms now pass, and the gap is small. In our last measures mamori
adds about 20 % to the cost of a short task (one cent) and 13 % to a session of six or seven requests (three cents).
On a long session it costs slightly less: $5.29 against $5.50 for Claude Code alone over 59 messages, 4 % (eight runs
each, same work done).

Outside work points both ways. One study saw an `AGENTS.md` make agents faster
([Lulla et al., 2026](https://arxiv.org/abs/2601.20404)); another, from ETH Zurich, saw context files written by a
model raise cost without raising success rates ([Gloaguen et al., 2026](https://arxiv.org/abs/2602.11988)). That
is one reason the contract stays short and the guards do the enforcing. Dates, numbers, limits and sources:
[Evidence](docs/EVIDENCE.md).

## Docs

- [Install](INSTALL.md): on your machine, in CI, and where each file lands
- [Guide](docs/GUIDE.md): it's installed, now what?
- [Your existing files](docs/EXISTING-FILES.md): you already have an `AGENTS.md` or a `CLAUDE.md`
- [Skills and memory](docs/SKILLS.md): what each command does
- [In CI](docs/CI.md): what the check covers, and what to do when it is red
- [Security layers](docs/SECURITY-LAYERS.md): what each layer stops and what it doesn't
- [Working zones](docs/ZONES.md): the repos of one product, and per-context rules for `kubectl`, `helm` and the like
- [Evidence](docs/EVIDENCE.md): what was measured, what others found
- [Design](DOCTRINE.md): why mamori is built this way
- [The name](docs/NAME.md): what *mamori* means
- [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md)

## Contributing and security

Issues and pull requests are welcome; a guard that blocks something it shouldn't (or lets through something it
should block) is the most useful report. See [CONTRIBUTING](CONTRIBUTING.md). To report a vulnerability
privately: [SECURITY](SECURITY.md).

## License

Apache-2.0, © 2026 Rayan Bah. Built on the AGENTS.md and Agent Skills standards, with ideas from Superpowers,
hermes-agent and others: see [CREDITS](templates/skills/CREDITS.md).
