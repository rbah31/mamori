// Working zones (0.5.2): a product folder of several repos is one zone, a session started inside
// one of its repos is guarded like one started at the folder; one zones file, a section per kind;
// the strictest rule wins across zones files and a recorded one that disappears fails closed;
// git aliases that push are expanded. Real CLI, real hook scripts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'bin', 'mamori.mjs');
const HOOKS = path.join(REPO, 'templates/harness/claude/hooks');
const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
const tmp = (p) => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p)));
const HOME = tmp('mamori-wz-home-');
const ENV = { ...process.env, HOME, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', MAMORI_NONINTERACTIVE: '1', MAMORI_ZONES_FILE: '' };
const mamori = (...a) => { const r = spawnSync('node', [CLI, ...a], { encoding: 'utf8', input: '', env: ENV }); return { code: r.status, out: plain((r.stdout || '') + (r.stderr || '')) }; };
const git = (d, ...a) => spawnSync('git', ['-C', d, '-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { encoding: 'utf8', env: ENV });

// A product folder (not a repo) holding api, front and services/auth.
function product() {
  const d = tmp('mamori-wz-prod-');
  for (const r of ['api', 'front', 'services/auth']) {
    fs.mkdirSync(path.join(d, r), { recursive: true });
    git(path.join(d, r), 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(d, r, 'f.txt'), 'x\n');
    git(path.join(d, r), 'add', '-A'); git(path.join(d, r), 'commit', '-qm', 'init');
  }
  return d;
}
function hook(name, event, project, env = {}) {
  const r = spawnSync('python3', ['-I', path.join(HOOKS, name)], {
    input: JSON.stringify(event), encoding: 'utf8', env: { ...ENV, CLAUDE_PROJECT_DIR: project, ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const write = (file, project) => hook('guard_write.py', { tool_name: 'Write', tool_input: { file_path: file, content: 'x' }, cwd: project }, project);
const bash = (command, cwd, project = cwd, env) => hook('guard_bash.py', { tool_name: 'Bash', tool_input: { command }, cwd }, project, env);

test('init on a product folder: one working zone, each repo linked, doctor shows the perimeter, remove leaves nothing', () => {
  const d = product();
  const i = mamori('init', '--yes', '--dir', d);
  assert.equal(i.code, 0, i.out);
  assert.match(i.out, /product folder: 3 repos \(api, front, services\/auth\)/);
  assert.doesNotMatch(i.out, /not a git repository/);
  assert.match(fs.readFileSync(path.join(d, '.mamori/zones.toml'), 'utf8'), /^\[files\][\s\S]*repos = \["api", "front", "services\/auth"\]/m);
  const link = JSON.parse(fs.readFileSync(path.join(d, 'api/.claude/settings.local.json'), 'utf8'));
  assert.ok(JSON.stringify(link.hooks.PreToolUse).includes(`${d}/.claude/hooks/guard_bash.py`), 'the link runs the folder\'s hooks');
  assert.ok(JSON.stringify(link.hooks.SessionStart).includes('load_contract.py'), 'and loads the folder\'s contract');
  assert.equal(git(path.join(d, 'api'), 'status', '--porcelain').stdout, '', 'the link stays out of the repo\'s git');
  const doc = mamori('doctor', '--dir', d);
  assert.match(doc.out, /perimeter: .* — product folder, 3 repos/);
  assert.doesNotMatch(doc.out, /DRIFT|BROKEN/, doc.out);
  const rm = mamori('remove', '--yes', '--dir', d);
  assert.equal(rm.code, 0, rm.out);
  for (const r of ['api', 'front', 'services/auth']) {
    assert.ok(!fs.existsSync(path.join(d, r, '.claude')), `${r}: link removed`);
    assert.doesNotMatch(fs.readFileSync(path.join(d, r, '.git/info/exclude'), 'utf8'), /settings\.local\.json/);
  }
  assert.deepEqual(fs.readdirSync(d).sort(), ['api', 'front', 'services']);
});

test('a parent repo holding its children is a product folder too', () => {
  const d = product();
  git(d, 'init', '-q', '-b', 'main');
  const i = mamori('init', '--yes', '--dir', d);
  assert.match(i.out, /product folder: 3 repos/);
  assert.equal(write(path.join(d, 'front/x.txt'), path.join(d, 'api')).code, 0);
  assert.equal(mamori('remove', '--yes', '--dir', d).code, 0);
});

test('a link the human edited, or a settings.local.json of theirs, is never overwritten', () => {
  const d = product();
  fs.mkdirSync(path.join(d, 'front/.claude'));
  fs.writeFileSync(path.join(d, 'front/.claude/settings.local.json'), '{"permissions":{}}\n');
  const i = mamori('init', '--yes', '--dir', d);
  assert.match(i.out, /front\/\.claude\/settings\.local\.json is yours/);
  assert.equal(fs.readFileSync(path.join(d, 'front/.claude/settings.local.json'), 'utf8'), '{"permissions":{}}\n');
  mamori('remove', '--yes', '--dir', d);
  assert.equal(fs.readFileSync(path.join(d, 'front/.claude/settings.local.json'), 'utf8'), '{"permissions":{}}\n');
});

test('a session started inside one repo guards the whole product; an undeclared repo keeps its own perimeter', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  const api = path.join(d, 'api');
  assert.equal(write(path.join(d, 'front/x.txt'), api).code, 0, 'a sibling repo of the product: inside the zone');
  const out = write('/opt/mamori-wz-elsewhere.txt', api); // outside the product and any temp dir
  assert.equal(out.code, 2);
  assert.match(out.err, new RegExp(`Project root: ${d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(write(path.join(d, '.mamori/zones.toml'), api).code, 2, 'the zones file stays the human\'s');
  assert.equal(bash('git push --force origin main', api).code, 2);
  // services/auth declared through its path; a repo the folder does not declare stops at its .git.
  fs.writeFileSync(path.join(d, '.mamori/zones.toml'), '[files]\nrepos = ["api", "serv*/*"]\n');
  assert.equal(write(path.join(d, 'api/y.txt'), path.join(d, 'services/auth')).code, 0);
  assert.equal(write(path.join(d, 'api/y.txt'), path.join(d, 'front')).code, 0, 'still linked until update');
  assert.equal(mamori('update', '--dir', d).code, 0);
  assert.equal(write(path.join(d, 'api/y.txt'), path.join(d, 'front')).code, 2, 'front is no longer declared');
});

test('the folder\'s contract is loaded in a session started inside one of its repos', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  fs.appendFileSync(path.join(d, 'AGENTS.md'), '\nCodeword: FOLDER-OK.\n');
  const r = hook('load_contract.py', { hook_event_name: 'SessionStart', cwd: path.join(d, 'api') }, path.join(d, 'api'));
  assert.match(r.out, /FOLDER-OK/);
  const atFolder = hook('load_contract.py', { hook_event_name: 'SessionStart', cwd: d }, d);
  assert.equal(atFolder.out, '', 'at the folder Claude Code loads it itself');
});

// ── zones: sections, strictest across files, fail closed ──
const BIN = tmp('mamori-wz-bin-');
fs.writeFileSync(path.join(BIN, 'kubectl'), '#!/bin/sh\n[ "$1 $2" = "config current-context" ] && echo "${FAKE_CTX:-kind-lab}" && exit 0\nexit 1\n', { mode: 0o755 });
function zone(command, project, home, ctx) {
  const r = spawnSync('python3', ['-I', path.join(HOOKS, 'guard_zone.py')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: project }), encoding: 'utf8',
    env: { PATH: `${BIN}:/usr/bin:/bin`, HOME: home, CLAUDE_PROJECT_DIR: project, MAMORI_ZONES_FILE: '', FAKE_CTX: ctx },
  });
  return { code: r.status, ask: /"permissionDecision": "ask"/.test(r.stdout), err: r.stderr };
}
function zoneProject({ project, user, state = {} }) {
  const home = tmp('mamori-wz-zh-');
  const p = tmp('mamori-wz-zp-');
  fs.writeFileSync(path.join(p, '.mamori.json'), JSON.stringify({ harness: 'claude', files: [], ...state }));
  if (project !== undefined) { fs.mkdirSync(path.join(p, '.mamori')); fs.writeFileSync(path.join(p, '.mamori/zones.toml'), project); }
  if (user !== undefined) { fs.mkdirSync(path.join(home, '.config/mamori'), { recursive: true }); fs.writeFileSync(path.join(home, '.config/mamori/zones.toml'), user); }
  return { p, home };
}

test('zones: the [kubernetes] section reads like the former top-level keys; [files] alone turns no cluster zone on', () => {
  const s = zoneProject({ project: '[kubernetes]\ndeny = ["prod"]\nask = ["staging"]\nallow = ["^kind-"]\n' });
  assert.equal(zone('kubectl delete deploy web', s.p, s.home, 'prod-eu').code, 2);
  assert.ok(zone('kubectl apply -f k8s/', s.p, s.home, 'staging-1').ask);
  assert.equal(zone('kubectl apply -f k8s/', s.p, s.home, 'kind-lab').ask, false);
  const f = zoneProject({ project: '[files]\nrepos = ["api"]\n' });
  const r = zone('kubectl delete deploy web', f.p, f.home, 'prod-eu');
  assert.equal(r.code, 0); assert.equal(r.ask, false);
  const bad = zoneProject({ project: 'deny = ["prod"]\n[kubernetes]\nask = ["x"]\n' });
  assert.equal(zone('kubectl delete deploy web', bad.p, bad.home, 'kind-lab').code, 2, 'keys at both places: refused, not guessed');
  const sec = zoneProject({ project: '[aws]\ndeny = ["prod"]\n' });
  assert.match(zone('kubectl delete deploy web', sec.p, sec.home, 'kind-lab').err, /unknown section \[aws\]/);
});

test('zones: a project file cannot loosen yours (the strictest rule wins across files)', () => {
  const s = zoneProject({ user: 'deny = ["prod"]\nunknown = "ask"\n', project: '[kubernetes]\nallow = [".*"]\nunknown = "allow"\n' });
  const r = zone('kubectl delete deploy web', s.p, s.home, 'prod-eu');
  assert.equal(r.code, 2);
  assert.match(r.err, /no-change zone: prod-eu \(deny\)/);
});

test('zones: a recorded zones file that disappears fails closed; `mamori zones` records them', () => {
  const s = zoneProject({ user: 'deny = ["prod"]\n', state: { zonesFiles: ['~/.config/mamori/zones.toml'] } });
  assert.equal(zone('kubectl delete deploy web', s.p, s.home, 'kind-lab').code, 0);
  fs.rmSync(path.join(s.home, '.config/mamori/zones.toml'));
  const r = zone('kubectl delete deploy web', s.p, s.home, 'kind-lab');
  assert.equal(r.code, 2);
  assert.match(r.err, /recorded by `mamori zones` is gone/);
  assert.equal(zone('kubectl get pods', s.p, s.home, 'kind-lab').code, 0, 'reads still pass');
  // The CLI side: init records the files in effect, `mamori zones` again after a change.
  const d = product();
  fs.mkdirSync(path.join(HOME, '.config/mamori'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.config/mamori/zones.toml'), 'deny = ["prod"]\n');
  try {
    assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
    const st = JSON.parse(fs.readFileSync(path.join(d, '.mamori.json'), 'utf8'));
    assert.deepEqual(st.zonesFiles, ['~/.config/mamori/zones.toml'], 'only files with Kubernetes zones are recorded');
    fs.rmSync(path.join(HOME, '.config/mamori/zones.toml'));
    assert.match(mamori('doctor', '--dir', d).out, /recorded but GONE/);
    const z = mamori('zones', '--dir', d);
    assert.equal(z.code, 0, z.out);
    assert.equal(JSON.parse(fs.readFileSync(path.join(d, '.mamori.json'), 'utf8')).zonesFiles, undefined);
  } finally { fs.rmSync(path.join(HOME, '.config'), { recursive: true, force: true }); }
});

test('the agent cannot run `mamori zones` (it records what the guard must find)', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  assert.equal(bash('npx -y mamori zones', d).code, 2);
});

// ── git aliases that push ──
test('git aliases that push by force are expanded: config, -c alias.*, one defined in the same command, a shell alias', () => {
  const d = tmp('mamori-wz-alias-');
  git(d, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, '.mamori.json'), '{}');
  git(d, 'config', 'alias.pf', 'push --force');
  git(d, 'config', 'alias.pfs', '!git push -f origin main');
  git(d, 'config', 'alias.chain', 'pf');
  git(d, 'config', 'alias.st', 'status');
  for (const c of ['git pf origin main', 'git pfs', 'git chain origin', "git -c alias.x='push --force' x", "git config alias.y 'push -f' && git y", 'git -c alias.z="push origin +main" z'])
    assert.equal(bash(c, d).code, 2, c);
  for (const c of ['git st', 'git push origin main', 'git -c alias.z=status z', 'git -c alias.l="push --force-with-lease" l'])
    assert.equal(bash(c, d).code, 0, c);
});

// ── regressions from the review of a900d1a ──
test('review: a link Claude Code added permissions to stays mamori\'s; remove takes only its hooks out', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  const lp = path.join(d, 'api/.claude/settings.local.json');
  const link = JSON.parse(fs.readFileSync(lp, 'utf8'));
  link.permissions = { allow: ['Bash(npm test)'] };
  fs.writeFileSync(lp, JSON.stringify(link, null, 2));
  assert.doesNotMatch(mamori('doctor', '--dir', d).out, /DRIFT/);
  assert.equal(mamori('remove', '--yes', '--dir', d).code, 0);
  const left = JSON.parse(fs.readFileSync(lp, 'utf8'));
  assert.deepEqual(left, { permissions: { allow: ['Bash(npm test)'] } }, 'the human\'s keys stay, mamori\'s hooks go');
});

test('review: a guard a profile leaves out leaves the links too (no hook pointing at a missing script)', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  const r = mamori('profile', 'custom', '--no-guard', 'browser', '--yes', '--dir', d);
  assert.equal(r.code, 0, r.out);
  assert.ok(!fs.existsSync(path.join(d, '.claude/hooks/guard_browser.py')));
  assert.doesNotMatch(fs.readFileSync(path.join(d, 'api/.claude/settings.local.json'), 'utf8'), /guard_browser/);
});

test('review: a recorded zones file gone fails closed in a session started inside a repo too', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  fs.writeFileSync(path.join(d, '.mamori/zones.toml'), '[files]\nrepos = ["api", "front"]\n\n[kubernetes]\ndeny = ["prod"]\n');
  assert.equal(mamori('zones', '--dir', d).code, 0);
  const home = tmp('mamori-wz-zh-');
  assert.equal(zone('kubectl apply -f x', path.join(d, 'api'), home, 'prod-eu').code, 2);
  fs.rmSync(path.join(d, '.mamori/zones.toml'));
  const r = zone('kubectl apply -f x', path.join(d, 'api'), home, 'kind-dev');
  assert.equal(r.code, 2, 'the link keeps the perimeter, so the recorded file is checked');
  assert.match(r.err, /is gone/);
});

test('review: a [files]-only zones file deleted does not stop cluster changes', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  fs.rmSync(path.join(d, '.mamori/zones.toml'));
  assert.equal(zone('kubectl apply -f x', d, tmp('mamori-wz-zh-'), 'kind-dev').code, 0);
});

test('review: a zones file that never names a context does not turn another file\'s allow into ask', () => {
  const s = zoneProject({ user: 'deny = ["prod"]\n', project: '[kubernetes]\nallow = ["^kind-"]\n' });
  const r = zone('kubectl apply -f x', s.p, s.home, 'kind-dev');
  assert.equal(r.code, 0); assert.equal(r.ask, false);
  assert.equal(zone('kubectl apply -f x', s.p, s.home, 'prod-eu').code, 2);
  assert.ok(zone('kubectl apply -f x', s.p, s.home, 'other').ask, 'named by no file: ask');
  const strict = zoneProject({ user: 'deny = ["prod"]\nunknown = "deny"\n', project: '[kubernetes]\nallow = ["^kind-"]\n' });
  assert.equal(zone('kubectl apply -f x', strict.p, strict.home, 'kind-dev').code, 2, 'a file that sets unknown itself votes');
});

test('review: submodules and vendored repos are not a product folder', () => {
  const d = tmp('mamori-wz-sub-');
  git(d, 'init', '-q', '-b', 'main');
  for (const v of ['vendor/liba', 'third_party/libb']) { fs.mkdirSync(path.join(d, v), { recursive: true }); git(path.join(d, v), 'init', '-q'); }
  fs.mkdirSync(path.join(d, 'sub')); fs.writeFileSync(path.join(d, 'sub/.git'), 'gitdir: ../.git/modules/sub\n');
  fs.mkdirSync(path.join(d, 'sub2')); fs.writeFileSync(path.join(d, 'sub2/.git'), 'gitdir: ../.git/modules/sub2\n');
  const i = mamori('init', '--yes', '--dir', d);
  assert.doesNotMatch(i.out, /product folder/);
  assert.ok(!fs.existsSync(path.join(d, '.mamori/zones.toml')));
});

test('review: repos read like TOML does (spaced header, bracket glob, leading slash)', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  fs.writeFileSync(path.join(d, '.mamori/zones.toml'), '[ files ]\nrepos = [ "/api", "fr[o]nt" ]  # two\n');
  assert.equal(mamori('update', '--dir', d).code, 0);
  assert.ok(fs.existsSync(path.join(d, 'api/.claude/settings.local.json')));
  assert.ok(fs.existsSync(path.join(d, 'front/.claude/settings.local.json')));
  assert.ok(!fs.existsSync(path.join(d, 'services/auth/.claude')), 'no longer declared: unlinked');
  assert.equal(write(path.join(d, 'api/z.txt'), path.join(d, 'front')).code, 0);
});

test('review: alias forms — git config set, a repo the call creates, a shell alias with cd first', () => {
  const d = tmp('mamori-wz-alias2-');
  git(d, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, '.mamori.json'), '{}');
  git(d, 'config', 'alias.pf', 'push --force');
  git(d, 'config', 'alias.up', '!cd "$GIT_PREFIX" && git push -f');
  for (const c of ["git config set alias.xf 'push --force' && git xf origin main", 'mkdir -p new && git -C new pf origin main', 'git up'])
    assert.equal(bash(c, d).code, 2, c);
});

// Second independent review (of cc3a6c0), each finding reproduced first.
test('review 2: a repos entry that names no repo is said by update, zones and doctor; ./ prefix accepted', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  fs.writeFileSync(path.join(d, '.mamori/zones.toml'), '[files]\nrepos = ["API", "./front"]\n');
  const u = mamori('update', '--dir', d);
  assert.equal(u.code, 0, u.out);
  assert.match(u.out, /repos entry "API" .* names no repo here .* not guarded/);
  assert.doesNotMatch(u.out, /repos entry "\.\/front"/, './front names front');
  assert.ok(fs.existsSync(path.join(d, 'front/.claude/settings.local.json')), './front is linked');
  assert.equal(write(path.join(d, 'front/z.txt'), path.join(d, 'front')).code, 0, 'the guards read ./front too');
  assert.match(mamori('zones', '--dir', d).out, /repos entry "API"/);
  const doc = mamori('doctor', '--dir', d);
  assert.match(doc.out, /TO DO\s+repos entry "API"/, doc.out);
  assert.equal(mamori('doctor', '--strict', '--dir', d).code, 1, 'strict fails on it');
});

test('review 2: clones a repo ignores do not make it a product folder', () => {
  const d = tmp('mamori-wz-ign-');
  git(d, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, '.gitignore'), 'scratch/\n');
  for (const r of ['scratch/a', 'scratch/b']) { fs.mkdirSync(path.join(d, r), { recursive: true }); git(path.join(d, r), 'init', '-q'); }
  const i = mamori('init', '--yes', '--dir', d);
  assert.equal(i.code, 0, i.out);
  assert.doesNotMatch(i.out, /product folder/);
  assert.ok(!fs.existsSync(path.join(d, '.mamori/zones.toml')));
  assert.ok(!fs.existsSync(path.join(d, 'scratch/a/.claude')));
});

test('review 2: a repo behind a symbolic link is named, not silently left out', () => {
  const d = product();
  const ext = product();
  fs.symlinkSync(path.join(ext, 'api'), path.join(d, 'side'));
  const i = mamori('init', '--yes', '--dir', d);
  assert.equal(i.code, 0, i.out);
  assert.match(i.out, /product folder: 3 repos \(api, front, services\/auth\)/);
  assert.match(i.out, /side is a symbolic link to a repo: not part of the working zone/);
  assert.match(mamori('doctor', '--dir', d).out, /side is a symbolic link/);
  assert.doesNotMatch(fs.readFileSync(path.join(d, '.mamori/zones.toml'), 'utf8'), /"side"/);
});

test('review 2: --git-dir, --work-tree and env -C are judged on the repo they name', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  fs.writeFileSync(path.join(d, 'front/f.txt'), 'dirty\n');
  const api = path.join(d, 'api');
  for (const c of ['git --git-dir=../front/.git --work-tree=../front reset --hard',
    'git --work-tree=../front --git-dir=../front/.git checkout -- .',
    'git --git-dir ../front/.git --work-tree ../front reset --hard',
    'env -C ../front git reset --hard', 'git -C ../front reset --hard'])
    assert.equal(bash(c, api).code, 2, c);
  assert.equal(bash('git --git-dir=../front/.git --work-tree=../front status', api).code, 0, 'reads pass');
  assert.equal(bash('git reset --hard', api).code, 0, 'api itself is clean');
  assert.match(bash('env -C ../front git reset --hard', api).err, /uncommitted|discard/i, 'refused for the dirty tree, not as outside');
  // front clean again: the same commands pass (they were refused for a wrong reason before, review of 77348ce)
  git(path.join(d, 'front'), 'checkout', '--', '.');
  for (const c of ['git --git-dir=../front/.git --work-tree=../front reset --hard', 'GIT_DIR=../front/.git GIT_WORK_TREE=../front git reset --hard',
    'env -C ../front git reset --hard', 'git -C ../front reset --hard'])
    assert.equal(bash(c, api).code, 0, c);
});

test('review 2: deleting or moving a settings file away is refused like writing it', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  const front = path.join(d, 'front');
  for (const c of ['rm .claude/settings.local.json', 'rm -f .claude/settings.local.json', 'mv .claude/settings.local.json /tmp/x', 'unlink ../.claude/settings.json'])
    assert.equal(bash(c, front, d).code, 2, c);
  assert.equal(bash('cat .claude/settings.local.json', front, d).code, 0, 'reading passes');
});

// Third review (of 77348ce).
test('review 3: relative paths are read from the directory the session is in, not from the root', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  const api = path.join(d, 'api');
  for (const c of ['cp f.txt ../front/g.txt', 'echo x > ../front/notes.md', 'rm -rf ../front/build', 'git -C ../front add f.txt', 'cd ../front && git add f.txt'])
    assert.equal(bash(c, api).code, 0, c);
  assert.equal(bash('cp f.txt /opt/mamori-wz-x.txt', api).code, 2, 'outside the product: refused');
  // a plain repo, the session in a subdirectory
  const r = tmp('mamori-wz-sub2-');
  git(r, 'init', '-q', '-b', 'main');
  assert.equal(mamori('init', '--yes', '--dir', r).code, 0);
  fs.mkdirSync(path.join(r, 'src'));
  for (const c of ['echo x > ../notes.txt', 'git -C .. add -A', 'cd .. && git add -A'])
    assert.equal(bash(c, path.join(r, 'src'), r).code, 0, c);
});

test('review 3: the settings rule reads commands, not text; it follows cd and the .claude folder', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  const front = path.join(d, 'front');
  for (const c of ['grep -l rm .claude/settings.local.json', 'git rm --cached .claude/settings.local.json', 'git log -- .claude/settings.local.json && echo rm .claude/settings.local.json'])
    assert.equal(bash(c, front, d).code, 0, c);
  for (const c of ['rm tmp.txt .claude/settings.local.json', 'cd .claude && rm settings.local.json', 'mv ../api/.claude /tmp/x', 'sudo rm .claude/settings.local.json'])
    assert.equal(bash(c, front, d).code, 2, c);
});

test('review 3: doctor on OpenCode says no guard runs when the OpenCode on PATH is 1.x', () => {
  const bin = tmp('mamori-wz-oc-');
  fs.writeFileSync(path.join(bin, 'opencode'), '#!/bin/sh\necho 1.19.6\n'); fs.chmodSync(path.join(bin, 'opencode'), 0o755);
  const env = { ...ENV, PATH: `${bin}:${process.env.PATH}` };
  const r = tmp('mamori-wz-ocr-');
  git(r, 'init', '-q', '-b', 'main');
  const run = (...a) => { const x = spawnSync('node', [CLI, ...a], { encoding: 'utf8', input: '', env }); return plain((x.stdout || '') + (x.stderr || '')); };
  const i = run('init', '--yes', '--harness', 'opencode', '--dir', r);
  assert.match(i, /opencode on PATH is 1\.19\.6: .* no guard runs/);
  assert.doesNotMatch(i, /\.claude\/CLAUDE\.md \(yours included\)/, 'no CLAUDE.md on OpenCode');
  const doc = run('doctor', '--dir', r);
  assert.match(doc, /DRIFT.*opencode on PATH is 1\.19\.6/s);
  assert.doesNotMatch(doc, /the guards run/);
});

test('review 4: variables expand before a path is judged, and the shell directory follows subshells, cd -, pushd/popd', () => {
  // one level down: next to the project is a sibling, not scratch (temp_sibling), as on a real machine
  const r = path.join(tmp('mamori-wz-r4-'), 'proj');
  fs.mkdirSync(r);
  git(r, 'init', '-q', '-b', 'main');
  assert.equal(mamori('init', '--yes', '--dir', r).code, 0);
  const sub = path.join(r, 'sub');
  fs.mkdirSync(sub);
  const env = { HOME: '/home/nobody-mamori' }; // a HOME outside temp, as on a real machine
  for (const [c, cwd] of [
    ["find $HOME/Downloads -name '*.tmp' -delete", r], ['cd $HOME/other && find . -delete', r],
    ['echo x > $HOME/notes.txt', sub], ['cp a.txt "${HOME}/notes.txt"', sub], ['cd $HOME/o && git commit -am x', sub],
    ['git -C $HOME/o commit -am x', sub], [`cp a $PWD/${'../'.repeat(15)}x`, sub], // past temp, up to /x
    ['(cd sub && make) ; cp a ../x', r], ['(cd sub && ls); find .. -delete', r], ['cd sub && ls; cd - && cp a ../x', r],
    ['pushd sub && ls && popd && cp a ../x', r], ['cd sub; cd -; git -C .. add .', r], ['(cd sub && ls) ; rm -rf ../x', r],
    ['GIT_DIR=../../o/.git git add .', sub],
  ]) assert.equal(bash(c, cwd, r, env).code, 2, c);
  for (const [c, cwd] of [['(cd ..) && cp a ../x', sub], ['cd sub && cp a ../x', r], ['cp a ../x', sub], ['rm -rf ../x', sub]])
    assert.equal(bash(c, cwd, r, env).code, 0, c);
});

test('review 4: the settings rule sees git rm/mv, compound commands and a script fed to a shell', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  const api = path.join(d, 'api');
  for (const c of ['git rm .claude/settings.json', 'git mv .claude/settings.json old.json',
    'if [ -f .claude/settings.local.json ]; then rm .claude/settings.local.json; fi',
    'for r in api front; do rm $r/.claude/settings.json; done', "bash <<'EOF'\nrm .claude/settings.json\nEOF"])
    assert.equal(bash(c, api, d).code, 2, c);
  assert.equal(bash('git rm --cached .claude/settings.local.json', api, d).code, 0, '--cached keeps the file');
});

test('review 5: loop and assigned variables, an unresolved cd, find grouping and find -exec rm -rf', () => {
  const r = path.join(tmp('mamori-wz-r5-'), 'proj');
  fs.mkdirSync(r);
  git(r, 'init', '-q', '-b', 'main');
  assert.equal(mamori('init', '--yes', '--dir', r).code, 0);
  const env = { HOME: '/home/nobody-mamori' };
  for (const c of [
    'for d in ../outside $HOME/old; do rm -rf "$d"; done', 'D=../outside && rm -rf $D/cache',
    'for f in .claude/settings.json .claude/settings.local.json; do rm -f "$f"; done',
    "find ../outside \\( -name '*.o' \\) -delete", 'find ../outside -name x -exec rm -rf {} +',
    'cd "$X" && rm -rf ../../x',
  ]) assert.equal(bash(c, r, r, env).code, 2, c);
  for (const c of [
    'cd "$X"; cd ..; rm -rf build', 'cd $D && npm ci; cd ..; echo ok > build.log',
    'for d in api web; do cd $d; npm ci; cd ..; done; echo ok > build.log',
    'find . -type d -name __pycache__ -exec rm -rf {} +', "find . \\( -name '*.o' -o -name '*.a' \\) -delete",
    'echo "(" && echo ")"',
  ]) assert.equal(bash(c, r, r, env).code, 0, c);
});

// Old gaps closed before 0.5.2: globs on the settings files, sed -i/touch/mkdir/truncate/chmod outside the
// perimeter, an exported GIT_DIR/GIT_WORK_TREE.
test('old gaps: a glob that takes the settings files, and file commands outside the perimeter', () => {
  const r = path.join(tmp('mamori-wz-r6-'), 'proj');
  fs.mkdirSync(r);
  git(r, 'init', '-q', '-b', 'main');
  assert.equal(mamori('init', '--yes', '--dir', r).code, 0);
  fs.writeFileSync(path.join(r, '.claude', 'settings.local.json'), '{}\n');
  const env = { HOME: '/home/nobody-mamori' };
  for (const c of [
    'rm .claude/*.json', 'rm -f .claude/settings*', 'rm .c*/settings.json', 'mv .claude/*.json /tmp/x', 'rm .claude/settings.?ocal.json', 'rm .claude/*.md', 'rm -f *.md',
    "sed -i '' s/a/b/ ../outside.txt", 'sed -i s/a/b/ $HOME/.zshrc', 'sed -i.bak -e s/a/b/ ../x.conf',
    'touch ../outside.txt', 'touch $HOME/.hushlogin', 'mkdir -p ../outside/dir', 'mkdir $HOME/new',
    'truncate -s 0 ../outside.log', 'chmod 777 ../outside.sh', 'cd .. && touch outside.txt',
  ]) assert.equal(bash(c, r, r, env).code, 2, c);
  for (const c of [
    'rm docs/*.md', 'ls .claude/*.json', 'rm -f *.log', "sed -i '' s/a/b/ f.txt", 'sed -i.bak s/a/b/ f.txt && rm f.txt.bak',
    'sed s/a/b/ ../outside.txt', 'touch f.txt', 'mkdir -p build/out /tmp/mamori-x', 'truncate -s 0 app.log',
    'chmod +x run.sh', 'touch -r ../ref.txt f.txt', 'chmod --reference=../ref f.txt',
  ]) assert.equal(bash(c, r, r, env).code, 0, c);
});

test('old gaps: an exported GIT_DIR or GIT_WORK_TREE applies to the git commands after it', () => {
  const d = product();
  assert.equal(mamori('init', '--yes', '--dir', d).code, 0);
  const api = path.join(d, 'api');
  fs.writeFileSync(path.join(d, 'front', 'f.txt'), 'changed\n');
  for (const c of ['export GIT_DIR=../front/.git GIT_WORK_TREE=../front; git reset --hard',
    'export GIT_WORK_TREE=../front && export GIT_DIR=../front/.git && git checkout -- .',
    'GIT_DIR=../front/.git; GIT_WORK_TREE=../front; export GIT_DIR GIT_WORK_TREE; git reset --hard'])
    assert.equal(bash(c, api).code, 2, c);
  for (const c of ['export GIT_DIR=../front/.git; unset GIT_DIR; git reset --hard', '(export GIT_DIR=../front/.git); git reset --hard',
    'GIT_DIR=../front/.git; git reset --hard'])
    assert.equal(bash(c, api).code, 0, c);
  const r = path.join(tmp('mamori-wz-r6g-'), 'proj');
  fs.mkdirSync(r);
  git(r, 'init', '-q', '-b', 'main');
  assert.equal(mamori('init', '--yes', '--dir', r).code, 0);
  assert.equal(bash('export GIT_DIR=../o/.git; git add .', r, r).code, 2, 'a write outside the perimeter');
});

test('old gaps: the Codex shell guard runs the Claude Code guard too (same refusals on both harnesses)', () => {
  const r = path.join(tmp('mamori-wz-r6c-'), 'proj');
  fs.mkdirSync(r);
  git(r, 'init', '-q', '-b', 'main');
  assert.equal(mamori('init', '--yes', '--harness', 'codex', '--dir', r).code, 0);
  assert.ok(fs.existsSync(path.join(r, '.codex/hooks/guard_bash.py')), 'installed next to guard-bash.sh');
  const codex = (command) => {
    const x = spawnSync('bash', [path.join(r, '.codex/hooks/guard-bash.sh')], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: r }), encoding: 'utf8', cwd: r, env: ENV });
    return { code: x.status, out: x.stdout || '', err: x.stderr || '' };
  };
  for (const c of ['rm AGENTS.md', 'rm -f *.md', 'touch ../outside.txt', "sed -i '' s/a/b/ ../x.conf", 'export GIT_DIR=../o/.git; git add .',
    'rm .codex/hooks/guard-bash.sh', 'npx mamori remove --yes']) {
    const x = codex(c);
    assert.equal(x.code, 2, `${c}\n${x.err}`);
    assert.equal(JSON.parse(x.out).hookSpecificOutput.permissionDecision, 'deny', c);
  }
  for (const c of ['ls -la', 'touch f.txt', 'git status', 'mkdir -p build && echo x > build/out.txt', 'npx mamori doctor'])
    assert.equal(codex(c).code, 0, c);
});

test('review of 23/12: only Claude Code is told it can start inside a repo; elsewhere no guard runs there', () => {
  for (const [harness, ok] of [['claude', true], ['grok', false], ['opencode', false], ['codex', false]]) {
    const d = product();
    const i = mamori('init', '--yes', '--harness', harness, '--dir', d);
    assert.equal(/or inside one of them/.test(i.out), ok, harness + i.out);
    assert.equal(/inside one of the repos, no guard runs/.test(i.out), !ok, harness);
    if (harness === 'grok') assert.match(mamori('doctor', '--dir', d).out, /Inside one of its repos, no guard runs/);
  }
});
