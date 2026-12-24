// Drives the real `grok` binary with no account and no model: an OpenAI-compatible
// server on 127.0.0.1 answers each request with the next scripted tool call. HOME and
// GROK_HOME are temporary, so no personal config is read (~/.claude, ~/.cursor, ~/.grok).
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

const onPath = (bin) => (process.env.PATH || '').split(path.delimiter).map((d) => path.join(d, bin)).find((p) => fs.existsSync(p));

// MAMORI_GROK_BIN=/path/to/grok, else `grok` on PATH; 2.x only; null = live tests skipped.
export function grokBin() {
  const bin = process.env.MAMORI_GROK_BIN || onPath('grok');
  if (!bin) return null;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-grokv-'));
  const v = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: home, GROK_HOME: path.join(home, '.grok') } });
  fs.rmSync(home, { recursive: true, force: true });
  return v.status === 0 && /\b2\.\d+\.\d+/.test(v.stdout) ? bin : null;
}

// The background service grok started for this temporary GROK_HOME, and no other: its pid is in
// the name of a lock file there. It stops by itself after a normal run, not after a killed one.
export function servicePids(gh) {
  let names = [];
  try { names = fs.readdirSync(path.join(gh, 'agent-host')); } catch { return []; }
  return names.map((n) => n.match(/^daemon-(\d+)\./)?.[1]).filter(Boolean).filter((pid) =>
    /grok/.test(spawnSync('ps', ['-o', 'command=', '-p', pid], { encoding: 'utf8' }).stdout || ''));
}
async function stopService(gh) {
  for (let i = 0; i < 25; i++) {
    const pids = servicePids(gh);
    if (!pids.length) break;
    for (const pid of pids) try { process.kill(Number(pid), i < 20 ? 'SIGTERM' : 'SIGKILL'); } catch { /* gone */ }
    await new Promise((ok) => setTimeout(ok, 250));
  }
  // Each GROK_HOME gets its own unpacked copy of Grok's runtime, 360 MB: never left on the disk.
  fs.rmSync(path.join(gh, 'runtime'), { recursive: true, force: true, maxRetries: 3 });
}

// calls: [{ name, input }] played in order by the main session; childCalls: by a subagent
// (its prompt must hold CHILD-TASK). Returns the exit code, stdout, stderr and what the model
// was told after each call (results / childResults).
export async function drive({ bin, repo, home, calls, childCalls = [], args = [], env = {}, timeout = 120000 }) {
  const seen = { main: [], child: [] };
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      if (!/chat\/completions/.test(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"object":"list","data":[{"id":"scripted","object":"model"}]}'); }
      const q = JSON.parse(body);
      const msgs = q.messages || [];
      const child = childCalls.length > 0 && msgs.some((m) => m.role === 'user' && JSON.stringify(m.content).includes('CHILD-TASK'));
      const results = msgs.filter((m) => m.role === 'tool').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
      const next = (q.tools || []).length ? (child ? childCalls : calls)[results.length] : null;
      if ((q.tools || []).length && results.length >= seen[child ? 'child' : 'main'].length) seen[child ? 'child' : 'main'] = results;
      const delta = next
        ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${child ? 'c' : 'm'}${results.length}`, type: 'function', function: { name: next.name, arguments: JSON.stringify(next.input) } }] }
        : { role: 'assistant', content: 'done' };
      const finish = next ? 'tool_calls' : 'stop';
      if (!q.stream) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ id: 'x', object: 'chat.completion', choices: [{ index: 0, message: delta, finish_reason: finish }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })); }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const chunk = (d, f = null) => res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'scripted', choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`);
      chunk(delta); chunk({}, finish); res.end('data: [DONE]\n\n');
    });
  });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  const gh = path.join(home, '.grok');
  fs.mkdirSync(gh, { recursive: true });
  fs.writeFileSync(path.join(gh, 'config.toml'), `[models]\ndefault = "scripted"\n\n[model.scripted]\nmodel = "scripted"\nbase_url = "http://127.0.0.1:${srv.address().port}/v1"\napi_key = "none"\ncontext_window = 200000\n\n[features]\ntelemetry = "off"\nremote_fetch = false\n`);
  const p = spawn(bin, ['-p', 'go', '-m', 'scripted', '--cwd', repo, ...args], {
    cwd: repo, stdio: ['ignore', 'pipe', 'pipe'],
    // Built from nothing: no credential of the person running the tests goes in.
    env: { PATH: process.env.PATH, HOME: home, GROK_HOME: gh, TMPDIR: process.env.TMPDIR || '/tmp', TERM: 'dumb', LANG: 'en_US.UTF-8', GROK_REMOTE_FETCH: '0', ...env },
  });
  let out = '', err = '';
  p.stdout.on('data', (d) => { out += d; });
  p.stderr.on('data', (d) => { err += d; });
  // Bounded whatever happens: Grok's background service can inherit the pipes and keep them
  // open, so 'close' may never come, even once grok itself is gone.
  const code = await new Promise((ok) => {
    const timer = setTimeout(() => { p.kill('SIGKILL'); ok('timeout'); }, timeout);
    p.on('exit', (c) => { clearTimeout(timer); const t = setTimeout(() => ok(c), 3000); p.on('close', () => { clearTimeout(t); ok(c); }); });
  });
  p.stdout.destroy(); p.stderr.destroy();
  await stopService(gh);
  srv.closeAllConnections?.();
  srv.close();
  return { code, out, err, results: seen.main, childResults: seen.child };
}
