import type { AuthScope } from '../auth.js';
import { clusterTools } from './cluster.js';
import { dnsTools } from './dns.js';
import { fluxTools } from './flux.js';
import { certificateTools } from './certificates.js';
import { secretsTools } from './secrets.js';
import { backupTools } from './backups.js';
import { ingressTools } from './ingress.js';
import { tailscaleTools } from './tailscale.js';
import { mediaTools } from './media.js';
import { networkingTools } from './networking.js';
import { logsTools } from './logs.js';
import { storageTools } from './storage.js';
import { resourceTools } from './resources.js';
import { bazarrTools } from './bazarr.js';
import { sonarrTools } from './sonarr.js';
import { radarrTools } from './radarr.js';
import { sabnzbdTools } from './sabnzbd.js';
import { arrSharedTools } from './arr-shared.js';
import { mealieTools } from './mealie.js';
import { prometheusTools } from './prometheus.js';

// One of the four roles in docs/design/role-split.md §2. Every tool belongs to exactly one.
export type Role = 'cluster-ops' | 'network-debug' | 'media' | 'household';

export const ROLES: readonly Role[] = ['cluster-ops', 'network-debug', 'media', 'household'];

export interface Tool {
  name: string;
  // Which role this tool belongs to (docs/design/role-split.md §2). Required like readOnly so a new
  // tool can't land without one.
  role: Role;
  // true only if the tool changes nothing (cluster, NAS, apps, or third-party indexers). Required
  // so a new tool can't silently land in the read-only key's scope.
  readOnly: boolean;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  handler: (params: Record<string, unknown>) => Promise<unknown>;
}

export const tools: Tool[] = [
  ...clusterTools,
  ...dnsTools,
  ...fluxTools,
  ...certificateTools,
  ...secretsTools,
  ...backupTools,
  ...ingressTools,
  ...tailscaleTools,
  ...mediaTools,
  ...networkingTools,
  ...logsTools,
  ...storageTools,
  ...resourceTools,
  ...bazarrTools,
  ...sonarrTools,
  ...radarrTools,
  ...sabnzbdTools,
  ...arrSharedTools,
  ...mealieTools,
  ...prometheusTools,
];

const toolMap = new Map(tools.map((t) => [t.name, t]));

// MCP_ROLES is a comma-separated list of role names. Unset or blank means every role (today's
// behaviour); any unknown name is a configuration error, so we fail closed rather than ignoring it.
export function parseRoles(raw: string | undefined): Role[] {
  if (raw === undefined || raw.trim() === '') return [...ROLES];
  return raw.split(',').map((part) => {
    const name = part.trim();
    if (!ROLES.includes(name as Role)) {
      throw new Error(`MCP_ROLES: unknown role ${JSON.stringify(name)}`);
    }
    return name as Role;
  });
}

function isVisible(tool: Tool, scope: AuthScope, roles: readonly Role[]): boolean {
  return roles.includes(tool.role) && (scope === 'full' || tool.readOnly);
}

export function toolsForScope(scope: AuthScope, roles: readonly Role[] = ROLES): Tool[] {
  return tools.filter((t) => isVisible(t, scope, roles));
}

export async function handleToolCall(
  name: string,
  args: Record<string, unknown> | undefined,
  scope: AuthScope = 'full',
  roles: readonly Role[] = ROLES
): Promise<{ content: Array<{ type: 'text'; text: string }> }> {
  const tool = toolMap.get(name);

  // Same answer as a nonexistent tool, so a caller can't probe for write tools or for tools in a
  // role this server does not expose.
  if (!tool || !isVisible(tool, scope, roles)) {
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: true, code: 'UNKNOWN_TOOL', message: `Unknown tool: ${name}` }),
        },
      ],
    };
  }

  try {
    const result = await tool.handler(args || {});
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify({ error: true, code: 'HANDLER_ERROR', message }),
        },
      ],
    };
  }
}
