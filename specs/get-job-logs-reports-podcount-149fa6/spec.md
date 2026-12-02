# Spec: get_job_logs says whether the Job exists and whether its pods were deleted

## 1. Why · [R]
`get_job_logs` only lists pods by label `job-name=<job>`. When a Job's pods were cleaned up, or the Job never existed, both come back as `{"podCount":0,"pods":[]}`. For a `KubeJobFailed` alert the Job object still exists (kube-state-metrics only emits `kube_job_failed` for an existing Job), so triage reads "no such job" and loses the exit code and stderr it was looking for. The tool must look the Job up and say what it found.

## 2. Outcomes · [R]
1. When the Job exists, the response gains `jobExists: true` and `jobStatus` (fields in §3). `namespace`, `job` (still the name string), `podCount` and `pods` are unchanged, including each pod's `{pod, phase, logs}` shape and the pod-log call arguments.
2. When the Job exists, `podCount` is 0 and the Job has `status.succeeded > 0` or `status.failed > 0`, the response also has `podsDeleted: true`. In every other case `podsDeleted` is absent (pods present; or a Job with no succeeded/failed count yet, whose pods may simply not exist yet).
3. When the Job does not exist (Kubernetes 404 on the Job read), the tool returns the existing `notFoundError` shape: `{error: true, code: "NOT_FOUND", message: "Job <namespace>/<job> not found"}`. It does not return `podCount`.
4. Any other failure reading the Job (non-404) returns `k8sError(...)` (`code: "K8S_ERROR"`), never `NOT_FOUND`.

## 3. Entities · [E]
`jobStatus` (built from the `V1Job` returned by `readNamespacedJob`; timestamps are copied as the client returns them: a `Date` from the real client, a string if the fixture is a string. `verify.sh` converts `Date` values with `toISOString()` before comparing, so a `Date` fixture `2026-11-17T08:00:00Z` is expected as `2026-11-17T08:00:00.000Z`, and a string fixture as the same string):
- `name`: `metadata.name`
- `creationTimestamp`: `metadata.creationTimestamp`
- `succeeded`: `status.succeeded ?? 0`
- `failed`: `status.failed ?? 0`
- `startTime`: `status.startTime` (key absent when unset)
- `completionTime`: `status.completionTime` (key absent when unset)
- `conditions`: `status.conditions ?? []`, each mapped to `{type, status, reason, message}` (unset keys absent). This carries the failure condition/reason (e.g. `Failed` / `BackoffLimitExceeded`).
- `ttlSecondsAfterFinished`: `spec.ttlSecondsAfterFinished ?? null` (TTL cleanup applies when non-null)
- `ownerCronJob`: name of the `metadata.ownerReferences` entry with `kind === "CronJob"`, else `null` (CronJob history-limit cleanup applies when non-null)

Top-level additions: `jobExists: true`, `jobStatus`, `podsDeleted?: true`.

## 4. Approach · [A]
In `getJobLogs` (`src/tools/backups.ts`), before listing pods call `kc.makeApiClient(k8s.BatchV1Api).readNamespacedJob(jobName, namespace)` (same pattern as `get_cronjob_details`). A 404 (`err.statusCode === 404` or `err.response?.statusCode === 404`) returns `notFoundError(`Job ${namespace}/${jobName}`)`; other errors fall to the existing `k8sError` catch. Then list pods and read logs exactly as today, and add the new fields. Rejected: a `note` string (a boolean field is enough and testable exactly); reading the owning CronJob for `successfulJobsHistoryLimit` (extra API call, not asked for); changing `get_pod_logs` (out of scope); a `detail` parameter (not asked for).

## 5. Scope · [S]
In scope: `src/tools/backups.ts` (`getJobLogs` only); new `src/__tests__/job-logs.test.ts`.
Out of scope: `get_pod_logs`, other tools, tool registration/roles/auth, `k8s/` (RBAC already grants `get`/`list` on `jobs`), `package.json`, CI, docs.

## 6. Prior facts · [S]
- `getJobLogs` today lists pods with `api.listNamespacedPod(namespace, undefined, undefined, undefined, undefined, 'job-name=<job>')`, reads each pod's log with `readNamespacedPodLog(..., lines)` (10th argument), and returns `{namespace, job, podCount, pods}`. A log read failure becomes `logs: "(error: <msg>)"`.
- `src/utils/errors.ts` has `notFoundError(resource)` → `NOT_FOUND`, `"<resource> not found"`.
- `get_cronjob_details` already reads through `getKubeConfig().makeApiClient(k8s.BatchV1Api)`.
- `CLAUDE.md`: tools must be read-only here (`readOnly: true` stays); a stated conclusion must be correct, which is why `podsDeleted` is not set for a Job that has no succeeded/failed count yet.

## 7. Norms · [N]
Keep the DNS-1123 input validation as is. Errors via `src/utils/errors.ts` helpers. Tests with vitest, mocking the Kubernetes client, in the style of `src/__tests__/tailscale.test.ts`.

## 8. Safeguards · [S]
- Existing fields and pod output must not change for a Job whose pods exist.
- A 404 must not be reported as a generic error, and a non-404 error must not be reported as "not found".
- `podsDeleted` must not be set when pods are present, nor for a Job that has neither succeeded nor failed pods yet.
- No write calls; no secret values in output (only the listed Job fields are copied; no env/spec template).

## 9. Tasks · [O]
Mirrors `tasks.txt` (T1 Job read + `jobExists`/`jobStatus`/not-found; T2 `podsDeleted`; T3 tests).

## 10. Acceptance criteria (EARS) · [O]
- When the Job exists and has pods, the system shall return `jobExists: true`, the full `jobStatus`, and the unchanged `namespace`/`job`/`podCount`/`pods`, with no `podsDeleted` key.
- When the Job exists with `failed > 0`, has no pods, the system shall return `podCount: 0`, `pods: []`, `jobExists: true`, `podsDeleted: true` and a `jobStatus` showing the failed count and the `Failed` condition reason.
- When the Job exists with `succeeded > 0` and no pods, the system shall return `podsDeleted: true`.
- When the Job exists with neither succeeded nor failed and no pods, the system shall return `podCount: 0` and no `podsDeleted`.
- If the Job read fails with 404, then the system shall return `{error: true, code: "NOT_FOUND", message: "Job <ns>/<job> not found"}`.
- If the Job read fails with any other error, then the system shall return code `K8S_ERROR`.

## 11. Verification
The factory already runs `npm ci`, lint, typecheck, the full `npm test` and build before `verify.sh`. `verify.sh` runs the real `get_job_logs` handler through the tool registry with `BatchV1Api.readNamespacedJob`, `CoreV1Api.listNamespacedPod` and `readNamespacedPodLog` stubbed on the prototypes, and compares whole objects (keys sorted, so key order is irrelevant):
1. Failed Job (with `Date` objects for creationTimestamp/startTime; `failed: 3`, `succeeded: 0`, `ttlSecondsAfterFinished: 86400`, CronJob owner `import-resolver`, `Failed`/`BackoffLimitExceeded` condition, no `completionTime`), no pods → exactly `{namespace, job, jobExists: true, jobStatus: {...}, podCount: 0, pods: [], podsDeleted: true}`.
2. Succeeded Job (`succeeded: 1`, `completionTime` set, no TTL, no owner → `null`s) with one pod → exactly `{namespace, job, jobExists: true, jobStatus, podCount: 1, pods: [{pod, phase: "Succeeded", logs: "...done."}]}`; the pod list call got selector `job-name=<job>` as its 6th argument (index 5) and the log call got `lines` = 100.
3. Job with two pods (Failed pod whose log read throws, Succeeded pod) → `podCount: 2`, pods in listed order, the throwing one has `logs: "(error: boom)"`, no `podsDeleted`.
4. Succeeded Job (`succeeded: 2`), no pods → `podsDeleted: true`, `jobStatus.succeeded === 2`.
5. Active Job (no succeeded/failed), no pods → exactly `{namespace, job, jobExists: true, podCount: 0, pods: [], jobStatus: {name, creationTimestamp, succeeded: 0, failed: 0, conditions: [], ttlSecondsAfterFinished: null, ownerCronJob: null}}`, and a separate negative-shape assertion that `podsDeleted` is absent.
6. Job read throws an `HttpError` with status 404 → exactly `{error: true, code: "NOT_FOUND", message: "Job media/gone-job not found"}`; the result has no `podCount` key.
7. Job read throws status 500 → `code === "K8S_ERROR"`.
Each fails on today's tree (no job read, no new fields).

The implementer also adds `src/__tests__/job-logs.test.ts` (mocked Kubernetes client, style of `tailscale.test.ts`) as ordinary regression tests. It is run by `npm test` in the factory; `verify.sh` does not run or inspect it, and no particular coverage is required of it. The behavioural proof is checks 1-7.

## 12. Open questions
None.
