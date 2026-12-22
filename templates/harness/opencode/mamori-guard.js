// mamori — guard plugin for OpenCode 2 (installed by `mamori init --harness opencode`).
//
// Every tool call goes through execute.before. The decision is the one of the
// Claude Code guards (guard_bash, guard_write, guard_merge, guard_wait, guard_zone in
// .opencode/mamori/hooks/), run by ../mamori/guard-core.mjs:
//   deny -> an exception: that call fails, the model reads the guard's message;
//   ask  -> ctx.permission.assert on the action "mamori_review" (opencode.json
//           sets it to ask; the evaluate hook below keeps it an ask even if a
//           rule elsewhere allows it): the human approves or rejects;
//   a guard that crashes, times out or is missing -> deny (fail-closed).
// Read .mamori/LIMITS.md for what this does not cover.
//
// Plugin.define({ id, setup }) is the identity in @opencode/plugin 2.0.30: the
// plain object is exported so the file needs no import resolution.
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASK_ACTION, askResource, decide } from '../mamori/guard-core.mjs';

// The guards of this install (mamori renders it from .mamori.json).
const GUARDS = ["bash", "write", "merge", "wait", "zone"];

export default {
  id: 'mamori.guard',
  async setup(ctx) {
    // This file is <project>/.opencode/plugins/mamori-guard.js: the project is
    // two levels up, whatever directory the session was started in.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const root = path.resolve(here, '..', '..');
    const hooksDir = path.join(root, '.opencode', 'mamori', 'hooks');
    await ctx.permission.hook('evaluate', (event) => {
      if (event.action !== ASK_ACTION) return;
      if (event.effect === 'allow') event.effect = 'ask';
      const reason = event.metadata?.reason;
      if (typeof reason === 'string' && !event.message) event.message = reason;
    });
    await ctx.tool.hook('execute.before', async (event) => {
      const d = await decide(event.tool, event.input, { root, hooksDir, guards: GUARDS, sessionID: event.sessionID });
      if (d.effect === 'deny') throw new Error(d.message);
      if (d.effect === 'ask')
        await ctx.permission.assert({
          sessionID: event.sessionID,
          agent: event.agent,
          source: { type: 'tool', messageID: event.messageID, id: event.id },
          action: ASK_ACTION,
          resources: [askResource(event.tool, event.input)],
          metadata: { reason: d.message, tool: event.tool },
          save: [], // no "always allow": each one is approved on its own
        });
    });
  },
};
