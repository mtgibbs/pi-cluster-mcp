#!/usr/bin/env bash
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
ROOT="$(pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Runs the real describe_resource and get_pod_logs handlers; only the three Kubernetes API calls
# they make are stubbed on the client class prototype.
cat > "$TMP/check.ts" <<TS
import * as k8s from '$ROOT/node_modules/@kubernetes/client-node';
import { tools } from '$ROOT/src/tools/index.js';

const podsByNs: Record<string, string[]> = {
  monitoring: ['kube-prometheus-operator-7c9d-x1', 'kube-prometheus-kube-state-metrics-bd86b986b-b6lsg', 'grafana-1'],
  immich: ['immich-server-78fd555df4-82rsz', 'immich-server-5c9d-aaaaa', 'immich-machine-learning-x'],
  web: ['web-abc', 'web'],
};
const reads: string[] = [];
const logReads: string[] = [];
const notFound = (n: string) => new Error('pods "' + n + '" not found');
(k8s.CoreV1Api.prototype as any).listNamespacedPod = async (ns: string) => ({ body: { items: (podsByNs[ns] ?? []).map((name) => ({ metadata: { name, namespace: ns } })) } });
(k8s.CoreV1Api.prototype as any).readNamespacedPod = async (name: string, ns: string) => {
  reads.push(name);
  if (!(podsByNs[ns] ?? []).includes(name)) throw notFound(name);
  return { body: { metadata: { name, namespace: ns }, status: { phase: 'Running' }, spec: { containers: [] } } };
};
(k8s.CoreV1Api.prototype as any).readNamespacedPodLog = async (name: string, ns: string) => {
  logReads.push(name);
  if (name !== 'ghost' && !(podsByNs[ns] ?? []).includes(name)) throw notFound(name);
  return { body: 'line one\n' };
};

const j = (a: unknown) => JSON.stringify(a);
let bad = 0;
function check(label: string, got: unknown, want: unknown) {
  if (j(got) === j(want)) console.log('PASS: ' + label);
  else { bad++; console.log('FAIL: ' + label + '\n  got  ' + j(got) + '\n  want ' + j(want)); }
}
const tool = (n: string) => { const t = tools.find((x) => x.name === n); if (!t) throw new Error(n + ' not registered'); return t; };
const describe = (namespace: string, name: string) => tool('describe_resource').handler({ kind: 'pod', namespace, name }) as Promise<any>;
const logs = (namespace: string, pod: string) => tool('get_pod_logs').handler({ namespace, pod }) as Promise<any>;
const pick = (o: any, keys: string[]) => Object.fromEntries(keys.map((k) => [k, o[k]]));

async function main() {
  let out = await describe('monitoring', 'kube-prometheus-kube-state-metrics');
  check('describe pod by prefix returns the matching pod', [out.error, out.name, reads], [undefined, 'kube-prometheus-kube-state-metrics-bd86b986b-b6lsg', ['kube-prometheus-kube-state-metrics-bd86b986b-b6lsg']]);

  reads.length = 0;
  out = await describe('immich', 'immich-server');
  check('describe pod by multi-match prefix reads the first listed pod (not alphabetical, not error)', [out.error, out.name, reads], [undefined, 'immich-server-78fd555df4-82rsz', ['immich-server-78fd555df4-82rsz']]);

  reads.length = 0;
  out = await describe('immich', 'server-78fd');
  check('describe pod with mid-name (non-prefix) input does not match: K8S_ERROR, read as given', [out, reads], [{ error: true, code: 'K8S_ERROR', message: 'pods "server-78fd" not found' }, ['server-78fd']]);

  reads.length = 0;
  out = await describe('web', 'web');
  check('describe pod prefers the exact name over a longer sibling', [out.name, reads], ['web', ['web']]);

  reads.length = 0;
  out = await describe('monitoring', 'nope');
  check('describe pod with no match keeps the k8s error', out, { error: true, code: 'K8S_ERROR', message: 'pods "nope" not found' });

  out = await logs('immich', 'immich-server');
  check('logs by prefix: matchedPod and matches=2, first listed pod read', [out.error, out.pod, out.matchedPod, out.matches, logReads], [undefined, 'immich-server-78fd555df4-82rsz', 'immich-server-78fd555df4-82rsz', 2, ['immich-server-78fd555df4-82rsz']]);

  logReads.length = 0;
  out = await logs('immich', 'immich-server-');
  check('logs by non-DNS prefix: matchedPod and matches=2', [out.error, out.matchedPod, out.matches], [undefined, 'immich-server-78fd555df4-82rsz', 2]);

  out = await logs('immich', 'immich-machine-learning-x');
  check('logs by exact name: matches=1', [out.error, out.matchedPod, out.matches], [undefined, 'immich-machine-learning-x', 1]);

  out = await logs('web', 'web');
  check('logs exact name wins over longer sibling: matches=1', [out.error, out.matchedPod, out.matches], [undefined, 'web', 1]);

  out = await logs('immich', 'immich-server-5c9d-aaaaa');
  check('existing fields unchanged', pick(out, ['namespace', 'pod', 'lineCount', 'truncated', 'logs']), { namespace: 'immich', pod: 'immich-server-5c9d-aaaaa', lineCount: 1, truncated: false, logs: 'line one\n' });

  out = await logs('immich', 'ghost');
  check('logs input matching no listed pod but readable: matchedPod as given, matches=0', [out.error, out.pod, out.matchedPod, out.matches], [undefined, 'ghost', 'ghost', 0]);

  logReads.length = 0;
  out = await logs('immich', 'zzz');
  check('logs unmatched DNS input: read attempted as given, K8S_ERROR', [out, logReads], [{ error: true, code: 'K8S_ERROR', message: 'pods "zzz" not found' }, ['zzz']]);

  logReads.length = 0;
  out = await logs('immich', 'server-78fd');
  check('logs mid-name (non-prefix) input does not match: read as given, K8S_ERROR', [out, logReads], [{ error: true, code: 'K8S_ERROR', message: 'pods "server-78fd" not found' }, ['server-78fd']]);

  logReads.length = 0;
  out = await logs('immich', 'zzz-');
  check('logs unmatched non-DNS input: NOT_FOUND, no read', [out, logReads], [{ error: true, code: 'NOT_FOUND', message: "Pod matching 'zzz-' in namespace 'immich' not found" }, []]);

  process.exit(bad === 0 ? 0 : 1);
}
main().catch((e) => { console.log('FAIL: threw ' + (e && e.stack || e)); process.exit(1); });
TS

rc=0
npx tsx "$TMP/check.ts" || rc=1

exit $rc
