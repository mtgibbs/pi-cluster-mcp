import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { toolsForScope, handleToolCall, parseRoles, type Role } from './tools/index.js';
import type { AuthScope } from './auth.js';

export function createServer(
  scope: AuthScope = 'full',
  roles: readonly Role[] = parseRoles(process.env.MCP_ROLES)
): Server {
  const server = new Server(
    {
      name: 'homelab-mcp',
      version: '0.1.0',
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  server.setRequestHandler(ListToolsRequestSchema, () => {
    return {
      tools: toolsForScope(scope, roles).map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: { readOnlyHint: tool.readOnly },
      })),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    return handleToolCall(name, args, scope, roles);
  });

  return server;
}
