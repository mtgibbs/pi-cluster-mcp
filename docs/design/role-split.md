# Design: split the homelab MCP into roles

**Date**: 2026-11-30
**Status**: Steps 1, 2 and 4 done; step 3 dropped (2026-12-02). Steps 5–7 open.
**Context**: one server, 50 tools, every credential in one pod. Any caller with the full key holds all of it.

---

## 1. Why

- **Blast radius.** The server holds a Kubernetes service account (patches Deployments and Flux
  objects, creates Jobs, and through namespaced Roles execs into Pi-hole, Jellyfin and a privileged
  `hostNetwork` debug agent on every node), the Pi-hole
  password, six media-app API keys, the Mealie token and NAS SSH settings. An agent that only needs pod
  logs gets all of it with the full key.
- **Tool choice.** A small local model picks the wrong tool from a 50-tool list far more often than
  from 12–18. Roles give each agent a short, coherent list.
- **Per-agent scope.** Each consumer gets only the roles it needs: the ops-investigator gets
  `cluster-ops` + `network-debug`, a media agent gets `media`, and so on.

## 2. The roles

Every tool belongs to exactly one role. (W) = not `readOnly`.

| Role | Tools | Credentials it needs |
|---|---|---|
| **cluster-ops** (15) | `get_cluster_health`, `restart_deployment` (W), `describe_resource`, `get_pod_logs`, `get_flux_status`, `reconcile_flux` (W), `get_certificate_status`, `get_secrets_status`, `refresh_secret` (W), `get_ingress_status`, `get_pvcs`, `get_backup_status`, `trigger_backup` (W), `get_cronjob_details`, `get_job_logs` | Kubernetes SA with today's `mcp-homelab` ClusterRole (no exec) |
| **network-debug** (12) | `get_node_networking`, `get_iptables_rules`, `get_conntrack_entries`, `curl_ingress`, `test_pod_connectivity`, `get_dns_status`, `test_dns_query`, `update_pihole_gravity` (W), `get_pihole_whitelist`, `get_pihole_queries`, `diagnose_dns`, `get_tailscale_status` | Kubernetes SA with the `mcp-homelab-debug-agent-exec` and `mcp-homelab-pihole-exec` Roles (exec into a privileged `hostNetwork` pod on every node); Pi-hole password/token. **Highest privilege.** |
| **media** (18) | `get_quality_profile`, `reject_and_search` (W), `get_subtitle_status`, `get_subtitle_history`, `search_subtitles` (W), `get_radarr_queue`, `get_radarr_history`, `search_radarr_movie` (W), `get_sonarr_queue`, `get_sonarr_history`, `search_sonarr_episode` (W), `get_sabnzbd_queue`, `get_sabnzbd_history`, `retry_sabnzbd_download` (W), `pause_resume_sabnzbd` (W), `get_media_status`, `fix_jellyfin_metadata` (W), `touch_nas_path` (W) | Sonarr, Radarr, Bazarr, SABnzbd, Jellyfin, Immich keys; read pods in the media namespaces (`get_media_status`); optional NAS SSH settings (`touch_nas_path`). No exec: `fix_jellyfin_metadata` uses the Jellyfin HTTP API (see §6) |
| **household** (5) | `get_mealie_status`, `search_mealie_recipes`, `get_mealie_recipe`, `import_mealie_recipe_url` (W), `parse_mealie_recipe_ingredients` (W) | Mealie token |

The exact credentials and Kubernetes permissions each role needs are in §6, the output of step 2.

## 3. Shape: one image, several deployments

Split at **deploy time** first. Each tool gets a `role`; the server exposes only the roles named in
`MCP_ROLES`. pi-cluster runs the same image once per role, each Deployment with only its role's
secrets, service account and API key pair. That gives the security and tool-list wins without
restructuring the repo. Separate packages or repos come later, only if a role starts to diverge
(different release cadence, a different language, a second consumer outside the homelab).

Rules:

- `MCP_ROLES` unset = every role (today's behaviour, so the current deployment is unchanged).
- An unknown role name in `MCP_ROLES` makes the server refuse to start.
- Roles and scopes compose: the read-only key of a `media` server sees only `media`'s read-only tools.
- A tool outside the active roles answers exactly like a nonexistent tool (same rule `readonly` uses
  today), so a caller cannot probe for other roles.
- A server only requires the credentials of its active roles. Missing credentials for an inactive role
  are not an error.

## 4. Steps

Each step is one factory request (pi-cluster `POST /webhook/factory-request`, origin `human`) and one PR
here, reviewed and merged by a person before the next request is sent: the intake does not order
requests, and a step sent early would build against the old `main`. Steps 1–5 are code in this repo;
steps 6–7 are pi-cluster manifests and go through pi-cluster PRs, not the factory.

1. **Role field + `MCP_ROLES` filter.** Add `role` to `Tool` (required, like `readOnly`), assign every
   tool per §2, filter in `toolsForScope`/`handleToolCall`, and follow the §3 rules.
   *Verify:* a test pins the role → tools table to §2 (fails if a tool is added without a role or moves
   role); with `MCP_ROLES` unset the tool list equals today's 50; `MCP_ROLES=media` + read-only key gives
   exactly `media`'s read-only tools; an out-of-role call returns `UNKNOWN_TOOL`; `MCP_ROLES=bogus`
   fails at startup. `readonly-scope.test.ts`'s write-tool list is unchanged.
2. **Credentials per role.** Each client declares the env vars it reads; each role lists the clients its
   tools may use. A test walks each role's tool modules' imports and fails if a role reaches a client
   outside its list. Map each exec Role (`k8s/debug-agent-role.yaml`) to the one role that uses it. Startup checks only the active roles' env vars. Document the resulting
   role → env vars → Kubernetes permissions table here (it drives step 6).
   *Verify:* the import-graph test fails when a `media` tool imports the Kubernetes exec client (prove it
   red once); a `household` server starts with only `MEALIE_*` set.
3. **Retire NAS SSH.** `touch_nas_path` cannot work in production: the pi-cluster deployment never sets
   `NAS_HOST`, `NAS_USER` or `NAS_PRIVATE_KEY`, and `NAS_ALLOWED_PATHS` still names Synology
   `/volume1/...` paths, from before storage moved to the QNAP. Remove the tool, `clients/synology.ts`,
   `node-ssh` and the `NAS_*` env; drop `getAllowedPaths` from `media.ts`.
   **Dropped 2026-12-02:** the Synology is coming back as a storage option, so the tool and client stay
   in `media`. Step 2 makes every `NAS_*` variable optional: a media server starts without them and
   `touch_nas_path` reports the missing setting when called.
4. **Defects in place.** `get_subtitle_history` (Bazarr answers HTML; factory request already sent
   2026-11-30) and `get_tailscale_status` (connector `ready: false` while its pod is Ready and its routes
   are active). One request each.
5. **Media: replace a bad release.** The `lookup_*`, extended `search_*`, `grab_*` and `blocklist_*` tools
   and the `reject_and_search` command fix, as specified in the arr-release-replace idea. All new tools
   carry `role: media`.
6. **pi-cluster: four Deployments** (`mcp-cluster-ops`, `mcp-network-debug`, `mcp-media`,
   `mcp-household`), same image, `MCP_ROLES` set, each with its own ExternalSecret subset, service
   account and RBAC from step 2's table, a full + read-only API key pair per role (genuinely per-role
   credentials, so new 1Password items), and an ingress host each. The existing all-roles `mcp-homelab`
   Deployment stays up unchanged during the move.
7. **Cut over and remove.** Point every consumer at its roles (laptop and harness `.mcp.json`, agent
   manifests such as the ops-investigator, n8n, anything found by searching pi-cluster for
   `mcp.lab.mtgibbs.dev`), then delete the all-roles Deployment and its credentials. The
   ops-investigator's `mcp-tool-defect` resource (`mcp-homelab/McpTool/<tool>`) keeps working: tool
   names do not change.

## 5. Open questions

- **Household as its own server**, or folded into `media` as a general "apps" role? Its own server is one
  more Deployment for 5 tools, but keeps a family-facing agent away from arr write tools.
- **Read-only key per role**, or only a full key for roles whose consumers are all trusted?
- **Factory accept rules.** pi-cluster's `accepts` list (`mcp-homelab/McpTool/<tool>`) is applied only
  where n8n routes *agent* plans; the intake does not check it, so person-made requests for steps 1–5
  need no change there.

## 6. Role → credentials → Kubernetes permissions (step 2 output)

How it is enforced in code:

- Every module in `src/clients/` exports `ENV` (`required` groups, any one name of a group satisfies
  it, and `optional` names). A test checks the declaration equals the `process.env.*` names the module
  reads.
- `src/roles.ts` `ROLE_CLIENTS` lists, per role, the client modules its tool modules reach.
  `src/__tests__/role-boundaries.test.ts` walks each `src/tools/*.ts` module's imports transitively
  (any depth; `import type` / `export type` statements are erased by tsc and do not count; mixed,
  side-effect, re-export and dynamic imports do) and fails if a module reaches a client outside its
  role's list, reaches another role's tool module, or if a role's list holds a client none of its
  modules reach.
- Kubernetes exec lives in its own client, `clients/kubernetes-exec.ts`, so "no exec" is a checkable
  property of a role. `kubernetes.ts` holds only the read and patch helpers.
- At startup, `checkRoleEnv` requires the active roles' `required` groups. With `MCP_ROLES` set, a gap
  stops the server; with it unset (the all-roles deployment) a gap is only logged, as before.

| Role | Clients | Required env | Optional env | Kubernetes permissions |
|---|---|---|---|---|
| **cluster-ops** | kubernetes | — | `KUBERNETES_SERVICE_HOST` | Today's `mcp-homelab` ClusterRole without `tailscale.com/connectors`. No exec Role. |
| **network-debug** | kubernetes, kubernetes-exec, pihole | `PIHOLE_API_TOKEN` or `PIHOLE_PASSWORD` | `PIHOLE_URL` | get/list pods in `pihole`, `mcp-homelab` (debug agent) and `tailscale`; get `pods/log` in `pihole`; list nodes (node-name validation); get/list `tailscale.com/connectors`. Exec Roles `mcp-homelab-debug-agent-exec` (ns `mcp-homelab`) and `mcp-homelab-pihole-exec` (ns `pihole`). |
| **media** | kubernetes, jellyfin, immich, bazarr, sonarr, radarr, sabnzbd, synology | `JELLYFIN_API_KEY`, `IMMICH_API_KEY`, `BAZARR_API_KEY`, `SONARR_API_KEY`, `RADARR_API_KEY`, `SABNZBD_API_KEY` | `*_URL` for each; `NAS_HOST`, `NAS_USER`, `NAS_PRIVATE_KEY`, `NAS_ALLOWED_PATHS` | list pods in `jellyfin` and `immich` (`get_media_status`). No exec Role. |
| **household** | mealie | `MEALIE_API_TOKEN` | `MEALIE_URL`, `MEALIE_PUBLIC_URL`, `MEALIE_GROUP_SLUG` | None: no service-account token needed (`automountServiceAccountToken: false`). |

Every role also needs its own `MCP_API_KEY` (and optionally `MCP_READONLY_API_KEY`).

Exec Roles in `k8s/debug-agent-role.yaml` (pinned by `EXEC_ROLES` in `src/roles.ts` and its test):

| Exec Role | Used by |
|---|---|
| `mcp-homelab-debug-agent-exec` | network-debug (`utils/debug-agent.ts`: node networking, iptables, conntrack, `curl_ingress`, `test_pod_connectivity`) |
| `mcp-homelab-pihole-exec` | network-debug (`tools/dns.ts`: `test_dns_query`, `diagnose_dns`) |
| `mcp-homelab-jellyfin-exec` | **nobody**: drop it in step 6 |

The Kubernetes column is read from the code (which namespaces and resources each role's tools call),
not generated; step 6 should confirm it against `kubectl auth can-i` on each new service account.
