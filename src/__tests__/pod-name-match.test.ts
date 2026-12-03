import { describe, it, expect, vi, beforeEach } from 'vitest';

// describe_resource(kind=pod) and get_pod_logs resolve pod names the same way: an exact name
// wins, otherwise the first pod (in list order) whose name starts with the input. get_pod_logs
// also reports which pod it read (matchedPod) and how many pods matched (matches).

const listNamespacedPod = vi.fn();
const readNamespacedPod = vi.fn();
const readNamespacedPodLog = vi.fn();

vi.mock('@kubernetes/client-node', () => {
  class KubeConfig {
    loadFromCluster(): void {}
    loadFromDefault(): void {}
    makeApiClient(): unknown {
      return { listNamespacedPod, readNamespacedPod, readNamespacedPodLog };
    }
  }
  class Metrics {}
  return { KubeConfig, Metrics, CoreV1Api: class {}, AppsV1Api: class {}, CustomObjectsApi: class {}, BatchV1Api: class {} };
});

const { tools } = await import('../tools/index.js');
const handler = (name: string): (typeof tools)[number]['handler'] => tools.find((t) => t.name === name)!.handler;
const describeResource = handler('describe_resource');
const getPodLogs = handler('get_pod_logs');

type Result = Record<string, unknown>;

const pods = (ns: string, names: string[]): void => {
  listNamespacedPod.mockResolvedValue({ body: { items: names.map((name) => ({ metadata: { name, namespace: ns } })) } });
};

const IMMICH = ['immich-server-78fd555df4-82rsz', 'immich-server-5c9d-aaaaa', 'immich-machine-learning-x'];

// The first argument the mocked API method was called with.
type Call = unknown[];
const firstArg = (mock: { mock: { calls: Call[] } }): unknown => mock.mock.calls[0]?.[0];

beforeEach(() => {
  vi.clearAllMocks();
  readNamespacedPod.mockImplementation((name: string, namespace: string) =>
    Promise.resolve({
      body: { metadata: { name, namespace }, status: { phase: 'Running' }, spec: { containers: [] } },
    })
  );
  readNamespacedPodLog.mockResolvedValue({ body: 'line one\n' });
});

describe('describe_resource pod name resolution', () => {
  it('resolves a pod-name prefix to the matching pod', async () => {
    pods('monitoring', [
      'kube-prometheus-operator-7c9d-x1',
      'kube-prometheus-kube-state-metrics-bd86b986b-b6lsg',
      'grafana-1',
    ]);

    const out = (await describeResource({ kind: 'pod', namespace: 'monitoring', name: 'kube-prometheus-kube-state-metrics' })) as Result;

    expect(out.error).toBeUndefined();
    expect(out.name).toBe('kube-prometheus-kube-state-metrics-bd86b986b-b6lsg');
    expect(readNamespacedPod).toHaveBeenCalledTimes(1);
    expect(firstArg(readNamespacedPod)).toBe('kube-prometheus-kube-state-metrics-bd86b986b-b6lsg');
  });

  it('reads the first listed pod when a prefix matches several', async () => {
    pods('immich', IMMICH);

    const out = (await describeResource({ kind: 'pod', namespace: 'immich', name: 'immich-server' })) as Result;

    expect(out.error).toBeUndefined();
    expect(out.name).toBe('immich-server-78fd555df4-82rsz');
    expect(readNamespacedPod).toHaveBeenCalledTimes(1);
    expect(firstArg(readNamespacedPod)).toBe('immich-server-78fd555df4-82rsz');
  });

  it('prefers an exact name over a longer sibling', async () => {
    pods('web', ['web-abc', 'web']);

    const out = (await describeResource({ kind: 'pod', namespace: 'web', name: 'web' })) as Result;

    expect(out.name).toBe('web');
    expect(firstArg(readNamespacedPod)).toBe('web');
  });

  it('keeps the k8s error when nothing matches exactly or by prefix', async () => {
    pods('monitoring', ['grafana-1']);
    readNamespacedPod.mockRejectedValue(new Error('pods "nope" not found'));

    const out = (await describeResource({ kind: 'pod', namespace: 'monitoring', name: 'nope' })) as Result;

    expect(out).toEqual({ error: true, code: 'K8S_ERROR', message: 'pods "nope" not found' });
  });

  it('does not match a name that only occurs mid-name', async () => {
    pods('immich', IMMICH);
    readNamespacedPod.mockRejectedValue(new Error('pods "server-78fd" not found'));

    const out = (await describeResource({ kind: 'pod', namespace: 'immich', name: 'server-78fd' })) as Result;

    expect(out).toEqual({ error: true, code: 'K8S_ERROR', message: 'pods "server-78fd" not found' });
    expect(firstArg(readNamespacedPod)).toBe('server-78fd');
  });
});

describe('get_pod_logs matchedPod and matches', () => {
  it('reports the pod it read and the number of prefix matches', async () => {
    pods('immich', IMMICH);

    const out = (await getPodLogs({ namespace: 'immich', pod: 'immich-server' })) as Result;

    expect(out.error).toBeUndefined();
    expect(out.pod).toBe('immich-server-78fd555df4-82rsz');
    expect(out.matchedPod).toBe('immich-server-78fd555df4-82rsz');
    expect(out.matches).toBe(2);
    expect(firstArg(readNamespacedPodLog)).toBe('immich-server-78fd555df4-82rsz');
  });

  it('matches a non-DNS-1123 prefix', async () => {
    pods('immich', IMMICH);

    const out = (await getPodLogs({ namespace: 'immich', pod: 'immich-server-' })) as Result;

    expect(out.error).toBeUndefined();
    expect(out.matchedPod).toBe('immich-server-78fd555df4-82rsz');
    expect(out.matches).toBe(2);
  });

  it('reports matches=1 for an exact name', async () => {
    pods('immich', IMMICH);

    const out = (await getPodLogs({ namespace: 'immich', pod: 'immich-machine-learning-x' })) as Result;

    expect(out.matchedPod).toBe('immich-machine-learning-x');
    expect(out.matches).toBe(1);
  });

  it('prefers an exact name over a longer sibling', async () => {
    pods('web', ['web-abc', 'web']);

    const out = (await getPodLogs({ namespace: 'web', pod: 'web' })) as Result;

    expect(out.matchedPod).toBe('web');
    expect(out.matches).toBe(1);
  });

  it('reports matches=0 when it falls through to the input as given', async () => {
    pods('immich', IMMICH);

    const out = (await getPodLogs({ namespace: 'immich', pod: 'ghost' })) as Result;

    expect(out.error).toBeUndefined();
    expect(out.pod).toBe('ghost');
    expect(out.matchedPod).toBe('ghost');
    expect(out.matches).toBe(0);
  });

  it('keeps the other response fields', async () => {
    pods('immich', IMMICH);

    const out = (await getPodLogs({ namespace: 'immich', pod: 'immich-server-5c9d-aaaaa' })) as Result;

    expect(out).toEqual(
      expect.objectContaining({
        namespace: 'immich',
        pod: 'immich-server-5c9d-aaaaa',
        lineCount: 1,
        truncated: false,
        logs: 'line one\n',
      })
    );
  });

  it('does not match a name that only occurs mid-name', async () => {
    pods('immich', IMMICH);
    readNamespacedPodLog.mockRejectedValue(new Error('pods "server-78fd" not found'));

    const out = (await getPodLogs({ namespace: 'immich', pod: 'server-78fd' })) as Result;

    expect(out).toEqual({ error: true, code: 'K8S_ERROR', message: 'pods "server-78fd" not found' });
    expect(firstArg(readNamespacedPodLog)).toBe('server-78fd');
  });

  it('returns NOT_FOUND for an unmatched non-DNS-1123 input without reading logs', async () => {
    pods('immich', IMMICH);

    const out = (await getPodLogs({ namespace: 'immich', pod: 'zzz-' })) as Result;

    expect(out).toEqual({ error: true, code: 'NOT_FOUND', message: "Pod matching 'zzz-' in namespace 'immich' not found" });
    expect(readNamespacedPodLog).not.toHaveBeenCalled();
  });
});

describe('resolvePod input validation (shared by both tools)', { concurrent: false }, () => {
  // vi.clearAllMocks() in beforeEach drops the mockResolvedValue, so re-stub the list sink.
  const twoPods = (): void => {
    listNamespacedPod.mockResolvedValue({
      body: { items: ['immich-server-78fd555df4-82rsz', 'immich-server-5c9d-aaaaa'].map((name) => ({ metadata: { name, namespace: 'immich' } })) },
    });
  };

  const unsafe = ['../../etc', 'a;rm -rf /', '$(reboot)', 'a b', 'foo/bar', 'a`x`', "a'b", 'foo.bar', 'Foo'];

  it.each(unsafe)('rejects the pod input %j before any Kubernetes call', async (bad) => {
    twoPods();

    const out = (await getPodLogs({ namespace: 'immich', pod: bad })) as Result;

    expect(out).toEqual({
      error: true,
      code: 'VALIDATION_ERROR',
      message: 'Invalid pod name. Must be a DNS-1123 pod name or a prefix of one (lowercase alphanumeric and hyphens)',
    });
    expect(listNamespacedPod).not.toHaveBeenCalled();
    expect(readNamespacedPodLog).not.toHaveBeenCalled();
  });

  it.each(unsafe)('rejects the namespace %j before any Kubernetes call', async (bad) => {
    twoPods();

    const out = (await getPodLogs({ namespace: bad, pod: 'immich-server' })) as Result;

    expect(out.error).toBe(true);
    expect(out.code).toBe('VALIDATION_ERROR');
    expect(listNamespacedPod).not.toHaveBeenCalled();
    expect(readNamespacedPodLog).not.toHaveBeenCalled();
  });

  it.each(unsafe)('describe_resource rejects the pod name %j before any Kubernetes call', async (bad) => {
    twoPods();

    const out = (await describeResource({ kind: 'pod', namespace: 'immich', name: bad })) as Result;

    expect(out.error).toBe(true);
    expect(out.code).toBe('VALIDATION_ERROR');
    expect(listNamespacedPod).not.toHaveBeenCalled();
    expect(readNamespacedPod).not.toHaveBeenCalled();
  });

  it('accepts the trailing-hyphen prefix that a DNS-1123 name check would reject', async () => {
    twoPods();

    const out = (await getPodLogs({ namespace: 'immich', pod: 'immich-server-' })) as Result;

    expect(out.error).toBeUndefined();
    expect(out.matchedPod).toBe('immich-server-78fd555df4-82rsz');
    expect(out.matches).toBe(2);
  });
});
