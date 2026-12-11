import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { prometheusTools, parseStep, parseTime, truncateSeries } from '../tools/prometheus.js';
import { toolsForScope } from '../tools/index.js';
import type { PrometheusSeries } from '../clients/prometheus.js';

// These tools exist because "any firing alerts?" once took ~40 blind probes: no tool returned a
// Prometheus body. They are read-only by construction — fixed base URLs, GET-only, two Prometheus
// paths and one Alertmanager path — and these tests pin that construction down.

const PROM = 'http://kube-prometheus-kube-prome-prometheus.monitoring:9090';
const AM = 'http://kube-prometheus-kube-prome-alertmanager.monitoring:9093';

const prometheusQuery = prometheusTools.find((t) => t.name === 'prometheus_query')!;
const getFiringAlerts = prometheusTools.find((t) => t.name === 'get_firing_alerts')!;

function promOk(resultType: string, result: unknown, warnings: string[] = []): Response {
  return new Response(JSON.stringify({ status: 'success', data: { resultType, result }, warnings }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function series(labels: Record<string, string>, value = '1'): PrometheusSeries {
  return { metric: labels, value: [1765480000, value] };
}

const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function requestedUrls(): URL[] {
  return fetchMock.mock.calls.map(([input]) => new URL(String(input)));
}

describe('prometheus_query', () => {
  it('runs an instant query and returns the parsed vector', async () => {
    fetchMock.mockResolvedValueOnce(promOk('vector', [series({ job: 'a' }), series({ job: 'b' })]));

    const result = (await prometheusQuery.handler({ query: 'up' })) as Record<string, unknown>;

    expect(result).toMatchObject({
      resultType: 'vector',
      stats: { seriesReturned: 2, seriesTruncated: false },
      warnings: [],
    });
    expect((result.result as unknown[]).length).toBe(2);

    const url = requestedUrls()[0];
    expect(url.origin).toBe(new URL(PROM).origin);
    expect(url.pathname).toBe('/api/v1/query');
    expect(url.searchParams.get('query')).toBe('up');
    expect(url.searchParams.get('timeout')).toBe('10s');
  });

  it('passes time through and runs start/end/step as a range query', async () => {
    fetchMock.mockResolvedValueOnce(promOk('vector', []));
    await prometheusQuery.handler({ query: 'up', time: '1765480000' });
    expect(requestedUrls()[0].searchParams.get('time')).toBe('1765480000');

    fetchMock.mockResolvedValueOnce(promOk('matrix', []));
    await prometheusQuery.handler({ query: 'up', start: '1765480000', end: '1765483600', step: '5m' });
    const url = requestedUrls()[1];
    expect(url.pathname).toBe('/api/v1/query_range');
    expect(url.searchParams.get('start')).toBe('1765480000');
    expect(url.searchParams.get('end')).toBe('1765483600');
    expect(url.searchParams.get('step')).toBe('5m');
  });

  it('passes through Prometheus warnings', async () => {
    fetchMock.mockResolvedValueOnce(promOk('vector', [], ['query touched too many samples']));
    const result = (await prometheusQuery.handler({ query: 'up' })) as Record<string, unknown>;
    expect(result.warnings).toEqual(['query touched too many samples']);
  });

  it('rejects a partial range, and time combined with a range, before any HTTP call', async () => {
    for (const params of [
      { query: 'up', start: '1765480000', end: '1765483600' }, // missing step
      { query: 'up', step: '30s' },
      { query: 'up', time: 'now', start: '1', end: '2', step: '30s' },
    ]) {
      const result = (await prometheusQuery.handler(params)) as Record<string, unknown>;
      expect(result).toMatchObject({ error: true, code: 'VALIDATION_ERROR' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a range of more than 500 points, telling the caller to widen step', async () => {
    const result = (await prometheusQuery.handler({
      query: 'up',
      start: '0',
      end: '1000000',
      step: '30s',
    })) as Record<string, unknown>;
    expect(result).toMatchObject({ error: true, code: 'VALIDATION_ERROR' });
    expect(String(result.message)).toMatch(/widen step/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects unparseable step, start, end and time values', async () => {
    for (const params of [
      { query: 'up', start: '1', end: '2', step: 'fast' },
      { query: 'up', start: 'yesterday', end: '2', step: '30s' },
      { query: 'up', start: '1', end: 'later', step: '30s' },
      { query: 'up', time: 'noon' },
    ]) {
      const result = (await prometheusQuery.handler(params)) as Record<string, unknown>;
      expect(result).toMatchObject({ error: true, code: 'VALIDATION_ERROR' });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a query over 2 KiB without an HTTP call', async () => {
    const result = (await prometheusQuery.handler({ query: 'x'.repeat(3000) })) as Record<string, unknown>;
    expect(result).toMatchObject({ error: true, code: 'VALIDATION_ERROR' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caps series at maxSeries, reporting the drop; rejects out-of-range maxSeries', async () => {
    const five = Array.from({ length: 5 }, (_, i) => series({ pod: `p${i}` }));
    fetchMock.mockResolvedValueOnce(promOk('vector', five));
    const result = (await prometheusQuery.handler({ query: 'up', maxSeries: 2 })) as Record<string, unknown>;
    expect((result.result as unknown[]).length).toBe(2);
    expect(result.stats).toMatchObject({ seriesReturned: 2, seriesTruncated: true, seriesDropped: 3 });

    for (const maxSeries of [0, 501, 2.5, 'lots']) {
      const bad = (await prometheusQuery.handler({ query: 'up', maxSeries })) as Record<string, unknown>;
      expect(bad).toMatchObject({ error: true, code: 'VALIDATION_ERROR' });
    }
  });

  it('maps a Prometheus 400 to a structured error with errorType, and a 503 likewise', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'error', errorType: 'bad_data', error: 'parse error at char 3' }), {
        status: 400,
      }),
    );
    const bad = (await prometheusQuery.handler({ query: 'up{' })) as Record<string, unknown>;
    expect(bad).toMatchObject({ error: true, code: 'PROMETHEUS_ERROR', status: 400, errorType: 'bad_data' });
    expect(String(bad.message)).toMatch(/parse error at char 3/);

    fetchMock.mockResolvedValueOnce(new Response('Service Unavailable', { status: 503 }));
    const down = (await prometheusQuery.handler({ query: 'up' })) as Record<string, unknown>;
    expect(down).toMatchObject({ error: true, code: 'PROMETHEUS_ERROR', status: 503 });
  });

  it('reports an unreachable Prometheus as a structured error, not a thrown one', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    const result = (await prometheusQuery.handler({ query: 'up' })) as Record<string, unknown>;
    expect(result).toMatchObject({ error: true, code: 'UPSTREAM_UNREACHABLE' });
  });

  it('never lets input change the request host or path (URL immutability)', async () => {
    fetchMock.mockResolvedValueOnce(promOk('vector', []));
    await prometheusQuery.handler({ query: 'up{instance="http://evil.example/admin"}' });
    const url = requestedUrls()[0];
    expect(url.origin).toBe(new URL(PROM).origin);
    expect(url.pathname).toBe('/api/v1/query');
    expect(url.searchParams.get('query')).toBe('up{instance="http://evil.example/admin"}');
  });
});

describe('step and time parsing', () => {
  it('accepts seconds and single-unit durations', () => {
    expect(parseStep('30')).toBe(30);
    expect(parseStep('30s')).toBe(30);
    expect(parseStep('5m')).toBe(300);
    expect(parseStep('1.5h')).toBe(5400);
    expect(parseStep('500ms')).toBe(0.5);
  });

  it('rejects zero, negatives and junk', () => {
    expect(parseStep('0')).toBeUndefined();
    expect(parseStep('-30s')).toBeUndefined();
    expect(parseStep('fast')).toBeUndefined();
    expect(parseStep('30x')).toBeUndefined();
  });

  it('parses RFC3339 and unix seconds', () => {
    expect(parseTime('1765480000')).toBe(1765480000);
    expect(parseTime('2026-12-11T20:00:00Z')).toBe(Date.parse('2026-12-11T20:00:00Z') / 1000);
    expect(parseTime('noon')).toBeUndefined();
  });
});

describe('truncateSeries', () => {
  const many = Array.from({ length: 10 }, (_, i) => series({ pod: `pod-${i}` }));

  it('keeps whole series up to the byte cap, never zero when any series exists', () => {
    const oneSeriesBytes = Buffer.byteLength(JSON.stringify(many[0])) + 1;
    const { kept, dropped } = truncateSeries(many, 100, 2 + oneSeriesBytes * 3);
    expect(kept.length).toBe(3);
    expect(dropped).toBe(7);
    // Even a cap smaller than one series returns that one series, with the overrun visible in stats.
    expect(truncateSeries(many, 100, 10).kept.length).toBe(1);
  });

  it('applies the series cap independently of the byte cap', () => {
    expect(truncateSeries(many, 4)).toMatchObject({ dropped: 6 });
    expect(truncateSeries(many, 100).dropped).toBe(0);
  });
});

// --- get_firing_alerts ---------------------------------------------------------------------------

function amAlert(
  labels: Record<string, string>,
  startsAt = '2026-12-11T10:00:00.000Z',
  annotations: Record<string, string> = {},
): Record<string, unknown> {
  return { labels, annotations, startsAt, status: { state: 'active' } };
}

function amOk(alerts: Record<string, unknown>[]): Response {
  return new Response(JSON.stringify(alerts), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

const AM_ALERTS = [
  amAlert({ alertname: 'Watchdog', severity: 'none' }),
  amAlert({ alertname: 'InfoInhibitor', severity: 'none' }),
  amAlert({ alertname: 'KubeJobFailed', severity: 'warning', namespace: 'renovate', job_name: 'renovate-1' }, '2026-12-11T09:00:00.000Z', {
    summary: 'Job failed to complete. '.repeat(20),
  }),
  amAlert({ alertname: 'KubeJobFailed', severity: 'warning', namespace: 'renovate', job_name: 'renovate-2' }, '2026-12-11T11:00:00.000Z'),
  amAlert({ alertname: 'KubeJobFailed', severity: 'warning', namespace: 'media', job_name: 'import-resolver-1' }, '2026-12-11T12:00:00.000Z'),
];

describe('get_firing_alerts (alertmanager)', () => {
  it('groups by alertname, drops Watchdog/InfoInhibitor, and names what it dropped', async () => {
    fetchMock.mockResolvedValueOnce(amOk(AM_ALERTS));

    const result = (await getFiringAlerts.handler({})) as Record<string, unknown>;
    expect(result).toMatchObject({
      source: 'alertmanager',
      firingCount: 3,
      noiseSuppressed: ['Watchdog', 'InfoInhibitor'],
    });
    const alerts = result.alerts as Array<Record<string, unknown>>;
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      alertname: 'KubeJobFailed',
      state: 'firing',
      severity: 'warning',
      count: 3,
      namespaces: ['media', 'renovate'],
      since: '2026-12-11T09:00:00.000Z',
    });
    expect(String(alerts[0].summary).length).toBeLessThanOrEqual(200);

    const url = requestedUrls()[0];
    expect(url.origin).toBe(new URL(AM).origin);
    expect(url.pathname).toBe('/api/v2/alerts');
    expect(url.searchParams.get('silenced')).toBe('false');
  });

  it('includes the heartbeat alerts with includeNoise', async () => {
    fetchMock.mockResolvedValueOnce(amOk(AM_ALERTS));
    const result = (await getFiringAlerts.handler({ includeNoise: true })) as Record<string, unknown>;
    expect(result.firingCount).toBe(5);
    expect(result.noiseSuppressed).toBeUndefined();
    const names = (result.alerts as Array<{ alertname: string }>).map((a) => a.alertname);
    expect(names).toContain('Watchdog');
  });

  it('filters by alertname and namespace client-side, leaving the request URL constant', async () => {
    fetchMock.mockImplementation(() => Promise.resolve(amOk(AM_ALERTS)));

    const byNs = (await getFiringAlerts.handler({ namespace: 'media' })) as Record<string, unknown>;
    expect(byNs.firingCount).toBe(1);
    expect((byNs.alerts as Array<{ namespaces: string[] }>)[0].namespaces).toEqual(['media']);

    const byName = (await getFiringAlerts.handler({ alertname: 'NoSuchAlert' })) as Record<string, unknown>;
    expect(byName.firingCount).toBe(0);
    expect(byName.alerts).toEqual([]);

    for (const url of requestedUrls()) {
      expect(url.search).toBe('?active=true&silenced=false&inhibited=false');
    }
  });

  it('adds pending alerts from Prometheus with includePending', async () => {
    const pendingLabels = { alertname: 'NodeIOWaitSustained', severity: 'warning', namespace: 'monitoring' };
    fetchMock.mockImplementation((input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v2/alerts') return Promise.resolve(amOk(AM_ALERTS));
      const query = url.searchParams.get('query') ?? '';
      if (query.startsWith('ALERTS_FOR_STATE')) {
        return Promise.resolve(promOk('vector', [{ metric: pendingLabels, value: [1765450000, '1765449000'] }]));
      }
      return Promise.resolve(promOk('vector', [{ metric: { ...pendingLabels, alertstate: 'pending' }, value: [1765450000, '1'] }]));
    });

    const result = (await getFiringAlerts.handler({ includePending: true })) as Record<string, unknown>;
    expect(result).toMatchObject({ source: 'alertmanager', firingCount: 3, pendingCount: 1 });
    const pending = (result.alerts as Array<Record<string, unknown>>).find((a) => a.state === 'pending');
    expect(pending).toMatchObject({
      alertname: 'NodeIOWaitSustained',
      count: 1,
      since: new Date(1765449000 * 1000).toISOString(),
    });
    expect(String(result.notes)).toMatch(/pending alerts come from the Prometheus ALERTS metric/);
  });
});

describe('get_firing_alerts (prometheus fallback)', () => {
  it('falls back to the ALERTS metric when Alertmanager is unreachable, and says so', async () => {
    fetchMock.mockImplementation((input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/v2/alerts') return Promise.reject(new TypeError('fetch failed'));
      const query = url.searchParams.get('query') ?? '';
      if (query.startsWith('ALERTS_FOR_STATE')) {
        return Promise.resolve(
          promOk('vector', [
            { metric: { alertname: 'PiholeBothDown', severity: 'critical', namespace: 'pihole' }, value: [1765450000, '1765440000'] },
          ]),
        );
      }
      expect(query).toBe('ALERTS{alertstate="firing"}');
      return Promise.resolve(
        promOk('vector', [
          { metric: { alertname: 'PiholeBothDown', alertstate: 'firing', severity: 'critical', namespace: 'pihole' }, value: [1765450000, '1'] },
          { metric: { alertname: 'Watchdog', alertstate: 'firing', severity: 'none' }, value: [1765450000, '1'] },
        ]),
      );
    });

    const result = (await getFiringAlerts.handler({})) as Record<string, unknown>;
    expect(result).toMatchObject({
      source: 'prometheus-fallback',
      firingCount: 1,
      noiseSuppressed: ['Watchdog'],
    });
    expect(String(result.notes)).toMatch(/silenced or inhibited alerts cannot be excluded/);
    const alerts = result.alerts as Array<Record<string, unknown>>;
    expect(alerts[0]).toMatchObject({
      alertname: 'PiholeBothDown',
      severity: 'critical',
      since: new Date(1765440000 * 1000).toISOString(),
    });
    // The joined labels must not leak the alertstate pseudo-label.
    expect((alerts[0].sample as Record<string, string>).alertstate).toBeUndefined();
  });

  it('reports both services when Alertmanager and Prometheus are down', async () => {
    fetchMock.mockRejectedValue(new TypeError('fetch failed'));
    const result = (await getFiringAlerts.handler({})) as Record<string, unknown>;
    expect(result).toMatchObject({ error: true });
    expect(String(result.message)).toMatch(/Alertmanager/);
    expect(String(result.message)).toMatch(/Prometheus/);
  });
});

// --- scope and registration ----------------------------------------------------------------------

describe('scope and registration', () => {
  it('both tools are read-only cluster-ops tools, visible to the readonly key', () => {
    for (const tool of prometheusTools) {
      expect(tool.role).toBe('cluster-ops');
      expect(tool.readOnly).toBe(true);
    }
    const readonlyNames = toolsForScope('readonly', ['cluster-ops']).map((t) => t.name);
    expect(readonlyNames).toContain('prometheus_query');
    expect(readonlyNames).toContain('get_firing_alerts');
    // …and invisible on a server that does not expose cluster-ops.
    const mediaNames = toolsForScope('full', ['media']).map((t) => t.name);
    expect(mediaNames).not.toContain('prometheus_query');
  });
});

// --- client env validation -----------------------------------------------------------------------

describe('prometheus client env', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
    vi.resetModules();
  });

  it('refuses to load with a set-but-invalid URL (stops startup)', async () => {
    vi.resetModules();
    process.env.PROMETHEUS_URL = 'not a url';
    await expect(import('../clients/prometheus.js')).rejects.toThrow(/PROMETHEUS_URL/);

    vi.resetModules();
    process.env.PROMETHEUS_URL = saved.PROMETHEUS_URL ?? '';
    process.env.ALERTMANAGER_URL = 'ftp://nope:21';
    await expect(import('../clients/prometheus.js')).rejects.toThrow(/ALERTMANAGER_URL must be an http\(s\) URL/);
  });

  it('loads with unset, blank, or valid http(s) URLs', async () => {
    vi.resetModules();
    process.env.PROMETHEUS_URL = '';
    process.env.ALERTMANAGER_URL = 'https://am.example:9093';
    await expect(import('../clients/prometheus.js')).resolves.toBeDefined();
  });
});
