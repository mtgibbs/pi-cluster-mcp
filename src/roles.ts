// Role → clients → credentials (docs/design/role-split.md, step 2).
//
// ROLE_CLIENTS is the exact set of client modules each role's tool modules reach through value
// imports; src/__tests__/role-boundaries.test.ts walks the import graph and fails if the two drift.
// The startup check uses it to require only the credentials of the active roles.
import type { Role } from './tools/index.js';
import type { ClientEnv } from './utils/client-env.js';
import { ENV as bazarr } from './clients/bazarr.js';
import { ENV as immich } from './clients/immich.js';
import { ENV as jellyfin } from './clients/jellyfin.js';
import { ENV as kubernetes } from './clients/kubernetes.js';
import { ENV as kubernetesExec } from './clients/kubernetes-exec.js';
import { ENV as mealie } from './clients/mealie.js';
import { ENV as pihole } from './clients/pihole.js';
import { ENV as prometheus } from './clients/prometheus.js';
import { ENV as radarr } from './clients/radarr.js';
import { ENV as sabnzbd } from './clients/sabnzbd.js';
import { ENV as sonarr } from './clients/sonarr.js';
import { ENV as synology } from './clients/synology.js';

// Keyed by module file name under src/clients/.
export const CLIENT_ENV = {
  bazarr,
  immich,
  jellyfin,
  kubernetes,
  'kubernetes-exec': kubernetesExec,
  mealie,
  pihole,
  prometheus,
  radarr,
  sabnzbd,
  sonarr,
  synology,
} as const satisfies Record<string, ClientEnv>;

export type ClientName = keyof typeof CLIENT_ENV;

export const ROLE_CLIENTS: Record<Role, readonly ClientName[]> = {
  'cluster-ops': ['kubernetes', 'prometheus'],
  'network-debug': ['kubernetes', 'kubernetes-exec', 'pihole'],
  media: ['bazarr', 'immich', 'jellyfin', 'kubernetes', 'radarr', 'sabnzbd', 'sonarr', 'synology'],
  household: ['mealie'],
};

// Each namespaced exec Role in k8s/debug-agent-role.yaml, mapped to the one role whose tools exec
// through it, or null if no tool does (to be dropped when the per-role RBAC lands in pi-cluster).
export const EXEC_ROLES: Record<string, Role | null> = {
  'mcp-homelab-debug-agent-exec': 'network-debug', // utils/debug-agent.ts → get_node_networking & co.
  'mcp-homelab-pihole-exec': 'network-debug', // tools/dns.ts → test_dns_query, diagnose_dns
  'mcp-homelab-jellyfin-exec': null, // fix_jellyfin_metadata uses the Jellyfin HTTP API, not exec
};

function isSet(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name];
  return value !== undefined && value.trim() !== '';
}

// The unmet requirements of the active roles, one line each, e.g.
// "PIHOLE_API_TOKEN or PIHOLE_PASSWORD (pihole client; network-debug)".
export function missingEnv(roles: readonly Role[], env: NodeJS.ProcessEnv): string[] {
  const clients = new Map<ClientName, Role[]>();
  for (const role of roles) {
    for (const client of ROLE_CLIENTS[role]) {
      clients.set(client, [...(clients.get(client) ?? []), role]);
    }
  }
  const missing: string[] = [];
  for (const [client, users] of [...clients].sort(([a], [b]) => a.localeCompare(b))) {
    for (const group of CLIENT_ENV[client].required) {
      if (!group.some((name) => isSet(env, name))) {
        missing.push(`${group.join(' or ')} (${client} client; ${users.join(', ')})`);
      }
    }
  }
  return missing;
}

// Startup check. With MCP_ROLES set, a missing credential of an active role stops the server. With it
// unset (every role, the original all-in-one deployment) a gap is only logged, so that deployment
// behaves as it did before this check existed: its tools report the missing setting when called.
export function checkRoleEnv(
  rawRoles: string | undefined,
  roles: readonly Role[],
  env: NodeJS.ProcessEnv,
  warn: (message: string) => void = console.error
): void {
  const missing = missingEnv(roles, env);
  if (missing.length === 0) return;
  const explicit = rawRoles !== undefined && rawRoles.trim() !== '';
  const message = `Missing environment for roles ${roles.join(', ')}:\n  ${missing.join('\n  ')}`;
  if (explicit) throw new Error(message);
  warn(`Warning: ${message}`);
}
