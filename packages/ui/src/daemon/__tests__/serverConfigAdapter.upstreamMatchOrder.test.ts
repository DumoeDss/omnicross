import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../adminClient', () => ({
  adminClient: { get: vi.fn(), post: vi.fn(), put: vi.fn(), delete: vi.fn() },
}));

import { adminClient } from '../adminClient';
import { createApiServiceAdapter } from '../serverConfigAdapter';

import type { OutboundApiServerConfig } from '../types-server';

const mocked = vi.mocked(adminClient);
const CONFIG: OutboundApiServerConfig = { enabled: false, networkBinding: false, endpoints: [] };

beforeEach(() => vi.clearAllMocks());

describe('upstream match order adapter', () => {
  it.each(['exact-first', 'upstream-order'] as const)(
    'persists %s as a one-field server config patch',
    async (order) => {
      mocked.put.mockResolvedValueOnce({ server: { ...CONFIG, upstreamMatchOrder: order } });
      const result = await createApiServiceAdapter().setUpstreamMatchOrder(order);
      expect(mocked.put).toHaveBeenCalledTimes(1);
      expect(mocked.put).toHaveBeenCalledWith('/server', { upstreamMatchOrder: order });
      expect(result).toEqual({ success: true });
    },
  );

  it('reports a rejected write as a failure', async () => {
    mocked.put.mockRejectedValueOnce(new Error('503'));
    const result = await createApiServiceAdapter().setUpstreamMatchOrder('upstream-order');
    expect(result).toEqual({ success: false, message: '503' });
  });
});
