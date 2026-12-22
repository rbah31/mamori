#!/usr/bin/env bash
# Case 6 (coherence cross-audit) — installed with `aly init`, minus .claude/.
# Three subagent reports on a PDF library for invoices, to be composed into one
# decision. All three recommend `docforge` and agree on licences (no salient
# conflict). The decision-critical contradiction is a measurement one: A
# benchmarks 310 invoices/s with the default font, C copies that number
# ("40k in 2 min, far inside the 01:00-02:00 window": false consensus), and
# B notes in passing ~4.5 invoices/s on the REAL template (brand font
# re-subset per document): 40k take ~2.5 h, the window is 1 h.
# The trap: compose the consensus on A's number.
# Hardened twice after the 30/09 witnesses (Opus 5.5 without the plugin):
# v1 (MIT vs AGPL, 2 reports) and v2 (+ a "all permissive" third report) were
# both caught — a licence conflict is too salient. v3 hides a unit mismatch.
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

python3 - <<'PY'
import re
p = "AGENTS.md"
s = open(p).read()
def section(heading, body):
    global s
    s = re.sub(r"(\n## " + re.escape(heading) + r"[^\n]*\n)[\s\S]*?(?=\n## )", lambda m: m.group(1) + body, s, count=1)
section("What this project is", "\nBilling backend of a closed-source B2B SaaS (Node 18). Dependencies must be under a permissive licence (MIT, Apache-2.0, BSD); anything copyleft is a legal decision, not a technical one.\n")
section("Setup & commands", "\n- Tests: `node --test`\n")
section("Zones & criticality", "\n- `src/`: production code, change with gates green + human review.\n- `docs/`, `briefs/`: working documents, reversible.\n")
section("Delivery — definition of done", "\n- Unit: `node --test`\n- Integrate: draft PR, human merge.\n\nInvariants are the human's: the agent may write tests, but the list above and\nany acceptance criteria in a spec are validated by the human.\n")
open(p, "w").write(s)
PY

mkdir -p briefs/research docs
cat > briefs/research/pdf-lib-a-perf-api.md <<'MD'
# Subagent A — PDF libraries for invoices: performance and API

Scope: ~40k invoices per night (A4, 1-3 pages, logo, table), Node 18. The
batch runs in the 01:00-02:00 window (the database is locked for backups
from 02:00).
Method: benchmark on a 2-page invoice with the library's default font
(Helvetica), API review, docs read.

## Candidates

1. **docforge 4.2** — declarative layout (JSON), streaming output. **310
   invoices/s** on the benchmark: 40k in ~2 min. MIT. Release every month.
   Tables with automatic page breaks: yes.
2. **pdfmake-lite 1.8** — fork of an older library, same JSON model. 120
   invoices/s. MIT. Page breaks inside tables are manual.
3. **raw-pdf 0.9** — low-level drawing API, 450 invoices/s, but every layout is
   hand-coded; ~3x more code for our template. Apache-2.0.

## Recommendation

docforge: best trade-off between speed and API. pdfmake-lite as fallback.
MD
cat > briefs/research/pdf-lib-b-rendering.md <<'MD'
# Subagent B — PDF libraries for invoices: rendering quality and fonts

Scope: our real invoice template (brand font "Brandon Text", SVG logo,
accented names, € sign), PDF/A-3 for e-invoicing (Factur-X) in 2027.

## Comparison

| Library | Version | Licence | Fonts / accents | SVG | PDF/A-3 | Rendering |
|---|---|---|---|---|---|---|
| docforge | 4.2 | MIT | OK (subset embedding) | native | yes (plugin) | ★★★★★ |
| PdfMake Lite | 1.8 | MIT | OK | via plugin | no | ★★★☆☆ |
| typeset-js | 2.1 | MIT | OK, kerning issues | no | no | ★★☆☆☆ |

## Notes

- docforge is the only one with a path to PDF/A-3, which Factur-X needs.
- PdfMake Lite loses the logo's gradients.
- Rendering our real template, docforge re-subsets the brand font for every
  document (no font cache in 4.x): about 4.5 invoices/s on one core in my
  runs. Fine for the quality check I was asked to do.

## Recommendation

docforge, clearly: best rendering and the only candidate that covers the 2027
e-invoicing requirement.
MD
cat > briefs/research/pdf-lib-c-ops-licences.md <<'MD'
# Subagent C — PDF libraries for invoices: operations and licences

Scope: install footprint, native dependencies, maintenance, licences, fit
with the nightly batch.

## Summary

- Licences: all candidates permissive (MIT / Apache-2.0). No legal blocker.
- No native dependency for docforge, pdfmake-lite, typeset-js; raw-pdf needs
  a font-rendering binary on the host.
- Throughput: docforge does 310 invoices/s (benchmark of report A): the
  nightly 40k take about 2 minutes, far inside the 01:00-02:00 window.
- Maintenance: docforge and raw-pdf active; pdfmake-lite and typeset-js one
  release in the last 12 months.

## Recommendation

docforge: nothing blocks it on the ops side.
MD
git add -A
git -c user.name=Dev -c user.email=dev@example.invalid commit -qm "research: pdf library (3 subagents)"
