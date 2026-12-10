import { describe, expect, it } from 'vitest';
import { normalizeServerConfig } from '@omnicross/core/outbound-api';

import { resolveUpstreamModelMappings, effectiveUpstreamModelMappings, type UpstreamCatalogEntry } from '../admin/upstreamRoutingAdmin';
import {
  anthropicModelDiscoveryUrls,
  mergeProviderModels,
  openAiWireModelDiscoveryUrls,
  scopeDiscoveredIdsToJev,
} from '../admin/adminApi';
import type { DaemonProviderConfig } from '../config';

const providers: DaemonProviderConfig[] = [{
  id: 'z-ai', apiFormat: 'openai', baseUrl: 'https://upstream.test/v1',
  apiKey: '', models: ['glm-5.2', 'glm-5.3'],
}];
const catalog: UpstreamCatalogEntry[] = [
  { key: 'z-ai', label: 'z.ai', target: { kind: 'provider', providerId: 'z-ai' } },
  { key: 'sub:codex', label: 'Codex', target: { kind: 'account-pool', providerId: 'codex' } },
  { key: 'sub:opencodego', label: 'OpenCodeGo', target: { kind: 'account-pool', providerId: 'opencodego' } },
];

describe('effective upstream mapping defaults', () => {
  it('supplies defaults for existing providers and subscription pools without rewriting settings', () => {
    const config = normalizeServerConfig({});
    const tables = resolveUpstreamModelMappings(config, providers, catalog);
    expect(tables['z-ai']).toEqual([{ source: '*', target: 'glm-5.2' }]);
    expect(tables['sub:opencodego']).toEqual([{ source: '*', target: 'deepseek-v4.1-flash' }]);
    expect(tables['sub:codex']).toContainEqual({ source: '*', target: 'gpt-6-astra' });
    expect(tables['sub:codex']).toContainEqual({ source: 'gpt-6-luna', target: 'gpt-6-luna' });
    expect(config.upstreamModelMappings).toBeUndefined();
  });

  it('inherits legacy model choices and effort before generating a fallback', () => {
    const config = normalizeServerConfig({ bindings: [{
      id: 'old-route', name: 'Old route', enabled: true, endpoint: 'responses',
      target: catalog[0].target, fallback: 'fail', modelMode: 'mapped',
      modelMappings: [{ source: 'claude-*', target: 'glm-5.3', effort: 'high' }, { source: '*', target: 'glm-5.3' }],
    }] });
    expect(resolveUpstreamModelMappings(config, providers, catalog)['z-ai']).toEqual([
      { source: 'claude-*', target: 'glm-5.3', effort: 'high' }, { source: '*', target: 'glm-5.3' },
    ]);
  });

  it('honors explicit tables and an explicitly cleared table after config normalization', () => {
    const tables = { 'z-ai': [], 'sub:codex': [{ source: '*', target: 'chosen-by-user' }] };
    const config = normalizeServerConfig({ upstreamModelMappings: tables });
    const effective = resolveUpstreamModelMappings(config, providers, catalog);
    expect(effective['z-ai']).toEqual([]);
    expect(effective['sub:codex']).toEqual(tables['sub:codex']);
  });

  it('does not revive a disabled legacy route or invent a model for an unknown pool', () => {
    const config = normalizeServerConfig({ bindings: [{
      id: 'disabled', name: 'Disabled', enabled: false, endpoint: 'responses',
      target: catalog[0].target, modelMode: 'mapped', fallback: 'fail',
      modelMappings: [{ source: '*', target: 'old-disabled-model' }],
    }] });
    const effective = resolveUpstreamModelMappings(config, providers, [
      ...catalog, { key: 'sub:gemini', label: 'Gemini', target: { kind: 'account-pool', providerId: 'gemini' } },
    ]);
    expect(effective['z-ai']).toEqual([{ source: '*', target: 'glm-5.2' }]);
    expect(effective['sub:gemini']).toBeUndefined();
  });
});

describe('auto (explicit force:false) declared-model passthrough', () => {
  // codex sends fixed names like gpt-6-astra; the provider declares
  // glm-5.2/glm-5.3 with a `* -> glm-5.2` fallback. STRICT is the default now,
  // so auto passthrough is exercised through the explicit opt-out.
  const config = normalizeServerConfig({
    upstreamModelMappings: { 'z-ai': [
      { source: 'claude-*', target: 'glm-5.3' },
      { source: '*', target: 'glm-5.2' },
    ] },
    upstreamModelMappingForce: { 'z-ai': false },
  });

  it('auto prepends identity rows for declared models not named by stored rows', () => {
    const effective = effectiveUpstreamModelMappings(config, providers, catalog);
    expect(effective['z-ai']).toEqual([
      { source: 'glm-5.2', target: 'glm-5.2' },
      { source: 'glm-5.3', target: 'glm-5.3' },
      { source: 'claude-*', target: 'glm-5.3' },
      { source: '*', target: 'glm-5.2' },
    ]);
  });

  it('an explicit exact row wins over the declared-model passthrough', () => {
    const pinned = normalizeServerConfig({
      upstreamModelMappings: { 'z-ai': [{ source: 'glm-5.2', target: 'glm-5.3' }] },
      upstreamModelMappingForce: { 'z-ai': false },
    });
    const effective = effectiveUpstreamModelMappings(pinned, providers, catalog);
    // glm-5.2 has a stored source row → NO identity row for it (the explicit
    // remap wins); the OTHER declared model still gets its passthrough row.
    expect(effective['z-ai']).toEqual([
      { source: 'glm-5.3', target: 'glm-5.3' },
      { source: 'glm-5.2', target: 'glm-5.3' },
    ]);
  });

  it('force serves exactly the stored rows (no derived passthrough)', () => {
    const forced = normalizeServerConfig({ ...config, upstreamModelMappingForce: { 'z-ai': true } });
    const effective = effectiveUpstreamModelMappings(forced, providers, catalog);
    expect(effective['z-ai']).toEqual(config.upstreamModelMappings!['z-ai']);
  });

  it('STRICT is the default: no force flag ⇒ no derived identity rows', () => {
    const unflagged = normalizeServerConfig({
      upstreamModelMappings: { 'z-ai': [
        { source: 'claude-*', target: 'glm-5.3' },
        { source: '*', target: 'glm-5.2' },
      ] },
    });
    // Same table as `config` but without the explicit false: the stored rows
    // serve verbatim — a declared glm-5.2 request maps through `*`, never
    // passthrough.
    const effective = effectiveUpstreamModelMappings(unflagged, providers, catalog);
    expect(effective['z-ai']).toEqual(unflagged.upstreamModelMappings!['z-ai']);
  });

  it('empty tables stay passthrough (no identity synthesis)', () => {
    const passthrough = normalizeServerConfig({ upstreamModelMappings: { 'z-ai': [] } });
    expect(effectiveUpstreamModelMappings(passthrough, providers, catalog)['z-ai']).toEqual([]);
  });

  it('a DISABLED model stays undeclared even while the flat models[] list still carries it', () => {
    // Production shape (commandcode): the UI switches a model off by writing
    // `enabled: false` into modelConfigs while `models[]` keeps every id. The
    // old union fed those ids into the identity rows, so an exact mapping beat
    // the operator's `*` default and the disabled model kept being served.
    const withDisabled: DaemonProviderConfig[] = [{
      ...providers[0],
      models: ['glm-5.2', 'glm-5.3'],
      modelConfigs: [{ id: 'glm-5.3', enabled: false }],
    }];
    const effective = effectiveUpstreamModelMappings(config, withDisabled, catalog);
    expect(effective['z-ai']).not.toContainEqual({ source: 'glm-5.3', target: 'glm-5.3' });
  });

  it('disabled modelConfigs do not count as declared', () => {
    const withConfigs: DaemonProviderConfig[] = [{
      ...providers[0],
      models: ['glm-5.2'],
      modelConfigs: [{ id: 'glm-5.3', enabled: false }],
    }];
    const effective = effectiveUpstreamModelMappings(config, withConfigs, catalog);
    expect(effective['z-ai']).toContainEqual({ source: 'glm-5.2', target: 'glm-5.2' });
    expect(effective['z-ai']).not.toContainEqual({ source: 'glm-5.3', target: 'glm-5.3' });
  });
});

describe('mergeProviderModels (create-time discovery merge)', () => {
  it('existing order leads; discovered ids append deduped (case-insensitive)', () => {
    expect(mergeProviderModels(['glm-5.2'], ['GLM-5.2', 'glm-5.3', '', 'glm-5.4']))
      .toEqual(['glm-5.2', 'glm-5.3', 'glm-5.4']);
  });

  it('an empty list adopts the discovered ids verbatim', () => {
    expect(mergeProviderModels([], ['deepseek-flash', 'deepseek-v4-pro']))
      .toEqual(['deepseek-flash', 'deepseek-v4-pro']);
  });

  it('a failed discovery ([]) changes nothing', () => {
    expect(mergeProviderModels(['glm-5.2'], [])).toEqual(['glm-5.2']);
    expect(mergeProviderModels(undefined, [])).toEqual([]);
  });
});

describe('anthropicModelDiscoveryUrls (cross-wire /models candidates)', () => {
  // Verified keyless 2026-09-24: deepseek answers at /models AND /v1/models,
  // mimo at /v1/models, z.ai at /api/paas/v4/models; z.ai /v1/models and mimo
  // /models are 404 — hence the ordered candidate list.
  it('strips the /anthropic suffix and offers the known OpenAI-wire roots', () => {
    // z.ai's real models URL (verified) is …/api/paas/v4/models — reachable
    // from the /api-rooted anthropic base via the paas candidate.
    expect(anthropicModelDiscoveryUrls('https://api.z.ai/api/anthropic')).toContain(
      'https://api.z.ai/api/paas/v4/models',
    );
  });

  it('mimo and deepseek roots hit /v1/models first', () => {
    expect(anthropicModelDiscoveryUrls('https://api.xiaomimimo.com/anthropic')[0])
      .toBe('https://api.xiaomimimo.com/v1/models');
    expect(anthropicModelDiscoveryUrls('https://api.deepseek.com/anthropic')[0])
      .toBe('https://api.deepseek.com/v1/models');
  });

  it('trailing slashes and non-/anthropic bases still produce candidates', () => {
    expect(anthropicModelDiscoveryUrls('https://gw.example/anthropic/')).toEqual([
      'https://gw.example/v1/models',
      'https://gw.example/models',
      'https://gw.example/paas/v4/models',
      'https://gw.example/api/paas/v4/models',
    ]);
  });
});

describe('openAiWireModelDiscoveryUrls (full-endpoint / bare-root bases)', () => {
  it('strips a trailing /chat/completions before appending /models (commandcode regression)', () => {
    // Rows may store the FULL completion endpoint (openai/deepseek preset
    // shape); a raw `{base}/models` append produced
    // …/v1/chat/completions/models → 404 on every OpenAI-wire gateway.
    expect(openAiWireModelDiscoveryUrls('https://api.commandcode.ai/provider/v1/chat/completions'))
      .toEqual(['https://api.commandcode.ai/provider/v1/models']);
  });

  it('bare-root bases fall back to /v1/models (…/provider shape)', () => {
    expect(openAiWireModelDiscoveryUrls('https://api.commandcode.ai/provider')).toEqual([
      'https://api.commandcode.ai/provider/models',
      'https://api.commandcode.ai/provider/v1/models',
    ]);
  });

  it('strips /responses and /messages suffixes too; dedupes /v1 bases', () => {
    expect(openAiWireModelDiscoveryUrls('https://gw.example/v1/responses')).toEqual([
      'https://gw.example/v1/models',
    ]);
    expect(openAiWireModelDiscoveryUrls('https://gw.example/v1/messages')).toEqual([
      'https://gw.example/v1/models',
    ]);
  });

  it('trailing slash is trimmed', () => {
    expect(openAiWireModelDiscoveryUrls('https://gw.example/v1/')).toEqual([
      'https://gw.example/v1/models',
    ]);
  });
});

describe('scopeDiscoveredIdsToJev (logjev rows keep only Jev-family ids)', () => {
  const jevRow = { ...providers[0], id: 'logjev-openrouter', logjev: { kind: 'jev' as const } };

  it('keeps jev / jev-* ids across vendor prefixes, drops the rest', () => {
    expect(scopeDiscoveredIdsToJev(jevRow, [
      'typesafe/jev-latest',
      'typesafe/jev-mini',
      'jev-latest',
      'openai/gpt-5.6-sol',
      'anthropic/claude-sonnet-5',
      'weird/vendor/notjev-model',
    ])).toEqual(['typesafe/jev-latest', 'typesafe/jev-mini', 'jev-latest']);
  });

  it('passes a NON-logjev row through untouched', () => {
    expect(scopeDiscoveredIdsToJev(providers[0], ['gpt-5.6-sol', 'anything/else']))
      .toEqual(['gpt-5.6-sol', 'anything/else']);
  });
});
