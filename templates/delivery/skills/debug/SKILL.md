---
name: debug
disable-model-invocation: true
description: Root-cause discipline for a bug, a failing test or unexpected behavior. Use before proposing any fix — reproduce, isolate, one hypothesis at a time, fix the cause, lock it with a test.
---

# debug — cause before fix

1. **Reproduce** with the smallest command that shows the failure. No repro →
   say so and gather evidence (logs bounded, inputs, versions) before guessing.
2. **Isolate**: what changed (`git log`, `git bisect` if it used to work),
   which layer fails (input, logic, dependency, environment).
3. **One hypothesis at a time**, each with a test that can refute it. Write the
   hypothesis down before testing it.
4. **Environment blocks** (401/403, proxy, TLS, DNS — works for the human, not
   for you): 2 hypotheses max, then compare environments
   (`env | grep -iE 'proxy|cert|token'`), expose the diagnosis and propose.
   Never build a custom network relay or wrapper to get around it.
5. **Fix the cause, not the symptom**. If you can only fix the symptom now,
   say so explicitly and note the cause as open.
6. **Lock it**: a regression test that fails before the fix and passes after.
7. **Report**: cause, evidence, fix, test, what remains unverified.

Three fixes that didn't hold on the same issue = the model of the problem is
wrong. Stop, re-read the evidence, question the architecture — and tell the human.

Inspired by obra/superpowers' systematic-debugging (MIT), condensed.
