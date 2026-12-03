import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Proof that no user-supplied parameter reaches the pods/exec sink unvalidated.
//
// The sink is execInPod (src/clients/kubernetes-exec.ts), reached directly from src/tools/dns.ts and
// through execOnNode (src/utils/debug-agent.ts) from src/tools/networking.ts. For every tool that can
// reach it, this file shows:
//   1. hostile values for each parameter (shell metacharacters, flag injection, newlines, path
//      traversal, wrong types) are refused before execInPod is ever called;
//   2. accepted values reach execInPod only as whole argv elements of a fixed command, never inside a
//      shell string, and namespace/pod/container are never taken from the caller;
//   3. execInPod hands its argv to the Kubernetes Exec API unchanged (no join, no `sh -c` wrapper);
//   4. the table below covers every tool that calls exec, so a new exec tool without validation tests
//      fails here.

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const NODES = ['pi-k3s', 'pi5-worker-1'];
const PIHOLE_POD = 'pihole-7d9f-abcde';
const DEBUG_POD = 'mcp-debug-agent-xyz12';

const execInPod = vi.fn();
vi.mock('../clients/kubernetes-exec.js', () => ({ execInPod, ENV: { required: [], optional: [] } }));

vi.mock('../clients/kubernetes.js', () => ({
  ENV: { required: [], optional: [] },
  listNodes: vi.fn(() => Promise.resolve(NODES.map((name) => ({ metadata: { name } })))),
  getReadyPod: vi.fn(() => Promise.resolve({ metadata: { name: PIHOLE_POD } })),
  getReadyPodOnNode: vi.fn(() => Promise.resolve({ metadata: { name: DEBUG_POD } })),
  getKubeConfig: (): unknown => ({}),
  getCoreApi: (): unknown => ({}),
  getCustomObjectsApi: (): unknown => ({}),
  listPods: vi.fn(() => Promise.resolve([])),
  readPodLog: vi.fn(() => Promise.resolve('')),
}));

vi.mock('../clients/pihole.js', () => ({
  updateGravity: vi.fn(),
  getFullStats: vi.fn(),
  getMessages: vi.fn(),
  getWhitelist: vi.fn(),
  getRecentQueries: vi.fn(),
}));

// The real execInPod, against a fake Exec that records what it is handed.
const execCalls: unknown[][] = [];
vi.mock('@kubernetes/client-node', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  class Exec {
    exec(...args: unknown[]): Promise<null> {
      execCalls.push(args);
      const status = args[8] as (s: { status: string }) => void;
      status({ status: 'Success' });
      return Promise.resolve(null);
    }
  }
  return { ...actual, Exec };
});

const { tools } = await import('../tools/index.js');
const realExec = await vi.importActual<typeof import('../clients/kubernetes-exec.js')>('../clients/kubernetes-exec.js');

type Params = Record<string, unknown>;
type Result = Record<string, unknown>;
const call = (name: string, params: Params): Promise<Result> =>
  tools.find((t) => t.name === name)!.handler(params) as Promise<Result>;

// Values an attacker (or a confused model) might pass to any string parameter.
const HOSTILE = [
  '; rm -rf /',
  '$(id)',
  '`id`',
  'a|b',
  'a && b',
  'a\nb',
  'a b',
  '-oProxyCommand=sh',
  '--help',
  '../../etc/passwd',
  "a'b",
  'a"b',
  'pi-k3s; id',
  'pi-k3s\n',
];

// Per tool: valid params, and for each parameter the values that must be refused. '' is listed only
// where an empty value is not simply "use the default".
const VALID = {
  test_dns_query: { domain: 'example.com', type: 'A' },
  diagnose_dns: { domain: 'example.com', type: 'AAAA' },
  get_node_networking: { node: 'pi-k3s' },
  get_iptables_rules: { node: 'pi-k3s', table: 'nat', chain: 'POSTROUTING' },
  get_conntrack_entries: { node: 'pi-k3s', filter: '10.42.0.0/16' },
  curl_ingress: { url: 'https://grafana.lab.mtgibbs.dev/', fromNode: 'pi5-worker-1' },
  test_pod_connectivity: { sourceNode: 'pi-k3s', target: '192.168.1.1', port: 53 },
} satisfies Record<string, Params>;

const REFUSED: Record<keyof typeof VALID, Record<string, unknown[]>> = {
  test_dns_query: {
    domain: [...HOSTILE, '', '-x', '.example.com', 'example..com', 42, null],
    type: [...HOSTILE, 'ANY', 'AXFR', 'A; id'],
  },
  diagnose_dns: {
    domain: [...HOSTILE, '', '-x', 'example.com.', 42],
    type: [...HOSTILE, 'ANY', 'AXFR'],
  },
  get_node_networking: { node: [...HOSTILE, '', 'unknown-node', 42] },
  get_iptables_rules: {
    node: [...HOSTILE, '', 'unknown-node'],
    table: [...HOSTILE, 'filter; id', 'FILTER', 'broute'],
    chain: [...HOSTILE, '-j ACCEPT', 'input', 'A B'],
  },
  get_conntrack_entries: {
    node: [...HOSTILE, '', 'unknown-node'],
    // '../../etc/passwd' is accepted: conntrack reads it as a host name, see the argv test below.
    filter: [...HOSTILE.filter((v) => v !== '../../etc/passwd'), '-D', '10.0.0.1 -D', '10.0.0.0/8;id'],
  },
  curl_ingress: {
    url: [...HOSTILE, '', '-K /etc/passwd', 'file:///etc/passwd', 'gopher://x/', 'javascript:alert(1)', 'ftp://x/'],
    fromNode: [...HOSTILE, 'unknown-node'],
  },
  test_pod_connectivity: {
    sourceNode: [...HOSTILE, '', 'unknown-node'],
    target: [...HOSTILE, '', '-f', '-c 1000', '1.1.1.1 -f'],
    port: [0, -1, 65536, 1.5, Number.NaN, '22', '22; id', '$(id)'],
  },
};

beforeEach(() => {
  execInPod.mockReset();
  // curl_ingress parses curl's -w JSON; everything else is fine with empty output.
  execInPod.mockImplementation((_ns: string, _pod: string, _c: string, argv: string[]) =>
    Promise.resolve({ stdout: argv[0] === 'curl' ? '{"statusCode":"200"}' : '', stderr: '', exitCode: 0 })
  );
  execCalls.length = 0;
});

describe('exec tools refuse hostile input before reaching execInPod', () => {
  for (const [tool, byParam] of Object.entries(REFUSED) as [keyof typeof VALID, Record<string, unknown[]>][]) {
    for (const [param, values] of Object.entries(byParam)) {
      it.each(values.map((v) => [JSON.stringify(v), v]))(`${tool}.${param} = %s`, async (_label, value) => {
        const res = await call(tool, { ...VALID[tool], [param]: value });
        expect(res.error, JSON.stringify(res)).toBe(true);
        expect(execInPod).not.toHaveBeenCalled();
      });
    }
  }
});

// Every string the caller controls, for checking where it lands in argv.
// The argv of each execInPod call so far.
const argvs = (): string[][] => (execInPod.mock.calls as unknown[][]).map((c) => c[3] as string[]);

const userStrings = (p: Params): string[] => Object.values(p).filter((v): v is string => typeof v === 'string');

describe('accepted input reaches execInPod only as whole argv elements of a fixed command', () => {
  for (const [tool, params] of Object.entries(VALID) as [keyof typeof VALID, Params][]) {
    it(tool, async () => {
      const res = await call(tool, params);
      expect(res.error, JSON.stringify(res)).toBeUndefined();
      expect(execInPod).toHaveBeenCalled();

      for (const [namespace, pod, container, argv] of execInPod.mock.calls as [string, string, string, unknown][]) {
        // Where the command runs is fixed by the tool, never chosen by the caller.
        expect([['pihole', PIHOLE_POD, 'pihole'], ['mcp-homelab', DEBUG_POD, 'netshoot']]).toContainEqual([
          namespace,
          pod,
          container,
        ]);
        expect(Array.isArray(argv)).toBe(true);
        const args = argv as string[];
        for (const a of args) expect(typeof a).toBe('string');

        for (const value of userStrings(params)) {
          // node names pick the pod, they are not part of the command.
          if (value === params.node || value === params.sourceNode || value === params.fromNode) continue;
          const holding = args.filter((a) => a.includes(value));
          // A user value is an argv element of its own, verbatim, never embedded in a larger string.
          for (const a of holding) expect(a).toBe(value);
        }
        // The only shell use is get_node_networking's fixed script, which carries no caller input.
        if (args[0] === 'sh') {
          expect(tool).toBe('get_node_networking');
          for (const value of userStrings(params)) expect(args.join(' ')).not.toContain(value);
        }
      }
    });
  }

  it('curl_ingress passes a URL with shell syntax in its path as one argv element, not through a shell', async () => {
    const url = 'http://example.com/$(id)`id`;x';
    const res = await call('curl_ingress', { url });
    expect(res.error).toBeUndefined();
    const argv = argvs()[0];
    expect(argv[0]).toBe('curl');
    expect(argv.filter((a) => a.includes('example.com'))).toEqual([url]);
    expect(argv).not.toContain('sh');
  });

  it('test_dns_query sends the record type uppercased from the allowlist and the domain verbatim', async () => {
    await call('test_dns_query', { domain: 'Example-1.com', type: 'mx' });
    expect(argvs()[0]).toEqual(['dig', '+short', '+time=5', '+tries=2', 'MX', 'Example-1.com']);
  });

  it('get_conntrack_entries passes a path-like filter as one argument to -s/-d, where conntrack treats it as a host', async () => {
    await call('get_conntrack_entries', { node: 'pi-k3s', filter: '../../etc/passwd' });
    expect(argvs()).toEqual([
      ['conntrack', '-L', '-s', '../../etc/passwd'],
      ['conntrack', '-L', '-d', '../../etc/passwd'],
    ]);
  });

  it('test_pod_connectivity passes the port as its own numeric argv element', async () => {
    await call('test_pod_connectivity', { sourceNode: 'pi-k3s', target: 'pihole.lab', port: 443 });
    expect(argvs()).toEqual([
      ['ping', '-c', '3', '-W', '2', 'pihole.lab'],
      ['nc', '-z', '-w', '3', 'pihole.lab', '443'],
    ]);
  });
});

describe('execInPod hands argv to the Kubernetes Exec API unchanged', () => {
  it('passes each element through as-is, with no join and no shell wrapper', async () => {
    const argv = ['dig', '+short', 'A', '$(id); rm -rf / `x` | y && z\nw'];
    const res = await realExec.execInPod('pihole', PIHOLE_POD, 'pihole', argv);
    expect(res.exitCode).toBe(0);
    expect(execCalls).toHaveLength(1);
    const [namespace, pod, container, command, , , stdin, tty] = execCalls[0];
    expect([namespace, pod, container]).toEqual(['pihole', PIHOLE_POD, 'pihole']);
    expect(command).toEqual(argv);
    expect(stdin).toBeNull();
    expect(tty).toBe(false);
  });
});

describe('coverage: every tool that reaches exec is in the tables above', () => {
  it('lists exactly the tools whose handlers call execInPod or execOnNode', () => {
    const execTools: string[] = [];
    for (const file of ['tools/dns.ts', 'tools/networking.ts']) {
      const source = readFileSync(join(SRC, file), 'utf8');
      for (const block of source.split(/\nconst \w+: Tool = \{/).slice(1)) {
        const name = /name: '([a-z_]+)'/.exec(block)?.[1];
        if (name && /\b(execInPod|execOnNode)\(/.test(block)) execTools.push(name);
      }
    }
    expect(execTools.sort()).toEqual(Object.keys(VALID).sort());
    expect(Object.keys(REFUSED).sort()).toEqual(Object.keys(VALID).sort());
  });

  it('reaches exec only from dns.ts and debug-agent.ts, and execOnNode only from networking.ts', () => {
    const files = (dir: string): string[] =>
      readdirRecursive(join(SRC, dir)).filter((f) => f.endsWith('.ts') && !f.includes('__tests__'));
    const importers = (needle: RegExp): string[] =>
      [...files('tools'), ...files('utils'), ...files('clients')]
        .filter((f) => needle.test(readFileSync(f, 'utf8')))
        .map((f) => f.slice(SRC.length + 1))
        .sort();
    expect(importers(/from '\.\.\/clients\/kubernetes-exec\.js'/)).toEqual(['tools/dns.ts', 'utils/debug-agent.ts']);
    expect(importers(/from '\.\.\/utils\/debug-agent\.js'/)).toEqual(['tools/networking.ts']);
  });
});

function readdirRecursive(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? readdirRecursive(p) : [p];
  });
}
