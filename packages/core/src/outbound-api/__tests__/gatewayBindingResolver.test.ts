import { describe, expect, it } from 'vitest';

import { mergeServerConfig, normalizeServerConfig } from '../apiServerConfig';
import {
  gatewayBindingToEndpointConfig,
  resolveGatewayBinding,
  resolveGatewayModelMapping,
  resolveGatewayModelMappingRow,
} from '../gatewayBindingResolver';
import type {
  EndpointRoutingConfig,
  GatewayBinding,
  OutboundEndpoint,
  UpstreamMatchOrder,
} from '../types';

const fallback: EndpointRoutingConfig = {
  endpoint: 'responses',
  useSubscription: true,
  modelMap: { codex: 'codex,global-codex', mini: 'codex,global-mini' },
};

function binding(overrides: Partial<GatewayBinding> = {}): GatewayBinding {
  return {
    id: 'binding-1',
    name: 'Codex team',
    enabled: true,
    endpoint: 'responses',
    target: { kind: 'account-group', providerId: 'codex', group: 'team-a' },
    fallback: 'fail',
    modelMap: { codex: 'gpt-5.3-codex', mini: 'gpt-5.3-codex-mini' },
    ...overrides,
  };
}

describe('gateway binding resolution', () => {
  it('prefers an exact client-key binding and projects an account group', () => {
    const result = resolveGatewayBinding({
      bindings: [binding(), binding({ id: 'key-route', apiKeyIds: ['client-a'], priority: 500 })],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      requestedModel: 'gpt-5.3-codex',
    });
    expect(result.source).toBe('binding');
    expect(result.binding?.id).toBe('key-route');
    expect(result.config).toMatchObject({
      useSubscription: true,
      boundAccountGroup: 'team-a',
      boundAccountFallbackPolicy: 'strict',
      modelMap: { codex: 'codex,gpt-5.3-codex' },
    });
  });

  it('yields a next-fallback route with no mapping to the following candidate', () => {
    const result = resolveGatewayBinding({
      bindings: [
        binding({ id: 'empty', fallback: 'next', modelMap: {}, priority: 1 }),
        binding({ id: 'serving', fallback: 'next', priority: 2 }),
      ],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      requestedModel: 'gpt-5.3-codex',
    });
    expect(result.source).toBe('binding');
    expect(result.binding?.id).toBe('serving');
  });

  it('keeps a Flash-only binding eligible for retired names before trying a fallback', () => {
    const routes = [
      binding({
        id: 'flash', endpoint: 'chat', target: { kind: 'provider', providerId: 'deepseek' },
        modelMap: undefined, models: ['deepseek-flash'], priority: 1, fallback: 'next',
      }),
      binding({
        id: 'other', endpoint: 'chat', target: { kind: 'provider', providerId: 'other' },
        modelMap: undefined, models: ['other-model'], priority: 2,
      }),
    ];
    for (const model of ['deepseek-chat', 'deepseek-reasoner']) {
      const result = resolveGatewayBinding({
        bindings: routes, apiKeyId: 'client-a', endpoint: 'chat', requestedModel: model,
      });
      expect(result.binding?.id).toBe('flash');
      expect(result.config.models).toEqual(['deepseek,deepseek-flash']);
    }
  });

  it('keeps the sole candidate selected when nothing can serve, so its own route error surfaces', () => {
    const result = resolveGatewayBinding({
      bindings: [binding({ id: 'empty', fallback: 'next', modelMap: {} })],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      requestedModel: 'gpt-5.3-codex',
    });
    expect(result.source).toBe('binding');
    expect(result.binding?.id).toBe('empty');
  });

  it('projects provider key bindings without changing provider DTOs', () => {
    const result = resolveGatewayBinding({
      bindings: [
        binding({
          target: { kind: 'provider', providerId: 'openrouter', keyId: 'key-2' },
          fallback: 'next',
          modelMap: { codex: 'openai/gpt-5.3-codex', mini: 'openai/gpt-5-mini' },
        }),
      ],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      requestedModel: 'gpt-5.3-codex',
    });
    expect(result.config).toMatchObject({
      useSubscription: false,
      boundKeyId: 'key-2',
      boundKeyFallbackPolicy: 'pool',
      modelMap: { codex: 'openrouter,openai/gpt-5.3-codex' },
    });
  });

  it('passes the requested model through when a downstream has no mapping', () => {
    const result = resolveGatewayBinding({
      bindings: [binding({
        modelMode: 'passthrough',
        modelMap: undefined,
        keyScope: 'selected',
        apiKeyIds: ['client-a'],
      })],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      requestedModel: 'gpt-5.9-future',
    });
    expect(result.source).toBe('binding');
    expect(result.config.modelMap).toEqual({
      codex: 'codex,gpt-5.9-future',
      mini: 'codex,gpt-5.9-future',
    });
  });

  it.each([
    ['messages', {
      modelMap: {
        fable: 'glm,client-model',
        opus: 'glm,client-model',
        sonnet: 'glm,client-model',
        haiku: 'glm,client-model',
      },
    }],
    ['responses', {
      modelMap: {
        codex: 'glm,client-model',
        mini: 'glm,client-model',
      },
    }],
    ['chat', { models: ['glm,client-model'], dispatchMode: 'list' }],
    ['gemini', { defaultModel: 'glm,client-model', backgroundModel: 'glm,client-model' }],
  ] as const)('projects %s passthrough into its legacy resolver shape', (endpoint, expected) => {
    const config = gatewayBindingToEndpointConfig(binding({
      endpoint,
      target: { kind: 'provider', providerId: 'glm' },
      modelMode: 'passthrough',
      modelMap: undefined,
    }), 'client-model');

    expect(config).toMatchObject({
      endpoint,
      useSubscription: false,
      ...expected,
    });
  });

  it('keeps a selected-scope downstream inaccessible until a key binds it', () => {
    const result = resolveGatewayBinding({
      bindings: [binding({
        keyScope: 'selected',
        apiKeyIds: undefined,
        modelMode: 'passthrough',
      })],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      requestedModel: 'gpt-5.9-future',
    });
    expect(result).toEqual({ source: 'none' });
  });

  it('resolves exact names before patterned wildcards, then the catch-all', () => {
    const mappings = [
      { source: '*', target: 'fallback-model' },
      { source: 'claude-sonnet-*', target: 'glm-4.7' },
      { source: 'claude-sonnet-4-5', target: 'glm-exact' },
    ];
    expect(resolveGatewayModelMapping(mappings, 'claude-sonnet-4-5')).toBe('glm-exact');
    expect(resolveGatewayModelMapping(mappings, 'claude-sonnet-4-6')).toBe('glm-4.7');
    expect(resolveGatewayModelMapping(mappings, 'claude-opus-4-6')).toBe('fallback-model');
  });

  it('keeps declaration order among patterned wildcards', () => {
    const mappings = [
      { source: '*', target: 'fallback-model' },
      { source: 'claude-*', target: 'first-pattern' },
      { source: 'claude-sonnet-*', target: 'second-pattern' },
    ];
    expect(resolveGatewayModelMapping(mappings, 'claude-sonnet-4-6')).toBe('first-pattern');
  });

  it('projects a generic wildcard mapping through the selected upstream', () => {
    const result = resolveGatewayBinding({
      bindings: [binding({
        endpoint: 'messages',
        target: { kind: 'provider', providerId: 'glm' },
        modelMode: 'mapped',
        modelMap: undefined,
        modelMappings: [{ source: 'claude-sonnet-*', target: 'glm-4.7' }],
      })],
      apiKeyId: 'client-a',
      endpoint: 'messages',
      requestedModel: 'claude-sonnet-4-5',
    });
    expect(result.source).toBe('binding');
    expect(result.config.modelMap).toMatchObject({
      sonnet: 'glm,glm-4.7',
      opus: 'glm,glm-4.7',
      haiku: 'glm,glm-4.7',
    });
  });

  it('carries the winning mapping effort onto the projected config', () => {
    const result = resolveGatewayBinding({
      bindings: [binding({
        endpoint: 'responses',
        target: { kind: 'account-group', providerId: 'codex', group: 'team-a' },
        modelMode: 'mapped',
        modelMap: undefined,
        modelMappings: [
          { source: 'gpt-5.6-sol-xhigh', target: 'gpt-5.6-sol', effort: 'xhigh' },
          { source: 'gpt-5.6-sol-*', target: 'gpt-5.6-sol' },
        ],
      })],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      requestedModel: 'GPT-5.6-SOL-XHIGH',
    });
    expect(result.source).toBe('binding');
    expect(result.config.modelMap).toMatchObject({ codex: 'codex,gpt-5.6-sol' });
    expect(result.config.reasoningEffort).toBe('xhigh');
  });

  it('omits reasoningEffort for an effort-less mapping and for passthrough', () => {
    const effortLess = resolveGatewayBinding({
      bindings: [binding({
        modelMode: 'mapped',
        modelMap: undefined,
        modelMappings: [{ source: '*', target: 'gpt-5.6-sol' }],
      })],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      requestedModel: 'anything',
    });
    expect(effortLess.config.reasoningEffort).toBeUndefined();

    const passthrough = gatewayBindingToEndpointConfig(binding({
      modelMode: 'passthrough',
      modelMap: undefined,
      modelMappings: [{ source: 'gpt-5.6-sol-xhigh', target: 'gpt-5.6-sol', effort: 'xhigh' }],
    }), 'gpt-5.6-sol-xhigh');
    expect(passthrough.reasoningEffort).toBeUndefined();
  });

  it('resolves the winning mapping row and effort in three-tier order', () => {
    const mappings = [
      { source: '*', target: 'fallback-model', effort: 'low' as const },
      { source: 'gpt-5.6-sol-*', target: 'gpt-5.6-sol', effort: 'medium' as const },
      { source: 'gpt-5.6-sol-xhigh', target: 'gpt-5.6-sol', effort: 'xhigh' as const },
    ];
    expect(resolveGatewayModelMappingRow(mappings, 'gpt-5.6-sol-xhigh')).toEqual({
      target: 'gpt-5.6-sol',
      effort: 'xhigh',
    });
    expect(resolveGatewayModelMappingRow(mappings, 'gpt-5.6-sol-low')).toEqual({
      target: 'gpt-5.6-sol',
      effort: 'medium',
    });
    expect(resolveGatewayModelMappingRow(mappings, 'other-model')).toEqual({
      target: 'fallback-model',
      effort: 'low',
    });
  });
});

describe('route pinning (x-omnicross-binding-id)', () => {
  it('narrows candidates to exactly the pinned binding among the key\'s own', () => {
    const result = resolveGatewayBinding({
      bindings: [
        binding({ id: 'route-a', priority: 1 }),
        binding({ id: 'route-b', priority: 2 }),
      ],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      requestedModel: 'gpt-5.3-codex',
      pinnedBindingId: 'route-b',
    });
    // route-a would win by priority; the pin selects route-b instead.
    expect(result.source).toBe('binding');
    expect(result.binding?.id).toBe('route-b');
  });

  it('never widens: a pin to a binding the key cannot enter resolves to none', () => {
    const result = resolveGatewayBinding({
      bindings: [
        binding({ id: 'route-a' }),
        binding({ id: 'scoped', apiKeyIds: ['other-key'] }),
      ],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      pinnedBindingId: 'scoped',
    });
    expect(result.source).toBe('none');
  });

  it('ignores the pin when it names no candidate binding at all', () => {
    const result = resolveGatewayBinding({
      bindings: [binding({ id: 'route-a' })],
      apiKeyId: 'client-a',
      endpoint: 'responses',
      pinnedBindingId: 'missing-route',
    });
    expect(result.source).toBe('none');
  });
});

describe('gateway binding persistence compatibility', () => {
  it('normalizes bindings and preserves them through an unrelated legacy patch', () => {
    const config = normalizeServerConfig({
      enabled: false,
      networkBinding: false,
      endpoints: [fallback],
      bindings: [binding({ apiKeyIds: [' client-a ', 'client-a'] })],
    });
    expect(config.bindings).toHaveLength(1);
    expect(config.bindings?.[0].apiKeyIds).toEqual(['client-a']);
    expect(config.bindings?.[0].keyScope).toBe('selected');
    expect(config.bindings?.[0].modelMode).toBe('mapped');

    const merged = mergeServerConfig(config, { networkBinding: true });
    expect(merged.bindings).toEqual(config.bindings);
  });

  it('normalizes an empty new downstream as model passthrough and preserves an empty selected key scope', () => {
    const config = normalizeServerConfig({
      bindings: [binding({
        modelMap: {},
        modelMode: undefined,
        keyScope: 'selected',
        apiKeyIds: [],
      })],
    });
    expect(config.bindings?.[0]).toMatchObject({
      keyScope: 'selected',
      modelMode: 'passthrough',
    });
    expect(config.bindings?.[0].apiKeyIds).toBeUndefined();
  });

  it('drops malformed and duplicate-id bindings', () => {
    const config = normalizeServerConfig({
      bindings: [
        binding(),
        binding({ name: 'duplicate' }),
        { ...binding({ id: 'bad' }), target: { kind: 'account', providerId: '', accountId: '' } },
      ],
    });
    expect(config.bindings?.map((item) => item.id)).toEqual(['binding-1']);
  });

  it('preserves canonical and custom mapping efforts; drops blank/oversized junk', () => {
    const config = normalizeServerConfig({
      bindings: [binding({
        modelMode: 'mapped',
        modelMap: undefined,
        modelMappings: [
          { source: 'gpt-5.6-sol-xhigh', target: 'gpt-5.6-sol', effort: 'xhigh' },
          // A custom provider-native level — kept verbatim (same-format passthrough).
          { source: 'gpt-5.6-sol-ultra', target: 'gpt-5.6-sol', effort: 'ultra' as never },
          { source: 'gpt-5.6-sol-blank', target: 'gpt-5.6-sol', effort: '   ' as never },
          { source: 'gpt-5.6-sol-junk', target: 'gpt-5.6-sol', effort: 'x'.repeat(40) as never },
        ],
      })],
    });
    expect(config.bindings?.[0].modelMappings).toEqual([
      { source: 'gpt-5.6-sol-xhigh', target: 'gpt-5.6-sol', effort: 'xhigh' },
      { source: 'gpt-5.6-sol-ultra', target: 'gpt-5.6-sol', effort: 'ultra' },
      { source: 'gpt-5.6-sol-blank', target: 'gpt-5.6-sol' },
      { source: 'gpt-5.6-sol-junk', target: 'gpt-5.6-sol' },
    ]);
  });
});

describe('upstream match order', () => {
  const row = (source: string, target: string) => ({ source, target });
  /** A derived binding shape: key-scoped, `next`, one provider, a mapping table. */
  const upstream = (
    id: string,
    priority: number,
    overrides: Partial<GatewayBinding> = {},
  ): GatewayBinding => ({
    id,
    name: id,
    enabled: true,
    keyScope: 'selected',
    apiKeyIds: ['k'],
    endpoint: 'messages',
    target: { kind: 'provider', providerId: id },
    priority,
    fallback: 'next',
    modelMode: 'mapped',
    ...overrides,
  });
  const mapped = (id: string, priority: number, ...rows: Array<{ source: string; target: string }>) =>
    upstream(id, priority, { modelMappings: rows });
  const passthrough = (id: string, priority: number, overrides: Partial<GatewayBinding> = {}) =>
    upstream(id, priority, { modelMode: 'passthrough', ...overrides });
  const pick = (
    bindings: GatewayBinding[],
    requestedModel: string,
    options: {
      endpoint?: OutboundEndpoint;
      matchOrder?: UpstreamMatchOrder;
      pinnedBindingId?: string;
    } = {},
  ): string | undefined => resolveGatewayBinding({
    bindings,
    apiKeyId: 'k',
    endpoint: options.endpoint ?? 'messages',
    requestedModel,
    matchOrder: options.matchOrder,
    pinnedBindingId: options.pinnedBindingId,
  }).binding?.id;

  it('lets a later exact row beat an earlier catch-all, while list order keeps the old pick', () => {
    const bindings = [
      mapped('a', 0, row('*', 'a-default')),
      mapped('b', 1, row('m', 'b-m'), row('*', 'b-default')),
    ];
    expect(pick(bindings, 'm')).toBe('b');
    expect(pick(bindings, 'm', { matchOrder: 'upstream-order' })).toBe('a');
    // No exact row anywhere: the catch-alls tie and the earlier upstream wins in both modes.
    expect(pick(bindings, 'other')).toBe('a');
    expect(pick(bindings, 'other', { matchOrder: 'upstream-order' })).toBe('a');
  });

  it('ranks exact above patterned wildcard above catch-all', () => {
    expect(pick([
      mapped('catch-all', 0, row('*', 'c')),
      mapped('patterned', 1, row('m-*', 'p')),
      mapped('exact', 2, row('m', 'e')),
    ], 'm')).toBe('exact');
    expect(pick([
      mapped('catch-all', 0, row('*', 'c')),
      mapped('patterned', 1, row('m-*', 'p')),
      mapped('exact', 2, row('m', 'e')),
    ], 'm-4')).toBe('patterned');
    expect(pick([
      mapped('catch-all', 0, row('*', 'c')),
      mapped('patterned', 1, row('m-*', 'p')),
      mapped('exact', 2, row('m', 'e')),
    ], 'unrelated')).toBe('catch-all');
  });

  it('breaks ties by list order and skips an upstream that cannot serve', () => {
    expect(pick([mapped('a', 0, row('m', 'a')), mapped('b', 1, row('m', 'b'))], 'm')).toBe('a');
    expect(pick([passthrough('a', 0), mapped('b', 1, row('*', 'b'))], 'anything')).toBe('a');
    // `a` names only `x`: it yields to `b` for everything else.
    expect(pick([mapped('a', 0, row('x', 'a')), mapped('b', 1, row('*', 'b'))], 'x')).toBe('a');
    expect(pick([mapped('a', 0, row('x', 'a')), mapped('b', 1, row('*', 'b'))], 'm')).toBe('b');
  });

  it('ranks passthrough with the catch-all: it loses to a named row, wins ties by order', () => {
    const bindings = [passthrough('a', 0), mapped('b', 1, row('m', 'b-m'), row('*', 'b-default'))];
    expect(pick(bindings, 'm')).toBe('b');
    expect(pick(bindings, 'other')).toBe('a');
    expect(pick(bindings, 'm', { matchOrder: 'upstream-order' })).toBe('a');
  });

  const strict = (id: string, priority: number, overrides: Partial<GatewayBinding> = {}) =>
    upstream(id, priority, { fallback: 'fail', ...overrides });

  it('keeps a strict route in its list position: nothing after it is considered', () => {
    const bindings = [
      mapped('a', 0, row('m*', 'a')),
      strict('strict', 1, { modelMappings: [row('*', 's')] }),
      mapped('b', 2, { modelMappings: [row('m', 'b')] }),
    ];
    // `b` has the exact row, but the strict route ahead of it blocks the rest of the list.
    expect(pick(bindings, 'm')).toBe('a');
    expect(pick([passthrough('a', 0), ...bindings.slice(1)], 'm')).toBe('a');
    // Nothing before the strict route can serve: it is selected and errors in its place.
    expect(pick([
      mapped('a', 0, row('x', 'a')),
      strict('strict', 1, { modelMappings: [row('y', 's')] }),
    ], 'm')).toBe('strict');
  });

  it('promotes a strict route that names the model over an earlier passthrough', () => {
    const bindings = [passthrough('a', 0), strict('strict', 1, { modelMappings: [row('m', 's-m')] })];
    expect(pick(bindings, 'm')).toBe('strict');
    expect(pick(bindings, 'm', { matchOrder: 'upstream-order' })).toBe('a');
    // For anything else the passthrough still serves first, as in list order.
    expect(pick(bindings, 'other')).toBe('a');
  });

  it('still selects the first candidate when nothing can serve', () => {
    expect(pick([mapped('a', 0, row('x', 'a')), mapped('b', 1, row('y', 'b'))], 'z')).toBe('a');
  });

  it('lets a pin narrow the list before either order applies', () => {
    const bindings = [mapped('a', 0, row('*', 'a')), mapped('b', 1, row('m', 'b-m'))];
    expect(pick(bindings, 'm', { pinnedBindingId: 'a' })).toBe('a');
    expect(pick(bindings, 'other', { pinnedBindingId: 'b' })).toBe('b');
  });

  it('keeps the within-table quirks when ranking: case-insensitive exact, blank targets', () => {
    // An exact row with a blank target falls through to the wildcard tier instead.
    expect(pick([
      mapped('a', 0, row('m', ''), row('m-*', 'a-p')),
      mapped('b', 1, row('m', 'b')),
    ], ' M ')).toBe('b');
    // A patterned row with a blank target resolves to nothing, even beside a `*`.
    expect(pick([
      mapped('a', 0, row('m-*', ''), row('*', 'a')),
      mapped('b', 1, row('*', 'b')),
    ], 'm-1')).toBe('b');
  });

  it('ranks legacy shapes too: a listed chat model is exact, a model kind is patterned', () => {
    const chat = [
      upstream('wild', 0, { endpoint: 'chat', modelMappings: [row('*', 'w')] }),
      upstream('listed', 1, { endpoint: 'chat', modelMode: undefined, models: ['m'] }),
    ];
    expect(pick(chat, 'm', { endpoint: 'chat' })).toBe('listed');
    expect(pick(chat, 'm', { endpoint: 'chat', matchOrder: 'upstream-order' })).toBe('wild');
    expect(pick(chat, 'other', { endpoint: 'chat' })).toBe('wild');

    const kinds = [
      upstream('kind', 0, { modelMode: undefined, modelMap: { sonnet: 'glm,glm-4' } }),
      mapped('wild', 1, row('*', 'w')),
      mapped('exact', 2, row('glm-special', 'e')),
    ];
    expect(pick(kinds, 'claude-sonnet-4-6')).toBe('kind');
    expect(pick(kinds, 'glm-special')).toBe('exact');
    expect(pick(kinds, 'glm-special', { matchOrder: 'upstream-order' })).toBe('kind');
    // An unmatched kind falls back to any configured kind: as generic as a catch-all.
    expect(pick(kinds, 'claude-opus-4-6')).toBe('kind');
  });
});
