#!/usr/bin/env bash
set -uo pipefail
cd "$(git rev-parse --show-toplevel)"
ROOT="$(pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
FAILS=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAILS=$((FAILS+1)); }

# ---- behaviour checks: run the real registry and the real server over an in-memory MCP pair ----
cat > "$TMP/check.ts" <<TS
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readFileSync } from 'node:fs';
import { tools } from '$ROOT/src/tools/index.js';
import { createServer } from '$ROOT/src/server.js';

const TABLE: Record<string, string[]> = {
  'cluster-ops': ['get_cluster_health','restart_deployment','describe_resource','get_pod_logs','get_flux_status','reconcile_flux','get_certificate_status','get_secrets_status','refresh_secret','get_ingress_status','get_pvcs','get_backup_status','trigger_backup','get_cronjob_details','get_job_logs'],
  'network-debug': ['get_node_networking','get_iptables_rules','get_conntrack_entries','curl_ingress','test_pod_connectivity','get_dns_status','test_dns_query','update_pihole_gravity','get_pihole_whitelist','get_pihole_queries','diagnose_dns','get_tailscale_status'],
  media: ['get_quality_profile','reject_and_search','get_subtitle_status','get_subtitle_history','search_subtitles','get_radarr_queue','get_radarr_history','search_radarr_movie','get_sonarr_queue','get_sonarr_history','search_sonarr_episode','get_sabnzbd_queue','get_sabnzbd_history','retry_sabnzbd_download','pause_resume_sabnzbd','get_media_status','fix_jellyfin_metadata','touch_nas_path'],
  household: ['get_mealie_status','search_mealie_recipes','get_mealie_recipe','import_mealie_recipe_url','parse_mealie_recipe_ingredients'],
};
const WRITES = ['restart_deployment','reconcile_flux','refresh_secret','trigger_backup','fix_jellyfin_metadata','touch_nas_path','update_pihole_gravity','import_mealie_recipe_url','parse_mealie_recipe_ingredients','retry_sabnzbd_download','pause_resume_sabnzbd','search_radarr_movie','search_sonarr_episode','search_subtitles','reject_and_search'];
const sorted = (a: string[]) => [...a].sort();
const j = (a: unknown) => JSON.stringify(a);
const ALL = sorted(Object.values(TABLE).flat());
const roleOf = (n: string) => Object.keys(TABLE).find((r) => TABLE[r].includes(n));
let bad = 0;
function check(label: string, got: unknown, want: unknown) {
  if (j(got) === j(want)) console.log('PASS: ' + label);
  else { bad++; console.log('FAIL: ' + label + '\n  got  ' + j(got) + '\n  want ' + j(want)); }
}

async function connect(env: string | undefined, scope: 'full' | 'readonly') {
  if (env === undefined) delete process.env.MCP_ROLES; else process.env.MCP_ROLES = env;
  const server = createServer(scope);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 't', version: '0' });
  await server.connect(a);
  await client.connect(b);
  return client;
}
async function list(env: string | undefined, scope: 'full' | 'readonly') {
  const c = await connect(env, scope);
  return sorted((await c.listTools()).tools.map((t) => t.name));
}
async function call(env: string | undefined, scope: 'full' | 'readonly', name: string, args: Record<string, unknown>) {
  const c = await connect(env, scope);
  const r = await c.callTool({ name, arguments: args });
  return (r.content as Array<{ text: string }>)[0].text;
}

async function main() {
  check('table covers exactly 50 distinct tools (15+12+18+5)', [ALL.length, new Set(ALL).size], [50, 50]);
  const names = tools.map((t) => t.name);
  check('registry has exactly the 50 design tools', sorted(names), ALL);
  check('every tool has the role from design section 2', sorted(tools.map((t) => t.name + '=' + String((t as unknown as { role?: string }).role))), sorted(ALL.map((n) => n + '=' + roleOf(n))));
  check('tool names and readOnly flags unchanged: write tools are exactly the pre-change set', sorted(tools.filter((t) => !t.readOnly).map((t) => t.name)), sorted(WRITES));

  check('MCP_ROLES unset, full: the 50 tools', await list(undefined, 'full'), ALL);
  check('MCP_ROLES blank, full: the 50 tools', await list(' ', 'full'), ALL);
  check('MCP_ROLES empty, full: the 50 tools', await list('', 'full'), ALL);
  check('MCP_ROLES unset, readonly: 35 read-only tools', await list(undefined, 'readonly'), sorted(ALL.filter((n) => !WRITES.includes(n))));

  const mediaRO = sorted(TABLE.media.filter((n) => !WRITES.includes(n)));
  check('media readonly list is the 10 read-only media tools', [mediaRO.length, await list('media', 'readonly')], [10, mediaRO]);
  check('media full list is the 18 media tools', await list('media', 'full'), sorted(TABLE.media));
  check('media,household full is the union (23)', await list('media,household', 'full'), sorted([...TABLE.media, ...TABLE.household]));
  check('spaces around names are tolerated', await list(' household , media ', 'full'), sorted([...TABLE.media, ...TABLE.household]));
  check('cluster-ops full (15)', await list('cluster-ops', 'full'), sorted(TABLE['cluster-ops']));
  check('cluster-ops readonly (11)', await list('cluster-ops', 'readonly'), sorted(TABLE['cluster-ops'].filter((n) => !WRITES.includes(n))));
  check('household readonly (3)', await list('household', 'readonly'), sorted(TABLE.household.filter((n) => !WRITES.includes(n))));

  const unknownRestart = j({ error: true, code: 'UNKNOWN_TOOL', message: 'Unknown tool: restart_deployment' });
  check('restart_deployment under MCP_ROLES=media is UNKNOWN_TOOL', await call('media', 'full', 'restart_deployment', { namespace: 'x', deployment: 'y' }), unknownRestart);
  check('same answer as a nonexistent tool', (await call('media', 'full', 'restart_deployment', {})).replace('restart_deployment', 'N'), (await call('media', 'full', 'no_such_tool', {})).replace('no_such_tool', 'N'));
  check('out-of-role read tool (get_pod_logs) under media is UNKNOWN_TOOL', await call('media', 'full', 'get_pod_logs', {}), j({ error: true, code: 'UNKNOWN_TOOL', message: 'Unknown tool: get_pod_logs' }));
  check('household tool called under media is UNKNOWN_TOOL', await call('media', 'full', 'get_mealie_status', {}), j({ error: true, code: 'UNKNOWN_TOOL', message: 'Unknown tool: get_mealie_status' }));
  check('readonly + in-role write tool is still UNKNOWN_TOOL', await call('cluster-ops', 'readonly', 'restart_deployment', {}), unknownRestart);

  for (const [bogus, badName] of [['bogus', 'bogus'], ['media,bogus', 'bogus'], ['Media', 'Media'], ['media,,household', ''], ['media, ,household', '']]) {
    let msg = '';
    try { await connect(bogus, 'full'); } catch (e) { msg = e instanceof Error ? e.message : String(e); }
    check('MCP_ROLES=' + JSON.stringify(bogus) + ' is refused with a message naming MCP_ROLES and the entry as: unknown role "' + badName + '"', [msg.includes('MCP_ROLES'), msg.includes('unknown role ' + JSON.stringify(badName))], [true, true]);
  }

  // CLAUDE.md: each of the 50 tools has exactly one Tools Reference row, and that row names exactly its own role.
  const md = readFileSync('$ROOT/CLAUDE.md', 'utf8');
  const ref = md.slice(md.indexOf('## Tools Reference'), md.indexOf('## Secrets Required'));
  const rowsByTool: Record<string, number> = {}; const wrong: string[] = [];
  for (const line of ref.split('\n')) {
    const m = /^\|\s*\`([a-z_]+)\`\s*\|/.exec(line);
    const role = m ? roleOf(m[1]) : undefined;
    if (!m || !role) continue;
    rowsByTool[m[1]] = (rowsByTool[m[1]] ?? 0) + 1;
    const cells = line.split('|').map((c) => c.trim().replace(/\`/g, ''));
    if (j(Object.keys(TABLE).filter((r) => cells.includes(r))) !== j([role])) wrong.push(m[1]);
  }
  check('CLAUDE.md: every one of the 50 tools has exactly one row (tools with a row count != 1: none)', ALL.filter((n) => rowsByTool[n] !== 1), []);
  check('CLAUDE.md: every tool row names exactly its own role (wrong: none)', wrong, []);

  process.exit(bad ? 1 : 0);
}
main().catch((e) => { console.log('FAIL: check script crashed: ' + (e instanceof Error ? e.message : String(e))); process.exit(1); });
TS
cp "$TMP/check.ts" "$ROOT/.verify-check.ts"
npx tsx "$ROOT/.verify-check.ts" 2>"$TMP/err.txt"; rc=$?
rm -f "$ROOT/.verify-check.ts"
[ $rc -eq 0 ] || { FAILS=$((FAILS+1)); head -5 "$TMP/err.txt"; }

# ---- startup refuses an unknown role (real entry point) ----
out="$(MCP_ROLES=bogus MCP_TRANSPORT=stdio timeout 25 npx tsx src/index.ts </dev/null 2>&1)"; rc=$?
if [ $rc -ne 0 ] && [ $rc -ne 124 ] && echo "$out" | grep -q 'MCP_ROLES' && echo "$out" | grep -q 'bogus'; then pass "MCP_ROLES=bogus: src/index.ts exits non-zero naming MCP_ROLES and bogus"; else fail "MCP_ROLES=bogus: src/index.ts exit=$rc output=$out"; fi
out="$(MCP_ROLES=bogus MCP_TRANSPORT=http MCP_PORT=39871 timeout 25 npx tsx src/index.ts </dev/null 2>&1)"; rc=$?
if [ $rc -ne 0 ] && [ $rc -ne 124 ] && echo "$out" | grep -q 'MCP_ROLES'; then pass "MCP_ROLES=bogus with http transport also refuses at startup"; else fail "http startup with bogus role did not fail (exit=$rc)"; fi

# ---- type level: role is required and closed ----
cat > "$TMP/types.ts" <<TS
import type { Tool } from '$ROOT/src/tools/index.js';
const h = async (): Promise<unknown> => ({});
const schema = { type: 'object' as const, properties: {} };
export const ok: Tool = { name: 'a', role: 'media', readOnly: true, description: '', inputSchema: schema, handler: h };
// @ts-expect-error role is required
export const missing: Tool = { name: 'a', readOnly: true, description: '', inputSchema: schema, handler: h };
// @ts-expect-error role must be one of the four names
export const wrong: Tool = { name: 'a', role: 'bogus', readOnly: true, description: '', inputSchema: schema, handler: h };
TS
if npx tsc --noEmit --strict --skipLibCheck --target es2022 --module nodenext --moduleResolution nodenext "$TMP/types.ts" >"$TMP/tsc.txt" 2>&1; then pass "Tool.role is required and restricted to the four role names"; else fail "Tool.role typing: $(head -3 "$TMP/tsc.txt")"; fi

# ---- docs deliverable ----
row="$(grep -E '^\|\s*`MCP_ROLES`\s*\|' README.md | head -1)"
if [ -n "$row" ] && (for r in cluster-ops network-debug media household; do echo "$row" | grep -q "$r" || exit 1; done) && echo "$row" | grep -Eqi 'unset|empty|all'; then pass "README MCP_ROLES row lists the four roles and the unset default"; else fail "README MCP_ROLES row missing, or lacks the four role names / the unset default"; fi

# ---- docs deliverable: the Adding New Tools template compiles-in-spirit (shows role) ----
tmpl="$(awk '/^export const myNewTool: Tool = \{/{f=1} f{print} f&&/^\};/{exit}' CLAUDE.md)"
if echo "$tmpl" | grep -Eq "^\s*role:\s*'(cluster-ops|network-debug|media|household)'"; then pass "CLAUDE.md Adding New Tools template has a role line"; else fail "CLAUDE.md Adding New Tools template has no role line"; fi

# ---- the new test file must exist (its contents are not read; npm test already ran it) ----
if [ -f src/__tests__/roles.test.ts ]; then pass "src/__tests__/roles.test.ts exists"; else fail "src/__tests__/roles.test.ts missing"; fi

[ "$FAILS" -eq 0 ] && { echo "ALL CHECKS PASSED"; exit 0; }
echo "$FAILS check group(s) failed"; exit 1
