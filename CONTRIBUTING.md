# Contributing

Contributions are welcome: issues, ideas and pull requests.

**The most useful report** is a guard that blocks something it shouldn't, or lets through something it should
block. The issue forms ask for what we need.

**A way around a guard?** If it is already listed in the agent's `LIMITS.md`, open a public issue. If not, report it
privately: [SECURITY.md](SECURITY.md).

## Pull requests

- One change, one reason.
- A guard fix comes with a test: the command that was wrongly blocked or allowed, as a case in `test/`.
- `npm test` runs the suite (Node 18+, `python3`, `git`; no API key needed).
- A change to the contract templates needs `node scripts/template-history.mjs`, so that `update` can still merge
  older installs.

mamori is under the [Apache License 2.0](LICENSE); a contribution is accepted under the same terms.
