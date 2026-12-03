import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROLES, type Role } from '../tools/index.js';
import { CLIENT_ENV, EXEC_ROLES, ROLE_CLIENTS, checkRoleEnv, missingEnv, type ClientName } from '../roles.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = resolve(SRC, '..');
const sorted = <T extends string>(xs: Iterable<T>): T[] => [...xs].sort();

// --- Import graph -------------------------------------------------------------------------------
//
// An edge is any relative module specifier in a statement that survives compilation:
//   import x from '…' / import { a } from '…' / import * as m from '…' / import '…'
//   export { a } from '…' / export * from '…' / import('…')
// Statements that are type-only as a whole (`import type …`, `export type … from`) are erased by tsc
// and are not edges. A mixed `import { a, type B }` is an edge. The walk is transitive: every module
// reached through any number of edges counts, so a tool → utils → client chain is caught.

const STATIC_EDGE = /^[ \t]*(import|export)\s+(type\s+)?(?:[^;()='"]*?\s+from\s+)?['"]([^'"]+)['"]/gm;
const DYNAMIC_EDGE = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

export function edges(source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(STATIC_EDGE)) {
    if (m[2]) continue; // type-only statement
    if (m[1] === 'export' && !/\sfrom\s/.test(m[0])) continue; // `export '…'` is not a statement
    out.push(m[3]);
  }
  for (const m of source.matchAll(DYNAMIC_EDGE)) out.push(m[1]);
  return out.filter((s) => s.startsWith('.'));
}

type Reader = (path: string) => string | undefined;

const diskReader: Reader = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);

// Every module reachable from `entry` (absolute .ts path), entry included.
export function reachable(entry: string, read: Reader): Set<string> {
  const seen = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const source = read(file);
    if (source === undefined) throw new Error(`import graph: cannot read ${file}`);
    seen.add(file);
    for (const spec of edges(source)) {
      queue.push(resolve(dirname(file), spec.replace(/\.js$/, '.ts')));
    }
  }
  return seen;
}

function clientsIn(files: Iterable<string>, root: string): Set<string> {
  const clients = new Set<string>();
  for (const f of files) {
    const rel = relative(root, f);
    const m = /^clients\/([^/]+)\.ts$/.exec(rel);
    if (m) clients.add(m[1]);
  }
  return clients;
}

// --- The real tree ------------------------------------------------------------------------------

const TOOLS_DIR = join(SRC, 'tools');
const toolModules = readdirSync(TOOLS_DIR)
  .filter((f) => f.endsWith('.ts') && f !== 'index.ts')
  .map((f) => join(TOOLS_DIR, f));

function roleOf(file: string): Role {
  const roles = new Set([...readFileSync(file, 'utf8').matchAll(/\brole:\s*'([a-z-]+)'/g)].map((m) => m[1]));
  if (roles.size !== 1) throw new Error(`${relative(SRC, file)} declares roles ${[...roles].join(', ') || 'none'}`);
  return [...roles][0] as Role;
}

describe('role → client boundaries', () => {
  const byRole = new Map<Role, Set<string>>(ROLES.map((r) => [r, new Set<string>()]));
  const roleOfModule = new Map(toolModules.map((f) => [f, roleOf(f)]));

  for (const file of toolModules) {
    const role = roleOfModule.get(file)!;
    const reached = reachable(file, diskReader);

    it(`${relative(SRC, file)} (${role}) reaches only its role's clients and tool modules`, () => {
      const clients = clientsIn(reached, SRC);
      for (const c of clients) byRole.get(role)!.add(c);
      const outside = sorted(clients).filter((c) => !ROLE_CLIENTS[role].includes(c as ClientName));
      expect(outside, `clients outside ROLE_CLIENTS['${role}']`).toEqual([]);

      const foreignTools = [...reached]
        .filter((f) => f !== file && roleOfModule.has(f) && roleOfModule.get(f) !== role)
        .map((f) => relative(SRC, f));
      expect(foreignTools, 'tool modules of another role').toEqual([]);
      expect(reached.has(join(TOOLS_DIR, 'index.ts')), 'value import of tools/index.ts').toBe(false);
    });
  }

  it('ROLE_CLIENTS lists exactly the clients each role reaches (no stale grants)', () => {
    for (const role of ROLES) {
      expect(sorted(ROLE_CLIENTS[role]), role).toEqual(sorted(byRole.get(role)!));
    }
  });

  it('declares the env of every client module, matching what it reads', () => {
    const files = readdirSync(join(SRC, 'clients')).filter((f) => f.endsWith('.ts'));
    expect(sorted(files.map((f) => f.replace(/\.ts$/, '')))).toEqual(sorted(Object.keys(CLIENT_ENV)));
    for (const f of files) {
      const name = f.replace(/\.ts$/, '') as ClientName;
      const reads = new Set(
        [...readFileSync(join(SRC, 'clients', f), 'utf8').matchAll(/process\.env\.([A-Z0-9_]+)/g)].map((m) => m[1])
      );
      const env = CLIENT_ENV[name];
      expect(sorted([...env.required.flat(), ...env.optional]), name).toEqual(sorted(reads));
    }
  });

  it('maps every exec Role in k8s/debug-agent-role.yaml, and only exec roles import the exec client', () => {
    const yaml = readFileSync(join(REPO, 'k8s', 'debug-agent-role.yaml'), 'utf8');
    const roleNames = [...yaml.matchAll(/^kind: Role\n(?:.*\n)*?\s+name: (\S+)/gm)].map((m) => m[1]);
    expect(roleNames.length).toBeGreaterThan(0);
    expect(sorted(roleNames)).toEqual(sorted(Object.keys(EXEC_ROLES)));
    const execUsers = new Set(Object.values(EXEC_ROLES).filter((r): r is Role => r !== null));
    for (const role of ROLES) {
      expect(ROLE_CLIENTS[role].includes('kubernetes-exec'), role).toBe(execUsers.has(role));
    }
  });

  it('keeps pods/exec out of kubernetes.ts', () => {
    const k8s = readFileSync(join(SRC, 'clients', 'kubernetes.ts'), 'utf8');
    expect(k8s).not.toMatch(/\bExec\b/);
    expect(edges(k8s)).not.toContain('./kubernetes-exec.js');
  });
});

// --- The walker itself, on a synthetic tree (proves the check goes red) -------------------------

describe('import graph walker', () => {
  const root = '/v/src';
  const tree: Record<string, string> = {
    '/v/src/tools/media-two-hop.ts': [
      "import type { Tool } from './index.js';",
      "import { helper } from '../utils/helper.js';",
      "export const role = { role: 'media' };",
    ].join('\n'),
    '/v/src/utils/helper.ts': "export { run } from '../clients/kubernetes-exec.js';\nexport const helper = 1;",
    '/v/src/clients/kubernetes-exec.ts': 'export const run = 1;',
    '/v/src/tools/typed-only.ts': [
      "import type { X } from '../clients/kubernetes-exec.js';",
      'export type {',
      '  Y,',
      "} from '../clients/pihole.js';",
      "import {\n  a,\n  type B,\n} from '../clients/jellyfin.js';",
      "const later = await import('../clients/mealie.js');",
      "import '../clients/sonarr.js';",
      "const s = \"export { z } from '../clients/radarr.js'\";",
    ].join('\n'),
    '/v/src/clients/jellyfin.ts': '',
    '/v/src/clients/mealie.ts': '',
    '/v/src/clients/sonarr.ts': '',
    '/v/src/tools/index.ts': "import { x } from './media-two-hop.js';",
  };
  const read: Reader = (p) => tree[p];

  it('follows a two-hop chain through a re-export to the exec client', () => {
    const clients = clientsIn(reachable('/v/src/tools/media-two-hop.ts', read), root);
    expect(sorted(clients)).toEqual(['kubernetes-exec']);
    // …which a media module may not reach: this is the failure the real test reports.
    expect(ROLE_CLIENTS.media).not.toContain('kubernetes-exec');
  });

  it('ignores type-only statements and string literals; counts mixed, side-effect and dynamic imports', () => {
    const clients = clientsIn(reachable('/v/src/tools/typed-only.ts', read), root);
    expect(sorted(clients)).toEqual(['jellyfin', 'mealie', 'sonarr']);
  });

  it('does not walk into tools/index.ts through a type-only import', () => {
    const reached = reachable('/v/src/tools/media-two-hop.ts', read);
    expect(reached.has('/v/src/tools/index.ts')).toBe(false);
  });
});

// --- Startup env check --------------------------------------------------------------------------

describe('startup env check', () => {
  const ALL_KEYS: NodeJS.ProcessEnv = {
    BAZARR_API_KEY: 'k', IMMICH_API_KEY: 'k', JELLYFIN_API_KEY: 'k', MEALIE_API_TOKEN: 'k',
    PIHOLE_API_TOKEN: 'k', RADARR_API_KEY: 'k', SABNZBD_API_KEY: 'k', SONARR_API_KEY: 'k',
  };

  it('starts a household server with only MEALIE_* set', () => {
    expect(() => checkRoleEnv('household', ['household'], { MEALIE_API_TOKEN: 't' })).not.toThrow();
  });

  it('refuses to start an explicit role with a missing credential, naming it', () => {
    expect(() => checkRoleEnv('household', ['household'], {})).toThrow(/MEALIE_API_TOKEN \(mealie client; household\)/);
    expect(() => checkRoleEnv('network-debug', ['network-debug'], { PIHOLE_API_TOKEN: ' ' })).toThrow(
      /PIHOLE_API_TOKEN or PIHOLE_PASSWORD/
    );
    expect(() => checkRoleEnv('network-debug', ['network-debug'], { PIHOLE_PASSWORD: 'p' })).not.toThrow();
  });

  it('ignores credentials of inactive roles', () => {
    expect(missingEnv(['cluster-ops'], {})).toEqual([]);
    expect(missingEnv(['household'], { MEALIE_API_TOKEN: 't' })).toEqual([]);
    expect(missingEnv(['media'], ALL_KEYS)).toEqual([]);
    expect(missingEnv(['media'], { ...ALL_KEYS, SONARR_API_KEY: undefined })).toEqual([
      'SONARR_API_KEY (sonarr client; media)',
    ]);
  });

  it('does not require NAS_* for media (touch_nas_path is optional)', () => {
    expect(missingEnv(['media'], ALL_KEYS).join()).not.toMatch(/NAS_/);
  });

  it('only warns when MCP_ROLES is unset (the all-roles deployment keeps starting)', () => {
    const warnings: string[] = [];
    expect(() => checkRoleEnv(undefined, [...ROLES], {}, (m) => warnings.push(m))).not.toThrow();
    expect(() => checkRoleEnv('  ', [...ROLES], {}, (m) => warnings.push(m))).not.toThrow();
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^Warning: Missing environment/);
    const quiet: string[] = [];
    checkRoleEnv(undefined, [...ROLES], ALL_KEYS, (m) => quiet.push(m));
    expect(quiet).toEqual([]);
  });
});
