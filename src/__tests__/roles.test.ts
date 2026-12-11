import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  ROLES,
  tools,
  parseRoles,
  toolsForScope,
  handleToolCall,
  type Role,
} from '../tools/index.js';

// The role assignment from docs/design/role-split.md §2, pinned here so a tool that gains a role,
// moves role, or lands without one fails this test.
const ROLE_TABLE: Record<Role, string[]> = {
  'cluster-ops': [
    'get_cluster_health', 'restart_deployment', 'describe_resource', 'get_pod_logs',
    'get_flux_status', 'reconcile_flux', 'get_certificate_status', 'get_secrets_status',
    'refresh_secret', 'get_ingress_status', 'get_pvcs', 'get_backup_status', 'trigger_backup',
    'get_cronjob_details', 'get_job_logs', 'prometheus_query', 'get_firing_alerts',
  ],
  'network-debug': [
    'get_node_networking', 'get_iptables_rules', 'get_conntrack_entries', 'curl_ingress',
    'test_pod_connectivity', 'get_dns_status', 'test_dns_query', 'update_pihole_gravity',
    'get_pihole_whitelist', 'get_pihole_queries', 'diagnose_dns', 'get_tailscale_status',
  ],
  media: [
    'get_quality_profile', 'reject_and_search', 'get_subtitle_status', 'get_subtitle_history',
    'search_subtitles', 'get_radarr_queue', 'get_radarr_history', 'search_radarr_movie',
    'get_sonarr_queue', 'get_sonarr_history', 'search_sonarr_episode', 'get_sabnzbd_queue',
    'get_sabnzbd_history', 'retry_sabnzbd_download', 'pause_resume_sabnzbd', 'get_media_status',
    'fix_jellyfin_metadata', 'touch_nas_path',
  ],
  household: [
    'get_mealie_status', 'search_mealie_recipes', 'get_mealie_recipe', 'import_mealie_recipe_url',
    'parse_mealie_recipe_ingredients',
  ],
};

// Every tool that changes state somewhere; media's read-only subset is derived from it.
const WRITE_TOOLS = [
  'restart_deployment', 'reconcile_flux', 'refresh_secret', 'trigger_backup',
  'fix_jellyfin_metadata', 'touch_nas_path', 'update_pihole_gravity',
  'import_mealie_recipe_url', 'parse_mealie_recipe_ingredients',
  'retry_sabnzbd_download', 'pause_resume_sabnzbd',
  'search_radarr_movie', 'search_sonarr_episode', 'search_subtitles', 'reject_and_search',
];

const ALL_TOOLS = Object.values(ROLE_TABLE).flat();
const sorted = (names: string[]): string[] => [...names].sort();
const namesOf = (list: { name: string }[]): string[] => sorted(list.map((t) => t.name));
const text = (result: Awaited<ReturnType<typeof handleToolCall>>): string => result.content[0].text;

describe('tool roles', () => {
  it('pins every tool to its role from the design table', () => {
    expect(sorted(Object.keys(ROLE_TABLE) as Role[])).toEqual(sorted([...ROLES]));
    expect(ALL_TOOLS.length).toBe(52);
    expect(new Set(ALL_TOOLS).size).toBe(52);
    expect(namesOf(tools)).toEqual(sorted(ALL_TOOLS));
    for (const [role, toolNames] of Object.entries(ROLE_TABLE)) {
      expect(namesOf(tools.filter((t) => t.role === role))).toEqual(sorted(toolNames));
    }
  });

  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.MCP_ROLES;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  it('lists all 52 tools when MCP_ROLES is unset', () => {
    expect(namesOf(toolsForScope('full'))).toEqual(sorted(ALL_TOOLS));
    expect(namesOf(toolsForScope('full', parseRoles(undefined)))).toEqual(sorted(ALL_TOOLS));
    expect(namesOf(toolsForScope('full', parseRoles('')))).toEqual(sorted(ALL_TOOLS));
    expect(namesOf(toolsForScope('full', parseRoles(' ')))).toEqual(sorted(ALL_TOOLS));
    expect(toolsForScope('readonly')).toHaveLength(37);
  });

  it('lists only read-only media tools for MCP_ROLES=media with the readonly scope', () => {
    const mediaReadOnly = ROLE_TABLE.media.filter((n) => !WRITE_TOOLS.includes(n));
    expect(mediaReadOnly).toHaveLength(10);
    expect(namesOf(toolsForScope('readonly', parseRoles('media')))).toEqual(sorted(mediaReadOnly));
  });

  it('answers UNKNOWN_TOOL for restart_deployment when MCP_ROLES=media', async () => {
    const roles = parseRoles('media');
    const res = await handleToolCall('restart_deployment', { namespace: 'x', deployment: 'y' }, 'full', roles);
    expect(JSON.parse(text(res))).toEqual({
      error: true,
      code: 'UNKNOWN_TOOL',
      message: 'Unknown tool: restart_deployment',
    });
    // Indistinguishable from a tool that does not exist.
    const missing = await handleToolCall('no_such_tool', {}, 'full', roles);
    expect(text(res).replace('restart_deployment', 'N')).toBe(text(missing).replace('no_such_tool', 'N'));
  });

  it('refuses an unknown role in MCP_ROLES', () => {
    for (const bad of ['bogus', 'media,bogus', 'Media', 'media,,household', 'media, ,household']) {
      expect(() => parseRoles(bad), bad).toThrow(/MCP_ROLES/);
    }
    expect(() => parseRoles('bogus')).toThrow('MCP_ROLES: unknown role "bogus"');
    expect(() => parseRoles('media,,household')).toThrow('MCP_ROLES: unknown role ""');
  });

  it('lists the union for MCP_ROLES=media,household', () => {
    expect(namesOf(toolsForScope('full', parseRoles('media,household')))).toEqual(
      sorted([...ROLE_TABLE.media, ...ROLE_TABLE.household])
    );
    expect(namesOf(toolsForScope('full', parseRoles(' household , media ')))).toEqual(
      sorted([...ROLE_TABLE.media, ...ROLE_TABLE.household])
    );
  });
});
