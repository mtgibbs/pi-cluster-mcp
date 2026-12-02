#!/usr/bin/env bash
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
ROOT="$(pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Date fixtures check that timestamps survive as the same instant (compared as ISO strings).
# Runs the real get_job_logs handler; only the three Kubernetes API calls it makes are stubbed
# (on the client classes' prototypes), so the handler's own mapping code is what is tested.
cat > "$TMP/check.ts" <<TS
import * as k8s from '$ROOT/node_modules/@kubernetes/client-node';
import { tools } from '$ROOT/src/tools/index.js';

const jobs: Record<string, any> = {
  'import-resolver-29889210': {
    metadata: { name: 'import-resolver-29889210', creationTimestamp: new Date('2026-11-17T08:00:00Z'), ownerReferences: [{ kind: 'Other', name: 'x' }, { kind: 'CronJob', name: 'import-resolver' }] },
    spec: { ttlSecondsAfterFinished: 86400 },
    status: { failed: 3, startTime: new Date('2026-11-17T08:00:05Z'), conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit', lastProbeTime: 'ignored' }] },
  },
  'import-resolver-29936910': {
    metadata: { name: 'import-resolver-29936910', creationTimestamp: '2026-12-01T08:00:00Z' },
    spec: {},
    status: { succeeded: 1, startTime: '2026-12-01T08:00:02Z', completionTime: '2026-12-01T08:00:30Z', conditions: [{ type: 'Complete', status: 'True' }] },
  },
  'mixed-job': { metadata: { name: 'mixed-job', creationTimestamp: '2026-12-01T09:00:00Z' }, spec: {}, status: { succeeded: 1, failed: 1 } },
  'cleaned-ok': { metadata: { name: 'cleaned-ok', creationTimestamp: '2026-12-01T10:00:00Z' }, spec: { ttlSecondsAfterFinished: 60 }, status: { succeeded: 2, completionTime: '2026-12-01T10:01:00Z' } },
  'fresh-job': { metadata: { name: 'fresh-job', creationTimestamp: '2026-12-01T11:00:00Z' }, spec: {}, status: { active: 1 } },
};
const podsByJob: Record<string, any[]> = {
  'import-resolver-29936910': [{ metadata: { name: 'import-resolver-29936910-79khg' }, status: { phase: 'Succeeded' } }],
  'mixed-job': [{ metadata: { name: 'mixed-job-a' }, status: { phase: 'Failed' } }, { metadata: { name: 'mixed-job-b' }, status: { phase: 'Succeeded' } }],
};
const logs: Record<string, string> = { 'import-resolver-29936910-79khg': '...done.', 'mixed-job-b': 'fine' };

const listArgs: unknown[][] = [];
const logArgs: unknown[][] = [];
(k8s.BatchV1Api.prototype as any).readNamespacedJob = async (name: string) => {
  if (name === 'gone-job') throw new k8s.HttpError({ statusCode: 404 } as any, { message: 'jobs.batch "gone-job" not found' }, 404);
  if (name === 'broken-job') throw new k8s.HttpError({ statusCode: 500 } as any, { message: 'internal boom' }, 500);
  return { body: jobs[name] };
};
(k8s.CoreV1Api.prototype as any).listNamespacedPod = async (...a: unknown[]) => {
  listArgs.push(a);
  const sel = String(a[5]).replace('job-name=', '');
  return { body: { items: podsByJob[sel] ?? [] } };
};
(k8s.CoreV1Api.prototype as any).readNamespacedPodLog = async (...a: unknown[]) => {
  logArgs.push(a);
  if (a[0] === 'mixed-job-a') throw new Error('boom');
  return { body: logs[String(a[0])] };
};

const canon = (v: any): any => v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.map(canon)
  : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => [k, canon(v[k])])) : v;
const j = (a: unknown) => JSON.stringify(canon(a));
let bad = 0;
function check(label: string, got: unknown, want: unknown) {
  if (j(got) === j(want)) console.log('PASS: ' + label);
  else { bad++; console.log('FAIL: ' + label + '\n  got  ' + j(got) + '\n  want ' + j(want)); }
}

async function main() {
  const tool = tools.find((t) => t.name === 'get_job_logs');
  if (!tool) throw new Error('get_job_logs not registered');
  const call = (job: string) => tool.handler({ namespace: 'media', job }) as Promise<any>;

  let out = await call('import-resolver-29889210');
  check('failed Job with deleted pods: jobExists, jobStatus, podsDeleted', out, {
    namespace: 'media', job: 'import-resolver-29889210', jobExists: true, podCount: 0, pods: [], podsDeleted: true,
    jobStatus: {
      name: 'import-resolver-29889210', creationTimestamp: '2026-11-17T08:00:00Z', succeeded: 0, failed: 3,
      startTime: '2026-11-17T08:00:05Z',
      conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit' }],
      ttlSecondsAfterFinished: 86400, ownerCronJob: 'import-resolver',
    },
  });
  check('failed Job: completionTime key is absent when unset', out.jobStatus !== undefined && !('completionTime' in out.jobStatus), true);

  listArgs.length = 0; logArgs.length = 0;
  out = await call('import-resolver-29936910');
  check('Job with a pod: pods output unchanged, no podsDeleted', out, {
    namespace: 'media', job: 'import-resolver-29936910', jobExists: true, podCount: 1,
    pods: [{ pod: 'import-resolver-29936910-79khg', phase: 'Succeeded', logs: '...done.' }],
    jobStatus: {
      name: 'import-resolver-29936910', creationTimestamp: '2026-12-01T08:00:00Z', succeeded: 1, failed: 0,
      startTime: '2026-12-01T08:00:02Z', completionTime: '2026-12-01T08:00:30Z',
      conditions: [{ type: 'Complete', status: 'True' }], ttlSecondsAfterFinished: null, ownerCronJob: null,
    },
  });
  check('Job with a pod: no podsDeleted key', 'podsDeleted' in out, false);
  check('pod list uses the job-name selector, log read uses lines=100', [listArgs.map((a) => [a[0], a[5]]), logArgs.map((a) => [a[0], a[1], a[9]])],
    [[['media', 'job-name=import-resolver-29936910']], [['import-resolver-29936910-79khg', 'media', 100]]]);

  out = await call('mixed-job');
  check('two pods, one log read throws: order and error text unchanged, no podsDeleted', [out.podCount, out.pods, 'podsDeleted' in out], [
    2, [{ pod: 'mixed-job-a', phase: 'Failed', logs: '(error: boom)' }, { pod: 'mixed-job-b', phase: 'Succeeded', logs: 'fine' }], false,
  ]);

  out = await call('cleaned-ok');
  check('succeeded Job with no pods: podsDeleted true, succeeded count reported', [out.podCount, out.pods, out.jobExists, out.podsDeleted, out.jobStatus.succeeded, out.jobStatus.failed, out.jobStatus.ttlSecondsAfterFinished],
    [0, [], true, true, 2, 0, 60]);

  out = await call('fresh-job');
  check('Job with no succeeded/failed and no pods: exact response, no podsDeleted', out, {
    namespace: 'media', job: 'fresh-job', jobExists: true, podCount: 0, pods: [],
    jobStatus: { name: 'fresh-job', creationTimestamp: '2026-12-01T11:00:00Z', succeeded: 0, failed: 0, conditions: [], ttlSecondsAfterFinished: null, ownerCronJob: null },
  });
  check('fresh Job: no podsDeleted key', 'podsDeleted' in out, false);

  out = await call('gone-job');
  check('404 on the Job read -> NOT_FOUND, exact shape', out, { error: true, code: 'NOT_FOUND', message: 'Job media/gone-job not found' });
  check('404: no podCount key', 'podCount' in out, false);

  out = await call('broken-job');
  check('500 on the Job read -> K8S_ERROR, not NOT_FOUND', [out.error, out.code], [true, 'K8S_ERROR']);

  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.log('FAIL: handler threw: ' + String(e)); process.exit(1); });
TS

fails=0
npx tsx "$TMP/check.ts" || fails=$((fails+1))

if npx vitest run src/__tests__/job-logs.test.ts; then echo "PASS: src/__tests__/job-logs.test.ts passes"; else echo "FAIL: src/__tests__/job-logs.test.ts missing or failing"; fails=$((fails+1)); fi

if [ "$fails" -ne 0 ]; then echo "verify: FAILED"; exit 1; fi
echo "verify: all checks passed"
