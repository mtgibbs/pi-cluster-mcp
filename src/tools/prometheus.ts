import type { Tool } from './index.js';
import {
  getAlertmanagerAlerts,
  instantQuery,
  rangeQuery,
  UpstreamHttpError,
  type AlertmanagerAlert,
  type PrometheusQueryResult,
  type PrometheusSeries,
} from '../clients/prometheus.js';
import { createError, validationError, type ToolError } from '../utils/errors.js';
import { capList, type Capped } from '../utils/summary.js';

// Read-only Prometheus / Alertmanager tools. Born of a session where "any firing alerts?" took
// ~40 blind size-oracle probes because no tool returned a query body (pi-cluster spec, 2026-12-11).

// --- prometheus_query ----------------------------------------------------------------------------

const MAX_QUERY_BYTES = 2048;
const MAX_RESPONSE_BYTES = 256 * 1024;
const DEFAULT_MAX_SERIES = 100;
const HARD_MAX_SERIES = 500;
const MAX_RANGE_POINTS = 500;

// "30", "30s", "5m", "1.5h" — a plain number means seconds, like Prometheus itself accepts.
const STEP_PATTERN = /^(\d+(?:\.\d+)?)(ms|s|m|h|d|w|y)?$/;
const STEP_SECONDS: Record<string, number> = {
  ms: 0.001, s: 1, m: 60, h: 3600, d: 86400, w: 604800, y: 31536000,
};

/** Step in seconds, or undefined if unparseable. */
export function parseStep(step: string): number | undefined {
  const m = STEP_PATTERN.exec(step.trim());
  if (!m) return undefined;
  const seconds = parseFloat(m[1]) * STEP_SECONDS[m[2] ?? 's'];
  return seconds > 0 ? seconds : undefined;
}

/** RFC3339 or unix seconds → epoch seconds, or undefined if unparseable. */
export function parseTime(value: string): number | undefined {
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return parseFloat(trimmed);
  const ms = Date.parse(trimmed);
  return Number.isNaN(ms) ? undefined : ms / 1000;
}

interface QueryParams {
  query: string;
  time?: string;
  start?: string;
  end?: string;
  step?: string;
  maxSeries: number;
}

function validateQueryParams(params: Record<string, unknown>): QueryParams | ToolError {
  const { query, time, start, end, step, maxSeries } = params;

  if (typeof query !== 'string' || query.trim() === '') {
    return validationError('query is required and must be a non-empty PromQL string');
  }
  if (Buffer.byteLength(query) > MAX_QUERY_BYTES) {
    return validationError(`query is ${Buffer.byteLength(query)} bytes; the limit is ${MAX_QUERY_BYTES}`);
  }

  for (const [name, value] of Object.entries({ time, start, end, step })) {
    if (value !== undefined && typeof value !== 'string') {
      return validationError(`${name} must be a string (RFC3339, unix seconds, or a duration for step)`);
    }
  }

  const rangeGiven = [start, end, step].filter((v) => v !== undefined).length;
  if (rangeGiven > 0 && rangeGiven < 3) {
    return validationError('a range query needs all three of start, end and step; an instant query takes none of them');
  }
  if (rangeGiven > 0 && time !== undefined) {
    return validationError('time is for instant queries; it cannot be combined with start/end/step');
  }

  if (rangeGiven === 3) {
    const startEpoch = parseTime(start as string);
    const endEpoch = parseTime(end as string);
    if (startEpoch === undefined) return validationError(`start is not RFC3339 or unix seconds: ${JSON.stringify(start)}`);
    if (endEpoch === undefined) return validationError(`end is not RFC3339 or unix seconds: ${JSON.stringify(end)}`);
    if (endEpoch <= startEpoch) return validationError('end must be after start');
    const stepSeconds = parseStep(step as string);
    if (stepSeconds === undefined) {
      return validationError(`step is not a duration (30s, 5m, 1h) or seconds: ${JSON.stringify(step)}`);
    }
    const points = (endEpoch - startEpoch) / stepSeconds;
    if (points > MAX_RANGE_POINTS) {
      return validationError(
        `this range is ${Math.ceil(points)} points per series; the limit is ${MAX_RANGE_POINTS} — widen step to at least ${Math.ceil((endEpoch - startEpoch) / MAX_RANGE_POINTS)}s`,
      );
    }
  } else if (time !== undefined && parseTime(time as string) === undefined) {
    return validationError(`time is not RFC3339 or unix seconds: ${JSON.stringify(time)}`);
  }

  let series = DEFAULT_MAX_SERIES;
  if (maxSeries !== undefined) {
    if (typeof maxSeries !== 'number' || !Number.isInteger(maxSeries) || maxSeries < 1 || maxSeries > HARD_MAX_SERIES) {
      return validationError(`maxSeries must be an integer between 1 and ${HARD_MAX_SERIES}`);
    }
    series = maxSeries;
  }

  return {
    query,
    time: time as string | undefined,
    start: start as string | undefined,
    end: end as string | undefined,
    step: step as string | undefined,
    maxSeries: series,
  };
}

function upstreamError(error: unknown): ToolError & { status?: number; errorType?: string } {
  if (error instanceof UpstreamHttpError) {
    return {
      ...createError(error.service === 'prometheus' ? 'PROMETHEUS_ERROR' : 'ALERTMANAGER_ERROR', error.message),
      status: error.status,
      ...(error.errorType !== undefined ? { errorType: error.errorType } : {}),
    };
  }
  const message = error instanceof Error ? error.message : JSON.stringify(error);
  return createError('UPSTREAM_UNREACHABLE', message);
}

/**
 * Keep whole series from the front until both caps are met. A truncated answer says so and how
 * many series were dropped — it never returns a partially-parsed series.
 */
export function truncateSeries(
  all: PrometheusSeries[],
  maxSeries: number,
  maxBytes: number = MAX_RESPONSE_BYTES,
): { kept: PrometheusSeries[]; dropped: number } {
  const kept: PrometheusSeries[] = [];
  let bytes = 2; // the enclosing []
  for (const series of all) {
    if (kept.length >= maxSeries) break;
    bytes += Buffer.byteLength(JSON.stringify(series)) + 1;
    if (bytes > maxBytes && kept.length > 0) break;
    kept.push(series);
  }
  return { kept, dropped: all.length - kept.length };
}

const prometheusQuery: Tool = {
  name: 'prometheus_query',
  role: 'cluster-ops',
  readOnly: true,
  description:
    'Run one read-only PromQL query against the cluster Prometheus and return the parsed result. ' +
    'Instant by default; pass start+end+step together for a range query. Results are capped ' +
    `(${DEFAULT_MAX_SERIES} series by default, ${MAX_RESPONSE_BYTES / 1024} KiB) with a truncation flag. ` +
    'For "what alerts are firing?", prefer get_firing_alerts.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: `PromQL expression (max ${MAX_QUERY_BYTES} bytes)` },
      time: { type: 'string', description: 'Instant query evaluation time: RFC3339 or unix seconds. Default: now.' },
      start: { type: 'string', description: 'Range start (RFC3339 or unix seconds). Requires end and step.' },
      end: { type: 'string', description: 'Range end (RFC3339 or unix seconds). Requires start and step.' },
      step: { type: 'string', description: 'Range resolution: seconds or a duration ("30s", "5m"). Requires start and end.' },
      maxSeries: {
        type: 'number',
        description: `Cap on returned series. Default ${DEFAULT_MAX_SERIES}, max ${HARD_MAX_SERIES}.`,
      },
    },
    required: ['query'],
  },
  handler: async (params) => {
    const parsed = validateQueryParams(params);
    if ('error' in parsed) return parsed;

    let result: PrometheusQueryResult;
    try {
      result =
        parsed.start !== undefined
          ? await rangeQuery(parsed.query, parsed.start, parsed.end as string, parsed.step as string)
          : await instantQuery(parsed.query, parsed.time);
    } catch (error) {
      return upstreamError(error);
    }

    const { resultType, result: data } = result.data;
    if (resultType === 'scalar' || resultType === 'string') {
      return {
        resultType,
        result: data,
        stats: { seriesReturned: 1, seriesTruncated: false, bytesReturned: result.bytesReturned },
        warnings: result.warnings,
      };
    }

    const series = data as PrometheusSeries[];
    const { kept, dropped } = truncateSeries(series, parsed.maxSeries);
    return {
      resultType,
      result: kept,
      stats: {
        seriesReturned: kept.length,
        seriesTruncated: dropped > 0,
        ...(dropped > 0 ? { seriesDropped: dropped, hint: 'Narrow the query or aggregate (count by/sum by) to see the rest.' } : {}),
        bytesReturned: result.bytesReturned,
      },
      warnings: result.warnings,
    };
  },
};

// --- get_firing_alerts ---------------------------------------------------------------------------

const NOISE_ALERTS = ['Watchdog', 'InfoInhibitor'];
const MAX_ALERT_GROUPS = 50;
const MAX_SAMPLE_LABELS = 10;
const MAX_SUMMARY_CHARS = 200;

interface AlertInstance {
  labels: Record<string, string>;
  state: 'firing' | 'pending';
  since?: string;
  summary?: string;
}

interface AlertGroup {
  alertname: string;
  state: 'firing' | 'pending';
  severity?: string;
  count: number;
  namespaces: string[];
  since?: string;
  sample: Record<string, string>;
  summary?: string;
}

function groupInstances(instances: AlertInstance[]): AlertGroup[] {
  const groups = new Map<string, { instances: AlertInstance[]; state: 'firing' | 'pending' }>();
  for (const instance of instances) {
    const key = `${instance.state}\u0000${instance.labels.alertname ?? ''}`;
    const group = groups.get(key);
    if (group) group.instances.push(instance);
    else groups.set(key, { instances: [instance], state: instance.state });
  }

  const result: AlertGroup[] = [];
  for (const { instances: members, state } of groups.values()) {
    const first = members[0];
    const namespaces = [...new Set(members.map((m) => m.labels.namespace).filter((n): n is string => n !== undefined))].sort();
    const since = members
      .map((m) => m.since)
      .filter((s): s is string => s !== undefined)
      .sort()[0];
    const sample = Object.fromEntries(Object.entries(first.labels).sort(([a], [b]) => a.localeCompare(b)).slice(0, MAX_SAMPLE_LABELS));
    result.push({
      alertname: first.labels.alertname ?? '(none)',
      state,
      ...(first.labels.severity !== undefined ? { severity: first.labels.severity } : {}),
      count: members.length,
      namespaces,
      ...(since !== undefined ? { since } : {}),
      sample,
      ...(first.summary !== undefined ? { summary: first.summary.slice(0, MAX_SUMMARY_CHARS) } : {}),
    });
  }
  // Firing before pending, then biggest groups first.
  return result.sort(
    (a, b) => (a.state === b.state ? b.count - a.count || a.alertname.localeCompare(b.alertname) : a.state === 'firing' ? -1 : 1),
  );
}

function fromAlertmanager(alerts: AlertmanagerAlert[]): AlertInstance[] {
  return alerts.map((alert) => ({
    labels: alert.labels,
    state: 'firing' as const,
    ...(alert.startsAt !== undefined ? { since: alert.startsAt } : {}),
    ...(alert.annotations?.summary !== undefined || alert.annotations?.description !== undefined
      ? { summary: alert.annotations.summary ?? alert.annotations.description }
      : {}),
  }));
}

/** Join ALERTS series with ALERTS_FOR_STATE (active-since epochs) on their shared labels. */
function fromPrometheusAlerts(alertSeries: PrometheusSeries[], forStateSeries: PrometheusSeries[]): AlertInstance[] {
  const sinceByKey = new Map<string, number>();
  for (const series of forStateSeries) {
    if (series.value === undefined) continue;
    sinceByKey.set(JSON.stringify(Object.entries(series.metric).sort()), parseFloat(series.value[1]));
  }
  return alertSeries.map((series) => {
    const { alertstate, __name__, ...labels } = series.metric;
    void __name__;
    const epoch = sinceByKey.get(JSON.stringify(Object.entries(labels).sort()));
    return {
      labels,
      state: alertstate === 'pending' ? ('pending' as const) : ('firing' as const),
      ...(epoch !== undefined ? { since: new Date(epoch * 1000).toISOString() } : {}),
    };
  });
}

function matchesFilters(instance: AlertInstance, alertname?: string, namespace?: string): boolean {
  if (alertname !== undefined && instance.labels.alertname !== alertname) return false;
  if (namespace !== undefined && instance.labels.namespace !== namespace) return false;
  return true;
}

const getFiringAlerts: Tool = {
  name: 'get_firing_alerts',
  role: 'cluster-ops',
  readOnly: true,
  description:
    'What alerts are firing? One call, grouped by alertname with counts, namespaces, severity and ' +
    'start times. Reads Alertmanager (active, unsilenced, uninhibited); falls back to the Prometheus ' +
    'ALERTS metric if Alertmanager is down. Watchdog/InfoInhibitor are dropped unless includeNoise.',
  inputSchema: {
    type: 'object',
    properties: {
      includeNoise: {
        type: 'boolean',
        default: false,
        description: `Include the always-firing ${NOISE_ALERTS.join('/')} heartbeat alerts.`,
      },
      includePending: {
        type: 'boolean',
        default: false,
        description: 'Also list pending (for-pending) alerts, from the Prometheus ALERTS metric.',
      },
      alertname: { type: 'string', description: 'Only this alertname (exact match).' },
      namespace: { type: 'string', description: 'Only alerts labelled with this namespace (exact match).' },
    },
  },
  handler: async (params) => {
    const includeNoise = params.includeNoise === true;
    const includePending = params.includePending === true;
    const alertname = typeof params.alertname === 'string' ? params.alertname : undefined;
    const namespace = typeof params.namespace === 'string' ? params.namespace : undefined;

    const notes: string[] = [];
    let source: 'alertmanager' | 'prometheus-fallback' = 'alertmanager';
    let instances: AlertInstance[];

    try {
      instances = fromAlertmanager(await getAlertmanagerAlerts());
      if (includePending) {
        // Alertmanager only ever holds firing alerts; pending lives in the ALERTS metric.
        try {
          const [pending, forState] = await Promise.all([
            instantQuery('ALERTS{alertstate="pending"}'),
            instantQuery('ALERTS_FOR_STATE'),
          ]);
          instances = instances.concat(
            fromPrometheusAlerts(pending.data.result as PrometheusSeries[], forState.data.result as PrometheusSeries[]),
          );
          notes.push('pending alerts come from the Prometheus ALERTS metric and have no summaries');
        } catch (error) {
          notes.push(`pending alerts unavailable: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (alertmanagerError) {
      // Alertmanager itself may be the outage; the ALERTS metric still answers the question.
      source = 'prometheus-fallback';
      try {
        const selector = includePending ? 'ALERTS{alertstate=~"firing|pending"}' : 'ALERTS{alertstate="firing"}';
        const [alerts, forState] = await Promise.all([instantQuery(selector), instantQuery('ALERTS_FOR_STATE')]);
        instances = fromPrometheusAlerts(alerts.data.result as PrometheusSeries[], forState.data.result as PrometheusSeries[]);
      } catch (prometheusError) {
        return {
          ...upstreamError(prometheusError),
          message: `Alertmanager and Prometheus both unreachable. Alertmanager: ${
            alertmanagerError instanceof Error ? alertmanagerError.message : String(alertmanagerError)
          }. Prometheus: ${prometheusError instanceof Error ? prometheusError.message : String(prometheusError)}.`,
        };
      }
      notes.push(
        'Alertmanager unreachable: listing from the Prometheus ALERTS metric — silenced or inhibited alerts cannot be excluded, and summaries are unavailable',
      );
    }

    instances = instances.filter((i) => matchesFilters(i, alertname, namespace));

    const noisePresent = NOISE_ALERTS.filter((name) => instances.some((i) => i.labels.alertname === name));
    if (!includeNoise) {
      instances = instances.filter((i) => !NOISE_ALERTS.includes(i.labels.alertname ?? ''));
    }

    const groups = groupInstances(instances);
    const capped: Capped<AlertGroup> = capList(groups, MAX_ALERT_GROUPS, 'Filter by namespace or alertname to see the rest.');

    return {
      source,
      firingCount: instances.filter((i) => i.state === 'firing').length,
      ...(includePending ? { pendingCount: instances.filter((i) => i.state === 'pending').length } : {}),
      ...(!includeNoise && noisePresent.length > 0 ? { noiseSuppressed: noisePresent } : {}),
      ...(notes.length > 0 ? { notes } : {}),
      alerts: capped.items,
      ...(capped.truncated ? { truncated: capped.truncated } : {}),
    };
  },
};

export const prometheusTools: Tool[] = [prometheusQuery, getFiringAlerts];
