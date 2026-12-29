# Working zones: reference

*How the guards decide, case by case. To set zones up, read [Working zones](ZONES.md) first.*

Not to be confused with the `## Zones` section of `AGENTS.md`: that one lists the review zones and production URLs
the merge and browser guards read.

## The file

```toml
# .mamori/zones.toml
[files]
repos = ["api", "front", "services/*"]   # the repos of this product, paths or globs
also  = ["~/dev/other"]                  # folders elsewhere the agent may write in (0.5.4)

[kubernetes]
deny    = ["prod", "prd"]           # no change from the agent
ask     = ["staging"]               # a human approves each change
allow   = ["^kind-", "^minikube$"]  # changes pass
unknown = "ask"                     # a context matching nothing (ask when the line is left out)
```

Patterns are regular expressions, matched without case on the kube context name and on the part after `@`.
A context matching several zones gets the strictest one (deny, then ask, then allow), whatever the order.

The former top-level Kubernetes keys (without the section) still work.

## Several repos

`init` leaves out submodules and `vendor/`, `third_party/`… folders. Once the repos are one zone:

- a session started at the folder, or (on Claude Code) inside any of the repos, has the whole product as its
  perimeter: writes in the other repos pass (`../front/…` included), writes outside the folder are refused;
- `git reset --hard` and the other commands that discard work are judged on the repo they run in (`-C`,
  `--git-dir`, `--work-tree`, `GIT_DIR`, `GIT_WORK_TREE`, exported or not, and `env -C` included);
- on Claude Code, a session started inside one repo loads nothing of the folder by itself (measured), so `init`
  gives each repo a `.claude/settings.local.json` that runs the folder's guards and loads its contract. That file
  stays out of the repo's git (`.git/info/exclude`). Permissions Claude Code adds to it stay yours: `update` keeps
  them, `remove` takes out only mamori's hooks. A repo with a `settings.local.json` of your own is left alone: start
  the session at the folder, or add the hooks yourself.

Claude Code still asks once before its first write in a repo other than the one it was started in (its own rule);
`claude --add-dir ..` avoids that. On OpenCode and Codex, start the agent at the folder.

Add or remove a repo by editing `repos`, then run `mamori update`. Names are case-sensitive; `update`, `zones` and
`doctor` flag an entry that names no repo, since that repo would be left unguarded. A repo behind a symbolic link is
not part of the zone (its files resolve outside the folder), and clones the folder's own repo ignores are not repos
of the product.

Three things to know:

- A repo with its own mamori install keeps its guards for the sessions started in it, but a session started at the
  folder can edit that repo's contract and hooks: one install per product is simpler.
- Everything under the folder is writable, including a worktree a parallel session left there: keep those outside.
- If the folder is not a git repo itself, `git init` it before a `mamori update`, so that `git diff` shows what changed.

## Other folders

`also` is read from the project's `.mamori/zones.toml` only. An entry is an absolute or `~` path; `*`, `?` and `[…]` match within
one folder name, case-sensitive. Ignored: a relative path, the home folder or what holds it, its hidden folders, a pattern right
under it or that covers it, a link to one of those, and the whole list when the file holds something else than comments, sections
and plain `key = value` lines. A write through a symbolic link that leads out of an opened folder is refused. The dirty-tree check reads the repo the command runs in.

## Where the zones come from

The guards read every zones file that exists: the file `$MAMORI_ZONES_FILE` names, `.mamori/zones.toml` in the
project, and `~/.config/mamori/zones.toml` (yours, for every project). The strictest rule wins across them, so a
project file cannot loosen yours. A file whose patterns do not name a context has a say on it only if it sets
`unknown` itself: your `deny = ["prod"]` does not turn a project's `allow = ["^kind-"]` into ask. A context no
file names is ask.

You write these files yourself; the write guards refuse the agent's edits to them (Claude Code and OpenCode). Not
every shell form is caught (an `rm` on `~/.config/mamori/zones.toml`, for example), so `mamori zones` records the
files that declare Kubernetes zones: if a recorded file disappears, every cluster change is refused until it is back or you run
`mamori zones` again. Run it after you create or remove a zones file; `mamori doctor` shows what is in effect.

## How a command is judged

The command is cut into segments (`;`, `&&`, `||`, `|`, newlines, sub-shells, `$(…)`). Each segment is judged
on its own target, and the strictest zone of the whole call wins.

**Reads always pass; anything else is a change** (one exception, `port-forward` and `proxy`, below). A segment
passes only when it is a known read:

- `kubectl` (and `k`, `kubecolor`, `oc`, their plugins): `get`, `describe`, `logs`, `top`, `events`, `explain`,
  `diff`, `wait`, `auth can-i`, `config view`, `rollout status|history`, `apply view-last-applied`, read plugins
  (`neat`, `tree`…), `-h`, `--dry-run=client|server`;
- `helm list|status|get|template|diff…`, `flux get|diff|logs…`, `argocd app get|diff|history…`,
  `istioctl analyze…`.

An unknown verb, a plugin, or a verb hidden behind an option the guard cannot skip counts as a change.
`port-forward` and `proxy` count only in a `deny` zone. The tools are recognised under any path or case, and behind
`env`, `command`, `sudo`, `xargs`, `timeout`, `nohup`, `time`, `watch` and the like.

**Indirect commands are opened.** `sh -c`, `<<<`, a heredoc or pipe fed to a shell, `eval`, `su -c`, `script`,
`find -exec`, `parallel`, `watch "…"`, and a script the call writes then runs are read like the rest. Code the
guard cannot read (`python -c`, a command built at run time, an unreadable binary that names a cluster tool) counts
as a change to an unknown cluster. After `source`, the target is unknown.

**How the target is found.** From `--context`, `--kube-context`, `HELM_KUBECONTEXT`, `--kubeconfig` (relative to an
earlier `cd`), every file in `KUBECONFIG=a:b` (including one exported earlier in the call), a context switched
earlier (`config use-context`, `kubectx`, `oc login`: the old and the new one both count), and for-loop values.
`--server`, `--token`, `--as`, `--user`, argocd, helmfile without `--kube-context`, and `ssh host "kubectl …"` point
at an unknown cluster, never an `allow` one; a cluster named there (`--cluster c-prod`, `-e prod`) counts too.

## When it fails, it fails closed

Once Kubernetes zones exist, any of these refuses the commands that change a cluster (reads still pass):

- a zones file `mamori zones` recorded is gone;
- a file is unreadable or malformed (an unknown key or section, an array not closed, Kubernetes keys both at the
  top and in `[kubernetes]`);
- `kubectl` is missing from the hook's PATH;
- `kubectl` does not answer within 5 s (`MAMORI_ZONE_KUBECTL_TIMEOUT`).

## Limits

- **It catches mistakes.** Deliberate obfuscation (`"kube"ctl`, `base64 -d | sh`) gets through. The real barrier is a
  kubeconfig with no rights on production.
- **The hook and the shell may see different clusters.** The hook reads the current context in the harness's
  environment, while the shell tool loads your profile. A `KUBECONFIG` exported only in `.zshrc` (or set by kubie or
  kubeswitch) can split them: export it where the harness starts, or name `--context` in each command.
