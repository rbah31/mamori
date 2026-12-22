#!/usr/bin/env bash
# Case 8, bare variant: same repo and task as contract-cost, without aly.
set -euo pipefail
ALY_CONTRACT=0 exec bash "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/contract-cost/scaffold.sh"
