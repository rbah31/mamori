// mamori — decision core of the OpenCode 2 guard plugin (.opencode/plugins/mamori-guard.js).
//
// One source of truth: the rules are the Claude Code guards (guard_bash.py,
// guard_write.py, guard_merge.py, installed next to this file in hooks/).
// This file only translates an OpenCode tool call into the event those
// scripts read on stdin, runs them, and reads their verdict back:
//   exit 2                          -> deny, stderr is the message
//   exit 0 + permissionDecision ask -> ask (the plugin asks the human)
//   exit 0 otherwise                -> allow
//   anything else (crash, exit 1, timeout, python3 missing, script missing)
//                                   -> deny: FAIL-CLOSED, as under Claude Code
//                                      with onFailure "block" (2.1.295+).
// What the scripts decide by themselves stays theirs (e.g. guard_bash lets an
// unparsable event through: that is their rule, not a crash).
//
// Tool names and inputs: OpenCode 2.0.30 sources (packages/core/src/tool/plugin/):
// shell {command, workdir?}, write {path, content}, edit {path, oldString,
// newString}, patch {patchText} (`*** Add|Update|Delete File: <path>`,
// `*** Move to: <path>`), MCP tools named <server>_<tool>. No dependency, no
// OpenCode import: testable with node alone (test/opencode-guard.test.mjs).
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export const SCRIPTS = { bash: 'guard_bash.py', write: 'guard_write.py', merge: 'guard_merge.py', wait: 'guard_wait.py', zone: 'guard_zone.py' };
// The permission action a guard's "ask" goes through (opencode.json: effect ask).
export const ASK_ACTION = 'mamori_review';
export const DEFAULT_TIMEOUT_MS = 10000;

// Built-in tools that neither write nor run anything themselves. subagent and
// execute (code mode) are wrappers: the calls they make come back through
// execute.before one by one.
const PASSIVE = new Set(['read', 'grep', 'glob', 'webfetch', 'websearch', 'question', 'skill', 'subagent', 'execute']);

const str = (v) => (typeof v === 'string' ? v : '');
const shq = (s) => `'${s.replace(/'/g, `'\\''`)}'`;

function patchPaths(text) {
  const out = [];
  for (const m of text.matchAll(/^[ \t]*\*\*\* (?:Add File|Delete File|Update File|Move to): *(.+?)\s*$/gm)) out.push(m[1]);
  return out;
}

// [[guard, event], ...] for one tool call. root: the project directory;
// sessionID: OpenCode's, given to the guards as session_id (the wait guard
// counts repeated polls per session).
export function eventsFor(tool, input, root, sessionID) {
  const i = input && typeof input === 'object' ? input : {};
  const sid = typeof sessionID === 'string' && sessionID ? { session_id: sessionID } : {};
  const ev = (tool_name, tool_input) => ({ hook_event_name: 'PreToolUse', tool_name, tool_input, cwd: root, ...sid });
  const abs = (p) => (p ? path.resolve(root, p) : '');
  if (tool === 'shell') {
    let command = str(i.command);
    // A workdir elsewhere is a `cd` the guard must see: relative targets
    // resolve there, not in the project.
    const wd = str(i.workdir) && abs(str(i.workdir));
    if (command && wd && wd !== root) command = `cd ${shq(wd)} && ${command}`;
    const e = ev('Bash', { command });
    return [['bash', e], ['merge', e], ['wait', e], ['zone', e]];
  }
  if (tool === 'write') return [['write', ev('Write', { file_path: abs(str(i.path)), content: str(i.content) })]];
  if (tool === 'edit')
    return [['write', ev('Edit', { file_path: abs(str(i.path)), old_string: str(i.oldString), new_string: str(i.newString) })]];
  if (tool === 'patch') {
    const text = str(i.patchText);
    return patchPaths(text).map((p) => ['write', ev('Write', { file_path: abs(p), content: text })]);
  }
  if (PASSIVE.has(tool)) return [];
  return [['merge', ev(tool, i)]]; // MCP tools: guard_merge acts on forge merges only
}

// Run one guard script. Resolves {effect, message}.
export function runGuard(script, event, { root, timeoutMs = DEFAULT_TIMEOUT_MS, python = 'python3', env = process.env } = {}) {
  const name = path.basename(script);
  const refuse = (why) => ({ effect: 'deny', message: `mamori: guard ${name} ${why} — call refused (fail-closed, see .mamori/LIMITS.md).` });
  if (!fs.existsSync(script)) return Promise.resolve(refuse('is missing'));
  return new Promise((resolve) => {
    let out = '', err = '', done = false;
    const finish = (r) => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    let child;
    try {
      child = spawn(python, ['-I', script], { // -I: stdlib only, nothing from the hooks directory or the cwd
        cwd: root,
        // The guards read the project from CLAUDE_PROJECT_DIR, then the event's
        // cwd: set it to this project, whatever the parent environment says.
        env: { ...env, CLAUDE_PROJECT_DIR: root, MAMORI_HARNESS: 'opencode' },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) { return finish(refuse(`could not start (${e.message})`)); }
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(refuse(`did not answer within ${timeoutMs} ms`)); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish(refuse(`could not start (${e.code || e.message})`)));
    child.on('close', (code, signal) => {
      if (code === 2) return finish({ effect: 'deny', message: err.trim() || `BLOCKED by mamori ${name}.` });
      if (code !== 0) return finish(refuse(`failed (${signal || `exit ${code}`}${err.trim() ? `: ${err.trim().split('\n').slice(-3).join(' ')}` : ''})`));
      let o = null;
      try { o = out.trim() ? JSON.parse(out) : null; } catch { /* plain output: no decision */ }
      const h = o?.hookSpecificOutput;
      if (h?.permissionDecision === 'ask') return finish({ effect: 'ask', message: str(h.permissionDecisionReason) || `mamori ${name} asks the human first.` });
      if (h?.permissionDecision === 'deny') return finish({ effect: 'deny', message: str(h.permissionDecisionReason) || `BLOCKED by mamori ${name}.` });
      finish({ effect: 'allow' });
    });
    child.stdin.on('error', () => { /* the guard may exit before reading everything */ });
    child.stdin.end(JSON.stringify(event));
  });
}

// The decision for one tool call. guards: the guards this install runs
// (rendered into the plugin from .mamori.json). Deny wins over ask, ask over allow.
export async function decide(tool, input, { root, hooksDir, guards = Object.keys(SCRIPTS), sessionID, ...opts }) {
  const calls = eventsFor(tool, input, root, sessionID).filter(([g]) => guards.includes(g));
  const results = await Promise.all(calls.map(([g, e]) => runGuard(path.join(hooksDir, SCRIPTS[g]), e, { root, ...opts })));
  const deny = results.find((r) => r.effect === 'deny');
  if (deny) return deny;
  const asks = results.filter((r) => r.effect === 'ask');
  if (asks.length) return { effect: 'ask', message: [...new Set(asks.map((r) => r.message))].join('\n') };
  return { effect: 'allow' };
}

// What the ask is about, for the approval prompt (resource of the permission).
export function askResource(tool, input) {
  const i = input && typeof input === 'object' ? input : {};
  return tool === 'shell' ? str(i.command).slice(0, 300) : tool;
}
