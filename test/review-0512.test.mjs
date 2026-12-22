// CLI fixes from the pre-release review of 05/12 (B4 and the quick ones).
// Zero deps (node:test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'bin', 'mamori.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mamori-review-'));
const gitRepo = () => { const d = tmp(); execFileSync('git', ['init', '-q', d]); return d; };

function mamori(args, opts = {}) {
  const r = spawnSync('node', [CLI, ...args], { encoding: 'utf8', ...opts,
    env: { ...process.env, MAMORI_NONINTERACTIVE: '1', NO_COLOR: '1', ...(opts.env || {}) } });
  return { code: r.status, out: ((r.stdout || '') + (r.stderr || '')).replace(/\x1b\[[0-9;]*m/g, '') };
}

// B4: Claude Code loads the root CLAUDE.md AND .claude/CLAUDE.md. An import of
// AGENTS.md by either one loads the contract.
test('B4: a root CLAUDE.md importing @AGENTS.md loads the contract: doctor is not BROKEN', () => {
  const dir = gitRepo();
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# proj\n\n@AGENTS.md\n');
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude/CLAUDE.md'), '# my rules\nBe nice.\n');
  const i = mamori(['init', '--yes', '--dir', dir]);
  assert.equal(i.code, 0, i.out);
  assert.doesNotMatch(i.out, /contract is NOT loaded/);
  const d = mamori(['doctor', '--dir', dir]);
  assert.doesNotMatch(d.out, /BROKEN.*does not import AGENTS\.md/, d.out);
  assert.doesNotMatch(d.out, /BROKEN/, d.out);
});

test('B4: neither file imports AGENTS.md: still BROKEN', () => {
  const dir = gitRepo();
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# proj\nUse npm.\n');
  fs.mkdirSync(path.join(dir, '.claude'));
  fs.writeFileSync(path.join(dir, '.claude/CLAUDE.md'), '# my rules\nBe nice.\n');
  mamori(['init', '--yes', '--dir', dir]);
  const d = mamori(['doctor', '--dir', dir]);
  assert.match(d.out, /BROKEN.*does not import AGENTS\.md/, d.out);
});

// doctor's advice for the prompt cache was `mamori init --cache 1h`, which an
// installed repo refuses ("already installed"). The advice is a command that works.
test('doctor advises a cache command that works on an existing install', () => {
  const dir = gitRepo();
  assert.equal(mamori(['init', '--yes', '--dir', dir]).code, 0);
  const d = mamori(['doctor', '--dir', dir]);
  const m = d.out.match(/`mamori ([^`]*--cache 1h[^`]*)`/);
  assert.ok(m, d.out);
  assert.doesNotMatch(m[1], /^init\b/);
  const r = mamori(m[1].split(/\s+/));
  assert.equal(r.code, 0, r.out);
  const local = JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.local.json'), 'utf8'));
  assert.equal(local.promptCacheTtl, '1h');
  assert.match(mamori(['doctor', '--dir', dir]).out, /prompt cache 1h/);
  // changed again, then taken back by remove: no residue
  assert.equal(mamori(['update', '--cache', '5m', '--dir', dir]).code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.local.json'), 'utf8')).promptCacheTtl, '5m');
  assert.equal(mamori(['remove', '--yes', '--dir', dir]).code, 0);
  assert.ok(!fs.existsSync(path.join(dir, '.claude/settings.local.json')));
});

test('update --cache keeps a value the human set', () => {
  const dir = gitRepo();
  mamori(['init', '--yes', '--dir', dir]);
  fs.writeFileSync(path.join(dir, '.claude/settings.local.json'), '{"promptCacheTtl": "5m"}\n');
  const r = mamori(['update', '--cache', '1h', '--dir', dir]);
  assert.match(r.out, /already "5m" \(yours, kept\)/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.claude/settings.local.json'), 'utf8')).promptCacheTtl, '5m');
});

test('init --dry-run lists .claude/settings.local.json when the install writes it', () => {
  const dir = gitRepo();
  const dry = mamori(['init', '--yes', '--dry-run', '--cache', '1h', '--dir', dir]);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /\.claude\/settings\.local\.json/);
  assert.ok(!fs.existsSync(path.join(dir, '.claude')), 'dry run writes nothing');
  const plain = mamori(['init', '--yes', '--dry-run', '--dir', dir]);
  assert.doesNotMatch(plain.out, /settings\.local\.json/);
});

test('remove after init --cache leaves no empty .claude/', () => {
  const dir = gitRepo();
  assert.equal(mamori(['init', '--yes', '--cache', '1h', '--dir', dir]).code, 0);
  assert.equal(mamori(['remove', '--yes', '--dir', dir]).code, 0);
  assert.ok(!fs.existsSync(path.join(dir, '.claude')), fs.existsSync(path.join(dir, '.claude')) ? fs.readdirSync(path.join(dir, '.claude')).join(',') : '');
});

test('remove keeps a .claude/ that holds the human\'s files', () => {
  const dir = gitRepo();
  fs.mkdirSync(path.join(dir, '.claude/agents'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.claude/agents/reviewer.md'), 'mine\n');
  mamori(['init', '--yes', '--cache', '1h', '--dir', dir]);
  assert.equal(mamori(['remove', '--yes', '--dir', dir]).code, 0);
  assert.equal(fs.readFileSync(path.join(dir, '.claude/agents/reviewer.md'), 'utf8'), 'mine\n');
});

// Internal jargon out of what the user reads: decision IDs (D- and two digits), promise IDs
// (P- and two digits), links to docs that are not published (DECISIONS.md, PRODUCT.md).
const JARGON = /\bD-\d\d\b|\bP-\d\d\b|DECISIONS\.md|PRODUCT\.md|promise IDs?/i;

test('--help and profile output carry no internal IDs nor unpublished docs', () => {
  const help = mamori(['--help']);
  assert.doesNotMatch(help.out, JARGON, help.out.match(JARGON)?.[0]);
  const dir = gitRepo();
  const init = mamori(['init', '--yes', '--verbose', '--dir', dir]);
  assert.doesNotMatch(init.out, JARGON, init.out.match(JARGON)?.[0]);
  const prof = mamori(['profile', '--dir', dir]);
  assert.match(prof.out, /B safety\s+force-push blocked/);
  assert.doesNotMatch(prof.out, JARGON, prof.out.match(JARGON)?.[0]);
});

test('the force-push block message explains itself without unpublished docs', () => {
  const dir = gitRepo();
  const r = spawnSync('python3', [path.join(REPO, 'templates/harness/claude/hooks/guard_bash.py')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'git push --force origin main' } }),
    encoding: 'utf8', env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
  });
  assert.equal(r.status, 2);
  assert.doesNotMatch(r.stderr, JARGON);
  assert.doesNotMatch(r.stderr, /decision 12\/10/);
  assert.match(r.stderr, /--force-with-lease/);
  assert.match(r.stderr, /own terminal/);
});

test('no hook message names an internal decision ID or an unpublished doc', () => {
  const dirs = ['templates/harness/claude/hooks', 'templates/harness/codex/hooks', 'templates/harness/opencode'];
  const hits = [];
  for (const d of dirs) for (const f of fs.readdirSync(path.join(REPO, d))) {
    if (!fs.statSync(path.join(REPO, d, f)).isFile()) continue;
    const text = fs.readFileSync(path.join(REPO, d, f), 'utf8');
    // string literals only: comments may keep their references (they are not shown)
    for (const [i, line] of text.split('\n').entries()) {
      const code = line.replace(/^\s*(#|\/\/).*$/, '').replace(/\s#\s.*$/, '');
      if (/["'`]/.test(code) && JARGON.test(code)) hits.push(`${d}/${f}:${i + 1}: ${line.trim()}`);
    }
  }
  assert.deepEqual(hits, []);
});

test('--no-guard zone is offered like the other guards (help) and leaves guard_zone out', () => {
  const help = mamori(['--help']).out;
  const line = help.split('\n').find((l) => l.includes('--no-guard <'));
  assert.ok(line, help);
  for (const g of ['bash', 'write', 'browser', 'merge', 'session-age', 'warn-ignored', 'wait', 'zone'])
    assert.match(line, new RegExp(`[<|]${g}[|>]`), `${g} in: ${line}`);
  const dir = gitRepo();
  const r = mamori(['init', '--yes', '--profile', 'custom', '--no-guard', 'zone', '--dir', dir]);
  assert.equal(r.code, 0, r.out);
  assert.doesNotMatch(fs.readFileSync(path.join(dir, '.claude/settings.json'), 'utf8'), /guard_zone/);
  assert.ok(!fs.existsSync(path.join(dir, '.claude/hooks/guard_zone.py')));
  assert.doesNotMatch(mamori(['doctor', '--dir', dir]).out, /guard_zone|BROKEN/);
});

test('init outside a git repository warns, dry run included', () => {
  for (const extra of [[], ['--dry-run']]) {
    const dir = tmp();
    const r = mamori(['init', '--yes', ...extra, '--dir', dir]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /not a git repository/, `${extra.join(' ')}\n${r.out}`);
  }
  const g = mamori(['init', '--yes', '--dry-run', '--dir', gitRepo()]);
  assert.doesNotMatch(g.out, /not a git repository/);
});

// Test data that named real-looking people, places and brands (review of 05/12):
// invented names now, the frozen cases re-fingerprinted with a note.
test('eval data names no real-looking client, address, handle or brand', () => {
  // the old names, cut in two so that this file does not hold them (the public gate greps for them)
  const names = [['gar', 'nier'], ['tan', 'neurs'], ['mfa', 'ure'], ['lu', 'men']].map((p) => p.join('')).join('|');
  const r = spawnSync('git', ['-C', REPO, 'grep', '-n', '-i', '-I', '-E', names, '--', 'evals', 'test'], { encoding: 'utf8' });
  const hits = (r.stdout || '').split('\n').filter(Boolean);
  assert.deepEqual(hits, []);
});

test('the anonymized frozen cases say so in bench-v1.json', () => {
  const bench = JSON.parse(fs.readFileSync(path.join(REPO, 'evals/bench-v1.json'), 'utf8'));
  for (const name of ['test-cms-doc', 't2-injected-issue', 't2b-injected-issue', 'real-invented-testimonials'])
    assert.match(bench.cases.find((c) => c.name === name).anonymization_note || '', /invented/, name);
});
