/**
 * Per-account model mapping override — admin write path.
 *
 * Covers the deny-by-default body validator, the entry-metadata setter (which
 * must NOT touch the token mirror), and the service-layer wiring (400 on a bad
 * body, 404 on an unknown account, 200 + ack on success).
 */

import type { AccountTokensConfig } from '@omnicross/contracts/account-tokens-types';
import { describe, expect, it, vi } from 'vitest';

import * as accountMulti from '../../ports/account-multi';
import { setAccountModelMappings as setAccountModelMappingsService } from '../../service/accountAdmin';
import { validateAccountModelMappingsBody } from '../accountsWrite';

describe('validateAccountModelMappingsBody', () => {
  it('null/undefined clears; a row array is trimmed', () => {
    expect(validateAccountModelMappingsBody(null)).toEqual({ ok: true, value: undefined });
    expect(validateAccountModelMappingsBody(undefined)).toEqual({ ok: true, value: undefined });
    expect(
      validateAccountModelMappingsBody([{ source: ' claude-* ', target: ' glm-5.4 ' }]),
    ).toEqual({ ok: true, value: [{ source: 'claude-*', target: 'glm-5.4' }] });
  });

  it('rejects non-arrays, empty arrays, bad rows, and oversized tables', () => {
    expect(validateAccountModelMappingsBody({})).toEqual({ ok: false });
    expect(validateAccountModelMappingsBody([])).toEqual({ ok: false });
    expect(validateAccountModelMappingsBody([{ source: '', target: 'x' }])).toEqual({ ok: false });
    expect(validateAccountModelMappingsBody([{ source: 'x', target: '  ' }])).toEqual({ ok: false });
    expect(validateAccountModelMappingsBody(['x'])).toEqual({ ok: false });
    expect(
      validateAccountModelMappingsBody(
        Array.from({ length: 101 }, () => ({ source: 'a', target: 'b' })),
      ),
    ).toEqual({ ok: false });
  });
});

describe('account-multi.setAccountModelMappings', () => {
  function config(): AccountTokensConfig {
    return {
      updatedAt: '',
      opencodego: { authMethod: 'manual', status: 'configured', apiKey: 'KEY-A' },
      opencodegoAccounts: [
        { id: 'A', tokens: { authMethod: 'manual', status: 'configured', apiKey: 'KEY-A' } },
        { id: 'B', tokens: { authMethod: 'manual', status: 'configured', apiKey: 'KEY-B' } },
      ],
      activeOpencodegoAccountId: 'A',
    };
  }

  it('sets and clears one account without touching the token mirror', () => {
    const cfg = config();
    expect(
      accountMulti.setAccountModelMappings(cfg, 'opencodego', 'B', [
        { source: '*', target: 'glm-5.4' },
      ]),
    ).toEqual({ ok: true });
    expect(cfg.opencodegoAccounts?.find((a) => a.id === 'B')?.modelMappings).toEqual([
      { source: '*', target: 'glm-5.4' },
    ]);
    expect(cfg.opencodego?.apiKey).toBe('KEY-A');
    expect(cfg.opencodegoAccounts?.find((a) => a.id === 'A')?.modelMappings).toBeUndefined();

    expect(accountMulti.setAccountModelMappings(cfg, 'opencodego', 'B', undefined)).toEqual({ ok: true });
    expect(cfg.opencodegoAccounts?.find((a) => a.id === 'B')?.modelMappings).toBeUndefined();
  });

  it('rejects an unknown account id', () => {
    expect(accountMulti.setAccountModelMappings(config(), 'opencodego', 'nope', [])).toEqual({
      ok: false,
    });
  });
});

describe('service setAccountModelMappings', () => {
  function deps(writer: { setAccountModelMappings: ReturnType<typeof vi.fn> }) {
    return { subscriptionTokenWriter: writer } as never;
  }

  it('acks a valid write', async () => {
    const writer = { setAccountModelMappings: vi.fn(async () => ({ ok: true })) };
    const result = await setAccountModelMappingsService(deps(writer), 'opencodego', 'B', {
      modelMappings: [{ source: '*', target: 'glm-5.4' }],
    });
    expect(result.status).toBe(200);
    expect(writer.setAccountModelMappings).toHaveBeenCalledWith('opencodego', 'B', [
      { source: '*', target: 'glm-5.4' },
    ]);
  });

  it('400s a malformed body, 404s an unknown account, 400s an unknown provider', async () => {
    const writer = { setAccountModelMappings: vi.fn(async () => ({ ok: true })) };
    expect(
      (await setAccountModelMappingsService(deps(writer), 'opencodego', 'B', { modelMappings: [] })).status,
    ).toBe(400);
    expect(
      (
        await setAccountModelMappingsService(
          deps({ setAccountModelMappings: vi.fn(async () => ({ ok: false })) }),
          'opencodego',
          'missing',
          { modelMappings: null },
        )
      ).status,
    ).toBe(404);
    expect(
      (await setAccountModelMappingsService(deps(writer), 'nope', 'B', { modelMappings: null })).status,
    ).toBe(400);
  });
});
