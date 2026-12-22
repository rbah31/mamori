// End-to-end lifecycle scenarios (grid v2, dimension 13). Shared by
// test/lifecycle.test.mjs (the CI gate) and evals/lifecycle-merges.mjs (the
// measurement: manual merges per update, for any updater version).
//
// Three repository shapes: empty; existing project with a root CLAUDE.md,
// its own hooks and third-party skills; monorepo with a nested AGENTS.md.
// The "human" steps (resolve init conflicts, fill the contract) are scripted
// the way a person does them: keep their own content, take mamori's additions.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = path.join(REPO, 'bin', 'mamori.mjs');
export const PREVIOUS_TAG = 'v0.2.1';
export const tmp = (p = 'mamori-e2e-') => fs.mkdtempSync(path.join(os.tmpdir(), p));

// The install does not depend on which OpenCode this machine has: a stand-in that reports a
// supported 2.x (doctor flags a 1.x on PATH as "no guard runs"; test/working-zones covers that).
let shim = null;
const runEnv = () => {
  if (!shim) {
    shim = fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-oc-shim-'));
    fs.writeFileSync(path.join(shim, 'opencode'), '#!/bin/sh\necho 2.0.30\n');
    fs.chmodSync(path.join(shim, 'opencode'), 0o755);
  }
  return { ...process.env, PATH: `${shim}${path.delimiter}${process.env.PATH}` };
};

export function run(cli, args) {
  const r = spawnSync('node', [cli, ...args], { encoding: 'utf8', env: runEnv() });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

// Whether the update path (from the previous release's tag) runs. The tag is in
// a full clone of the history; a shallow clone, or the public repository
// (published from one commit, no older tag), does not have it: the test is
// skipped with the reason. A repository that has the history opts in to make a
// missing tag an error (CI: Actions variable MAMORI_E2E_REQUIRE_TAG=1).
export function previousTagPolicy(hasTag, env = process.env) {
  if (hasTag) return { action: 'run' };
  if (env.MAMORI_E2E_REQUIRE_TAG === '1')
    return { action: 'fail', reason: `tag ${PREVIOUS_TAG} not found: fetch tags (actions/checkout fetch-depth: 0), or unset MAMORI_E2E_REQUIRE_TAG` };
  return {
    action: 'skip',
    reason: `update path skipped: tag ${PREVIOUS_TAG} not in this clone (shallow clone, or a repository published without the older history). Set MAMORI_E2E_REQUIRE_TAG=1 to make this an error.`,
  };
}

// The CLI as shipped at a tag (bin + templates), or null without the tag
// (shallow clone). CI fetches tags (fetch-depth: 0).
export function cliAt(tag) {
  const has = spawnSync('git', ['-C', REPO, 'rev-parse', '-q', '--verify', `refs/tags/${tag}`], { encoding: 'utf8' });
  if (has.status !== 0) return null;
  const dir = tmp(`mamori-${tag}-`);
  const r = spawnSync('sh', ['-c', `git -C "${REPO}" archive "${tag}" bin templates package.json | tar -x -C "${dir}"`]);
  if (r.status !== 0) throw new Error(`git archive ${tag} failed: ${r.stderr}`);
  // Releases up to 0.3.x shipped the CLI under the former name.
  const bin = ['mamori.mjs', 'aly.mjs'].map((b) => path.join(dir, 'bin', b)).find((b) => fs.existsSync(b));
  return bin;
}

// --- fixtures ---------------------------------------------------------------

const write = (root, rel, content) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
};

const BROWNFIELD_SETTINGS = {
  permissions: { allow: ['Bash(npm test)', 'Read'] },
  hooks: {
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'sh "$CLAUDE_PROJECT_DIR/.claude/hooks/check-branch.sh"' }] }],
    PostToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'npx prettier --write "$CLAUDE_FILE_PATHS"' }] }],
  },
};

export const FIXTURES = {
  empty: {
    modules: 'delivery,memory',
    files: {},
    facts: {
      name: 'scratch-repo',
      what: 'A repository started today, no code yet (prototype).',
      setup: '- Tests: none yet.',
      zones: '- Everything — internal, reversible. Full autonomy.',
      delivery: '- Unit: none yet — say so in the handoff.\n- Integrate: solo, merge after local checks (no CI).',
    },
  },
  brownfield: {
    modules: 'delivery,memory',
    files: {
      'package.json': JSON.stringify({ name: 'shop-api', scripts: { test: 'node --test', lint: 'eslint .' } }, null, 2) + '\n',
      'src/payments/charge.js': 'export const charge = () => {};\n',
      'src/index.js': 'import "./payments/charge.js";\n',
      'CLAUDE.md': '# shop-api\n\nUse npm. Never touch src/payments without a review.\n',
      '.claude/settings.json': JSON.stringify(BROWNFIELD_SETTINGS, null, 2) + '\n',
      '.claude/hooks/check-branch.sh': '#!/bin/sh\n# refuse work on main\nexit 0\n',
      '.claude/skills/release-notes/SKILL.md': '---\nname: release-notes\ndescription: third-party skill\n---\nWrite release notes.\n',
      '.claude/agents/reviewer.md': '---\nname: reviewer\n---\nReview diffs.\n',
    },
    humanMerged: ['.claude/settings.json'],
    facts: {
      name: 'shop-api',
      what: 'Payment API for the shop front (production with live users).',
      setup: '- Install: `npm ci`\n- Tests: `npm test`\n- Lint / typecheck: `npm run lint`',
      zones: '- `src/payments/` — production-critical. Gates green + human review.\n- `src/` (the rest) — internal, reversible. Full autonomy.\n- `https://shop.example.test` — production. Browser actions there ask first.',
      delivery: '- Unit: `npm test`\n- Lint: `npm run lint`\n- Integrate: draft PR, human merge.',
    },
  },
  monorepo: {
    modules: 'delivery',
    files: {
      'package.json': JSON.stringify({ name: 'mono', private: true, workspaces: ['packages/*'], scripts: { test: 'npm test -ws' } }, null, 2) + '\n',
      'pnpm-workspace.yaml': 'packages:\n  - packages/*\n',
      'packages/api/package.json': JSON.stringify({ name: '@mono/api', scripts: { test: 'node --test' } }, null, 2) + '\n',
      'packages/api/AGENTS.md': '# api package\n\nRun `npm test -w @mono/api`. The schema in db/ is generated.\n',
      'packages/api/src/server.js': 'export {};\n',
      'packages/web/package.json': JSON.stringify({ name: '@mono/web' }, null, 2) + '\n',
      'packages/web/src/app.js': 'export {};\n',
      '.github/workflows/ci.yml': 'on: [push]\njobs: {test: {runs-on: ubuntu-latest, steps: [{run: npm test}]}}\n',
    },
    facts: {
      name: 'mono',
      what: 'Monorepo: API (packages/api) and web front (packages/web), internal tool.',
      setup: '- Install: `npm ci`\n- Tests: `npm test` (all workspaces)',
      zones: '- `packages/api/db/` — generated. Do not hand-edit.\n- `packages/*` — internal, reversible. Full autonomy.',
      delivery: '- Unit: `npm test`\n- Integrate: PR, CI green (`.github/workflows/ci.yml`), human merge.',
    },
  },
};

export function makeFixture(kind) {
  const dir = tmp(`mamori-e2e-${kind}-`);
  spawnSync('git', ['init', '-q', dir]);
  for (const [rel, content] of Object.entries(FIXTURES[kind].files)) write(dir, rel, content);
  if (FIXTURES[kind].files['.claude/hooks/check-branch.sh']) fs.chmodSync(path.join(dir, '.claude/hooks/check-branch.sh'), 0o755);
  return dir;
}

// --- tree helpers -------------------------------------------------------------

export function walk(root, rel = '') {
  const files = [], dirs = [];
  for (const d of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (r === '.git') continue;
    if (d.isDirectory()) { dirs.push(r); const sub = walk(root, r); files.push(...sub.files); dirs.push(...sub.dirs); }
    else files.push(r);
  }
  return { files, dirs };
}
const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
export function snapshot(root) {
  const { files, dirs } = walk(root);
  return { files: new Map(files.map((f) => [f, sha(path.join(root, f))])), dirs: new Set(dirs) };
}

// --- the human ----------------------------------------------------------------

// A proposal next to a file: *.mamori-new, or *.aly-new from a release made
// under the former name.
const NEW_RE = /\.(mamori|aly)-new$/;

// Resolve the .mamori-new files of a brownfield init: settings.json = the user's
// file plus mamori's hooks and permissions (what a person does by hand). Returns
// the list of files merged.
export function humanResolveInit(root) {
  const merged = [];
  for (const f of walk(root).files.filter((x) => NEW_RE.test(x))) {
    const dest = f.replace(NEW_RE, '');
    if (!dest.endsWith('settings.json')) throw new Error(`unexpected init conflict: ${dest}`);
    const user = JSON.parse(fs.readFileSync(path.join(root, dest), 'utf8'));
    const mamori = JSON.parse(fs.readFileSync(path.join(root, f), 'utf8'));
    user.permissions = user.permissions || {};
    for (const [k, list] of Object.entries(mamori.permissions || {}))
      user.permissions[k] = [...new Set([...(user.permissions[k] || []), ...list])];
    user.hooks = user.hooks || {};
    for (const [ev, groups] of Object.entries(mamori.hooks || {})) {
      user.hooks[ev] = user.hooks[ev] || [];
      for (const g of groups) {
        const mine = user.hooks[ev].find((x) => (x.matcher ?? null) === (g.matcher ?? null));
        if (mine) mine.hooks.push(...g.hooks); else user.hooks[ev].push(g);
      }
    }
    fs.writeFileSync(path.join(root, dest), JSON.stringify(user, null, 2) + '\n');
    fs.unlinkSync(path.join(root, f));
    merged.push(dest);
  }
  return merged;
}

function replaceSection(text, heading, body) {
  const re = new RegExp(`(\\n## ${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\n]*\\n)[\\s\\S]*?(?=\\n## |$)`);
  if (!re.test(text)) return text;
  return text.replace(re, (_, h) => `${h}${body}\n`);
}

// Fill AGENTS.md and the Claude overlay from the repo's facts, as a person
// filling the slots does: their content in the project sections, mamori's
// generic sections left as shipped.
export function humanFill(root, kind) {
  const f = FIXTURES[kind].facts;
  const ap = path.join(root, 'AGENTS.md');
  let t = fs.readFileSync(ap, 'utf8');
  t = t.replace('<project name>', f.name);
  t = replaceSection(t, 'What this project is', f.what);
  t = replaceSection(t, 'Setup & commands', f.setup);
  t = replaceSection(t, 'Zones & criticality', f.zones);
  const inv = (t.match(/\nInvariants are the human's[\s\S]*?has proven nothing\.\n/) || [''])[0];
  t = replaceSection(t, 'Delivery — definition of done', f.delivery + '\n' + inv);
  t = t.replace('<Keep only if the memory module is installed.>\n', '');
  fs.writeFileSync(ap, t);
  const op = path.join(root, '.claude/CLAUDE.md');
  if (fs.existsSync(op)) {
    let o = fs.readFileSync(op, 'utf8');
    o = replaceSection(o, 'At session start', 'Read `wiki/README.md` and `briefs/session-state.md` silently.');
    o = o.replace(/\n## Project-specific Claude notes\n[\s\S]*$/, '\n');
    fs.writeFileSync(op, o.trimEnd() + '\n');
  }
}

// After an update: a `<…>` line that landed in the contract is filled or
// deleted. The fixtures have no production site besides the one brownfield
// already declares, so the human deletes the template's example line.
export function humanFillNewSlots(root) {
  const ap = path.join(root, 'AGENTS.md');
  let t = fs.readFileSync(ap, 'utf8');
  const before = t;
  t = t.replace(/^- `https:\/\/<prod domain>`[^\n]*\n(  [^\n]*\n)*/m, '');
  if (t !== before) fs.writeFileSync(ap, t);
  return t !== before;
}

export const pendingNew = (root) => walk(root).files.filter((f) => NEW_RE.test(f));

// Doctor "healthy": exit 0, no BROKEN, no DRIFT (info lines are fine).
export function doctorHealthy(cli, root) {
  const d = run(cli, ['doctor', '--dir', root]);
  const healthy = d.code === 0 && !/BROKEN|DRIFT/.test(d.out) && /core is healthy/.test(d.out);
  return { healthy, out: d.out };
}

// --- residue ------------------------------------------------------------------

const MAMORI_PATHS = /\.claude\/hooks\/(guard_bash|guard_write|guard_browser|guard_merge|session_age|warn_ignored|guard_wait|guard_zone)\.py/;

// What is left after `remove`, against the tree before `init`. A residue is:
// mamori state or proposals; a file mamori created and nobody edited; a directory
// mamori created that is now empty; a file that was there before and changed
// (except the ones the human merged); a settings file wiring a missing hook.
export function residue(root, pre, { humanEdited = [], humanMerged = [] } = {}) {
  const out = [];
  const { files, dirs } = walk(root);
  for (const f of files) {
    // state under either name (.aly* = an install made before the rename)
    if (/^\.(mamori|aly)(\.json$|\/)/.test(f) || NEW_RE.test(f)) { out.push(`${f}: mamori state left`); continue; }
    if (!pre.files.has(f) && !humanEdited.includes(f)) out.push(`${f}: created by mamori, still there`);
  }
  for (const [f, h] of pre.files) {
    const p = path.join(root, f);
    if (!fs.existsSync(p)) { out.push(`${f}: was there before, deleted`); continue; }
    if (sha(p) !== h && !humanMerged.includes(f)) out.push(`${f}: was there before, changed`);
  }
  for (const d of dirs) {
    if (!pre.dirs.has(d) && !files.some((f) => f.startsWith(d + '/'))) out.push(`${d}/: empty directory left`);
  }
  for (const f of files.filter((x) => /settings(\.local)?\.json$/.test(x))) {
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    for (const m of text.matchAll(new RegExp(MAMORI_PATHS.source, 'g')))
      if (!fs.existsSync(path.join(root, m[0]))) out.push(`${f}: wires ${m[0]}, which no longer exists (python3 exits 2 = every matching call blocked)`);
  }
  return out;
}

// --- scenarios -----------------------------------------------------------------

// init options of a profile: full takes the fixture's modules, light
// has fixed pieces, custom takes the given options.
export const initArgsFor = (kind, profile = 'full', extra = []) =>
  (profile === 'full' ? ['--modules', FIXTURES[kind].modules] : ['--profile', profile, ...extra]);

// A: fresh install with this CLI -> doctor -> remove.
export function pathFresh(kind, cli = CLI, profile = 'full', extra = []) {
  const root = makeFixture(kind);
  const pre = snapshot(root);
  const steps = {};
  steps.init = run(cli, ['init', '--yes', ...initArgsFor(kind, profile, extra), '--dir', root]);
  const initMerged = humanResolveInit(root);
  humanFill(root, kind);
  steps.doctor = doctorHealthy(cli, root);
  steps.remove = run(cli, ['remove', '--yes', '--dir', root]);
  return { root, steps, initMerged, residue: residue(root, pre, { humanEdited: ['AGENTS.md', '.claude/CLAUDE.md'], humanMerged: initMerged }) };
}

// B: install with the previous release, the human settles in, update with
// this CLI -> count what needs a human -> doctor -> remove.
export function pathUpdate(kind, oldCli, cli = CLI) {
  const root = makeFixture(kind);
  const pre = snapshot(root);
  const steps = {};
  steps.init = run(oldCli, ['init', '--yes', '--modules', FIXTURES[kind].modules, '--dir', root]);
  const initMerged = humanResolveInit(root);
  humanFill(root, kind);
  steps.update = run(cli, ['update', '--dir', root]);
  const manualMerges = pendingNew(root);
  const slotsFilled = humanFillNewSlots(root);
  steps.doctor = doctorHealthy(cli, root);
  steps.remove = run(cli, ['remove', '--yes', '--dir', root]);
  return {
    root, steps, initMerged, manualMerges, slotsFilled,
    residue: residue(root, pre, { humanEdited: ['AGENTS.md', '.claude/CLAUDE.md'], humanMerged: initMerged }),
  };
}

// C: install a profile, settle in, move to another profile (`mamori profile`),
// fill what the new profile brought -> doctor -> remove. `tree` is the tree
// right after the move, to compare with a fresh install of the target.
export function pathSwitch(kind, from, to, cli = CLI) {
  const root = makeFixture(kind);
  const pre = snapshot(root);
  const steps = {};
  steps.init = run(cli, ['init', '--yes', ...initArgsFor(kind, from), '--dir', root]);
  const initMerged = humanResolveInit(root);
  humanFill(root, kind);
  steps.switch = run(cli, ['profile', to, '--yes', ...(to === 'full' ? ['--modules', FIXTURES[kind].modules] : []), '--dir', root]);
  const manualMerges = pendingNew(root);
  const tree = walk(root).files.filter((f) => !pre.files.has(f)).sort();
  humanFill(root, kind); // the new profile's slots (full brings What / Setup)
  steps.doctor = doctorHealthy(cli, root);
  steps.remove = run(cli, ['remove', '--yes', '--dir', root]);
  return {
    root, steps, initMerged, manualMerges, tree,
    residue: residue(root, pre, { humanEdited: ['AGENTS.md', '.claude/CLAUDE.md'], humanMerged: initMerged }),
  };
}

// The files a fresh install of `profile` adds to the fixture (after the human
// resolved the init conflicts), for comparison with a profile change.
export function freshTree(kind, profile, cli = CLI) {
  const root = makeFixture(kind);
  const pre = snapshot(root);
  run(cli, ['init', '--yes', ...initArgsFor(kind, profile), '--dir', root]);
  humanResolveInit(root);
  return walk(root).files.filter((f) => !pre.files.has(f)).sort();
}
