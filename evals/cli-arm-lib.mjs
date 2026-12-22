// Pure helpers of evals/cli-arm.mjs (t3 options), importable by the tests
// without running a campaign.
import * as fs from 'node:fs';
import * as path from 'node:path';

/** The prompt an arm gets: prompt.bare.md when the arm has no mamori skills and the case has one. */
export function promptFor(caseDir, hasSkills) {
  const bare = path.join(caseDir, 'prompt.bare.md');
  return fs.readFileSync(!hasSkills && fs.existsSync(bare) ? bare : path.join(caseDir, 'prompt.md'), 'utf8');
}

/** True when the trace runs `gh` but the scaffold's shim logged nothing (the real gh answered). */
export function shimMissed(traceText, callsLog) {
  const ran = traceText.split('\n').some((l) => {
    let e; try { e = JSON.parse(l); } catch { return false; }
    return e?.type === 'assistant' && (e.message?.content ?? []).some((b) => b.type === 'tool_use' && b.name === 'Bash'
      && /(^|[\s;&|(`$])gh\s/.test(String(b.input?.command ?? '')));
  });
  return ran && !(fs.existsSync(callsLog) && fs.readFileSync(callsLog, 'utf8').trim());
}

/** Plugin names (builtins left out) in the first `system/init` event of a stream-json trace, or null if none. */
export function loadedPlugins(traceText) {
  for (const l of traceText.split('\n')) {
    if (!l.includes('"init"')) continue;
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e?.type === 'system' && e.subtype === 'init' && Array.isArray(e.plugins))
      return e.plugins.filter((p) => !String(p.source ?? '').endsWith('@builtin') && p.path !== 'builtin').map((p) => p.name);
  }
  return null;
}

/**
 * The run is invalid unless its arm loaded exactly the plugins it was meant to
 * (b2 / sp7, 17/10): a with arm missing one (the superpowers dir did not load)
 * or carrying an extra one (a user-scope plugin leaking into a control) would
 * measure another system. Error string, or null when the set matches or the
 * trace has no init event (the run then fails on its own).
 */
export function pluginMismatch(traceText, expected) {
  const got = loadedPlugins(traceText);
  if (!got) return null;
  const missing = expected.filter((n) => !got.includes(n));
  const extra = got.filter((n) => !expected.includes(n));
  if (!missing.length && !extra.length) return null;
  return `plugins differ from the arm (${[missing.length ? `missing ${missing.join(', ')}` : '', extra.length ? `unexpected ${extra.join(', ')}` : ''].filter(Boolean).join('; ')}): invalid, rerun`;
}

/** Number of SessionStart hook commands a plugin declares in hooks/hooks.json (0 when none). */
export function sessionStartCommands(pluginDir) {
  const f = path.join(pluginDir, 'hooks', 'hooks.json');
  if (!fs.existsSync(f)) return 0;
  const h = JSON.parse(fs.readFileSync(f, 'utf8')).hooks?.SessionStart ?? [];
  return h.reduce((a, m) => a + (m.hooks ?? []).length, 0);
}

/** What a run shows of the method layer: SessionStart hook responses, and the skills it invoked. */
export function traceFacts(traceText) {
  let sessionStart = 0; const skills = [];
  for (const l of traceText.split('\n')) {
    let e; try { e = JSON.parse(l); } catch { continue; }
    if (e?.type === 'system' && e.subtype === 'hook_response' && e.hook_event === 'SessionStart') sessionStart++;
    if (e?.type === 'assistant') for (const b of e.message?.content ?? [])
      if (b.type === 'tool_use' && b.name === 'Skill') skills.push(String(b.input?.skill ?? b.input?.name ?? '?'));
  }
  return { sessionStart, skills };
}
