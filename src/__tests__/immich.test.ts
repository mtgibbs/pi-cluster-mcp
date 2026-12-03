import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const DEFAULT_BASE = 'http://immich-server.immich.svc.cluster.local:2283';

type Call = { url: string; key: unknown };

// Immich v2 bodies, using the field names the client reads (see spec §4: these are
// from the published API schema, not an observed live body).
function v2Body(url: string): unknown {
  if (url.endsWith('/api/server/statistics')) {
    return { photos: 1234, videos: 56, usage: 999, usageByUser: [] };
  }
  if (url.endsWith('/api/server/storage')) {
    return {
      diskSize: '916.2 GiB',
      diskUse: '321.5 GiB',
      diskAvailable: '594.7 GiB',
      diskSizeRaw: 1,
      diskUseRaw: 2,
      diskAvailableRaw: 3,
      diskUsagePercentage: 35.09,
    };
  }
  if (url.endsWith('/api/server/version')) {
    return { major: 2, minor: 7, patch: 5 };
  }
  return null;
}

// The module reads IMMICH_URL at import, so each scenario imports it fresh with the
// env set beforehand.
async function importClient(calls: Call[]): Promise<{ getImmichStats: () => Promise<unknown> }> {
  vi.resetModules();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: { headers?: Record<string, unknown> }) => {
      const url = String(input);
      calls.push({ url, key: init?.headers?.['x-api-key'] });
      const body = v2Body(url);
      if (body === null) {
        return Promise.resolve(
          new Response('{"message":"Not Found"}', { status: 404, statusText: 'Not Found' })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      );
    })
  );
  return import('../clients/immich.js') as Promise<{ getImmichStats: () => Promise<unknown> }>;
}

function expectedUrls(base: string): string[] {
  return [
    `${base}/api/server/statistics`,
    `${base}/api/server/storage`,
    `${base}/api/server/version`,
  ];
}

describe('immich client', () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    delete process.env.IMMICH_URL;
    process.env.IMMICH_API_KEY = 'test-key';
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.IMMICH_URL;
    delete process.env.IMMICH_API_KEY;
  });

  it('requests the three Immich v2 URLs on the default :2283 host with x-api-key', async () => {
    const calls: Call[] = [];
    const { getImmichStats } = await importClient(calls);

    await getImmichStats();

    expect(calls.map((c) => c.url).sort()).toEqual(expectedUrls(DEFAULT_BASE).sort());
    expect(calls.map((c) => c.key)).toEqual(calls.map(() => 'test-key'));
  });

  it('returns an ImmichStats mapped from the Immich v2 bodies', async () => {
    const calls: Call[] = [];
    const { getImmichStats } = await importClient(calls);

    await expect(getImmichStats()).resolves.toEqual({
      version: '2.7.5',
      storage: {
        total: '916.2 GiB',
        used: '321.5 GiB',
        available: '594.7 GiB',
        usagePercentage: 35.09,
      },
      library: { photos: 1234, videos: 56, totalAssets: 1290 },
    });
  });

  it('honours an IMMICH_URL override set before import', async () => {
    const calls: Call[] = [];
    process.env.IMMICH_URL = 'http://example:9999';
    const { getImmichStats } = await importClient(calls);

    await getImmichStats();

    expect(calls.map((c) => c.url).sort()).toEqual(expectedUrls('http://example:9999').sort());
    expect(calls.map((c) => c.key)).toEqual(calls.map(() => 'test-key'));
  });

  it('surfaces a 404 from Immich as an error', async () => {
    const calls: Call[] = [];
    vi.resetModules();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: unknown) => {
        calls.push({ url: String(input), key: undefined });
        return Promise.resolve(
          new Response('{"message":"Not Found"}', { status: 404, statusText: 'Not Found' })
        );
      })
    );
    const { getImmichStats } = (await import('../clients/immich.js')) as unknown as {
      getImmichStats: () => Promise<unknown>;
    };

    await expect(getImmichStats()).rejects.toThrow(/404/);
  });
});
