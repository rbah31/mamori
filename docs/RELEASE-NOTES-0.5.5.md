# mamori 0.5.5

You see what mamori does for you. To get it: `npx -y @rbah31/mamori@latest update`.

## New: `mamori report`

```text
$ npx -y @rbah31/mamori report

mamori report — my-app

  14 actions stopped, 2 put to you first since 3 Jan 2027

   6  Outside the project
   5  Work or history that would be lost
   3  The rules and the guards
   2  Put to you first

  Latest
  12 Jan 16:04  claude    a file written outside the project
  12 Jan 11:31  claude    a forced push that rewrites the remote history
```

The record stays on your machine, in the git folder: the date, the agent and the rule. Never your commands, never a file name.
`mamori remove` deletes it.

## Easier to read

A refusal names mamori first, says why, then what to do instead. In Claude Code it no longer begins with the path of a
Python file, and no longer repeats the whole command.

## `mamori doctor` tries the guards

It used to check that the guards were wired. It now also gives each one, unless you edited it, a call it must refuse, on a
copy, and tells you if one lets it through. On Claude Code, it also names the hooks of other tools whose program is gone, the ones that keep showing "hook failed".

## Good to know

- What is refused does not change from 0.5.4.
- We measured a long session again: mamori costs 4 % less than Claude Code alone, not the 17 % we published before
  ([evidence](EVIDENCE.md)).
- The record starts with this version: earlier refusals are not counted.
- It belongs to a git clone. In a plain folder that holds several repos, the guards work but keep no record.
