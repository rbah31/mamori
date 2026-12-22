---
name: transport-cross-check
disable-model-invocation: true
description: Use when a load-bearing conclusion (diagnosis, go/no-go, destructive action) rests on a single tool output, or when a file read / command output contradicts other evidence (runtime errors, grep, CI, git history). Also use before trusting surprising tool results in long or degraded sessions.
---

# Transport Cross-Check

## Overview

Tool outputs are transport, not ground truth. The harness itself can corrupt or
fabricate what you "read" — plausible file contents that don't exist, command
output that never ran. This is not model hallucination: it is transport-level
corruption, and it is detectable **only by cross-checking through an
independent channel**.

Core principle: **when N independent sources disagree with one tool output,
suspect the tool output — not reality.**

## When to Use

- A file read shows code that runtime/CI/grep says doesn't exist (or vice versa)
- You are about to make a decision or destructive change based on ONE tool read
- A subagent's report contains file contents or command results you never saw
- Session is long, degraded, or has already shown one inconsistency

When NOT to use: low-stakes reads where being wrong costs one retry.

## The Two-Channel Rule

Before concluding from a suspicious or load-bearing output, re-check through a
**different channel** than the one that produced it:

| First channel | Independent re-check |
|---|---|
| File-read tool | `cat` / `grep -n` via shell |
| Shell command output | Re-run, or verify the side effect it claims (file exists? test passes?) |
| Subagent report citing code | Open the cited file yourself at the cited lines |
| API/tool JSON result | The system's own CLI or UI |

Two outputs from the **same** channel agreeing proves nothing — corruption can
repeat. Channels must differ.

## Signals That Demand a Cross-Check

- Runtime error contradicts what you just read ("no attribute X" but you saw `def X`)
- grep/CI/git and a file read disagree
- An output is *surprisingly convenient* for the current hypothesis
- A subagent returns a complete artifact (frame, report) whose sources you can't trace

## Rationalizations

| Excuse | Reality |
|---|---|
| "The tool just showed me the file" | The transport can fabricate plausible content. Runtime can't fake a missing attribute; a read can. |
| "No time to double-check" | The cross-check is one `cat`/`grep` — 30 seconds. Acting on corrupt data costs the release. |
| "Two of my reads agree" | Same channel, same corruption. Independent channel or it doesn't count. |
| "The model wouldn't invent this" | It's not the model. It's the pipe. |

## Quarantine Rule

One fabricated output from a subagent poisons its **entire report**: if a
cross-check proves any cited content false, treat every other claim in that
report as unverified. Re-derive from sources or regenerate in a fresh context —
don't cherry-pick the "probably fine" parts.

**Real-world origin:** a harness release intermittently injected fabricated
content into read/shell outputs; ~50% of one research axis was built on it, and
one subagent fabricated an entire plausible design document. Caught only by
cat-vs-read cross-checks.
