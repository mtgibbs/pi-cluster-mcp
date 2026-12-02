#!/usr/bin/env bash
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
ROOT="$(pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Runs the real get_tailscale_status handler. Only the two Kubernetes API calls it makes are
# stubbed (on the client classes' prototypes), so the handler's own mapping code is what is tested.
cat > "$TMP/check.ts" <<TS
import * as k8s from '$ROOT/node_modules/@kubernetes/client-node';
import { tools } from '$ROOT/src/tools/index.js';

const cond = (type: string, status: string, message?: string) => ({ type, status, ...(message === undefined ? {} : { message }) });
const conn = (name: string, conditions: unknown[] | undefined) => ({
  metadata: { name, namespace: 'ns-' + name },
  spec: { hostname: 'host-' + name, exitNode: true, subnetRouter: { advertiseRoutes: ['10.0.0.1/32', '10.0.0.2/32'] } },
  status: { isExitNode: true, subnetRoutes: ['10.0.0.1/32'], ...(conditions ? { conditions } : {}) },
});
const items = [
  conn('c-true', [cond('ConnectorReady', 'True', 'ConnectorCreated')]),
  conn('c-false', [cond('ConnectorReady', 'False', 'ConnectorInvalid: bad routes')]),
  conn('c-none', [cond('SomethingElse', 'True', 'other')]),
  conn('c-nostatus', undefined),
  conn('c-oldready', [cond('Ready', 'True', 'old')]),
  conn('c-unknown', [cond('ConnectorReady', 'Unknown', 'Waiting')]),
  conn('c-nomsg', [cond('ConnectorReady', 'True')]),
  conn('c-mixed', [cond('SomethingElse', 'False', 'other'), cond('ConnectorReady', 'True', 'mixed ok')]),
];
(k8s.CustomObjectsApi.prototype as any).listClusterCustomObject = async () => ({ body: { items } });
(k8s.CoreV1Api.prototype as any).listNamespacedPod = async () => ({ body: { items: [] } });

const j = (a: unknown) => JSON.stringify(a);
let bad = 0;
function check(label: string, got: unknown, want: unknown) {
  if (j(got) === j(want)) console.log('PASS: ' + label);
  else { bad++; console.log('FAIL: ' + label + '\n  got  ' + j(got) + '\n  want ' + j(want)); }
}

async function main() {
  const tool = tools.find((t) => t.name === 'get_tailscale_status');
  if (!tool) throw new Error('get_tailscale_status not registered');
  const out = (await tool.handler({})) as { connectors: Array<{ name: string; ready: unknown; message?: unknown }> };
  const by = (n: string) => out.connectors.find((c) => c.name === n);
  const pick = (n: string) => { const c = by(n); return c && { ready: c.ready, message: c.message }; };
  check('ConnectorReady=True -> ready true with its message', pick('c-true'), { ready: true, message: 'ConnectorCreated' });
  check('ConnectorReady=False -> ready false with its message', pick('c-false'), { ready: false, message: 'ConnectorInvalid: bad routes' });
  check('no readiness condition -> ready null (unknown), message says the condition is missing', pick('c-none'), { ready: null, message: 'ConnectorReady condition missing' });
  check('no status.conditions at all -> ready null (unknown), same message', pick('c-nostatus'), { ready: null, message: 'ConnectorReady condition missing' });
  check('only a legacy Ready condition -> ready null, no Ready fallback', pick('c-oldready'), { ready: null, message: 'ConnectorReady condition missing' });
  check('ConnectorReady is found among other conditions', pick('c-mixed'), { ready: true, message: 'mixed ok' });
  check('ConnectorReady=Unknown -> ready false with its message', pick('c-unknown'), { ready: false, message: 'Waiting' });
  check('ConnectorReady=True without message -> ready true, no message', pick('c-nomsg'), { ready: true });
  check('c-true connector object is complete with unchanged other fields', by('c-true'), {
    name: 'c-true', namespace: 'ns-c-true', hostname: 'host-c-true', isExitNode: true,
    advertisedRoutes: ['10.0.0.1/32', '10.0.0.2/32'], activeRoutes: ['10.0.0.1/32'], ready: true, message: 'ConnectorCreated',
  });
  check('other connector fields unchanged', out.connectors.map((c) => Object.keys(c).sort()), items.map(() => ['activeRoutes', 'advertisedRoutes', 'hostname', 'isExitNode', 'message', 'name', 'namespace', 'ready']));
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.log('FAIL: handler threw: ' + String(e)); process.exit(1); });
TS

fails=0
npx tsx "$TMP/check.ts" || fails=$((fails+1))

if npx vitest run src/__tests__/tailscale.test.ts; then echo "PASS: src/__tests__/tailscale.test.ts passes"; else echo "FAIL: src/__tests__/tailscale.test.ts missing or failing"; fails=$((fails+1)); fi

if [ "$fails" -ne 0 ]; then echo "verify: FAILED"; exit 1; fi
echo "verify: all checks passed"
