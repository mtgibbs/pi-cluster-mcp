import type { ClientEnv } from '../utils/client-env.js';

// Env vars this client reads. Both are optional: the defaults are the in-cluster ClusterIP service
// DNS names of the kube-prometheus-stack release (verified against the live cluster 2026-12-11).
export const ENV: ClientEnv = { required: [], optional: ['PROMETHEUS_URL', 'ALERTMANAGER_URL'] };

// Read-only Prometheus / Alertmanager HTTP client.
//
// The base URLs come from env or the defaults below — NEVER from tool input — and the endpoint
// paths are hard-coded: GET /api/v1/query, GET /api/v1/query_range (Prometheus) and
// GET /api/v2/alerts (Alertmanager). Nothing here can reload config, touch the TSDB admin API,
// or create silences.

const DEFAULT_PROMETHEUS_URL = 'http://kube-prometheus-kube-prome-prometheus.monitoring:9090';
const DEFAULT_ALERTMANAGER_URL = 'http://kube-prometheus-kube-prome-alertmanager.monitoring:9093';

// A set-but-unusable URL is a deployment mistake; fail at startup (module load) rather than
// answering every call with a confusing fetch error. Unset/blank falls back to the default.
function resolveBaseUrl(name: string, value: string | undefined, fallback: string): string {
  if (value === undefined || value.trim() === '') return fallback;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid URL: ${JSON.stringify(value)}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${name} must be an http(s) URL, got ${parsed.protocol}//`);
  }
  // Strip any trailing slash so path concatenation below stays canonical.
  return value.replace(/\/+$/, '');
}

const PROMETHEUS_URL = resolveBaseUrl('PROMETHEUS_URL', process.env.PROMETHEUS_URL, DEFAULT_PROMETHEUS_URL);
const ALERTMANAGER_URL = resolveBaseUrl('ALERTMANAGER_URL', process.env.ALERTMANAGER_URL, DEFAULT_ALERTMANAGER_URL);

// Prometheus-side query timeout; the client-side timeout is slightly larger so Prometheus's own
// timeout error (which names the query) wins over a bare abort. This Prometheus runs with a 1-CPU
// limit on a Pi and has shown transient probe timeouts under load — do not raise these.
const PROMETHEUS_QUERY_TIMEOUT = '10s';
const CLIENT_TIMEOUT_MS = 15_000;
const ALERTMANAGER_TIMEOUT_MS = 10_000;

/** A non-2xx answer from Prometheus/Alertmanager, carrying the body's structured error fields. */
export class UpstreamHttpError extends Error {
  constructor(
    public readonly service: 'prometheus' | 'alertmanager',
    public readonly status: number,
    public readonly errorType: string | undefined,
    detail: string,
  ) {
    super(detail);
    this.name = 'UpstreamHttpError';
  }
}

interface PrometheusEnvelope {
  status: 'success' | 'error';
  data?: PrometheusData;
  warnings?: string[];
  errorType?: string;
  error?: string;
}

export interface PrometheusSeries {
  metric: Record<string, string>;
  value?: [number, string];
  values?: Array<[number, string]>;
}

export interface PrometheusData {
  resultType: 'vector' | 'matrix' | 'scalar' | 'string';
  result: PrometheusSeries[] | [number, string];
}

export interface PrometheusQueryResult {
  data: PrometheusData;
  warnings: string[];
  /** Byte length of the raw HTTP body, before any truncation by the caller. */
  bytesReturned: number;
}

async function prometheusGet(path: '/api/v1/query' | '/api/v1/query_range', params: URLSearchParams): Promise<PrometheusQueryResult> {
  params.set('timeout', PROMETHEUS_QUERY_TIMEOUT);
  let response: Response;
  try {
    response = await fetch(`${PROMETHEUS_URL}${path}?${params.toString()}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(CLIENT_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `Prometheus request to ${PROMETHEUS_URL}${path} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const raw = await response.text();
  let body: PrometheusEnvelope | undefined;
  try {
    body = JSON.parse(raw) as PrometheusEnvelope;
  } catch {
    body = undefined;
  }

  if (!response.ok || body === undefined || body.status !== 'success' || body.data === undefined) {
    const truncatedRaw = raw.length > 300 ? `${raw.slice(0, 300)}…` : raw;
    const detail = body?.error ?? (truncatedRaw || response.statusText);
    throw new UpstreamHttpError(
      'prometheus',
      response.status,
      body?.errorType,
      `Prometheus ${path} answered ${response.status}${body?.errorType ? ` (${body.errorType})` : ''}: ${detail}`,
    );
  }

  return { data: body.data, warnings: body.warnings ?? [], bytesReturned: Buffer.byteLength(raw) };
}

/** Instant query. `time` is passed through verbatim (Prometheus accepts RFC3339 or unix seconds). */
export async function instantQuery(query: string, time?: string): Promise<PrometheusQueryResult> {
  const params = new URLSearchParams({ query });
  if (time !== undefined) params.set('time', time);
  return prometheusGet('/api/v1/query', params);
}

/** Range query. `start`/`end`/`step` are passed through verbatim; the tool validates them first. */
export async function rangeQuery(query: string, start: string, end: string, step: string): Promise<PrometheusQueryResult> {
  const params = new URLSearchParams({ query, start, end, step });
  return prometheusGet('/api/v1/query_range', params);
}

export interface AlertmanagerAlert {
  labels: Record<string, string>;
  annotations?: Record<string, string>;
  startsAt?: string;
  status?: { state?: string; silencedBy?: string[]; inhibitedBy?: string[] };
}

/**
 * Active, unsilenced, uninhibited alerts from Alertmanager. The query string is constant; any
 * narrower filtering happens in the tool, so the request URL never varies with tool input.
 */
export async function getAlertmanagerAlerts(): Promise<AlertmanagerAlert[]> {
  const path = '/api/v2/alerts?active=true&silenced=false&inhibited=false';
  let response: Response;
  try {
    response = await fetch(`${ALERTMANAGER_URL}${path}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(ALERTMANAGER_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(
      `Alertmanager request to ${ALERTMANAGER_URL}${path} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!response.ok) {
    const raw = await response.text();
    throw new UpstreamHttpError(
      'alertmanager',
      response.status,
      undefined,
      `Alertmanager ${path} answered ${response.status}: ${raw.length > 300 ? `${raw.slice(0, 300)}…` : raw || response.statusText}`,
    );
  }

  return (await response.json()) as AlertmanagerAlert[];
}
