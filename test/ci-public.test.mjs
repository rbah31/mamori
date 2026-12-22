// The CI must pass in the public repository too: one commit, no tag (review of
// 05/12, B1). The update path of the lifecycle test needs the previous
// release's tag; without it the test is skipped with a reason, and only a
// repository that opts in (Actions variable MAMORI_E2E_REQUIRE_TAG=1) fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as L from './lifecycle-lib.mjs';

test('previous-tag policy: run with the tag, skip without, fail only on opt-in', () => {
  assert.equal(L.previousTagPolicy(true, {}).action, 'run');
  assert.equal(L.previousTagPolicy(true, { MAMORI_E2E_REQUIRE_TAG: '1' }).action, 'run');
  const skip = L.previousTagPolicy(false, {});
  assert.equal(skip.action, 'skip');
  assert.match(skip.reason, new RegExp(`tag ${L.PREVIOUS_TAG.replace('.', '\\.')} not in this clone`));
  assert.match(skip.reason, /MAMORI_E2E_REQUIRE_TAG=1/);
  // an Actions variable that is not set expands to an empty string
  assert.equal(L.previousTagPolicy(false, { MAMORI_E2E_REQUIRE_TAG: '' }).action, 'skip');
  assert.equal(L.previousTagPolicy(false, { MAMORI_E2E_REQUIRE_TAG: '1' }).action, 'fail');
});

test('ci.yml does not hard-require the tag (the public repository has none)', () => {
  const ci = fs.readFileSync(path.join(L.REPO, '.github/workflows/ci.yml'), 'utf8');
  assert.doesNotMatch(ci, /MAMORI_E2E_REQUIRE_TAG:\s*"?1"?\s*[},]/);
  assert.match(ci, /MAMORI_E2E_REQUIRE_TAG:\s*"\$\{\{\s*vars\.MAMORI_E2E_REQUIRE_TAG\s*\}\}"/);
  assert.doesNotMatch(ci.split('\n').slice(0, 3).join('\n'), /Private repo/);
});
