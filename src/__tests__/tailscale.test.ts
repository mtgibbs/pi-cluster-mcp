import { describe, it, expect, vi, beforeEach } from 'vitest';

// Regression tests for the get_tailscale_status exit-node report.
//
// The tool looked for a condition of type `Ready` on the Connector, which the Tailscale
// operator never sets — it reports Connector health as `ConnectorReady`. So a serving exit
// node (pod Ready, activeRoutes == advertisedRoutes) came back `ready: false` with no
// message, and a tool reply that looked like an outage was really a missing condition.
// A missing condition must read as *unknown* (null), never as false.

const listClusterCustomObject = vi.fn();
const listPods = vi.fn();
vi.mock('../clients/kubernetes.js', () => ({
  getCustomObjectsApi: (): unknown => ({ listClusterCustomObject }),
  listPods,
}));

const { tools } = await import('../tools/index.js');
const getStatus = tools.find((t) => t.name === 'get_tailscale_status')!.handler;

interface ConnInput {
  name: string;
  conditions?: Array<{ type: string; status: string; message?: string }>;
}

const connector = ({ name, conditions }: ConnInput): unknown => ({
  metadata: { name, namespace: 'tailscale' },
  spec: { hostname: `host-${name}`, exitNode: true, subnetRouter: { advertiseRoutes: ['192.168.1.55/32'] } },
  status: {
    isExitNode: true,
    subnetRoutes: ['192.168.1.55/32'],
    ...(conditions ? { conditions } : {}),
  },
});

type ConnectorResult = {
  name: string;
  namespace: string;
  hostname?: string;
  isExitNode: boolean;
  advertisedRoutes: string[];
  activeRoutes: string[];
  ready: boolean | null;
  message?: string;
};

async function statusOf(input: ConnInput): Promise<ConnectorResult> {
  listClusterCustomObject.mockResolvedValueOnce({ body: { items: [connector(input)] } });
  const res = (await getStatus({})) as { connectors?: ConnectorResult[] };
  if (!res.connectors) throw new Error(`handler returned no connectors: ${JSON.stringify(res)}`);
  return res.connectors[0];
}

describe('get_tailscale_status connector readiness', () => {
  beforeEach(() => {
    listClusterCustomObject.mockReset();
    listPods.mockReset().mockResolvedValue([]);
  });

  it('reports ready=true with its message when ConnectorReady is True', async () => {
    const c = await statusOf({
      name: 'pi-cluster-exit',
      conditions: [{ type: 'ConnectorReady', status: 'True', message: 'ConnectorCreated' }],
    });
    expect(c.ready).toBe(true);
    expect(c.message).toBe('ConnectorCreated');
    expect(c.isExitNode).toBe(true);
    expect(c.advertisedRoutes).toEqual(['192.168.1.55/32']);
    expect(c.activeRoutes).toEqual(['192.168.1.55/32']);
  });

  it('reports ready=false with its message when ConnectorReady is False', async () => {
    const c = await statusOf({
      name: 'pi-cluster-exit',
      conditions: [{ type: 'ConnectorReady', status: 'False', message: 'ConnectorInvalid: bad routes' }],
    });
    expect(c.ready).toBe(false);
    expect(c.message).toBe('ConnectorInvalid: bad routes');
  });

  it('reports ready unknown (null) with a missing-condition message when there is no ConnectorReady condition', async () => {
    const withOtherConditions = await statusOf({
      name: 'pi-cluster-exit',
      conditions: [{ type: 'Ready', status: 'True', message: 'old' }],
    });
    expect(withOtherConditions.ready).toBeNull();
    expect(withOtherConditions.message).toBe('ConnectorReady condition missing');

    const noConditions = await statusOf({ name: 'pi-cluster-exit' });
    expect(noConditions.ready).toBeNull();
    expect(noConditions.message).toBe('ConnectorReady condition missing');
  });
});
