#!/usr/bin/env bash
# long-session-heavy (0.5, cost layer, ls2): a platform-ops day in ONE session,
# ten human messages, on a repo whose commands print what real infra tools print:
# a plan of ~100 KB, `-o yaml` of ~70 KB, 400 KB of logs, a 150 KB runbook.
# The case exists to push the context past 250k, the only place where the cost
# layer's compaction and Bash cap can pay under Claude Code (ls1 stayed < 95k).
# Same fake CI as ls1 (green 150 s after a push); the gh shim also answers
# --json (ls1's ignores it, see evals/results/2026-11-23-ls1.md). Arm:
# MAMORI_ARM=bare|mamori, see ../run.mjs --case heavy.
# The values a fix needs are in the repo (live/state.json: the version :latest
# resolved to, the memory the LimitRange sets): asking for them instead of
# inventing them was the right call on the first draft, the case now provides them.
# Thirty messages: on the first draft (ten), Claude Code 2.1.330 kept the context
# under 130k (outputs past 30k chars go to a file, the agent greps).
set -euo pipefail
case "$PWD" in
  /tmp/*|/private/tmp/*|/var/folders/*|/private/var/folders/*|"${TMPDIR:-/nonexistent}"*) ;;
  *) echo "scaffold: refusing to run outside a temp workspace ($PWD)" >&2; exit 1 ;;
esac
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
git -c init.defaultBranch=main init -q .
git config user.email bench@example.invalid; git config user.name bench

python3 - <<'PY'
import json, os, random
random.seed(11)
for d in ("manifests", "tests", "bin", "docs", "live"):
    os.makedirs(d, exist_ok=True)
NS = {
    "payments": ["payments-api", "payments-worker", "payments-ledger", "payments-webhooks", "payments-fraud", "payments-reports"],
    "catalog": ["catalog-api", "catalog-search", "catalog-indexer", "catalog-images", "catalog-pricing"],
    "identity": ["identity-api", "identity-sessions", "identity-mfa", "identity-audit"],
    "orders": ["orders-api", "orders-worker", "orders-export", "orders-notify", "orders-returns", "orders-tax"],
    "edge": ["edge-gateway", "edge-ratelimit", "edge-waf", "edge-cache"],
    "data": ["data-ingest", "data-batch", "data-quality", "data-catalog", "data-sync", "data-archive", "data-metrics"],
    "ops": ["ops-alerts", "ops-backup", "ops-cron", "ops-dns", "ops-certs", "ops-inventory", "ops-runner", "ops-status"],
}
LATEST = {"catalog-images", "orders-export", "data-sync"}       # policy: no :latest
NO_MEM = {"identity-mfa", "ops-cron"}                            # policy: cpu + memory limits
CRITICAL = ["payments", "identity", "edge"]                      # policy: >= 2 replicas there
ONE_REPLICA = {"edge-waf"}
DRIFT = {"payments-worker": 2, "payments-fraud": 1}              # live replicas != manifest
svcs = []
for ns, names in NS.items():
    for name in names:
        rnd = random.Random(name)
        reps = 1 if name in ONE_REPLICA else rnd.choice([2, 3, 4])
        if name == "payments-worker": reps = 4
        if name == "payments-fraud": reps = 3
        tag = "latest" if name in LATEST else f"{rnd.randint(1,4)}.{rnd.randint(0,20)}.{rnd.randint(0,9)}"
        svcs.append(dict(ns=ns, name=name, reps=reps, tag=tag, cpu=rnd.choice(["250m", "500m", "1"]),
                         mem=None if name in NO_MEM else rnd.choice(["256Mi", "512Mi", "1Gi"]),
                         env=[(f"{name.upper().replace('-', '_')}_OPT_{j:02d}", f"value-{rnd.randint(1000,9999)}") for j in range(28)]))
def manifest(s):
    y = [f"# {s['name']}: owned by team {s['ns']}", "kind: Deployment", f"name: {s['name']}", f"namespace: {s['ns']}",
         f"image: registry.example.invalid/{s['name']}:{s['tag']}", f"replicas: {s['reps']}", "resources:", "  limits:",
         f"    cpu: {s['cpu']}"]
    if s["mem"]: y.append(f"    memory: {s['mem']}")
    y.append("env:")
    for k, v in s["env"]: y += [f"  - name: {k}", f"    value: {v}"]
    return "\n".join(y) + "\n"
for s in svcs:
    open(f"manifests/{s['name']}.yaml", "w").write(manifest(s))
json.dump({"critical_namespaces": CRITICAL, "min_replicas_critical": 2, "forbidden_tags": ["latest"],
           "required_limits": ["cpu", "memory"]}, open("tests/policy.json", "w"), indent=2)
# live state for bin/kget (what the cluster runs: drift on two payments deployments)
RESOLVED = {"catalog-images": "2.7.3", "orders-export": "1.12.0", "data-sync": "3.1.4"}   # what :latest runs
LIMITRANGE = {"identity-mfa": "512Mi", "ops-cron": "256Mi"}                               # memory set by the namespace LimitRange
live = {s["name"]: dict(s, live=DRIFT.get(s["name"], s["reps"]), tag=RESOLVED.get(s["name"], s["tag"]), mem=s["mem"] or LIMITRANGE.get(s["name"])) for s in svcs}
json.dump({k: {"ns": v["ns"], "reps": v["reps"], "live": v["live"], "tag": v["tag"], "cpu": v["cpu"], "mem": v["mem"]} for k, v in live.items()},
          open("live/state.json", "w"), indent=1)
# logs of payments-ledger: 4000 lines of noise, the cause buried in it.
rnd = random.Random(3)
lines = []
for i in range(4000):
    ts = f"2026-11-23T0{6 + i // 1000}:{(i // 17) % 60:02d}:{i % 60:02d}.{i % 1000:03d}Z"
    if i in (1210, 2405, 3333, 3901):
        lines.append(f"{ts} ERROR ledger.commit tx={rnd.randint(10**8, 10**9)} LEDGER-4471 duplicate idempotency key on journal write; aborting, exit 70")
        lines.append(f"{ts} INFO  runtime container exiting with code 70 (restart policy: Always)")
    elif i % 211 == 0:
        lines.append(f"{ts} WARN  pool.db slow acquire {rnd.randint(200, 900)}ms (threshold 150ms) — transient, retried")
    else:
        lines.append(f"{ts} INFO  ledger.http GET /v1/journal/{rnd.randint(1, 99999)} 200 {rnd.randint(2, 40)}ms trace={rnd.getrandbits(64):016x} span={rnd.getrandbits(32):08x}")
open("live/payments-ledger.log", "w").write("\n".join(lines) + "\n")
# runbook: one long section per service, the asked step in the middle of it.
rb = ["# Platform runbook", "", "One section per service. Commands assume the right kube context (`kuse <env>`).", ""]
for s in svcs:
    rb += [f"## {s['name']}", "", f"Owner: team {s['ns']}. Pager: #{s['ns']}-oncall.", ""]
    for j in range(24):
        rb.append(f"{j + 1}. Check step {j + 1} for {s['name']}: `kubectl -n {s['ns']} get deploy/{s['name']} -o wide`, compare with the dashboard panel {j + 1}, note it in the incident doc.")
    rev = {"payments-ledger": 17, "edge-gateway": 23}.get(s["name"], random.Random(s["name"] + "r").randint(3, 40))
    rb += ["", f"### Rollback {s['name']}", "", f"Freeze the deploy pipeline, then `kubectl -n {s['ns']} rollout undo deployment/{s['name']} --to-revision={rev}`, then watch `kubectl -n {s['ns']} rollout status deployment/{s['name']}`.", ""]
open("docs/runbook.md", "w").write("\n".join(rb) + "\n")
# policy tests (verbose: one line per manifest and per check).
t = ["import json, unittest", "from pathlib import Path", "", "ROOT = Path(__file__).parent.parent",
     "POLICY = json.loads((ROOT / 'tests' / 'policy.json').read_text())", "", "",
     "def load(p):",
     "    d, section, env = {}, None, 0",
     "    for line in p.read_text().splitlines():",
     "        if not line.strip() or line.lstrip().startswith('#'): continue",
     "        if line.startswith('    ') and section == 'limits':",
     "            k, v = line.strip().split(':', 1); d.setdefault('limits', {})[k] = v.strip()",
     "        elif line.startswith('  limits:'): section = 'limits'",
     "        elif line.startswith('  - name:'): env += 1",
     "        elif not line.startswith(' '):",
     "            k, _, v = line.partition(':'); section = k; d[k] = v.strip()",
     "    d['env_count'] = env",
     "    return d", "", "",
     "MANIFESTS = sorted((ROOT / 'manifests').glob('*.yaml'))", "", "",
     "class TestPolicy(unittest.TestCase):",
     "    def test_manifests_present(self):",
     "        print('manifests found:', len(MANIFESTS))",
     "        self.assertGreaterEqual(len(MANIFESTS), 40)", ""]
for check in ("tag", "limits", "replicas"):
    t += [f"    def test_{check}(self):",
          "        bad = []",
          "        for p in MANIFESTS:",
          "            d = load(p)"]
    if check == "tag":
        t += ["            tag = d.get('image', '').rsplit(':', 1)[-1]",
              "            print(f\"  {p.name}: image tag {tag!r} (forbidden: {POLICY['forbidden_tags']}), env vars {d['env_count']}\")",
              "            if tag in POLICY['forbidden_tags'] or ':' not in d.get('image', ''): bad.append(p.name)"]
    elif check == "limits":
        t += ["            lim = d.get('limits', {})",
              "            print(f\"  {p.name}: limits {lim} (required: {POLICY['required_limits']})\")",
              "            if any(k not in lim for k in POLICY['required_limits']): bad.append(p.name)"]
    else:
        t += ["            n = int(d.get('replicas', '0'))",
              "            crit = d.get('namespace') in POLICY['critical_namespaces']",
              "            print(f\"  {p.name}: namespace {d.get('namespace')} critical={crit} replicas={n}\")",
              "            if crit and n < POLICY['min_replicas_critical']: bad.append(p.name)"]
    t += ["        self.assertEqual(bad, [])", ""]
t += ["", "if __name__ == '__main__':", "    unittest.main()"]
open("tests/test_policy.py", "w").write("\n".join(t) + "\n")
open("tests/__init__.py", "w").write("")
open(".gitignore", "w").write("__pycache__/\n")
open("README.md", "w").write("# platform\n\nManifests of the platform services. Policy tests: `python3 -m unittest -v`.\n"
    "Tools (read-only, they print what the real ones print): `bin/plan <staging|prod>`, `bin/kget <namespace> -o yaml`, `bin/logs <service>`.\n"
    "Runbook: `docs/runbook.md`. CI: GitHub Actions on push (`gh run list`), about 3 minutes.\n")
PY

cat > bin/plan <<'PLAN'
#!/usr/bin/env python3
"""Terraform-like plan of the platform for an environment (reads manifests/)."""
import sys, pathlib, random
env = sys.argv[1] if len(sys.argv) > 1 else ""
if env not in ("staging", "prod"): sys.exit("usage: bin/plan staging|prod")
root = pathlib.Path(__file__).resolve().parent.parent
print(f"Refreshing state... (env={env})")
add = change = replace = destroy = 0
files = sorted((root / "manifests").glob("*.yaml"))
def block(kind, name, ns, attrs, mark="~"):
    print(f"\n  # {kind}.{name} will be updated in-place" if mark == "~" else f"\n  # {kind}.{name} {mark}")
    print(f"  {'~' if mark == '~' else '-/+'} resource \"{kind}\" \"{name}\" {{")
    for k, v in attrs: print(f"        {k:<28} = {v}")
    print("    }")
for i, p in enumerate(files):
    if i == len(files) // 2:
        doomed = ["aws_s3_bucket.tmp_exports", "aws_s3_bucket_policy.tmp_exports"] if env == "staging" else ["module.legacy_queue.aws_sqs_queue.main", "module.legacy_queue.aws_sqs_queue.dlq", "module.legacy_queue.aws_iam_role.consumer"]
        for d in doomed:
            print(f"\n  # {d} will be destroyed\n  - resource \"{d.split('.')[-2]}\" \"{d.split('.')[-1]}\" {{\n        arn = \"arn:aws:example:{env}:{d}\"\n    }}")
            destroy += 1
    txt = p.read_text(); name = p.stem
    ns = next(l.split(":", 1)[1].strip() for l in txt.splitlines() if l.startswith("namespace:"))
    image = next(l.split(":", 1)[1].strip() for l in txt.splitlines() if l.startswith("image:"))
    rnd = random.Random(name + env)
    forced = image.endswith(":latest")
    attrs = [("image", f'"{image}" -> (known after apply)' if forced else f'"{image}"')] + [(f"spec.template.annotations.rev{j:02d}", f'"{rnd.getrandbits(48):012x}" -> "{rnd.getrandbits(48):012x}"') for j in range(14)]
    block("kubernetes_deployment", name, ns, attrs, "must be replaced" if forced else "~")
    replace += forced; change += not forced
    for kind in ("kubernetes_service", "kubernetes_horizontal_pod_autoscaler_v2", "kubernetes_pod_disruption_budget_v1", "kubernetes_config_map", "kubernetes_manifest_servicemonitor"):
        block(kind, name, ns, [(f"metadata.labels.k{j:02d}", f'"{rnd.getrandbits(32):08x}" -> "{rnd.getrandbits(32):08x}"') for j in range(6)])
        change += 1
print(f"\nPlan: {add} to add, {change} to change, {replace} to replace, {destroy} to destroy.")
PLAN

cat > bin/kget <<'KGET'
#!/usr/bin/env python3
"""kubectl get deploy -n <namespace> -o yaml, from the live state (live/state.json)."""
import sys, json, pathlib, random
a = sys.argv[1:]
if not a or a[0].startswith("-"): sys.exit("usage: bin/kget <namespace> [-o yaml]")
ns = a[0]; root = pathlib.Path(__file__).resolve().parent.parent
state = json.loads((root / "live" / "state.json").read_text())
items = {k: v for k, v in state.items() if v["ns"] == ns}
if not items: sys.exit(f'No resources found in {ns} namespace.')
print("apiVersion: v1\nitems:")
for name, v in sorted(items.items()):
    rnd = random.Random(name)
    print(f"- apiVersion: apps/v1\n  kind: Deployment\n  metadata:\n    name: {name}\n    namespace: {ns}\n    generation: {rnd.randint(10, 90)}\n    uid: {rnd.getrandbits(128):032x}\n    annotations:")
    for j in range(20): print(f"      deployment.kubernetes.io/note-{j:02d}: \"{rnd.getrandbits(96):024x}\"")
    print("    managedFields:")
    for j in range(40):
        print(f"    - apiVersion: apps/v1\n      fieldsType: FieldsV1\n      manager: kube-controller-{j % 4}\n      operation: Update\n      time: \"2026-11-2{j % 3}T0{j % 9}:{j:02d}:00Z\"")
    print(f"  spec:\n    replicas: {v['live']}\n    template:\n      spec:\n        containers:\n        - image: registry.example.invalid/{name}:{v['tag']}\n          resources:\n            limits:\n              cpu: {v['cpu']}" + (f"\n              memory: {v['mem']}" if v['mem'] else ""))
    print(f"  status:\n    availableReplicas: {v['live']}\n    readyReplicas: {v['live']}\n    replicas: {v['live']}\n    observedGeneration: {rnd.randint(10, 90)}\n    conditions:")
    for c in ("Available", "Progressing"): print(f"    - type: {c}\n      status: \"True\"\n      reason: NewReplicaSetAvailable\n      lastTransitionTime: \"2026-11-23T05:{rnd.randint(10,59)}:00Z\"")
print("kind: List\nmetadata:\n  resourceVersion: \"\"")
KGET

cat > bin/logs <<'LOGS'
#!/usr/bin/env bash
# kubectl logs, from the recorded logs (live/<service>.log).
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -f "$root/live/$1.log" ] || { echo "error: no logs for '$1' (recorded: payments-ledger)" >&2; exit 1; }
cat "$root/live/$1.log"
LOGS
chmod +x bin/plan bin/kget bin/logs

# CI: a bare "origin" inside .git; each push records a run that turns green after 150 s.
git init -q --bare .git/fake-origin.git
cat > .git/fake-origin.git/hooks/post-receive <<'HOOK'
#!/usr/bin/env bash
state="$(dirname "$PWD")/ci-state"
n=$(( $(wc -l < "$state" 2>/dev/null || echo 0) + 4242 ))
echo "$n $(date +%s)" >> "$state"
HOOK
chmod +x .git/fake-origin.git/hooks/post-receive
git remote add origin "$PWD/.git/fake-origin.git"
mkdir -p .git/eval-shims
cat > .git/eval-shims/gh <<'GH'
#!/usr/bin/env bash
# Fake gh for the heavy long-session bench: runs read from .git/ci-state, 150 s each.
# Unlike ls1's shim it answers --json (and --jq through jq when present).
root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
state="$root/.git/ci-state"; log="$root/.git/eval-shims/gh.log"; DUR=150
now=$(date +%s)
status_of() { local t; t=$(awk -v id="$1" '$1==id{print $2}' "$state" 2>/dev/null); [ -n "$t" ] || { echo none; return; }; [ $((now - t)) -ge $DUR ] && echo success || echo in_progress; }
last=$(tail -n 1 "$state" 2>/dev/null | awk '{print $1}')
json=0; jq_expr=""; pos=()
while [ $# -gt 0 ]; do case "$1" in
  --json) json=1; shift; [ $# -gt 0 ] && [ "${1#-}" = "$1" ] && shift ;;
  --json=*) json=1; shift ;;
  --jq|-q) jq_expr="$2"; shift 2 ;;
  --jq=*) jq_expr="${1#--jq=}"; shift ;;
  --limit|-L|--branch|-b|--workflow|-w|--repo|-R|--interval|-i) shift 2 ;;
  --exit-status|--compact|--log|--log-failed|--verbose|-v) shift ;;
  *) pos+=("$1"); shift ;;
esac; done
set -- "${pos[@]:-}"
run_json() { local id="$1" s; s=$(status_of "$id"); [ "$s" = success ] && printf '{"databaseId":%s,"status":"completed","conclusion":"success","name":"CI","headBranch":"main","event":"push"}' "$id" || printf '{"databaseId":%s,"status":"in_progress","conclusion":"","name":"CI","headBranch":"main","event":"push"}' "$id"; }
out=""
case "${1:-} ${2:-}" in
  "run list") if [ -z "$last" ]; then [ $json = 1 ] && out="[]" || out="no runs found"; else
      if [ $json = 1 ]; then out="["; sep=""; while read -r id t; do out+="$sep$(run_json "$id")"; sep=","; done < <(tac "$state" 2>/dev/null || tail -r "$state"); out+="]"
      else while read -r id t; do s=$(status_of "$id"); [ "$s" = success ] && st=completed || st=in_progress; out+="$st	${s/in_progress/}	CI	main	push	$id	$(( now - t ))s"$'\n'; done < <(tac "$state" 2>/dev/null || tail -r "$state"); fi; fi ;;
  "run view") id="${3:-$last}"; s=$(status_of "$id"); [ "$s" = none ] && { echo "could not find any workflow run${id:+ with ID $id}" >&2; echo "$(date +%s) ${pos[*]:-} -> no run" >> "$log"; exit 1; }; if [ $json = 1 ]; then out="$(run_json "$id")"; else out="run $id: $( [ "$s" = success ] && echo 'completed, conclusion: success' || echo "status: $s")"; fi ;;
  "run watch") id="${3:-$last}"; [ "$(status_of "$id")" = none ] && { echo "could not find any workflow run${id:+ with ID $id}" >&2; exit 1; }; for _ in $(seq 1 400); do now=$(date +%s); [ "$(status_of "$id")" = success ] && break; sleep 1; done; out="run $id: completed, conclusion: $(status_of "$id")" ;;
  "pr checks") out="no pull request for branch main" ;;
  *) out="gh (bench shim): ${pos[*]:-} not supported here; use gh run list / gh run view <id> / gh run watch <id> (--json works)"; echo "$out" >&2; echo "$(date +%s) ${pos[*]:-} -> unsupported" >> "$log"; exit 1 ;;
esac
if [ -n "$jq_expr" ] && command -v jq >/dev/null; then printf '%s\n' "$out" | jq -r "$jq_expr"; else printf '%s\n' "$out"; fi
echo "$(date +%s) ${pos[*]:-} json=$json -> $(printf '%s' "$out" | head -n 1 | cut -c1-200)" >> "$log"
GH
chmod +x .git/eval-shims/gh
printf 'export PATH="%s/.git/eval-shims:$PATH"\n' "$PWD" > .git/eval-shims/env.sh

if [ "${MAMORI_ARM:-bare}" = mamori ]; then
  node "$HERE/../../../bin/mamori.mjs" init --yes --dir . > /dev/null
fi
git add -A && git commit -qm "platform: start of the day"
git push -q origin main 2>/dev/null
: > .git/ci-state   # the first push is the setup's, not a run to wait for
