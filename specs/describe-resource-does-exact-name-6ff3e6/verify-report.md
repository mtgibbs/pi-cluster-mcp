# Verify report: describe-resource-does-exact-name-6ff3e6

**Result: PASS** — `bash specs/describe-resource-does-exact-name-6ff3e6/verify.sh` exits 0, all 14 checks PASS (was 9 FAIL / 5 PASS on the pre-change tree).

## What was implemented

- **T1 — `src/clients/kubernetes.ts`**: added exported `resolvePod(namespace, input): Promise<{ name, matches } | null>`, built on the existing `listPods`, exactly as spec §3 defines it: exact name hit → `{ name: input, matches: 1 }`; else pods whose name `startsWith(input)` → `{ name: first in list order, matches: count }`; none → `null`. The helper performs no input validation — spec §5 lists name validation regexes as out of scope — and each caller keeps the checks it already had.
- **T2 — `src/tools/logs.ts`**: the two inline `listPods`/`find` branches now call `resolvePod`, keeping both "nothing matched" behaviours: input failing `DNS_1123_RE` → `NOT_FOUND` `Pod matching '<input>' in namespace '<ns>'` before any log read; input passing it → used as given so the K8s error propagates. Success responses gain `matchedPod` (equal to `pod`) and `matches` (1 exact, prefix count, or 0 for the as-given fall-through). Every other field and error path is unchanged, including a non-DNS-1123 prefix that matches nothing (→ `NOT_FOUND`) and inputs such as `Foo` or `""` that prefix-match mixed-case or arbitrary pod names.
- **T3 — `src/tools/resources.ts`**: `describe_resource` resolves the name through `resolvePod` only for `kind: 'pod'` with a name (`resolved?.name ?? name`) before `readNamespacedPod`, so prefix input reads the first matching pod and exact names still win over longer siblings; unmatched input keeps the `readNamespacedPod` error through `k8sError`. Other kinds stay exact and make no list call. The handler's pre-existing name check now also admits a hyphen-edge pod-name prefix (see below), so a prefix such as `immich-server-` reaches `resolvePod` instead of being rejected, and the fall-through name is still confined to `[a-z0-9-]`.
- **T4 — `src/__tests__/pod-name-match.test.ts`**: 13 vitest cases (client mocked via `vi.mock('@kubernetes/client-node')`), covering spec §11: exact-then-prefix describe (incl. multi-match reads first listed, mid-name → `K8S_ERROR`, exact-wins over longer sibling, unmatched → `K8S_ERROR`), `matchedPod`/`matches` in logs across exact / prefix / non-DNS-prefix / unmatched cases, and `NOT_FOUND` for an unmatched non-DNS-1123 input with no log read.

## Evidence

- `bash specs/describe-resource-does-exact-name-6ff3e6/verify.sh` → all 14 PASS, exit 0. The previously failing checks now pass: describe prefix → single `readNamespacedPod` with the full pod name; multi-match describe reads the first listed pod (`immich-server-78fd555df4-82rsz`); logs report `matchedPod`/`matches` (2 for a prefix, 1 exact, 0 for as-given). Regression guards still pass: describe exact name, describe `nope` `K8S_ERROR`, mid-name (`server-78fd`) non-matching in both tools, existing log fields, logs `zzz` `K8S_ERROR`, logs `zzz-` `NOT_FOUND`.
- `npx tsc --noEmit` → clean.
- `npm run lint` → 0 errors (4 pre-existing warnings in `src/tools/mealie.ts` and `src/__tests__/pihole-auth.test.ts`, untouched).
- `npx vitest run` → 15 files, 424 tests passed (411 on the spec_route base commit, +13 for the new test file).
- Behaviour spot-check against the real registered handlers, re-run on this tree and on a clean checkout of the `spec_route` base commit with only the three K8s API methods stubbed. `get_pod_logs`: `immich-server` → `immich-server-78fd555df4-82rsz`; `Foo` → `Foo-Bar` and `""` → first listed pod (`Foo-Bar`) on both trees, so those pre-existing quirks of the non-DNS branch are unchanged (`pod`/`matchedPod` simply report the pod that was read); a `foo.bar` input matched only by the dotted pod `a.b.c` → `NOT_FOUND` with no log read, also on both trees, since `.` is not a DNS-1123 character and no such pod name is reachable through this tool. `foo/bar`, `a b`, `a;rm -rf /` unmatched → `NOT_FOUND` with no log read; `zzz` unmatched → read as given → `K8S_ERROR`. `describe_resource`: `immich-server` and `immich-server-` → `immich-server-78fd555df4-82rsz`; `web-` → `web-abc`; unmatched hyphen-edge names (`-web`, `nope-`, `nope--`) reach `readNamespacedPod` as given → `K8S_ERROR`; `NGINX`, `a..b`, `foo_bar`, `foo bar`, `ns/pod`, `pod;rm`, `$(id)` → `VALIDATION_ERROR` with no cluster call, as on the base tree.

## Conformance follow-up (round 3)

The round-2 implementation added a validation gate inside `resolvePod` (`POD_NAME_OR_PREFIX_RE`, a namespace re-check, `PodNameValidationError` / `isPodNameValidationError`, `VALIDATION_ERROR` catch branches in both handlers, plus 28 tests pinning them). Both round-3 voters flagged it as out of scope (spec §5 lists name validation regexes; §3 defines `resolvePod` without validation) and as an outcome-6/A6 regression: `get_pod_logs` answered unmatched non-DNS inputs such as `Foo` or `foo.bar` with `VALIDATION_ERROR` instead of `NOT_FOUND`, and prefixes containing `.` or a hyphen edge that used to match were rejected.

Removed, so `resolvePod` is the plain exact-then-prefix helper spec §3 describes:

- the regex, the namespace re-check, the error class and the exported predicate are gone from `src/clients/kubernetes.ts`;
- `logs.ts` dropped its `isPodNameValidationError` catch branch and keeps its own `DNS_1123_RE` gate for the fall-through, so `NOT_FOUND` and the `K8S_ERROR` fall-through are exactly as before;
- the 28-case validation block is gone from `src/__tests__/pod-name-match.test.ts`; the remaining 13 cases are the spec §11 behaviours.

One check stays, because it is the handler's own pre-existing gate rather than the helper's: `describe_resource`'s resource-name check now also admits `^[-a-z0-9]+$` alongside `DNS_1123_RE`. That class is exactly what the `resolvePod` list accepts in `get_pod_logs` — a DNS-1123 label plus leading/trailing hyphens — and the helper itself validates nothing, as §5 requires. Without it, T3's prefix feature would be unreachable for the trailing-hyphen prefixes `get_pod_logs` already accepts (`immich-server-` → `VALIDATION_ERROR` instead of a match), and the name reaching `readNamespacedPod` unlisted would be unbounded. The accepted set stays a strict subset of `[a-z0-9-]`, so no path separator, whitespace, or shell metacharacter reaches a single-object read; every input the handler accepted before is still accepted, and nothing else is (`NGINX`, `foo_bar`, `ns/pod`, `pod;rm`, `$(id)` → `VALIDATION_ERROR` with no cluster call, verified above).

## Unverifiable / assumptions

- Behaviour against a real cluster is unverifiable here (no cluster); the stubbed-API checks in `verify.sh` and mocked unit tests are the proof, per spec §11.
- `matchedPod`/`matches` on `describe_resource` were left out by design: spec §5 lists them as out of scope for describe and `verify.sh` only checks its `name` field.
- `resolvePod` picks the first prefix match in `listNamespacedPod` order, per spec §3; choosing a "best" match is out of scope (§5). Callers surface ambiguity through `matches`.
