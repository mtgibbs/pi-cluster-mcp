import type { Tool } from './index.js';
import { getCustomObjectsApi } from '../clients/kubernetes.js';
import { k8sError, validationError, notAllowedError } from '../utils/errors.js';
import { FLUX_MANAGED_LABEL } from './flux.js';
import { DETAIL_PARAM, getDetail, OMITTED_NOTE } from '../utils/summary.js';

const DNS_1123_RE = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;

interface ExternalSecret {
  metadata: {
    name: string;
    namespace: string;
  };
  status?: {
    conditions?: Array<{
      type: string;
      status: string;
      message?: string;
      lastTransitionTime?: string;
    }>;
    refreshTime?: string;
    syncedResourceVersion?: string;
  };
}

interface ExternalSecretList {
  items: ExternalSecret[];
}

const getSecretsStatus: Tool = {
  name: 'get_secrets_status',
  role: 'cluster-ops',
  readOnly: true,
  description: 'Get External Secrets sync status. Returns synced/failed counts and only the failing ExternalSecrets by default.',
  inputSchema: {
    type: 'object',
    properties: { ...DETAIL_PARAM },
  },
  handler: async (params) => {
    try {
      const api = getCustomObjectsApi();

      const response = await api.listClusterCustomObject('external-secrets.io', 'v1', 'externalsecrets');
      const externalSecrets = response.body as ExternalSecretList;

      const secrets = externalSecrets.items.map((es) => {
        const readyCondition = es.status?.conditions?.find((c) => c.type === 'Ready');
        return {
          name: es.metadata.name,
          namespace: es.metadata.namespace,
          ready: readyCondition?.status === 'True',
          message: readyCondition?.message,
          lastRefresh: es.status?.refreshTime,
          syncedVersion: es.status?.syncedResourceVersion,
        };
      });

      const failedSecrets = secrets.filter((s) => !s.ready);

      if (getDetail(params) === 'summary') {
        return {
          summary: {
            total: secrets.length,
            synced: secrets.length - failedSecrets.length,
            failed: failedSecrets.length,
          },
          allSynced: failedSecrets.length === 0,
          failures: failedSecrets,
          note: OMITTED_NOTE,
        };
      }

      return {
        externalSecrets: secrets,
        summary: {
          total: secrets.length,
          synced: secrets.filter((s) => s.ready).length,
          failed: failedSecrets.length,
        },
        failures: failedSecrets,
      };
    } catch (error) {
      return k8sError(error);
    }
  },
};

const refreshSecret: Tool = {
  name: 'refresh_secret',
  role: 'cluster-ops',
  readOnly: false,
  description: 'Force an ExternalSecret to resync from the secret store',
  inputSchema: {
    type: 'object',
    properties: {
      namespace: { type: 'string', description: 'Kubernetes namespace' },
      name: { type: 'string', description: 'ExternalSecret name' },
    },
    required: ['namespace', 'name'],
  },
  handler: async (params) => {
    const namespace = params.namespace as string;
    const name = params.name as string;

    if (!DNS_1123_RE.test(namespace ?? '') || !DNS_1123_RE.test(name ?? '')) {
      return validationError('namespace and name must be DNS-1123 names (lowercase alphanumeric and hyphens).');
    }

    try {
      const api = getCustomObjectsApi();
      const now = new Date().toISOString();

      // Scope gate: only ExternalSecrets applied by Flux (GitOps-managed), same rule as reconcile_flux.
      const es = (await api.getNamespacedCustomObject('external-secrets.io', 'v1', namespace, 'externalsecrets', name))
        .body as { metadata?: { labels?: Record<string, string> } };
      if (!es.metadata?.labels?.[FLUX_MANAGED_LABEL]) {
        return notAllowedError(`Refreshing ExternalSecret ${namespace}/${name}, which is not applied by a Flux Kustomization,`);
      }

      const patch = {
        metadata: {
          annotations: {
            'force-sync': now,
          },
        },
      };

      await api.patchNamespacedCustomObject(
        'external-secrets.io', 'v1', namespace, 'externalsecrets', name, patch,
        undefined, undefined, undefined,
        { headers: { 'Content-Type': 'application/merge-patch+json' } }
      );

      return {
        success: true,
        message: `Triggered refresh of ExternalSecret ${namespace}/${name}`,
        requestedAt: now,
      };
    } catch (error) {
      return k8sError(error);
    }
  },
};

export const secretsTools = [getSecretsStatus, refreshSecret];
