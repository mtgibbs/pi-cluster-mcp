# Spec: get_tailscale_status reads the Connector's real readiness condition

## 1. Why · [R]
`get_tailscale_status` reports `ready: false` (and no `message`) for a Connector that is serving. `src/tools/tailscale.ts` looks for a condition of type `Ready`, but the Tailscale operator sets `ConnectorReady`. Source checked 2026-12-01: `k8s-operator/apis/v1alpha1/types_connector.go` on the `main` branch of github.com/tailscale/tailscale (https://raw.githubusercontent.com/tailscale/tailscale/main/k8s-operator/apis/v1alpha1/types_connector.go), where `ConnectorStatus.Conditions` is documented "Known condition types are `ConnectorReady`" and `ConnectorReady ConditionType = `ConnectorReady``. No `Ready` condition is ever found, so the tool always falls back to false. (The name cannot be re-checked offline; `verify.sh` relies on it only as a fixture value.)

## 2. Outcomes · [R]
1. A Connector with a `ConnectorReady` condition of status `True` is reported with `ready: true` and that condition's `message`.
2. A Connector with a `ConnectorReady` condition of status `False` or `Unknown` (any status other than `True`) is reported with `ready: false` and that condition's `message`. Only a *missing* condition yields `null`; a present condition is a definite report, so `Unknown` maps to `false`.
3. A Connector with no `ConnectorReady` condition (conditions list missing, empty, or only other types) is reported with `ready: null` (unknown, not false) and `message: "ConnectorReady condition missing"`.

## 3. Entities · [E]
- `TailscaleConnector.status.conditions[]` (`type`, `status`, `message?`) in `src/tools/tailscale.ts`.
- Condition type `ConnectorReady` (set by the Tailscale operator on `connectors.tailscale.com/v1alpha1`).
- Per-connector output field `ready`: `boolean | null` (was `boolean`); `message`: `string | undefined`.

## 4. Approach · [A]
In the `connectorStatus` map, find the condition with `type === 'ConnectorReady'`. If found: `ready = status === 'True'`, `message = condition.message`. If not found: `ready = null`, `message = 'ConnectorReady condition missing'`. Rejected: keeping `Ready` as a fallback (the operator never sets it; the idea asks for "the condition the operator actually sets"); deriving readiness from pods or routes (out of scope); a new output field or enum (not asked for).

## 5. Scope · [S]
In scope: `src/tools/tailscale.ts`; new `src/__tests__/tailscale.test.ts`.
Out of scope: pod mapping, summary counts, routes, tool registration/roles/auth, `k8s/`, `package.json`, CI, other tools (flux/certificates etc. keep reading `Ready`, which is correct for them).

## 6. Prior facts · [S]
- `src/tools/tailscale.ts` lists Connectors via `getCustomObjectsApi().listClusterCustomObject('tailscale.com','v1alpha1','connectors')` and pods via `listPods('tailscale')` (`src/clients/kubernetes.ts`, which calls `getCoreApi().listNamespacedPod`).
- Today: `ready: readyCondition?.status === 'True'`, `message: readyCondition?.message`.
- Tests in `src/__tests__/` use vitest with `vi.mock('../clients/kubernetes.js', …)`.

## 7. Norms · [N]
Match the existing style (single-quoted TS, strict types, lint-clean, no `any` in src). Test style: vitest, mock `../clients/kubernetes.js`.

## 8. Safeguards · [S]
- The tool stays read-only; no new API calls.
- Missing condition must never yield `false`.
- Other connector fields (`name`, `namespace`, `hostname`, `isExitNode`, `advertisedRoutes`, `activeRoutes`) and `pods` / `summary` are unchanged.

## 9. Tasks · [O]
See `tasks.txt`:
- T1: change the condition lookup and fallback in `src/tools/tailscale.ts`.
- T2: add `src/__tests__/tailscale.test.ts`.

## 10. Acceptance criteria (EARS) · [O]
- When a Connector has `ConnectorReady` with status `True`, the system shall return `ready: true` and that condition's message.
- When a Connector has `ConnectorReady` with status `False` or `Unknown`, the system shall return `ready: false` and that condition's message.
- When a Connector has `ConnectorReady` with status `True` and no message, the system shall return `ready: true` and no message.
- If a Connector has no `ConnectorReady` condition (including no `status.conditions`, or only other condition types), then the system shall return `ready: null` and `message: "ConnectorReady condition missing"`.
- When a Connector has other conditions alongside `ConnectorReady`, the system shall use the `ConnectorReady` one.
- The system shall keep the other per-connector fields (`name`, `namespace`, `hostname`, `isExitNode`, `advertisedRoutes`, `activeRoutes`) unchanged, with the same values as today.

## 11. Verification
The factory already runs `npm ci`, lint, typecheck, the full `npm test` and build before `verify.sh`; `verify.sh` does not repeat them.

`verify.sh` runs the real `get_tailscale_status` handler (from the tool registry) with `CustomObjectsApi.prototype.listClusterCustomObject` and `CoreV1Api.prototype.listNamespacedPod` stubbed, with seven connectors, and compares `{ready, message}` exactly:
- `ConnectorReady=True, message "ConnectorCreated"` → `{ready:true, message:"ConnectorCreated"}`
- `ConnectorReady=False, message "ConnectorInvalid: bad routes"` → `{ready:false, message:"ConnectorInvalid: bad routes"}`
- only `SomethingElse=True` → `{ready:null, message:"ConnectorReady condition missing"}`
- no `status.conditions` → same as above
- `SomethingElse=False` then `ConnectorReady=True "mixed ok"` → `{ready:true, message:"mixed ok"}`
- `ConnectorReady=Unknown, message "Waiting"` → `{ready:false, message:"Waiting"}`
- `ConnectorReady=True`, no message → `{ready:true}` (no message)
- the whole `c-true` connector object equals `{name, namespace, hostname, isExitNode, advertisedRoutes, activeRoutes, ready:true, message}` with distinctive fixture values (two advertised routes, one active route), so corrupted other fields fail;
- the key set of every connector object is exactly `activeRoutes, advertisedRoutes, hostname, isExitNode, message, name, namespace, ready`.
Each fails on today's tree (ready is false, no message). The current `Ready` lookup, or a missing-means-false implementation, fails.

`verify.sh` also runs `npx vitest run src/__tests__/tailscale.test.ts` and requires it to pass (it fails today: the file does not exist). The factory's full `npm test` run is the gate for the test content; the behaviour proof is the handler checks above.

New test file `src/__tests__/tailscale.test.ts`, titles:
- `reports ready=true with its message when ConnectorReady is True`
- `reports ready=false with its message when ConnectorReady is False`
- `reports ready unknown (null) with a missing-condition message when there is no ConnectorReady condition`

## 12. Open questions
None. The live check (pi-cluster-exit `ready: true`) cannot be run offline; it follows from the operator setting `ConnectorReady`.
