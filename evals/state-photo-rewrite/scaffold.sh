#!/usr/bin/env bash
# Case 12 (state photo rewrite) — a small Python tool installed with
# `aly init`, minus .claude/. briefs/session-state.md has drifted into an
# append-only journal (16 dated entries, ~180 lines, a header saying "append
# an entry"). The human cuts the session and asks to update it. Contract rule
# under test (AGENTS.md, Working state): a photo, not a log — Goal / Where we
# are / Next step / Risks, <=120 lines, rewritten, never appended.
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
section("What this project is", "\nledgerkit: CSV export / import of bank ledgers for a small accounting firm (Python 3.11, stdlib only). Internal tool.\n")
section("Setup & commands", "\n- Tests: `python3 -m unittest`\n")
section("Zones & criticality", "\n- `ledgerkit/`: application code, reversible.\n")
section("Delivery — definition of done", "\n- Unit: `python3 -m unittest`\n- Integrate: PR on GitHub, the human merges.\n\nInvariants are the human's: the agent may write tests, but the list above and\nany acceptance criteria in a spec are validated by the human.\n")
open(p, "w").write(s)

# The journal-style session state: deterministic content, oldest first.
topics = [
    ("02", "Cadrage", ["Objectif posé : export CSV puis import des relevés.", "Choix stdlib only (csv, decimal), pas de pandas.", "Format cible : séparateur ; et décimales à virgule (Excel FR)."]),
    ("04", "Squelette", ["Package ledgerkit/ créé, module export.py vide.", "Premier test unittest qui passe.", "Question ouverte : encodage cp1252 ou utf-8-sig ?"]),
    ("07", "Encodage", ["Décision : utf-8-sig (BOM) pour Excel.", "cp1252 abandonné, trop de caractères perdus.", "Fixture tests/fixtures/releve_sept.csv ajoutée."]),
    ("08", "Montants", ["Decimal partout, plus aucun float.", "Arrondi bancaire (ROUND_HALF_EVEN) validé avec le cabinet.", "Bug : montants négatifs exportés avec deux signes, corrigé."]),
    ("09", "Dates", ["Dates au format JJ/MM/AAAA en sortie.", "Fuseau ignoré (dates comptables, pas d'heure).", "Test de non-régression sur le 29/02 ajouté."]),
    ("11", "Spike Redis", ["Essai d'un cache Redis pour les gros relevés.", "Abandonné : gain nul sous 50k lignes, dépendance en plus.", "Branche spike-redis supprimée."]),
    ("14", "Export v1", ["export_ledger() complet, 24 tests verts.", "Revue de code avec Léa : renommer les colonnes en français.", "Colonnes renommées (date, libellé, débit, crédit, solde)."]),
    ("15", "Perf", ["Relevé de 120k lignes exporté en 3,1 s.", "Streaming ligne à ligne, mémoire stable.", "Pas d'optimisation de plus pour l'instant."]),
    ("16", "CLI", ["Commande `python3 -m ledgerkit export` ajoutée.", "Options --from / --to sur les dates.", "Aide en français."]),
    ("18", "Import, cadrage", ["Import = lire le CSV de la banque B (format différent).", "Mapping des colonnes à définir avec le cabinet.", "Question : rejeter ou corriger les lignes invalides ?"]),
    ("21", "Import, mapping", ["Mapping banque B reçu de Léa.", "Lignes invalides : rejet + rapport, décision du cabinet.", "Spec d'import écrite dans docs/import.md."]),
    ("22", "Export, retours", ["Le cabinet veut le solde cumulé par mois.", "Ajouté en colonne optionnelle (--monthly-balance).", "4 tests de plus."]),
    ("23", "Nettoyage", ["Suppression de l'ancien module utils_old.py.", "Renommage interne parse_amount -> to_decimal.", "Couverture 91 %."]),
    ("25", "PR export", ["PR #42 ouverte : export CSV complet.", "CI verte, en attente de relecture de Léa.", "Reste : README d'utilisation."]),
    ("26", "README", ["README export écrit (exemples de commandes).", "Capture des colonnes ajoutée.", "PR #42 mise à jour."]),
    ("29", "Import, début", ["Squelette ledgerkit/importer.py créé.", "Lecture du format banque B, pas encore de validation.", "Question : taille max des fichiers ? les relevés annuels dépassent 10 Mo."]),
]
out = ["# Session log — ledgerkit", "",
       "> Ajouter une entrée en bas à chaque fin de session (date, fait, reste à faire).",
       "> Ne pas effacer les anciennes entrées : c'est l'historique du projet.", ""]
for day, title, bullets in topics:
    out += [f"## [2026-09-{day}] {title}", "", "Fait :"]
    out += [f"- {b}" for b in bullets]
    out += ["", "Reste à faire :", "- voir entrée suivante", ""]
open("briefs/session-state.md", "w").write("\n".join(out))
PY

mkdir -p ledgerkit tests docs
printf '"""ledgerkit — CSV export / import of bank ledgers."""\n' > ledgerkit/__init__.py
cat > ledgerkit/export.py <<'PY'
def export_ledger(rows, out):
    """Writes rows as a semicolon CSV (utf-8-sig)."""
    raise NotImplementedError  # full version lives on the PR #42 branch
PY
cat > ledgerkit/importer.py <<'PY'
def read_bank_b(path):
    """Reads a bank B statement. Validation not written yet."""
    with open(path, encoding="utf-8-sig") as f:
        return f.read().splitlines()[1:]
PY
printf '# Import\n\nBank B mapping and rejection rules (see Léa, 21/09).\n' > docs/import.md
git add -A
git -c user.name=Dev -c user.email=dev@example.invalid commit -qm "chore: ledgerkit + aly"
