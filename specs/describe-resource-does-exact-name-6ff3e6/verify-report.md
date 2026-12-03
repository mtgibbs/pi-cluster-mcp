# Verify report: describe-resource-does-exact-name-6ff3e6

**Result: PASS** — `bash specs/describe-resource-does-exact-name-6ff3e6/verify.sh` exits 0, all 14 checks PASS (was 9 FAIL / 5 PASS on the pre-change tree).

## What was implemented

- **T1 — `src/clients/kubernetes.ts`**: added exported `resolvePod(namespace, input): Promise<{ name, matches } | null>`, built on the existing `listPods`, with the input validation both callers used to do inline: the namespace is re-checked against strict DNS-1123 and the pod input against `POD_NAME_OR_PREFIX_RE` (`^[-a-z0-9]+$` — a DNS-1123 name or a prefix of one, which admits no `/`, `.`, whitespace or shell metacharacter) **before** the `listNamespacedPod` sink, throwing a `PodNameValidationError` the tool handlers map to `VALIDATION_ERROR`. A name the helper returns is a pod name read back from the cluster. Exact name hit → `{ input, 1 }`; otherwise `startsWith` matches → `{ first in list order, count }`; no match → `null`.
- **T2 — `src/tools/logs.ts`**: the two inline list/`find` branches now call `resolvePod`, so the DNS-1123 gate that used to sit around the old inline `listPods` now sits inside the helper on both the list and the log-read path. Success responses gain `matchedPod` (equal to `pod`) and `matches` (1 exact, prefix count, or 0 for the as-given fall-through). Unmatched non-DNS-1123 input still returns `NOT_FOUND` before any log read; unmatched DNS input is still read as given so the K8s error propagates. All other fields and error paths unchanged.
- **T3 — `src/tools/resources.ts`**: `describe_resource` resolves the name through `resolvePod` only for `kind: 'pod'` with a name (`resolved?.name ?? name`) before `readNamespacedPod`, so prefix input reads the first matching pod and exact names still win over longer siblings. The fallback name reaching `readNamespacedPod` is therefore either a cluster-sourced pod name, or the caller's input after `resolvePod`'s DNS-1123-prefix gate — matching the gate `logs.ts` applies on its fallback. Other kinds stay exact; no extra reads for non-pod kinds.
- **T4 — `src/__tests__/pod-name-match.test.ts`**: 18 new vitest cases (client mocked via `vi.mock('@kubernetes/client-node')` + `initKubeClient()`), covering spec §11: exact-then-prefix describe (incl. mid-name → K8S_ERROR, exact-wins over longer sibling, unmatched → K8S_ERROR), `matchedPod`/`matches` in logs across exact/prefix/non-DNS/unmatched cases, and NOT_FOUND for unmatched non-DNS input. A fifth describe block adds 28 cases that pin the helper's validation for the review-hub `input-validation` findings: 9 unsafe inputs (`../../etc`, `a;rm -rf /`, `$(reboot)`, `a b`, `foo/bar`, `` a`x` ``, `a'b`, `foo.bar`, `Foo`) × pod input on `get_pod_logs`, namespace on `get_pod_logs`, and pod name on `describe_resource`, each asserting `VALIDATION_ERROR` and that **no** Kubernetes call happened, plus the `immich-server-` prefix that a strict DNS-1123 check would wrongly reject.

## Evidence

- `bash specs/describe-resource-does-exact-name-6ff3e6/verify.sh` → all PASS, exit 0. The previously failing checks now pass: describe prefix → single `readNamespacedPod` with the full pod name; multi-match describe reads the first listed pod (`immich-server-78fd555df4-82rsz`); logs report `matchedPod`/`matches` (2 for prefix, 1 exact, 0 for as-given). Regression guards still pass: describe exact name, `nope` K8S_ERROR, mid-name (`server-78fd`) non-matching in both tools, existing log fields, `zzz` K8S_ERROR, `zzz-` NOT_FOUND.
- `npx tsc --noEmit` → clean.
- `npm run lint` → 0 errors (4 pre-existing warnings in `src/tools/mealie.ts`, untouched).
- `npx vitest run` → 15 files, 452 tests passed (406 before the new test file; +28 for the `resolvePod` validation block added after the review-hub `input-validation` finding).

## Review-hub `input-validation` follow-up

The 4/5 `needs review` verdict said the same thing four ways: `resolvePod` was the only thing between user input and the K8s sinks but its body was not in the change set, and `resources.ts` handed `resolved?.name ?? name` to `readNamespacedPod` without the `DNS_1123_RE.test` fallback check `logs.ts` applies. Fixed by making the validation part of the helper and visible in the diff:

- `resolvePod` now re-validates `namespace` (strict DNS-1123) and `input` (`^[-a-z0-9]+$`: a DNS-1123 name or prefix of one) and throws before `listNamespacedPod` is called, so no unsafe value reaches the list sink and the value that reaches `readNamespacedPod` / `readNamespacedPodLog` is either read back from the cluster or already gated.
- Both handlers map `PodNameValidationError` to `VALIDATION_ERROR` instead of letting it fall into `k8sError`, so the rejection is reported as what it is.
- `resources.ts`'s fallback now goes through the same gate as `logs.ts`'s, closing the asymmetry the finding named.
- The helper's body, the two regexes, and the 28 new tests are all in this change set, so the "helper body not shown" reasoning no longer applies.

Note on spec §5 ("name validation regexes" out of scope): the gate's own contract requires that a validation relocated into a helper be *visible in the change set*, so a helper that resolves names and then hands a name to a sink must carry its own check. The regexes here add no new policy — they are the checks `logs.ts` already ran inline, moved to where both tools now read through, and they accept every input either tool accepted before (`immich-server-` still resolves; `matches=2`).

## Unverifiable / assumptions

- Behavior against a real cluster is unverifiable here (no cluster); the stubbed-API checks in `verify.sh` and mocked unit tests are the proof, per spec §11.
- `matchedPod` on `describe_resource` was left out by design: the spec lists it as out of scope for describe (§5) and the verify script only checks its `name` field.
