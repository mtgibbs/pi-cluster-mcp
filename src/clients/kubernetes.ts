import * as k8s from '@kubernetes/client-node';
import { podLogText } from '../utils/pod-log.js';
import type { ClientEnv } from '../utils/client-env.js';

// Env vars this client reads. A required group is satisfied by any one of its names; the startup
// check (src/roles.ts) enforces the groups of the clients the active roles use.
export const ENV: ClientEnv = { required: [], optional: ['KUBERNETES_SERVICE_HOST'] };

let coreApi: k8s.CoreV1Api;
let appsApi: k8s.AppsV1Api;
let customObjectsApi: k8s.CustomObjectsApi;
let metricsClient: k8s.Metrics;
let kc: k8s.KubeConfig;

export function initKubeClient(): void {
  kc = new k8s.KubeConfig();

  if (process.env.KUBERNETES_SERVICE_HOST) {
    kc.loadFromCluster();
  } else {
    kc.loadFromDefault();
  }

  coreApi = kc.makeApiClient(k8s.CoreV1Api);
  appsApi = kc.makeApiClient(k8s.AppsV1Api);
  customObjectsApi = kc.makeApiClient(k8s.CustomObjectsApi);
  metricsClient = new k8s.Metrics(kc);
}

export function getKubeConfig(): k8s.KubeConfig {
  if (!kc) initKubeClient();
  return kc;
}

export function getCoreApi(): k8s.CoreV1Api {
  if (!coreApi) initKubeClient();
  return coreApi;
}

export function getAppsApi(): k8s.AppsV1Api {
  if (!appsApi) initKubeClient();
  return appsApi;
}

export function getCustomObjectsApi(): k8s.CustomObjectsApi {
  if (!customObjectsApi) initKubeClient();
  return customObjectsApi;
}

export function getMetricsClient(): k8s.Metrics {
  if (!metricsClient) initKubeClient();
  return metricsClient;
}

export async function listPods(namespace?: string): Promise<k8s.V1Pod[]> {
  const api = getCoreApi();
  const response = namespace
    ? await api.listNamespacedPod(namespace)
    : await api.listPodForAllNamespaces();
  return response.body.items;
}

/**
 * Resolve a user-supplied pod name that may be a prefix: an exact name wins, otherwise the
 * first pod (in list order) whose name starts with `input`. Returns how many pods matched,
 * or null when nothing matched.
 *
 * A name this helper returns is a pod name read back from the cluster. A null result carries
 * no information about `input`: callers that fall through and use it as given apply their own
 * validation first, as `get_pod_logs` and `describe_resource` each do.
 */
export async function resolvePod(namespace: string, input: string): Promise<{ name: string; matches: number } | null> {
  const pods = await listPods(namespace);
  const names = pods.map((pod) => pod.metadata?.name).filter((name): name is string => Boolean(name));

  if (names.includes(input)) {
    return { name: input, matches: 1 };
  }

  const prefixMatches = names.filter((name) => name.startsWith(input));
  if (prefixMatches.length === 0) return null;
  return { name: prefixMatches[0], matches: prefixMatches.length };
}

export async function listNodes(): Promise<k8s.V1Node[]> {
  const api = getCoreApi();
  const response = await api.listNode();
  return response.body.items;
}

export async function listEvents(namespace?: string): Promise<k8s.CoreV1Event[]> {
  const api = getCoreApi();
  const response = namespace
    ? await api.listNamespacedEvent(namespace)
    : await api.listEventForAllNamespaces();
  return response.body.items;
}

export async function listDeployments(namespace?: string): Promise<k8s.V1Deployment[]> {
  const api = getAppsApi();
  const response = namespace
    ? await api.listNamespacedDeployment(namespace)
    : await api.listDeploymentForAllNamespaces();
  return response.body.items;
}

export async function patchDeployment(
  namespace: string,
  name: string,
  patch: object
): Promise<k8s.V1Deployment> {
  const api = getAppsApi();
  const options = { headers: { 'Content-Type': 'application/strategic-merge-patch+json' } };
  const response = await api.patchNamespacedDeployment(name, namespace, patch, undefined, undefined, undefined, undefined, undefined, options);
  return response.body;
}

export async function getCustomResource(
  group: string,
  version: string,
  plural: string,
  namespace?: string
): Promise<unknown> {
  const api = getCustomObjectsApi();
  if (namespace) {
    const response = await api.listNamespacedCustomObject(group, version, namespace, plural);
    return response.body;
  }
  const response = await api.listClusterCustomObject(group, version, plural);
  return response.body;
}

export async function getReadyPod(namespace: string, labelSelector: string): Promise<k8s.V1Pod | null> {
  const api = getCoreApi();
  const response = await api.listNamespacedPod(namespace, undefined, undefined, undefined, undefined, labelSelector);

  const readyPod = response.body.items.find((pod) =>
    pod.status?.conditions?.find((c) => c.type === 'Ready')?.status === 'True'
  );

  return readyPod || null;
}

export async function getReadyPodOnNode(
  namespace: string,
  labelSelector: string,
  nodeName: string
): Promise<k8s.V1Pod | null> {
  const api = getCoreApi();
  const response = await api.listNamespacedPod(namespace, undefined, undefined, undefined, undefined, labelSelector);

  const pod = response.body.items.find(
    (p) =>
      p.spec?.nodeName === nodeName &&
      p.status?.conditions?.find((c) => c.type === 'Ready')?.status === 'True'
  );

  return pod || null;
}

export interface PodLogOptions {
  container?: string;
  tailLines?: number;
  sinceSeconds?: number;
  previous?: boolean;
}

export async function readPodLog(
  namespace: string,
  podName: string,
  options: PodLogOptions = {}
): Promise<string> {
  const api = getCoreApi();
  const response = await api.readNamespacedPodLog(
    podName,
    namespace,
    options.container,
    undefined,
    undefined,
    undefined,
    undefined,
    options.previous,
    options.sinceSeconds,
    options.tailLines
  );
  // Empty logs arrive as undefined/null; a log that is one JSON value arrives parsed (see podLogText).
  return podLogText(response.body);
}
