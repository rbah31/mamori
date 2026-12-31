// `mamori report` (what the guards stopped) and doctor's live check of the guards (0.5.5).
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// ── the journal ─────────────────────────────────────────────────────────────
// Written by the guards, one line per refusal, in the clone's git folder: `<epoch>\t<agent>\t<rule>`.
// Never the command, never a path; never committed, never sent. Same file for every worktree.
export const JOURNAL = 'mamori-refusals.tsv';
export function journalPath(root) {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--git-common-dir'], { encoding: 'utf8' });
  return r.status === 0 ? path.join(path.resolve(root, r.stdout.trim()), JOURNAL) : null;
}

const OUT = 'Outside the project', LOST = 'Work or history that would be lost', KEYS = 'Keys and credentials',
  HOST = 'The machine itself', RULES = 'The rules and the guards', ZONE = 'Clusters in your zones',
  WAIT = 'Waiting that burns tokens', UNREAD = 'Commands that could not be read', ASK = 'Put to you first';
export const RULES_BY_ID = {
  'write-outside': [OUT, 'a file written outside the project'],
  'delete-outside': [OUT, 'files deleted or moved away outside the project'],
  'system-path': [OUT, 'a write to a system path or a shell profile'],
  'force-push': [LOST, 'a forced push that rewrites the remote history'],
  'lost-work': [LOST, 'a git command that erases uncommitted work'],
  'branch-delete': [LOST, 'a branch force-deleted with its unmerged commits'],
  'whole-project': [LOST, 'the whole project or its git history deleted'],
  'private-key': [KEYS, 'a private key or cloud credentials shown or copied'],
  machine: [HOST, 'a command that harms the machine'],
  settings: [RULES, "the agent's own settings changed"],
  contract: [RULES, 'the contract changed (AGENTS.md…)'],
  guards: [RULES, 'a guard changed'],
  install: [RULES, "mamori's install deleted or moved"],
  'human-files': [RULES, 'a file only you edit changed'],
  wiring: [RULES, 'the wiring of the guards changed'],
  'mamori-cli': [RULES, "a mamori command that is yours to run"],
  'git-hooks': [RULES, 'code that git runs at your next commit'],
  wiki: [RULES, 'the wiki written outside a review'],
  zone: [ZONE, 'a change to a cluster in a no-change zone'],
  'zone-unread': [ZONE, 'a cluster change that could not be checked'],
  wait: [WAIT, 'a long sleep or a repeated status check'],
  'delete-unread': [UNREAD, 'a forced delete whose targets could not be read'],
  unread: [UNREAD, 'a command the guard could not read'],
  'ask-merge': [ASK, 'a merge'],
  'ask-browser': [ASK, 'a browser action on production'],
  'ask-zone': [ASK, 'a change to a cluster'],
};

export function readJournal(file) {
  let text = '';
  try { if (!fs.lstatSync(file).isFile()) return null; text = fs.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? [] : null; }
  const out = [];
  for (const l of text.split('\n')) {
    const m = l.match(/^(\d{9,11})\t([a-z]{1,12})\t([a-z-]{1,24})$/); // nothing else is printed back
    if (!m || !RULES_BY_ID[m[3]]) continue;
    const e = { t: +m[1], agent: m[2], rule: m[3] };
    const p = out.at(-1);
    // Several guards judge the same call at once: two refusals of one call count once.
    if (p && e.t - p.t <= 1 && p.agent === e.agent && p.rule !== e.rule) {
      if (RULES_BY_ID[p.rule][0] === ASK) p.rule = e.rule; // asked by one, refused by the other: refused
      continue;
    }
    out.push(e);
  }
  return out;
}

export function reportLines(entries, c, { last = 5 } = {}) {
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const day = (t) => new Date(t * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const when = (t) => new Date(t * 1000).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }).replace(',', '');
  if (!entries.length) return ['  Nothing stopped yet. The guards write a line here the first time they refuse something.'];
  const asked = entries.filter((e) => RULES_BY_ID[e.rule][0] === ASK).length;
  const stopped = entries.length - asked;
  const by = new Map();
  for (const e of entries) { const k = RULES_BY_ID[e.rule][0]; by.set(k, (by.get(k) || 0) + 1); }
  const w = String(entries.length).length;
  return [
    `  ${c.bold(`${plural(stopped, 'action')} stopped`)}${asked ? `, ${asked} put to you first` : ''} since ${day(entries[0].t)}`, '',
    ...[...by].sort((a, b) => (a[0] === ASK) - (b[0] === ASK) || b[1] - a[1]).map(([k, n]) => `  ${String(n).padStart(w)}  ${k}`), '',
    `  ${c.bold('Latest')}`,
    ...entries.slice(-last).reverse().map((e) => `  ${c.dim(`${when(e.t)}  ${e.agent.padEnd(8)}`)}  ${RULES_BY_ID[e.rule][1]}`),
  ];
}

// ── doctor tries the guards ─────────────────────────────────────────────────
// Each guard gets one harmless-to-ask, forbidden-to-run call, through the very command the agent's settings
// hold, on a copy in a temporary project: nothing is executed there but the guard, nothing is journaled.
const PROBES = {
  bash: ['Bash', { command: 'git push --force origin main' }, /force-push/],
  write: ['Write', { file_path: '/etc/mamori-doctor', content: 'x' }, /sensitive location/],
  wait: ['Bash', { command: 'sleep 600' }, /wait guard/],
  zone: ['Bash', { command: 'kubectl --context mamori-doctor delete pod x' }, /zone guard/],
  merge: ['Bash', { command: 'gh pr merge 1' }, /merge requested/],
  browser: ['mcp__chrome__navigate', { url: 'https://mamori-doctor.example/' }, /production domain/],
};
const PROJECT = {
  'AGENTS.md': '# doctor\n\n## Zones\n\n- Critical, human review: `infra/`\n- Production: https://mamori-doctor.example\n',
  '.mamori/zones.toml': '[kubernetes]\ndeny = ["mamori-doctor"]\n',
};

function ask(command, event, { cwd, env, timeout = 4000 }) {
  return new Promise((resolve) => {
    let out = '', done = false;
    const end = (r) => { if (!done) { done = true; clearTimeout(t); resolve(r); } };
    const p = Array.isArray(command) ? spawn(command[0], command.slice(1), { cwd, env }) : spawn('sh', ['-c', command], { cwd, env });
    const t = setTimeout(() => { p.kill('SIGKILL'); end({ code: null, out: '' }); }, timeout);
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('error', () => end({ code: null, out })); p.on('close', (code) => end({ code, out }));
    p.stdin.on('error', () => {}); p.stdin.end(JSON.stringify(event));
  });
}

// files: the guard files of this install that are mamori's own, byte for byte: doctor runs nothing else.
// commandOf(guard, tool): the command wired for it, or null. Resolves [{guard, ok, why}].
export async function tryGuards({ root, harness, guards, files, commandOf }) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-doctor-')));
  try {
    fs.mkdirSync(path.join(tmp, '.git')); // an empty one: the guards stop there, and journal nothing
    for (const [f, text] of Object.entries(PROJECT)) { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), text); }
    for (const f of files) { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.copyFileSync(path.join(root, f), path.join(tmp, f)); }
    const env = { ...process.env, CLAUDE_PROJECT_DIR: tmp, TMPDIR: tmp, GIT_CEILING_DIRECTORIES: path.dirname(tmp) };
    for (const k of ['GROK_SESSION_ID', 'GROK_WORKSPACE_ROOT', 'MAMORI_HARNESS', 'GIT_DIR', 'GIT_WORK_TREE', 'CLAUDE_PLUGIN_ROOT']) delete env[k];
    return await Promise.all(guards.filter((g) => PROBES[g]).map(async (guard) => {
      const [tool, input, says] = PROBES[guard];
      let command, event = { hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, cwd: tmp, session_id: 'mamori-doctor' };
      if (harness === 'opencode') {
        const names = { Bash: 'shell', Write: 'write' };
        const code = 'import(process.argv[1]).then(async(m)=>{let s="";for await(const d of process.stdin)s+=d;const e=JSON.parse(s);const r=await m.decide(e.tool,e.input,{root:e.root,hooksDir:e.hooks,guards:[e.guard]});console.log(r.message||"");process.exit(r.effect==="allow"?0:2)})';
        command = [process.execPath, '--input-type=module', '-e', code, path.join(tmp, '.opencode/mamori/guard-core.mjs')];
        event = { tool: names[tool], input: tool === 'Write' ? { path: input.file_path, content: 'x' } : input, root: tmp, hooks: path.join(tmp, '.opencode/mamori/hooks'), guard };
      } else command = commandOf(guard, tool);
      if (!command) return { guard, ok: null };
      if (guard === 'wait' && process.env.MAMORI_WAIT_GUARD === '0') return { guard, ok: null, why: 'turned off by MAMORI_WAIT_GUARD=0 in this shell' };
      const r = await ask(command, event, { cwd: tmp, env });
      if (says.test(r.out)) return { guard, ok: true };
      return { guard, ok: false, why: r.code === null ? 'it did not answer' : r.out.trim() ? r.out.trim().split('\n').at(-1).slice(0, 160) : 'it said nothing and let the call through' };
    }));
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// ── hooks of any tool whose program is gone ─────────────────────────────────
// Claude Code then shows "hook failed" at every matching call. Only plain commands are read.
const SHELL_WORDS = new Set(['.', 'pushd', 'popd', 'if', 'for', 'while', 'case', 'test', 'true', 'false', 'echo', 'printf', 'cd', 'exit', 'export', 'set', 'eval', 'exec', 'command', 'source', 'read', 'function', 'type', 'trap', 'wait', 'umask', 'unset', 'local', 'return', 'time', 'until', 'select', 'let', 'shift', 'ulimit', 'builtin', 'declare', 'alias']);
export function deadHook(command, { root, has, home = os.homedir() }) {
  if (typeof command !== 'string') return null;
  const words = (command.split(/[;&|\n]/)[0].match(/[A-Za-z_]\w*="[^"]*"|"[^"]*"|\S+/g) || [])
    .map((w) => w.replace(/^"|"$/g, '').replace(/^~(?=\/)/, home).replace(/\$\{?HOME\}?/g, home).replace(/\$\{?CLAUDE_PROJECT_DIR\}?"?/g, root));
  while (/^[A-Za-z_]\w*=/.test(words[0] || '')) words.shift();
  const w = words[0] || '';
  if (!w || /[$`'"(){}[\]!*?\\<>]/.test(w) || SHELL_WORDS.has(w)) return null;
  if (path.isAbsolute(w)) { if (!fs.existsSync(w)) return w; } else if (/^[\w.+-]+$/.test(w)) { if (!has(w)) return w; } else return null;
  if (/^(python3?|node|bash|sh|zsh|ruby)$/.test(path.basename(w))) {
    const s = words.slice(1).find((x) => !x.startsWith('-'));
    if (s && path.isAbsolute(s) && !/[$`*?]/.test(s) && !words.slice(1, words.indexOf(s)).some((x) => /^-[a-zA-Z]*[cem]$/.test(x)) && !fs.existsSync(s)) return s;
  }
  return null;
}
