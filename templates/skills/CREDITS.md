# Credits

The three verification skills (`transport-cross-check`, `bidirectional-rampart`,
`coherence-cross-audit`) come from **crosscheck-kit** (Apache-2.0), born in
a private lab from measured postmortems. Their source of truth is now mamori
itself (`templates/skills/` in the mamori repo): fix bugs there.

crosscheck-kit itself stands on prior art it does not replace:

- [obra/superpowers](https://github.com/obra/superpowers) (MIT) — generic dev
  primitives. No longer assumed installed (opt-in module since 0.2): the
  `debug` skill condenses its systematic-debugging discipline.
- The Codex skills `handoff`, `resume`, `incident` and the output-bounding and
  session-age hooks come from a measured Codex setup (lab, private); `spec`,
  `gate`, `ship`, `repo-audit`, `wiki-review`, `learn` are mamori's own.
- NousResearch/hermes-agent — its curator (lifecycle + audit, never delete)
  inspired `learn` + `wiki-review`, with a human gate *before* merge instead of
  review after the fact.
- [addyosmani/agent-skills](https://github.com/addyosmani/agent-skills) —
  `doubt-driven-development` formalizes the bounded doubt loop
  (CLAIM→EXTRACT→DOUBT→RECONCILE→STOP) and "doubt theater" detection.
- **loki-mode**'s Evidence Receipt concept (facts-vs-assessment, out-of-band
  re-verification) inspired parts of the approach.

`code-review` is our own skill, adapted from the lab version (lab-specific
references removed); its rubric-over-free-judgment pattern reconstructs
Superpowers' "do not trust the report / verify against the diff" discipline
plus the evaluator-optimizer pattern (scored rubric).
