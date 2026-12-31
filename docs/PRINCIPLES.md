# What mamori stays true to

[← README](../README.md)

Every change is checked against these five lines. A feature that fails one of them does not go in.

1. **It fits your agent, in one command.** Claude Code, Codex, OpenCode and Grok Build today. No account, no service, nothing to learn first. One command takes it back.
2. **You don't feel it.** Your agent works as before. A guard that gets in the way of ordinary work is a bug.
3. **It catches accidents.** A command your agent should not have run is refused, with the reason and what to do
   instead. Commits, pushes and backups stay yours: mamori is not a sandbox, nor a copy of your files.
4. **It costs as little as possible.** Guards and contract use tokens; the settings that come with them are there to
   save some. We measure both, and publish the figure when it is not in our favour.
5. **It says what it does.** You can read every line. `mamori doctor` tries the guards, `mamori report` tells what they
   stopped, and each agent's `LIMITS.md` lists what they do not see.

## Before a feature goes in

- What does the person see change? If the answer is "nothing", what did we measure?
- Does it work on every agent we support? If not, is that written where people choose?
- Is it one more command or file to know? Then what does it replace?
- Has someone who did not write it tried to break it?
