# Working zones

Tell your agent where it may act. You need this page in two cases:

- **Your product spans several repos**, and the agent should work in all of them:
  [several repos, one product](#several-repos-one-product).
- **Your agent can reach Kubernetes clusters**, and production must stay out of its hands:
  [Kubernetes clusters](#kubernetes-clusters).

One repo and no cluster? There is nothing to set up: the agent already writes only in your repo
(and in temp folders).

## Several repos, one product

By default, an agent started in `api/` cannot write in `front/`. Put the repos in one folder and install mamori there:

```sh
cd ~/work/my-product      # holds api/, front/, infra/
npx -y @rbah31/mamori init        # finds the 3 repos, asks whether to make them one zone
```

| The agent, working in `api/`, wants to | Result |
|---|---|
| write in `../front/` | passes |
| write in another project, outside `my-product/` | refused |
| force-push, in any of the repos | refused |

On Claude Code, start it in the folder or inside any of the repos. On OpenCode, Codex and Grok Build, start it in the folder.

To add a repo later, list it in `.mamori/zones.toml`, then run `npx -y @rbah31/mamori update`:

```toml
[files]
repos = ["api", "front", "infra"]
```

## Kubernetes clusters

Off until you ask for it. Works on Claude Code, OpenCode 2 and Grok Build, not on Codex yet.

**1. Say which clusters are which**, in `.mamori/zones.toml` (create the file if it isn't there). The names are
matched against your kube contexts:

```toml
[kubernetes]
deny  = ["prod"]       # the agent changes nothing
ask   = ["staging"]    # you approve each change
allow = ["^kind-"]     # changes pass
```

**2. Record it**, in your own terminal:

```sh
npx -y @rbah31/mamori zones
```

**What happens then:**

| The agent runs | Current context | Result |
|---|---|---|
| `kubectl get pods` | any | passes: reads always do |
| `kubectl apply -f app.yaml` | `prod-eu` | refused |
| `kubectl apply -f app.yaml` | `staging-eu` | asks you |
| `kubectl apply -f app.yaml` | `kind-dev` | passes |
| `kubectl apply -f app.yaml` | one you didn't list | asks you |

On `prod-eu`, the agent reads:

```text
Refused by mamori's zone guard: this command changes a cluster in a no-change zone: prod-eu (deny). […]
Show the human the command and its effect; the change goes through the team's own path
(merge request, pipeline), not the agent.
```

`helm`, `flux`, `argocd` and the like are guarded too.

## Good to know

- **The zones file is yours.** The agent's edits to it are refused on Claude Code, OpenCode and Grok Build.
- **For all your projects at once**, put your Kubernetes zones in `~/.config/mamori/zones.toml`. When two files
  disagree, the strictest rule wins.
- **It catches mistakes; it is not access control.** Give your agent a kubeconfig with no rights on production.

How commands are read, what happens when a file is missing, and the limits:
[working zones reference](ZONES-REFERENCE.md).
