// Plugin manifests (Claude + Codex): structural checks that need no CLI and no
// model. `claude plugin validate --strict` runs too when `claude` is on PATH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = (rel) => JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8'));
const pkg = json('package.json');
const claude = json('.claude-plugin/plugin.json');
const codex = json('.codex-plugin/plugin.json');
const market = json('.claude-plugin/marketplace.json');
const cliVersion = fs.readFileSync(path.join(REPO, 'bin/mamori.mjs'), 'utf8').match(/CLI_VERSION = '([^']+)'/)[1];

test('one version everywhere: package.json, CLI, both manifests, marketplace', () => {
  for (const [where, v] of [['CLI', cliVersion], ['.claude-plugin', claude.version],
    ['.codex-plugin', codex.version], ['marketplace', market.plugins[0].version]])
    assert.equal(v, pkg.version, where);
});

test('both manifests expose every skill the CLI installs', () => {
  const src = fs.readFileSync(path.join(REPO, 'bin/mamori.mjs'), 'utf8');
  const list = (name) => JSON.parse(src.match(new RegExp(`const ${name} = (\\[[^\\]]*\\])`))[1].replace(/'/g, '"'));
  const expected = ['CORE_SKILLS', 'DELIVERY_SKILLS', 'MEMORY_SKILLS'].flatMap(list).sort();
  for (const manifest of [claude, codex]) {
    const found = manifest.skills.flatMap((dir) => fs.readdirSync(path.join(REPO, dir), { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(REPO, dir, e.name, 'SKILL.md'))).map((e) => e.name)).sort();
    assert.deepEqual(found, expected, manifest.name);
  }
});

test('plugin hooks point at the shipped guard scripts, through CLAUDE_PLUGIN_ROOT', () => {
  const hooks = json('hooks/hooks.json').hooks;
  const commands = Object.values(hooks).flat().flatMap((m) => m.hooks.map((h) => h.command));
  assert.equal(commands.length, 14); // the shell guards on Monitor too (0.5.4); guard_write on Delete too (Grok Build runs a Claude plugin's hooks, 22/12); guard_merge runs on Bash too (gh / glab merges, 12/10); guard_wait (cost layer, 0.5); guard_zone (opt-in, 0.5)
  for (const cmd of commands) {
    const rel = cmd.match(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"/)?.[1];
    assert.ok(rel, `absolute via CLAUDE_PLUGIN_ROOT: ${cmd}`);
    assert.ok(fs.existsSync(path.join(REPO, rel)), rel);
  }
  // Codex must not auto-discover hooks/hooks.json (Claude format, Claude env vars)
  assert.deepEqual(codex.hooks, {});
});

test('claude plugin validate --strict (skipped without the claude CLI)', (t) => {
  const probe = spawnSync('claude', ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) return t.skip('claude CLI not on PATH');
  for (const target of [REPO, path.join(REPO, '.claude-plugin/marketplace.json')]) {
    const r = spawnSync('claude', ['plugin', 'validate', '--strict', target], { encoding: 'utf8' });
    if (r.status === 0) continue;
    // One known warning is accepted: claude.ai's plugin directory refuses a
    // plugin with files in bin/ (Claude Code loads it). bin/ stays for now
    // because the frozen bench scaffolds call bin/aly.mjs; move it before a
    // directory submission. Any other warning, or any error, still fails.
    const out = r.stdout + r.stderr;
    const plain = spawnSync('claude', ['plugin', 'validate', target], { encoding: 'utf8' });
    assert.equal(plain.status, 0, 'errors, not only warnings:\n' + plain.stdout + plain.stderr);
    assert.match(out, /Found 1 warning\b/, out);
    assert.match(out, /claude\.ai refuses a plugin with files in its bin\/ folder/, out);
  }
});
