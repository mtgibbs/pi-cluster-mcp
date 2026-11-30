import type { Tool } from './index.js';
import { getCustomObjectsApi } from '../clients/kubernetes.js';
import { k8sError, notAllowedError } from '../utils/errors.js';
import { DETAIL_PARAM, getDetail, OMITTED_NOTE } from '../utils/summary.js';

// Scope gate for reconcile_flux: only GitOps-managed objects. Every Flux Kustomization lives in
// flux-system; a HelmRelease must carry the label kustomize-controller stamps on what it applies,
// so a hand-made HelmRelease elsewhere can't be driven through this tool.
export const FLUX_NAMESPACE = 'flux-system';
export const FLUX_MANAGED_LABEL = 'kustomize.toolkit.fluxcd.io/name';

interface FluxResource {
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
  };
}

interface FluxListResponse {
  items: FluxResource[];
}

const getFluxStatus: Tool = {
  name: 'get_flux_status',
  role: 'cluster-ops',
  readOnly: true,
  description: 'Get Flux GitOps sync status for Kustomizations and HelmReleases. Check this if deployments aren\'t syncing. Returns ready/not-ready counts and only the not-Ready resources by default.',
  inputSchema: {
    type: 'object',
    properties: { ...DETAIL_PARAM },
  },
  handler: async (params) => {
    try {
      const api = getCustomObjectsApi();

      const [kustomizationsResp, helmReleasesResp] = await Promise.all([
        api.listClusterCustomObject('kustomize.toolkit.fluxcd.io', 'v1', 'kustomizations'),
        api.listClusterCustomObject('helm.toolkit.fluxcd.io', 'v2', 'helmreleases'),
      ]);

      const kustomizations = kustomizationsResp.body as FluxListResponse;
      const helmReleases = helmReleasesResp.body as FluxListResponse;

      const formatResource = (r: FluxResource): { name: string; namespace: string; ready: boolean; message: string | undefined; lastTransition: string | undefined } => {
        const readyCondition = r.status?.conditions?.find((c) => c.type === 'Ready');
        return {
          name: r.metadata.name,
          namespace: r.metadata.namespace,
          ready: readyCondition?.status === 'True',
          message: readyCondition?.message,
          lastTransition: readyCondition?.lastTransitionTime,
        };
      };

      const ks = kustomizations.items.map(formatResource);
      const hrs = helmReleases.items.map(formatResource);
      const counts = (rs: Array<{ ready: boolean }>): { total: number; ready: number; notReady: number } => ({
        total: rs.length,
        ready: rs.filter((r) => r.ready).length,
        notReady: rs.filter((r) => !r.ready).length,
      });
      const summary = { kustomizations: counts(ks), helmReleases: counts(hrs) };

      if (getDetail(params) === 'full') {
        return { summary, kustomizations: ks, helmReleases: hrs };
      }
      return {
        summary,
        allReady: summary.kustomizations.notReady === 0 && summary.helmReleases.notReady === 0,
        notReady: {
          kustomizations: ks.filter((r) => !r.ready),
          helmReleases: hrs.filter((r) => !r.ready),
        },
        note: OMITTED_NOTE,
      };
    } catch (error) {
      return k8sError(error);
    }
  },
};

const reconcileFlux: Tool = {
  name: 'reconcile_flux',
  role: 'cluster-ops',
  readOnly: false,
  description: 'Trigger Flux reconciliation for a specific resource or all resources. Use this to force an immediate sync of GitOps resources.',
  inputSchema: {
    type: 'object',
    properties: {
      resource: {
        type: 'string',
        description: 'Resource to reconcile in format "type/namespace/name" (e.g., "kustomization/flux-system/cluster"). Omit to reconcile all.',
      },
    },
  },
  handler: async (params) => {
    const resource = params.resource as string | undefined;

    try {
      const api = getCustomObjectsApi();
      const now = new Date().toISOString();

      if (resource) {
        // Validate resource format: type/namespace/name
        // type must be 'kustomization' or 'helmrelease'
        // namespace and name must be valid DNS-1123 subdomains (lowercase alphanumeric, '-', no dots)
        const parts = resource.split('/');
        if (parts.length !== 3) {
           return { error: true, code: 'INVALID_FORMAT', message: 'Resource must be in format "type/namespace/name"' };
        }

        const [type, namespace, name] = parts;
        if (type !== 'kustomization' && type !== 'helmrelease') {
          return { error: true, code: 'INVALID_TYPE', message: 'Type must be "kustomization" or "helmrelease"' };
        }

        const dns1123Regex = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
        if (!dns1123Regex.test(namespace) || !dns1123Regex.test(name)) {
          return { error: true, code: 'INVALID_NAME', message: 'Namespace and name must be valid DNS-1123 identifiers' };
        }

        const plural = type === 'kustomization' ? 'kustomizations' : 'helmreleases';
        const group = type === 'kustomization'
          ? 'kustomize.toolkit.fluxcd.io'
          : 'helm.toolkit.fluxcd.io';
        const version = type === 'kustomization' ? 'v1' : 'v2';

        if (type === 'kustomization' && namespace !== FLUX_NAMESPACE) {
          return notAllowedError(`Reconciling Kustomizations outside ${FLUX_NAMESPACE}`);
        }
        if (type === 'helmrelease') {
          const hr = (await api.getNamespacedCustomObject(group, version, namespace, plural, name)).body as {
            metadata?: { labels?: Record<string, string> };
          };
          if (!hr.metadata?.labels?.[FLUX_MANAGED_LABEL]) {
            return notAllowedError(`Reconciling HelmRelease ${namespace}/${name}, which is not applied by a Flux Kustomization,`);
          }
        }

        const patch = {
          metadata: {
            annotations: {
              'reconcile.fluxcd.io/requestedAt': now,
            },
          },
        };

        await api.patchNamespacedCustomObject(
          group, version, namespace, plural, name, patch,
          undefined, undefined, undefined,
          { headers: { 'Content-Type': 'application/merge-patch+json' } }
        );

        return {
          success: true,
          message: `Triggered reconciliation of ${resource}`,
          requestedAt: now,
        };
      }

      // Reconcile all kustomizations
      const kustomizationsResp = await api.listClusterCustomObject(
        'kustomize.toolkit.fluxcd.io', 'v1', 'kustomizations'
      );
      const kustomizations = kustomizationsResp.body as FluxListResponse;

      const results = [];
      for (const ks of kustomizations.items.filter((k) => k.metadata.namespace === FLUX_NAMESPACE)) {
        const patch = {
          metadata: {
            annotations: {
              'reconcile.fluxcd.io/requestedAt': now,
            },
          },
        };

        await api.patchNamespacedCustomObject(
          'kustomize.toolkit.fluxcd.io', 'v1', ks.metadata.namespace, 'kustomizations', ks.metadata.name, patch,
          undefined, undefined, undefined,
          { headers: { 'Content-Type': 'application/merge-patch+json' } }
        );
        results.push(`${ks.metadata.namespace}/${ks.metadata.name}`);
      }

      return {
        success: true,
        message: `Triggered reconciliation of ${results.length} kustomizations`,
        reconciled: results,
        requestedAt: now,
      };
    } catch (error) {
      return k8sError(error);
    }
  },
};

export const fluxTools = [getFluxStatus, reconcileFlux];
