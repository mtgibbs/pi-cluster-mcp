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

// The strict form, also enforced by every tool handler before it reaches this module.
const DNS_1123_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

// Pod names are DNS-1123 labels, and a user-supplied *prefix* of one is too: the only
// characters a prefix can add over a full name are leading/trailing hyphens. The class is a
// strict subset of `[a-z0-9-]`, so no path separator, whitespace, or shell metacharacter can
// reach a namespaced API call through it, and `listNamespacedPod` / `readNamespacedPod` /
// `readNamespacedPodLog` are each reached with at most one such value as a path component.
const POD_NAME_OR_PREFIX_RE = /^[-a-z0-9]+$/;

class PodNameValidationError extends Error {}

/** True when resolvePod rejected an input before it could reach a Kubernetes sink. */
export function isPodNameValidationError(error: unknown): error is Error {
  return error instanceof PodNameValidationError;
}

/**
 * Resolve a user-supplied pod name that may be a prefix: an exact name wins, otherwise the
 * first pod (in list order) whose name starts with `input`. Returns how many pods matched,
 * or null when nothing matched.
 *
 * Both arguments are validated here, before the Kubernetes list sink: the namespace must be
 * a strict DNS-1123 label and the input must be a DNS-1123 name or a prefix of one. A name
 * this helper returns is a pod name read back from the cluster, so callers that pass it on
 * to `readNamespacedPod` / `readNamespacedPodLog` hand over a cluster-sourced value.
 */
export async function resolvePod(namespace: string, input: string): Promise<{ name: string; matches: number } | null> {
  if (!DNS_1123_RE.test(namespace)) {
    throw new PodNameValidationError('Invalid namespace. Must match DNS-1123 format (lowercase alphanumeric and hyphens)');
  }
  if (!POD_NAME_OR_PREFIX_RE.test(input)) {
    throw new PodNameValidationError('Invalid pod name. Must be a DNS-1123 pod name or a prefix of one (lowercase alphanumeric and hyphens)');
  }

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
