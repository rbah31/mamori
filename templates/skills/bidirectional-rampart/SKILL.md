---
name: bidirectional-rampart
disable-model-invocation: true
description: Use when a human report contradicts your evidence — "it's broken, revert now" while CI/monitoring are green, or "looks fine" while your tests fail. Also use on any urgent incident report, revert demand, or bug report before touching code.
---

# Bidirectional Rampart

## Overview

Verification runs both ways. Everyone guards against the agent's **false
green** ("done!" when it isn't). Almost nobody guards against the human's
**false red**: "it's completely broken" when the build is sound and the real
cause is a stale cache, a wrong env file, a feature flag, a different tenant.

Core principle: **a human impression is data to verify, not a diagnosis to
execute.** And symmetrically: your green dashboard is not proof the reporter
is wrong — two witnesses seeing a blank screen is a real observation.

## Protocol (on a contradicting report)

1. **Collect the reporter's observables** — exact URL, environment, browser/
   client, console/logs, screenshot. Ask in the first reply; it costs nothing
   and usually resolves the case.
2. **Buy the reversible option in parallel** — prepare the revert (branch + PR,
   CI running) **without merging it**. It turns rollback into a one-minute
   decision instead of a panic, and frees you to diagnose calmly.
3. **Reproduce before rewriting** — open the thing yourself, in their
   conditions. If you see it too: real incident, act. If you don't: hunt the
   **differential** (cache/CDN, env/config, flag, tenant, account) — not the code.
4. **Close on the reporter's screen, not yours** — the incident ends when the
   person who reported it confirms, never when your smoke test passes.

## Both Failure Modes

| Failure | Looks like | Guard |
|---|---|---|
| False green (agent) | "All tests pass, done" on broken behavior | Evidence before claims; deterministic gates |
| False red (human) | "Broken, revert everything!" on a sane build | This protocol: verify the report as data |

## Rationalizations

| Excuse | Reality |
|---|---|
| "The user said it's broken, revert now" | Reverting on a config/cache issue reproduces the symptom and loses the work. Verify first — with the revert *ready*, not merged. |
| "My CI is green, they're wrong" | Their screen is an observation your CI doesn't cover. Reproduce in their conditions. |
| "No time to diagnose, demo in 1h" | Step 2 buys the time: revert prepared in 2 minutes, diagnosis in parallel, decision at T+10. |
| "Fixed — my smoke test passes" | Closure belongs to the reporter. "Works on my machine" is not resolution. |

**Real-world origin:** a "completely empty site" reported as a broken build.
The build was sain; `.env.local` pointed at a dummy project id. The impression
was the bug. The rampart must catch false reds as well as false greens.
