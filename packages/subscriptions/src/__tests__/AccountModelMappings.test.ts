/**
 * Per-account MODEL MAPPING override (account-pool model routing).
 *
 * An account may carry its own `{ source, target }` rows. They match the
 * client's REQUESTED model (exact → `*`-pattern → `*` catch-all) and the
 * winning target is reported to the relay as the account's ACTUAL upstream
 * model (which then rewrites `body.model` and re-resolves the URL/shape). An
 * account with no rows / no matching row keeps the pool-level mapping — the
 * relay simply gets no remap (`undefined`), byte-identical to before.
 */

import type { AccountTokensConfig } from '@omnicross/contracts/account-tokens-types';
import type { SubscriptionProviderId } from '@omnicross/contracts/subscription-types';
import { __resetSharedAccountHealthForTests } from '@omnicross/core/pipeline/SubscriptionAccountHealth';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SubscriptionCredentialStore } from '../ports/credential-store';
import type { AccountModelMappingRow } from '../scheduler/accountModelMap';
import { SubscriptionAccountService } from '../SubscriptionAccountService';

type Acct = {
  id: string;
  key: string;
  modelMappings?: AccountModelMappingRow[];
  supportedModels?: string[] | Record<string, string>;
};

/** A fake opencodego credential store over an in-memory account list. */
function makeStore(
  accounts: Acct[],
  activeId: string | undefined,
): SubscriptionCredentialStore {
  const config: AccountTokensConfig = {
    updatedAt: '',
    opencodego: activeId
      ? { authMethod: 'manual', status: 'configured', apiKey: accounts.find((a) => a.id === activeId)?.key }
      : undefined,
    opencodegoAccounts: accounts.map((a) => ({
      id: a.id,
      createdAt: '2026-01-01T00:00:00.000Z',
      modelMappings: a.modelMappings,
      supportedModels: a.supportedModels,
      tokens: { authMethod: 'manual', status: 'configured', apiKey: a.key },
    })),
    activeOpencodegoAccountId: activeId,
  };
  return {
    getFullConfig: vi.fn(async () => config),
    getValidClaudeAccessToken: vi.fn(async () => null),
    getValidOpenCodeGoApiKey: vi.fn(async () => accounts.find((a) => a.id === activeId)?.key ?? null),
    getAccessTokenForAccount: vi.fn(async (_p: SubscriptionProviderId, id: string) =>
      accounts.find((a) => a.id === id)?.key ?? null,
    ),
    refreshAccountToken: vi.fn(async () => true),
    touchAccountLastUsed: vi.fn(async () => undefined),
  } as unknown as SubscriptionCredentialStore;
}

interface Report {
  accountId: string;
  isActive: boolean;
  remappedModel?: string;
}

async function apply(
  store: SubscriptionCredentialStore,
  hints: { resolvedModel?: string; requestedModel?: string },
): Promise<{ bearer?: string; report?: Report }> {
  const strategy = new SubscriptionAccountService(store).getStrategy('opencodego')!;
  const headers: Record<string, string> = {};
  let report: Report | undefined;
  await strategy.applyHeaders(headers, {
    ...hints,
    sessionKey: 'session-1',
    reportSelection: (accountId: string, isActive: boolean, remappedModel?: string) => {
      report = { accountId, isActive, remappedModel };
    },
  });
  return { bearer: headers['Authorization'], report };
}

beforeEach(() => __resetSharedAccountHealthForTests());

describe('account model mapping override', () => {
  it('a matching row reports its target as the actual upstream model', async () => {
    const store = makeStore(
      [
        { id: 'A', key: 'KEY-A' },
        { id: 'B', key: 'KEY-B', modelMappings: [{ source: 'claude-opus-*', target: 'glm-5.4' }] },
      ],
      'A',
    );
    // Force the NON-ACTIVE B: a preferred-but-pool-fallback binding picks it.
    const strategy = new SubscriptionAccountService(store).getStrategy('opencodego')!;
    const headers: Record<string, string> = {};
    let report: Report | undefined;
    await strategy.applyHeaders(headers, {
      resolvedModel: 'claude-opus-5-5',
      requestedModel: 'claude-opus-5-5',
      preferredAccountId: 'B',
      boundAccountFallbackPolicy: 'pool',
      reportSelection: (accountId, isActive, remappedModel) => {
        report = { accountId, isActive, remappedModel };
      },
    });
    expect(headers['Authorization']).toBe('Bearer KEY-B');
    expect(report).toEqual({ accountId: 'B', isActive: false, remappedModel: 'glm-5.4' });
  });

  it('the account mapping WINS over a supportedModels remap', async () => {
    const store = makeStore(
      [
        {
          id: 'B',
          key: 'KEY-B',
          modelMappings: [{ source: 'claude-opus-5-5', target: 'glm-5.4' }],
          supportedModels: { 'claude-opus-5-5': 'supported-target' },
        },
      ],
      'B',
    );
    const res = await apply(store, { resolvedModel: 'claude-opus-5-5', requestedModel: 'claude-opus-5-5' });
    expect(res.report).toEqual({ accountId: 'B', isActive: true, remappedModel: 'glm-5.4' });
  });

  it('no matching row → no remap (the pool-level mapping stands)', async () => {
    const store = makeStore(
      [{ id: 'A', key: 'KEY-A', modelMappings: [{ source: 'gpt-*', target: 'gpt-6-luna' }] }],
      'A',
    );
    const res = await apply(store, { resolvedModel: 'claude-opus-5-5', requestedModel: 'claude-opus-5-5' });
    expect(res.report).toEqual({ accountId: 'A', isActive: true, remappedModel: undefined });
  });

  it('without a requestedModel the resolved model is the match source', async () => {
    const store = makeStore(
      [{ id: 'A', key: 'KEY-A', modelMappings: [{ source: 'claude-opus-5-5', target: 'kimi-k3' }] }],
      'A',
    );
    const res = await apply(store, { resolvedModel: 'claude-opus-5-5' });
    expect(res.report?.remappedModel).toBe('kimi-k3');
  });

  it('a self-mapping reports nothing (verbatim body)', async () => {
    const store = makeStore(
      [{ id: 'A', key: 'KEY-A', modelMappings: [{ source: 'glm-5.4', target: 'glm-5.4' }] }],
      'A',
    );
    const res = await apply(store, { resolvedModel: 'glm-5.4', requestedModel: 'glm-5.4' });
    expect(res.report).toEqual({ accountId: 'A', isActive: true, remappedModel: undefined });
  });
});
