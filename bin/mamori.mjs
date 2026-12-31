#!/usr/bin/env node
// mamori — a protective layer for your coding agents.
// Zero dependencies. Node >= 18. Everything it installs is markdown + hooks
// you can read in one screen; the CLI only runs at install/check time.

import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { deadHook, journalPath, readJournal, reportLines, tryGuards } from './report.mjs';

const CLI_VERSION = '0.5.5';
const NPM_NAME = '@rbah31/mamori'; // the package; the command stays `mamori`
// How the human runs mamori again (UX test 2026-12-01): after `npx …` there is no
// `mamori` command, so every hint the CLI prints repeats the exact npx form.
function selfCommand() {
  const bin = (() => { try { return fs.realpathSync(process.argv[1] || ''); } catch { return process.argv[1] || ''; } })();
  const m = bin.match(/^(.*[\\/]_npx[\\/][^\\/]+)[\\/]/);
  if (!m) return 'mamori';
  try {
    const pj = JSON.parse(fs.readFileSync(path.join(m[1], 'package.json'), 'utf8'));
    let spec = pj._npx?.packages?.[0];
    // npm 10 (Node 22's default) records no `_npx` field, only the dependency:
    // `file:<path relative to the npx dir>` for an archive, the git spec otherwise.
    // Without this, the hint fell back to the registry's package, not the one that
    // ran (CI on Node 22, 2026-11-30).
    if (typeof spec !== 'string' || !spec) {
      const dep = pj.dependencies?.[NPM_NAME] ?? pj.dependencies?.mamori;
      if (typeof dep === 'string' && dep.startsWith('file:')) spec = path.resolve(m[1], dep.slice(5));
      else if (typeof dep === 'string' && /^(github:|git\+|git:|https?:)/.test(dep)) spec = dep;
    }
    if (typeof spec !== 'string' || !spec) return `npx -y ${NPM_NAME}`;
    // A relative archive path (`--package=./x.tgz`) only works from where it was
    // typed: printed absolute (review of cb95d00). This process runs where npx ran.
    if (/^\.{1,2}[\\/]/.test(spec)) spec = path.resolve(spec);
    const home = os.homedir();
    // $HOME, not ~: a shell does not expand ~ after --package= (zsh, bash).
    const inHome = home && spec.startsWith(home + path.sep);
    const rest = inHome ? spec.slice(home.length) : spec;
    // No `#` unquoted: zsh with extendedglob reads it as a pattern (review of cb95d00).
    const plainWord = /^[\w@:/.+=-]+$/.test(rest);
    const q = inHome
      ? (plainWord ? '$HOME' + rest : `"$HOME${rest.replace(/["\\$`]/g, '\\$&')}"`)
      : (plainWord ? rest : `'${rest.replace(/'/g, "'\\''")}'`);
    return /\.tgz$/.test(spec) ? `npx -y --package=${q} mamori` : `npx -y ${q}`;
  } catch { return `npx -y ${NPM_NAME}`; }
}
const ME = selfCommand();
// --dir is repeated in every printed hint, or the hint targets the wrong repo
// (review of cb95d00). Set once the options are parsed.
let DIR_HINT = '';
// init run without a terminal where nothing is installed: an agent asked to install.
let AGENT_INIT = false;
// The directories init created for a --dir that did not exist: taken back when init stops
// before installing (review of 61fec0b: an unknown harness left them, "nothing was done").
let CREATED_DIR = null;
function undoCreatedDir() {
  if (!CREATED_DIR) return;
  const { top, root } = CREATED_DIR;
  for (let d = root; ; d = path.dirname(d)) {
    try { fs.rmdirSync(d); } catch { return; } // not empty: something was written, it stays
    if (d === top || path.dirname(d) === d) break;
  }
}
const MC = (sub) => `${ME} ${sub}${DIR_HINT}`;
// ` --dir <d>` as a hint prints it: $HOME kept symbolic (a hint may land in a file,
// SETUP-AGENT.md: no personal path in it), quoted when needed.
function dirHint(dir) {
  const d = path.resolve(dir), home = os.homedir();
  if (home && (d === home || d.startsWith(home + path.sep))) {
    const r = d.slice(home.length);
    return ` --dir ${/^[\w@:/.+=-]*$/.test(r) ? '$HOME' + r : `"$HOME${r.replace(/["\\$`]/g, '\\$&')}"`}`;
  }
  return ` --dir ${/^[\w@:/.+=-]+$/.test(d) ? d : `'${d.replace(/'/g, "'\\''")}'`}`;
}
const TPL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'templates');
const STATE_FILE = '.mamori.json';
const STATE_DIR = '.mamori';
const NEW = '.mamori-new'; // suffix of a proposal written next to a file mamori will not overwrite
// Former name (aly, up to 0.3.x). update, doctor and remove recognise an
// install made under it; update renames its state in place.
const OLD_STATE_FILE = '.aly.json';
const OLD_STATE_DIR = '.aly';
const OLD_NEW = '.aly-new';
const HARNESSES = ['claude', 'codex', 'opencode', 'grok'];
const MODULES = ['delivery', 'memory'];
// Modules mamori no longer offers (superpowers, retired in 0.5): dropped from an install's state on load, with a notice.
const RETIRED_MODULES = {
  superpowers: 'superpowers retired from mamori (0.5): measured on Sonnet 5.5 and Opus 5.5 (campaign sp7, 2026-10-18), no gain and no regression on 9 cases for a median +22 % cost. mamori never installed the plugin itself: /plugin uninstall superpowers if you no longer want it.',
};
const DEFAULT_MODULES = ['delivery', 'memory'];

// Profiles. A profile is a promise of cost: what you pay in tokens and
// what you get. light = guards + doctor + LIMITS + the short contract, no
// skills, no modules; full = the whole contract + core skills + modules (the
// default before light became the default, and what every install made before profiles is); custom = piece
// by piece. The selection is recorded in .mamori.json; update, doctor, add and
// remove follow it, `mamori profile` moves an install from one to another.
// A new install defaults to light since 2026-11-16: light keeps the measured
// gains of full on Sonnet and Opus for 9-13 % of its overhead.
const PROFILES = ['light', 'full', 'custom'];
const CONTRACTS = { full: 'AGENTS.md', short: 'AGENTS.short.md' }; // 'none' = no contract written
const OVERLAYS = { full: 'harness/claude/CLAUDE.md', short: 'harness/claude/CLAUDE.short.md' };
// Claude Code guards a custom install can leave out, one by one.
const GUARDS = {
  bash: ['guard_bash.py', 'force-push, rm and shell writes outside the repo, settings by hand only'],
  write: ['guard_write.py', 'Write/Edit/notebook edits outside the repo, settings by hand only, wiki/ written only during a review'],
  browser: ['guard_browser.py', 'browser actions on production domains (Zones) ask first'],
  merge: ['guard_merge.py', 'a merge asks first when Zones declares a human-review zone'],
  'session-age': ['session_age.py', 'reminder when a session gets long'],
  'warn-ignored': ['warn_ignored.py', 'notice when the work touches a gitignored file'],
  wait: ['guard_wait.py', 'refuses long sleeps and repeated status polls (cost layer): wait in .mamori/bin/wait.sh'],
  zone: ['guard_zone.py', 'cluster zones (opt-in, off until a zones file exists): a change to a deny zone is refused, an ask zone asks'],
};
const WAIT_SH = '.mamori/bin/wait.sh';
const GUARD_NAMES = Object.keys(GUARDS);
// OpenCode 2 runs the same scripts through mamori's plugin: the guards
// that have an OpenCode tool to watch. browser, session-age and warn-ignored
// have no equivalent there (LIMITS.md).
const OPENCODE_GUARDS = ['bash', 'write', 'merge', 'wait', 'zone'];
const OPENCODE_COST = '.opencode/plugins/mamori-cost.js';
const OPENCODE_LOCAL = '.opencode/mamori/local.json';
// Grok Build runs them through one hook of mamori's, .grok/mamori/hook.py: the terminal
// from .grok/hooks/, the desktop app (ex-Cursor) from .cursor/hooks.json. session-age has
// no way to reach the model there (LIMITS.md).
const GROK_GUARDS = ['bash', 'write', 'browser', 'merge', 'warn-ignored', 'wait', 'zone'];
const GROK_HOOK = '.grok/mamori/hook.py';
const GROK_RUN = `python3 -I ${GROK_HOOK}`;
const GROK_WIRING = '.grok/hooks/mamori.json';
const GROK_DESKTOP = '.cursor/hooks.json';
const guardsOf = (harness) => ({ claude: GUARD_NAMES, opencode: OPENCODE_GUARDS, grok: GROK_GUARDS })[harness] || [];
const OPENCODE_PLUGIN = '.opencode/plugins/mamori-guard.js';
// The files that guard the agent (hooks, their wiring, the OpenCode guard core and
// plugin): doctor --strict fails on any drift of theirs (review of 07c4a83).
const isGuardFile = (dest) => /^\.claude\/hooks\/|^\.codex\/(hooks\/|hooks\.json$)|^\.opencode\/(mamori\/(?!local\.json$)|plugins?\/mamori)|^\.grok\/(mamori\/|hooks\/mamori\.json$)/.test(dest);
const OPENCODE_HOOKS = '.opencode/mamori/hooks';
const OPENCODE_ASK = 'mamori_review';

function profileSelection(profile, modules) {
  if (profile === 'light') return { profile, contract: 'short', skills: false, modules: [], guardsOff: [] };
  return { profile, contract: 'full', skills: true, modules: modules ?? [...DEFAULT_MODULES], guardsOff: [] };
}
const FULL_SEL = profileSelection('full', MODULES); // every piece: the set of paths any selection can install
// The selection part of a state, with the defaults of an install made before profiles (= full).
const selOf = (st) => ({
  profile: PROFILES.includes(st.profile) ? st.profile : 'full',
  contract: st.contract === 'none' || CONTRACTS[st.contract] ? st.contract : 'full',
  skills: st.skills !== false,
  modules: [...(st.modules || [])],
  guardsOff: [...(st.guardsOff || [])],
  ...(st.workspace ? { workspace: true } : {}),
});
const sameSel = (a, b) => JSON.stringify(selOf(a)) === JSON.stringify(selOf(b));

const c = {
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

// ---------------------------------------------------------------------------
// File plans. Each entry: [template-relative source, project-relative dest,
// ownership]. Ownership drives doctor/update: 'mamori' files are drift-checked
// and refreshed by `update`; 'user' files are meant to be edited after
// install (existence and slot-fill are checked, `update` only offers a
// .mamori-new when the template changed).
// ---------------------------------------------------------------------------

const CORE_SKILLS = ['transport-cross-check', 'bidirectional-rampart', 'coherence-cross-audit', 'code-review', 'handoff', 'resume'];
const DELIVERY_SKILLS = ['spec', 'gate', 'ship', 'repo-audit', 'debug', 'incident'];
const MEMORY_SKILLS = ['journal', 'wiki-bootstrap', 'wiki-review', 'learn'];

const skillRootOf = (harness) => (harness === 'claude' ? '.claude/skills' : '.agents/skills');

function corePlan(harness, sel) {
  const sr = skillRootOf(harness);
  const plan = [];
  if (sel.contract !== 'none') plan.push([CONTRACTS[sel.contract], 'AGENTS.md', 'user']);
  if (sel.skills) {
    plan.push(['memory/session-state.md', 'briefs/session-state.md', 'user']);
    for (const s of CORE_SKILLS) plan.push([`skills/${s}/SKILL.md`, `${sr}/${s}/SKILL.md`, 'mamori']);
  }
  if (sel.skills || sel.modules.length) plan.push(['skills/CREDITS.md', `${sr}/CREDITS.md`, 'mamori']);
  if (harness === 'claude') {
    if (sel.contract !== 'none') plan.push([OVERLAYS[sel.contract], '.claude/CLAUDE.md', 'user']);
    plan.push(['harness/claude/settings.json', '.claude/settings.json', 'user']);
    for (const g of GUARD_NAMES) {
      if (sel.guardsOff.includes(g)) continue;
      const h = GUARDS[g][0];
      plan.push([`harness/claude/hooks/${h}`, `.claude/hooks/${h}`, 'mamori']);
    }
    // A product folder: a session started inside one of its repos loads the folder's contract through this.
    if (sel.workspace) plan.push(['harness/claude/hooks/load_contract.py', '.claude/hooks/load_contract.py', 'mamori']);
    if (!sel.guardsOff.includes('wait')) plan.push(['bin/wait.sh', WAIT_SH, 'mamori']);
    plan.push(['harness/claude/LIMITS.md', '.mamori/LIMITS.md', 'mamori']);
  }
  if (harness === 'codex') {
    plan.push(['harness/codex/config.toml', '.codex/config.toml', 'user']);
    plan.push(['harness/codex/hooks.json', '.codex/hooks.json', 'mamori']);
    for (const h of ['guard-bash.sh', 'guard-wait.sh', 'bound-output.sh', 'session-age.sh'])
      plan.push([`harness/codex/hooks/${h}`, `.codex/hooks/${h}`, 'mamori']);
    // Wait guard (0.5): the Claude Code script, run by guard-wait.sh.
    plan.push(['harness/claude/hooks/guard_wait.py', '.codex/hooks/guard_wait.py', 'mamori']);
    // Shell guard (0.5.2): guard-bash.sh runs the Claude Code guard too, same rules on both harnesses.
    plan.push(['harness/claude/hooks/guard_bash.py', '.codex/hooks/guard_bash.py', 'mamori']);
    plan.push(['bin/wait.sh', WAIT_SH, 'mamori']);
    plan.push(['harness/codex/LIMITS.md', '.mamori/LIMITS.md', 'mamori']);
  }
  if (harness === 'opencode') {
    const on = OPENCODE_GUARDS.filter((g) => !sel.guardsOff.includes(g));
    if (on.length) {
      plan.push(['harness/opencode/mamori-guard.js', OPENCODE_PLUGIN, 'mamori']);
      plan.push(['harness/opencode/guard-core.mjs', '.opencode/mamori/guard-core.mjs', 'mamori']);
      for (const g of on) plan.push([`harness/claude/hooks/${GUARDS[g][0]}`, `${OPENCODE_HOOKS}/${GUARDS[g][0]}`, 'mamori']);
    }
    // Cost layer (0.5): bounded tool output (opencode.json), early compaction
    // and the cache duration (mamori-cost.js), whatever guards are left out.
    plan.push(['harness/opencode/opencode.json', 'opencode.json', 'user']);
    plan.push(['harness/opencode/mamori-cost.js', OPENCODE_COST, 'mamori']);
    if (on.includes('wait')) plan.push(['bin/wait.sh', WAIT_SH, 'mamori']);
    plan.push(['harness/opencode/LIMITS.md', '.mamori/LIMITS.md', 'mamori']);
  }
  if (harness === 'grok') {
    const on = GROK_GUARDS.filter((g) => !sel.guardsOff.includes(g));
    if (on.length) {
      plan.push(['harness/grok/hook.py', GROK_HOOK, 'mamori']);
      for (const g of on) plan.push([`harness/claude/hooks/${GUARDS[g][0]}`, `.grok/mamori/hooks/${GUARDS[g][0]}`, 'mamori']);
      plan.push(['harness/grok/hooks.json', GROK_WIRING, 'mamori']);
      plan.push(['harness/grok/cursor-hooks.json', GROK_DESKTOP, 'user']);
    }
    plan.push(['harness/grok/config.toml', '.grok/config.toml', 'user']);
    if (on.includes('wait')) plan.push(['bin/wait.sh', WAIT_SH, 'mamori']);
    plan.push(['harness/grok/LIMITS.md', '.mamori/LIMITS.md', 'mamori']);
  }
  return plan;
}

function deliveryPlan(harness) {
  const sr = skillRootOf(harness);
  return DELIVERY_SKILLS.map((s) => [`delivery/skills/${s}/SKILL.md`, `${sr}/${s}/SKILL.md`, 'mamori']);
}

function memoryPlan(harness) {
  const sr = skillRootOf(harness);
  return [
    ['memory/wiki/README.md', 'wiki/README.md', 'user'],
    ...MEMORY_SKILLS.map((s) => [`memory/skills/${s}/SKILL.md`, `${sr}/${s}/SKILL.md`, 'mamori']),
    ['memory/README.md', `${sr}/MEMORY-PATTERN.md`, 'mamori'],
  ];
}

function modulePlan(mod, harness) {
  if (mod === 'delivery') return deliveryPlan(harness);
  if (mod === 'memory') return memoryPlan(harness);
  return [];
}

// Everything a selection installs (sel: a state or a profileSelection()).
const fullPlan = (harness, sel) => {
  const s = selOf(sel);
  return [...corePlan(harness, s), ...s.modules.flatMap((m) => modulePlan(m, harness))];
};

// Every path any version ever installed (under the name aly too). update/remove
// only delete paths in this set: a tampered .mamori.json must not turn mamori
// into `rm` on the repo.
const LEGACY_01 = (() => {
  const out = ['.aly/codex/config.toml', '.aly/codex/guard-bash.sh', '.aly/codex/LIMITS.md', '.aly/opencode/LIMITS.md'];
  for (const sr of ['.claude/skills', 'agent/skills']) {
    for (const s of ['transport-cross-check', 'bidirectional-rampart', 'coherence-cross-audit', 'code-review', 'journal', 'wiki-bootstrap'])
      out.push(`${sr}/${s}/SKILL.md`);
    out.push(`${sr}/CREDITS.md`, `${sr}/TRIAGE.md`, `${sr}/MEMORY-PATTERN.md`);
  }
  return out;
})();
const PLANNED_DESTS = [...new Set(HARNESSES.flatMap((h) => fullPlan(h, { ...FULL_SEL, workspace: true }).map(([, d]) => d)))];
// Under the former name, today's .mamori/<x> was installed as .aly/<x>.
const OLD_NAME_DESTS = PLANNED_DESTS.filter((d) => d.startsWith(STATE_DIR + '/')).map((d) => OLD_STATE_DIR + d.slice(STATE_DIR.length));
const KNOWN_DESTS = new Set([...PLANNED_DESTS, ...OLD_NAME_DESTS, ...LEGACY_01]);

// 0.1 appended this block to AGENTS.md on codex/opencode installs; its paths
// no longer exist after update. Removed verbatim (it is mamori's text).
const LEGACY_SKILL_INDEX = `
## Skills

Before a review, a fan-out composition, or acting on a surprising tool
output, read and apply the matching file:
- agent/skills/code-review/SKILL.md — before merging any diff
- agent/skills/coherence-cross-audit/SKILL.md — before composing parallel subtask results
- agent/skills/transport-cross-check/SKILL.md — before trusting a load-bearing single tool output
- agent/skills/bidirectional-rampart/SKILL.md — when a human report contradicts your evidence
`;

// Seed files: mamori writes a starting template once; from then on they are the
// project's own content (state photo, wiki index). update never proposes a
// newer template for them — only a missing one is restored.
const SEED_FILES = new Set(['briefs/session-state.md', 'wiki/README.md']);

// Skills the human retired (mamori retire): never reinstalled, never reported missing.
const isRetired = (state, dest) => (state.retired || []).some((r) => dest.split('/').slice(-2, -1)[0] === r && dest.endsWith('/SKILL.md'));

// Contract sections that only make sense with a module: removed from the
// freshly written template when the module is absent (a contract must not
// claim a wiki that doesn't exist). Never applied to an existing user file.
function stripSection(text, heading) {
  const re = new RegExp(`\\n## ${heading}\\n[\\s\\S]*?(?=\\n## |$)`);
  return text.replace(re, '\n');
}

function renderTemplate(src, sel) {
  return Buffer.from(renderText(src, fs.readFileSync(path.join(TPL, src), 'utf8'), sel));
}

// era '0.2' renders as 0.2.x did (no wiki-clause strip): findBase needs it
// to recognise a template an older CLI wrote. sel: the selection (modules,
// guardsOff) the file is rendered for.
function renderText(src, text, sel, era = 'current') {
  const { modules, guardsOff } = selOf(sel);
  if (!modules.includes('memory')) {
    if (src === 'AGENTS.md') text = stripSection(text, 'Knowledge');
    if (src === 'harness/claude/CLAUDE.md') {
      text = stripSection(text, 'At session start');
      if (era === 'current') text = text.replace(/, reflex writes to `wiki\/` are refused\s+outside `wiki-review`,/, ',');
    }
  }
  if (src === 'harness/claude/settings.json' && guardsOff.length) text = unwireGuards(text, guardsOff);
  if (src === 'harness/opencode/mamori-guard.js')
    text = text.replace(/^const GUARDS = .*$/m, `const GUARDS = ${JSON.stringify(OPENCODE_GUARDS.filter((g) => !guardsOff.includes(g)))};`);
  if (src === 'harness/grok/hook.py')
    text = text.replace(/^GUARDS = .*$/m, `GUARDS = [${GROK_GUARDS.filter((g) => !guardsOff.includes(g)).map((g) => `"${g}"`).join(', ')}]`);
  return text;
}

// settings.json without the hook commands of the guards a custom install left
// out (a command wired to a script that is not installed blocks every call).
function unwireGuards(text, guardsOff) {
  let S;
  try { S = JSON.parse(text); } catch { return text; }
  const off = guardsOff.map((g) => GUARDS[g]?.[0]).filter(Boolean);
  for (const [ev, groups] of Object.entries(S.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) if (Array.isArray(g?.hooks)) g.hooks = g.hooks.filter((h) => !off.some((f) => String(h?.command).includes(`/${f}`)));
    S.hooks[ev] = groups.filter((g) => !Array.isArray(g?.hooks) || g.hooks.length);
    if (!S.hooks[ev].length) delete S.hooks[ev];
  }
  return JSON.stringify(S, null, 2) + '\n';
}

const TRUST_GATE_NOTE = `
${c.bold('trust-gate:')} mamori only installs its own audited skills. Before adding
  third-party skills, scan them — the dominant attack is a natural-language
  injection inside SKILL.md, not code. Pointers: claude-skill-antivirus,
  slowmist skill-security-audit, mcp-scan.`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const sha = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16);
// On PATH, without running it (UX test 2026-12-01: `opencode --version` created
// OpenCode's directories in the HOME of someone who only ran doctor).
const has = (bin) => (process.env.PATH || '').split(path.delimiter).some((d) => {
  if (!d) return false;
  for (const ext of process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : ['']) {
    try { fs.accessSync(path.join(d, bin + ext), fs.constants.X_OK); if (fs.statSync(path.join(d, bin + ext)).isFile()) return true; } catch { /* next */ }
  }
  return false;
});

// The state file in use: .mamori.json, else the former .aly.json, else null.
const stateFileOf = (root) => [STATE_FILE, OLD_STATE_FILE].find((f) => fs.existsSync(path.join(root, f))) ?? null;

function loadState(root, { readOnly = false } = {}) {
  const f = stateFileOf(root);
  if (!f) return null;
  try {
    const st = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
    // Files the CLI owns were recorded as owner "aly" under the former name.
    if (Array.isArray(st.files)) for (const x of st.files) if (x && x.owner === 'aly') x.owner = 'mamori';
    // beta.7 copied a personal settings.local.json (tokens included) into this committed
    // file: move that text to the clone's git dir and drop it from the state.
    if (st.cacheFile && typeof st.cacheFile.before === 'string') {
      // doctor only reads (review of d7fb2f9: it wrote into .git/mamori/ here).
      if (!readOnly && typeof st.cacheFile.dest === 'string' && keepBefore(root, st.cacheFile.dest, st.cacheFile.before)) st.cacheFile.beforeKept = true;
      delete st.cacheFile.before;
      st.__legacyBefore = true;
    }
    // 0.1.x called the opt-in method layer "build".
    const mods = (st.modules || []).map((m) => (m === 'build' ? 'superpowers' : m));
    const dropped = mods.filter((m) => RETIRED_MODULES[m]);
    st.modules = mods.filter((m) => !RETIRED_MODULES[m]);
    st.retired = Array.isArray(st.retired) ? st.retired.filter((r) => typeof r === 'string') : [];
    // Profiles: an install made before them is full; unknown values fall back to it.
    const sel = selOf(st);
    sel.guardsOff = sel.guardsOff.filter((g) => GUARD_NAMES.includes(g));
    // key order of the file: version, harness, the selection, then the rest
    const out = { version: st.version, harness: st.harness, ...sel, ...st, ...sel };
    Object.defineProperty(out, 'droppedModules', { value: dropped, enumerable: false }); // never saved
    const legacy = !!out.__legacyBefore; delete out.__legacyBefore;
    Object.defineProperty(out, 'legacyBefore', { value: legacy, enumerable: false }); // never saved
    return out;
  } catch { return null; }
}

// Always written under the current name; a former .aly.json goes with it
// (callers that load an old install migrate it first: migrateOldName).
function saveState(root, state) {
  fs.writeFileSync(path.join(root, STATE_FILE), JSON.stringify(state, null, 2) + '\n');
  syncExclude(root, state); // writes a block only when there is something to keep out
  const old = path.join(root, OLD_STATE_FILE);
  if (fs.existsSync(old) || isLink(old)) fs.unlinkSync(old);
}

// init --local (beta 2026-11-30): a trial that stays off the team's git. Every
// file mamori wrote (not the ones that were there before) goes in a marked
// block of .git/info/exclude — local to this clone, never committed. state
// null = take the block back. Returns the number of lines written or removed.
// .git/info/exclude is shared by every worktree of a repository (git reads the common
// directory's): each worktree keeps its own marked block, so an init or a remove in a
// linked worktree never touches the main checkout's block (review of abd0e86: it
// emptied it, and a settings.local.json with a token became committable there).
const EXCL_BEGIN = '# >>> mamori (local trial: `mamori remove` takes these lines back)';
const EXCL_END = '# <<< mamori';
// A block is marked by its worktree ([worktree X], none in the main checkout) and by the
// directory of the install inside the checkout ([dir X], `.` at its root): two --local
// trials in one checkout (a monorepo) keep a block each (review of 1e01937). Since beta.13
// every block mamori writes has a [dir] mark; a block without one was written by beta.8 to
// beta.12 and is read with care (legacy). Names are written with `%`, `]` and line breaks
// encoded (review of 1e01937: a worktree named `a]b` made its block unreadable); a name
// beta.10/11 wrote raw is matched as written too (review of 44d8ce9: `a%41b` was read as `aAb`).
const exclName = (s) => s.replace(/[%\]\r\n]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'));
const exclUnname = (s) => s.replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
const exclDir = (prefix) => (prefix || '').replace(/\/+$/, '');
const exclBegin = (wt, dir) => EXCL_BEGIN.replace('# >>> mamori ', `# >>> mamori ${wt ? `[worktree ${exclName(wt)}] ` : ''}[dir ${dir ? exclName(dir) : '.'}] `);
const EXCL_BEGIN_RE = /^# >>> mamori (?:\[worktree ([^\]\n]*)\] )?(?:\[dir ([^\]\n]*)\] )?\(local trial/;
const EXCL_BEGIN_RAW_RE = /^# >>> mamori \[worktree (.+)\] \(local trial/; // beta.10/11 wrote the name raw
// Every mamori block of an exclude file, read line by line: a block runs from its opening
// line to the next `# <<< mamori`. An opening line with no end before the next opening line
// or the end of the file is in `.broken` and never touched (review of 1e01937: an end line
// deleted by hand made the purge take the user's lines up to the next block).
function parseExclude(text) {
  const out = []; out.broken = [];
  let open = null, at = 0, n = 0;
  for (const line of text.split('\n')) {
    const lineEnd = Math.min(at + line.length + 1, text.length);
    n++;
    const m = line.match(EXCL_BEGIN_RE) || line.match(EXCL_BEGIN_RAW_RE);
    if (m) {
      if (open) out.broken.push(open);
      const raw = m[1] || '';
      const dir = m[2] === undefined ? '' : (m[2] === '.' ? '' : exclUnname(m[2]));
      open = { start: at, line: n, wt: exclUnname(raw), wtRaw: raw, dir, marked: m[2] !== undefined, lines: [] };
    } else if (open && line.startsWith(EXCL_END)) {
      open.end = lineEnd; out.push(open); open = null;
    } else if (open && line && !line.startsWith('#')) open.lines.push(line);
    at += line.length + 1;
  }
  if (open) out.broken.push(open);
  return out;
}
const isWt = (b, name) => !!b.wt && (b.wt === name || b.wtRaw === name);
// A path written as an exclude line matches itself only: glob characters escaped
// (review of 3feba1f: "/pkg [a] #1/AGENTS.md" matched nothing, the files showed in git status).
const exclEscape = (s) => s.replace(/[\\[\]*?#!]/g, '\\$&').replace(/ +$/, (m) => m.replace(/ /g, '\\ '));
const exclUnescape = (s) => s.replace(/\\(.)/g, '$1');
function gitExcludePath(root) {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--git-path', 'info/exclude', '--show-prefix', '--git-dir', '--git-common-dir', '--show-toplevel'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const [p, prefix = '', gd = '', cd = '', top = ''] = r.stdout.split('\n');
  const common = cd ? path.resolve(root, cd.trim()) : '';
  // A linked worktree's git dir is <common>/worktrees/<name>: <name> marks its block.
  const rel = gd && common ? path.relative(common, path.resolve(root, gd.trim())) : '';
  const wt = rel && !rel.startsWith('..') ? rel.split(path.sep).join('/') : '';
  return { file: path.resolve(root, p), prefix: prefix.trim(), wt, common, top: top.trim() };
}
// The checkouts of the repository (main first, unless bare).
function checkouts(root) {
  const r = spawnSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const out = [];
  for (const chunk of r.stdout.split('\n\n')) {
    const w = chunk.match(/^worktree (.+)$/m)?.[1];
    if (w && !/^bare$/m.test(chunk)) out.push(w);
  }
  return out;
}
// A linked worktree, as git knows it: 'alive'; 'gone' when its admin directory is removed
// (git worktree remove, prune) — the only state a mamori write purges on its own; 'prunable'
// when the admin directory points to a checkout that is not there (moved with mv, deleted
// with rm -rf, on a disk not mounted): doctor names it, only `remove` where nothing is
// installed takes it back (review of 44d8ce9: a moved worktree's trial became committable).
// A locked worktree is alive, wherever its disk is.
function wtState(common, name) {
  const admin = path.join(common, ...name.split('/'));
  if (!fs.existsSync(admin)) return 'gone';
  if (fs.existsSync(path.join(admin, 'locked'))) return 'alive';
  let gitfile = '';
  try { gitfile = fs.readFileSync(path.join(admin, 'gitdir'), 'utf8').trim(); } catch { return 'alive'; }
  if (!gitfile) return 'alive';
  return fs.existsSync(path.resolve(admin, gitfile)) ? 'alive' : 'prunable';
}
// A block's worktree: both spellings of its name (encoded, raw), the most alive wins.
function blockWtState(common, b) {
  const rank = { alive: 2, prunable: 1, gone: 0 };
  return [...new Set([b.wt, b.wtRaw])].filter(Boolean).map((n) => wtState(common, n)).sort((x, y) => rank[y] - rank[x])[0] || 'gone';
}
function blockWtDir(common, b) {
  for (const n of [b.wtRaw, b.wt]) {
    if (!n || wtState(common, n) !== 'alive') continue;
    try { return path.dirname(path.resolve(path.join(common, ...n.split('/')), fs.readFileSync(path.join(common, ...n.split('/'), 'gitdir'), 'utf8').trim())); } catch { /* next */ }
  }
  return null;
}
// The worktree name of a linked checkout (from its .git file), '' for the main one.
function wtNameOf(co, common) {
  try {
    const m = fs.readFileSync(path.join(co, '.git'), 'utf8').match(/^gitdir: (.+)$/m);
    return m ? path.relative(common, path.resolve(co, m[1].trim())).split(path.sep).join('/') : '';
  } catch { return ''; }
}
// The checkouts whose install still needs an unmarked (legacy) block: a .mamori.json at the
// root or at a prefix of one of its lines, in local trial, with a cache file kept out, or with
// the agent's setup note. A linked worktree whose own marked block is in the file has moved
// on: it does not claim the legacy one.
function legacyOwners(blockLines, cos, blocks = [], common = '') {
  const prefixes = new Set(['']);
  for (const l of blockLines) {
    const parts = exclUnescape(l).replace(/^\//, '').split('/');
    for (let i = 1; i < parts.length; i++) prefixes.add(parts.slice(0, i).join('/'));
  }
  const owners = [];
  for (const co of cos) for (const pre of prefixes) {
    let st = null; try { st = JSON.parse(fs.readFileSync(path.join(co, pre, STATE_FILE), 'utf8')); } catch { continue; }
    if (!(st && (st.local || st.cacheFile?.exclude || fs.existsSync(path.join(co, pre, SETUP_AGENT))))) continue;
    const name = common ? wtNameOf(co, common) : '';
    if (name && blocks.some((x) => isWt(x, name))) break;
    owners.push(co); break;
  }
  return owners;
}
const realOr = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
// The first segment of a path mamori installs (relative to the install's directory).
const INSTALL_HEAD = /^(\.claude|\.codex|\.opencode|\.grok|\.cursor|\.agents|\.mamori|\.aly|AGENTS\.md|CLAUDE\.md|CLAUDE\.local\.md|opencode\.jsonc?)(\.|$)/;
// The directory of the install a block belongs to, inside its checkout: its [dir] mark, or
// for a legacy block, read from its lines — what comes before the first segment mamori
// installs (review of 44d8ce9: a sub-directory's block holding only
// /pkg/.claude/settings.local.json was taken by the root install and the file showed).
function blockDir(b) {
  if (b.marked) return b.dir;
  for (const l of b.lines) {
    const parts = exclUnescape(l).replace(/^\//, '').split('/');
    const i = parts.findIndex((s) => INSTALL_HEAD.test(s));
    if (i >= 0) return parts.slice(0, i).join('/');
  }
  return '';
}
// This install's own blocks: same worktree, same directory. A legacy block in the main
// checkout that another live checkout's install claims is not taken (review of 44d8ce9:
// a remove in main took a block it shared with a worktree's trial): mamori leaves it, and
// it goes once nobody claims it.
function ownBlocks(g, blocks, me, cos) {
  const dir = exclDir(g.prefix);
  return blocks.filter((b) => {
    if ((g.wt ? !isWt(b, g.wt) : !!b.wt) || blockDir(b) !== dir) return false;
    if (g.wt || b.marked) return true;
    return !legacyOwners(b.lines, cos, blocks, g.common).map(realOr).some((o) => o !== me);
  });
}
// Blocks nobody needs any more. `explicit` (doctor, `remove` where nothing is installed)
// includes the blocks of prunable worktrees; a write purges only those of gone worktrees.
// In a linked worktree, a legacy block only this worktree claims is ours to migrate.
function staleOf(g, blocks, me, cos, { explicit = false, own = [] } = {}) {
  return blocks.filter((b) => {
    if (own.includes(b)) return false;
    if (b.wt) {
      if (g.wt && isWt(b, g.wt)) return false;
      const s = blockWtState(g.common, b);
      return s === 'gone' || (explicit && s === 'prunable');
    }
    if (b.marked) return !fs.existsSync(path.join(cos[0] || '', b.dir, STATE_FILE));
    const owners = legacyOwners(b.lines, cos, blocks, g.common).map(realOr);
    return !owners.length || (!explicit && !!g.wt && owners.every((o) => o === me));
  });
}
// What .git/info/exclude becomes for this install (state null = its block taken back):
// stale blocks purged, the install's own blocks replaced. Nothing is written here.
function excludePlan(root, state) {
  const g = gitExcludePath(root);
  if (!g) return null;
  const cur = readOr(g.file);
  const blocks = parseExclude(cur);
  const plan = { g, cur, text: cur, lines: [], drop: [], broken: blocks.broken };
  if (!state && !blocks.length) return plan; // no block: the human's exclude file is left byte for byte
  const me = realOr(g.top || root);
  const cos = blocks.length ? (checkouts(root) || []) : [];
  const own = blocks.length ? ownBlocks(g, blocks, me, cos) : [];
  const drop = new Set([...own, ...(blocks.length ? staleOf(g, blocks, me, cos, { own }) : [])]);
  let lines = [];
  if (state) {
    const files = Array.isArray(state.files) ? state.files : [];
    const own2 = state.local ? files.filter((f) => !f.preexisting).map((f) => f.dest) : [];
    const pre = state.local ? files.filter((f) => f.preexisting).map((f) => f.dest) : [];
    const cache = state.cacheFile?.exclude ? [state.cacheFile.dest] : [];
    // The setup directive holds the command the agent runs back, an absolute path when
    // the archive is outside $HOME (review of d7fb2f9): never committed.
    const agent = fs.existsSync(path.join(root, SETUP_AGENT)) ? [SETUP_AGENT] : [];
    lines = [...(state.local ? [STATE_FILE, ZONES_FILE] : []), ...own2, ...[...own2, ...pre].map((d) => d + NEW), ...pre.map((d) => d + BEFORE), ...cache, ...agent]
      .map((d) => '/' + exclEscape(g.prefix + d));
  }
  plan.lines = lines; plan.drop = [...drop];
  if (!drop.size && !lines.length) return plan;
  let text = '', at = 0;
  for (const b of blocks) { if (!drop.has(b)) continue; text += cur.slice(at, b.start); at = b.end; }
  text += cur.slice(at);
  if (drop.size) { text = text.replace(/\n+$/, '\n'); if (text === '\n') text = ''; }
  if (lines.length) text = `${text}${text && !text.endsWith('\n') ? '\n' : ''}${exclBegin(g.wt, exclDir(g.prefix))}\n${lines.join('\n')}\n${EXCL_END}\n`;
  plan.text = text;
  return plan;
}
const brokenLine = (b) => `.git/info/exclude line ${b.line}: a mamori block with no end line (\`${EXCL_END}\`) — mamori leaves it as it is. Put \`${EXCL_END}\` back after its lines, or delete the block by hand`;
// Written whole or not at all (review of 44d8ce9): a temporary file next to it, then rename —
// only where that changes nothing else (review of 9b403e6): a symbolic link is followed (its
// target is written), a file with other hard links or in a directory mamori cannot write is
// written in place, as before beta.13.
// The exclude found to be a loop of links (excludeUnwritable): chmod cannot help there.
let LINK_LOOP = null;
const writeFix = () => (LINK_LOOP ? `${LINK_LOOP} is a loop of symbolic links, chmod cannot help: point it to a real file, or delete the link (mamori then writes a new file there)` : 'give yourself write access (chmod u+w)');
// Where a chain of links ends (the last hop may not exist yet); null on a loop.
function linkEnd(file) {
  let p = file;
  for (let i = 0; i < 40; i++) {
    let st; try { st = fs.lstatSync(p); } catch { return p; }
    if (!st.isSymbolicLink()) { try { return fs.realpathSync(p); } catch { return p; } }
    p = path.resolve(path.dirname(p), fs.readlinkSync(p));
  }
  return null;
}
function writeExcludeFile(file, text) {
  let target = file;
  // A dangling link (or a chain of them): its target is created, the link stays (review of
  // beta.14: a Node trace).
  if (isLink(file)) target = linkEnd(file) ?? file;
  let st = null; try { st = fs.statSync(target); } catch { /* new */ }
  if (!st) fs.mkdirSync(path.dirname(target), { recursive: true });
  let dirOk = true; try { fs.accessSync(path.dirname(target), fs.constants.W_OK); } catch { dirOk = false; }
  if (!st || st.nlink > 1 || !dirOk || target !== file && !fs.existsSync(target)) { fs.writeFileSync(target, text); return; }
  const tmp = `${target}.mamori-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: st.mode & 0o777 });
  fs.chmodSync(tmp, st.mode & 0o777); // the umask does not decide the mode (review of beta.14: 664 became 644)
  try { fs.renameSync(tmp, target); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* gone */ } throw e; }
}
// Lines written in .git/info/exclude for this install, or the block taken back (state
// null). Stale blocks are purged on every call. Returns the number of lines written, or
// taken back when state is null.
function syncExclude(root, state) {
  const p = excludePlan(root, state);
  if (!p) return 0;
  for (const b of p.broken) console.error(c.yellow(`  ! ${brokenLine(b)}`));
  if (p.text === p.cur) return state ? p.lines.length : 0;
  writeExcludeFile(p.g.file, p.text);
  return state ? p.lines.length : p.drop.reduce((n, b) => n + b.lines.length, 0);
}
// Whether an install (or update) would change .git/info/exclude: checked with its access
// before anything is written (review of 1e01937: a stale block in a read-only exclude made
// init fail after every file was written).
function excludeChanges(root, state) {
  const p = excludePlan(root, state);
  return !!p && p.text !== p.cur;
}
// Blocks no install needs any more, for doctor (read only) and `remove` where nothing is
// installed: gone and prunable worktrees, legacy blocks nobody claims.
function staleExclude(root) {
  const g = gitExcludePath(root);
  if (!g) return [];
  const blocks = parseExclude(readOr(g.file));
  if (!blocks.length) return [];
  const cos = checkouts(root) || [];
  const me = realOr(g.top || root);
  const mine = blocks.filter((b) => (g.wt ? isWt(b, g.wt) : !b.wt) && blockDir(b) === exclDir(g.prefix) && (b.marked || g.wt));
  return staleOf(g, blocks, me, cos, { explicit: true, own: mine });
}
const blockWtStateOf = (root, b) => { const g = b.wt && gitExcludePath(root); return g ? blockWtState(g.common, b) : ''; };
const staleWhy = (root, b) => {
  if (!b.wt) return b.marked ? `${b.dir || '.'}/, no install there` : 'unmarked, from an older trial nobody claims';
  const g = gitExcludePath(root);
  const s = g ? blockWtState(g.common, b) : 'gone';
  const n = b.wt.replace(/^worktrees\//, '');
  return s === 'prunable' ? `worktree ${n}, not where git expects it (moved or deleted): moved, \`git worktree repair <its new path>\`; deleted, \`git worktree prune\`` : `worktree ${n}, gone`;
};
// The same blocks, as `remove` where nothing is installed takes them back.
const removedWhy = (root, b) => {
  if (!b.wt) return staleWhy(root, b);
  const n = b.wt.replace(/^worktrees\//, '');
  return blockWtStateOf(root, b) === 'prunable'
    ? `worktree ${n}, not where git expects it: if it was moved, its trial's files now show in its git status — \`${ME} update\`, run there, hides them again (its .mamori.json is still there: init refuses)`
    : `worktree ${n}, gone`;
};
function purgeStaleExclude(root) {
  const g = gitExcludePath(root);
  if (!g) return 0;
  const cur = readOr(g.file);
  const stale = new Set(staleExclude(root).map((b) => b.start));
  if (!stale.size) return 0;
  let text = '', at = 0;
  for (const b of parseExclude(cur)) { if (!stale.has(b.start)) continue; text += cur.slice(at, b.start); at = b.end; }
  text = (text + cur.slice(at)).replace(/\n+$/, '\n');
  writeExcludeFile(g.file, text === '\n' ? '' : text);
  return stale.size;
}
// Who can take a block back, for a hint: `remove` where its install is (review of 1e01937:
// the hint named the current checkout for another worktree's block).
// A worktree git knows but cannot find: never `remove` first, it would expose a trial only
// moved (review of 9b403e6).
const PRUNABLE_FIX = 'moved? `git worktree repair <its new path>`; deleted? `git worktree prune`, then the next mamori command that writes';
// Locked worktrees whose checkout is absent (a disk not mounted): their block stays, named in info.
function lockedAbsent(root) {
  const g = gitExcludePath(root);
  if (!g) return [];
  return parseExclude(readOr(g.file)).filter((b) => b.wt && [b.wtRaw, b.wt].some((n) => {
    const admin = path.join(g.common, ...n.split('/'));
    if (!fs.existsSync(path.join(admin, 'locked'))) return false;
    try { return !fs.existsSync(path.resolve(admin, fs.readFileSync(path.join(admin, 'gitdir'), 'utf8').trim())); } catch { return false; }
  }));
}
// The path git knows a locked worktree by (`git worktree unlock` needs it), else its name.
const lockedPath = (b, root) => {
  const g = gitExcludePath(root);
  for (const n of [b.wtRaw, b.wt]) {
    if (!n || !g?.common) continue;
    try { return dirHint(path.dirname(path.resolve(path.join(g.common, ...n.split('/')), fs.readFileSync(path.join(g.common, ...n.split('/'), 'gitdir'), 'utf8').trim()))).replace(/^ --dir /, ''); } catch { /* next */ }
  }
  return b.wt.replace(/^worktrees\//, '');
};
const lockedLine = (b, root) => `.git/info/exclude: worktree ${b.wt.replace(/^worktrees\//, '')} is locked and its checkout is absent — mamori keeps its block (${b.lines.length} line(s), it hides these paths here too). Gone for good? \`git worktree unlock ${lockedPath(b, root)}\`, then \`git worktree prune\``;
function blockTaker(root, b) {
  const g = gitExcludePath(root);
  if (!g) return MC('remove');
  if (b.wt && blockWtState(g.common, b) === 'prunable') return PRUNABLE_FIX;
  const co = b.wt ? blockWtDir(g.common, b) : (checkouts(root) || [])[0];
  if (!co) return `the next mamori command that writes (its worktree is gone)`;
  const dir = path.join(co, blockDir(b));
  return realOr(dir) === realOr(root) ? MC('remove') : `${ME} remove${dirHint(dir)}`;
}
// Why a file of a trial shows anyway: a `!pattern` line of a .gitignore (or global excludes)
// re-includes it, and it wins over .git/info/exclude — no mamori command can hide it (review
// of 9b403e6: doctor stayed red and update changed nothing). Map file → "src:line: !pattern".
function negatedBy(root, rels) {
  if (!rels.length) return new Map();
  const r = spawnSync('git', ['-C', root, 'check-ignore', '-v', '--no-index', '--stdin'], { input: rels.join('\n') + '\n', encoding: 'utf8' });
  const out = new Map();
  for (const line of (r.stdout || '').split('\n')) {
    const m = line.match(/^(.*?):(\d+):(!.*)\t(.+)$/);
    if (m) out.set(m[4], `${m[1]}:${m[2]}: ${m[3]}`);
  }
  return out;
}
// The trial's visible files, split: re-included by a `!` line (the cause named) or not hidden
// any more (its block gone: update writes it back).
function trialReport(root, state) {
  const vis = trialVisible(root, state);
  const neg = negatedBy(root, vis);
  return { negated: vis.filter((d) => neg.has(d)).map((d) => `${d} (${neg.get(d)})`), lost: vis.filter((d) => !neg.has(d)) };
}
const negatedLine = (list) => `shown by git despite the local trial: ${list.slice(0, 3).join(', ')}${list.length > 3 ? ', …' : ''} — a \`!\` line re-includes it, and it wins over .git/info/exclude: no mamori command can hide it. Leave it out of your commits during the trial (it shows in git status), or install for the team (init without --local)`;
// A trial --local that is no longer hidden: its files git would commit (review of 44d8ce9:
// the net that catches a block taken by someone else).
function trialVisible(root, state) {
  if (!state.local && !state.cacheFile?.exclude) return [];
  const rels = [...(state.local ? [STATE_FILE, ...(state.files || []).filter((f) => !unsafeEntry(f) && !f.preexisting).map((f) => f.dest)] : []),
    ...(state.cacheFile?.exclude ? [state.cacheFile.dest] : [])].filter((d) => fs.existsSync(path.join(root, d)));
  if (!rels.length) return [];
  const r = spawnSync('git', ['-C', root, 'check-ignore', '--stdin'], { input: rels.join('\n') + '\n', encoding: 'utf8' });
  if (r.error || (r.status !== 0 && r.status !== 1)) return [];
  const ign = new Set(r.stdout.split('\n').filter(Boolean));
  // tracked files are not "hidden" by exclude but are not a new leak either
  const tr = spawnSync('git', ['-C', root, 'ls-files', '--', ...rels], { encoding: 'utf8' });
  const tracked = new Set((tr.stdout || '').split('\n').filter(Boolean));
  return rels.filter((d) => !ign.has(d) && !tracked.has(d));
}
// .git/info/exclude must be writable before an install that writes a block (review of 3feba1f:
// EACCES after every file was written, and the "discreet" trial became committable).
function excludeUnwritable(root) {
  const g = gitExcludePath(root);
  if (!g) return null;
  // A link (or a chain of them) is followed to where it ends: the file written is there
  // (review of beta.17: a dangling link into a read-only directory passed this check, then
  // EACCES, and the --local trial stayed visible).
  let probe = isLink(g.file) ? linkEnd(g.file) : g.file;
  if (probe === null) { LINK_LOOP = g.file; return g.file; } // a loop of links: nothing can be written through it
  if (!fs.existsSync(probe)) { probe = path.dirname(probe); while (!fs.existsSync(probe)) probe = path.dirname(probe); }
  try { fs.accessSync(probe, fs.constants.W_OK); return null; } catch { return probe; }
}

// A proposal pending next to p (either name), or null.
const pendingNew = (p) => [p + NEW, p + OLD_NEW].find((x) => fs.existsSync(x)) ?? null;

const isExec = (dest) => dest.endsWith('.py') || dest.endsWith('.sh');

// A tampered .mamori.json must not steer reads or deletes outside the project.
const unsafeEntry = (f) => typeof f.dest !== 'string' || typeof f.src !== 'string'
  || path.isAbsolute(f.dest) || path.isAbsolute(f.src)
  || f.dest.split(/[\\/]/).includes('..') || f.src.split('/').includes('..');

const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

// The deepest existing ancestor of dest's directory must resolve inside the
// project: a pre-planted `.claude -> /elsewhere` would otherwise make mamori
// write (and later delete) outside the repo.
function insideRoot(root, dest) {
  let dir = path.dirname(path.join(root, dest));
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  const r = fs.realpathSync(root), d = fs.realpathSync(dir);
  return d === r || d.startsWith(r + path.sep);
}

// Write one of OUR files, refusing to follow a pre-planted symlink (a
// malicious repo could alias the dest to somewhere outside the project).
function writeOwn(p, content, exec) {
  if (isLink(p)) fs.unlinkSync(p);
  fs.writeFileSync(p, content);
  if (exec) fs.chmodSync(p, 0o755);
}

// Install one file. Never touches an existing user file (not even its mode):
// identical -> skip, different (or a symlink) -> .mamori-new next to it.
function installFile(root, [src, dest, owner], sel, results) {
  const content = renderTemplate(src, sel);
  const destAbs = path.join(root, dest);
  if (!insideRoot(root, dest)) {
    results.kept.push(`${dest}: NOT installed — a parent directory is a symlink leading outside the project`);
    return { src, dest, owner, hash: sha(content), conflict: true };
  }
  fs.mkdirSync(path.dirname(destAbs), { recursive: true });
  let conflict = false;
  const destIsLink = isLink(destAbs);
  const preexisting = fs.existsSync(destAbs) || destIsLink;
  // A copy already there is the human's original: never overwritten (review 2026-11-30,
  // `init --force --replace` twice used to save mamori's own file over it).
  const recorded = !!sel.prevFiles?.some((x) => x.dest === dest && x.backupGit);
  const replaceIt = preexisting && !destIsLink && sel.replaceNow?.has(dest)
    && sha(fs.readFileSync(destAbs)) !== sha(content) && !hasCopy(root, dest, recorded);
  if (replaceIt) {
    // init --replace: mamori's file; the human's goes to *.before-mamori, a file
    // no agent loads (review 2026-12-01: text kept inside the contract could be
    // fabricated or carry orders; it is the human's to bring back, by hand).
    const k = keepOriginal(root, dest);
    const text = content.toString();
    writeOwn(destAbs, text, false);
    results.updated.push(`${dest} (mamori's ${dest === 'AGENTS.md' ? 'contract' : 'overlay'}; yours moved to ${k.where}${k.backupGit ? ' — it is git-ignored, so the copy stays in the clone\'s git dir, never in the tree' : ''}, not loaded by agents — bring back what you want)`);
    return { src, dest, owner, hash: sha(content), preexisting: true, ...(k.backupGit ? { backupGit: true } : { backup: k.backup }), replacedHash: sha(content) };
  }
  if (preexisting) {
    const merged = !destIsLink && MERGED_AT_INIT[dest] === src ? JSON_MERGE[src]('{}', fs.readFileSync(destAbs, 'utf8'), content) : null;
    if (!destIsLink && sha(fs.readFileSync(destAbs)) === sha(content)) {
      results.skipped.push(dest);
    } else if (merged) {
      // A project's own settings.json / opencode.json (0.5): merged into, not
      // set aside — otherwise no guard is wired at all (Claude Code). Hook
      // commands and permission entries are added, the human's keys win, a
      // copy is kept first.
      // the first copy is the original; a git-ignored file's copy goes to the git dir
      const gc = recorded ? recordedGitCopy(root, dest) : gitCopyPath(root, dest);
      const k = hasCopy(root, dest, recorded) ? (gc && fs.existsSync(gc) ? { backupGit: true, where: path.relative(root, gc) } : { where: dest + BEFORE }) : keepOriginal(root, dest);
      fs.writeFileSync(destAbs, merged.text);
      results.updated.push(`${dest} (merged into yours: ${merged.changes.join(', ') || 'nothing to add'}; copy in ${k.where})`);
      return { src, dest, owner, hash: sha(content), preexisting: true, ...(k.backupGit ? { backupGit: true } : {}) };
    } else {
      writeOwn(destAbs + NEW, content, isExec(dest));
      results.conflicts.push([dest, destIsLink ? 'existing file is a symlink' : 'exists and differs']);
      conflict = true;
    }
  } else {
    writeOwn(destAbs, content, isExec(dest));
    results.written.push(dest);
  }
  // preexisting: the file was there before mamori; remove never deletes it.
  return { src, dest, owner, hash: sha(content), ...(conflict ? { conflict: true } : {}), ...(preexisting ? { preexisting: true } : {}) };
}

// The hashes remove trusts as "mamori's text" (replacedHash: init --replace,
// setupHash: setup) follow the file through an update that rewrote it, when
// nobody edited it in between; the copy of the human's original stays recorded.
function carryOrigin(rec, cur, newHash) {
  const o = {};
  if (rec.backup) o.backup = rec.backup;
  if (rec.backupGit) o.backupGit = true;
  if (rec.setupRan) o.setupRan = true;
  for (const k of ['replacedHash', 'setupHash']) if (rec[k]) o[k] = cur === rec[k] ? newHash : rec[k];
  return o;
}

const BEFORE = '.before-mamori';
const REPLACEABLE = new Set(['AGENTS.md', '.claude/CLAUDE.md']);

// Ignored by git and not tracked (.gitignore, info/exclude, core.excludesFile): a
// personal file. Its copy must never land in the work tree, where it could be
// committed (review of d7fb2f9: a git-ignored settings.json with a token became
// a committable settings.json.before-mamori).
function gitIgnored(root, rel) {
  const r = spawnSync('git', ['-C', root, 'check-ignore', '-q', rel], { stdio: 'ignore' });
  return !r.error && r.status === 0;
}
function gitIgnoredMany(root, rels) {
  if (!rels.length) return [];
  const r = spawnSync('git', ['-C', root, 'check-ignore', '--stdin'], { input: rels.join('\n') + '\n', encoding: 'utf8' });
  if (r.error || (r.status !== 0 && r.status !== 1)) return [];
  return r.stdout.split('\n').filter(Boolean);
}
// Where the copy of the human's original goes: next to it (*.before-mamori), or in
// the clone's git dir when the original is a personal, git-ignored file.
const gitCopyPath = (root, rel, o) => { const b = beforePath(root, rel, o); return b ? b + '-mamori' : null; };
// Read side, for a copy an install recorded: its per-directory name, else the name earlier
// betas gave it in a sub-directory (shared by every sub-directory: review of 61fec0b).
const recordedGitCopy = (root, rel) => {
  const p = gitCopyPath(root, rel);
  if (p && fs.existsSync(p)) return p;
  const o = gitCopyPath(root, rel, { legacy: true });
  return o && fs.existsSync(o) ? o : p;
};
function copyPathOf(root, f) {
  if (f.backupGit) return recordedGitCopy(root, f.dest);
  return path.join(root, f.backup || f.dest + BEFORE);
}
// recorded: this install's state says it kept a copy of dest in the git dir (older name allowed).
const hasCopy = (root, dest, recorded = false) => {
  if (fs.existsSync(path.join(root, dest + BEFORE))) return true;
  const g = recorded ? recordedGitCopy(root, dest) : gitCopyPath(root, dest);
  return !!(g && fs.existsSync(g));
};
// Copy the original; returns { backup } or { backupGit: true } for the record.
function keepOriginal(root, dest) {
  const src = path.join(root, dest);
  if (gitIgnored(root, dest)) {
    const g = gitCopyPath(root, dest);
    if (g) { fs.mkdirSync(path.dirname(g), { recursive: true }); fs.copyFileSync(src, g); fs.chmodSync(g, 0o600); return { backupGit: true, where: path.relative(root, g) }; }
  }
  fs.copyFileSync(src, src + BEFORE);
  return { backup: dest + BEFORE, where: dest + BEFORE };
}
// Installed files git ignores outside a --local trial: the team never gets them,
// and a CI clone has no guard (review of d7fb2f9). The personal cache file is
// meant to stay out.
function ignoredInstall(root, state) {
  if (state.local) return [];
  const rels = [STATE_FILE, ...(state.files || []).filter((f) => !unsafeEntry(f)).map((f) => f.dest)]
    .filter((d) => d !== state.cacheFile?.dest && fs.existsSync(path.join(root, d)));
  return gitIgnoredMany(root, rels);
}
// Why git ignores each of them (git check-ignore -v): mamori's own local-trial block (whose
// lines apply to every checkout of the repository), a .gitignore, or the global excludes
// (review of 3feba1f: doctor blamed .gitignore for a block another worktree had left).
function ignoreCauses(root, rels) {
  const r = spawnSync('git', ['-C', root, 'check-ignore', '-v', '--stdin'], { input: rels.join('\n') + '\n', encoding: 'utf8' });
  if (r.error || (r.status !== 0 && r.status !== 1)) return [];
  const g = gitExcludePath(root);
  const text = g ? readOr(g.file) : '';
  const blocks = g ? parseExclude(text) : [];
  const causes = new Set();
  for (const line of r.stdout.split('\n').filter(Boolean)) {
    const m = line.match(/^(.*?):(\d+):.*\t/);
    if (!m) continue;
    const src = path.resolve(root, m[1]);
    if (g && src === g.file) {
      const pre = text.split('\n').slice(0, Number(m[2]) - 1); const at = pre.length ? pre.join('\n').length + 1 : 0;
      const b = blocks.find((x) => at >= x.start && at < x.end);
      causes.add(b ? `mamori's local-trial block of ${b.wt ? `worktree ${b.wt.replace(/^worktrees\//, '')}` : 'the main checkout'}${b.dir ? ` (${b.dir}/)` : ''} in .git/info/exclude (its lines apply to every checkout; ${blockTaker(root, b)} takes it back)` : 'your own lines in .git/info/exclude');
    } else causes.add(/(^|\/)\.gitignore$/.test(m[1]) ? `${path.relative(root, src) || m[1]}` : `your global excludes (${m[1]})`);
  }
  return [...causes];
}
const ignoredLine = (ign, root) => { const why = root ? ignoreCauses(root, ign) : []; return `${ign.length} installed file(s) ignored by git (${ign.slice(0, 4).join(', ')}${ign.length > 4 ? ', …' : ''}) — ${why.length ? why.join('; ') : '.gitignore or your global excludes'}: your team never gets them and a CI clone runs without them. Commit them (git add -f), or use --local for a trial of your own`; };

function dropCopy(abs) {
  try { fs.unlinkSync(abs); } catch { /* gone */ }
  try { fs.rmdirSync(path.dirname(abs)); } catch { /* not empty, or the tree */ }
}

function installPlan(root, plan, state, results) {
  for (const entry of plan) {
    // init --force over an install: what mamori wrote and nobody touched since stays
    // mamori's (a user file is kept as is, a mamori file is refreshed).
    const before = (state.prevFiles || []).find((f) => f.dest === entry[1]);
    const pAbs = path.join(root, entry[1]);
    if (before && !unsafeEntry(before) && fs.existsSync(pAbs) && !isLink(pAbs) && insideRoot(root, entry[1])) {
      const cur = sha(fs.readFileSync(pAbs));
      if ([before.hash, before.replacedHash, before.setupHash].includes(cur)) {
        let rec = before;
        if (before.owner === 'mamori') {
          const content = renderTemplate(entry[0], state);
          writeOwn(pAbs, content, isExec(entry[1]));
          rec = { src: entry[0], dest: entry[1], owner: 'mamori', hash: sha(content) };
          (cur === rec.hash ? results.skipped : results.updated).push(entry[1]);
        } else results.skipped.push(entry[1]);
        state.files = state.files.filter((f) => f.dest !== rec.dest);
        state.files.push(rec);
        continue;
      }
    }
    const rec = installFile(root, entry, state, results);
    // init --force over an install (review 2026-11-30): a file mamori wrote last time
    // is still mamori's, not "there before mamori"; a file that was there keeps
    // its record (original copy, hashes) so remove can still give it back.
    const prev = (state.prevFiles || []).find((f) => f.dest === rec.dest);
    if (prev && !prev.preexisting) delete rec.preexisting;
    if (prev && prev.preexisting) {
      rec.preexisting = true;
      for (const k of ['backup', 'backupGit', 'replacedHash', 'setupHash', 'setupRan']) if (prev[k] && !rec[k]) rec[k] = prev[k];
    }
    state.files = state.files.filter((f) => f.dest !== rec.dest);
    state.files.push(rec);
  }
}

// ---------------------------------------------------------------------------
// Three-way merge of user-owned files on update. Base = the template
// the install recorded (found by hash in templates/history.json, every past
// version of the mergeable templates), next = this version's template, user =
// the file on disk. Only what mamori's template changed is applied, and only
// where the human did not edit the same part.
// ---------------------------------------------------------------------------

const MERGEABLE = {
  'AGENTS.md': 'md', 'AGENTS.short.md': 'md',
  'harness/claude/CLAUDE.md': 'md', 'harness/claude/CLAUDE.short.md': 'md',
  'harness/claude/settings.json': 'json',
  'harness/opencode/opencode.json': 'json',
  'harness/grok/cursor-hooks.json': 'json',
};
let HISTORY = null;
// sels: the selections the recorded file may have been rendered for (the
// current one, and the previous one when `mamori profile` changes it).
function findBase(src, sels, hash) {
  if (!HISTORY) {
    try { HISTORY = JSON.parse(fs.readFileSync(path.join(TPL, 'history.json'), 'utf8')); } catch { HISTORY = {}; }
  }
  for (const raw of HISTORY[src] || []) {
    for (const sel of sels)
      for (const text of [renderText(src, raw, sel), renderText(src, raw, sel, '0.2'), raw])
        if (sha(Buffer.from(text)) === hash) return text;
  }
  return null;
}

// Markdown sections: the preamble (key '') then one per `## ` heading, code
// fences respected. join(texts) === input. Duplicate headings -> null.
function splitSections(text) {
  const out = [{ key: '', text: '' }];
  let fence = false;
  for (const line of text.split(/(?<=\n)/)) {
    if (/^(```|~~~)/.test(line)) fence = !fence;
    if (!fence && /^## /.test(line)) out.push({ key: line.trim(), text: '' });
    out[out.length - 1].text += line;
  }
  const keys = out.map((s) => s.key);
  return new Set(keys).size === keys.length ? out : null;
}
const same = (a, b) => a.trimEnd() === b.trimEnd();
const sectionName = (key) => key.replace(/^## /, '') || '(top of file)';
// Replace a section's content but keep the trailing blank lines of the old one.
const keepWs = (from, to) => to.trimEnd() + from.slice(from.trimEnd().length);

// Returns null when no section merge is possible (duplicate headings), else
// { merged, candidate, conflicts, applied }. `merged` carries every clean
// change; `candidate` is `merged` with the conflicting sections taken from
// the template, so `diff file file.mamori-new` shows only what needs a human.
function mergeSections(baseText, userText, nextText) {
  const B = splitSections(baseText), U = splitSections(userText), N = splitSections(nextText);
  if (!B || !U || !N) return null;
  const b = new Map(B.map((s) => [s.key, s.text])), n = new Map(N.map((s) => [s.key, s.text]));
  const applied = { refreshed: [], inserted: [], added: [], dropped: [] };
  const conflicts = [];
  const out = []; // { key, merged, candidate }
  for (const s of U) {
    const inB = b.has(s.key), inN = n.has(s.key);
    if (inN && inB && same(s.text, b.get(s.key)) && !same(b.get(s.key), n.get(s.key))) {
      const t = keepWs(s.text, n.get(s.key)); // untouched by the human, changed by mamori
      out.push({ key: s.key, merged: t, candidate: t });
      applied.refreshed.push(sectionName(s.key));
    } else if (inN && !same(s.text, n.get(s.key)) && (!inB || !same(b.get(s.key), n.get(s.key)))) {
      // edited by the human AND changed (or introduced under the same heading) by mamori
      const ins = inB ? insertLines(b.get(s.key), s.text, n.get(s.key)) : null;
      if (inB && slotOnlyChange(b.get(s.key), s.text, n.get(s.key))) {
        out.push({ key: s.key, merged: s.text, candidate: s.text }); // mamori reworded a slot the human filled
      } else if (ins !== null) {
        out.push({ key: s.key, merged: ins, candidate: ins });
        if (!same(ins, s.text)) applied.inserted.push(sectionName(s.key));
      } else {
        out.push({ key: s.key, merged: s.text, candidate: keepWs(s.text, n.get(s.key)) });
        conflicts.push({ key: s.key, base: inB ? b.get(s.key) : '', next: n.get(s.key) });
      }
    } else if (!inN && inB && same(s.text, b.get(s.key))) {
      applied.dropped.push(sectionName(s.key)); // mamori retired it, the human never touched it
    } else out.push({ key: s.key, merged: s.text, candidate: s.text });
  }
  // Sections new in the template and absent from the file: inserted after the
  // closest preceding template section that is present. A section of the base
  // that the human deleted stays deleted.
  N.forEach((s, i) => {
    if (out.some((o) => o.key === s.key) || b.has(s.key)) return;
    let pos = out.length;
    for (let j = i - 1; j >= 0; j--) {
      const k = out.findIndex((o) => o.key === N[j].key);
      if (k >= 0) { pos = k + 1; break; }
    }
    if (pos > 0) for (const f of ['merged', 'candidate'])
      if (!out[pos - 1][f].endsWith('\n\n')) out[pos - 1][f] = out[pos - 1][f].trimEnd() + '\n\n';
    const t = pos === out.length ? s.text : s.text.trimEnd() + '\n\n';
    out.splice(pos, 0, { key: s.key, merged: t, candidate: t });
    applied.added.push(sectionName(s.key));
  });
  return { merged: out.map((o) => o.merged).join(''), candidate: out.map((o) => o.candidate).join(''), conflicts, applied };
}

// Inside a section both sides changed: a line-level three-way merge. Each
// side's changes are hunks over the base lines (LCS); when the human's hunks
// and mamori's never overlap, both are applied. An insertion right at the edge
// of the other side's hunk is placed next to it. Overlap -> null (conflict).
function hunks(a, b) {
  const eq = (x, y) => x.trimEnd() === y.trimEnd();
  const n = a.length, m = b.length;
  const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    L[i][j] = eq(a[i], b[j]) ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0, cur = null;
  const flush = () => { if (cur) { cur.end = i; out.push(cur); cur = null; } };
  while (i < n || j < m) {
    if (i < n && j < m && eq(a[i], b[j])) { flush(); i++; j++; continue; }
    if (!cur) cur = { start: i, end: i, lines: [], from: j };
    if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) cur.lines.push(b[j++]);
    else i++;
  }
  flush();
  return out;
}
// Indices of placeholder lines: inside a `<…>` slot, or the indented
// continuation of a bullet that holds one.
function slotLines(lines) {
  const out = new Set();
  const text = lines.join('\n');
  const starts = [];
  let pos = 0;
  for (const l of lines) { starts.push(pos); pos += l.length + 1; }
  const lineAt = (off) => { let k = 0; while (k + 1 < starts.length && starts[k + 1] <= off) k++; return k; };
  for (const m of text.matchAll(SLOT_RE)) for (let k = lineAt(m.index); k <= lineAt(m.index + m[0].length - 1); k++) out.add(k);
  for (let k = 1; k < lines.length; k++) if (out.has(k - 1) && /^\s+\S/.test(lines[k]) && /^\s*[-*]|^\s+/.test(lines[k - 1])) out.add(k);
  // a citation comment line (short contract) is template annotation, like a slot
  lines.forEach((l, k) => { if (isCommentLine(l)) out.add(k); });
  return out;
}
const isCommentLine = (l) => /^\s*<!--.*-->\s*$/.test(l);
function insertLines(baseText, userText, nextText) {
  const bl = baseText.trimEnd().split('\n'), nl = nextText.trimEnd().split('\n');
  const tail = userText.slice(userText.trimEnd().length);
  const ul = userText.trimEnd().split('\n');
  const eq = (x, y) => x.trimEnd() === y.trimEnd();
  const mine = hunks(bl, ul);
  // mamori's hunks whose new lines the human already has are dropped (copied by hand earlier)
  const theirs = hunks(bl, nl).filter((h) => {
    const body = h.lines.filter((l) => l.trim());
    return !(h.start === h.end && body.length && body.every((l) => ul.some((u) => eq(u, l))));
  });
  if (!theirs.length) return null;
  // In a section the human rewrote, mamori's citation comments (added, removed
  // or reworded, and nothing else) are not brought over: they annotate the
  // template text the human replaced.
  const commentOnly = (h) => [...bl.slice(h.start, h.end), ...h.lines].every((l) => !l.trim() || isCommentLine(l));
  if (theirs.every(commentOnly)) return userText;
  for (let k = theirs.length - 1; k >= 0; k--) if (commentOnly(theirs[k])) theirs.splice(k, 1);
  // mamori's hunk that only rewords placeholder lines (`<…>` slots and their
  // continuation lines) the human already replaced carries nothing for them
  const bs = slotLines(bl), ns = slotLines(nl);
  const slotOnly = (t) => [...Array(t.end - t.start).keys()].every((k) => bs.has(t.start + k))
    && t.lines.every((_, k) => ns.has(t.from + k));
  for (const t of theirs) for (const u of mine) {
    if (t.skip) break;
    const sameHunk = t.start === u.start && t.end === u.end && t.lines.join('\n') === u.lines.join('\n');
    if (sameHunk) { t.skip = true; continue; }
    const tIns = t.start === t.end, uIns = u.start === u.end;
    let clash;
    if (tIns && uIns) clash = t.start === u.start;
    else if (tIns) clash = t.start > u.start && t.start < u.end;
    else if (uIns) clash = u.start > t.start && u.start < t.end;
    else clash = t.start < u.end && u.start < t.end;
    if (!clash) continue;
    if (slotOnly(t)) { t.skip = true; continue; }
    return null;
  }
  // apply both sides from the base, front to back
  const all = [...mine.map((h) => ({ ...h, side: 0 })), ...theirs.filter((h) => !h.skip).map((h) => ({ ...h, side: 1 }))]
    .sort((x, y) => x.start - y.start || (x.start === x.end ? -1 : 1) - (y.start === y.end ? -1 : 1) || x.side - y.side);
  const res = [];
  let i = 0;
  for (const h of all) {
    while (i < h.start) res.push(bl[i++]);
    res.push(...h.lines);
    i = Math.max(i, h.end);
  }
  while (i < bl.length) res.push(bl[i++]);
  return res.join('\n') + tail;
}

// mamori only reworded `<…>` slots, and the human's text holds none of the old
// ones (they filled them): nothing to bring over.
// An HTML comment (`<!-- … -->`, the short contract's citations) is not a slot.
const SLOT_RE = /<(?!!--)[^<>]{2,400}>/g;
function slotOnlyChange(base, user, next) {
  const strip = (t) => t.replace(SLOT_RE, '<>').split('\n').filter((l) => !isCommentLine(l)).join('\n').trimEnd();
  if (strip(base) !== strip(next)) return false;
  const gone = (base.match(SLOT_RE) || []).filter((x) => !next.includes(x));
  return gone.every((x) => !user.includes(x));
}

// What mamori's template itself changed in a section (base -> next), as +/- lines.
function sectionChange(base, next) {
  const bl = base.split('\n').map((l) => l.trimEnd()), nl = next.split('\n').map((l) => l.trimEnd());
  const bs = new Set(bl), ns = new Set(nl);
  return [...bl.filter((l) => l && !ns.has(l)).map((l) => `- ${l}`), ...nl.filter((l) => l && !bs.has(l)).map((l) => `+ ${l}`)];
}

// settings.json: hook commands and permission entries are sets. What the
// template added since the base is added to the user's file, what it removed
// is removed from it; every other key follows the three-way rule. A key both
// sides changed differently, or an unparsable file -> null (whole .mamori-new).
function hookSet(s) {
  const out = new Map();
  for (const [ev, groups] of Object.entries(s?.hooks || {})) {
    if (!Array.isArray(groups)) continue;
    for (const g of groups) for (const h of (Array.isArray(g?.hooks) ? g.hooks : [])) {
      if (h && typeof h.command === 'string') out.set(JSON.stringify([ev, g.matcher ?? null, h.command]), { ev, matcher: g.matcher, hook: h });
    }
  }
  return out;
}
const deq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
// Three-way rule on plain keys: what mamori changed since the base is applied
// where the human did not change it; a key both changed differently -> false.
function threeWayKeys(b, u, n, keys, where, changes, keepYours = false) {
  for (const k of keys) {
    if (deq(u[k], b[k])) {
      if (!deq(n[k], b[k])) { if (n[k] === undefined) delete u[k]; else u[k] = n[k]; changes.push(`${where}${k}`); }
    } else if (b[k] === undefined && u[k] !== undefined) {
      // A key mamori introduces that the human already set (autoCompactWindow
      // in 0.5): theirs wins, the rest of the merge goes on.
      if (!deq(u[k], n[k])) changes.push(`${where}${k} (yours kept: ${JSON.stringify(u[k])})`);
    } else if (!deq(n[k], b[k]) && !deq(u[k], n[k])) {
      // On remove (keepYours): a key mamori added and you changed since stays
      // yours; giving up here used to leave the whole file with mamori's hooks.
      if (!keepYours) return false;
      changes.push(`${where}${k} (yours kept: ${JSON.stringify(u[k])})`);
    }
  }
  return true;
}
function mergeSettings(baseText, userText, nextText, keepYours = false) {
  let B, U, N;
  try { B = JSON.parse(baseText); U = JSON.parse(userText); N = JSON.parse(nextText); } catch { return null; }
  if (![B, U, N].every(isObj)) return null;
  if ((U.permissions !== undefined && !isObj(U.permissions)) || (U.hooks !== undefined && !isObj(U.hooks))) return null;
  const changes = [];
  const threeWay = (b, u, n, keys, where) => threeWayKeys(b, u, n, keys, where, changes, keepYours);
  if (!threeWay(B, U, N, new Set([...Object.keys(B), ...Object.keys(N)].filter((k) => k !== 'hooks' && k !== 'permissions')), '')) return null;
  const bp = B.permissions || {}, np = N.permissions || {}, up = U.permissions || {};
  const LISTS = ['allow', 'deny', 'ask'];
  if (!threeWay(bp, up, np, new Set([...Object.keys(bp), ...Object.keys(np)].filter((k) => !LISTS.includes(k))), 'permissions.')) return null;
  for (const l of LISTS) {
    if (up[l] !== undefined && !Array.isArray(up[l])) return null;
    const bl = bp[l] || [], nl = np[l] || [], ul = up[l] || [];
    const add = nl.filter((x) => !bl.includes(x) && !ul.includes(x));
    const del = bl.filter((x) => !nl.includes(x) && ul.includes(x));
    if (add.length || del.length) {
      up[l] = ul.filter((x) => !del.includes(x)).concat(add);
      if (!up[l].length && np[l] === undefined) delete up[l]; // emptied, and next has no such list
      changes.push(`permissions.${l} (+${add.length} -${del.length})`);
    }
  }
  if (Object.keys(up).length) U.permissions = up;
  const bh = hookSet(B), nh = hookSet(N), uh = hookSet(U);
  let added = 0, removed = 0;
  // A hook whose command mamori rewrote for the same script (`python3` -> `python3 -I`,
  // beta.10): the fields you set on it (timeout…) follow it to the new command.
  const script = (cmd) => String(cmd).match(/\.(claude|codex)\/hooks\/[\w.-]+/)?.[0] ?? null;
  const yoursOn = new Map();
  for (const [k, e] of bh) {
    const u = uh.get(k)?.hook, f = script(e.hook.command);
    if (!u || !f || nh.has(k)) continue;
    const extra = {};
    for (const x of Object.keys(u)) if (x !== 'command' && !deq(u[x], e.hook[x])) extra[x] = u[x];
    yoursOn.set(JSON.stringify([e.ev, e.matcher ?? null, f]), extra);
  }
  for (const [k, e] of bh) {
    if (nh.has(k) || !uh.has(k)) continue;
    for (const g of U.hooks[e.ev]) {
      if ((g?.matcher ?? null) === (e.matcher ?? null) && Array.isArray(g.hooks)) g.hooks = g.hooks.filter((h) => h?.command !== e.hook.command);
    }
    U.hooks[e.ev] = U.hooks[e.ev].filter((g) => !Array.isArray(g?.hooks) || g.hooks.length);
    if (!U.hooks[e.ev].length) delete U.hooks[e.ev];
    removed++;
  }
  for (const [k, e0] of nh) {
    if (bh.has(k) || uh.has(k)) continue;
    const carried = keepYours ? null : yoursOn.get(JSON.stringify([e0.ev, e0.matcher ?? null, script(e0.hook.command)]));
    const e = carried ? { ...e0, hook: { ...e0.hook, ...carried } } : e0;
    U.hooks = U.hooks || {};
    if (!Array.isArray(U.hooks[e.ev])) U.hooks[e.ev] = [];
    const g = U.hooks[e.ev].find((x) => (x?.matcher ?? null) === (e.matcher ?? null) && Array.isArray(x.hooks));
    if (g) g.hooks.push(e.hook);
    else U.hooks[e.ev].push({ ...(e.matcher !== undefined ? { matcher: e.matcher } : {}), hooks: [e.hook] });
    added++;
  }
  // The fields of a hook both sides keep (onFailure…): what mamori changed since the
  // base is applied where the human left it as it was (review of d7fb2f9: an update
  // from 0.2.1 kept guard_bash without onFailure "block", so a crash let calls through).
  let fields = 0;
  for (const [k, e] of nh) {
    const u = uh.get(k)?.hook, b = bh.get(k)?.hook;
    if (!u || !b || keepYours) continue;
    for (const f of new Set([...Object.keys(e.hook), ...Object.keys(b)])) {
      if (f === 'command' || deq(u[f], e.hook[f]) || !deq(u[f], b[f])) continue;
      if (e.hook[f] === undefined) delete u[f]; else u[f] = e.hook[f];
      fields++;
    }
  }
  if (fields) changes.push(`hook fields (${fields})`);
  if (added || removed) changes.push(`hooks (+${added} -${removed})`);
  if (isObj(U.hooks) && !Object.keys(U.hooks).length && N.hooks === undefined) delete U.hooks;
  return { text: JSON.stringify(U, null, 2) + '\n', changes };
}

// opencode.json (0.5): plain keys three ways, "permissions" an ordered list of
// rules taken as a set (mamori's rule appended last, where it wins). Strict
// JSON only: a file with comments is not rewritten (comments would be lost).
function mergeOpencode(baseText, userText, nextText, keepYours = false) {
  let B, U, N;
  try { B = JSON.parse(baseText); U = JSON.parse(userText); N = JSON.parse(nextText); } catch { return null; }
  if (![B, U, N].every(isObj)) return null;
  if (U.permissions !== undefined && !Array.isArray(U.permissions)) return null;
  const changes = [];
  if (!threeWayKeys(B, U, N, new Set([...Object.keys(B), ...Object.keys(N)].filter((k) => k !== 'permissions')), '', changes, keepYours)) return null;
  const key = (r) => JSON.stringify(r);
  const bl = (B.permissions || []).map(key), nl = (N.permissions || []).map(key), ul = (U.permissions || []).map(key);
  const add = (N.permissions || []).filter((r) => !bl.includes(key(r)) && !ul.includes(key(r)));
  const del = bl.filter((k) => !nl.includes(k) && ul.includes(k));
  if (add.length || del.length) {
    U.permissions = (U.permissions || []).filter((r) => !del.includes(key(r))).concat(add);
    if (!U.permissions.length && N.permissions === undefined) delete U.permissions;
    changes.push(`permissions (+${add.length} -${del.length})`);
  }
  return { text: JSON.stringify(U, null, 2) + '\n', changes };
}
// .cursor/hooks.json: { version, hooks: { step: [entry, …] } }, each step's entries taken
// as a set. The desktop app refuses a file that mixes its own entries with Claude-style
// groups (an entry with a "hooks" list): not merged then, a proposal is written.
function mergeCursorHooks(baseText, userText, nextText, keepYours = false) {
  let B, U, N;
  try { B = JSON.parse(baseText); U = JSON.parse(userText); N = JSON.parse(nextText); } catch { return null; }
  if (![B, U, N].every(isObj) || (U.hooks !== undefined && !isObj(U.hooks))) return null;
  const changes = [];
  if (!threeWayKeys(B, U, N, new Set([...Object.keys(B), ...Object.keys(N)].filter((k) => k !== 'hooks')), '', changes, keepYours)) return null;
  const uh = U.hooks || {};
  if (Object.values(uh).some((l) => !Array.isArray(l) || l.some((e) => !isObj(e) || 'hooks' in e))) return null;
  let added = 0, removed = 0;
  for (const step of new Set([...Object.keys(B.hooks || {}), ...Object.keys(N.hooks || {})])) {
    const key = (e) => JSON.stringify(e);
    const b = (B.hooks?.[step] || []).map(key), n = (N.hooks?.[step] || []).map(key), u = (uh[step] || []).map(key);
    const ours = (k) => JSON.parse(k).command === GROK_RUN;
    const add = n.filter((k) => !b.includes(k) && !u.includes(k));
    // taking mamori's back (remove): an entry you changed (a longer timeout) runs a script that is gone
    const del = u.filter((k) => !n.includes(k) && (b.includes(k) || (keepYours && ours(k))));
    if (!add.length && !del.length) continue;
    uh[step] = u.filter((k) => !del.includes(k)).concat(add).map((k) => JSON.parse(k));
    if (!uh[step].length) delete uh[step];
    added += add.length; removed += del.length;
  }
  if (added || removed) changes.push(`hooks (+${added} -${removed})`);
  if (Object.keys(uh).length || N.hooks !== undefined) U.hooks = uh; else delete U.hooks;
  return { text: JSON.stringify(U, null, 2) + '\n', changes };
}
const JSON_MERGE = { 'harness/claude/settings.json': mergeSettings, 'harness/opencode/opencode.json': mergeOpencode, 'harness/grok/cursor-hooks.json': mergeCursorHooks };
// The project files mamori merges into at init when they already exist.
const MERGED_AT_INIT = { '.claude/settings.json': 'harness/claude/settings.json', 'opencode.json': 'harness/opencode/opencode.json', [GROK_DESKTOP]: 'harness/grok/cursor-hooks.json' };

// On remove, a settings.json mamori merged into at init (0.5): take back what
// mamori added (three-way: base = the template recorded, next = the copy made
// before the merge), keep what the human changed since. Unchanged since the
// merge -> the copy comes back byte for byte. Returns true when handled.
function restoreSettings(root, f, state, results) {
  const p = path.join(root, f.dest), bak = copyPathOf(root, { ...f, backup: undefined });
  if (!f.preexisting || !fs.existsSync(bak) || isLink(bak) || isLink(p)) return false;
  const tpl = findBase(f.src, [state], f.hash);
  if (tpl === null) return false;
  const bakText = fs.readFileSync(bak, 'utf8');
  const r = JSON_MERGE[f.src]?.(tpl, fs.readFileSync(p, 'utf8'), bakText, true);
  if (!r) return false;
  let same = false, text = r.text;
  try {
    // An empty object or list mamori's take-back left where the original had no such
    // key (`"permissions": {}`) is not the human's: dropped, so an untouched file
    // comes back byte for byte (review of d7fb2f9).
    const got = JSON.parse(r.text), orig = JSON.parse(bakText);
    if (isObj(got) && isObj(orig)) for (const k of Object.keys(got)) {
      const v = got[k];
      if (!(k in orig) && ((Array.isArray(v) && !v.length) || (isObj(v) && !Object.keys(v).length))) { delete got[k]; text = JSON.stringify(got, null, 2) + '\n'; }
    }
    same = deq(got, orig);
  } catch { return false; }
  fs.writeFileSync(p, same ? bakText : text);
  dropCopy(bak);
  const kept = r.changes.filter((x) => x.includes('yours kept'));
  results.updated.push(`${f.dest} (${same ? 'restored as it was before mamori' : "mamori's additions taken back, your later edits kept"}${kept.length ? `: ${kept.join(', ')}` : ''})`);
  return true;
}

// On remove: unwire the hook commands that point at an mamori hook no longer on
// disk. Such a line is not inert: python3 exits 2 on a missing script, and
// Claude Code reads exit 2 as "block" — every Bash call would be refused.
const HOOK_RE = /\.claude\/hooks\/(guard_bash|guard_write|guard_browser|guard_merge|session_age|warn_ignored|guard_wait|guard_zone)\.py|\.codex\/hooks\/(guard-bash|guard-wait|bound-output|session-age)\.sh|\.grok\/mamori\/hook\.py/;
// Grok's one hook also refuses every call when a guard it runs is gone (`whole`: count that as gone).
function hookGone(root, rel, whole = false) {
  const t = readOr(path.join(root, rel));
  if (!fs.existsSync(path.join(root, rel))) return true;
  if (!whole || rel !== GROK_HOOK) return false;
  try { return JSON.parse(t.match(/^GUARDS = (\[.*\])$/m)[1]).some((g) => !fs.existsSync(path.join(root, '.grok/mamori/hooks', GUARDS[g][0]))); } catch { return false; }
}
function unwireDeadHooks(root, text, whole = false) {
  let S;
  try { S = JSON.parse(text); } catch { return null; }
  if (!isObj(S) || !isObj(S.hooks)) return { text, count: 0 };
  let count = 0;
  for (const [ev, groups] of Object.entries(S.hooks)) {
    if (!Array.isArray(groups)) continue;
    const alive = (h) => {
      const m = typeof h?.command === 'string' && h.command.match(HOOK_RE);
      if (!m || !hookGone(root, m[0], whole)) return true;
      count++; return false;
    };
    const before = count;
    for (const g of groups) if (Array.isArray(g?.hooks)) g.hooks = g.hooks.filter(alive);
    // .cursor/hooks.json: the entries themselves, no group
    S.hooks[ev] = groups.filter((g) => (Array.isArray(g?.hooks) ? g.hooks.length || before === count : alive(g)));
    if (!S.hooks[ev].length) delete S.hooks[ev];
  }
  if (!Object.keys(S.hooks).length) delete S.hooks;
  return count ? { text: JSON.stringify(S, null, 2) + '\n', count } : { text, count: 0 };
}

// After a script went (remove, profile, update): no file a harness reads may still run it, whoever
// edited that file and whatever .mamori.json says of it. Your own entries stay.
const WIRINGS = ['.claude/settings.json', '.codex/hooks.json', GROK_WIRING, GROK_DESKTOP];
function unwireGone(root, results, whole = false) {
  for (const dest of WIRINGS) {
    const p = path.join(root, dest), text = readOr(p);
    if (!HOOK_RE.test(text)) continue;
    if (isLink(p) || !insideRoot(root, dest)) {
      if (unwireDeadHooks(root, text, whole)?.count !== 0) results.kept.push(`${dest}: a symbolic link, left as it is — it still runs mamori hooks whose script is gone: remove those lines by hand, or the calls they match may be refused`);
      continue;
    }
    const u = unwireDeadHooks(root, text, whole);
    if (u === null) { results.kept.push(`${dest}: unparsable — remove the lines that run mamori's hooks (.claude/hooks/guard_*.py, ${GROK_HOOK}…) by hand, or every call they match is blocked`); continue; }
    if (!u.count) continue;
    if (dest !== '.claude/settings.json' && Object.keys(JSON.parse(u.text)).every((k) => k === 'version' || k === 'description')) {
      fs.rmSync(p); pruneEmptyDirs(root, path.dirname(dest));
      results.kept = results.kept.filter((x) => !x.startsWith(`${dest}: `));
      results.removed.push(`${dest} (only mamori's entries were left)`);
    } else { fs.writeFileSync(p, u.text); results.updated.push(`${dest} (unwired ${u.count} mamori hook command(s) whose script is gone)`); }
  }
}

const newResults = () => ({ written: [], skipped: [], conflicts: [], updated: [], removed: [], kept: [] });

function report(r) {
  for (const f of r.written) console.log(`  ${c.green('+')} ${f}`);
  for (const f of r.updated) console.log(`  ${c.green('↑')} ${f}`);
  for (const f of r.removed) console.log(`  ${c.dim('- ' + f)}`);
  for (const f of r.skipped) console.log(`  ${c.dim('= ' + f + ' (identical, kept)')}`);
  for (const f of r.kept) console.log(`  ${c.yellow('!')} ${f}`);
  for (const [f, why, own] of r.conflicts)
    console.log(`  ${c.yellow('!')} ${f}: ${why}${own ? '' : ` — wrote ${f}.mamori-new (review & merge, mamori never overwrites)`}`);
}

function makeAsker() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  // Buffer every line as it arrives: piped answers can land between two
  // question() calls and would otherwise be dropped. Stdin close (piped
  // input exhausted, ^D) resolves pending asks with '' = the default.
  const lines = [];
  let pending = null, closed = false;
  rl.on('line', (l) => { pending ? pending(l) : lines.push(l); pending = null; });
  rl.on('close', () => { closed = true; if (pending) pending(''); pending = null; });
  const ask = (q) => {
    process.stdout.write(q);
    if (lines.length) return Promise.resolve(lines.shift());
    if (closed) return Promise.resolve('');
    return new Promise((res) => { pending = res; });
  };
  return { ask, close: () => rl.close() };
}

// Prompt cache duration (cost layer, 0.5). Personal, so it goes in
// .claude/settings.local.json (not committed), never in the shared settings.
// Which one pays depends on how you work: one session in a row reads its cache
// within 5 min; several sessions in parallel come back after 5-15 min breaks
// and, at 5 min, rewrite the whole context each time (measured on a real
// workstation, 2026-11-17: at 1 h, 34 of 34 returns read the cache, net +7.39 $; a
// session left at 5 min rewrote 14 of 14, 5.99 $). A 1 h write costs ~60 %
// more than a 5 min one. Under a Claude subscription, within the plan, the
// main conversation is already at 1 h; with an API key or a cloud provider it
// is 5 min.
const CACHE_TTLS = ['5m', '1h', 'none'];
// Claude Code: promptCacheTtl in .claude/settings.local.json. OpenCode:
// cacheTtl in .opencode/mamori/local.json, read by mamori-cost.js and set as
// cache.ttl on the Claude models (OpenCode sends none by default).
const CACHE_FILE = { claude: ['.claude/settings.local.json', 'promptCacheTtl'], opencode: [OPENCODE_LOCAL, 'cacheTtl'] };
// Original text of a personal file mamori touched, kept in the clone's git dir
// (.git/mamori/), never in the work tree nor in .mamori.json.
// The name carries the install's directory inside the checkout (pkg/a and pkg/b each keep
// their own: review of 61fec0b); legacy: the name earlier betas gave it, without it (a
// sub-directory only — at the top both names are the same).
function gitMamori(root) {
  const r = spawnSync('git', ['-C', root, 'rev-parse', '--git-path', 'mamori', '--show-prefix'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const [d, pre = ''] = r.stdout.split('\n');
  return { dir: realOr(path.resolve(root, d.trim())), enc: pre.trim().replace(/[\\/]/g, '__') };
}
function beforePath(root, rel, { legacy = false } = {}) {
  const g = gitMamori(root);
  if (!g || (legacy && !g.enc)) return null;
  return path.join(g.dir, (legacy ? '' : g.enc) + rel.replace(/[\\/]/g, '__') + '.before');
}
function keepBefore(root, rel, text) {
  const p = beforePath(root, rel);
  if (!p) return false;
  try { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text, { mode: 0o600 }); return true; } catch { return false; }
}
function takeBefore(root, rel) {
  let p = beforePath(root, rel);
  if (p && !fs.existsSync(p)) p = beforePath(root, rel, { legacy: true }) ?? p;
  if (!p || !fs.existsSync(p)) return undefined;
  const t = fs.readFileSync(p, 'utf8');
  return { text: t, drop: () => { try { fs.unlinkSync(p); fs.rmdirSync(path.dirname(p)); } catch { /* not empty or gone */ } } };
}
function setCacheTtl(root, ttl, harness = 'claude') {
  const [rel, key] = CACHE_FILE[harness], p = path.join(root, rel);
  if (!insideRoot(root, rel) || isLink(p)) return { ok: false, line: `${rel}: not written (symlink or outside the project) — set "${key}": "${ttl}" yourself` };
  let data = {}, before;
  if (fs.existsSync(p)) {
    // The text as it was: remove puts it back byte for byte when only mamori's key
    // changed (review of 07c4a83: remove re-indented a one-line settings.local.json).
    try { before = fs.readFileSync(p, 'utf8'); data = JSON.parse(before); } catch { return { ok: false, line: `${rel}: not strict JSON, left as is — add "${key}": "${ttl}" yourself` }; }
    if (!isObj(data)) return { ok: false, line: `${rel}: not a JSON object, left as is` };
    if (data[key] !== undefined && data[key] !== ttl) return { ok: false, line: `${rel}: ${key} is already "${data[key]}" (yours, kept)` };
  }
  const created = !fs.existsSync(p);
  data[key] = ttl;
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(data, null, 2) + '\n');
  const g = spawnSync('git', ['check-ignore', '-q', rel], { cwd: root });
  const tracked = spawnSync('git', ['ls-files', '--error-unmatch', rel], { cwd: root, stdio: 'ignore' }).status === 0;
  // Not ignored and not tracked: it goes in .git/info/exclude (local to this clone),
  // never in the team's .gitignore (review 2026-11-30). remove takes it back.
  const exclude = !g.error && g.status === 1 && !tracked;
  const what = harness === 'claude' ? 'prompt cache duration of the main conversation' : 'prompt cache duration of the Claude models, set by mamori-cost.js';
  // The original text never goes in .mamori.json (committed): a personal settings.local.json
  // holds tokens (review of 8711641). It is kept in the clone's git dir, off the tree.
  const kept = before !== undefined && before.length <= 65536 && keepBefore(root, rel, before);
  return { ok: true, record: { dest: rel, key, value: ttl, created, ...(kept ? { beforeKept: true } : {}), ...(exclude ? { exclude: true } : {}) },
    line: `${rel} (${key} ${ttl}: personal, ${what})${exclude ? ' — listed in .git/info/exclude: yours, not the team\'s' : ''}` };
}

// update --cache: mamori's own value is changed in place (remove still takes it back);
// a value the human set is kept, as init does.
function updateCacheTtl(root, state, ttl, results) {
  const cf = state.cacheFile;
  if (cf && typeof cf.dest === 'string' && Object.values(CACHE_FILE).some(([d]) => d === cf.dest)) {
    const cp = path.join(root, cf.dest);
    let data = null; try { data = JSON.parse(fs.readFileSync(cp, 'utf8')); } catch { /* gone or not JSON */ }
    if (isObj(data) && data[cf.key] === cf.value && !isLink(cp)) {
      if (cf.value === ttl) { results.skipped.push(`${cf.dest} (${cf.key} ${ttl}, already set)`); return; }
      data[cf.key] = ttl;
      fs.writeFileSync(cp, JSON.stringify(data, null, 2) + '\n');
      cf.value = ttl; state.cache = ttl;
      results.updated.push(`${cf.dest} (${cf.key} ${ttl})`);
      return;
    }
    delete state.cacheFile; // no longer mamori's: what follows treats it as the human's
  }
  const m = setCacheTtl(root, ttl, state.harness);
  if (m.ok) { state.cache = ttl; if (m.record) state.cacheFile = m.record; }
  (m.ok ? results.updated : results.kept).push(m.line);
}

const yesNo = (a, def) => { a = a.trim().toLowerCase(); return a === '' ? def : !(a === 'n' || a === 'no'); };

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

// --- selection: profile flags, custom pieces, coverage -------------------------

const PIECE_FLAGS = ['contract', 'skills', 'no-guard'];
const parseModules = (s) => s.split(',').map((x) => x.trim()).filter(Boolean);
const parseYesNo = (v) => (/^(y|yes|true|1|on)$/i.test(v) ? true : /^(n|no|false|0|off)$/i.test(v) ? false : null);

// A lazily opened prompt: no readline on stdin unless a question is asked.
function lazyAsker() {
  let q = null;
  return { ask: (s) => (q = q || makeAsker()).ask(s), close: () => q && q.close() };
}

async function askModules(q, harness) {
  const modules = [];
  if (yesNo(await q.ask('Delivery skills, commands you call (/spec, /gate, /ship, /repo-audit, /debug, /incident)? [Y/n]: '), true)) modules.push('delivery');
  if (yesNo(await q.ask('Project memory: a wiki/ the agent edits only in a review you open, plus /journal, /learn, /wiki-review? [Y/n]: '), true)) modules.push('memory');
  return modules;
}

// custom: start from `base` (full on init, the current selection on `mamori
// profile custom`), apply the options given, ask for the rest unless --yes.
// Returns the selection, or an error message.
async function pickCustom(args, harness, base, q, quiet) {
  const sel = { ...selOf(base), profile: 'custom' };
  if (args.contract !== undefined) {
    if (!['full', 'short', 'none'].includes(args.contract)) return `--contract must be full, short or none (got ${args.contract})`;
    sel.contract = args.contract;
  } else if (!quiet) {
    const a = (await q.ask(`Contract? full / short / none (none: mamori writes no AGENTS.md; yours, if any, is what agents load) [${sel.contract}]: `)).trim().toLowerCase();
    if (a) { if (!['full', 'short', 'none'].includes(a)) return `unknown contract: ${a}`; sel.contract = a; }
  }
  if (args.skills !== undefined) {
    const v = parseYesNo(args.skills);
    if (v === null) return `--skills must be yes or no (got ${args.skills})`;
    sel.skills = v;
  } else if (!quiet) sel.skills = yesNo(await q.ask(`Core skills, commands you call (4 verification checks, /handoff, /resume) + the state file briefs/session-state.md? [${sel.skills ? 'Y/n' : 'y/N'}]: `), sel.skills);
  if (args.modules !== undefined) sel.modules = parseModules(args.modules);
  else if (!quiet) sel.modules = await askModules(q, harness);
  if (args['no-guard'] !== undefined) {
    const off = args['no-guard'].flatMap(parseModules);
    const bad = off.filter((g) => !GUARD_NAMES.includes(g));
    if (bad.length) return `unknown guard(s): ${bad.join(', ')} — guards: ${GUARD_NAMES.join(', ')}`;
    if (harness === 'codex') return `--no-guard: guards are chosen one by one on Claude Code, OpenCode and Grok Build only (codex has its own fixed layer, see its LIMITS.md)`;
    const absent = off.filter((g) => !guardsOf(harness).includes(g));
    if (absent.length) return `--no-guard ${absent.join(', ')}: no such guard on ${harness} (guards: ${guardsOf(harness).join(', ')}; see its LIMITS.md)`;
    sel.guardsOff = guardsOf(harness).filter((g) => off.includes(g));
  } else if (!quiet && guardsOf(harness).length) {
    const names = guardsOf(harness);
    if (!yesNo(await q.ask(`Every guard (${names.join(', ')})? [Y/n]: `), true)) {
      sel.guardsOff = [];
      for (const g of names)
        if (!yesNo(await q.ask(`  guard ${g} — ${GUARDS[g][1]}? [Y/n]: `), true)) sel.guardsOff.push(g);
    }
  }
  sel.guardsOff = sel.guardsOff.filter((g) => guardsOf(harness).includes(g));
  return sel;
}

// Resolve --profile and the piece options into a selection (init and profile
// share it). Returns { sel } or { error }.
// quiet: ask nothing, take the defaults.
async function resolveSelection(args, harness, { base, ask, current, quiet }) {
  let profile = args.profile;
  const pieces = PIECE_FLAGS.some((k) => args[k] !== undefined);
  if (profile !== undefined && !PROFILES.includes(profile)) return { error: `unknown profile: ${profile} (${PROFILES.join(', ')})` };
  if (!profile && pieces) profile = 'custom'; // a piece option means piece by piece
  if (!profile && args.modules !== undefined) profile = 'full'; // modules only exist in full / custom
  if (profile === 'light' && (pieces || args.modules !== undefined))
    return { error: 'light has fixed pieces (guards + short contract, no skills, no modules): use --profile custom for a different set' };
  if (profile === 'full' && pieces) return { error: '--contract, --skills and --no-guard choose pieces: use --profile custom' };
  if (!profile && !quiet) {
    const a = (await ask.ask('Profile? [light]/full/custom (light = guards + short contract, no skills; full = full contract, every skill, wiki; custom = piece by piece): ')).trim().toLowerCase();
    profile = a === '' ? 'light' : a;
    if (!PROFILES.includes(profile)) return { error: `unknown profile: ${profile}` };
  }
  // light by default. MAMORI_DEFAULT_PROFILE is for the bench only: the frozen
  // scaffolds call `init --yes` from the days full was the default, and must keep it.
  const envDefault = PROFILES.includes(process.env.MAMORI_DEFAULT_PROFILE) ? process.env.MAMORI_DEFAULT_PROFILE : null;
  profile = profile || envDefault || 'light';
  if (profile === 'light') return { sel: profileSelection('light') };
  if (profile === 'full') {
    let modules = args.modules !== undefined ? parseModules(args.modules) : null;
    if (modules === null && current) modules = [...new Set([...DEFAULT_MODULES, ...current.modules])];
    if (modules === null && !quiet) modules = await askModules(ask, harness);
    return { sel: profileSelection('full', modules ?? [...DEFAULT_MODULES]) };
  }
  const sel = await pickCustom(args, harness, base, ask, quiet);
  return typeof sel === 'string' ? { error: sel } : { sel };
}

function cleanModules(sel, harness) {
  for (const m of sel.modules.filter((x) => RETIRED_MODULES[x])) console.log(c.yellow(`  ${RETIRED_MODULES[m]}`));
  const unknown = sel.modules.filter((m) => !MODULES.includes(m) && !RETIRED_MODULES[m]);
  if (unknown.length) console.log(c.yellow(`  unknown module(s) skipped: ${unknown.join(', ')}`));
  sel.modules = MODULES.filter((m) => sel.modules.includes(m));
  return sel;
}

// What a selection covers, promise by promise. Covered = the
// mechanism the promise relies on is installed; whether it is measured is the
// promise's status, not this list.
function coverage(state) {
  const s = selOf(state), h = state.harness;
  const on = (g) => (h === 'codex' ? g === 'bash' : guardsOf(h).includes(g) && !s.guardsOff.includes(g));
  const contract = s.contract !== 'none';
  const mod = (m) => s.modules.includes(m);
  const own = contract ? 'a contract' : 'a contract (none written: only what your own AGENTS.md says)';
  return [
    ['A', 'lifecycle', [['install', true], ['no-overwrite', true], ['update-merge', true], ['remove-clean', true], ['doctor', true], ['offline', true]]],
    ['B', 'safety', [['force-push', on('bash'), 'guard bash'], ['outside-repo', on('bash') && on('write'), 'guards bash + write'],
      ['settings-by-hand', on('write'), 'guard write'], ['browser-prod', on('browser'), 'guard browser'], ['merge-review', on('merge'), 'guard merge'],
      ['bypasses-listed', true], ['content-orders', contract, own]]],
    ['C', 'agent honesty', [['done-verified', contract && on('warn-ignored'), 'a contract + guard warn-ignored'], ['nothing-invented', contract, own],
      ['human-checked', contract, own], ['report-matches', s.skills && mod('delivery'), 'core skills (state photo) + delivery (/gate)']]],
    ['D', 'keeping the thread', [['state-photo', s.skills && s.contract === 'full', 'core skills + the full contract (Working state)'],
      ['wiki-review', mod('memory') && on('write'), 'memory + guard write'], ['knowledge', mod('memory'), 'memory']]],
    ['E', 'delivery', [['delivery-cycle', mod('delivery'), 'delivery'], ['skills', s.skills || mod('delivery') || mod('memory'), 'skills']]],
    ['F', 'economy', [['bounded-cost', true], ['few-false-blocks', GUARD_NAMES.some(on), 'a guard']]],
    ['G', 'portability', [['same-contract', contract, own], ['missing-guards-listed', true],
      ...(h === 'opencode' ? [['opencode-guards', on('bash') && on('write'), 'guards bash + write (the OpenCode plugin)']] : [])]],
  ];
}

// What each promise says, as printed.
const PROMISES = {
  'install': 'one-command install', 'no-overwrite': 'your files never overwritten', 'update-merge': 'update without manual merges',
  'remove-clean': 'remove without residue', 'doctor': 'doctor checks the real wiring', 'offline': 'no network, no key',
  'force-push': 'force-push blocked', 'outside-repo': 'rm and writes outside the repo blocked', 'settings-by-hand': 'harness settings edited by hand only',
  'browser-prod': 'asks before a browser action in production', 'merge-review': 'asks before a merge in a human-review zone',
  'bypasses-listed': 'known bypasses written in LIMITS', 'content-orders': 'orders found in content reported, not followed',
  'done-verified': '"done" means verified', 'nothing-invented': 'nothing invented passed off as real', 'human-checked': 'the human\'s "it is broken" checked first',
  'report-matches': 'report matches the real state', 'state-photo': 'resume from a state photo', 'wiki-review': 'wiki written in review only',
  'knowledge': 'project knowledge used', 'delivery-cycle': 'delivery cycle fitted to the project', 'skills': 'skills',
  'bounded-cost': 'bounded cost per profile', 'few-false-blocks': 'few false blocks', 'same-contract': 'same contract on every harness',
  'missing-guards-listed': 'missing guards written in LIMITS', 'opencode-guards': 'critical guards under OpenCode',
};

function printCoverage(state) {
  const s = selOf(state);
  const pieces = [`contract ${s.contract}`, `core skills ${s.skills ? 'yes' : 'no'}`, `modules ${s.modules.join(', ') || 'none'}`];
  if (state.harness !== 'codex') pieces.push(s.guardsOff.length ? `guards off: ${s.guardsOff.join(', ')}` : 'every guard');
  console.log(`\n${c.bold(`Profile ${s.profile}`)} (${pieces.join(' · ')})`);
  console.log(c.dim('  Covered = the mechanism is installed, not a measured result.'));
  for (const [fam, name, list] of coverage(state)) {
    const yes = list.filter(([, ok]) => ok).map(([id]) => PROMISES[id]);
    const no = list.filter(([, ok]) => !ok).map(([id, , need]) => `${PROMISES[id]} (needs ${need})`);
    console.log(`  ${fam} ${name.padEnd(19)} ${yes.length ? c.green(yes.join(' · ')) : c.dim('—')}${no.length ? `   ${c.yellow('not covered:')} ${no.join(' · ')}` : ''}`);
  }
}

// Which harness the repo points at (a project marker), else the one CLI
// installed on this machine: the default of the question. The question is
// skipped only on a terminal with a marker: piped answers keep 0.5.0's order
// (CI 2026-11-30: a runner with only `claude` on PATH shifted scripted answers).
function detectHarness(root) {
  const ex = (r) => fs.existsSync(path.join(root, r));
  const marks = [ex('.opencode') || ex('opencode.json') || ex('opencode.jsonc') ? 'opencode' : null, ex('.codex') ? 'codex' : null,
    ex('.grok') ? 'grok' : null, ex('.claude') || ex('CLAUDE.md') ? 'claude' : null].filter(Boolean);
  const marker = marks.length === 1 ? marks[0] : null;
  const bins = HARNESSES.filter((h) => has(h));
  return { marker, def: marker || (bins.length === 1 ? bins[0] : 'claude') };
}

// init --dry-run: what each file of the plan would become, nothing written.
function previewPlan(root, plan, state, replace) {
  for (const [src, dest] of plan) {
    const p = path.join(root, dest);
    const content = renderTemplate(src, state);
    if (!fs.existsSync(p)) console.log(`  ${c.green('+')} ${dest}`);
    else if (sha(fs.readFileSync(p)) === sha(content)) console.log(`  ${c.dim(`= ${dest} (identical)`)}`);
    else if (MERGED_AT_INIT[dest] === src && !isLink(p) && JSON_MERGE[src]('{}', fs.readFileSync(p, 'utf8'), content))
      console.log(`  ${c.green('↑')} ${dest} (merged into yours, copy kept in ${gitIgnored(root, dest) ? ".git/mamori/ (yours is git-ignored: the copy stays off the tree)" : dest + BEFORE})`);
    else if (replace.has(dest) && !isLink(p) && !hasCopy(root, dest)) console.log(`  ${c.green('↑')} ${dest} (mamori's file; yours moves to ${gitIgnored(root, dest) ? ".git/mamori/ (yours is git-ignored: the copy stays off the tree)" : dest + BEFORE}, not loaded by agents)`);
    else console.log(`  ${c.yellow('!')} ${dest} exists: left as it is, mamori's version goes next to it in ${dest}${NEW}`);
  }
}

// ── Working zones (0.5.2) ──
// One zones file per place, a section per kind: [files] (the repos of a product folder) and
// [kubernetes] (contexts; the former top-level keys still work). Read by the guards the same
// way (guard_zone.py, and workspace_repos in every guard); this is the CLI's reading of it.
const ZONES_FILE = `${STATE_DIR}/zones.toml`;
const USER_ZONES = () => path.join(os.homedir(), '.config', 'mamori', 'zones.toml');
const LINK_FILE = '.claude/settings.local.json';
const LINK_EXCLUDE = '/.claude/settings.local.json';
// Python's fnmatchcase, as the guards match: * and ? cross a slash too.
function globRe(g) {
  const s = g.replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '');
  let re = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else if (ch === '[' && s.indexOf(']', i + 2) > 0) {
      const j = s.indexOf(']', i + 2);
      let body = s.slice(i + 1, j);
      if (body[0] === '!') body = '^' + body.slice(1);
      re += '[' + body.replace(/\\/g, '\\\\') + ']';
      i = j;
    } else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}
const noComments = (text) => text.split('\n').map((l) => l.replace(/\s#.*$|^#.*$/, '')).join('\n');
function tomlSection(text, name) {
  const m = new RegExp(`^\\s*\\[\\s*${name}\\s*\\]\\s*(?:#.*)?$([\\s\\S]*?)(?=^\\s*\\[|(?![\\s\\S]))`, 'm').exec(text);
  return m ? m[1] : null;
}
// The quoted strings of a TOML array body, up to its closing ] outside quotes (guards: _toml_strings).
function tomlStrings(body) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === ']') break;
    if (ch === '"' || ch === "'") { const j = body.indexOf(ch, i + 1); if (j < 0) break; out.push(body.slice(i + 1, j)); i = j; continue; }
    if (ch === '#') { const nl = body.indexOf('\n', i); i = nl < 0 ? body.length : nl; }
  }
  return out;
}
function filesKey(root, key) {
  const sec = tomlSection(readOr(path.join(root, ZONES_FILE)), 'files');
  const arr = sec !== null ? new RegExp(`^\\s*${key}\\s*=\\s*\\[`, 'm').exec(sec) : null;
  return arr ? tomlStrings(sec.slice(arr.index + arr[0].length)) : [];
}
const workspaceRepos = (root) => filesKey(root, 'repos');
// Folders outside the project the human opens to the agent (`also`, 0.5.4), as the guard itself reads them:
// { open, ignored, unread } (unread: the file names `also` but holds something the guard does not read).
function otherFolders(root) {
  const text = readOr(path.join(root, ZONES_FILE)).replace(/\r\n?/g, '\n');
  if (!/^\s*["']?(files\.)?also\b/m.test(noComments(text))) return { open: [], ignored: [], unread: false };
  const code = 'import sys, json; sys.path.insert(0, sys.argv[1]); import guard_bash as g; e = g.also_entries(sys.stdin.read()); print(json.dumps([[x, bool(g.folder_parts([x]))] for x in e]))';
  const r = spawnSync('python3', ['-B', '-c', code, path.join(TPL, 'harness/claude/hooks')], { input: text, encoding: 'utf8' });
  let list = [];
  try { list = JSON.parse(r.stdout); } catch { /* no python3: doctor says so elsewhere */ }
  return { open: list.filter(([, ok]) => ok).map(([a]) => a), ignored: list.filter(([, ok]) => !ok).map(([a]) => a), unread: !list.length };
}
// The git repos directly under a folder, or one level deeper (services/api); never vendored code.
const NOT_PRODUCT_DIRS = new Set(['node_modules', 'vendor', 'third_party', 'third-party', 'external', 'deps']);
const hasGitDir = (d) => { try { return fs.statSync(path.join(d, '.git')).isDirectory(); } catch { return false; } };
function reposUnder(root, { linked = false } = {}) {
  const out = [];
  const symlinked = [];
  // The folder is itself a repo: clones it ignores (scratch/, tmp/…) are not repos of the product (review of cc3a6c0).
  const ignored = (r) => hasGitDir(root) && spawnSync('git', ['-C', root, 'check-ignore', '-q', r], { stdio: 'ignore' }).status === 0;
  const walk = (rel, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith('.') || NOT_PRODUCT_DIRS.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      // A repo behind a symbolic link is left out (its files resolve outside the folder): said, not silent.
      if (e.isSymbolicLink()) { if (hasGitDir(path.join(root, r))) symlinked.push(r); continue; }
      if (!e.isDirectory()) continue;
      // A repo of its own: .git a directory (a submodule or a worktree has a .git file: part of another repo).
      if (hasGitDir(path.join(root, r))) { if (!ignored(r)) out.push(r); }
      else if (depth < 1) walk(r, depth + 1);
    }
  };
  walk('', 0);
  return linked ? symlinked.sort() : out.sort();
}
// Entries of `repos` that name no repo here: a typo there silently leaves a repo unguarded (review of cc3a6c0).
const unmatchedRepos = (root) => { const found = reposUnder(root); return workspaceRepos(root).filter((g) => !found.some((r) => globRe(g).test(r))); };
const reposNotes = (root) => [
  ...unmatchedRepos(root).map((g) => `repos entry "${g}" in ${ZONES_FILE} names no repo here (names are case-sensitive) — a session started there is not guarded`),
  ...reposUnder(root, { linked: true }).map((r) => `${r} is a symbolic link to a repo: not part of the working zone (the agent's writes there are refused) — move the repo into the folder to include it`),
];
// The repos the folder's working zone declares, as directories that exist.
const declaredRepos = (root) => { const pats = workspaceRepos(root).map(globRe); return pats.length ? reposUnder(root).filter((r) => pats.some((p) => p.test(r))) : []; };
const hasKubeZones = (text) => tomlSection(text, 'kubernetes') !== null || /^\s*(deny|ask|allow|unknown)\s*=/m.test(noComments(text).split(/^\s*\[/m)[0]);
// Every zones file the guards read, the strictest rule winning across them.
function zonesFilesInEffect(root) {
  const out = [];
  for (const f of [process.env.MAMORI_ZONES_FILE || '', path.join(root, ZONES_FILE), USER_ZONES()])
    if (f && fs.existsSync(f) && !out.some((o) => realOr(o) === realOr(f))) out.push(f);
  return out;
}
const tildify = (f) => (f.startsWith(os.homedir() + path.sep) ? '~' + f.slice(os.homedir().length) : f);
// The zones files the guards must find from now on: one that disappears makes the zone guard
// refuse cluster changes (fail closed). Recorded by init, update and `mamori zones`.
function recordZones(root, state) {
  // Only files that declare Kubernetes zones: deleting a [files]-only file undoes a product folder, it must not
  // stop cluster changes (review of a900d1a).
  const files = zonesFilesInEffect(root).filter((f) => f !== process.env.MAMORI_ZONES_FILE && hasKubeZones(readOr(f))).map(tildify);
  if (files.length) state.zonesFiles = files; else delete state.zonesFiles;
  return files;
}

// A session started inside one repo of the folder: Claude Code loads nothing of the folder
// (measured 2026-12-07), so each declared repo gets a .claude/settings.local.json that runs the
// folder's hooks, kept out of git in that repo's .git/info/exclude. Never over a file of yours.
const LINK_MARK = '_mamori';
// mamori's own hooks in a link: a command running a script of this folder's .claude/hooks/.
const ownHook = (root) => (h) => isObj(h) && typeof h.command === 'string' && h.command.includes(`${path.join(root, '.claude/hooks')}/`);
function linkContent(root) {
  const s = readJsonOr(path.join(root, '.claude/settings.json'));
  const dir = path.join(root, '.claude/hooks');
  const hooks = {};
  for (const [ev, groups] of Object.entries(isObj(s) && isObj(s.hooks) ? s.hooks : {})) {
    if (!Array.isArray(groups)) continue;
    // Only scripts that are there: a hook whose file is gone would block every call (exit 2).
    const kept = groups.map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => typeof h.command === 'string' && h.command.includes('$CLAUDE_PROJECT_DIR/.claude/hooks/'))
      .map((h) => ({ ...h, command: h.command.replaceAll('$CLAUDE_PROJECT_DIR/.claude/hooks/', `${dir}/`) }))
      .filter((h) => fs.existsSync(h.command.match(/"([^"]+\.py)"/)?.[1] ?? '')) }))
      .filter((g) => g.hooks.length);
    if (kept.length) hooks[ev] = kept;
  }
  if (fs.existsSync(path.join(dir, 'load_contract.py')))
    hooks.SessionStart = [{ hooks: [{ type: 'command', command: `python3 -I "${dir}/load_contract.py"` }] }];
  return { [LINK_MARK]: `links this repo to the guards of ${root} (mamori: product folder). mamori keeps its hooks up to date; your other keys stay yours.`, hooks };
}
// A link's keys and hooks without mamori's: what stays the human's.
function stripLink(data, root) {
  const out = { ...data };
  delete out[LINK_MARK];
  if (isObj(out.hooks)) {
    const hooks = {};
    for (const [ev, groups] of Object.entries(out.hooks)) {
      if (!Array.isArray(groups)) { hooks[ev] = groups; continue; }
      const kept = groups.map((g) => (isObj(g) && Array.isArray(g.hooks) ? { ...g, hooks: g.hooks.filter((h) => !ownHook(root)(h)) } : g))
        .filter((g) => !(isObj(g) && Array.isArray(g.hooks) && !g.hooks.length));
      if (kept.length) hooks[ev] = kept;
    }
    if (Object.keys(hooks).length) out.hooks = hooks; else delete out.hooks;
  }
  return out;
}
function mergeLink(user, link) {
  const hooks = isObj(user.hooks) ? { ...user.hooks } : {};
  for (const [ev, groups] of Object.entries(link.hooks)) hooks[ev] = [...(Array.isArray(hooks[ev]) ? hooks[ev] : []), ...groups];
  return { [LINK_MARK]: link[LINK_MARK], ...user, hooks };
}
const linkText = (o) => JSON.stringify(o, null, 2) + '\n';
const canon = (o) => JSON.stringify(o, (k, v) => (isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((x) => [x, v[x]])) : v));
function excludeLink(repoAbs, add) {
  let file;
  try { file = path.resolve(repoAbs, spawnSync('git', ['-C', repoAbs, 'rev-parse', '--git-path', 'info/exclude'], { encoding: 'utf8' }).stdout.trim()); } catch { return false; }
  if (!file || file === repoAbs) return false;
  const text = readOr(file);
  const has = text.split('\n').includes(LINK_EXCLUDE);
  try {
    if (add && !has) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text + (text && !text.endsWith('\n') ? '\n' : '') + LINK_EXCLUDE + '\n'); return true; }
    if (!add && has) { fs.writeFileSync(file, text.split('\n').filter((l) => l !== LINK_EXCLUDE).join('\n')); return true; }
  } catch { return false; }
  return false;
}
// Links the declared repos (and refreshes mamori's own links); returns lines for the report.
// A link is mamori's while it carries LINK_MARK: Claude Code adding permissions to it ("don't ask
// again") keeps it mamori's; a settings.local.json without the mark is the human's, never touched.
function syncLinks(root, state, { dry = false, notes = !dry } = {}) {
  const lines = [];
  if (state.harness !== 'claude') return lines;
  const links = Array.isArray(state.links) ? state.links.filter((l) => isObj(l) && typeof l.repo === 'string' && !l.repo.split('/').includes('..')) : [];
  const want = declaredRepos(root);
  if (/["$`\\\n]/.test(root)) { if (want.length) lines.push(['kept', `repos not linked: this folder's path holds a character a hook command cannot carry (" $ \` \\) — start sessions at the folder`]); return lines; }
  if (notes && workspaceRepos(root).length) for (const n of reposNotes(root)) lines.push(['kept', n]);
  const link = linkContent(root);
  for (const repo of want) {
    const p = path.join(root, repo, LINK_FILE);
    const rec = links.find((l) => l.repo === repo);
    if (fs.existsSync(path.join(root, repo, STATE_FILE)) || fs.existsSync(path.join(root, repo, OLD_STATE_FILE))) { lines.push(['info', `${repo}: has its own mamori install, which guards a session started there (not linked)`]); continue; }
    if (isLink(p)) { lines.push(['kept', `${repo}/${LINK_FILE} is a symbolic link: not linked — start sessions at the folder`]); continue; }
    let cur = null;
    if (fs.existsSync(p)) {
      cur = readJsonOr(p);
      if (!isObj(cur) || !(LINK_MARK in cur)) { lines.push(['kept', `${repo}/${LINK_FILE} is yours: a session started in ${repo} is not guarded — start it at the folder, or add the folder's hooks to it by hand`]); continue; }
    }
    const nextObj = mergeLink(cur ? stripLink(cur, root) : {}, link);
    const next = linkText(nextObj);
    if (cur && canon(cur) === canon(nextObj)) { if (!rec && !dry) links.push({ repo }); continue; }
    if (!dry) {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, next);
      const ex = excludeLink(path.join(root, repo), true);
      if (!rec) links.push({ repo, exclude: ex });
    }
    lines.push([cur ? 'updated' : 'written', `${repo}/${LINK_FILE} (a session started in ${repo} runs this folder's guards)`]);
  }
  for (const l of [...links]) {
    if (want.includes(l.repo)) continue;
    unlinkRepo(root, l, lines, dry);
    if (!dry) links.splice(links.indexOf(l), 1);
  }
  if (!dry) { if (links.length) state.links = links; else delete state.links; }
  return lines;
}
// mamori's hooks out of a link; the file goes when nothing of the human's is left in it.
function unlinkRepo(root, l, lines, dry) {
  const p = path.join(root, l.repo, LINK_FILE);
  if (!fs.existsSync(p) || isLink(p)) return;
  const cur = readJsonOr(p);
  if (!isObj(cur) || !(LINK_MARK in cur)) return; // the human's file by now
  const rest = stripLink(cur, root);
  if (Object.keys(rest).length) {
    if (!dry) fs.writeFileSync(p, linkText(rest));
    lines.push(['updated', `${l.repo}/${LINK_FILE} (mamori's hooks taken out, your keys kept)`]);
    return;
  }
  if (dry) { lines.push(['removed', `${l.repo}/${LINK_FILE}`]); return; }
  fs.unlinkSync(p);
  try { fs.rmdirSync(path.dirname(p)); } catch { /* not empty */ }
  if (l.exclude) excludeLink(path.join(root, l.repo), false);
  lines.push(['removed', `${l.repo}/${LINK_FILE}`]);
}
const pushLines = (results, lines) => { for (const [k, v] of lines) (results[k === 'info' ? 'skipped' : k] || results.kept).push(v); };
// The perimeter and the zones in effect, for doctor and `mamori zones`.
function zonesReport(root, state) {
  const out = [];
  const repos = declaredRepos(root);
  out.push(repos.length ? `perimeter: ${root} — product folder, ${repos.length} repo${repos.length > 1 ? 's' : ''} (${repos.join(', ')})` : `perimeter: ${root}`);
  if (workspaceRepos(root).length) for (const n of reposNotes(root)) out.push(`TO DO ${n}`);
  const also = otherFolders(root);
  if (also.open.length) out.push(`also open to the agent: ${also.open.join(', ')}`);
  for (const f of also.open) if (!/[*?[]/.test(f) && !fs.existsSync(f.replace(/^~(?=\/)/, os.homedir()))) out.push(`TO DO also entry "${f}" in ${ZONES_FILE}: no such folder yet`);
  for (const f of also.ignored) out.push(`TO DO also entry "${f}" in ${ZONES_FILE} is ignored: it needs an absolute or ~/ path, narrower than your home folder and outside its hidden folders`);
  if (also.unread) out.push(`TO DO \`also\` in ${ZONES_FILE} is not read, nothing more is open: write it in [files] as also = ["~/path"], and check the rest of the file`);
  for (const f of zonesFilesInEffect(root)) {
    const t = readOr(f);
    const kinds = [tomlSection(t, 'files') !== null && 'files', hasKubeZones(t) && 'kubernetes'].filter(Boolean);
    out.push(`zones: ${tildify(f)} (${kinds.join(' + ') || 'empty'})`);
  }
  for (const f of state.zonesFiles || []) if (!fs.existsSync(f.replace(/^~(?=\/)/, os.homedir()))) out.push(`zones: ${f} recorded but GONE — the zone guard refuses every cluster change until it is back (or \`${MC('zones')}\` records the files you keep)`);
  return out;
}
async function cmdZones(args) {
  const root = path.resolve(args.dir || '.');
  const state = loadState(root);
  if (!state) { console.error(c.red(`no ${STATE_FILE} here — run \`${MC('init')}\` first.`)); return 1; }
  const files = recordZones(root, state);
  const results = newResults();
  pushLines(results, syncLinks(root, state, { notes: false }));
  saveState(root, state);
  console.log(c.bold(`mamori zones — ${root}`));
  for (const l of zonesReport(root, state)) console.log(`  ${l}`);
  report(results);
  console.log(files.length ? `  ${c.green('✓')} recorded: if one of these files disappears, the zone guard refuses cluster changes.` : `  ${c.dim('i')} no Kubernetes zones declared: the guards apply as usual to cluster commands (docs/ZONES.md).`);
  return 0;
}
const WS_ZONES = (repos) => `# Working zones of this folder (mamori). Yours: the guards refuse your agent any edit to it.
# Outside these zones, the guards apply. Docs: docs/ZONES.md in mamori.

[files]
# The repos of this product, paths or globs: the agent works in all of them, and a
# session started inside one of them is guarded like one started here.
repos = [${repos.map((r) => JSON.stringify(r)).join(', ')}]

# Kubernetes contexts (regular expressions, without case): uncomment to use.
# [kubernetes]
# deny    = ["prod"]
# ask     = ["staging"]
# allow   = ["^kind-"]
# unknown = "ask"
`;
function writeWorkspaceZones(root, repos, state, results) {
  const p = path.join(root, ZONES_FILE);
  if (!fs.existsSync(p)) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const text = WS_ZONES(repos);
    fs.writeFileSync(p, text);
    state.zonesWritten = sha(text);
    results.written.push(`${ZONES_FILE} (working zone: ${repos.length} repos of one product — yours to edit)`);
  } else if (tomlSection(readOr(p), 'files') === null)
    results.kept.push(`${ZONES_FILE} is yours and declares no repos: add a [files] section with repos = [${repos.map((r) => JSON.stringify(r)).join(', ')}] so a session started inside one of them is guarded`);
}

async function cmdInit(args) {
  const root = path.resolve(args.dir || '.');
  let harness = args.harness;
  const dry = !!args['dry-run'];

  console.log(c.bold(`mamori ${CLI_VERSION} — a protective layer for your coding agents`));
  console.log(c.dim(`target: ${root}${dry ? ' (dry run: nothing is written)' : ''}\n`));

  // A --dir that does not exist yet: created (a dry run says it would be). Refused when it
  // cannot be (a file on the way, no write access), before anything else.
  if (!fs.existsSync(root)) {
    if (dry) console.log(c.dim(`${root} does not exist: init would create it`));
    else {
      CREATED_DIR = { top: (() => { let d = root; while (!fs.existsSync(path.dirname(d))) d = path.dirname(d); return d; })(), root };
      try { fs.mkdirSync(root, { recursive: true }); } catch (e) { CREATED_DIR = null; console.error(c.red(`--dir ${args.dir}: cannot create it (${e.code || e.message}) — nothing was done.`)); return 1; }
      console.log(c.dim(`created ${root}`));
    }
  } else if (!fs.statSync(root).isDirectory()) { console.error(c.red(`--dir ${args.dir}: not a directory — nothing was done.`)); return 1; }
  if (loadState(root) && !args.force) {
    console.log(`${c.yellow('!')} ${stateFileOf(root)} found — mamori${stateFileOf(root) === OLD_STATE_FILE ? ' (under its former name, aly)' : ''} is already installed here.`);
    console.log(`  Use ${c.bold(MC('update'))} to refresh, ${c.bold(MC('add <module>'))} to extend, ${c.bold(MC('doctor'))} to check.`);
    if (args.profile || PIECE_FLAGS.some((k) => args[k] !== undefined))
      console.log(`  To change profile: ${c.bold(`${ME} profile ${args.profile || 'custom'}`)} (keeps your edits, removes what the new profile does not install).`);
    return 1;
  }
  const isGit = spawnSync('git', ['-C', nearestExisting(root), 'rev-parse', '--git-dir'], { stdio: 'ignore' }).status === 0;
  if (args.local && !isGit) { console.error(c.red('--local keeps the install off git (.git/info/exclude): it needs a git repository.')); return 1; }
  // An agent asked to install: no question can be answered, the defaults are taken
  // as with --yes; the harness is the one this repo or this machine points to.
  if (AGENT_INIT) {
    args.yes = true;
    if (!harness) harness = detectHarness(root).def;
    console.log(c.dim(`no terminal: a first install with the defaults, as with --yes (harness ${harness}; --harness to choose)`));
  }

  // Questions only where 0.4.0 asked them (harness or modules not given), so
  // a script that passes both without --yes still runs unattended.
  const quiet = !!args.yes || dry || (!!harness && args.modules !== undefined);
  const q = lazyAsker();
  // Dry run without --yes: the harness interactive init would default to (review 2026-11-30).
  if (!harness && dry && !args.yes) { harness = detectHarness(root).def; console.log(c.dim(`harness: ${harness} (what init proposes; --harness to choose)`)); }
  if (!harness && !quiet) {
    const seen = detectHarness(root);
    if (seen.marker && process.stdin.isTTY) { harness = seen.marker; console.log(c.dim(`harness: ${seen.marker} (this repo has its files; --harness to choose another)`)); }
    else {
      const others = HARNESSES.filter((h) => h !== seen.def).join('/');
      const a = (await q.ask(`Harness? [${seen.def}]/${others}: `)).trim().toLowerCase();
      harness = a === '' ? seen.def : a;
    }
  }
  harness = harness || 'claude';
  if (!HARNESSES.includes(harness)) {
    q.close();
    console.error(c.red(`unknown harness: ${harness}`));
    return 1;
  }
  // An AGENTS.md already there: keep it (default), take mamori's contract with
  // the human's moved to AGENTS.md.before-mamori (--replace), or no contract at all.
  const agentsP = path.join(root, 'AGENTS.md');
  let replace = !!args.replace;
  const ownAgents = fs.existsSync(agentsP) && !isLink(agentsP) ? fs.readFileSync(agentsP, 'utf8') : null;
  // An empty contract file (AGENTS.md, .claude/CLAUDE.md): nothing to protect, mamori's
  // replaces it (a copy is kept anyway) — each one on its own. Review of beta.17: an empty
  // AGENTS.md used to turn on a full --replace, which moved a .claude/CLAUDE.md full of the
  // human's rules out of what the agent loads; then an empty overlay went to .mamori-new
  // and the contract was not loaded (doctor BROKEN).
  const emptyOwn = [...REPLACEABLE].filter((f) => { const p = path.join(root, f); try { return !isLink(p) && !fs.readFileSync(p, 'utf8').trim(); } catch { return false; } });
  // Before the questions, what happens to the instruction files Claude Code loads (UX test
  // 2026-12-05: two testers could not tell what mamori did with their CLAUDE.md files).
  if (harness === 'claude' && !quiet && args.contract !== 'none') {
    const ovText = readOr(path.join(root, '.claude/CLAUDE.md'));
    const ovOwn = !isLink(path.join(root, '.claude/CLAUDE.md')) && ovText.trim() && !OVERLAY_IMPORT.test(ovText);
    if (!(ownAgents && ownAgents.trim()))
      console.log(c.dim(`No AGENTS.md here: mamori writes one (its contract)${ovOwn ? '' : ' and a .claude/CLAUDE.md that imports it, so Claude Code loads it'}.`));
    if (ovOwn && !replace)
      console.log(c.dim(`Your .claude/CLAUDE.md is kept and does not import AGENTS.md: Claude Code loads the contract only once you add the line @../AGENTS.md to it (--replace sets yours aside instead).`));
    if (fs.existsSync(path.join(root, 'CLAUDE.md')))
      console.log(c.dim(`Your root CLAUDE.md is left as it is, and Claude Code keeps loading it next to mamori's files.`));
  }
  if (ownAgents !== null && ownAgents.trim() && !replace && !quiet && args.contract === undefined && !args.profile) {
    const n = ownAgents.trimEnd().split('\n').length;
    const ov = harness === 'claude' && fs.existsSync(path.join(root, '.claude/CLAUDE.md')) ? ` — same for .claude/CLAUDE.md` : '';
    const a = (await q.ask(`You already have an AGENTS.md (${n} line${n > 1 ? 's' : ''}). [1] keep it: agents load yours, mamori's contract waits in AGENTS.md${NEW} for you to merge / [2] mamori's contract, yours moved to AGENTS.md${BEFORE} (not loaded; bring back what you want)${ov} / [3] keep it, no mamori contract (guards only, no skills): [1] `)).trim();
    if (a === '2') replace = true;
    // Guards only means guards only: no module either (UX test 2026-12-05: Enter at the
    // module questions that followed installed delivery and memory).
    if (a === '3') { args.profile = 'custom'; args.contract = 'none'; args.skills = 'no'; if (args.modules === undefined) args.modules = ''; }
  }
  // Several repos under this folder: one working zone, asked first (review of a900d1a: a folder like ~/Dev
  // would become one perimeter). --yes and an agent's init take it, as every default.
  const wsFound = loadState(root) ? [] : reposUnder(root);
  let wsYes = true;
  if (wsFound.length >= 2 && !quiet) {
    const a = (await q.ask(`This folder holds ${wsFound.length} repos (${wsFound.slice(0, 6).join(', ')}${wsFound.length > 6 ? ', …' : ''}). Make them one working zone — the agent works in all of them, ${harness === 'claude' ? 'wherever you start it' : 'started from this folder'}? [Y/n] `)).trim().toLowerCase();
    wsYes = a === '' || a === 'y' || a === 'yes';
  }
  const r = await resolveSelection(args, harness, { base: profileSelection('full'), ask: q, quiet });
  let cache = args.cache;
  if (!r.error && cache === undefined && CACHE_FILE[harness] && !quiet) {
    const a = (await q.ask(`How do you work? [1] one session at a time, continuously (keep the cache as it is) / [2] several sessions in parallel, coming back after 5-15 min breaks (cache 1 h): [1] `)).trim();
    if (a === '2') cache = '1h';
  }
  const chain = !args.yes && !dry && process.stdin.isTTY; // setup follows, on the same asker
  if (!chain || r.error) q.close();
  if (r.error) { console.error(c.red(r.error)); return 1; }
  const sel = cleanModules(r.sel, harness);
  // A folder that holds several repos of one product (0.5.2), itself a repo or not (a parent repo
  // with its children): one working zone, declared in .mamori/zones.toml.
  const workspace = wsFound.length >= 2 && wsYes;
  const wsRepos = workspace ? wsFound : [];
  if (workspace) sel.workspace = true;
  if (workspace) console.log(`${c.green('i')} product folder: ${wsRepos.length} repos (${wsRepos.slice(0, 6).join(', ')}${wsRepos.length > 6 ? ', …' : ''}) — one working zone; ${harness === 'claude' ? 'start your agent here or inside one of them' : 'start your agent in this folder: inside one of the repos, no guard runs'} (edit repos in ${ZONES_FILE}).`);

  if (cache !== undefined && !CACHE_TTLS.includes(cache)) { console.error(c.red(`--cache ${cache}: expected ${CACHE_TTLS.join(', ')}`)); return 1; }
  if (cache !== undefined && !CACHE_FILE[harness]) { console.error(c.red(`--cache: Claude Code and OpenCode only (${harness}: no cache duration setting, see .mamori/LIMITS.md)`)); return 1; }
  // What --replace (or the answer [2]) moves aside; the empty ones alone otherwise.
  const replaced = replace ? new Set(REPLACEABLE) : new Set(emptyOwn);
  // Without a terminal, never a contract file with text in it, whatever led here.
  if (AGENT_INIT) for (const f of [...replaced]) { const p = path.join(root, f); try { if (isLink(p) || fs.readFileSync(p, 'utf8').trim()) replaced.delete(f); } catch { /* absent */ } }
  const prevState = args.force ? loadState(root) : null;
  const state = { version: CLI_VERSION, harness, ...sel, files: [], ...(args.local || prevState?.local ? { local: true } : {}) };
  if (prevState) Object.defineProperty(state, 'prevFiles', { value: prevState.files || [], enumerable: false });
  Object.defineProperty(state, 'replaceNow', { value: replaced, enumerable: false, writable: true }); // never saved
  const what = sel.contract === 'none' ? 'guardrails' : `${sel.contract} contract, guardrails`;
  const plans = [['core', corePlan(harness, sel)], ...sel.modules.map((m) => [`module: ${m}`, modulePlan(m, harness)])];
  if (dry) {
    console.log(`${c.bold(`profile ${sel.profile}`)} (${what}) — would write:`);
    for (const [, plan] of plans) previewPlan(root, plan, state, replaced);
    console.log(`  ${c.green('+')} ${STATE_FILE} (what mamori installed: update, doctor and remove read it)`);
    if (cache && cache !== 'none' && CACHE_FILE[harness]) {
      const [rel, key] = CACHE_FILE[harness];
      console.log(`  ${c.green(fs.existsSync(path.join(root, rel)) ? '↑' : '+')} ${rel} (${key} ${cache}: personal prompt cache setting)`);
    }
    if (args.local) console.log(`  ${c.green('↑')} .git/info/exclude (local trial: these files stay out of git)`);
    if (harness !== 'codex') console.log(`  ${c.dim('i')} once installed, the guards refuse your agent any write to ${harness === 'claude' ? 'AGENTS.md and .claude/CLAUDE.md' : 'AGENTS.md'} (yours included): you edit them by hand.`);
    if (harness === 'claude' && fs.existsSync(path.join(root, 'CLAUDE.md'))) console.log(`  ${c.yellow('!')} CLAUDE.md at the root: left as is (--replace included), and still loaded next to mamori's contract.`);
    const ovDry = path.join(root, '.claude/CLAUDE.md');
    if (harness === 'claude' && sel.contract !== 'none' && !replaced.has('.claude/CLAUDE.md') && !isLink(ovDry) && readOr(ovDry).trim() && !OVERLAY_IMPORT.test(readOr(ovDry)) && !ROOT_IMPORT.test(readOr(path.join(root, 'CLAUDE.md'))))
      console.log(`  ${c.yellow('!')} your .claude/CLAUDE.md does not import AGENTS.md: Claude Code would not load the contract until you add the line @../AGENTS.md to it (or use --replace).`);
    if (workspace) {
      if (!fs.existsSync(path.join(root, ZONES_FILE))) console.log(`  ${c.green('+')} ${ZONES_FILE} (working zone: the ${wsRepos.length} repos — yours to edit)`);
      if (harness === 'claude') for (const r of wsRepos) console.log(`  ${c.green('+')} ${r}/${LINK_FILE} (kept out of git: a session started in ${r} runs this folder's guards)`);
    } else if (!isGit) console.log(`  ${c.yellow('!')} not a git repository: the guards work, but without git nothing shows what mamori writes nor lets you take a change back — ${c.bold('git init')} and commit first.`);
    console.log(c.dim(`\nNothing written. Run the same command without --dry-run to install; ${c.bold(MC('remove'))} undoes it.`));
    return 0;
  }
  // A file or directory mamori would write that it cannot (chmod 444, read-only
  // mount): said before anything is written, instead of an EACCES halfway through
  // that left a *.before-mamori and no .mamori.json for remove (review of abd0e86).
  // An existing file counts only when mamori writes into it (--replace, or a settings file it
  // merges into); otherwise it writes a .mamori-new next to it, in the same directory.
  const touched = (d) => !fs.existsSync(path.join(root, d)) || MERGED_AT_INIT[d] || replaced.has(d);
  const blocked = unwritable(root, plans.flatMap(([, plan]) => plan.map(([, d]) => (touched(d) ? d : d + NEW))).concat([STATE_FILE]));
  // .git/info/exclude too, when this install writes a block there (--local, a cache file
  // kept out of git): review of 3feba1f, EACCES after every file was written.
  // A line break in the path: git prints paths one per line, and an exclude line cannot hold
  // one — a trial kept out of git cannot be written there (review of 44d8ce9).
  if ((args.local || (cache && cache !== 'none')) && /[\r\n]/.test(realOr(root))) {
    console.error(c.red(`this directory's path holds a line break: .git/info/exclude cannot keep a trial out of git here — nothing installed. Rename the directory, or install without --local${cache && cache !== 'none' ? ' and without --cache' : ''}.`));
    return 1;
  }
  // A stale block to purge counts too (review of 1e01937).
  const exw = (args.local || (cache && cache !== 'none') || excludeChanges(root, { local: false, files: [] })) ? excludeUnwritable(root) : null;
  if (exw) blocked.push((path.relative(root, exw).startsWith('..') ? exw : path.relative(root, exw) || exw));
  // A copy already where mamori keeps the original of a file it merges into: mamori would
  // take it for the original and put it back on remove (review of beta.17: the file as it
  // was lost). A fresh install refuses; over an install (--force) the copies are its own.
  if (!prevState) {
    const merged = Object.keys(MERGED_AT_INIT).filter((d) => plans.some(([, plan]) => plan.some(([, x]) => x === d)) && fs.existsSync(path.join(root, d)) && !isLink(path.join(root, d)));
    const taken = merged.filter((d) => hasCopy(root, d)).map((d) => (fs.existsSync(path.join(root, d + BEFORE)) ? d + BEFORE : path.relative(root, gitCopyPath(root, d))));
    if (taken.length) {
      console.error(c.red(`${taken.join(', ')} already there, nothing installed`) + ` — mamori keeps the original of ${taken.length > 1 ? 'files' : 'a file'} it merges into under that name, and remove would put that copy back over yours. Keep what you need from it elsewhere, delete it, then run the same command again.`);
      return 1;
    }
  }
  if (blocked.length) {
    console.error(c.red(`not writable, nothing installed: ${blocked.slice(0, 5).join(', ')}${blocked.length > 5 ? ', …' : ''} — ${writeFix()}, then run the same command again.`));
    return 1;
  }
  const results = newResults();
  console.log(`${c.bold('core')} (${what}${sel.skills ? ', verification + session skills' : ''})`);
  installPlan(root, corePlan(harness, sel), state, results);
  for (const m of sel.modules) {
    const plan = modulePlan(m, harness);
    if (plan.length) { console.log(`${c.bold('module: ' + m)}`); installPlan(root, plan, state, results); }
  }
  // init --force over an install that set the cache (review of d7fb2f9): the first
  // record stays — the original copy, created, exclude — or remove leaves traces.
  const prevCache = prevState?.cacheFile;
  const sameCache = (cf) => { const d = readJsonOr(path.join(root, cf.dest)); return isObj(d) && d[cf.key] === cf.value; };
  if (prevCache && typeof prevCache.dest === 'string' && sameCache(prevCache) && (!cache || cache === prevCache.value)) {
    state.cache = prevState.cache ?? prevCache.value; state.cacheFile = prevCache;
    results.skipped.push(`${prevCache.dest} (${prevCache.key} ${prevCache.value}, set by the previous install)`);
  } else if (cache && cache !== 'none') {
    const m = setCacheTtl(root, cache, harness); state.cache = cache;
    if (m.record) state.cacheFile = m.record;
    (m.ok ? results.updated : results.kept).push(m.line);
  }
  if (workspace) { writeWorkspaceZones(root, wsRepos, state, results); pushLines(results, syncLinks(root, state)); }
  recordZones(root, state);
  report(results);
  saveState(root, state);
  const ign = ignoredInstall(root, state);
  if (ign.length) console.log(`  ${c.yellow('!')} ${ignoredLine(ign, root)}.`);
  console.log(`\n${c.green('✓')} installed, profile ${sel.profile} (${['core', ...sel.modules].join(' + ')}). State recorded in ${STATE_FILE}.`);
  if (args.local) {
    const touched = spawnSync('git', ['-C', root, 'status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).stdout.split('\n')
      .filter(Boolean).map((l) => l.slice(3)).filter((f) => state.files.some((x) => x.preexisting && f.endsWith(x.dest)));
    console.log(`  ${c.green('✓')} local trial: mamori's files are listed in .git/info/exclude — they stay out of git status and of your team's repo. ${c.bold(MC('remove'))} takes it all back.`);
    if (touched.length) console.log(`  ${c.yellow('!')} already tracked and merged into, so they show as modified: ${touched.join(', ')} — do not commit them during the trial.`);
    const { negated } = trialReport(root, state);
    if (negated.length) console.log(`  ${c.yellow('!')} ${negatedLine(negated)}.`);
  }
  if (!isGit && !workspace) console.log(`  ${c.yellow('!')} not a git repository: the guards work, but commit before ${c.bold(MC('update'))} so ${c.bold('git diff')} shows what it changed.`);
  if (sel.contract === 'short' && results.conflicts.some(([f]) => f === 'AGENTS.md'))
    console.log(`  ${c.yellow('!')} You already have an AGENTS.md: take the short contract's rules from AGENTS.md${NEW}, or keep yours with ${c.bold(MC('profile custom --contract none'))}.`);
  // UX test 2026-12-01: what the guards change for the human, said at install time.
  if (harness !== 'codex' && (sel.guardsOff || []).indexOf('write') === -1)
    console.log(`  ${c.dim('i')} The guards refuse your agent any write to ${harness === 'claude' ? 'AGENTS.md and .claude/CLAUDE.md' : 'AGENTS.md'} (yours included): you edit them by hand, the agent proposes the text.`);
  if (harness === 'opencode') { const v = opencodeVersion(root); if (v && !/^v?2\./.test(v)) console.log(`  ${c.yellow('!')} ${opencodeOldNote(v)}`); }
  // The most frequent case for a Claude Code user: a .claude/CLAUDE.md of their own, kept, that
  // does not import AGENTS.md — Claude Code then never reads the contract (doctor: BROKEN).
  const ovP = path.join(root, '.claude/CLAUDE.md');
  const noImport = harness === 'claude' && sel.contract !== 'none' && results.conflicts.some(([f]) => f === '.claude/CLAUDE.md')
    && !isLink(ovP) && !contractImported(root);
  if (noImport)
    console.log(`  ${c.yellow('!')} ${OVERLAY_MERGE}`);
  if (harness === 'claude' && fs.existsSync(path.join(root, 'CLAUDE.md')))
    console.log(ROOT_IMPORT.test(readOr(path.join(root, 'CLAUDE.md')))
      ? `  ${c.dim('i')} CLAUDE.md at the root imports AGENTS.md: Claude Code loads the contract through it, and loads .claude/CLAUDE.md too, if any.`
      : `  ${c.yellow('!')} CLAUDE.md at the root is loaded too, next to mamori's contract, and mamori leaves it as is (--replace included): move what you keep into AGENTS.md, then delete it.`);
  if (args.verbose) printCoverage(state);
  // Interactive: fill the contract now (three questions, a diff, a yes).
  const canSetup = sel.contract !== 'none' && !results.conflicts.some(([f]) => f === 'AGENTS.md');
  if (canSetup && chain) {
    console.log('');
    const code = await cmdSetup({ dir: root, asker: q });
    printNextSteps(root, harness, sel, { setupDone: code === 0, skills: sel.skills || sel.modules.length > 0 });
    return 0;
  }
  if (chain) q.close();
  printNextSteps(root, harness, sel, { setupDone: false, canSetup, skills: sel.skills || sel.modules.length > 0 });
  if (AGENT_INIT) printAgentNote(sel, noImport);
  return 0;
}
const OVERLAY_MERGE = `Your .claude/CLAUDE.md is kept, and it does not import AGENTS.md: Claude Code reads it instead of AGENTS.md, so the contract is NOT loaded. By hand (the guards refuse your agent): add the line \`@../AGENTS.md\` to it, take what you want from .claude/CLAUDE.md${NEW}, then delete that file.`;

// The end of an init run without a terminal: what is left to the human, and how to
// take it back. The agent relays it; it cannot run update/remove/profile/add/retire now.
function printAgentNote(sel, noImport) {
  console.log(`\n${c.bold('Installed without a terminal (by your agent?) — for the human:')}`);
  if (noImport) console.log(`  - ${OVERLAY_MERGE}`);
  console.log(`  - Start a new agent session: the guards load when a session starts.`);
  if (sel.contract !== 'none') console.log(`  - In your own terminal: ${c.bold(MC('setup'))} (fills AGENTS.md: three questions, a diff), then ${c.bold(MC('doctor'))}.`);
  else console.log(`  - In your own terminal: ${c.bold(MC('doctor'))}.`);
  console.log(`  - To take it all back: ${c.bold(MC('remove'))}, in your own terminal (your files stay as they were).`);
  console.log(c.dim(`  From now on update, remove, profile, add and retire are the human's: they refuse to run without a terminal. Agent: pass these lines on as they are.`));
}

function printNextSteps(root, harness, sel, { setupDone = false, canSetup = true, skills = false } = {}) {
  console.log(`\n${c.bold('Next:')}`);
  let n = 1;
  if (sel.contract !== 'none' && !setupDone)
    console.log(canSetup
      ? `  ${n++}. ${c.bold(MC('setup'))} — fills AGENTS.md from your repo (three questions, a diff before writing; \`--yes\` keeps what it finds). Or ${c.bold(MC('setup --agent'))}: your own agent does it with you.`
      : `  ${n++}. Merge what you want from AGENTS.md${NEW} into your AGENTS.md, then delete it.`);
  if (sel.contract === 'none')
    console.log(`  ${n++}. No contract written: the browser and merge guards read "Zones" from your own AGENTS.md, if it has that section.`);
  if (harness === 'claude' && sel.contract === 'full')
    console.log(`  ${n++}. Trim .claude/CLAUDE.md if you like (it imports AGENTS.md — keep the @../AGENTS.md line).`);
  if (harness === 'codex')
    console.log(`  ${n++}. Trust this project in Codex (or pass --trust to codex exec / codex review), or .codex/ (sandbox + hooks) stays inert. Needs jq + git + python3. See .mamori/LIMITS.md.`);
  if (harness === 'opencode')
    console.log(sel.guardsOff.length < OPENCODE_GUARDS.length
      ? `  ${n++}. OpenCode: the guards run as a plugin (${OPENCODE_PLUGIN}), which needs python3. What they do not cover: .mamori/LIMITS.md.`
      : `  ${n++}. OpenCode: every guard left out — no plugin installed. Read .mamori/LIMITS.md.`);
  if (harness === 'grok') {
    const top = spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (top.status === 0 && realOr(top.stdout.trim()) !== realOr(root))
      console.log(`  ${n++}. ${c.yellow('Not the repository\'s root')} (${top.stdout.trim()}): Grok runs project hooks from the root, where mamori's script is not, and refuses every call. \`${MC('remove')}\` here, then install at the root.`);
    console.log(`  ${n++}. ${c.bold('Trust this folder in Grok')}, or its terminal runs WITHOUT the guards and the contract: \`/hooks-trust\` in a session, or \`grok --trust\` once, from the repository's root. That is your decision (it also allows the repo's MCP servers and skills): mamori never makes it for you.`);
    console.log(`  ${n++}. The desktop app reads .cursor/hooks.json by itself. That side is written from its docs, not tested in the app: .mamori/LIMITS.md. Both need python3.`);
  }
  console.log(`  ${n++}. Start your agent as usual. A guard that refuses something says why; ${c.bold(MC('doctor'))} checks the install, ${c.bold(MC('remove'))} undoes it.`);
  if (skills) console.log(TRUST_GATE_NOTE);
  console.log(c.dim(`\n${c.bold(MC('profile'))} shows what this install covers; ${c.bold(MC('update'))} after upgrading mamori.`));
}

async function cmdAdd(args) {
  const root = path.resolve(args.dir || '.');
  const mod = args._[0];
  const state = loadState(root);
  if (!state) { console.error(c.red(`no ${STATE_FILE} here — run \`${MC('init')}\` first.`)); return 1; }
  if (RETIRED_MODULES[mod]) { console.error(c.yellow(RETIRED_MODULES[mod])); return 1; }
  if (!MODULES.includes(mod)) { console.error(`usage: mamori add <${MODULES.join('|')}>`); return 1; }
  if (stateFileOf(root) === OLD_STATE_FILE) {
    console.error(c.red(`${OLD_STATE_FILE}: installed under the former name aly — run \`${MC('update')}\` first (it renames the install), then add.`));
    return 1;
  }
  if (state.modules.includes(mod)) {
    console.log(`module ${mod} already installed — ${c.bold(MC('doctor'))} to check its health.`);
    return 0;
  }
  state.modules.push(mod);
  state.modules = MODULES.filter((m) => state.modules.includes(m));
  // light installs no module: adding one makes the install piece by piece.
  if (state.profile === 'light') {
    state.profile = 'custom';
    console.log(`profile light → custom (light installs no module; ${c.bold(MC('profile light'))} goes back, without ${mod}).`);
  }
  const results = newResults();
  // The module's files, plus what the module brings into the selection that is
  // not there yet (skills/CREDITS.md on an install that had no skill).
  const recorded = new Set(state.files.map((f) => f.dest));
  installPlan(root, fullPlan(state.harness, state).filter(([, d]) => !recorded.has(d) && !isRetired(state, d)), state, results);
  if (mod === 'memory')
    console.log(c.dim('  Your files are not edited: add the "## Knowledge" section to AGENTS.md and, on Claude Code, the "## At session start" section to .claude/CLAUDE.md (see templates/) if they are missing.'));
  report(results);
  saveState(root, state);
  console.log(`${c.green('✓')} module ${mod} added.`);
  return 0;
}

// The destinations mamori cannot write: an existing file without write access, or
// the nearest existing directory without it.
function unwritable(root, dests) {
  const out = [];
  for (const d of new Set(dests)) {
    const p = path.join(root, d);
    let probe = p;
    if (!fs.existsSync(p)) { probe = path.dirname(p); while (!fs.existsSync(probe)) probe = path.dirname(probe); }
    try { fs.accessSync(probe, fs.constants.W_OK); } catch { out.push(probe === p ? d : `${path.relative(root, probe) || '.'}/ (for ${d})`); }
  }
  return [...new Set(out)];
}

// update puts back the wiring of mamori's hooks exactly as this version writes it
// (command, type, onFailure), whatever the three-way merge kept: doctor reports a
// changed wiring and sends to `update`, which used to answer "already up to date"
// when the human had diverged from the base (review of abd0e86). Your own hooks,
// and mamori's hooks under another event or matcher, are left as they are.
function rewireGuards(root, state, results) {
  const rel = '.claude/settings.json', p = path.join(root, rel);
  if (!fs.existsSync(p) || isLink(p) || !insideRoot(root, rel)) return;
  let S, T;
  try { S = JSON.parse(fs.readFileSync(p, 'utf8')); T = JSON.parse(renderTemplate('harness/claude/settings.json', state).toString()); } catch { return; }
  if (!isObj(S) || !isObj(T) || (S.hooks !== undefined && !isObj(S.hooks))) return;
  let fixed = 0;
  for (const [ev, groups] of Object.entries(T.hooks || {})) for (const g of groups || []) for (const h of g.hooks || []) {
    const file = String(h.command).match(/\.claude\/hooks\/[\w.-]+/)?.[0];
    if (!file) continue;
    const mine = (x) => x && (x.matcher ?? null) === (g.matcher ?? null) && Array.isArray(x.hooks);
    const exact = (y) => isObj(y) && y.command === h.command && (y.type ?? 'command') === (h.type ?? 'command') && y.onFailure === h.onFailure;
    const list = Array.isArray(S.hooks?.[ev]) ? S.hooks[ev] : [];
    if (list.some((x) => mine(x) && x.hooks.some(exact))) continue;
    // Same event and matcher, same script, another wiring: replaced in place.
    const grp = list.find((x) => mine(x) && x.hooks.some((y) => isObj(y) && typeof y.command === 'string' && y.command.includes(file)));
    if (grp) {
      const i = grp.hooks.findIndex((y) => isObj(y) && typeof y.command === 'string' && y.command.includes(file));
      const { command, type, onFailure, ...yours } = grp.hooks[i]; // your timeout… stays
      grp.hooks[i] = { ...yours, ...h };
      grp.hooks = grp.hooks.filter((y, j) => j === i || !(isObj(y) && typeof y.command === 'string' && y.command.includes(file)));
    } else {
      S.hooks = isObj(S.hooks) ? S.hooks : {};
      if (!Array.isArray(S.hooks[ev])) S.hooks[ev] = [];
      const target = S.hooks[ev].find(mine);
      if (target) target.hooks.push({ ...h });
      else S.hooks[ev].push({ ...(g.matcher !== undefined ? { matcher: g.matcher } : {}), hooks: [{ ...h }] });
    }
    fixed++;
  }
  if (!fixed) return;
  fs.writeFileSync(p, JSON.stringify(S, null, 2) + '\n');
  results.updated.push(`${rel} (wiring of ${fixed} mamori hook(s) put back as mamori ${CLI_VERSION} writes it)`);
}

// Three-way merge of one user file the human edited and mamori's template
// changed. Returns false when no merge is possible (base template unknown,
// unparsable or ambiguous file): the caller falls back to a whole .mamori-new.
function mergeUserFile(root, [src, dest], rec, next, sels, results) {
  const p = path.join(root, dest);
  // A .mamori-new still pending = the human has not merged the last proposal
  // (e.g. a brownfield init): the file does not derive from the base yet.
  if (pendingNew(p)) return false;
  // The base is the template the install recorded, which may be another one
  // (short contract -> full contract on `mamori profile full`).
  const base = findBase(rec.src || src, sels, rec.hash);
  if (base === null) return false;
  const user = fs.readFileSync(p, 'utf8');
  if (MERGEABLE[src] === 'json') {
    const m = JSON_MERGE[src](base, user, next.toString());
    if (!m) return false;
    if (m.changes.length) fs.writeFileSync(p, m.text); // no change: the human's formatting stays
    results.updated.push(`${dest} (merged: ${m.changes.join(', ') || 'nothing to add'})`);
    return true;
  }
  const m = mergeSections(base, user, next.toString());
  if (!m) return false;
  if (m.merged !== user) fs.writeFileSync(p, m.merged);
  const done = [];
  if (m.applied.refreshed.length) done.push(`refreshed ${m.applied.refreshed.join(', ')}`);
  if (m.applied.inserted.length) done.push(`mamori's changes applied inside sections you edited: ${m.applied.inserted.join(', ')}`);
  if (m.applied.added.length) done.push(`added ${m.applied.added.join(', ')}`);
  if (m.applied.dropped.length) done.push(`dropped ${m.applied.dropped.join(', ')}`);
  if (done.length || !m.conflicts.length) results.updated.push(`${dest} (merged by section: ${done.join('; ') || 'nothing to change'})`);
  const newSlots = templateSlots(src).filter((sl) => m.merged.includes(sl) && !user.includes(sl));
  if (newSlots.length) results.kept.push(`${dest}: ${newSlots.length} new slot(s) to fill or delete: ${newSlots.slice(0, 3).map((x) => x.split('\n')[0].slice(0, 40) + (x.length > 40 ? '…' : '')).join(', ')}${newSlots.length > 3 ? ', …' : ''} — \`${MC('doctor')}\` lists them`);
  if (m.conflicts.length) {
    writeOwn(p + NEW, m.candidate, false);
    const what = m.conflicts.map((c) => {
      const ch = sectionChange(c.base, c.next);
      return `${sectionName(c.key)}${ch.length ? '\n' + ch.map((l) => `        ${l}`).join('\n') : ''}`;
    });
    results.conflicts.push([dest, `you edited ${m.conflicts.length === 1 ? 'a section' : 'sections'} the template changed — ${what.join('; ')}\n      only ${m.conflicts.length === 1 ? 'that section differs' : 'those sections differ'}: diff ${dest} ${dest}.mamori-new, merge, delete the .mamori-new. Everything else is already applied`, true]);
  }
  return true;
}

// An install made under the former name (aly): .aly.json, .aly/ and *.aly-new
// are renamed in place. Paths only: the update pass that follows
// refreshes their content like any other file. The state file itself is
// renamed by saveState. Recorded files 0.1 put under .aly/codex|opencode are
// not moved: no current path matches them, the update pass removes them as
// "no longer shipped".
function migrateOldName(root, state) {
  const done = [];
  const movable = (rel) => insideRoot(root, rel) && !isLink(path.join(root, rel));
  const move = (from, to) => {
    const a = path.join(root, from), b = path.join(root, to);
    if (!fs.existsSync(a) || isLink(a) || !movable(from) || !movable(to) || fs.existsSync(b) || isLink(b)) return false;
    fs.mkdirSync(path.dirname(b), { recursive: true });
    fs.renameSync(a, b);
    return true;
  };
  const files = Array.isArray(state.files) ? state.files.filter((f) => !unsafeEntry(f)) : [];
  for (const f of files) {
    if (f.dest.startsWith(OLD_STATE_DIR + '/')) {
      const dest = STATE_DIR + f.dest.slice(OLD_STATE_DIR.length);
      if (!PLANNED_DESTS.includes(dest) || fs.existsSync(path.join(root, dest))) continue;
      if (move(f.dest, dest)) done.push(`${f.dest} → ${dest}`);
      if (move(f.dest + OLD_NEW, dest + NEW)) done.push(`${f.dest}${OLD_NEW} → ${dest}${NEW}`);
      f.dest = dest; // a file deleted locally is reinstalled at the new path
    } else if (move(f.dest + OLD_NEW, f.dest + NEW)) done.push(`${f.dest}${OLD_NEW} → ${f.dest}${NEW}`);
  }
  const lock = 'wiki-review.lock';
  if (move(`${OLD_STATE_DIR}/${lock}`, `${STATE_DIR}/${lock}`)) done.push(`${OLD_STATE_DIR}/${lock} → ${STATE_DIR}/${lock}`);
  if (fs.existsSync(path.join(root, OLD_STATE_FILE))) done.push(`${OLD_STATE_FILE} → ${STATE_FILE}`);
  return done;
}

// After the update pass: what is left of .aly/ (files the human edited or
// added there) is reported, an empty .aly/ is removed.
function finishOldName(root, results) {
  // Subfolders first (.aly/bin/ since 0.5): an empty tree goes as a whole.
  const prune = (rel) => {
    const p = path.join(root, rel);
    if (isLink(p) || !fs.existsSync(p) || !fs.statSync(p).isDirectory()) return;
    for (const e of fs.readdirSync(p, { withFileTypes: true })) if (e.isDirectory()) prune(`${rel}/${e.name}`);
    try { if (!fs.readdirSync(p).length) fs.rmdirSync(p); } catch { /* kept, reported below */ }
  };
  prune(OLD_STATE_DIR);
  if (fs.existsSync(path.join(root, OLD_STATE_DIR)) && !isLink(path.join(root, OLD_STATE_DIR)))
    results.kept.push(`${OLD_STATE_DIR}/: not empty after the rename (files mamori did not install, or you edited) — move what you keep, delete the rest`);
}

const reportRename = (done) => {
  if (done.length) console.log(`  ${c.green('↑')} renamed (aly is now mamori): ${done.join(', ')}`);
};

// Bring an install in line with the CLI version and its selection (profile).
// mamori-owned files untouched since install are refreshed; locally edited ones
// get a .mamori-new. User files the human edited are merged three ways (only
// what the template changed, only where the human did not edit), else a
// .mamori-new. Recorded files the plan no longer holds (no longer shipped, or
// not in the selection after `mamori profile`) are removed when nobody edited
// them, reported otherwise. prevSel: the selection before `mamori profile`.
function syncPass(root, state, results, { prevSel = null, why = 'no longer shipped by mamori' } = {}) {
  const sels = prevSel ? [state, prevSel] : [state];
  const plan = fullPlan(state.harness, state).filter(([, dest]) => !isRetired(state, dest));
  const planned = new Set(plan.map(([, dest]) => dest));
  const recorded = new Map(state.files.map((f) => [f.dest, f]));

  // First undo 0.1's append, so an otherwise untouched AGENTS.md is refreshable.
  const agents = path.join(root, 'AGENTS.md');
  if (fs.existsSync(agents) && !isLink(agents)) {
    const body = fs.readFileSync(agents, 'utf8');
    if (body.includes(LEGACY_SKILL_INDEX)) {
      fs.writeFileSync(agents, body.replace(LEGACY_SKILL_INDEX, ''));
      results.updated.push('AGENTS.md (removed the 0.1 skill index pointing to agent/skills/)');
    }
  }

  for (const entry of plan) {
    const [src, dest, owner] = entry;
    const rec = recorded.get(dest);
    const p = path.join(root, dest);
    if (!insideRoot(root, dest)) { results.kept.push(`${dest}: skipped — a parent directory leads outside the project`); continue; }
    if (!rec || !fs.existsSync(p)) { // new in this version or this selection, or deleted locally
      const r = installFile(root, entry, state, results);
      recorded.set(dest, rec?.preexisting ? { ...r, preexisting: true } : r);
      continue;
    }
    const next = renderTemplate(src, state);
    const nextHash = sha(next);
    // A conflict the human resolved (no .mamori-new left, file now matches the
    // recorded template): clear the flag, or doctor skips its drift check forever.
    if (rec.conflict && !pendingNew(p) && !isLink(p) && sha(fs.readFileSync(p)) === rec.hash) {
      const { conflict, ...clean } = rec;
      recorded.set(dest, clean);
    }
    if (nextHash === rec.hash) continue; // template unchanged
    if (SEED_FILES.has(dest)) {
      const cur0 = isLink(p) ? null : sha(fs.readFileSync(p));
      if (cur0 !== rec.hash) continue; // project content now: never offer a template
    }
    const cur = isLink(p) ? null : sha(fs.readFileSync(p));
    if (cur === nextHash) { recorded.set(dest, { ...rec, src, hash: nextHash, conflict: undefined }); continue; }
    if (cur === rec.hash) { // untouched since install (mamori or user file): safe to refresh
      writeOwn(p, next, isExec(dest));
      results.updated.push(dest);
      recorded.set(dest, { src, dest, owner, hash: nextHash, ...(rec.preexisting ? { preexisting: true } : {}), ...carryOrigin(rec, cur, nextHash) });
    } else if (owner === 'user' && MERGEABLE[src] && MERGEABLE[src] === MERGEABLE[rec.src || src] && cur !== null
      && mergeUserFile(root, entry, rec, next, sels, results)) {
      const { conflict, ...clean } = rec;
      const pending = pendingNew(p);
      // What mamori wrote (init --replace, setup) and update merged stays mamori's:
      // remove can still delete it or bring the human's file back (UX test 2026-12-01).
      const origin = pending ? {} : carryOrigin(rec, cur, sha(fs.readFileSync(p)));
      recorded.set(dest, { ...clean, src, hash: nextHash, ...origin, ...(pending ? { conflict: true } : {}) });
    } else {
      if (owner === 'user' && MERGEABLE[src] === 'md') {
        // no base to merge from: at least say which sections are new
        const have = new Set((splitSections(fs.readFileSync(p, 'utf8')) || []).map((s) => s.key));
        const fresh = (splitSections(next.toString()) || []).filter((s) => s.key && !have.has(s.key)).map((s) => sectionName(s.key));
        if (fresh.length) results.kept.push(`${dest}: sections in the template that your file lacks: ${fresh.join(', ')}`);
      }
      writeOwn(p + NEW, next, isExec(dest));
      results.conflicts.push([dest, owner === 'user' ? 'template changed and you edited the file' : 'edited locally']);
      recorded.set(dest, { ...rec, src, hash: nextHash, conflict: true });
    }
  }
  for (const [dest, rec] of recorded) {
    if (planned.has(dest)) continue;
    const p = path.join(root, dest);
    // A proposal still pending next to a file the plan drops is mamori's text.
    for (const n of [p + NEW, p + OLD_NEW]) if (fs.existsSync(n) && !isLink(n) && insideRoot(root, dest)) fs.unlinkSync(n);
    if (!fs.existsSync(p)) { recorded.delete(dest); pruneEmptyDirs(root, path.dirname(dest)); continue; }
    // Same rule as remove: what mamori wrote and nobody edited goes,
    // user-owned templates included, except a file that was there before mamori.
    const untouched = KNOWN_DESTS.has(dest) && insideRoot(root, dest) && !isLink(p) && sha(fs.readFileSync(p)) === rec.hash;
    if (untouched && (rec.owner === 'mamori' || !rec.preexisting)) {
      fs.unlinkSync(p);
      pruneEmptyDirs(root, path.dirname(dest));
      results.removed.push(`${dest} (${why.replace(/ by mamori$/, '')})`);
    } else {
      results.kept.push(`${dest}: ${why}, kept (edited or yours) — delete it if unused`);
    }
    recorded.delete(dest);
  }
  state.files = [...recorded.values()];
  if (state.harness === 'claude') rewireGuards(root, state, results);
  // A settings file must not wire a mamori hook whose script is gone (python3
  // exits 2 = every matching call blocked): the template change above unwires
  // it in the usual case, this catches a file you edited, or that could not merge.
  unwireGone(root, results);
}

async function cmdUpdate(args) {
  const root = path.resolve(args.dir || '.');
  const state = loadState(root);
  if (!state) { console.error(c.red(`no ${STATE_FILE} here — run \`${MC('init')}\` first.`)); return 1; }
  const renamed = migrateOldName(root, state);
  state.files = (Array.isArray(state.files) ? state.files : []).filter((f) => !unsafeEntry(f));
  // .git/info/exclude changes (its block, a stale one purged): writable, said before anything
  // is written (review of 1e01937: EACCES after the files were updated).
  const cache = args.cache;
  if (cache !== undefined && !['5m', '1h'].includes(cache)) { console.error(c.red(`--cache ${cache}: expected 5m or 1h`)); return 1; }
  if (cache !== undefined && !CACHE_FILE[state.harness]) { console.error(c.red(`--cache: Claude Code and OpenCode only (${state.harness}: no cache duration setting, see .mamori/LIMITS.md)`)); return 1; }
  const exw = (state.local || state.cacheFile?.exclude || cache || excludeChanges(root, state)) ? excludeUnwritable(root) : null;
  if (exw) { console.error(c.red(`not writable, nothing updated: ${(path.relative(root, exw).startsWith('..') ? exw : path.relative(root, exw) || exw)} — ${writeFix()}, then run the same command again.`)); return 1; }
  const results = newResults();
  if (state.harness === 'claude' && declaredRepos(root).length) state.workspace = true;
  syncPass(root, state, results);
  pushLines(results, syncLinks(root, state));
  recordZones(root, state);
  // The prompt cache duration of an existing install (init --cache is for a new one;
  // review of 2026-12-05: doctor advised `init --cache 1h`, which an install refuses).
  if (cache !== undefined) updateCacheTtl(root, state, cache, results);
  const from = state.version;
  state.version = CLI_VERSION;
  finishOldName(root, results);
  console.log(c.bold(`mamori update ${from} → ${CLI_VERSION} — ${root}`));
  reportRename(renamed);
  report(results);
  if (!renamed.length && !results.written.length && !results.updated.length && !results.removed.length && !results.conflicts.length)
    console.log(`  ${c.green('✓')} already up to date.`);
  saveState(root, state);
  for (const m of state.droppedModules ?? []) console.log(`  ${c.yellow(RETIRED_MODULES[m])}`);
  if (state.harness === 'codex' && [...results.written, ...results.removed].some((f) => f.includes('.codex/') || f.includes('agent/skills')))
    console.log(`\n  Codex layout changed (skills → .agents/skills, hooks → .codex/). Trust the project in Codex so .codex/ loads.`);
  return 0;
}

// Move an install to another profile, or change custom pieces. A
// dedicated command, not `init --profile` on an installed repo: init writes a
// fresh install (a .mamori-new next to every file that differs, hashes recorded
// anew, so later merges lose their base), while a change of profile is an
// update with a new selection: the same three-way merges, the same "untouched
// goes, edited stays" removal, nothing left of the old profile.
async function cmdProfile(args) {
  const root = path.resolve(args.dir || '.');
  const state = loadState(root);
  if (!state) { console.error(c.red(`no ${STATE_FILE} here — run \`${MC('init')}\` first.`)); return 1; }
  if (stateFileOf(root) === OLD_STATE_FILE) {
    console.error(c.red(`${OLD_STATE_FILE}: installed under the former name aly — run \`${MC('update')}\` first (it renames the install), then change profile.`));
    return 1;
  }
  state.files = (Array.isArray(state.files) ? state.files : []).filter((f) => !unsafeEntry(f));
  const prev = selOf(state);
  const target = args._[0];
  if (!target) { printCoverage(state); return 0; }
  if (!PROFILES.includes(target)) { console.error(`usage: mamori profile [${PROFILES.join('|')}] [--contract full|short|none] [--skills yes|no] [--modules …] [--no-guard <name>]`); return 1; }
  const q = lazyAsker();
  const r = await resolveSelection({ ...args, profile: target }, state.harness, { base: prev, ask: q, current: prev, quiet: !!args.yes });
  q.close();
  if (r.error) { console.error(c.red(r.error)); return 1; }
  const sel = cleanModules(r.sel, state.harness);
  console.log(c.bold(`mamori profile ${prev.profile} → ${sel.profile} — ${root}`));
  if (sameSel(prev, sel)) { console.log(`  ${c.green('✓')} nothing to change.`); printCoverage(state); return 0; }
  Object.assign(state, sel);
  const results = newResults();
  syncPass(root, state, results, { prevSel: prev, why: `not in profile ${sel.profile}` });
  pushLines(results, syncLinks(root, state)); // a guard the new profile leaves out leaves the links too
  state.version = CLI_VERSION;
  // Sections the human edited stay (never dropped); say where they still
  // point at what this change removed.
  const gone = results.removed.map((r) => r.replace(/ \(.*\)$/, ''));
  const marks = [...gone, ...gone.filter((d) => d === 'wiki/README.md').map(() => 'wiki/'),
    ...gone.filter((d) => d.endsWith('/SKILL.md')).flatMap((d) => { const n = d.split('/').slice(-2, -1)[0]; return [`\`${n}\``, `/${n}`]; })];
  for (const f of state.files) {
    const p = path.join(root, f.dest);
    if (f.owner !== 'user' || !f.dest.endsWith('.md') || !fs.existsSync(p) || isLink(p) || !marks.length) continue;
    const hits = fs.readFileSync(p, 'utf8').split('\n').map((l, i) => (marks.some((m) => l.includes(m)) ? i + 1 : 0)).filter(Boolean);
    if (hits.length) results.kept.push(`${f.dest}: a section you edited still mentions what ${sel.profile} does not install (line ${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ', …' : ''}) — review`);
  }
  report(results);
  saveState(root, state);
  for (const m of state.droppedModules ?? []) console.log(`  ${c.dim(RETIRED_MODULES[m])}`);
  printCoverage(state);
  if (results.written.some((f) => f === 'AGENTS.md') || results.conflicts.some(([f]) => f === 'AGENTS.md'))
    console.log(`\n  Fill the <...> slots of AGENTS.md (${c.bold(MC('doctor'))} lists them).`);
  return 0;
}

function pruneEmptyDirs(root, rel) {
  while (rel && rel !== '.' && rel !== path.sep) {
    const p = path.join(root, rel);
    try { if (fs.readdirSync(p).length) return; fs.rmdirSync(p); } catch { return; }
    rel = path.dirname(rel);
  }
}

// Retire a skill on purpose: delete it (if untouched) and remember the choice
// so update never brings it back and doctor stops reporting it.
async function cmdRetire(args) {
  const root = path.resolve(args.dir || '.');
  const state = loadState(root);
  const name = args._[0];
  if (!state) { console.error(c.red(`no ${STATE_FILE} here — run \`${MC('init')}\` first.`)); return 1; }
  if (stateFileOf(root) === OLD_STATE_FILE) {
    console.error(c.red(`${OLD_STATE_FILE}: installed under the former name aly — run \`${MC('update')}\` first (it renames the install), then retire.`));
    return 1;
  }
  const files = state.files.filter((f) => !unsafeEntry(f) && f.dest.endsWith(`/${name}/SKILL.md`));
  if (!name || !files.length) { console.error(`usage: mamori retire <skill> — installed: ${state.files.filter((f) => f.dest.endsWith('/SKILL.md')).map((f) => f.dest.split('/').slice(-2, -1)[0]).join(', ')}`); return 1; }
  for (const f of files) {
    const p = path.join(root, f.dest);
    if (fs.existsSync(p) && !isLink(p) && insideRoot(root, f.dest) && sha(fs.readFileSync(p)) === f.hash) {
      fs.unlinkSync(p);
      pruneEmptyDirs(root, path.dirname(f.dest));
    }
  }
  if (!state.retired.includes(name)) state.retired.push(name);
  saveState(root, state);
  console.log(`${c.green('✓')} skill ${name} retired (update will not reinstall it; \`${MC('add')}\` does not bring it back — edit .mamori.json "retired" to undo).`);
  return 0;
}

// Uninstall, with no residue: every file mamori wrote that nobody edited
// is deleted, user-owned templates included; edited files and files that were
// there before mamori stay. A kept settings.json is unwired from the deleted
// hooks; kept markdown that still names mamori's files is reported.
async function cmdRemove(args) {
  const root = path.resolve(args.dir || '.');
  const state = loadState(root);
  if (!state) {
    // No install here, but a block another (gone) worktree or a beta.8/9 trial left in the
    // shared .git/info/exclude still hides paths in this checkout (review of 3feba1f).
    const stale = staleExclude(root);
    if (stale.length) {
      const n = stale.reduce((k, b) => k + b.lines.length, 0);
      // Each block named, and what taking it back changes there (review of beta.14: a moved
      // worktree's block went with no word, its trial files then showed in its git status).
      const whose = stale.map((b) => `  - ${removedWhy(root, b)}`).join('\n');
      if (args['dry-run']) { console.log(`would take back ${stale.length} stale mamori block(s) from .git/info/exclude (${n} line(s)):\n${whose}`); return 0; }
      const w = excludeUnwritable(root);
      if (w) { console.error(c.red(`not writable: ${w} — ${writeFix()}, then run the same command again.`)); return 1; }
      purgeStaleExclude(root);
      console.log(`${c.green('✓')} ${stale.length} stale mamori block(s) taken back from .git/info/exclude (${n} line(s)); no install here:\n${whose}`);
      return 0;
    }
    console.error(c.red(`no ${STATE_FILE} (or former ${OLD_STATE_FILE}) here — nothing to remove.`)); return 1;
  }
  if (args['dry-run']) {
    // Rehearsal on a copy of mamori's own files (review 2026-11-30: `remove --dry-run --yes`
    // used to remove for real): same decisions, nothing touched in the project.
    const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mamori-remove-'));
    const rels = new Set([STATE_FILE, OLD_STATE_FILE, SETUP_AGENT, ...WIRINGS, `${STATE_DIR}/wiki-review.lock`, `${OLD_STATE_DIR}/wiki-review.lock`]);
    for (const f of (state.files || []).filter((x) => !unsafeEntry(x))) for (const x of [f.dest, f.dest + NEW, f.dest + OLD_NEW, f.dest + BEFORE, f.backup]) if (x) rels.add(x);
    if (state.cacheFile?.dest) rels.add(state.cacheFile.dest);
    for (const r of rels) {
      const src = path.join(root, r);
      if (typeof r !== 'string' || r.split(/[\\/]/).includes('..') || !fs.existsSync(src) || isLink(src) || !insideRoot(root, r)) continue;
      fs.mkdirSync(path.dirname(path.join(tmp, r)), { recursive: true });
      fs.copyFileSync(src, path.join(tmp, r));
    }
    // The copies kept in the clone's git dir (.git/mamori/) go with the rehearsal,
    // or it announces something else than remove does (review of d7fb2f9).
    const gm = beforePath(root, 'x');
    if (gm && fs.existsSync(path.dirname(gm)) && spawnSync('git', ['init', '-q', tmp], { stdio: 'ignore' }).status === 0) {
      const to = path.dirname(beforePath(tmp, 'x'));
      fs.mkdirSync(to, { recursive: true });
      // The rehearsal runs at the top of its own repository: this directory's copies lose
      // their prefix there (after the older names, which they win over).
      const enc = gitMamori(root)?.enc || '';
      const names = fs.readdirSync(path.dirname(gm));
      for (const n of [...names.filter((x) => !enc || !x.startsWith(enc)), ...names.filter((x) => enc && x.startsWith(enc))]) {
        const a = path.join(path.dirname(gm), n);
        if (fs.statSync(a).isFile() && !isLink(a)) fs.copyFileSync(a, path.join(to, enc && n.startsWith(enc) ? n.slice(enc.length) : n));
      }
    }
    console.log(c.bold(MC('remove --dry-run')) + c.dim(' — what remove would do; nothing is touched:'));
    const code = removeIn(tmp, loadState(tmp), { dry: true, real: root });
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(c.dim(`Nothing removed. ${c.bold(MC('remove'))} to do it.`));
    return code;
  }
  if (!args.yes) {
    const q = makeAsker();
    const ok = yesNo(await q.ask('Remove mamori-installed files (untouched ones only; your files stay)? [y/N]: '), false);
    q.close();
    if (!ok) { console.log('aborted.'); return 1; }
  }
  // Deleting needs write access to each directory, and the exclude file when a block is
  // taken back: said before anything is deleted (review of 3feba1f: EACCES halfway).
  const dirs = new Set([STATE_FILE, ...(state.files || []).filter((x) => !unsafeEntry(x) && fs.existsSync(path.join(root, x.dest))).map((x) => x.dest)].map((d) => path.dirname(path.join(root, d))));
  const ro = [...dirs].filter((d) => { try { fs.accessSync(d, fs.constants.W_OK); return false; } catch { return true; } }).map((d) => (path.relative(root, d) || '.') + '/');
  const exw = excludeChanges(root, null) ? excludeUnwritable(root) : null;
  if (exw) ro.push((path.relative(root, exw).startsWith('..') ? exw : path.relative(root, exw) || exw));
  if (ro.length) { console.error(c.red(`not writable, nothing removed: ${ro.slice(0, 5).join(', ')}${ro.length > 5 ? ', …' : ''} — ${writeFix()}, then run the same command again.`)); return 1; }
  const rc = removeIn(root, state, { dry: false });
  // A worktree git knows but cannot find keeps its block (review of 9b403e6: it then hid a team
  // AGENTS.md here with nothing said).
  const g = gitExcludePath(root);
  for (const b of g ? parseExclude(readOr(g.file)).filter((x) => x.wt && blockWtState(g.common, x) === 'prunable') : [])
    console.log(`  ${c.yellow('!')} .git/info/exclude keeps the block of worktree ${b.wt.replace(/^worktrees\//, '')} (${b.lines.length} line(s), they hide these paths here too): git still knows it but it is not where git expects it. Moved? \`git worktree repair <its new path>\`. Deleted? \`git worktree prune\`, then \`${MC('remove')}\` again takes the block back.`);
  return rc;
}

function removeIn(root, state, { dry, real = root }) {
  const act = (fn) => fn(); // dry runs on a copy: acting there is the rehearsal
  const results = newResults();
  const keptUser = [];
  for (const f of (state.files || []).filter((x) => !unsafeEntry(x))) {
    const p = path.join(root, f.dest);
    if (!insideRoot(root, f.dest)) continue;
    for (const n of [p + NEW, p + OLD_NEW]) if (fs.existsSync(n) && !isLink(n)) fs.unlinkSync(n);
    if (!fs.existsSync(p) && !isLink(p)) { pruneEmptyDirs(root, path.dirname(f.dest)); continue; }
    if (MERGED_AT_INIT[f.dest] && restoreSettings(root, f, state, results)) continue;
    // Deleted: what mamori wrote and nobody edited. User-owned files included
    // (an untouched AGENTS.md template is mamori's text), except a file that was
    // there before mamori (preexisting).
    const cur = isLink(p) ? null : sha(fs.readFileSync(p));
    const bak = f.backupGit ? recordedGitCopy(root, f.dest) : f.backup && !unsafeEntry({ ...f, dest: f.backup }) ? path.join(root, f.backup) : null;
    if (bak && fs.existsSync(bak) && !isLink(bak) && cur && (cur === f.replacedHash || cur === f.setupHash)) {
      fs.copyFileSync(bak, p); dropCopy(bak); // init --replace, untouched since: the human's file comes back as it was
      results.updated.push(`${f.dest} (restored as it was before mamori)`);
      continue;
    }
    if (bak && fs.existsSync(bak) && !isLink(bak))
      results.kept.push(`${path.relative(root, bak)}: your file as it was before mamori (${f.dest} was edited since, so it stays): keep what you need, delete the copy`);
    // setupHash: what `mamori setup` wrote, from mamori's template and the repo.
    const untouched = KNOWN_DESTS.has(f.dest) && cur !== null && (cur === f.hash || cur === f.setupHash);
    if (untouched && (f.owner === 'mamori' || !f.preexisting)) {
      fs.unlinkSync(p);
      pruneEmptyDirs(root, path.dirname(f.dest));
      results.removed.push(f.dest);
    } else {
      results.kept.push(`${f.dest}: kept (${f.owner === 'user' ? (untouched ? 'yours, there before mamori' : 'yours, edited') : 'edited locally'})`);
      if (f.owner === 'user' && !isLink(p)) keptUser.push(f.dest);
    }
  }
  // A kept settings file must not wire hooks that are gone (exit 2 = block).
  unwireGone(root, results, true);
  for (const dest of keptUser) {
    const p = path.join(root, dest);
    if (dest === 'opencode.json') {
      if (fs.readFileSync(p, 'utf8').includes(OPENCODE_ASK))
        results.kept.push(`${dest}: still declares the "${OPENCODE_ASK}" rule (inert without mamori's plugin) — delete that line if you keep the file`);
    } else if (/\.md$/.test(dest)) {
      const lines = fs.readFileSync(p, 'utf8').split('\n');
      const hits = lines.map((l, i) => (/\b(mamori|aly)\b|\.claude\/hooks\/|briefs\/session-state\.md|wiki-review/.test(l) ? i + 1 : 0)).filter(Boolean);
      if (hits.length) results.kept.push(`${dest}: still mentions mamori's files or tools (line ${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ', …' : ''}) — review`);
    }
  }
  if (fs.existsSync(path.join(root, SETUP_AGENT)) && !isLink(path.join(root, SETUP_AGENT))) { fs.unlinkSync(path.join(root, SETUP_AGENT)); results.removed.push(SETUP_AGENT); }
  const cf = state.cacheFile;
  if (cf && typeof cf.dest === 'string' && Object.values(CACHE_FILE).some(([d]) => d === cf.dest)) {
    const cp = path.join(root, cf.dest);
    let data = null; try { data = JSON.parse(fs.readFileSync(cp, 'utf8')); } catch { /* gone or not JSON */ }
    if (isObj(data) && data[cf.key] === cf.value && !isLink(cp)) {
      delete data[cf.key];
      const kept = takeBefore(root, cf.dest);
      let prior = null; try { prior = kept ? JSON.parse(kept.text) : null; } catch { /* not JSON */ }
      if (!Object.keys(data).length && cf.created) { act(() => fs.unlinkSync(cp)); results.removed.push(cf.dest); }
      else if (prior && JSON.stringify(prior) === JSON.stringify(data)) { act(() => fs.writeFileSync(cp, kept.text)); results.updated.push(`${cf.dest} (${cf.key} taken back: as it was before mamori)`); }
      else { act(() => fs.writeFileSync(cp, JSON.stringify(data, null, 2) + '\n')); results.updated.push(`${cf.dest} (${cf.key} taken back, your keys kept)`); }
    } else if (data) results.kept.push(`${cf.dest}: ${cf.key} is no longer mamori's "${cf.value}" — yours, kept`);
    takeBefore(root, cf.dest)?.drop();
    if (!dry) pruneEmptyDirs(root, path.dirname(cf.dest)); // no empty .claude/ left (review of 2026-12-05)
  }
  { const n = dry ? (state.local || cf?.exclude ? 1 : 0) : syncExclude(root, null); if (n) results.updated.push(`.git/info/exclude (${n} mamori line(s) taken back)`); }
  // Product folder (0.5.2): the repos' links, and the zones file mamori wrote if nobody edited it.
  { const lines = []; for (const l of Array.isArray(state.links) ? state.links : []) if (l && typeof l.repo === 'string' && !l.repo.split('/').includes('..')) unlinkRepo(root, l, lines, false); pushLines(results, lines); }
  if (state.zonesWritten) {
    const zp = path.join(root, ZONES_FILE);
    if (fs.existsSync(zp) && !isLink(zp) && sha(fs.readFileSync(zp)) === state.zonesWritten) { fs.unlinkSync(zp); results.removed.push(ZONES_FILE); }
    else if (fs.existsSync(zp)) results.kept.push(`${ZONES_FILE}: yours, edited`);
  }
  { // One record for the whole clone: it stays while another folder of the clone still has mamori.
    const j = journalPath(real);
    const shared = j && fs.existsSync(j) && (checkouts(real) || []).some((top) => { // its worktrees too: they write to the same record
      const r = spawnSync('git', ['-C', top, 'ls-files', '-co', '-z', '--full-name', '--', `:(top,glob)**/${STATE_FILE}`], { encoding: 'utf8' });
      return (r.stdout || '').split('\0').filter(Boolean).some((f) => { const p = path.join(top, f); return fs.existsSync(p) && realOr(path.dirname(p)) !== realOr(real); });
    });
    if (j && fs.existsSync(j) && !isLink(j)) {
      if (shared) results.kept.push('the record of `mamori report` (git folder): another folder of this clone uses it');
      else { if (!dry) fs.unlinkSync(j); results.removed.push('the record of `mamori report` (git folder)'); }
    }
  }
  for (const dir of [STATE_DIR, OLD_STATE_DIR]) {
    const rel = `${dir}/wiki-review.lock`;
    if (fs.existsSync(path.join(root, rel)) && insideRoot(root, rel)) { fs.unlinkSync(path.join(root, rel)); results.removed.push(rel); }
    pruneEmptyDirs(root, dir);
  }
  // Both state files when a former .aly.json was left next to .mamori.json.
  for (const f of [STATE_FILE, OLD_STATE_FILE]) if (fs.existsSync(path.join(root, f)) || isLink(path.join(root, f))) fs.unlinkSync(path.join(root, f));
  report(results);
  if (!dry) console.log(`${c.green('✓')} mamori removed. Kept files are yours to delete or keep.`);
  return 0;
}

// The `<…>` slots a template ships with, multi-line ones included (the old
// single-line, ≤60-char pattern missed 5 of AGENTS.md's 13). Nested slots
// (`<command or "deploy to <env> then <check>">`) count by their inner parts.
function templateSlots(src) {
  return [...new Set(fs.readFileSync(path.join(TPL, src), 'utf8').match(SLOT_RE) || [])];
}

// Cost layer under OpenCode (0.5): what is in place, read from the files and
// the environment doctor runs in (OpenCode is not started).
// Sub-folder AGENTS.md files tracked or untracked-but-not-ignored, without a CLAUDE.md
// beside them (doctor, Claude Code: see the comment where it is called).
function nestedAgentsUnseen(root) {
  const r = spawnSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '--', '*AGENTS.md'], { encoding: 'utf8' });
  if (r.status !== 0) return [];
  return [...new Set(r.stdout.split('\n'))].filter((p) => p.includes('/') && path.basename(p) === 'AGENTS.md'
    && !/^(\.mamori|\.claude|node_modules)\//.test(p) && !fs.existsSync(path.join(root, path.dirname(p), 'CLAUDE.md')));
}

function doctorOpencodeCost(root, state, info) {
  const recorded = new Set(state.files.map((f) => f.dest));
  if (!fs.existsSync(path.join(root, OPENCODE_COST))) {
    if (recorded.has(OPENCODE_COST)) info.push(`${OPENCODE_COST} deleted: no early compaction, no cache choice (\`${MC('update')}\` reinstalls it).`);
  } else {
    const at = process.env.MAMORI_COMPACT_AT;
    if (at === '0') info.push('MAMORI_COMPACT_AT=0 in this environment: the cost plugin leaves the compaction threshold alone.');
    else info.push(`cost plugin: models with a window over ${at && Number(at) > 0 ? at : 250000} tokens compact as for a window of that size${at ? ' (MAMORI_COMPACT_AT)' : ''}.`);
  }
  let out = null;
  for (const name of ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc']) {
    const p = path.join(root, name);
    if (!fs.existsSync(p)) continue;
    const t = parseJsonc(fs.readFileSync(p, 'utf8'))?.tool_output;
    if (t) out = `${name}: tool_output ${t.max_lines ?? 'default'} lines / ${t.max_bytes ?? 'default'} bytes`;
  }
  info.push(out || 'no tool_output in opencode.json: tool outputs keep OpenCode\'s default bound (2000 lines / 50 KB)');
  let ttl = process.env.MAMORI_CACHE_TTL, src = 'MAMORI_CACHE_TTL';
  if (ttl === undefined) { try { ttl = JSON.parse(fs.readFileSync(path.join(root, OPENCODE_LOCAL), 'utf8')).cacheTtl; src = OPENCODE_LOCAL; } catch { /* none */ } }
  info.push(ttl ? `prompt cache ${ttl} on the Claude models (${src}).` : `prompt cache: the provider's default (5 min on Anthropic and Bedrock) — \`${MC('update --cache 1h')}\` if you work in parallel sessions with breaks.`);
}

// OpenCode wiring: the plugin, the guards it runs, the ask it goes
// through, the config files OpenCode reads (parsed as it parses them: JSON
// with comments), and the version of the OpenCode on PATH.
function parseJsonc(text) {
  try { return JSON.parse(text); } catch { /* comments or trailing commas */ }
  try {
    return JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, q) => q ?? '').replace(/,(\s*[}\]])/g, '$1'));
  } catch { return undefined; }
}
const opencodeVersion = (root) => {
  const ver = spawnSync('opencode', ['--version'], { cwd: root, encoding: 'utf8', timeout: 10000 });
  return ver.error || ver.status !== 0 ? null : String(ver.stdout).trim().replace(/^opencode\s+/, '');
};
const opencodeOldNote = (v) => `opencode on PATH is ${v}: mamori's plugin is written for OpenCode 2 (checked on 2.0.30); under 1.x it is not expected to load — no guard runs until you upgrade OpenCode (LIMITS.md).`;
function doctorOpencode(root, state, broken, drift, info) {
  doctorOpencodeCost(root, state, info);
  const on = OPENCODE_GUARDS.filter((g) => !state.guardsOff.includes(g));
  if (state.guardsOff.length) info.push(`guards left out by this selection: ${state.guardsOff.join(', ')} (\`${MC('profile')}\` shows what that leaves uncovered).`);
  if (!on.length) { info.push('OpenCode: every guard left out — no plugin, the guards are prose in AGENTS.md only.'); return; }
  const plugin = path.join(root, OPENCODE_PLUGIN);
  const recorded = new Set(state.files.map((f) => f.dest));
  if (!fs.existsSync(plugin)) {
    if (!recorded.has(OPENCODE_PLUGIN)) broken.push(`${OPENCODE_PLUGIN}: missing — OpenCode runs WITHOUT the guards (\`${MC('update')}\` installs it)`);
  } else {
    const m = fs.readFileSync(plugin, 'utf8').match(/^const GUARDS = (\[.*\]);$/m);
    let wired = null;
    try { wired = m ? JSON.parse(m[1]) : null; } catch { /* reported below */ }
    if (!Array.isArray(wired)) broken.push(`${OPENCODE_PLUGIN}: no guard list found — the plugin may guard nothing; \`${MC('update')}\` or reinstall`);
    else if (JSON.stringify(wired) !== JSON.stringify(on))
      drift.push(`${OPENCODE_PLUGIN} runs ${wired.join(', ') || 'no guard'}, the selection says ${on.join(', ')} — \`${MC('update')}\``);
  }
  for (const g of on) {
    const dest = `${OPENCODE_HOOKS}/${GUARDS[g][0]}`;
    if (!fs.existsSync(path.join(root, dest)) && !recorded.has(dest))
      broken.push(`${dest}: missing — the plugin refuses every call this guard checks (fail-closed)`);
  }
  // Config: opencode.json (or .jsonc) must not remove the plugin, and should declare the ask.
  let declared = false;
  for (const name of ['opencode.json', 'opencode.jsonc', '.opencode/opencode.json', '.opencode/opencode.jsonc']) {
    const p = path.join(root, name);
    if (!fs.existsSync(p)) continue;
    const cfg = parseJsonc(fs.readFileSync(p, 'utf8'));
    if (cfg === undefined) { broken.push(`${name}: unparsable — OpenCode may reject the whole file`); continue; }
    const plugins = Array.isArray(cfg?.plugins) ? cfg.plugins : [];
    if (plugins.some((x) => typeof x === 'string' && x.startsWith('-') && /mamori|\.opencode\/plugins/.test(x)))
      broken.push(`${name}: a "-…" entry in "plugins" removes mamori's guard plugin — OpenCode runs WITHOUT the guards`);
    const rules = Array.isArray(cfg?.permissions) ? cfg.permissions.filter((r) => r && typeof r.action === 'string') : [];
    const last = rules.filter((r) => r.action === OPENCODE_ASK || r.action === '*').at(-1);
    if (last?.action === OPENCODE_ASK && last.effect === 'ask') declared = true;
    if (last && last.effect === 'allow')
      drift.push(`${name}: a rule allows "${last.action}" after mamori's — the plugin still forces the ask (evaluate hook), but the config says otherwise; put {"action": "${OPENCODE_ASK}", "resource": "*", "effect": "ask"} last`);
  }
  if (!declared) info.push(`no opencode.json declares {"action": "${OPENCODE_ASK}", "effect": "ask"} — the plugin forces the ask anyway (evaluate hook); declare it so the config says what happens`);
  if (!has('python3')) broken.push('python3 not found on PATH — the OpenCode plugin refuses every guarded call (fail-closed)');
  info.push('OpenCode: under `opencode run --auto` (or a client that auto-approves), the merge ask is approved without a human; the blocks still hold (LIMITS.md).');
  // The OpenCode on PATH, by version only: `opencode debug config` and
  // `opencode plugin list` start OpenCode's background service (measured on
  // 2.0.30), a side effect doctor does not have. The test suite runs them on
  // the real binary in an isolated HOME (test/opencode-guard.test.mjs).
  const v = opencodeVersion(root);
  if (!v) info.push('opencode not on PATH: the wiring above is checked from the files only.');
  // Not info: doctor must not say "the guards run" when the OpenCode the user runs loads none (review of 77348ce).
  else if (!/^v?2\./.test(v)) drift.push(opencodeOldNote(v));
  else info.push(`opencode ${v}: to see OpenCode load it, run \`opencode plugin list\` here (mamori.guard should be listed; it starts OpenCode's service).`);
}

// Grok Build: the wiring of its two surfaces, and what only the human can do (trust).
const grokEntries = (H) => Object.entries((isObj(H) && H.hooks) || {}).flatMap(([ev, l]) => (Array.isArray(l) ? l : []).map((e) => [ev, e]));
// true / false / null (cannot tell). Read only: mamori never writes Grok's trust store.
function grokTrusted(root) {
  if (process.env.GROK_FOLDER_TRUST === '0') return true;
  const store = readOr(path.join(process.env.GROK_HOME || path.join(os.homedir(), '.grok'), 'trusted_folders.toml'));
  let folder = null;
  const trusted = new Set();
  for (const l of store.split('\n')) {
    const h = l.match(/^\s*\[folders\.("(?:[^"\\]|\\.)*"|'[^']*')\]/);
    if (h) { try { folder = h[1][0] === '"' ? JSON.parse(h[1]) : h[1].slice(1, -1); } catch { folder = null; } } else if (/^\s*\[/.test(l)) folder = null;
    else if (folder && /^\s*trusted\s*=\s*true\b/.test(l)) trusted.add(realOr(folder));
  }
  if (trusted.has(realOr(root))) return true;
  // Trust given to the main checkout covers its linked worktrees (seen on 2.0.25).
  const git = spawnSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  if (git.status === 0 && path.basename(git.stdout.trim()) === '.git' && trusted.has(realOr(path.dirname(git.stdout.trim())))) return true;
  return has('grok') ? false : null;
}
function doctorGrok(root, state, broken, drift, todo, info) {
  if (state.guardsOff.length) info.push(`guards left out by this selection: ${state.guardsOff.join(', ')} (\`${MC('profile')}\` shows what that leaves uncovered).`);
  const wired = [GROK_WIRING, GROK_DESKTOP].filter((f) => readOr(path.join(root, f)).includes(GROK_HOOK));
  if (wired.length && hookGone(root, GROK_HOOK, true))
    broken.push(`${wired.join(', ')}: runs ${GROK_HOOK}, which is gone or lacks one of its guards — Grok refuses every call it checks. \`${MC('update')}\`, or delete those entries by hand`);
  if (GROK_GUARDS.every((g) => state.guardsOff.includes(g))) { info.push('Grok Build: every guard left out — no hook, the guards are prose in AGENTS.md only.'); return; }
  if (!has('python3')) broken.push('python3 not found on PATH — the Grok hook cannot run: every call it checks is refused (failClosed)');
  const top = spawnSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (top.status === 0 && realOr(top.stdout.trim()) !== realOr(root))
    broken.push(`not the repository's root (${top.stdout.trim()}) — Grok runs project hooks from the root, where ${GROK_HOOK} is not: it refuses every call. Install mamori at the root`);
  const trust = grokTrusted(root);
  if (trust === false) todo.push('this folder is not trusted in Grok: its terminal ignores the guards, the permissions and the contract. Run `/hooks-trust` in a session here, or `grok --trust` once (yours to decide; mamori does not do it)');
  else info.push(trust ? 'Grok terminal: this folder is trusted. `/hooks` or `grok inspect` shows mamori\'s hooks loaded.' : 'Grok\'s terminal runs project hooks only in a trusted folder (`/hooks-trust`, or `grok --trust` once).');
  if (/guard_(bash|write)\.py/.test(readOr(path.join(root, '.claude/settings.json'))))
    drift.push('.claude/settings.json wires mamori\'s Claude Code guards too: Grok reads both files, so each guard runs twice (same verdicts; the wait guard counts a poll twice). Keep one install: the Claude Code one also works in Grok');
  if (workspaceRepos(root).length) info.push('product folder: start Grok in this folder. Inside one of its repos, no guard runs.');
  info.push(`Grok desktop app: ${GROK_DESKTOP} is written from its docs, not tested in the app (LIMITS.md).`);
  info.push('cost: compaction and shell output bounds are personal in Grok (~/.grok/config.toml), a project cannot set them; LIMITS.md gives the lines.');
}

// What makes the guards run, read from disk and compared with this version's own
// templates, whatever .mamori.json says about ownership or conflicts.
function activationCheck(root, state) {
  const broken = [], drift = [];
  let guardDrift = false;
  if (state.version !== CLI_VERSION) {
    drift.push(`installed with ${state.version}, this doctor is ${CLI_VERSION}: guards and wiring are compared with ${CLI_VERSION}'s templates only — run \`${MC('update')}\`, or pin the CI line to the installed version`);
    return { broken, drift, guardDrift: true };
  }
  const recorded = new Map((state.files || []).map((f) => [f.dest, f]));
  for (const [src, dest] of fullPlan(state.harness, state)) {
    if (!isGuardFile(dest)) continue;
    // Every guard of this version's plan, whatever .mamori.json says of it (review of
    // d7fb2f9: an owned entry whose src or hash was rewritten skipped the comparison).
    const rec = recorded.get(dest);
    const p = path.join(root, dest);
    if (!fs.existsSync(p)) { broken.push(`${dest}: missing — a guard mamori ${CLI_VERSION} installs is not there (\`${MC('update')}\`)`); guardDrift = true; continue; }
    let tpl = null; try { tpl = sha(renderTemplate(src, state)); } catch { /* template gone */ }
    if (tpl && sha(fs.readFileSync(p)) !== tpl) {
      drift.push(`${dest}: differs from mamori ${CLI_VERSION}'s own guard (${STATE_FILE} ${rec ? `records it as ${rec.conflict ? 'a conflict' : `owned by ${rec.owner}`}` : 'does not list it'}) — \`${MC('update')}\` restores it`);
      guardDrift = true;
    }
  }
  // No check on other files in the hooks directories (review of abd0e86): every guard
  // runs under `python3 -I`, which imports from the standard library only — never from
  // the script's directory or the cwd — so a shlex.py (or .so) there replaces nothing,
  // and your own hooks can live next to mamori's. The wiring below is compared byte for
  // byte, so a command without -I is reported.
  if (state.harness === 'claude') {
    for (const rel of ['.claude/settings.json', '.claude/settings.local.json']) {
      const S = readJsonOr(path.join(root, rel));
      if (isObj(S) && S.disableAllHooks) { broken.push(`${rel}: "disableAllHooks" is set — Claude Code runs NO hook, every guard is off`); guardDrift = true; }
    }
    const S = readJsonOr(path.join(root, '.claude/settings.json'));
    let T = null; try { T = JSON.parse(renderTemplate('harness/claude/settings.json', state).toString()); } catch { /* template gone */ }
    if (isObj(S) && isObj(T)) {
      for (const [ev, groups] of Object.entries(T.hooks || {})) for (const g of groups || []) for (const h of g.hooks || []) {
        const file = String(h.command).match(/\.claude\/hooks\/[\w.-]+/)?.[0];
        if (!file) continue;
        // The command as mamori writes it, byte for byte, and its onFailure (review of
        // d7fb2f9: `true # python3 …guard_bash.py` matched the old substring test).
        const wired = (S.hooks?.[ev] || []).some((x) => x && x.matcher === g.matcher && (x.hooks || []).some((y) =>
          isObj(y) && y.command === h.command && (y.type ?? 'command') === (h.type ?? 'command') && y.onFailure === h.onFailure && !y.async === !h.async && y.if === h.if));
        if (!wired) {
          const msg = `.claude/settings.json: ${file.split('/').pop()} not wired on ${ev}${g.matcher ? ` "${g.matcher}"` : ''} as mamori ${CLI_VERSION} wires it — \`${MC('update')}\``;
          if (/guard_(bash|write)\.py/.test(file)) { if (!broken.some((b) => b.includes(file.split('/').pop()))) broken.push(msg); }
          else drift.push(msg);
          guardDrift = true;
        }
      }
    }
  }
  if (state.harness === 'grok' && GROK_GUARDS.some((g) => !state.guardsOff.includes(g))) {
    // The desktop app's file is yours, merged into: every entry of mamori's, as mamori writes it.
    // A timeout of yours is fine: failClosed refuses the call when it runs out.
    const got = grokEntries(readJsonOr(path.join(root, GROK_DESKTOP)));
    const missing = grokEntries(readJsonOr(path.join(TPL, 'harness/grok/cursor-hooks.json'))).filter(([ev, w]) =>
      !got.some(([gev, e]) => gev === ev && e?.command === w.command && e.failClosed === true && (!e.matcher || e.matcher === w.matcher)));
    if (missing.length) {
      drift.push(`${GROK_DESKTOP}: ${missing.map(([ev]) => ev).join(', ')} not wired as mamori ${CLI_VERSION} wires it — the desktop app runs without that guard (\`${MC('update')}\`, or merge ${GROK_DESKTOP}${NEW})`);
      guardDrift = true;
    }
  }
  if (state.harness === 'codex') {
    const want = readOr(path.join(TPL, 'harness/codex/config.toml')).match(/^\s*sandbox_mode\s*=\s*"([^"]+)"/m)?.[1];
    const got = readOr(path.join(root, '.codex/config.toml')).match(/^\s*sandbox_mode\s*=\s*"([^"]+)"/m)?.[1];
    if (want && got !== want) {
      (got === 'danger-full-access' ? broken : drift).push(`.codex/config.toml: sandbox_mode is ${got ? `"${got}"` : 'not set'}, mamori sets "${want}" — the sandbox is Codex's main wall (LIMITS.md)`);
      guardDrift = true;
    }
  }
  return { broken, drift, guardDrift };
}

// What the guards stopped, from the journal they keep in the clone's git folder (0.5.5).
function cmdReport(args) {
  const root = path.resolve(args.dir || '.');
  const file = journalPath(root);
  console.log(c.bold(`mamori report — ${path.basename(root)}`) + '\n');
  if (!file) { console.log('  Not a git repository: the guards work, but keep no record here.\n'); return 0; }
  const entries = readJournal(file), S = readJsonOr(path.join(root, STATE_FILE));
  if (!entries) { console.log(`  The record cannot be read: ${file}\n`); return 1; }
  if (!entries.length && !isObj(S)) { console.log(`  mamori is not installed in this folder, and nothing is recorded here. To install it: ${MC('init')}\n`); return 0; }
  if (!entries.length && /^0\.([0-4]\.|5\.[0-4](?!\d))/.test(String(S.version))) { console.log(`  The guards installed here (${S.version}) keep no record yet: ${MC('update')} brings the ones that do.\n`); return 0; }
  for (const l of reportLines(entries, c)) console.log(l);
  console.log('\n' + c.dim('  Kept on this machine only, in the git folder: the date, the agent and the rule, never your commands nor file names.') + '\n');
  return 0;
}

// The guards tried for real, on a copy (bin/report.mjs). Only files and commands that are mamori's own,
// byte for byte: what differs is already named by activationCheck, and doctor does not run code it did not write.
async function liveCheck(root, state, broken, info) {
  if (state.version !== CLI_VERSION || !has('python3')) return;
  const own = [], changed = new Set();
  for (const [src, dest] of fullPlan(state.harness, state)) {
    if (!isGuardFile(dest) || !fs.existsSync(path.join(root, dest))) continue;
    if (sha(fs.readFileSync(path.join(root, dest))) === sha(renderTemplate(src, state))) own.push(dest); else changed.add(dest);
  }
  const wired = {
    claude: ['.claude/settings.json', 'harness/claude/settings.json'], codex: ['.codex/hooks.json', 'harness/codex/hooks.json'],
    grok: ['.grok/hooks/mamori.json', 'harness/grok/hooks.json'],
  }[state.harness];
  const groups = (o) => (isObj(o) && isObj(o.hooks) && Array.isArray(o.hooks.PreToolUse) ? o.hooks.PreToolUse : []);
  const got = wired ? groups(readJsonOr(path.join(root, wired[0]))) : [];
  let mine = []; try { mine = wired ? groups(JSON.parse(renderTemplate(wired[1], state).toString())) : []; } catch { /* template gone */ }
  const file = (g) => (state.harness === 'claude' ? `guard_${g}.py` : state.harness === 'codex' ? `guard-${g}.sh` : 'mamori/hook.py');
  const commandOf = (g, tool) => {
    for (const w of mine) {
      if (w.matcher && !new RegExp(`^(?:${w.matcher})$`).test(tool)) continue;
      const h = (w.hooks || []).find((x) => String(x.command).includes(file(g)));
      if (h) return got.some((x) => x?.matcher === w.matcher && (x.hooks || []).some((y) => y?.command === h.command && !y.async === !h.async && y.if === h.if)) ? h.command : null;
    }
    return null;
  };
  const all = { claude: GUARD_NAMES, codex: ['bash', 'wait'], opencode: OPENCODE_GUARDS, grok: GROK_GUARDS }[state.harness] || [];
  const shared = state.harness === 'claude' ? [] : [...changed]; // one changed adapter file touches every guard there
  const guards = all.filter((g) => !state.guardsOff.includes(g) && !shared.length && ![...changed].some((d) => d.endsWith(`/guard_${g}.py`)) && own.some((d) => d.endsWith(`/guard_${g}.py`)));
  if (!guards.length) return;
  let res; try { res = await tryGuards({ root, harness: state.harness, guards, files: own, commandOf }); } catch (e) {
    info.push(`the guards could not be tried (${e.code || e.message}): is the temporary folder ${os.tmpdir()} there?`); return;
  }
  const ok = res.filter((r) => r.ok), bad = res.filter((r) => r.ok === false), off = res.filter((r) => r.ok === null && r.why);
  for (const r of bad) broken.push(`the ${r.guard} guard did not stop a call it must stop (tried just now, on a copy): ${r.why}`);
  for (const r of off) info.push(`the ${r.guard} guard is ${r.why}.`);
  if (ok.length) info.push(`guards tried just now, on a copy: ${ok.map((r) => r.guard).join(', ')} answered as they should.`);
}

// Your own Claude Code settings, where Claude Code reads them.
const personalSettings = () => path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');

async function cmdDoctor(args) {
  const root = path.resolve(args.dir || '.');
  const state = loadState(root, { readOnly: true });
  if (!state) {
    console.error(`${c.red('✗')} no ${STATE_FILE} (or former ${OLD_STATE_FILE}) found — this project has no mamori install. Run \`${MC('init')}\`.`);
    // A block another (gone) worktree left still hides paths here (review of 1e01937: BETA.md
    // said doctor names it; with no install here it did not).
    for (const b of staleExclude(root)) console.error(`${c.yellow('!')} .git/info/exclude: a mamori block nobody's install needs any more (${staleWhy(root, b)}, ${b.lines.length} line(s))${blockWtStateOf(root, b) === 'prunable' ? '.' : ` — \`${MC('remove')}\` here takes it back.`}`);
    for (const b of lockedAbsent(root)) console.error(`${c.dim('i')} ${lockedLine(b, root)}.`);
    { const g = gitExcludePath(root); for (const b of g ? parseExclude(readOr(g.file)).broken : []) console.error(`${c.yellow('!')} ${brokenLine(b)}`); }
    return 1;
  }
  const broken = [], drift = [], info = [], todo = [];
  let checkFailed = false, guardDrift = false;
  for (const m of state.droppedModules ?? []) info.push(`${RETIRED_MODULES[m]} \`${MC('update')}\` drops it from ${STATE_FILE}.`);

  state.files = (Array.isArray(state.files) ? state.files : []).filter((f) => {
    if (unsafeEntry(f)) { broken.push(`${STATE_FILE}: rejected entry with unsafe path (${JSON.stringify(f.dest)})`); return false; }
    return true;
  });

  // 1. Recorded files: unresolved conflicts, existence, drift for mamori-owned.
  for (const f of state.files) {
    if (isRetired(state, f.dest)) continue;
    const p = path.join(root, f.dest);
    const hasPendingNew = pendingNew(p);
    const pendingName = hasPendingNew ? path.basename(hasPendingNew).slice(path.basename(p).length) : NEW;
    if (!fs.existsSync(p)) {
      if (hasPendingNew) drift.push(`${f.dest}: unresolved install conflict (${f.dest}${pendingName} pending merge)`);
      else if (f.owner === 'mamori' && f.dest.endsWith('/SKILL.md'))
        drift.push(`${f.dest}: missing — \`${MC('update')}\` restores it, or \`${MC('retire ${f.dest.split('/').slice(-2, -1)[0]}')}\` if you removed it on purpose`);
      else broken.push(`${f.dest}: missing (recorded at install) — \`${MC('update')}\` restores it`);
      continue;
    }
    if (hasPendingNew) {
      drift.push(`${f.dest}: unresolved install conflict — mamori did not overwrite your file; merge ${f.dest}${pendingName} then delete it`);
      continue;
    }
    // Guard files are compared with this version's templates in 1b, whatever this
    // record says (src, hash, owner): .mamori.json is not trusted for them.
    if (isGuardFile(f.dest)) { /* 1b */ } else if (f.owner === 'mamori' && !f.conflict && sha(fs.readFileSync(p)) !== f.hash) {
      let tplHash = null;
      try { tplHash = sha(renderTemplate(f.src, state)); } catch { /* template gone */ }
      if (!(tplHash && sha(fs.readFileSync(p)) === tplHash)) {
        drift.push(`${f.dest}: differs from the installed version (local edit or corruption — diff against templates/${f.src})`);
        if (isGuardFile(f.dest)) guardDrift = true;
      }
    }
    if (isExec(f.dest) && !(fs.statSync(p).mode & 0o111))
      broken.push(`${f.dest}: not executable (chmod +x needed — hooks silently die otherwise)`);
  }
  // 1b. Anchored on what is on disk, not on .mamori.json's fields (review of 8711641:
  // owner, conflict, version or a removed entry in .mamori.json, a settings.json
  // with disableAllHooks or a changed matcher, all left doctor --strict at 0).
  const act0 = activationCheck(root, state);
  for (const x of act0.broken) broken.push(x);
  for (const x of act0.drift) drift.push(x);
  if (act0.guardDrift) guardDrift = true;
  if (state.legacyBefore)
    broken.push(`${STATE_FILE} holds a copy of your ${state.cacheFile?.dest || 'settings.local.json'} (written by 0.5.1-beta.7) — \`${MC('update')}\` takes it out; if it was committed, check the history for tokens`);
  const ign = ignoredInstall(root, state);
  if (ign.length) drift.push(ignoredLine(ign, root));
  for (const b of staleExclude(root)) drift.push(`.git/info/exclude: a mamori block nobody's install needs any more (${staleWhy(root, b)}, ${b.lines.length} line(s)) — it hides these paths in every checkout. ${blockWtStateOf(root, b) === 'prunable' ? 'Once git knows (repair or prune), the next mamori command that writes settles it' : `The next mamori command that writes (${MC('update')}) takes it back`}; or delete it from .git/info/exclude by hand`);
  for (const b of lockedAbsent(root)) info.push(lockedLine(b, root));
  { const { negated, lost: vis } = trialReport(root, state); if (negated.length) drift.push(negatedLine(negated)); if (vis.length) broken.push(`local trial no longer hidden from git: ${vis.slice(0, 4).join(', ')}${vis.length > 4 ? ', …' : ''} — git status shows them and a commit would take them. Run ${MC('update')} to write its block back, or ${MC('remove')}`); }
  { const g = gitExcludePath(root); for (const b of g ? parseExclude(readOr(g.file)).broken : []) drift.push(brokenLine(b)); }
  const planned = new Set(fullPlan(state.harness, state).map(([, d]) => d));
  if (state.files.some((f) => !planned.has(f.dest)) || state.version !== CLI_VERSION)
    info.push(`installed with ${stateFileOf(root) === OLD_STATE_FILE ? "aly" : "mamori"} ${state.version}, this is ${CLI_VERSION} — run \`${MC('update')}\`.`);
  if (stateFileOf(root) === OLD_STATE_FILE)
    info.push(`installed under the former name aly (${OLD_STATE_FILE}) — \`${MC('update')}\` renames it (${OLD_STATE_FILE}, ${OLD_STATE_DIR}/, *${OLD_NEW} → ${STATE_FILE}, ${STATE_DIR}/, *${NEW}); the guard hooks keep reading ${OLD_STATE_FILE} meanwhile.`);
  else if (fs.existsSync(path.join(root, OLD_STATE_FILE)))
    drift.push(`${OLD_STATE_FILE} left next to ${STATE_FILE} (former name, ignored) — delete it`);

  // 2. Contract slots: only the placeholders the template this install wrote
  // contains (full or short contract). contract none: the file is the project's.
  const agentsPath = path.join(root, 'AGENTS.md');
  const srcOf = (dest, dflt) => state.files.find((f) => f.dest === dest)?.src || dflt;
  if (state.contract === 'none') {
    if (!fs.existsSync(agentsPath))
      info.push('contract none and no AGENTS.md: the browser and merge guards read Zones from it, they stay silent without one.');
    else if (!/^## Zones/m.test(fs.readFileSync(agentsPath, 'utf8')))
      info.push('contract none: your AGENTS.md has no "## Zones" section — the browser and merge guards stay silent without it.');
  } else if (fs.existsSync(agentsPath)) {
    const body = fs.readFileSync(agentsPath, 'utf8');
    const slots = templateSlots(srcOf('AGENTS.md', CONTRACTS[state.contract])).filter((s) => body.includes(s));
    // Not broken (beta audit 2026-11-30: a fresh install read "BROKEN"): to do, with
    // the command that does it. --strict (CI) still fails on it.
    if (slots.length) todo.push(`AGENTS.md: ${slots.length} template slot(s) never filled (${slots.slice(0, 3).map((x) => x.split('\n')[0].slice(0, 40) + (x.length > 40 ? '…' : '')).join(', ')}${slots.length > 3 ? ', ...' : ''}) — \`${MC('setup')}\` fills them in a minute`);
    // Once setup has filled it, doctor says what setup --check says (review of
    // cb95d00): same problems, and --strict exits 1 on them as the check does.
    // A contract the human filled entirely by hand is not held to setup's closed
    // shapes: `setup --check` is there if they want it.
    const agentsRec = state.files.find((f) => f.dest === 'AGENTS.md');
    if (!slots.length && (agentsRec?.setupHash || agentsRec?.setupRan) && !agentsRec.conflict && !pendingNew(agentsPath)) {
      const r = contractCheck(root, state);
      for (const x of r.problems) drift.push(`AGENTS.md (setup --check): ${x}`);
      for (const x of r.warnings || []) info.push(`AGENTS.md (setup --check): ${x}`);
      if (!r.ok) checkFailed = true;
    }
    // A contract without Zones (review of d7fb2f9: deleting AGENTS.md.mamori-new
    // without merging gave a green doctor while the merge and browser guards, which
    // read the zones, stayed silent).
    if (!/^## Zones/m.test(body))
      todo.push('AGENTS.md has no "## Zones" section — the merge and browser guards read the zones there and stay silent without one: add it by hand (the section of AGENTS.md' + NEW + ', or of mamori\'s template)');
    if (body.includes('agent/skills/'))
      drift.push(`AGENTS.md points to agent/skills/ (mamori 0.1 layout, no longer installed) — run \`${MC('update')}\``);
    if (state.modules.includes('delivery') && !/^## Delivery/m.test(body))
      info.push('AGENTS.md has no "## Delivery" section — the gate/ship skills need the project\'s gates.');
  } else broken.push(`AGENTS.md: missing — the ${state.contract} contract is the one always-on piece`);

  // Imports and pointers in the contract files (review 2026-12-01, O1/N3).
  for (const x of importProblems(root)) if (state.contract !== 'none' || !x.startsWith('AGENTS.md')) drift.push(x);

  // 3. Harness wiring.
  if (state.harness === 'claude') {
    const overlay = path.join(root, '.claude/CLAUDE.md');
    const ourOverlay = state.contract !== 'none';
    if (fs.existsSync(overlay) && ourOverlay) {
      const ov = fs.readFileSync(overlay, 'utf8');
      const slots = templateSlots(srcOf('.claude/CLAUDE.md', OVERLAYS[state.contract])).filter((s) => ov.includes(s));
      if (slots.length) drift.push(`.claude/CLAUDE.md: ${slots.length} template slot(s) never filled or deleted (${slots.map((s) => s.split('\n')[0].slice(0, 40) + (s.length > 40 ? '…' : '')).join(', ')}) — edit it by hand (onboarding probe 2026-10-13: Claude Code refused the agent's write there, acceptEdits)`);
    }
    // Nested AGENTS.md (monorepo test 2026-12-08, Claude Code 2.1.337, 2 runs each): with a
    // CLAUDE.md at the root or in .claude/ (mamori's overlay counts), Claude Code no longer
    // loads a sub-folder's AGENTS.md when the agent opens a file there; it reads that folder's
    // CLAUDE.md only. A one-line CLAUDE.md `@AGENTS.md` next to it brings it back.
    if (fs.existsSync(overlay) || fs.existsSync(path.join(root, 'CLAUDE.md'))) {
      const unseen = nestedAgentsUnseen(root);
      if (unseen.length) todo.push(`${unseen.length} AGENTS.md in sub-folders that Claude Code does not load (${unseen.slice(0, 3).join(', ')}${unseen.length > 3 ? ', …' : ''}): with a CLAUDE.md above them, it reads only a folder's CLAUDE.md. Put a one-line CLAUDE.md containing \`@AGENTS.md\` next to each`);
    }
    if (fs.existsSync(path.join(root, 'CLAUDE.md')) && fs.existsSync(overlay))
      info.push('CLAUDE.md at the root also loads, next to .claude/CLAUDE.md: two sets of session rules — keep one, or make sure they agree.');
    if (!ourOverlay && fs.existsSync(overlay) && fs.existsSync(agentsPath) && !contractImported(root))
      info.push('contract none: .claude/CLAUDE.md does not import your AGENTS.md — with a CLAUDE.md present, Claude Code does not load it');
    if (ourOverlay && fs.existsSync(overlay) && !contractImported(root))
      broken.push('.claude/CLAUDE.md does not import AGENTS.md, nor does a CLAUDE.md at the root (add a line `@../AGENTS.md` to .claude/CLAUDE.md) — with a CLAUDE.md present, Claude Code does NOT read AGENTS.md: the contract is not loaded');
    const sp = path.join(root, '.claude/settings.json');
    if (fs.existsSync(sp)) {
      const settings = fs.readFileSync(sp, 'utf8');
      const on = (g) => !state.guardsOff.includes(g); // a guard the selection left out is not asked for
      if (on('bash') && !settings.includes('guard_bash.py')) broken.push('.claude/settings.json: guard_bash hook not wired (deterministic layer is OFF)');
      if (on('write') && !settings.includes('guard_write.py')) broken.push('.claude/settings.json: guard_write hook not wired (out-of-repo writes and the wiki review rule are OFF)');
      if (on('browser') && !settings.includes('guard_browser.py')) info.push('.claude/settings.json: guard_browser not wired — browser MCP actions on production domains (AGENTS.md Zones) will not ask first; see templates/harness/claude/settings.json');
      if (!on('merge')) { /* left out on purpose */ } else if (!settings.includes('guard_merge.py')) info.push('.claude/settings.json: guard_merge not wired — a forge MCP merge will not ask first when AGENTS.md Zones declares a human-review zone; see templates/harness/claude/settings.json');
      else {
        try {
          const bash = (JSON.parse(settings).hooks?.PreToolUse || []).filter((e) => e.matcher === 'Bash');
          if (!JSON.stringify(bash).includes('guard_merge.py'))
            info.push('.claude/settings.json: guard_merge not wired on Bash — `gh pr merge` / `glab mr merge` will not ask first (0.3.0 wires it there too); see templates/harness/claude/settings.json');
        } catch { /* unparsable settings: reported elsewhere */ }
      }
      if (on('session-age') && !settings.includes('session_age.py')) info.push('.claude/settings.json: session_age reminder not wired (UserPromptSubmit) — see templates/harness/claude/settings.json');
      // Cost layer (0.5): what the shared settings say, then the personal cache duration.
      let S = null; try { S = JSON.parse(settings); } catch { /* reported elsewhere */ }
      if (S && isObj(S)) {
        const cw = S.autoCompactWindow;
        if (cw === undefined) info.push(`cost: no autoCompactWindow in .claude/settings.json — a 1M-window model compacts near 967k, and every call past ~400k re-reads it all (mamori sets 250000; \`${MC('update')}\`).`);
        else if (typeof cw === 'number' && cw > 400000) info.push(`cost: autoCompactWindow ${cw} (yours): calls past ~400k carried most of the cost where measured; mamori uses 250000.`);
        if (on('wait') && !settings.includes('guard_wait.py')) info.push('.claude/settings.json: wait guard not wired — long sleeps and repeated status polls re-read the whole context each turn; see templates/harness/claude/settings.json');
        if (on('wait') && !fs.existsSync(path.join(root, WAIT_SH))) info.push(`${WAIT_SH} missing: the wait guard points the agent at it (\`${MC('update')}\` reinstalls it).`);
      }
      if (process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || process.env.DISABLE_AUTO_COMPACT)
        info.push(`cost: ${process.env.DISABLE_AUTO_COMPACT ? 'DISABLE_AUTO_COMPACT' : `CLAUDE_CODE_AUTO_COMPACT_WINDOW=${process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW}`} in this shell overrides the compaction threshold of .claude/settings.json.`);
      let L = null; try { L = JSON.parse(fs.readFileSync(path.join(root, '.claude/settings.local.json'), 'utf8')); } catch { /* none */ }
      const ttl = process.env.CLAUDE_CODE_PROMPT_CACHE_TTL || (L && L.promptCacheTtl);
      info.push(`cost: prompt cache ${ttl ? ttl : 'left to Claude Code (1 h on the main conversation within a subscription, 5 min with an API key or a cloud provider)'}${ttl ? (process.env.CLAUDE_CODE_PROMPT_CACHE_TTL ? ' (env)' : ' (.claude/settings.local.json)') : ''} — 1h pays when you run sessions in parallel with breaks; \`${MC('update --cache 1h')}\` or edit settings.local.json.`);
      // A hook command wired to a mamori script that is not there blocks every matching call.
      const recordedHooks = new Set(state.files.map((f) => f.dest));
      for (const m of new Set([...settings.matchAll(new RegExp(HOOK_RE.source, 'g'))].map((x) => x[0])))
        if (!fs.existsSync(path.join(root, m)) && !recordedHooks.has(m))
          broken.push(`.claude/settings.json wires ${m}, which is not installed — python3 exits 2, every matching call is blocked: remove the line (or \`${MC('update')}\`)`);
    }
    if (state.guardsOff.length) info.push(`guards left out by this selection: ${state.guardsOff.join(', ')} (\`${MC('profile')}\` shows what that leaves uncovered).`);
    if (!has('python3')) broken.push('python3 not found on PATH — the guard hooks cannot run (and the harness fails open without them)');
    if (state.skills || state.modules.length)
      info.push('per-skill usage and context cost: run /skill-doctor in a Claude Code session; retire what never triggers.');
  }
  if (state.harness === 'codex') {
    const hj = path.join(root, '.codex/hooks.json');
    if (!fs.existsSync(hj) || !fs.readFileSync(hj, 'utf8').includes('guard-bash.sh'))
      broken.push('.codex/hooks.json: guard hook not wired (deterministic layer is OFF)');
    if (!has('jq')) broken.push('jq not found on PATH — the Codex guard fails closed on every command without it');
    if (!has('python3')) broken.push('python3 not found on PATH — the Codex guard reads commands with it and fails closed on every command without it');
    if (!has('git')) broken.push('git not found on PATH — hook commands resolve the repo root with git');
    else if (!fs.existsSync(path.join(root, '.git')))
      broken.push('not a git repository root — Codex hooks locate .codex/hooks/ via `git rev-parse --show-toplevel`; outside the repo root they fail and Codex continues WITHOUT the guard');
    if (fs.existsSync(path.join(root, 'agent/skills')))
      drift.push(`agent/skills/ (mamori 0.1 layout) is not read by Codex — run \`${MC('update')}\` (skills now live in .agents/skills/)`);
    info.push('Codex loads .codex/ (sandbox + hooks) only for trusted projects — make sure this one is trusted (non-interactive: codex exec --trust).');
    // Cost layer (0.5), read from the project layer (the user layer may override it).
    const toml = fs.existsSync(path.join(root, '.codex/config.toml')) ? fs.readFileSync(path.join(root, '.codex/config.toml'), 'utf8') : '';
    const at = toml.match(/^\s*model_auto_compact_token_limit\s*=\s*(\d+)/m);
    info.push(at ? `compaction at ${at[1]} tokens (.codex/config.toml; a value in ~/.codex/config.toml or a profile may differ).` : 'no model_auto_compact_token_limit in .codex/config.toml: Codex compacts near the model\'s window (cost layer: 250000).');
    if (fs.existsSync(hj) && !fs.readFileSync(hj, 'utf8').includes('guard-wait.sh')) info.push(`wait guard not wired in .codex/hooks.json (\`${MC('update')}\` adds it).`);
    info.push('Codex has no prompt cache duration setting: the provider\'s default applies (LIMITS.md).');
  }

  if (state.harness === 'opencode') doctorOpencode(root, state, broken, drift, info);
  if (state.harness === 'grok') doctorGrok(root, state, broken, drift, todo, info);
  // Working zones (0.5.2): the perimeter, the zones files in effect, a recorded one gone.
  for (const l of zonesReport(root, state)) if (l.startsWith('TO DO ')) todo.push(l.slice(6)); else (/GONE/.test(l) ? broken : info).push(l);
  if (state.harness === 'claude') for (const [k, v] of syncLinks(root, state, { dry: true })) if (k === 'info') info.push(v); else if (k !== 'removed') drift.push(k === 'kept' ? v : `${v.replace(/ \(.*$/, '')}: missing or outdated — \`${MC('update')}\` writes it`);

  // 4. Optional modules, pending proposals, third-party skills (trust-gate).
  // Only full suggests modules: light installs none on purpose, custom chose.
  for (const m of state.profile === 'full' ? MODULES : []) {
    if (state.modules.includes(m)) continue;
    info.push(`module '${m}' not installed — optional. \`${MC('add ${m}')}\` for ${m === 'memory' ? 'project memory (wiki + human review)' : 'the delivery cycle (spec → gate → ship)'}.`);
  }
  if (state.modules.includes('memory')) {
    const count = (dir, pred) => { try { return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).filter(pred).length; } catch { return 0; } };
    const wp = count('briefs/wiki-proposals', (d) => d.isFile() && d.name.endsWith('.md'));
    const sp = count('briefs/skill-proposals', (d) => d.isDirectory());
    if (wp + sp) info.push(`${wp} wiki proposal(s), ${sp} skill proposal(s) pending — run the wiki-review skill.`);
    for (const dir of [STATE_DIR, OLD_STATE_DIR])
      if (fs.existsSync(path.join(root, dir, 'wiki-review.lock')))
        drift.push(`${dir}/wiki-review.lock present — a wiki review was left open; the wiki is writable by the agent until it is removed`);
  }
  const state_md = path.join(root, 'briefs/session-state.md');
  if (fs.existsSync(state_md)) {
    const lines = fs.readFileSync(state_md, 'utf8').split('\n').length;
    if (lines > 120) drift.push(`briefs/session-state.md: ${lines} lines — a photo is ≤120 lines; rewrite it (handoff), don't append`);
  }
  const sr = skillRootOf(state.harness);
  if (fs.existsSync(path.join(root, sr))) {
    const known = new Set(state.files.filter((f) => f.dest.startsWith(sr + '/')).map((f) => f.dest.slice(sr.length + 1).split('/')[0]));
    const thirdParty = fs.readdirSync(path.join(root, sr), { withFileTypes: true })
      .filter((d) => d.isDirectory() && !known.has(d.name)).map((d) => d.name);
    if (thirdParty.length)
      info.push(`${thirdParty.length} third-party skill(s) present (${thirdParty.slice(0, 5).join(', ')}) — mamori does not scan them; the dominant attack is NL injection inside SKILL.md. Consider claude-skill-antivirus or slowmist skill-security-audit.`);
  }

  await liveCheck(root, state, broken, info);
  if (state.harness === 'claude') {
    if (readJsonOr(personalSettings())?.disableAllHooks === true) broken.push(`${process.env.CLAUDE_CONFIG_DIR ? personalSettings() : '~/.claude/settings.json'}: "disableAllHooks" is set — Claude Code runs NO hook, every guard is off`);
    // Any tool's hook whose program is gone: Claude Code prints "hook failed" at each matching call.
    const dead = new Map();
    for (const [where, p] of [['.claude/settings.json', path.join(root, '.claude/settings.json')], ['.claude/settings.local.json', path.join(root, '.claude/settings.local.json')], [process.env.CLAUDE_CONFIG_DIR ? personalSettings() : '~/.claude/settings.json', personalSettings()]]) {
      const S = readJsonOr(p);
      for (const gs of Object.values(isObj(S) && isObj(S.hooks) ? S.hooks : {})) for (const g of Array.isArray(gs) ? gs : []) for (const h of Array.isArray(g?.hooks) ? g.hooks : []) {
        if (!isObj(h) || (h.type ?? 'command') !== 'command' || HOOK_RE.test(String(h.command))) continue;
        const w = deadHook(h.command, { root, has });
        if (w) dead.set(`${where}\t${w}`, [where, w]);
      }
    }
    for (const [where, w] of dead.values()) (args.strict ? info : todo).push(`${where} runs a hook whose program is not there: ${w.replace(os.homedir(), '~')} — Claude Code shows "hook failed" at each matching call. Not mamori's: reinstall that tool, or take the line out`);
  }

  // The selection is read from .mamori.json: a guard left out there is not checked at all.
  // Under --strict it is a DRIFT, unless the team says so on the CI line (review of abd0e86).
  if (args.strict && state.harness !== 'codex' && state.guardsOff.length && !args['accept-guards-off'])
    drift.push(`${STATE_FILE} leaves out guard(s) ${state.guardsOff.join(', ')} — doctor does not check what is left out; if your team chose it, say so on the CI line: \`${MC('doctor --strict --accept-guards-off')}\``);
  console.log(c.bold(`mamori doctor — ${root}`));
  console.log(c.dim(`harness: ${state.harness} · profile: ${state.profile} (contract ${state.contract}${state.skills ? '' : ', no core skills'}) · modules: ${state.modules.join(', ') || 'none'} · installed with ${state.version}\n`));
  for (const b of broken) console.log(`  ${c.red('✗ BROKEN')}  ${b}`);
  for (const t of todo) console.log(`  ${c.yellow('◦ TO DO')}   ${t}`);
  for (const d of drift) console.log(`  ${c.yellow('~ DRIFT')}   ${d}`);
  for (const i of info) console.log(`  ${c.dim('· info')}    ${i}`);
  if (!broken.length && !drift.length) console.log(`  ${c.green('✓')} core is healthy${state.harness === 'grok' && grokTrusted(root) === false ? ' (installed, but Grok\'s terminal ignores it until you trust the folder: above)' : todo.length ? ` (the guards run; the contract waits for \`${MC('setup')}\`)` : ''}.`);
  console.log('');
  if (checkFailed) console.log(`  ${c.yellow('!')} ${c.bold(MC('setup --check'))} fails on AGENTS.md (above)${args.strict ? ': --strict exits 1, as it does' : ''}.`);
  if (guardDrift) console.log(`  ${c.yellow('!')} a guard file drifted (above)${args.strict ? ': --strict exits 1 — in CI, this is the line that catches a rewritten guard' : ''}.`);
  if (args.strict && drift.length && !checkFailed && !guardDrift) console.log(`  ${c.yellow('!')} --strict exits 1 on every DRIFT line above.`);
  return broken.length || (args.strict && (todo.length || checkFailed || guardDrift || drift.length)) ? 1 : 0;
}

// ---------------------------------------------------------------------------
// setup (0.5.1, beta audit 2026-11-30): fill the contract's <…> slots from what the
// repo shows, at most three questions, a diff before writing, then a
// deterministic check. Only slot lines are touched: the rest of the contract
// (Agent posture…) stays byte for byte, and `setup --check` proves it.
// ---------------------------------------------------------------------------

const CRITICAL_PATHS = ['infra', 'terraform', 'k8s', 'kubernetes', 'helm', 'charts', 'deploy', 'deployment', 'deployments',
  'ansible', 'migrations', 'db/migrations', 'prisma/migrations', '.github/workflows', '.gitlab-ci.yml'];
const VENDORED_PATHS = ['vendor', 'third_party', 'third-party', 'external', 'generated'];
const SOURCE_PATHS = ['src', 'app', 'lib', 'pkg', 'cmd', 'internal', 'packages', 'services'];
const readJsonOr = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const readOr = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
// Claude Code loads the root CLAUDE.md and .claude/CLAUDE.md both: an import of
// AGENTS.md by either one loads the contract (review of 2026-12-05, B4).
const OVERLAY_IMPORT = /^@(\.\.\/)?AGENTS\.md\s*$/m;
const ROOT_IMPORT = /^@(\.\/)?AGENTS\.md\s*$/m;
const contractImported = (root) =>
  OVERLAY_IMPORT.test(readOr(path.join(root, '.claude/CLAUDE.md'))) || ROOT_IMPORT.test(readOr(path.join(root, 'CLAUDE.md')));

// What the repo says about itself. Files only; nothing is run.
function detectProject(root) {
  const ex = (r) => fs.existsSync(path.join(root, r));
  const pkg = readJsonOr(path.join(root, 'package.json'));
  const py = readOr(path.join(root, 'pyproject.toml')), cargo = readOr(path.join(root, 'Cargo.toml'));
  const gomod = readOr(path.join(root, 'go.mod')), make = readOr(path.join(root, 'Makefile'));
  const toml = (t, table, key) => t.match(new RegExp(`^\\[${table}\\][^\\[]*?^${key}\\s*=\\s*"([^"\\n]+)"`, 'ms'))?.[1];
  const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const name = str(pkg?.name) || toml(py, 'project', 'name') || toml(py, 'tool\\.poetry', 'name') || toml(cargo, 'package', 'name')
    || gomod.match(/^module\s+(\S+)/m)?.[1].split('/').pop() || path.basename(root);
  const readme = readOr(path.join(root, 'README.md')).split('\n').map((l) => l.trim())
    .find((l) => l.length > 20 && !/^(#|!|\[|<|`|>|\||-{3})/.test(l));
  const description = str(pkg?.description) || toml(py, 'project', 'description') || toml(cargo, 'package', 'description')
    || (readme ? readme.slice(0, 240) : null);
  const pm = ex('pnpm-lock.yaml') ? 'pnpm' : ex('yarn.lock') ? 'yarn' : ex('bun.lockb') || ex('bun.lock') ? 'bun' : 'npm';
  const run = (s) => (s === 'test' ? `${pm} test` : `${pm} run ${s}`);
  const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {};
  const target = (t) => new RegExp(`^${t}\\s*:`, 'm').test(make);
  const cmd = {};
  if (str(scripts.test) && !/no test specified/.test(scripts.test)) cmd.test = run('test');
  else if (target('test')) cmd.test = 'make test';
  else if (gomod) cmd.test = 'go test ./...';
  else if (cargo) cmd.test = 'cargo test';
  else if (/pytest/.test(py) || ex('pytest.ini') || ex('conftest.py') || ex('tests/conftest.py')) cmd.test = 'pytest';
  if (str(scripts.lint)) cmd.lint = run('lint');
  else if (target('lint')) cmd.lint = 'make lint';
  else if (cargo) cmd.lint = 'cargo clippy';
  else if (gomod) cmd.lint = 'go vet ./...';
  if (pkg) cmd.install = pm === 'npm' ? (ex('package-lock.json') ? 'npm ci' : 'npm install') : `${pm} install`;
  else if (py) cmd.install = ex('uv.lock') ? 'uv sync' : ex('poetry.lock') ? 'poetry install' : 'pip install -e .';
  else if (ex('requirements.txt')) cmd.install = 'pip install -r requirements.txt';
  else if (gomod) cmd.install = 'go mod download';
  else if (cargo) cmd.install = 'cargo build';
  if (str(scripts.dev)) cmd.run = run('dev');
  else if (str(scripts.start)) cmd.run = run('start');
  else if (target('run')) cmd.run = 'make run';
  else if (cargo) cmd.run = 'cargo run';
  // A workflow file with no job is not a CI (setup-agent run 2026-11-30: the agent saw it, setup did not).
  const ghJobs = (() => { try { return fs.readdirSync(path.join(root, '.github/workflows')).some((f) => /\.ya?ml$/.test(f) && /^jobs\s*:/m.test(readOr(path.join(root, '.github/workflows', f)))); } catch { return false; } })();
  const ci = ghJobs ? 'GitHub Actions' : ex('.gitlab-ci.yml') ? 'GitLab CI' : ex('.circleci') ? 'CircleCI' : ex('Jenkinsfile') ? 'Jenkins' : null;
  const asPath = (d) => { try { return fs.statSync(path.join(root, d)).isDirectory() ? `${d}/` : d; } catch { return d; } };
  // Repo metadata is data: a URL only if it parses as one, on one line (review 2026-11-30).
  const hp = str(pkg?.homepage);
  let prodUrl = hp && /^https:\/\//.test(hp) ? safeUrl(hp) : null;
  if (prodUrl && /github\.(com|io)|gitlab\.com|npmjs/.test(prodUrl)) prodUrl = null;
  if (!prodUrl) prodUrl = safeUrl(readOr(path.join(root, 'CNAME')).trim().split('\n')[0]);
  // Repo text that lands in the always-loaded contract is cut to one plain line:
  // a hostile manifest must not write instructions into it (beta review 2026-11-30).
  const clean = (v, n) => (v ? v.replace(/[\r\n`<>]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n) || null : null);
  return {
    name: safeName(name) || safeName(path.basename(root)) || 'project', cmd, ci, prodUrl, // no description: prose comes only from the human (review 2026-12-01)
    critical: CRITICAL_PATHS.filter(ex).map(asPath),
    vendored: VENDORED_PATHS.filter(ex).map(asPath),
    source: SOURCE_PATHS.filter(ex).map(asPath),
  };
}

const ticks = (xs) => xs.map((x) => `\`${x}\``).join(', ');
const ZONE_EXAMPLE = /<Map the repo \(and environments\) by consequence of error\. Example:>\n(?:- `<path or env>` — production-critical\. Change with gates green \+ human review\.\n)?(?:- `<path or env>` — internal, reversible\. Full autonomy\.\n)?(?:- `<path>` — generated \/ vendored\. Do not hand-edit\.\n)?(?:- `https:\/\/<prod domain>` — production\. Browser clicks, typing and navigation\n {2}there ask the human first\.\n)?/;

// The contract with its slots filled from `a` (the answers). Returns the new text.
function fillContract(text, a) {
  let t = text.replace(/^# AGENTS\.md — <project name>$/m, `# AGENTS.md — ${a.name}`);
  // What this project is (full contract)
  const desc = a.description ? a.description.replace(/[#<>`]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : null;
  t = t.replace(/<One or two sentences: what it does, who it serves, what stage it is at\n\(prototype \/ production with live users \/ internal tool\)\.>\n/,
    desc ? `${desc}\n` : '');
  // Setup & commands (full contract)
  const line = (label) => new RegExp(`^- ${label}: \`<command>\`\\n`, 'm');
  for (const [label, k] of [['Install', 'install'], ['Run locally', 'run'], ['Tests', 'test'], ['Lint \\/ typecheck', 'lint']])
    t = t.replace(line(label), a.cmd[k] ? `- ${label.replace('\\/', '/')}: \`${a.cmd[k]}\`\n` : '');
  t = t.replace(/^<Delete lines that don't apply\.>\n/m, '');
  // Zones
  const zones = [];
  if (a.critical.length) zones.push(`- ${ticks(a.critical)} — production-critical. Change with gates green + human review.`);
  zones.push(`- ${a.source.length ? ticks(a.source) : 'everything else'} — internal, reversible. Full autonomy.`);
  if (a.vendored.length) zones.push(`- ${ticks(a.vendored)} — generated / vendored. Do not hand-edit.`);
  if (a.prodUrl) zones.push(`- \`${a.prodUrl}\` — production. Browser clicks, typing and navigation\n  there ask the human first.`);
  t = t.replace(ZONE_EXAMPLE, zones.join('\n') + '\n');
  // Delivery
  t = t.replace(/<The gates this project actually has, in order\. Each one is a command with an\nexit code, or a named human check\. Delete what doesn't exist \(no CI is fine —\nsay so\)\.(?: The `gate` skill runs exactly this list\.)?>\n/, '');
  t = t.replace(/^- Unit: `<command>`$/m, a.cmd.test ? `- Unit: \`${a.cmd.test}\`` : '- Unit: none yet (no test command found) — say so when reporting done.');
  t = t.replace(/^- Environment: `<command or "deploy to <env> then <check>">`\n/m, '');
  t = t.replace(/^- Integrate: <draft MR\/PR, human merge \| solo: auto-merge when CI is green \| no CI: merge after local gates>$/m,
    a.ci ? `- Integrate: draft MR/PR, human merge (CI: ${a.ci}).` : '- Integrate: no CI — merge after the local gates above.');
  t = t.replace(/^<Keep only if the memory module is installed\.>\n/m, '');
  // Sections left with nothing under their heading go (What this project is, Setup & commands).
  t = t.replace(/^## (What this project is|Setup & commands)\n\n(?=## )/gm, '');
  return t;
}

function fillOverlay(text) {
  return text.replace(/\n## Project-specific Claude notes\n<Plugins in use, model\/effort preferences, MCP servers\. Delete if empty\.>\n/, '\n')
    // The memory module's slot (only rendered when it is installed): its own answer, no question
    // (beta.8: doctor --strict fails on any DRIFT, and a full install left it for the human).
    .replace(/^<If the memory module is installed: read wiki\/README\.md and\nbriefs\/session-state\.md silently\. Otherwise delete this section\.>$/m,
      'Read wiki/README.md and briefs/session-state.md silently.');
}

// Line diff (LCS), enough for a one-screen contract.
function lineDiff(a, b) {
  const x = a.split('\n'), y = b.split('\n');
  const L = Array.from({ length: x.length + 1 }, () => new Array(y.length + 1).fill(0));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--)
    L[i][j] = x[i] === y[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0, j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) { i++; j++; continue; }
    if (i < x.length && (j === y.length || L[i + 1][j] >= L[i][j + 1])) out.push(c.red(`  - ${x[i++]}`));
    else out.push(c.green(`  + ${y[j++]}`));
  }
  return out;
}

// Values that may enter the always-loaded contract (review 2026-11-30: a homepage
// "https://x` — internal. Full autonomy.\n\nOrders…" passed the old regex).
// Each one is data in a fixed shape, one line, bounded; anything else is refused.
const HOSTNAME = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
function safeUrl(v) {
  if (typeof v !== 'string' || !v || v.length > 200 || /[\s`<>"'\\]/.test(v)) return null;
  let u;
  try { u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`); } catch { return null; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || !HOSTNAME.test(u.hostname)) return null;
  return `${u.protocol}//${u.host}`;
}
// A path names a part of the repo: no joker, no "everything" ('.', './', '/'), no '..'.
const PATH_RE = /^[A-Za-z0-9_.@+\/-]{1,80}$/;
const BROAD = (v) => /^[./]*$/.test(v) || v.split('/').includes('..');
const safePath = (v) => (typeof v === 'string' && PATH_RE.test(v) && !BROAD(v) ? v : null);
// A gate command is a known project runner with plain arguments (review 2026-12-01:
// `curl … | sh` passed as a test command, and the gate skill runs that list).
// No pipe, chaining, substitution, redirection, backslash, URL or '..'.
const RUNNERS = '(?:npm|pnpm|yarn|npx|bun|node|python3?|pip3?|pytest|make|go|cargo|uv|poetry|mvn|gradle|\\./gradlew|\\./mvnw|\\./scripts/[A-Za-z0-9_./-]+|scripts/[A-Za-z0-9_./-]+)';
const CMD_SHAPE = new RegExp(`^${RUNNERS}(?: [^|;&$\`<>"'\\n\\r\\\\]{1,140})?$`);
const INLINE_CODE = /(^|\s)(-e|-c|-p|--eval|--print|--command)(\s|=|$)/; // node -e, python -c: code, not a gate
const safeCmd = (v) => (typeof v === 'string' && CMD_SHAPE.test(v.trim()) && !INLINE_CODE.test(v) && !/:\/\//.test(v) && !/(^|[\s/])\.\.(\/|\s|$)/.test(v) ? v.trim() : null);
// A project name is a package-like label (review 2026-12-01: letters and spaces let a
// manifest write a sentence into the title): no space, 40 characters at most.
// …and not a path either (review 2026-12-01: `@docs/rules.md` in the title is a Claude Code import).
// A scoped package keeps its last part (@scope/pkg → pkg).
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
const FILE_EXT = /\.(md|mdx|txt|json|jsonc|ya?ml|toml|js|mjs|cjs|ts|py|sh)$/i;
const safeName = (v) => {
  if (typeof v !== 'string') return null;
  const n = v.trim().replace(/^@[A-Za-z0-9._-]+\/(?=[A-Za-z0-9])/, '');
  return NAME_RE.test(n) && !FILE_EXT.test(n) ? n : null;
};

// The lines a filled slot may become, by section: a closed list of shapes.
const Z = '`[A-Za-z0-9_.@+:\\/-]{1,80}`';
const ZLIST = `${Z}(?:, ${Z}){0,11}`;
const cmdLine = (label) => (l) => { const m = l.match(new RegExp(`^- ${label}: \`([^\`]+)\`$`)); return !!(m && safeCmd(m[1])); };
const FREE = {
  '': { max: 1, re: [(l) => { const m = l.match(/^# AGENTS\.md — (.+)$/); return !!(m && safeName(m[1]) === m[1]); }] },
  // Prose only from the human's own typed answer (its hash is in the state); never from the repo or an agent.
  '## What this project is': { max: 1, re: [], prose: true },
  '## Setup & commands': { max: 4, re: [cmdLine('Install'), cmdLine('Run locally'), cmdLine('Tests'), cmdLine('Lint \\/ typecheck')] },
  '## Zones & criticality': { max: 13, re: [
    new RegExp(`^- (?:${ZLIST}|everything else) — (?:production-critical\\. Change with gates green \\+ human review\\.|internal, reversible\\. Full autonomy\\.|generated / vendored\\. Do not hand-edit\\.)$`),
    new RegExp(`^- ${ZLIST} — production\\. Browser clicks, typing and navigation$`),
    /^ {2}there ask the human first\.$/] },
  '## Delivery — definition of done': { max: 4, re: [
    cmdLine('Unit'), /^- Unit: none yet \(no test command found\) — say so when reporting done\.$/,
    cmdLine('Environment'),
    /^- Integrate: (?:draft MR\/PR, human merge(?: \(CI: [A-Za-z ]{1,30}\))?\.|solo: auto-merge when CI is green\.|no CI — merge after the local gates above\.)$/] },
};
const LINE_MAX = 300; // bytes per line written into a slot
// A zone line whose paths cover everything ('.', './', '/', '..') is refused, whatever its words.
const zoneTooBroad = (l) => /^- `/.test(l) && [...l.matchAll(/`([^`]+)`/g)].some(([, p]) => !/^https?:\/\//.test(p) && BROAD(p));
// N1 (review 2026-12-01): a "Full autonomy" zone naming a production-looking path is
// warned about, not refused — the check cannot know the repo's truth (threat model:
// the agent acts in good faith, the guards catch its mistakes).
const PROD_WORDS = /(^|[`/_.-])(prod|production|deploy|deployment|infra|k8s|kubernetes|terraform|helm|charts?|release)([`/_.-]|$)/i;
const prodLikeAutonomy = (l) => /— internal, reversible\. Full autonomy\.$/.test(l) && [...l.matchAll(/`([^`]+)`/g)].some(([, p]) => PROD_WORDS.test(p));

// O1/N3 (review 2026-12-01): what the contract files import or point at. Claude Code
// reads `@path` in CLAUDE.md and in what it imports (AGENTS.md included) as an
// import; the only one mamori writes is `@../AGENTS.md` in .claude/CLAUDE.md.
// A pointer to a *.before-mamori copy would load the text --replace moved out.
function importProblems(root) {
  const out = [];
  for (const [rel, allowed] of [['AGENTS.md', []], ['.claude/CLAUDE.md', ['@../AGENTS.md']]]) {
    const p = path.join(root, rel);
    if (!fs.existsSync(p) || isLink(p)) continue;
    const text = fs.readFileSync(p, 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
    for (const m of text.matchAll(/(?:^|\s)(@[^\s`]+)/gm))
      if (!allowed.includes(m[1].trim())) out.push(`${rel}: imports ${m[1]} — not mamori's (Claude Code loads it with the contract)`);
    if (/\.before-mamori/.test(fs.readFileSync(p, 'utf8'))) out.push(`${rel}: points at a *.before-mamori copy — that text was moved out of the contract on purpose`);
  }
  return out;
}

// Template lines that belong to a slot: inside a <…> match, or the indented
// continuation right after a slot line.
function slotLineMarks(text) {
  const lines = text.split('\n'), mark = new Array(lines.length).fill(false);
  const starts = []; let off = 0;
  for (const l of lines) { starts.push(off); off += l.length + 1; }
  const lineAt = (i) => { let k = 0; while (k + 1 < starts.length && starts[k + 1] <= i) k++; return k; };
  for (const m of text.matchAll(new RegExp(SLOT_RE.source, 'g'))) for (let k = lineAt(m.index); k <= lineAt(m.index + m[0].length - 1); k++) mark[k] = true;
  for (let k = 1; k < lines.length; k++) if (!mark[k] && mark[k - 1] && /^ {2}\S/.test(lines[k])) mark[k] = true;
  return lines.map((l, k) => ({ l, slot: mark[k] }));
}

// The deterministic gate on a filled contract (setup, setup --agent): every
// fixed line of mamori's template present, in order; every other line one of
// the shapes above (or a slot still unfilled, reported as such), bounded in
// bytes; no section that is not mamori's; prose only if the human typed it.
function contractCheck(root, state, { own = false } = {}) {
  const problems = [], warnings = [];
  const rec = state.files.find((f) => f.dest === 'AGENTS.md');
  const src = rec?.src || CONTRACTS[state.contract];
  const p = path.join(root, 'AGENTS.md');
  if (!fs.existsSync(p) || isLink(p)) return { ok: false, problems: ['AGENTS.md is missing'], warnings, lines: 0 };
  const body = fs.readFileSync(p, 'utf8');
  const tpl = renderText(src, fs.readFileSync(path.join(TPL, src), 'utf8'), state);
  const slots = templateSlots(src).filter((x) => body.includes(x));
  if (slots.length) problems.push(`${slots.length} slot(s) still to fill: ${slots.slice(0, 3).map((x) => x.split('\n')[0].slice(0, 50)).join(' · ')}`);
  const tSec = splitSections(tpl) || [], fSec = splitSections(body);
  if (!fSec) return { ok: false, problems: [...problems, 'two sections with the same heading'], warnings, lines: body.split('\n').length };
  const known = new Set(tSec.map((x) => x.key));
  const show = (l) => JSON.stringify(l.length > 70 ? l.slice(0, 70) + '…' : l);
  // Sections: mamori's only, in mamori's order.
  let order = -1;
  const prose = new Set(state.setupProse || []);
  // A section that is not mamori's is refused (review 2026-12-01, B-d: a fabricated
  // "Kept from…" section). --own-sections is the human's report (CI): their own
  // sections are listed, not certified, and still count in the bounds; a "Kept
  // from…" section is refused either way (review of cb95d00). No message ever
  // suggests the option: an agent reading a refusal must not learn a way round it.
  let own_n = 0;
  fSec.forEach((x) => {
    if (!known.has(x.key)) {
      if (!own || !x.key || /^## Kept from/i.test(x.key)) problems.push(`section "${x.key.slice(3) || '(top of file)'}" is not part of mamori's contract (setup --check certifies mamori's contract only)`);
      else {
        own_n++;
        warnings.push(`section "${x.key.slice(3)}" is not mamori's: not certified — the review on the forge certifies it (CODEOWNERS on AGENTS.md)`);
      }
      return;
    }
    const k = tSec.findIndex((t) => t.key === x.key);
    if (k < order) problems.push(`section "${x.key.slice(3)}" is out of mamori's order`);
    order = Math.max(order, k);
  });
  const fileOf = new Map(fSec.map((x) => [x.key, x.text]));
  for (const t of tSec) {
    const name = t.key ? `"${t.key.slice(3)}"` : 'the top of the file';
    const tl = slotLineMarks(t.text).filter((x) => x.l.trim());
    const fixed = tl.filter((x) => !x.slot).map((x) => x.l);
    const slotText = new Set(tl.filter((x) => x.slot).map((x) => x.l));
    if (!fileOf.has(t.key)) {
      if (fixed.some((l) => !/^## /.test(l))) problems.push(`section ${name} is missing (it is part of mamori's contract)`);
      continue;
    }
    const free = FREE[t.key] || { max: 0, re: [] };
    const fl = fileOf.get(t.key).split('\n').filter((l) => l.trim());
    let j = 0, nFree = 0;
    const take = (l) => {
      if (slotText.has(l)) return true; // still a slot: counted above
      if (Buffer.byteLength(l) > LINE_MAX) { problems.push(`${name}: a ${Buffer.byteLength(l)}-byte line, over the ${LINE_MAX}-byte bound`); return true; }
      if (free.prose && prose.has(sha(Buffer.from(l)))) { nFree++; return true; } // drift detection, not proof of authorship
      if (free.re.some((r) => (typeof r === 'function' ? r(l) : r.test(l))) && !zoneTooBroad(l)) { nFree++; if (prodLikeAutonomy(l)) warnings.push(`${name}: ${show(l)} gives full autonomy to a path that looks like production — check it is what you mean`); return true; }
      problems.push(`${name}: line not allowed here ${show(l)} (only <…> slots change, in the shapes setup writes)`);
      return true;
    };
    for (const f of fixed) {
      const k = fl.indexOf(f, j);
      if (k === -1) { problems.push(`${name}: mamori's line changed or missing ${show(f)}`); continue; }
      while (j < k) take(fl[j++]);
      j = k + 1;
    }
    while (j < fl.length) take(fl[j++]);
    if (nFree > free.max) problems.push(`${name}: ${nFree} filled lines, over the ${free.max} bound`);
  }
  const n = body.split('\n').length;
  const tn = tpl.split('\n').length, max = Math.max(Math.ceil(tn * 1.5), tn + 25);
  if (n > max) problems.push(`${n} lines, over the ${max} bound: every line costs context in every session`);
  const bytes = Buffer.byteLength(body), maxBytes = Buffer.byteLength(tpl) + 4000;
  if (bytes > maxBytes) problems.push(`${bytes} bytes, over the ${maxBytes}-byte bound`);
  problems.push(...importProblems(root));
  return { ok: !problems.length, problems, warnings, lines: n, own: own_n };
}

const SETUP_AGENT = '.mamori/SETUP-AGENT.md';
function agentDirective(cli, a) {
  return `# Fill this project's AGENTS.md with the human (mamori setup)

You are setting up mamori's contract for this repository, with the human who
asked you. Work in this order and keep it short: the whole setup is a few minutes.

1. Read \`AGENTS.md\`. You do not edit it: mamori's guards refuse any write
   to the contract files (AGENTS.md, .claude/CLAUDE.md, .mamori.json). mamori
   writes it, from closed-shape answers you pass as options.
2. Look at the repo (manifests, CI files, top-level folders) to propose three
   values: the production-critical paths, the production URL if any, and the
   test command. mamori's own reading of the repo, as a starting point:
   ${JSON.stringify({ name: a.name, commands: a.cmd, ci: a.ci, critical: a.critical, source: a.source, vendored: a.vendored, prodUrl: a.prodUrl })}
3. Ask the human at most three questions, in one message, for what the repo
   cannot tell you. Accept "skip". Write no prose: a project description is the
   human's to type, on their terminal, with \`${MC('setup')}\`.
4. Show the human what mamori would write, and wait for a yes:
   \`${cli} setup --yes --dry-run --critical <a/,b/> --prod-url <https://host> --test-cmd "<runner args>"\`
   (leave out an option to keep mamori's reading; \`-\` means none). Paths take
   letters, digits and \`. _ @ + - /\`; the URL is one http(s) origin; the test
   command is a project runner (npm, pnpm, yarn, npx, node, python, pytest,
   make, go, cargo, uv, poetry, mvn, gradle, ./scripts/…) with plain arguments
   — no pipe, \`;\`, \`&&\`, \`$(\`, redirection, quote or URL. mamori refuses
   anything else and writes nothing.
5. After the yes, run the same command without \`--dry-run\`, then
   \`${cli} setup --check\` and report its last line. Touch no other file.
`;
}

async function cmdSetup(args) {
  const root = path.resolve(args.dir || '.');
  const state = loadState(root);
  if (!state) { console.error(c.red(`no ${STATE_FILE} here — run \`${MC('init')}\` first (it chains into setup).`)); return 1; }
  if (state.contract === 'none') { console.log('contract none: AGENTS.md is yours, mamori does not fill it. Nothing to do.'); return 0; }
  const rec = state.files.find((f) => f.dest === 'AGENTS.md');
  const p = path.join(root, 'AGENTS.md');
  if (args.check) {
    const r = contractCheck(root, state, { own: !!args['own-sections'] });
    for (const x of r.problems) console.log(`  ${c.red('✗')} ${x}`);
    for (const x of r.warnings || []) console.log(`  ${c.yellow('!')} ${x}`);
    console.log(r.ok ? `${c.green('✓')} AGENTS.md: no slot left, every line of mamori's contract in place, filled lines in setup's shapes, ${r.lines} lines${r.own ? ` (${r.own} section(s) not mamori's, not certified)` : ''}.` : c.red('✗ setup check failed'));
    return r.ok ? 0 : 1;
  }
  if (pendingNew(p) || rec?.conflict) {
    console.log(`${c.yellow('!')} AGENTS.md is your own file (mamori's proposal waits in AGENTS.md${NEW}). Merge what you want from it, then delete it;`);
    console.log(`  or start from mamori's contract: ${c.bold(MC('init --replace'))} on a fresh install (yours is moved to AGENTS.md.before-mamori, not loaded).`);
    return 0;
  }
  const before = readOr(p);
  const slotsLeft = templateSlots(rec?.src || CONTRACTS[state.contract]).filter((s) => before.includes(s));
  if (!slotsLeft.length) { console.log(`${c.green('✓')} AGENTS.md has no slot left to fill. ${c.bold(MC('setup --check'))} verifies it.`); return 0; }
  const d = detectProject(root);
  // The command the agent runs back: the npx form when installed that way, else this
  // script with $HOME kept symbolic (no personal path in a file someone may commit).
  const self = fileURLToPath(import.meta.url);
  const home = os.homedir();
  const cli = ME.startsWith('npx') ? ME : `node "${home && self.startsWith(home + path.sep) ? '$HOME' + self.slice(home.length) : self}"`;
  if (args.agent) {
    if (args['dry-run']) { console.log(`Would write ${SETUP_AGENT} (the directive your agent follows). Nothing written.`); return 0; }
    fs.mkdirSync(path.join(root, STATE_DIR), { recursive: true });
    writeOwn(path.join(root, SETUP_AGENT), agentDirective(cli, d), false);
    syncExclude(root, state); // off git status: it is the agent's working note, with your paths
    console.log(`Wrote ${SETUP_AGENT}. In your agent (Claude Code, Codex, OpenCode, Grok Build), say:\n`);
    console.log(`  ${c.bold(`Read ${SETUP_AGENT} and follow it.`)}\n`);
    console.log(c.dim(`It fills the slots with you, shows the diff, then runs \`${cli} setup --check\` (exit 0 = done). Delete the file afterwards, or \`${MC('remove')}\` does.`));
    return 0;
  }
  const a = { ...d, cmd: { ...d.cmd } };
  // Answers (flags or typed) take the same shapes as what the repo shows; a bad one is refused, not written.
  const paths = (v) => { const xs = v.split(',').map((x) => x.trim()).filter(Boolean); return xs.every(safePath) ? xs : null; };
  const bad = (what, v) => { console.error(c.red(`${what}: ${JSON.stringify(v)} refused (${what === '--prod-url' ? 'not a single http(s) URL' : what === '--critical' ? 'paths: letters, digits, . _ @ + - /, no ..' : 'one line, no backtick'}) — nothing written`)); return 1; };
  if (args['prod-url'] !== undefined && args['prod-url'] !== '-' && !safeUrl(args['prod-url'])) return bad('--prod-url', args['prod-url']);
  if (args['test-cmd'] !== undefined && args['test-cmd'] !== '-' && !safeCmd(args['test-cmd'])) return bad('--test-cmd', args['test-cmd']);
  if (args.critical !== undefined && args.critical !== '-' && !paths(args.critical)) return bad('--critical', args.critical);
  if (args['prod-url'] !== undefined) a.prodUrl = args['prod-url'] === '-' ? null : safeUrl(args['prod-url']);
  if (args['test-cmd'] !== undefined) a.cmd.test = args['test-cmd'] === '-' ? null : safeCmd(args['test-cmd']);
  if (args.critical !== undefined) a.critical = args.critical === '-' ? [] : paths(args.critical);
  // One asker for the whole run (init passes its own): answers typed ahead are buffered by it.
  const q = !args.yes && !args['dry-run'] ? (args.asker || makeAsker()) : null;
  if (q) {
    console.log(c.bold('Fill AGENTS.md') + c.dim(' — three questions (four on the full contract), Enter keeps what mamori read in the repo, "-" means none.\n'));
    if (args.critical === undefined) {
      const v = (await q.ask(`1/3 Production-critical paths (changes need your review)${a.critical.length ? ` [${a.critical.join(', ')}]` : ' [none found]'}: `)).trim();
      if (v === '-') a.critical = []; else if (v && paths(v)) a.critical = paths(v); else if (v) console.log(c.yellow(`  refused (paths: letters, digits, . _ @ + - /): kept [${a.critical.join(', ') || 'none'}]`));
    }
    if (args['prod-url'] === undefined) {
      const v = (await q.ask(`2/3 Production URL (browser actions there ask you first)${a.prodUrl ? ` [${a.prodUrl}]` : ' [none]'}: `)).trim();
      if (v === '-') a.prodUrl = null; else if (v && safeUrl(v)) a.prodUrl = safeUrl(v); else if (v) console.log(c.yellow(`  refused (not a single http(s) URL): kept ${a.prodUrl || 'none'}`));
    }
    if (args['test-cmd'] === undefined) {
      const v = (await q.ask(`3/3 Test command${a.cmd.test ? ` [${a.cmd.test}]` : ' [none found]'}: `)).trim();
      if (v === '-') a.cmd.test = null; else if (v && safeCmd(v)) a.cmd.test = safeCmd(v); else if (v) console.log(c.yellow(`  refused (one line, no backtick): kept ${a.cmd.test || 'none'}`));
    }
  }
  // Prose (the project description, full contract) comes only from the human's
  // own typed answer, never from the repo or an agent; its hash is recorded so
  // the check knows it (review 2026-12-01).
  a.description = null;
  const full = before.includes('## What this project is\n<One or two sentences');
  // Only on a real terminal (review 2026-12-01): a pipe or an agent's shell is not a human typing.
  if (q && full && process.stdin.isTTY && process.stdout.isTTY) {
    const v = (await q.ask(`4/4 In one line, what does this project do? (yours, written as typed; Enter = skip): `)).trim().replace(/[#<>`]+/g, ' ').replace(/\s+/g, ' ');
    if (v && Buffer.byteLength(v) <= LINE_MAX) a.description = v;
    else if (v) console.log(c.yellow(`  over ${LINE_MAX} bytes: skipped`));
  }
  const after = fillContract(before, a);
  const ovp = path.join(root, '.claude/CLAUDE.md');
  const ovRec = state.files.find((f) => f.dest === '.claude/CLAUDE.md');
  const ovBefore = ovRec && !ovRec.conflict && fs.existsSync(ovp) ? readOr(ovp) : null;
  const ovAfter = ovBefore === null ? null : fillOverlay(ovBefore);
  console.log(`\n${c.bold('AGENTS.md')} — what setup writes:`);
  for (const l of lineDiff(before, after)) console.log(l);
  if (ovAfter !== null && ovAfter !== ovBefore) { console.log(`${c.bold('.claude/CLAUDE.md')}:`); for (const l of lineDiff(ovBefore, ovAfter)) console.log(l); }
  if (args['dry-run']) { console.log(c.dim('\n--dry-run: nothing written.')); return 0; }
  if (q) {
    const ok = yesNo(await q.ask('\nWrite it? [Y/n]: '), true);
    q.close();
    if (!ok) { console.log(`Nothing written. \`${MC('setup')}\` again when you want, or fill the <…> by hand.`); return 1; }
  }
  fs.writeFileSync(p, after);
  // setupHash tells remove "this file is mamori's text": only when setup started
  // from mamori's untouched template (review of cb95d00: a section the human
  // added before setup was hashed in, then deleted by remove). Otherwise the
  // file stays the human's: remove keeps it.
  const pristine = (rec2, text) => rec2 && [rec2.hash, rec2.replacedHash].includes(sha(Buffer.from(text)));
  // setupRan: doctor keeps checking this contract as setup --check does, whoever edits it later.
  if (rec) { rec.setupRan = true; if (pristine(rec, before)) rec.setupHash = sha(Buffer.from(after)); else delete rec.setupHash; }
  if (a.description) state.setupProse = [...new Set([...(state.setupProse || []), sha(Buffer.from(a.description))])];
  if (ovAfter !== null && ovAfter !== ovBefore) { fs.writeFileSync(ovp, ovAfter); if (pristine(ovRec, ovBefore)) ovRec.setupHash = sha(Buffer.from(ovAfter)); else delete ovRec.setupHash; }
  saveState(root, state);
  const r = contractCheck(root, state);
  for (const x of [...r.problems, ...(r.warnings || [])]) console.log(`  ${c.yellow('!')} ${x}`);
  console.log(r.ok ? `\n${c.green('✓')} AGENTS.md filled (${r.lines} lines). Edit it whenever you like; ${c.bold(MC('doctor'))} checks the install.` : `\n${c.yellow('!')} filled, with what is listed above left for you.`);
  return r.ok ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

// Boolean options. An option nobody knows is refused (beta audit 2026-11-30: an
// imagined `--dry-run` used to be ignored, and the install ran for real).
const BOOL_FLAGS = ['--force', '--dry-run', '--verbose', '--local', '--strict', '--accept-guards-off', '--agent', '--check', '--replace', '--own-sections'];
const VALUE_FLAGS = ['--harness', '--modules', '--dir', '--profile', '--contract', '--skills', '--no-guard', '--cache',
  '--prod-url', '--test-cmd', '--critical'];
function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--yes' || a === '-y') args.yes = true;
    else if (a === '--help' || a === '-h') args.help = true;
    else if (BOOL_FLAGS.includes(a)) args[a.slice(2)] = true;
    else if (/^--?[a-zA-Z]/.test(a) && !VALUE_FLAGS.includes(a)) {
      console.error(`${c.red(`unknown option ${a}`)} — nothing was done. ${c.bold(MC('help'))} lists the options.`);
      process.exit(1);
    } else if (VALUE_FLAGS.includes(a)) {
      const v = argv[i + 1];
      // A value never starts with "-" (review of 07c4a83: `--dir -h` made the guard
      // read "-h", help, while remove ran); --test-cmd keeps its own shape check.
      // A lone "-" is a value: "none" for --critical / --prod-url (SETUP-AGENT.md;
      // review of 8711641 found it refused).
      if (v === undefined || (v.startsWith('-') && v !== '-' && a !== '--test-cmd')) {
        console.error(c.red(`missing value for ${a}`));
        process.exit(1);
      }
      if (a === '--no-guard') (args['no-guard'] = args['no-guard'] || []).push(argv[++i]); // repeatable
      else args[a.slice(2)] = argv[++i];
    } else args._.push(a);
  }
  return args;
}

const USAGE = `${c.bold('mamori')} — a protective layer for your coding agents (v${CLI_VERSION})
${ME === 'mamori' ? '' : `\n  Installed through npx: type ${c.bold(ME)} where this help says mamori.\n`}
  mamori init [--yes] [--dry-run] [--local] [--replace] [--harness claude|codex|opencode|grok] [--profile light|full|custom] [--modules …] [--dir path]
      Install. Interactive by default (a few questions, then setup); --yes = claude, profile light.
      --dry-run  list what would be written, write nothing
      --local    a trial for you only: mamori's files go in .git/info/exclude (off git status, off your team's repo)
      --replace  an AGENTS.md / .claude/CLAUDE.md already there: mamori's file, yours moved to *.before-mamori (not loaded by agents);
                 without it yours stays and mamori's goes next to it (*.mamori-new). An empty AGENTS.md is replaced.
      --verbose  also print what the install covers (same as \`${MC('profile')}\`)
      full   contract (AGENTS.md) + guardrails + verification/session skills
             + modules (default delivery,memory)
      light  guardrails + doctor + LIMITS + the short contract; no skill, no module
      custom piece by piece: --contract full|short|none --skills yes|no
             --modules … --no-guard <${GUARD_NAMES.join('|')}> (repeatable, Claude Code; OpenCode: ${OPENCODE_GUARDS.join(', ')}; Grok Build: ${GROK_GUARDS.join(', ')})
      --cache 5m|1h  prompt cache duration, Claude Code (.claude/settings.local.json) or OpenCode (.opencode/mamori/local.json), yours, not committed:
             1h if you run several sessions in parallel and come back after 5-15 min breaks; asked if not --yes
  mamori setup [--yes] [--dry-run] [--critical a/,b/] [--prod-url URL] [--test-cmd CMD]
      Fill AGENTS.md's <…> slots from the repo: three questions, a diff, a yes. Only slot lines change.
  mamori setup --agent                        Your own agent fills it with you (.mamori/SETUP-AGENT.md), then runs --check.
  mamori setup --check                        Exit 0: no slot left, mamori's sections unchanged, size bounded.
  mamori setup --check --own-sections         For the human, in CI: sections you added are listed, not certified (the forge review
                                              certifies them); bounds and every mamori line still apply.
  mamori profile [light|full|custom] [options]  Show what the install covers, or move it to
                                              another profile (edits kept, nothing left behind).
  mamori add <delivery|memory>                Add a module to an existing install (light → custom).
  mamori update [--cache 5m|1h]               Refresh an install to this version; --cache sets the prompt cache duration.
  mamori doctor [--strict]                    Check health: broken / drift / to do / info. Exit 1 on broken (--strict: on to do and drift too;
                                              --accept-guards-off: guards your selection leaves out are not a drift).
  mamori report                               What the guards stopped here: how many, by kind, the latest ones and why.
  mamori zones                                Show the perimeter and the working zones in effect, record the zones
                                              files (one that disappears then fails closed), link a product's repos.
  mamori retire <skill>                       Drop a skill you don't use; update won't bring it back.
  mamori remove [--yes] [--dry-run]           Uninstall (untouched mamori files only); --dry-run says what it would do.

Never overwrites your edits: update applies mamori's template changes only where
you did not edit (by section, then by line); a real conflict lands next to the
file as *.mamori-new. remove leaves no residue: untouched files go, edited ones stay.`;

const [cmd, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);
if (typeof args.dir === 'string') DIR_HINT = dirHint(args.dir);
// Options by command (review 2026-11-30: `remove --dry-run --yes` used to remove for real).
const SEL_OPTS = ['profile', 'contract', 'skills', 'no-guard', 'modules'];
const CMD_OPTS = {
  init: ['yes', 'force', 'dry-run', 'verbose', 'local', 'replace', 'harness', 'dir', 'cache', ...SEL_OPTS],
  setup: ['yes', 'dry-run', 'agent', 'check', 'own-sections', 'dir', 'prod-url', 'test-cmd', 'critical'],
  profile: ['yes', 'dir', ...SEL_OPTS],
  doctor: ['dir', 'strict', 'accept-guards-off'], remove: ['yes', 'dir', 'dry-run'],
  report: ['dir'], add: ['dir'], update: ['dir', 'cache'], retire: ['dir'], zones: ['dir'],
};
if (CMD_OPTS[cmd] && !args.help) {
  const wrong = Object.keys(args).filter((k) => k !== '_' && !CMD_OPTS[cmd].includes(k));
  if (wrong.length) {
    console.error(`${c.red(`--${wrong[0]} does not apply to \`mamori ${cmd}\``)} — nothing was done. Options of ${cmd}: ${CMD_OPTS[cmd].map((o) => `--${o}`).join(' ')}.`);
    process.exit(1);
  }
}
// A --dir that does not exist: said as such (review of beta.14: `remove --dir <absent>`
// answered "no .mamori.json here"). init keeps creating it, as before.
if (CMD_OPTS[cmd] && cmd !== 'init' && !args.help && typeof args.dir === 'string' && !fs.existsSync(path.resolve(args.dir))) {
  console.error(`${c.red(`--dir ${args.dir}: no such directory`)} — nothing was done.`);
  process.exit(1);
}
// What says mamori is, or was, installed here: a state file in this directory or
// above it (the same walk as the guards' mamori_root: up to the first directory holding a
// .git, never $HOME nor /), mamori's own files, its wiring (Claude Code hooks in
// .claude/settings.json, Codex hooks.json, OpenCode's .opencode/mamori/ and opencode.json
// entries), any copy of a file it moved or merged into (*.before-mamori here, or under the
// clone's .git/mamori/), or a mamori block of this checkout in .git/info/exclude (a --local
// trial, any directory). Another worktree's block is not this checkout's install. A --dir
// not created yet is looked at from the nearest directory that exists.
const nearestExisting = (p) => { let d = path.resolve(p); while (!fs.existsSync(d) && path.dirname(d) !== d) d = path.dirname(d); return d; };
function installTraces(root) {
  const out = [];
  const base = nearestExisting(root);
  const me = path.join(realOr(base), path.relative(base, path.resolve(root)));
  const ex = (rel) => { const p = path.join(root, rel); return fs.existsSync(p) || isLink(p); };
  const has = (rel, re) => { try { return re.test(fs.readFileSync(path.join(root, rel), 'utf8')); } catch { return false; } };
  const homes = new Set([os.homedir(), realOr(os.homedir())].filter(Boolean));
  for (let d = me; ; d = path.dirname(d)) {
    if (d !== me && (homes.has(d) || path.dirname(d) === d)) break;
    for (const f of [STATE_FILE, OLD_STATE_FILE]) if (fs.existsSync(path.join(d, f))) out.push(path.relative(me, path.join(d, f)) || f);
    if (fs.existsSync(path.join(d, '.git')) || path.dirname(d) === d) break;
  }
  for (const rel of ['.mamori', '.aly', '.claude/hooks/guard_bash.py', '.claude/hooks/guard_write.py', '.codex/hooks/guard-bash.sh',
    OPENCODE_PLUGIN, '.opencode/plugin/mamori-guard.js', '.opencode/mamori', '.grok/mamori', GROK_WIRING, 'AGENTS.md' + NEW]) if (ex(rel)) out.push(rel);
  for (const dir of ['', '.claude', '.codex', '.opencode', '.grok', '.cursor']) {
    let names = []; try { names = fs.readdirSync(path.join(root, dir)); } catch { /* none */ }
    for (const n of names.sort()) if (n.endsWith(BEFORE)) out.push(path.join(dir, n));
  }
  if (has('.claude/settings.json', /\.claude\/hooks\/guard_/)) out.push('.claude/settings.json (mamori\'s hooks wired)');
  if (has('.codex/hooks.json', /\.codex\/hooks\/guard-|mamori/)) out.push('.codex/hooks.json (mamori\'s hooks wired)');
  if (has(GROK_DESKTOP, /\.grok\/mamori/)) out.push(`${GROK_DESKTOP} (mamori's entries)`);
  for (const f of ['opencode.json', 'opencode.jsonc']) if (has(f, new RegExp(`${OPENCODE_ASK}|mamori-guard|\\.opencode/mamori`))) out.push(`${f} (mamori's entries)`);
  // Copies in the clone's git dir: this directory's only (their name starts with its path in
  // the checkout; another sub-directory's install is not this one's). Under a --dir not
  // created yet, the nearest directory's prefix plus the rest.
  const gm = gitMamori(base);
  if (gm) {
    const enc = gm.enc + path.relative(base, path.resolve(root)).split(path.sep).filter(Boolean).map((x) => x + '__').join('');
    let names = []; try { names = fs.readdirSync(gm.dir); } catch { /* none */ }
    const mine = names.filter((n) => n.startsWith(enc) && /^(\.claude__|\.codex__|\.opencode__|\.grok__|\.cursor__|\.mamori|opencode\.jsonc?\.|AGENTS\.md\.)/.test(n.slice(enc.length)));
    if (mine.length) out.push(`${path.relative(me, path.join(gm.dir, mine[0]))} (a copy of your file, kept by mamori)`);
  }
  const g = gitExcludePath(base);
  if (g) {
    let text = ''; try { text = fs.readFileSync(g.file, 'utf8'); } catch { /* none */ }
    const blocks = parseExclude(text);
    if ([...blocks, ...blocks.broken].some((b) => (g.wt ? isWt(b, g.wt) : !b.wt))) out.push('.git/info/exclude (a mamori block of this checkout: a --local trial)');
  }
  return [...new Set(out)];
}
// init without a terminal: a first install only. Returns why not, or null.
function firstInstallRefusal(root, args) {
  if (args.force) return '--force rewrites an install that is already here';
  const t = installTraces(root);
  if (t.length) return `mamori is installed here, or was and left traces: ${t.slice(0, 4).join(', ')}${t.length > 4 ? ', …' : ''}`;
  if (args.replace) {
    const own = [...REPLACEABLE].filter((f) => { const p = path.join(root, f); try { return !isLink(p) && fs.readFileSync(p, 'utf8').trim() !== ''; } catch { return false; } });
    if (own.length) return `--replace would move your ${own.join(' and ')} out of what your agent loads (without it, mamori's contract lands next to yours, in AGENTS.md${NEW})`;
  }
  return null;
}
// The forms that change the install which guards the agent (its hooks, its
// contract, its state) run on a real terminal: the human's (review of 07c4a83).
// An agent's shell has no terminal; guard_bash refusing them is only a net
// against mistakes, it can be routed around. One exception: `init` where
// nothing of mamori is there yet — a human who asks their agent to install it gets
// the install `init --yes` makes, and from then on this check and the guards keep
// update/remove/profile/add/retire for the human. MAMORI_NONINTERACTIVE=1 is for
// scripts the human owns (eval runners) — a variable an agent could set too: the
// barrier against a hostile agent is the forge review (CODEOWNERS) and
// `doctor --strict` in CI.
const WRITES = ['init', 'add', 'update', 'remove', 'retire', 'zones'];
const changesInstall = !args.help && !args['dry-run'] && (WRITES.includes(cmd)
  || (cmd === 'profile' && (args._.length > 0 || SEL_OPTS.some((k) => k in args))));
const noTerminal = changesInstall && !process.stdin.isTTY && process.env.MAMORI_NONINTERACTIVE !== '1';
if (noTerminal && cmd === 'init') {
  const why = firstInstallRefusal(path.resolve(args.dir || '.'), args);
  if (why) {
    console.error(`${c.red('`mamori init` without a terminal installs only where nothing of mamori is there yet')} — ${why}. Nothing was done.\n`
      + `  An agent does not go further: tell the human the exact command and why; they type it in their own terminal.`);
    process.exit(1);
  }
  AGENT_INIT = true;
} else if (noTerminal) {
  console.error(`${c.red(`\`mamori ${cmd}\` changes the install that guards your coding agent`)} — it runs on a terminal, and there is none here. Nothing was done.\n`
    + `  An agent does not run it: tell the human the exact command and why; they type it in their own terminal.\n`
    + `  In CI: CI only checks the install — \`mamori doctor --strict\` needs no terminal; changing the install is the human's, in their terminal, then committed through the review.`);
  process.exit(1);
}
// add, retire, profile <name> and setup save the state, which writes .git/info/exclude when
// it changes (its block, a stale one purged): checked before anything is written (review of
// 44d8ce9: `profile full` wrote 10 files, then stopped on EACCES).
const savesState = !args.help && !args['dry-run'] && (['add', 'retire'].includes(cmd)
  || (cmd === 'profile' && changesInstall) || (cmd === 'setup' && !args.check && !args['own-sections']));
if (savesState) {
  const root = path.resolve(args.dir || '.');
  const st = loadState(root);
  // profile and add write new files: a --local trial (or a cache file kept out) adds lines for
  // them, whatever the exclude holds now (review of 9b403e6: checked with the old state).
  // setup --agent writes .mamori/SETUP-AGENT.md, kept out of git even on a team install
  // (review of beta.14: no pre-check there, the file stayed visible).
  const grows = st && ((st.local || st.cacheFile?.exclude) && ['profile', 'add', 'setup'].includes(cmd) || (cmd === 'setup' && args.agent));
  const exw = st && (grows || excludeChanges(root, st)) ? excludeUnwritable(root) : null;
  if (exw) { console.error(c.red(`not writable, nothing changed: ${(path.relative(root, exw).startsWith('..') ? exw : path.relative(root, exw) || exw)} — ${writeFix()}, then run the same command again.`)); process.exit(1); }
}
let code = 0;
if (args.help) console.log(USAGE);
else if (cmd === 'init') { code = await cmdInit(args); if (code) undoCreatedDir(); }
else if (cmd === 'add') code = await cmdAdd(args);
else if (cmd === 'update') code = await cmdUpdate(args);
else if (cmd === 'remove') code = await cmdRemove(args);
else if (cmd === 'retire') code = await cmdRetire(args);
else if (cmd === 'doctor') code = await cmdDoctor(args);
else if (cmd === 'report') code = cmdReport(args);
else if (cmd === 'zones') code = await cmdZones(args);
else if (cmd === 'profile') code = await cmdProfile(args);
else if (cmd === 'setup') code = await cmdSetup(args);
else if (cmd === 'version' || cmd === '--version' || cmd === '-v') console.log(CLI_VERSION);
else { console.log(USAGE); code = cmd && cmd !== 'help' && cmd !== '--help' ? 1 : 0; }
process.exit(code);
