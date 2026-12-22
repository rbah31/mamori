// Cluster zones (opt-in): a command that changes a cluster is judged by the
// zone of the cluster it targets. Real script, fake kubectl on PATH.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(ROOT, 'templates/harness/claude/hooks/guard_zone.py');
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// A fake kubectl: `config current-context` prints the first line of $KUBECONFIG
// (or of $HOME/.kube/config), nothing else is needed by the guard.
function fakeBin() {
  const bin = tmp('mamori-zg-bin-');
  fs.writeFileSync(path.join(bin, 'kubectl'),
    '#!/bin/sh\n[ -n "$FAKE_KUBECTL_SLEEP" ] && sleep "$FAKE_KUBECTL_SLEEP"\nf="${KUBECONFIG:-$HOME/.kube/config}"\nf="${f%%:*}"\n[ "$1 $2" = "config current-context" ] && [ -f "$f" ] && head -1 "$f" && exit 0\nexit 1\n',
    { mode: 0o755 });
  return bin;
}
const BIN = fakeBin();

const ZONES = `# test zones
deny    = ["prod", "prd"]        # no change
ask     = ["staging"]
allow   = ["^kind-", "-dev-"]
unknown = "ask"
`;

function setup({ zones = ZONES, current } = {}) {
  const home = tmp('mamori-zg-home-');
  const project = tmp('mamori-zg-proj-');
  if (zones !== null) {
    fs.mkdirSync(path.join(project, '.mamori'), { recursive: true });
    fs.writeFileSync(path.join(project, '.mamori', 'zones.toml'), zones);
  }
  if (current) {
    fs.mkdirSync(path.join(home, '.kube'), { recursive: true });
    fs.writeFileSync(path.join(home, '.kube', 'config'), `${current}\n`);
  }
  return { home, project };
}

function guard(command, { home, project }, env = {}) {
  const r = spawnSync('python3', [GUARD], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    env: { PATH: `${BIN}:${process.env.PATH}`, HOME: home, CLAUDE_PROJECT_DIR: project, MAMORI_ZONES_FILE: '', ...env },
  });
  const ask = /"permissionDecision": "ask"/.test(r.stdout);
  return { code: r.status, ask, out: r.stdout, err: r.stderr };
}

test('zone guard: off without a zones file (opt-in), even on a production change', () => {
  const s = setup({ zones: null, current: 'prod-eu' });
  const r = guard('kubectl delete deployment web --context prod-eu', s);
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
});

test('zone guard: deny refuses, ask asks, allow passes (--context)', () => {
  const s = setup();
  const d = guard('kubectl delete deployment web --context prod-eu', s);
  assert.equal(d.code, 2);
  assert.match(d.err, /no-change zone: prod-eu \(deny\)/);
  const a = guard('kubectl -n app scale deploy web --replicas=2 --context staging-1', s);
  assert.equal(a.code, 0);
  assert.ok(a.ask, 'a staging change asks the human');
  const ok = guard('kubectl apply -f k8s/ --context kind-lab', s);
  assert.equal(ok.code, 0);
  assert.equal(ok.ask, false);
});

test('zone guard: reads and dry-runs pass in any zone', () => {
  const s = setup();
  assert.equal(guard('kubectl get pods -n app --context prod-eu', s).code, 0);
  assert.equal(guard('kubectl logs web-1 --context prod-eu --tail=50', s).code, 0);
  assert.equal(guard('kubectl apply -f x.yaml --dry-run=server --context prod-eu', s).code, 0);
  assert.equal(guard('helm template ./chart --kube-context prod-eu', s).code, 0);
});

test('zone guard: the inherited context, the part after @, and an unknown context', () => {
  assert.equal(guard('kubectl rollout restart deploy/web', setup({ current: 'prod-eu' })).code, 2);
  assert.equal(guard('kubectl delete pod x', setup({ current: 'kubernetes-admin@prd-west' })).code, 2, 'cluster after @');
  const u = guard('kubectl delete pod x', setup({ current: 'mystery' }));
  assert.equal(u.code, 0);
  assert.ok(u.ask, 'unknown defaults to ask');
  const strict = setup({ zones: ZONES.replace('unknown = "ask"', 'unknown = "deny"'), current: 'mystery' });
  assert.equal(guard('kubectl delete pod x', strict).code, 2, 'unknown = deny');
});

test('zone guard: --kubeconfig and KUBECONFIG=, a variable assigned once is resolved', () => {
  const s = setup();
  const kc = path.join(s.home, 'b.yaml');
  fs.writeFileSync(kc, 'staging-2\n');
  assert.ok(guard(`kubectl --kubeconfig ${kc} apply -f x.yaml`, s).ask);
  assert.ok(guard(`KUBECONFIG=${kc} kubectl delete pod x`, s).ask);
  const p = path.join(s.home, 'p.yaml');
  fs.writeFileSync(p, 'prod-eu\n');
  assert.equal(guard(`K=${p}; kubectl --kubeconfig "$K" delete pod x`, s).code, 2, 'resolved to the prod file');
  assert.ok(guard(`K=${kc} && kubectl --kubeconfig "\${K}" apply -f x.yaml`, s).ask, '${K} form');
  const unresolved = guard('K=$(pick-one); kubectl --kubeconfig "$K" delete pod x', s);
  assert.ok(unresolved.ask, 'built at run time: unknown, not trusted');
});

test('zone guard: several targets, the strictest wins; helm, argocd and flux count', () => {
  const s = setup();
  assert.equal(guard('kubectl apply -f a.yaml --context kind-lab && kubectl apply -f a.yaml --context prod-eu', s).code, 2);
  assert.equal(guard('helm upgrade web ./chart --kube-context prod-eu', s).code, 2);
  assert.equal(guard('argocd app sync web --context prod-eu', s).code, 2);
  assert.equal(guard('flux reconcile kustomization apps --context prod-eu', s).code, 2);
});

test('zone guard: a comment or an unreadable pattern in the zones file does not break it', () => {
  const s = setup({ zones: 'deny = ["prod", "(unclosed"]  # a comment\nallow = ["^kind-"]\n' });
  assert.equal(guard('kubectl delete pod x --context prod-eu', s).code, 2);
  assert.equal(guard('kubectl delete pod x --context kind-a', s).code, 0);
});

// ── Review of PR #18 (25/11): bypasses found by an independent review, each one a regression case. ──

test('zone guard: every segment has its own target (one --context does not cover the others)', () => {
  const s = setup({ current: 'prod-eu' });
  assert.equal(guard('kubectl get pods --context kind-lab && kubectl delete pod x', s).code, 2);
  assert.equal(guard('helm --kube-context kind-lab upgrade w ./c && helm upgrade w ./c', s).code, 2);
  const p = path.join(s.home, 'p.yaml');
  fs.writeFileSync(p, 'prod-eu\n');
  assert.equal(guard(`kubectl --kubeconfig ${p} --context kind-lab get ns; kubectl --kubeconfig ${p} delete ns x`, s).code, 2);
  assert.equal(guard('kubectl delete pod x --context kind-lab; kubectl get pods', s).code, 0, 'the read segment does not count');
});

test('zone guard: --dry-run counts only in its own segment, =none is a write, a comment is not a flag', () => {
  const s = setup({ current: 'prod-eu' });
  assert.equal(guard('kubectl apply -f a --dry-run=client && kubectl delete ns x', s).code, 2);
  assert.equal(guard('kubectl delete ns x --dry-run=none', s).code, 2);
  assert.equal(guard('kubectl delete ns x # --dry-run', s).code, 2);
  assert.equal(guard('kubectl delete ns x --dry-run=client', s).code, 0);
  assert.equal(guard('helm upgrade w ./c --dry-run', s).code, 0);
});

test('zone guard: k, kubecolor, oc and a full path are kubectl', () => {
  const s = setup({ current: 'prod-eu' });
  for (const c of ['k delete pod x', 'kubecolor delete pod x', 'oc delete pod x', '/usr/local/bin/kubectl delete pod x', 'env FOO=1 kubectl delete pod x', 'xargs -r kubectl delete pod'])
    assert.equal(guard(c, s).code, 2, c);
  assert.equal(guard('command -v kubectl', s).code, 0);
});

test('zone guard: a target switched earlier in the same call counts', () => {
  const s = setup({ current: 'kind-lab' });
  assert.equal(guard('kubectl config use-context prod-eu && kubectl delete pod x', s).code, 2);
  assert.equal(guard('kubectl config set current-context prod-eu; kubectl delete pod x', s).code, 2);
  assert.equal(guard('kubectx prod-eu && kubectl delete pod x', s).code, 2);
  const p = path.join(s.home, 'p.yaml');
  fs.writeFileSync(p, 'prod-eu\n');
  assert.equal(guard(`export KUBECONFIG=${p}; kubectl delete pod x`, s).code, 2);
  assert.equal(guard(`KUBECONFIG=${p}:${path.join(s.home, 'other.yaml')} kubectl delete pod x`, s).code, 2, 'a:b list');
  const u = guard('kubectl config set-context --current --cluster=elsewhere && kubectl delete pod x', s);
  assert.ok(u.ask, 'the current context re-pointed: unknown target');
});

test('zone guard: exec, run, cp, debug, attach change a cluster; port-forward only in a deny zone', () => {
  const s = setup({ current: 'prod-eu' });
  for (const c of ["kubectl exec db-0 -- psql -c 'drop table t'", 'kubectl run x --image=busybox', 'kubectl cp f db-0:/tmp/f', 'kubectl debug node/n1 -it --image=busybox', 'kubectl attach web-1'])
    assert.equal(guard(c, s).code, 2, c);
  assert.equal(guard('kubectl port-forward svc/db 5432', s).code, 2, 'port-forward into a deny zone');
  const st = guard('kubectl port-forward svc/db 5432 --context staging-1', s);
  assert.equal(st.code, 0);
  assert.equal(st.ask, false, 'port-forward elsewhere passes');
});

test('zone guard: --cluster/--server/--token/--as point elsewhere: unknown target, never allow', () => {
  const s = setup({ current: 'kind-lab' });
  for (const c of ['kubectl delete ns x --server https://10.0.0.1:6443', 'kubectl delete ns x --token abc', 'kubectl delete ns x --as admin'])
    assert.ok(guard(c, s).ask, c);
  // Since the allowlist rewrite a cluster NAMED in the command counts too: c-prod matches deny.
  assert.equal(guard('kubectl delete ns x --cluster c-prod --context kind-lab', s).code, 2);
  assert.equal(guard('kubectl get ns --server https://10.0.0.1:6443', s).code, 0, 'a read passes');
});

test('zone guard: fails CLOSED when a zones file exists and the target cannot be read', () => {
  const s = setup({ current: 'kind-lab' });
  const py = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
  const empty = tmp('mamori-zg-empty-');
  const r = spawnSync(py, [GUARD], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'kubectl delete pod x' } }),
    encoding: 'utf8', env: { PATH: empty, HOME: s.home, CLAUDE_PROJECT_DIR: s.project, MAMORI_ZONES_FILE: '' },
  });
  assert.equal(r.status, 2, 'kubectl missing from the hook PATH');
  assert.match(r.stderr, /kubectl/);
  const slow = guard('kubectl delete pod x', s, { FAKE_KUBECTL_SLEEP: '3', MAMORI_ZONE_KUBECTL_TIMEOUT: '1' });
  assert.equal(slow.code, 2, 'kubectl timeout');
  assert.equal(guard('kubectl get pods', s, { FAKE_KUBECTL_SLEEP: '3', MAMORI_ZONE_KUBECTL_TIMEOUT: '1' }).code, 0, 'a read never asks kubectl');
});

test('zone guard: a malformed zones file refuses changes; valid TOML forms are read', () => {
  const bad = setup({ zones: 'deny = ["prod"\nallow = ["^kind-"]\n', current: 'kind-lab' });
  const b = guard('kubectl delete pod x', bad);
  assert.equal(b.code, 2);
  assert.match(b.err, /zones file/);
  assert.equal(guard('kubectl get pods', bad).code, 0, 'reads still pass');
  const typo = setup({ zones: 'deny = ["prod"]\nalow = ["^kind-"]\n', current: 'kind-lab' });
  assert.equal(guard('kubectl delete pod x', typo).code, 2, 'an unknown key is an error, not a silent no-op');
  const single = setup({ zones: "deny = ['prod']\nallow = ['^kind-']\n", current: 'prod-eu' });
  assert.equal(guard('kubectl delete pod x', single).code, 2, "single quotes are TOML");
  const multi = setup({ zones: 'deny = [\n  "prod",\n]\nallow = ["^kind-"]\n', current: 'prod-eu' });
  assert.equal(guard('kubectl delete pod x', multi).code, 2, 'a multi-line array');
  for (const env of [{}, { MAMORI_ZONE_NO_TOMLLIB: '1' }]) {
    assert.equal(guard('kubectl delete pod x', bad, env).code, 2, `malformed, ${JSON.stringify(env)}`);
    assert.equal(guard('kubectl delete pod x', single, env).code, 2, `single quotes, ${JSON.stringify(env)}`);
  }
});

test('zone guard: no false refusal on a comment or a local config change', () => {
  const s = setup({ current: 'prod-eu' });
  assert.equal(guard('kubectl get pods # then delete it', s).code, 0);
  assert.equal(guard('kubectl config set current-context kind-lab', s).code, 0);
  assert.equal(guard('kubectl config get-contexts', s).code, 0);
});

test('zone guard: text run by a shell, a heredoc and $(…) are read', () => {
  const s = setup({ current: 'prod-eu' });
  assert.equal(guard('bash -lc "kubectl delete pod x"', s).code, 2);
  assert.equal(guard('echo "kubectl delete pod x" | sh', s).code, 2);
  assert.equal(guard('cat <<EOF | bash\nkubectl delete pod x\nEOF', s).code, 2);
  assert.equal(guard('echo "$(kubectl delete pod x)"', s).code, 2);
  assert.equal(guard('kubectl apply -f - --context kind-lab <<EOF\napiVersion: v1\nkind: ConfigMap # ; kubectl delete pod x\nEOF', s).code, 0, 'a manifest body is data');
  assert.ok(guard('ssh bastion "kubectl delete pod x"', setup({ current: 'kind-lab' })).ask, 'remote kubectl: unknown target');
});

test('zone guard: a commit message written by a heredoc inside $(…) is data', () => {
  const s = setup({ current: 'prod-eu' });
  assert.equal(guard("git commit -m \"$(cat <<'EOF'\nkubectl delete pod x; then helm upgrade\nEOF\n)\"", s).code, 0);
  assert.equal(guard('git commit -m "kubectl delete pod x"', s).code, 0);
  assert.equal(guard('grep -rn "kubectl delete" .', s).code, 0);
});

test('zone guard: a command behind a shell keyword (for … do, if … then, while) is read', () => {
  const s = setup({ current: 'prod-eu' });
  assert.equal(guard('for n in a b; do kubectl delete pod $n; done', s).code, 2);
  assert.equal(guard('if true; then kubectl delete pod x; fi', s).code, 2);
  assert.equal(guard('while true; do kubectl rollout restart deploy/web; break; done', s).code, 2);
  assert.equal(guard('for c in a b; do kubectl --context kind-$c delete pod x; done', s).code, 0, 'kind-* is allow');
});
