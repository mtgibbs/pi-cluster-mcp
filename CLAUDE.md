# Homelab MCP Server

## Project Goal
Build a Model Context Protocol (MCP) server that provides structured tools for Pi K3s cluster operations. This enables Claude (Desktop and CLI) to interact with the homelab using well-defined, safe operations instead of raw kubectl commands.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│                  Claude Desktop / CLI                        │
└─────────────────────────────────────────────────────────────┘
                              │
                              │ Streamable HTTP (HTTPS) / stdio
                              ▼
┌─────────────────────────────────────────────────────────────┐
│                   mcp-homelab (K3s Pod)                      │
│  ┌─────────────┐  ┌──────────────┐  ┌───────────────────┐  │
│  │ MCP Server  │  │ K8s Client   │  │ SSH Client (NAS)  │  │
│  │(stdio/HTTP) │  │ (in-cluster) │  │ (node-ssh)        │  │
│  └─────────────┘  └──────────────┘  └───────────────────┘  │
└─────────────────────────────────────────────────────────────┘
         │                    │                    │
         ▼                    ▼                    ▼
   Ingress (HTTP)      K8s API Server        Synology NAS
   mcp.lab.mtgibbs.dev (ServiceAccount)      (SSH @ 192.168.1.60)
```

## Tech Stack
- **Runtime**: Node.js 20+ with TypeScript
- **MCP SDK**: @modelcontextprotocol/sdk
- **K8s Client**: @kubernetes/client-node
- **SSH Client**: node-ssh (for Synology operations)
- **Container**: Docker multi-stage build
- **CI/CD**: GitHub Actions → GHCR

## Project Structure

```
homelab-mcp/
├── .github/
│   └── workflows/
│       ├── ci.yaml              # Lint, test, build
│       └── release.yaml         # Build + push container
├── src/
│   ├── index.ts                 # Entry point, transport setup
│   ├── server.ts                # MCP server definition
│   ├── roles.ts                 # Role → clients → env; startup env check
│   ├── auth.ts                  # API key validation middleware
│   ├── clients/
│   │   ├── kubernetes.ts        # K8s client wrapper
│   │   ├── kubernetes-exec.ts   # pods/exec (network-debug role only)
│   │   ├── synology.ts          # SSH client for NAS
│   │   ├── prometheus.ts        # Prometheus/Alertmanager HTTP client (read-only, in-cluster)
│   │   ├── bazarr.ts            # Bazarr subtitle API client
│   │   ├── sonarr.ts            # Sonarr v3 API client
│   │   ├── radarr.ts            # Radarr v3 API client
│   │   └── sabnzbd.ts           # SABnzbd API client
│   ├── tools/
│   │   ├── index.ts             # Tool registry
│   │   ├── cluster.ts           # get_cluster_health, restart_deployment
│   │   ├── dns.ts               # get_dns_status, test_dns_query
│   │   ├── flux.ts              # get_flux_status, reconcile_flux
│   │   ├── certificates.ts      # get_certificate_status
│   │   ├── secrets.ts           # get_secrets_status, refresh_secret
│   │   ├── backups.ts           # get_backup_status, trigger_backup, get_cronjob_details, get_job_logs
│   │   ├── ingress.ts           # get_ingress_status
│   │   ├── tailscale.ts         # get_tailscale_status
│   │   ├── media.ts             # get_media_status, fix_jellyfin_metadata
│   │   ├── networking.ts        # get_node_networking, get_iptables_rules, etc.
│   │   ├── logs.ts              # get_pod_logs
│   │   ├── prometheus.ts        # prometheus_query, get_firing_alerts
│   │   ├── storage.ts           # get_pvcs
│   │   ├── resources.ts         # describe_resource
│   │   ├── bazarr.ts            # Bazarr subtitle tools
│   │   ├── sonarr.ts            # Sonarr queue/history/search
│   │   ├── radarr.ts            # Radarr queue/history/search
│   │   ├── sabnzbd.ts           # SABnzbd queue/history/control
│   │   └── arr-shared.ts        # Shared Sonarr/Radarr tools
│   └── utils/
│       ├── errors.ts            # Structured error responses
│       ├── whitelist.ts         # Allowed deployments for restart
│       ├── node-validation.ts   # Node name validation (cached)
│       ├── debug-agent.ts       # execOnNode() via DaemonSet
│       └── parsers.ts           # iptables, conntrack, ping parsers
├── k8s/
│   ├── namespace.yaml
│   ├── serviceaccount.yaml
│   ├── clusterrole.yaml
│   ├── clusterrolebinding.yaml
│   ├── deployment.yaml
│   ├── service.yaml
│   ├── ingress.yaml
│   ├── externalsecret.yaml
│   ├── debug-agent-daemonset.yaml  # Netshoot DaemonSet for node diagnostics
│   ├── debug-agent-role.yaml       # RBAC for exec into debug-agent pods
│   └── kustomization.yaml
├── Dockerfile
├── package.json
├── tsconfig.json
├── .eslintrc.json
└── CLAUDE.md
```

## Security Model

### Defense in Depth
1. **Network**: Ingress only accessible via Tailscale
2. **Application**: API key required in `X-API-Key` header
3. **Kubernetes**: ServiceAccount with minimal RBAC
4. **Code**: Deployment whitelist enforced in implementation

### RBAC Permissions

**Read-Only Access:**
- Pods, Pods/Log, Services, Nodes, Events, ConfigMaps, PVCs, Namespaces
- Deployments, StatefulSets, DaemonSets
- Flux resources (Kustomizations, HelmReleases, Sources)
- Cert-manager resources (Certificates, Challenges)
- ExternalSecrets (status only, not secret values)
- Ingresses, Tailscale Connectors, Jobs/CronJobs
- Metrics (nodes, pods)

**Limited Actions:**
- `patch` deployments (for rollout restart) - whitelisted only
- `patch` Flux resources (for reconcile trigger)
- `patch` ExternalSecrets (for force refresh)
- `create` Jobs (for manual backup trigger)
- `create` pods/exec (Jellyfin, Pi-hole, and mcp-homelab namespaces)

**Explicitly NOT Allowed:**
- `delete` on any resource
- `create` pods/deployments/services
- Access to Secret values
- Node operations (cordon, drain)
- Namespace deletion

### Deployment Whitelist
Only these deployments can be restarted via `restart_deployment`:
- `jellyfin/jellyfin`
- `pihole/pihole`
- `pihole/unbound`
- `immich/immich-server`
- `homepage/homepage`
- `uptime-kuma/uptime-kuma`
- `media/lazylibrarian`
- `media/calibre-web`
- `media/sabnzbd`
- `media/prowlarr`
- `media/sonarr`
- `media/radarr`
- `media/qbittorrent`
- `media/bazarr`
- `media/readarr`
- `media/lidarr`
- `media/jellyseerr`
- `media/flaresolverr`

### Exec Tools Security

The exec-based tools (`test_dns_query`, `curl_ingress`, `test_pod_connectivity`, `get_node_networking`, `get_iptables_rules`, `get_conntrack_entries`) run commands inside cluster pods via the K8s exec API. Security is maintained through multiple layers:

**Input Validation:**
| Tool | Validation |
|------|------------|
| `test_dns_query` | Domain: strict alphanumeric regex, Type: whitelist (A, AAAA, MX, etc.) |
| `curl_ingress` | URL parsed with `new URL()`, protocol must be http/https |
| `test_pod_connectivity` | IP/hostname regex, port: integer 1-65535 |
| `get_node_networking` | Node validated against actual cluster nodes |
| `get_iptables_rules` | Node validated, table whitelisted, chain regex |
| `get_conntrack_entries` | Node validated, filter: alphanumeric with dots/colons |

**Command Construction:**
All commands use array format (not shell strings), preventing injection:
```typescript
['dig', '+short', queryType, domain]  // Safe - no shell interpretation
```

**Threat Model - What Malicious Prompts CANNOT Do:**
- Run arbitrary commands (hardcoded command templates)
- Escape to shell (array format prevents metachar interpretation)
- Read/write files (no filesystem access)
- Modify iptables (only `iptables-save` for reading, not `iptables`)
- Delete K8s resources (no destructive operations)

**What Malicious Prompts COULD Do (by design):**
- Information gathering (network topology, firewall rules) - this is the intended purpose
- SSRF via curl_ingress - but that's the tool's explicit function
- DNS reconnaissance - limited by strict domain regex

### Debug-Agent Deployment Requirements

The debug-agent DaemonSet requires specific container capabilities to function:

```yaml
securityContext:
  privileged: false
  capabilities:
    drop: [ALL]
    add:
      - NET_ADMIN  # Required for: iptables-save, conntrack
      - NET_RAW    # Required for: ping
hostNetwork: true    # Required for: node network visibility
```

**Note:** `hostPID` and `privileged: true` are NOT required and should not be used.

### RBAC for Exec Tools

The `pods/exec` permission requires **both `create` and `get` verbs** for the WebSocket connection:

```yaml
rules:
  - apiGroups: [""]
    resources: [pods/exec]
    verbs: [create, get]  # Both required!
```

Namespace-scoped Roles are used to limit exec access to specific namespaces (pihole, jellyfin, mcp-homelab).

### Environment Variable Redaction

The `describe_resource` and `get_cronjob_details` tools sanitize environment variables to prevent secret leakage:
- `valueFrom.secretKeyRef` → displayed as `'secret (redacted)'`
- `envFrom` with `secretRef` → displayed as `'secret (redacted)'`
- Plain values and `configMapRef` sources are shown normally
- ConfigMap data values in `describe_resource` are previewed (first 200 chars) to avoid dumping large configs

## Tools Reference

Each tool belongs to one role (`cluster-ops`, `network-debug`, `media`, `household` — see
`docs/design/role-split.md`); `MCP_ROLES` picks which roles a server exposes, and roles compose with
the scope, so a read-only key on a `media` server sees only media's read-only tools.

### Diagnostic Tools (Read-Only)

| Tool | Role | Description | Returns |
|------|------|-------------|---------|
| `get_cluster_health` | cluster-ops | Overall cluster status | Nodes, resource usage, problem pods, warning events |
| `get_dns_status` | network-debug | Pi-hole + Unbound health | Pod status, blocked queries, upstream health, diagnostics |
| `get_pihole_whitelist` | network-debug | Pi-hole whitelist | All whitelisted domains with type and status |
| `get_pihole_queries` | network-debug | Pi-hole query log | Recent DNS queries with type, domain, client, status |
| `diagnose_dns` | network-debug | End-to-end DNS diagnosis | Pi-hole, Unbound, Corefile and upstream checks in one pass |
| `get_flux_status` | cluster-ops | GitOps sync state | Kustomizations, HelmReleases with ready state |
| `get_certificate_status` | cluster-ops | TLS cert health | Certs with ready state, expiry, pending challenges |
| `get_secrets_status` | cluster-ops | External Secrets sync | Sync status, last refresh, errors |
| `get_backup_status` | cluster-ops | Backup job status | CronJob schedules, last run, next run |
| `get_ingress_status` | cluster-ops | Ingress health | Hosts, TLS status, backend health |
| `get_tailscale_status` | network-debug | VPN connector status | Exit node, routes, connectivity |
| `get_media_status` | media | Media services health | Jellyfin/Immich pod status, NFS mounts |
| `get_node_networking` | network-debug | Node network config | Interfaces, addresses, routes, routing rules (via ip -j) |
| `get_iptables_rules` | network-debug | Firewall rules | iptables/ip6tables rules per table/chain on a node |
| `get_conntrack_entries` | network-debug | Connection tracking | Active connections with NAT, states, marks |
| `get_pod_logs` | cluster-ops | Pod log retrieval | Tail logs with container, time, and line filtering |
| `get_pvcs` | cluster-ops | PVC storage status | PVC list with status, capacity, storage class, bound volume |
| `get_cronjob_details` | cluster-ops | CronJob inspection | Schedule, job template, containers, volumes (secrets redacted) |
| `describe_resource` | cluster-ops | Generic resource inspect | List or detail view of deployments, statefulsets, daemonsets, pods, services, configmaps |
| `get_subtitle_status` | media | Bazarr subtitle status | Wanted subtitles for series and movies |
| `get_subtitle_history` | media | Bazarr subtitle history | Recent subtitle downloads and upgrades |
| `get_sonarr_queue` | media | Sonarr download queue | Downloading, stuck, or failed TV episodes |
| `get_sonarr_history` | media | Sonarr grab history | Recent TV episode grabs/downloads/imports |
| `get_radarr_queue` | media | Radarr download queue | Downloading, stuck, or failed movies |
| `get_radarr_history` | media | Radarr grab history | Recent movie grabs/downloads/imports |
| `get_sabnzbd_queue` | media | SABnzbd download queue | Active downloads with speed, ETA, priority |
| `get_sabnzbd_history` | media | SABnzbd download history | Completed and failed downloads |
| `get_quality_profile` | media | Sonarr/Radarr profiles | Quality levels and allowed qualities |
| `prometheus_query` | cluster-ops | Run one PromQL query | Parsed instant/range result, capped with truncation stats |
| `get_firing_alerts` | cluster-ops | Firing alerts in one call | Alerts grouped by name with counts, namespaces, severity, start times; Prometheus fallback when Alertmanager is down |
| `get_mealie_status` | household | Mealie health | Pod status, API reachability, recipe count |
| `search_mealie_recipes` | household | Mealie recipe search | Recipes matching a query |
| `get_mealie_recipe` | household | Mealie recipe detail | One recipe with ingredients, instructions and link |

### Action Tools

| Tool | Role | Parameters | Description |
|------|------|------------|-------------|
| `reconcile_flux` | cluster-ops | `resource?` | Trigger Flux sync (all or specific) |
| `restart_deployment` | cluster-ops | `namespace`, `deployment` | Rollout restart (whitelisted only) |
| `fix_jellyfin_metadata` | media | `name` | Find item in DB, trigger API refresh |
| `trigger_backup` | cluster-ops | `job_name` | Create Job from CronJob |
| `test_dns_query` | network-debug | `domain`, `type?` | Run dig against Pi-hole |
| `update_pihole_gravity` | network-debug | — | Re-download blocklists and rebuild gravity DB |
| `refresh_secret` | cluster-ops | `namespace`, `name` | Force ExternalSecret resync |
| `touch_nas_path` | media | `path` | SSH to Synology, touch path |
| `curl_ingress` | network-debug | `url`, `timeout?`, `fromNode?` | Test HTTP(S) from within cluster |
| `test_pod_connectivity` | network-debug | `sourceNode`, `target`, `port?` | Ping + TCP port check from a node |
| `get_job_logs` | cluster-ops | `namespace`, `job`, `lines?` | Get logs from all pods of a Job |
| `search_subtitles` | media | `service`, `id` | Trigger subtitle search in Bazarr |
| `search_sonarr_episode` | media | `episodeId` | Manual search for episode releases |
| `search_radarr_movie` | media | `movieId` | Manual search for movie releases |
| `retry_sabnzbd_download` | media | `nzoId` | Retry failed download in SABnzbd |
| `pause_resume_sabnzbd` | media | `action`, `nzoId?` | Pause/resume queue or specific item |
| `reject_and_search` | media | `service`, `queueId`, `blocklist?` | Reject queue item and re-search |
| `import_mealie_recipe_url` | household | `url`, `includeTags?` | Import a recipe into Mealie from a URL |
| `parse_mealie_recipe_ingredients` | household | `recipe_id`, `wait?` | Parse a recipe's ingredient lines into structured form |

## Secrets Required (1Password)

| Item | Field | Purpose |
|------|-------|---------|
| `mcp-homelab` | `api-key` | HTTP endpoint authentication |
| `mcp-homelab` | `nas-private-key` | SSH key for NAS operations |
| `mcp-homelab` | `jellyfin-api-key` | Jellyfin API for metadata refresh |
| `mcp-homelab` | `pihole-password` | Pi-hole v6 web password for API auth |
| `mcp-homelab` | `immich-api-key` | Immich API for media operations |
| `mcp-homelab` | `bazarr-api-key` | Bazarr API for subtitle operations |
| `mcp-homelab` | `sonarr-api-key` | Sonarr API for TV management |
| `mcp-homelab` | `radarr-api-key` | Radarr API for movie management |
| `mcp-homelab` | `sabnzbd-api-key` | SABnzbd API for download management |

## Development

### Prerequisites
- Node.js 20+
- Docker
- kubectl configured for local testing
- Access to pi-cluster 1Password vault

### Local Testing (stdio mode)
```bash
npm install
npm run build
npm run dev  # Runs in stdio mode for CLI testing
```

### Container Build
```bash
docker build -t homelab-mcp:dev .
docker run -it --rm \
  -v ~/.kube/config:/root/.kube/config:ro \
  -e MCP_TRANSPORT=stdio \
  homelab-mcp:dev
```

### Deploy to Cluster
```bash
# From pi-cluster repo after MCP manifests are added
flux reconcile kustomization mcp-homelab
```

## CI/CD

### GitHub Actions Workflows

**ci.yaml** - On PR and push to main:
- Lint (ESLint)
- Type check (tsc)
- Build
- Unit tests

**release.yaml** - On tag push (v*):
- Build multi-arch container (arm64 + amd64)
- Push to ghcr.io/mtgibbs/homelab-mcp
- Create GitHub release

## Response Conventions: Summary-First

Tools are called by small local models (e.g. `hot-coder` via Goose) as well as Claude. Small
models relay verdicts well but miscount long lists and exhaust context on big payloads, so
**list tools do the counting, grouping and filtering themselves** (`src/utils/summary.ts`):

- Take `...DETAIL_PARAM` in the input schema. `detail: "summary"` (the default) returns
  pre-computed counts, a boolean verdict (`allReady` / `allSynced` / `allBound` / `allHealthy`),
  and **only the items needing attention**; healthy items are counted, not listed.
  `detail: "full"` returns every item, in the pre-existing shape.
- Group identical items instead of repeating them (`summarizeQueue`: title + state + reason → one
  row with a `count` and the `queueIds`).
- Cap lists with `capList` and say how to get the rest; no single response should be huge.
- If a tool states a conclusion, it must be correct — small models repeat tool conclusions verbatim.

Adopted by: `get_flux_status`, `get_certificate_status`, `get_secrets_status`, `get_pvcs`,
`get_sonarr_queue`, `get_radarr_queue`. `get_backup_status` (a short list) keeps its items and
adds a computed `lastRunFailed` per job. Measured by the read-only exam in pi-cluster
`docs/research/goose-hot-coder-eval/`.

## Adding New Tools

1. Create tool implementation in `src/tools/<category>.ts`. `role` and `readOnly` are both required:
```typescript
export const myNewTool: Tool = {
  name: 'my_new_tool',
  role: 'cluster-ops', // required: 'cluster-ops' | 'network-debug' | 'media' | 'household'
  readOnly: false,
  description: 'What this tool does',
  inputSchema: {
    type: 'object',
    properties: {
      param1: { type: 'string', description: 'First param' }
    },
    required: ['param1']
  },
  handler: async (params) => {
    // Implementation
    return { result: 'data' };
  }
};
```

2. Register in `src/tools/index.ts`

3. If new K8s permissions needed:
   - Update `k8s/clusterrole.yaml`
   - Document in this file

4. Test locally before deploying

## Troubleshooting

### Pod won't start
- Check ServiceAccount exists: `kubectl get sa mcp-homelab -n mcp-homelab`
- Check RBAC: `kubectl auth can-i list pods --as=system:serviceaccount:mcp-homelab:mcp-homelab`
- Check secrets synced: `kubectl get externalsecrets -n mcp-homelab`

### HTTP connection fails
- Verify Tailscale connected
- Check API key in request header
- Check ingress: `kubectl describe ingress mcp-homelab -n mcp-homelab`
- Check cert: `kubectl get certificate -n mcp-homelab`

### Tool returns permission denied
- Check ClusterRole has required verb/resource
- Check ClusterRoleBinding references correct ServiceAccount
- For deployment restart, verify it's in the whitelist

### MCP tools return "Server not initialized"
This error means the client is using a stale session ID after the server restarted.

**Cause**: MCP Streamable HTTP uses sessions. When the server pod restarts (new deployment, crash, node migration), existing session IDs become invalid. The client may still be holding the old session ID.

**Solution**: Start a fresh Claude Code session (`claude` in a new terminal). The new session will perform proper initialization handshake.

**Note**: This is a client-side issue, not a server bug. If you see this after deploying a new version, don't assume the code is broken - test with a fresh session first.

### Tool returns "[object Object]" in error message
This indicates improper error serialization. K8s client errors are often plain objects, not Error instances.

**Pattern to avoid**:
```typescript
// BAD: String(err) returns "[object Object]" for objects
const msg = err instanceof Error ? err.message : String(err);
```

**Correct pattern**:
```typescript
// GOOD: Properly handle K8s error structure
if (err instanceof Error) {
  msg = err.message;
} else if (err && typeof err === 'object') {
  const asRecord = err as Record<string, unknown>;
  // K8s errors often have: { response: { body: { message: '...' } } }
  if (asRecord.response?.body?.message) {
    msg = asRecord.response.body.message;
  } else {
    msg = JSON.stringify(err);
  }
} else {
  msg = String(err);
}
```

## Coding Standards

### Error Handling

**K8s Client Errors**: The `@kubernetes/client-node` library throws objects with nested structure, not standard Error instances. Always check for:
- `err.response.body.message` - The actual error message from K8s API
- `err.statusCode` - HTTP status code
- `err.body` - Response body (may be string or object)

See `src/utils/errors.ts` for the canonical `k8sError()` helper.

**Never use `String(obj)`** for unknown error types - it returns `[object Object]`. Use `JSON.stringify()` for objects.

**Nullable responses**: K8s API responses can return `undefined` or `null` for empty results (e.g., empty logs). Always use nullish coalescing:
```typescript
return response.body ?? '';  // Not just response.body
```

### Testing After Deployment

When deploying a new version:
1. Wait for pod to become Ready
2. **Start a fresh Claude Code session** (critical for HTTP transport)
3. Test basic tools (`get_cluster_health`) before complex ones
4. Check pod logs if tools fail: `kubectl logs -n mcp-homelab deploy/mcp-homelab`

### Incident Reference: v0.1.8-v0.1.11 Regression

**Timeline**:
- v0.1.8: Added error handling improvements, appeared broken after deploy
- v0.1.9: Incorrectly reverted changes (misdiagnosed as code bug)
- v0.1.10: Re-applied changes, discovered actual bug: `String(err)` → `[object Object]`
- v0.1.11: Fixed with proper object serialization

**Lessons**:
1. "Server not initialized" after deploy = stale client session, not code bug
2. Always test with fresh Claude Code session after server restart
3. Never use `String()` for unknown error types
4. K8s errors need special handling - they're not Error instances
