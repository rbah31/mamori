// mamori — cost plugin for OpenCode 2 (installed by `mamori init --harness opencode`).
//
// Two levers OpenCode's config cannot set for every model at once:
//
// 1. Compaction early. Without a setting, a 1M-token model compacts near 850k:
//    every call past 400k re-reads a huge context (measured on a real
//    workstation: calls over 400k = 36 % of the calls, 64 % of the cost). Any
//    model whose window exceeds COMPACT_AT gets limit.input = COMPACT_AT, so
//    OpenCode compacts as for a window of that size (its own 15 % margin).
//    No model list: whatever provider, whatever model. A limit.input you set
//    lower stays yours. MAMORI_COMPACT_AT=<tokens> overrides, 0 turns it off.
// 2. Prompt cache duration, a personal choice (`mamori init --cache 1h`, kept
//    in .opencode/mamori/local.json, not committed; or MAMORI_CACHE_TTL).
//    Set on Claude models only (Anthropic and Bedrock take "5m" and "1h"),
//    and only where no cache.ttl is set already.
//
// Fail-open: an economy plugin never breaks the session. The bounded tool
// output (tool_output) is in opencode.json; the wait guard is in mamori-guard.js.
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const COMPACT_AT = 250000;

const num = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Math.max(0, Math.trunc(Number(v))));

export function compactAt(env = process.env) {
  return num(env.MAMORI_COMPACT_AT, COMPACT_AT);
}

export function cacheTtl(root, env = process.env) {
  const ok = (t) => (typeof t === 'string' && /^\d+(ms|s|m|h|d)$/.test(t) ? t : null);
  if (env.MAMORI_CACHE_TTL !== undefined) return ok(env.MAMORI_CACHE_TTL);
  try { return ok(JSON.parse(fs.readFileSync(path.join(root, '.opencode', 'mamori', 'local.json'), 'utf8')).cacheTtl); } catch { return null; }
}

// What to change on one model (Model.Info shape: id, providerID, limit, settings).
export function edits(m, { at, ttl }) {
  const out = {};
  const ctx = m?.limit?.context, input = m?.limit?.input;
  if (at && ctx > at && !(input > 0 && input <= at)) out.input = at;
  const claude = /claude|anthropic/i.test(`${m?.providerID ?? ''} ${m?.id ?? ''} ${m?.modelID ?? ''}`);
  if (ttl && claude && !m?.settings?.cache?.ttl) out.ttl = ttl;
  return out;
}

export default {
  id: 'mamori.cost',
  async setup(ctx) {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const opts = { at: compactAt(), ttl: cacheTtl(root) };
    if (!opts.at && !opts.ttl) return;
    try {
      await ctx.model.transform((editor) => {
        for (const m of editor.list()) {
          const e = edits(m, opts);
          if (!e.input && !e.ttl) continue;
          try {
            editor.update(m.providerID, m.id, (x) => {
              if (e.input) x.limit = { ...(x.limit || {}), input: e.input };
              if (e.ttl) x.settings = { ...(x.settings || {}), cache: { ...(x.settings?.cache || {}), ttl: e.ttl } };
            });
          } catch { /* one model refused: the others still get it */ }
        }
      });
    } catch { /* no model.transform in this OpenCode: no cost lever, nothing broken */ }
  },
};
