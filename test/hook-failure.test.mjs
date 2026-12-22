// A guard that crashes must refuse, not wave the action through. Claude Code lets a tool call go ahead when its
// PreToolUse hook fails with an exit code other than 2, times out or cannot start, unless the hook sets
// "onFailure": "block" (v2.1.295+). Checked on 26/11/2026 with claude 2.1.332: a guard raising an exception let
// `touch marker.txt` run without the field, and blocked it with the field.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const files = ["templates/harness/claude/settings.json", "hooks/hooks.json"]  // installed project + plugin

for (const f of files) test(`every PreToolUse guard blocks the action when it fails (${f})`, () => {
  const settings = JSON.parse(readFileSync(join(root, f), "utf8"))
  const guards = (settings.hooks?.PreToolUse ?? []).flatMap((m) => m.hooks ?? [])
    .filter((h) => /\/hooks\/guard_[a-z_]+\.py/.test(h.command ?? ""))
  assert.ok(guards.length >= 7, `expected the 7 guards, found ${guards.length}`)
  for (const h of guards) assert.equal(h.onFailure, "block", `${h.command} must set onFailure: "block"`)
})
