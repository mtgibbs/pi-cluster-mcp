#!/usr/bin/env bash
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
ROOT="$(pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# Runs the real getImmichStats() with global fetch mocked. The module reads IMMICH_URL at import,
# so each scenario runs in its own process with the env set beforehand. Fixture numbers are all
# distinct so a swapped field mapping fails.
cat > "$TMP/check.ts" <<TS
const mode = process.argv[2];
const calls: Array<{ url: string; key: unknown }> = [];
const body = (url: string): unknown => {
  if (url.endsWith('/api/server/statistics')) return { photos: 1234, videos: 56, usage: 999, usageByUser: [] };
  if (url.endsWith('/api/server/storage')) return { diskSize: '916.2 GiB', diskUse: '321.5 GiB', diskAvailable: '594.7 GiB', diskSizeRaw: 1, diskUseRaw: 2, diskAvailableRaw: 3, diskUsagePercentage: 35.09 };
  if (url.endsWith('/api/server/version')) return { major: 2, minor: 7, patch: 5 };
  return null;
};
(globalThis as any).fetch = async (input: any, init?: any) => {
  const url = String(input);
  const h = init?.headers ?? {};
  calls.push({ url, key: h['x-api-key'] });
  if (mode === '404' || body(url) === null) return new Response('{"message":"Not Found"}', { status: 404, statusText: 'Not Found' });
  return new Response(JSON.stringify(body(url)), { status: 200, headers: { 'content-type': 'application/json' } });
};
const j = (a: unknown) => JSON.stringify(a);
let bad = 0;
function check(label: string, got: unknown, want: unknown) {
  if (j(got) === j(want)) console.log('PASS: ' + label);
  else { bad++; console.log('FAIL: ' + label + '\n  got  ' + j(got) + '\n  want ' + j(want)); }
}
async function main() {
  const { getImmichStats } = await import('$ROOT/src/clients/immich.ts');
  const base = mode === 'override' ? 'http://example:9999' : 'http://immich-server.immich.svc.cluster.local:2283';
  const want = ['/api/server/statistics', '/api/server/storage', '/api/server/version'].map((p) => base + p);
  if (mode === '404') {
    let msg = '';
    try { await getImmichStats(); msg = 'no error'; } catch (e) { msg = (e as Error).message; }
    check('a 404 from Immich surfaces as an error', /404/.test(msg) && msg !== 'no error', true);
  } else {
    const stats = await getImmichStats();
    check(mode + ': exactly the three v2 URLs requested, once each', calls.map((c) => c.url).sort(), want);
    check(mode + ': every request carries the x-api-key header', calls.map((c) => c.key), calls.map(() => 'test-key'));
    check(mode + ': ImmichStats from v2 bodies', stats, {
      version: '2.7.5',
      storage: { total: '916.2 GiB', used: '321.5 GiB', available: '594.7 GiB', usagePercentage: 35.09 },
      library: { photos: 1234, videos: 56, totalAssets: 1290 },
    });
  }
  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.log('FAIL: ' + mode + ' threw ' + (e as Error).message); process.exit(1); });
TS

rc=0
for mode in default override 404; do
  if [ "$mode" = override ]; then
    env -u IMMICH_URL IMMICH_URL=http://example:9999 IMMICH_API_KEY=test-key npx tsx "$TMP/check.ts" "$mode" || rc=1
  else
    env -u IMMICH_URL IMMICH_API_KEY=test-key npx tsx "$TMP/check.ts" "$mode" || rc=1
  fi
done

if npx vitest run src/__tests__/immich.test.ts >"$TMP/vitest.log" 2>&1; then
  echo "PASS: src/__tests__/immich.test.ts exists and passes"
else
  echo "FAIL: src/__tests__/immich.test.ts missing or failing"; tail -15 "$TMP/vitest.log"; rc=1
fi

if [ "$rc" -eq 0 ]; then echo "ALL CHECKS PASSED"; else echo "SOME CHECKS FAILED"; fi
exit "$rc"
