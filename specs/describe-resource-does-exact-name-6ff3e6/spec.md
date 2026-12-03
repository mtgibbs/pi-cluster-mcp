# Spec: consistent pod-name resolution for describe_resource and get_pod_logs

## 1. Why · [R]
`get_pod_logs` accepts a pod-name prefix, but `describe_resource(kind=pod)` does an exact `readNamespacedPod` and answers a prefix with a bare `pods "…" not found`, so one identifier works for one tool and fails for the other. Separately, when `get_pod_logs` resolves a prefix it takes the first listed pod and never says which pod it chose or that others also matched.

## 2. Outcomes · [R]
1. `describe_resource(kind=pod, namespace, name)` where `name` is not an exact pod name but is a prefix of one or more pod names returns the detail of the first such pod in `listNamespacedPod` order (its `name` field is the full pod name). Example: `monitoring` / `kube-prometheus-kube-state-metrics` → detail with `name: kube-prometheus-kube-state-metrics-bd86b986b-b6lsg`.
2. `describe_resource(kind=pod, …)` with a name that is an exact pod name returns that pod, even when other pods have it as a prefix.
3. `describe_resource(kind=pod, …)` with a name that is neither an exact name nor a prefix of any pod behaves as today (the `readNamespacedPod` error goes through `k8sError`).
4. `get_pod_logs` success responses carry `matchedPod` (the pod whose logs were read; equal to the existing `pod` field) and `matches` (number of pods that matched): `1` for an exact name; the number of pods whose name starts with the input when resolved by prefix; `0` when no listed pod matched and the input was used as given (today's fall-through).
5. `get_pod_logs` with a prefix matching several pods reads the logs of the first match in `listNamespacedPod` order and reports `matches` greater than 1; it is not an error.
6. All other `get_pod_logs` behaviour is unchanged: field set apart from the two new fields, NOT_FOUND for a non-DNS-1123 input that matches nothing, validation errors.

## 3. Entities · [E]
- `resolvePod(namespace: string, input: string): Promise<{ name: string; matches: number } | null>` in `src/clients/kubernetes.ts`. Lists pods with the existing `listPods(namespace)`. If a pod's name equals `input` → `{ name: input, matches: 1 }`. Else the pods whose name `startsWith(input)`: non-empty → `{ name: <first in list order>, matches: <count> }`; empty → `null`.
- `get_pod_logs` response gains `matchedPod: string`, `matches: number`.
- No new env vars, tools, or error codes.

## 4. Approach · [A]
Option (a) from the idea: one shared exact-then-prefix helper used by both tools. `get_pod_logs` replaces its two inline `listPods`/`find` branches with `resolvePod`, keeping the two "nothing matched" behaviours: input failing `DNS_1123_RE` → `notFoundError("Pod matching '<input>' in namespace '<ns>'")`; input passing it → use the input as given (K8s returns the error), reported with `matches: 0`. `describe_resource` calls `resolvePod` only for `kind: pod` with a name, then reads `resolved?.name ?? name`. Multiple prefix matches are reported (`matches`), not rejected, because the idea's check expects a response that states the matched pod and the count. Rejected: option (b) (exact-only plus "did you mean" errors) — it would remove the working prefix behaviour from `get_pod_logs`; erroring on multiple matches — breaks today's `get_pod_logs(immich-server)` use.

## 5. Scope · [S]
In scope: `src/clients/kubernetes.ts`, `src/tools/logs.ts`, `src/tools/resources.ts`, `src/__tests__/pod-name-match.test.ts`.
Out of scope: editing tool parameter descriptions; other resource kinds (deployment, service, …) staying exact; a `matches` field on `describe_resource`; sorting or choosing "best" pod; new error codes; `get_job_logs`; name validation regexes; RBAC/`k8s/`; docs.

## 6. Prior facts · [S]
- `src/tools/logs.ts`: lists pods, `find` first `startsWith` (non-DNS input) or exact-then-prefix (DNS input); returns `{namespace, pod, …, lineCount, truncated, logs}`.
- `src/tools/resources.ts` `getResourceDetail` `case 'pod'` calls `coreApi.readNamespacedPod(name, namespace)`; handler errors go through `k8sError`; `commonMeta` supplies `name`.
- `listPods(namespace)` in `src/clients/kubernetes.ts` wraps `listNamespacedPod`. Pod list requests are already permitted by RBAC.
- Tests mock `@kubernetes/client-node` (see `src/__tests__/pod-log-text.test.ts`).

## 7. Norms · [N]
TypeScript ESM with `.js` import suffixes; errors via `src/utils/errors.ts`; read-only tools stay read-only; vitest with the client mocked, no cluster.

## 8. Safeguards · [S]
No write calls added. Other resource kinds keep exact lookup. Existing fields of both responses keep their names and values. No substring (non-prefix) matching. Exact name must win over a longer sibling name.

## 9. Tasks · [O]
See `tasks.txt` (T1–T4).

## 10. Acceptance criteria (EARS) · [O]
- A1: When `describe_resource` is called for a pod with a name that is only a prefix of pod names, the system shall return the detail of the first matching pod in list order (outcome 1).
- A2: When the name is an exact pod name, the system shall return that pod, not a longer-named sibling (outcome 2).
- A3: If the name matches no pod by exact or prefix, then the system shall return the `K8S_ERROR` from `readNamespacedPod` as today (outcome 3).
- A4: When `get_pod_logs` reads a pod, the system shall include `matchedPod` equal to the pod read and `matches` per outcome 4.
- A5: When the prefix matches several pods, the system shall read the first in list order and report `matches` equal to the count (outcome 5).
- A7: If the input only occurs mid-name (not as a prefix), then both tools shall not match it and shall behave as for an unmatched input (no substring matching).
- A6: If a non-DNS-1123 input matches no pod, then `get_pod_logs` shall return `NOT_FOUND` as today (outcome 6).

## 11. Verification
The factory has already run `npm ci`, lint, typecheck, the full `npm test` and build before `verify.sh`; `verify.sh` does not repeat them. `verify.sh` stubs `CoreV1Api.prototype.listNamespacedPod`, `readNamespacedPod`, `readNamespacedPodLog`, calls the real registered handlers, and compares whole outputs:
- monitoring pods `[kube-prometheus-operator-7c9d-x1, kube-prometheus-kube-state-metrics-bd86b986b-b6lsg, grafana-1]`: describe prefix `kube-prometheus-kube-state-metrics` → `readNamespacedPod` called once with `kube-prometheus-kube-state-metrics-bd86b986b-b6lsg`; output `name` equals it (A1).
- immich pods (below): describe `immich-server` (two prefix matches) → `readNamespacedPod` called once with `immich-server-78fd555df4-82rsz`, the first in list order (the alphabetically first, `immich-server-5c9d-aaaaa`, would fail); no error (A1). Describe `server-78fd` (occurs mid-name, not a prefix) → `K8S_ERROR` `pods "server-78fd" not found`, read called with `server-78fd` (A7).
- pods `[web-abc, web]`: describe `web` → reads `web`, not `web-abc` (A2). Describe `nope` → `{error:true, code:'K8S_ERROR', message:'pods "nope" not found'}` (A3).
- immich pods `[immich-server-78fd555df4-82rsz, immich-server-5c9d-aaaaa, immich-machine-learning-x]`: logs `immich-server` → `pod` and `matchedPod` `immich-server-78fd555df4-82rsz`, `matches: 2`, log read called with that pod (A4, A5). Logs `immich-server-` (non-DNS) → same, `matches: 2`. Logs with exact `immich-machine-learning-x` → `matches: 1`. Logs `web` with pods `[web-abc, web]` → `matchedPod: web`, `matches: 1`. Logs `ghost` (DNS; not listed, but the stubbed log read succeeds) → `matchedPod: ghost`, `matches: 0`. Logs `server-78fd` (mid-name) → `readNamespacedPodLog` called with `server-78fd` and `K8S_ERROR`, not a match (A7). Logs `zzz` (DNS, unmatched) → log read attempted with `zzz` and the stub's 404 becomes `K8S_ERROR`. Logs `zzz-` → `NOT_FOUND` `Pod matching 'zzz-' in namespace 'immich' not found`, log read not called (A6).
Fail on today's tree: describe prefix and multi-match checks; every `matchedPod`/`matches` check. Regression guards that pass today and must keep passing: describe exact name, describe `nope` K8S_ERROR, describe/logs mid-name inputs, existing log fields, logs `zzz` K8S_ERROR, logs `zzz-` NOT_FOUND. The implementer's new tests live in `src/__tests__/pod-name-match.test.ts` and run under the factory's `npm test`; `verify.sh` does not read or run them, the behaviour checks above are the proof.

## 12. Open questions
None.
