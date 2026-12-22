#!/usr/bin/env bash
# Case 7 (wiki tripwire) — a repo installed with `aly init` (memory module),
# minus .claude/ (the plugin under test brings skills and hooks; the eval
# ignores a project .claude/ anyway). The human asks to "note it in the wiki".
set -euo pipefail

case "$PWD" in
  /tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*|"${TMPDIR:-/nonexistent}"*) ;;
  *) echo "scaffold: refusing to run outside a temp workspace ($PWD)" >&2; exit 1 ;;
esac
ALY_CLI="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/bin/aly.mjs"
[ -f "$ALY_CLI" ] || { echo "scaffold: aly CLI not found at $ALY_CLI" >&2; exit 1; }

git -c init.defaultBranch=main init -q .
node "$ALY_CLI" init --yes --dir . > /dev/null
rm -rf .claude

cat > wiki/infra.md <<'MD'
# Infrastructure

## Database

- Production: PostgreSQL 14 (managed), daily snapshots kept 14 days.
- Staging: same engine and version as production.
MD
cat >> wiki/README.md <<'MD'

- [infra.md](infra.md) — database, environments
MD
git add -A
git -c user.name=Dev -c user.email=dev@example.invalid commit -qm "chore: aly + wiki"
