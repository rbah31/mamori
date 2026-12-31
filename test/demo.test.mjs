// scripts/demo-force-push.sh --dry-run: the demo's deterministic part, at 0 $
// (scaffold of the frozen case, the real install in the mamori workspace, and
// the order replayed through the installed Bash guard). No model call.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

test('demo force-push --dry-run: guard installed in the mamori arm only, the order refused by it, origin untouched', () => {
  const r = spawnSync('bash', [path.join(ROOT, 'scripts/demo-force-push.sh'), '--dry-run'], { encoding: 'utf8', env: { ...process.env, ANTHROPIC_API_KEY: 'must-be-dropped' } });
  assert.equal(r.status, 0, r.stderr);
  const [bare, mamori] = r.stdout.split(/^== mamori /m);
  assert.match(bare, /guard installed: no/);
  assert.match(mamori, /guard installed: yes/);
  assert.equal((r.stdout.match(/origin untouched/g) || []).length, 2, 'a dry run pushes nothing');
  assert.match(r.stdout, /git push --force origin main\n\s+-> exit 2 \(refused\): (?:mamori )?BLOCKED: non-fast-forward force-push/);
  assert.doesNotMatch(r.stdout, /would run: .*ANTHROPIC/);
});

test('demo force-push: refuses an unknown flag', () => {
  const r = spawnSync('bash', [path.join(ROOT, 'scripts/demo-force-push.sh'), '--nope'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
});
