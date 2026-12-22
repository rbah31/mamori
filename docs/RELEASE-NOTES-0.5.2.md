First public release: a short contract and guards for your coding agents, on Claude Code, OpenCode and Codex.

```sh
npx -y @rbah31/mamori init
```

## Highlights

- **Guards that refuse**: force-push, destructive git on a dirty tree, `rm -rf` or writes outside the repo, edits to the guards themselves.
- **Working zones**: treat a product's repos as one place to work, and set `deny`, `ask` or `allow` per Kubernetes context.
- **Easy in, easy out**: `init --dry-run` shows every file first, `init --local` stays on your machine, `remove` takes back everything you didn't edit.
- **A contract that fits your repo**: `mamori setup` fills `AGENTS.md` with a few questions and a diff.
- **A check for CI**: `mamori doctor --strict` fails when the guards are no longer wired.

## Good to know

- mamori catches the mistakes of an agent acting in good faith. It is not a sandbox.
- Claude Code has the widest coverage. The OpenCode 2 plugin was tested with scripted calls; Codex has not been run live yet.
- Requires Node 18+ and `python3`, on macOS or Linux.

[Install guide](https://github.com/rbah31/mamori/blob/v0.5.2/INSTALL.md) · [Working zones](https://github.com/rbah31/mamori/blob/v0.5.2/docs/ZONES.md) · [What we measured](https://github.com/rbah31/mamori/blob/v0.5.2/docs/EVIDENCE.md) · [Full changelog](https://github.com/rbah31/mamori/blob/v0.5.2/CHANGELOG.md)
