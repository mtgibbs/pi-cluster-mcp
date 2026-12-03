import { describe, it, expect, vi, beforeEach } from 'vitest';

// Regression tests for pod logs that happen to be valid JSON.
//
// @kubernetes/client-node 0.21 sends readNamespacedPodLog with `json: true`, so the HTTP library
// JSON.parses any log body that parses: a pod that has logged a single JSON line (a structured
// logger, early in its life) comes back as an object, not a string. get_pod_logs then failed with
// "output.split is not a function" (seen on agents/agent-runner, 2026-12-02), and get_job_logs
// returned the parsed object. Logs must always reach the caller as the log text.

const readNamespacedPodLog = vi.fn();
const listNamespacedPod = vi.fn();
const readNamespacedJob = vi.fn();

vi.mock('@kubernetes/client-node', () => {
  class KubeConfig {
    loadFromCluster(): void {}
    loadFromDefault(): void {}
    makeApiClient(): unknown {
      return { readNamespacedPodLog, listNamespacedPod, readNamespacedJob };
    }
  }
  class Metrics {}
  return { KubeConfig, Metrics, CoreV1Api: class {}, AppsV1Api: class {}, CustomObjectsApi: class {}, BatchV1Api: class {} };
});

const { podLogText } = await import('../utils/pod-log.js');
const { readPodLog } = await import('../clients/kubernetes.js');
const { tools } = await import('../tools/index.js');
const handler = (name: string): (typeof tools)[number]["handler"] => tools.find((t) => t.name === name)!.handler;

type Result = Record<string, unknown>;

const POD = 'agent-runner-75df96bc79-65pmk';
const JSON_LINE = '{"level":"info","msg":"runner started","version":"0.5.0"}';
// What the client hands back for that log: the line, already JSON-parsed.
const PARSED: unknown = JSON.parse(JSON_LINE);

beforeEach(() => {
  vi.clearAllMocks();
  listNamespacedPod.mockResolvedValue({ body: { items: [{ metadata: { name: POD }, status: { phase: 'Succeeded' } }] } });
});

describe('podLogText', () => {
  it('passes text through unchanged', () => {
    expect(podLogText('a\nb\n')).toBe('a\nb\n');
    expect(podLogText('')).toBe('');
  });

  it('maps an empty body to an empty string', () => {
    expect(podLogText(undefined)).toBe('');
    expect(podLogText(null)).toBe('');
  });

  it('turns a body the client parsed as JSON back into its text', () => {
    expect(podLogText(PARSED)).toBe(JSON_LINE);
    expect(podLogText([1, 2])).toBe('[1,2]');
    expect(podLogText(42)).toBe('42');
    expect(podLogText(true)).toBe('true');
    expect(podLogText(false)).toBe('false');
    expect(podLogText(0)).toBe('0');
  });
});

describe('readPodLog', () => {
  it('returns a string when the client hands back a parsed JSON object', async () => {
    readNamespacedPodLog.mockResolvedValue({ body: PARSED });
    await expect(readPodLog('agents', POD, { tailLines: 50 })).resolves.toBe(JSON_LINE);
  });

  it('returns plain text unchanged', async () => {
    readNamespacedPodLog.mockResolvedValue({ body: 'line one\nline two\n' });
    await expect(readPodLog('agents', POD)).resolves.toBe('line one\nline two\n');
  });
});

describe('get_pod_logs', () => {
  it('returns the log of a pod whose whole log is one JSON line', async () => {
    readNamespacedPodLog.mockResolvedValue({ body: PARSED });
    const res = (await handler('get_pod_logs')({ namespace: 'agents', pod: 'agent-runner', lines: 50 })) as Result;
    expect(res.error).toBeUndefined();
    expect(res).toMatchObject({ namespace: 'agents', pod: POD, lineCount: 1, truncated: false, logs: JSON_LINE });
  });

  it('still counts lines of an ordinary multi-line log', async () => {
    readNamespacedPodLog.mockResolvedValue({ body: '{"a":1}\n{"b":2}\n' });
    const res = (await handler('get_pod_logs')({ namespace: 'agents', pod: POD })) as Result;
    expect(res).toMatchObject({ lineCount: 2, logs: '{"a":1}\n{"b":2}\n' });
  });
});

describe('get_job_logs', () => {
  it('returns a JSON-parsed pod log as text', async () => {
    readNamespacedJob.mockResolvedValue({
      body: { metadata: { name: 'job-1' }, status: { succeeded: 1 } },
    });
    readNamespacedPodLog.mockResolvedValue({ body: PARSED });
    const res = (await handler('get_job_logs')({ namespace: 'agents', job: 'job-1' })) as Result;
    const pods = res.pods as Array<Record<string, unknown>>;
    expect(pods).toHaveLength(1);
    expect(pods[0].logs).toBe(JSON_LINE);
  });
});
