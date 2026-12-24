# Security policy

## Reporting a vulnerability

Report it privately through GitHub:
[Security → Report a vulnerability](https://github.com/rbah31/mamori/security/advisories/new).
Please do not open a public issue for it.

Say which version (`npx -y @rbah31/mamori --version`), which agent (Claude Code, Codex, OpenCode or Grok Build) and its version, your
OS, and the exact command or tool call. Once a fix is released, the advisory is published with credit to you, unless you
prefer otherwise.

## A way around a guard: public or private?

One rule, the same in [CONTRIBUTING.md](CONTRIBUTING.md) and the issue forms:

- **Already listed** in an agent's `LIMITS.md` (installed in your repository as `.mamori/LIMITS.md`; the sources:
  [Claude Code](https://github.com/rbah31/mamori/blob/main/templates/harness/claude/LIMITS.md),
  [OpenCode](https://github.com/rbah31/mamori/blob/main/templates/harness/opencode/LIMITS.md),
  [Grok Build](https://github.com/rbah31/mamori/blob/main/templates/harness/grok/LIMITS.md),
  [Codex](https://github.com/rbah31/mamori/blob/main/templates/harness/codex/LIMITS.md)): it is known, discuss it in
  a [public issue](https://github.com/rbah31/mamori/issues/new/choose).
- **Not listed there**: report it privately, as above. Once it is fixed or added to the list, it can be discussed
  in public.

## In scope

- **A guard bypass.** A command or a file write that a guard should refuse and that goes through, from an agent
  working in good faith: an `rm -rf` or a write outside the repository, a force-push, an edit to the contract or
  the hooks, a destructive git command on a dirty tree. These are bugs, and they are welcome.
- **The installer.** `init`, `update` or `remove` deleting or overwriting a file of yours, copying a secret into a
  file you could commit, or loading code from the repository it runs in.
- **`doctor --strict`** passing on an install whose guards were changed or unwired.

## Out of scope

- **An agent determined to undo its own guards.** mamori does not claim to stop that
  ([who mamori protects you from](docs/SECURITY-LAYERS.md#who-mamori-protects-you-from)). The known ways around the
  guards are listed in each agent's `LIMITS.md`. A new way not listed there is still worth reporting, privately,
  so we can add it to the list.
- Problems in Claude Code, Codex or OpenCode themselves: report them to their projects.
- A guard that refuses something it should allow: that is a false positive, report it as a
  [public issue](https://github.com/rbah31/mamori/issues/new/choose).
