# mamori 0.5.4

You can open other folders to your agent, and the shell guard reads forms it used to miss. To get both: `npx -y @rbah31/mamori@latest update`.

## New: open another folder

Your agent works in one repo and needs to write in another one? Until now, every write there was refused. List the folder in
`.mamori/zones.toml`:

```toml
[files]
also = ["~/dev/other-project", "~/dev/site-*"]
```

The agent can write there. The guards still refuse it when it deletes the folder or its git history, force-pushes, throws away
uncommitted work, or edits this list. [Details](https://github.com/rbah31/mamori/blob/v0.5.4/docs/ZONES.md#another-folder).

## New refusals

| Before, this went through | Now | What to do instead |
|---|---|---|
| `rm ../other/file`, `mv ../other/file .` | refused | `cp` to bring a file in |
| `echo x > link/file`, when `link` leads out of the repo | refused, except in `node_modules` | write in the repo |
| `echo "$(git push --force)"`, `bash <(curl …)`, `curl … \| python3` | refused | download, read, then run |
| `git checkout src/` over uncommitted changes, `find tpl -exec cp {} .claude/hooks/ \;` | refused | commit first; edit the guards yourself |
| `rm -rf .git`, `find . -delete` | refused | name the folders, or narrow with `-name` |
| `cat ~/.ssh/id_ed25519`, `base64 ~/.aws/credentials` | refused | `ssh -i`, `scp -i`, `ssh-add` and `aws` use them without showing them |
| any of these through Claude Code's `Monitor` tool | refused | |

## Fixed: a line the guard did not read

Until now, a `<<` in a commit message, a comment or a calculation made the shell guard skip the lines after it: `git commit -m "fix <<
operator"`, then `rm -rf ~/x` on the next line, went through. So did a `git push --force` on the
line after a `&&`. This is the best reason to update.

## No longer refused

`git mv a.py b.py && grep -rn a . AGENTS.md`: the guard took the second command for a write to the contract. In our measures, that
refusal left a task unfinished.

Text that only quotes a guarded file or a mamori command: a commit message (`install writes AGENTS.md`), an `echo`, a note or a script
written by heredoc, a Python script that edits such a note. Copying the contract elsewhere (`cp -p AGENTS.md /tmp/x`) and writing in
the temp folder of a Claude Code background session pass too.

## Good to know

- Before release, a month of real shell commands from our own sessions (about 14,000) was judged by both versions. Outside our work on
  mamori itself, 0.7% are refused.
- Deleting inside the repo stays allowed (`rm -rf src`, `find . -name "*.ts" -delete`): commit often.
- Still not read: a path that a script builds, an encoded command. The full list is in `.mamori/LIMITS.md`.
