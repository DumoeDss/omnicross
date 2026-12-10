/**
 * SubscriptionProviderRegistry — fixed catalog of subscription dispatch profiles.
 *
 * Each entry maps a `SubscriptionProviderId` to a `SubscriptionDispatchProfile`
 * that tells the dispatch proxy:
 *   - how to authenticate (via the bound `AuthStrategy`),
 *   - which transformer chain to run (resolved by name from `TransformerService`),
 *   - which upstream URL to hit (static OR computed per model id),
 *   - how to map the SDK-supplied model placeholder to a provider model
 *     (OpenCodeGo scenario routing),
 *   - which fallback model entries to try when the primary fails.
 *
 * The registry is intentionally a static in-memory map — subscription
 * providers are a built-in catalog, NOT user-configurable LLM provider rows.
 */

import type { CopilotTokenConfig } from '@omnicross/contracts/account-tokens-types';
import type { OpenCodeGoTokenConfig, SubscriptionProviderId } from '@omnicross/contracts/subscription-types';
import {
  setSubscriptionRegistryForOutbound,
  type SubscriptionRegistryLike,
} from '@omnicross/core/outbound-api/subscriptionRegistryPort';
// The dispatch-profile shapes are DEFINED in the serving core
// (`@omnicross/core/provider-proxy/types`) and re-exported here, so
// `provider-proxy/types.ts` never imports upward. The concrete
// registry below builds values of this identical shape.
import type { SubscriptionDispatchProfile } from '@omnicross/core/provider-proxy/types';
import { buildAntigravityUrl } from '@omnicross/core/transformer/transformers/AntigravityTransformer';
import { buildCodeAssistUrl } from '@omnicross/core/transformer/transformers/GeminiCodeAssistTransformer';

import { CircuitBreakerRegistry } from './opencodego/CircuitBreaker';
import { DEFAULT_OPENCODEGO_MODEL_MAP } from './opencodego/defaults';
import { buildOpenCodeGoUrl } from './opencodego/endpoints';
import {
  type OpenCodeGoShape,
  resolveOpenCodeGoHalf,
  resolveOpenCodeGoShape,
} from './opencodego/model-shape';
import { isOpenCodeGoNativeModelId } from './opencodego/model-shape';
import { resolveOpenCodeGoScenario } from './opencodego/ScenarioRouter';
import {
  copilotBaseUrl,
  copilotPathFor,
  copilotTransformerNamesForWire,
  copilotWireFor,
} from './copilot/models';
import type { SubscriptionCredentialStore } from './ports/credential-store';
import type { SubscriptionAccountService } from './SubscriptionAccountService';

/**
 * Canonical Anthropic Messages endpoint. Used ONLY by the claude profile's
 * route-to `resolveUpstreamUrl` (the Codex/Responses ingress re-encodes Unified
 * → Anthropic Messages and POSTs here). The verbatim pass-through path uses its
 * own hard-coded copy in `proxyPassThrough.ts` — kept in sync with this value.
 */
const CLAUDE_MESSAGES_UPSTREAM_URL = 'https://api.anthropic.com/v1/messages';

/**
 * Map a resolved opencodego wire shape → the provider transformer chain that
 * re-encodes Unified → the upstream's wire (Decision 3). `anthropic` is the
 * verbatim same-format / bypass path (NO chain — both ingress paths select the
 * bypass earlier by shape), so it maps to the empty chain. Every other shape
 * names the FORMAT transformer for that wire — the same names a BYO row's
 * `apiFormat` resolves to, so this list stays vendor-free.
 *
 * The `chat` shape used to name a bespoke `opencodego` transformer. That existed
 * only because the OpenAI chat wire had no format transformer to name, so the
 * slot had to be filled with a vendor-specific class; it is now `openai`.
 */
function opencodegoTransformerNamesForShape(shape: OpenCodeGoShape): readonly string[] {
  switch (shape) {
    case 'anthropic':
      return [];
    case 'responses':
      return ['openai-response'];
    case 'gemini':
      return ['gemini'];
    case 'chat':
    default:
      return ['openai'];
  }
}

/**
 * Resolve the `(half, shape)` for a resolved opencodego model id + opaque config.
 * The half is recovered from the user config (`resolveOpenCodeGoHalf`); the shape
 * is then `resolveOpenCodeGoShape({ provider: half, modelId })`. Shared by the
 * profile's `resolveUpstreamUrl` + `resolveProviderTransformerNames` so they agree
 * by construction.
 */
function resolveOpenCodeGoTarget(
  modelId: string,
  config: OpenCodeGoTokenConfig | undefined,
): { half: 'go' | 'zen'; shape: OpenCodeGoShape } {
  const half = resolveOpenCodeGoHalf(modelId, config);
  const shape = resolveOpenCodeGoShape({ provider: half, modelId });
  return { half, shape };
}

// Re-export the profile shapes from the core location so existing host
// consumers keep their `SubscriptionProviderRegistry`-based import paths
// unchanged.
export type {
  SubscriptionDispatchProfile,
  SubscriptionRequestSummary,
} from '@omnicross/core/provider-proxy/types';

export class SubscriptionProviderRegistry {
  private readonly profiles: Map<SubscriptionProviderId, SubscriptionDispatchProfile>;

  /**
   * Per-model circuit breaker for opencodego routing (D5). ONE registry-owned
   * process singleton, built here and captured by the opencodego profile's
   * `nextFallback` (consult) + `recordModelOutcome` (record) closures. Because
   * the `SubscriptionProviderRegistry` is itself a process singleton (via
   * `setSubscriptionProviderRegistry`), breaker state persists across requests.
   * Constructed with the production thresholds (3 / 30s / 3) and the default
   * `Date.now` clock.
   */
  private readonly breaker = new CircuitBreakerRegistry();

  constructor(
    private readonly accounts: SubscriptionAccountService,
    private readonly tokens: SubscriptionCredentialStore,
  ) {
    const claude = this.accounts.getStrategy('claude');
    const codex = this.accounts.getStrategy('codex');
    const gemini = this.accounts.getStrategy('gemini');
    const opencodego = this.accounts.getStrategy('opencodego');
    const kimi = this.accounts.getStrategy('kimi');
    const grok = this.accounts.getStrategy('grok');
    const copilot = this.accounts.getStrategy('copilot');
    const antigravity = this.accounts.getStrategy('antigravity');
    if (!claude || !codex || !gemini || !opencodego || !kimi || !grok || !copilot || !antigravity) {
      throw new Error('[SubscriptionProviderRegistry] Missing strategy in SubscriptionAccountService');
    }

    this.profiles = new Map<SubscriptionProviderId, SubscriptionDispatchProfile>([
      [
        'claude',
        {
          providerId: 'claude',
          displayName: 'Claude (Anthropic OAuth)',
          authStrategy: claude,
          // The MAIN claude path stays `pass-through`: the Anthropic-ingress
          // proxy (`buildCodeCliPassThroughResult` → `handlePassThroughRequest`)
          // forwards the SDK's Anthropic body VERBATIM to `api.anthropic.com`
          // with the user's OAuth, and it NEVER reads the two fields below
          // (`resolveUpstreamUrl` / `providerTransformerNames`) — it hard-codes
          // the URL and skips the transformer chain + the AuthStrategy entirely.
          // So these fields are INERT for the pass-through path; they exist
          // SOLELY so the generalized Codex/Responses route-to plan
          // (`resolveSubscriptionChain` in `buildSubscriptionPlan`) can serve a
          // `Codex CLI → Claude subscription` route. That plan needs (a) a
          // provider transformer chain to re-encode Unified → Anthropic Messages
          // and (b) an upstream URL — both supplied here, reusing the existing
          // claude OAuth `authStrategy`. See `cliRouteResolution.ts`
          // SOUND_SUBSCRIPTION_PROVIDERS for the un-gate rationale.
          mode: 'pass-through',
          // Route-to (Responses ingress) only: Unified → Anthropic Messages.
          resolveUpstreamUrl: () => CLAUDE_MESSAGES_UPSTREAM_URL,
          providerTransformerNames: ['anthropic'],
          modelTransformerNames: [],
        },
      ],
      [
        'codex',
        {
          providerId: 'codex',
          displayName: 'Codex (ChatGPT OAuth)',
          authStrategy: codex,
          mode: 'transformer',
          // ChatGPT internal endpoint — accepts the OpenAI Responses API
          // format and uses the Codex OAuth access token below.
          // The Codex OAuth access token grants access here; the public
          // `api.openai.com/v1/responses` endpoint would reject the same token.
          resolveUpstreamUrl: () => 'https://chatgpt.com/backend-api/codex/responses',
          providerTransformerNames: ['openai-response'],
          modelTransformerNames: [],
        },
      ],
      [
        'gemini',
        {
          providerId: 'gemini',
          displayName: 'Gemini (Google OAuth)',
          authStrategy: gemini,
          mode: 'transformer',
          // GAP CLOSED: Gemini CLI subscription tokens are minted for Google's
          // **Code Assist** endpoint (`cloudcode-pa.googleapis.com`), which
          // wraps `generateContent` in a project/session envelope and uses a
          // colon-method URL (`v1internal:generateContent`, NO `/models/<model>`
          // path — the model lives in the body). The `gemini-code-assist`
          // transformer now does that envelope work (delegating inner encoding
          // to the shared gemini utils), and the dispatch seam threads the
          // resolved Code Assist project id onto `transformerProvider.geminiProject`
          // (resolved once per account via `GeminiCodeAssistProjectResolver`).
          // `resolveUpstreamUrl` ignores the model (Code Assist has no per-model
          // path); the URL is the version-segment colon-method endpoint.
          resolveUpstreamUrl: (_model) => buildCodeAssistUrl(false),
          providerTransformerNames: ['gemini-code-assist'],
          modelTransformerNames: [],
        },
      ],
      [
        'opencodego',
        {
          providerId: 'opencodego',
          displayName: 'OpenCodeGo (Bearer key)',
          authStrategy: opencodego,
          mode: 'transformer',
          // D1 + zen: resolve the per-model `(half, shape)` from the resolved
          // model id + the opaque per-account config, then build the half-specific
          // URL honoring the half-appropriate host override (`baseUrl` for go,
          // `zenBaseUrl` for zen). The OPTIONAL `config` arg is threaded by BOTH
          // dispatch paths (the `SubscriptionDispatcher` passes its already-fetched
          // `ocConfig`; the core `/v1/messages` plan builder passes the opaque
          // `route.subscriptionConfig`). With NO zen config every resolved model
          // is go-half → byte-identical to the prior resolver.
          // `// UNVERIFIED (no live zen key)`: the ZEN endpoint hosts and paths
          // are covered by in-process tests only.
          resolveUpstreamUrl: (model, config) => {
            const oc = config as OpenCodeGoTokenConfig | undefined;
            const { half, shape } = resolveOpenCodeGoTarget(model, oc);
            const override = half === 'zen' ? oc?.zenBaseUrl : oc?.baseUrl;
            return buildOpenCodeGoUrl(half, shape, override);
          },
          // zen seam (Decision 3): vary the provider transformer chain by resolved
          // shape (anthropic⇒[] verbatim, chat⇒openai, responses⇒openai-response,
          // gemini⇒gemini). OPTIONAL on the profile type — only opencodego sets it;
          // claude/codex/gemini omit it and fall back to `providerTransformerNames`,
          // keeping their routing byte-identical. The static `providerTransformerNames`
          // below stays the go-half default both ingress paths use when this method
          // is somehow unconsulted.
          resolveProviderTransformerNames: (model, config) => {
            const { shape } = resolveOpenCodeGoTarget(model, config as OpenCodeGoTokenConfig | undefined);
            return opencodegoTransformerNamesForShape(shape);
          },
          // openai-chat-bridge OQ1: same shape resolution as above, but for a
          // UNIFIED (OpenAI-chat) caller. The one deliberate divergence: the
          // anthropic shape takes the `['anthropic']` ENCODER here — the
          // messages-path `[]` means "the caller already speaks Anthropic",
          // which a chat caller does not. Every other shape reuses the
          // messages-path mapping verbatim (chat ⇒ openai, responses ⇒
          // openai-response, gemini ⇒ gemini).
          chatBridgeTransformerNames: (model, config) => {
            const { shape } = resolveOpenCodeGoTarget(model, config as OpenCodeGoTokenConfig | undefined);
            return shape === 'anthropic'
              ? ['anthropic']
              : opencodegoTransformerNamesForShape(shape);
          },
          providerTransformerNames: ['openai'],
          modelTransformerNames: [],
          modelMapper: (sdkModel, summary, config) => {
            const scenario = resolveOpenCodeGoScenario(summary, config);
            // Precedence: an EXPLICIT per-account modelMap entry (scenario-keyed
            // or default) is the operator's own configuration and always wins.
            const explicit =
              config?.modelMap?.[scenario] ??
              config?.modelMap?.default;
            if (explicit) {
              return {
                resolvedModel: explicit.modelId,
                scenario,
                temperature: explicit.temperature,
                maxTokens: explicit.maxTokens,
              };
            }
            // EXPLICIT-CHOICE PASSTHROUGH: an OpenCode-native model id
            // (glm-*/kimi-*/minimax-*/mimo-*/qwen*/deepseek-*) is a deliberate
            // selection — usually the OUTPUT of a gateway model mapping the
            // operator configured. Sending it verbatim is the only honest
            // behavior; the keyword scenario router used to silently replace
            // it (deepseek-v4-flash → complex → glm-5.1 → upstream 410 after
            // glm-5.1 was deprecated). Client-alias families (claude-*/gpt-*)
            // keep the scenario path. The scenario is still classified so the
            // fallback chain and telemetry see the same request shape.
            if (sdkModel && isOpenCodeGoNativeModelId(sdkModel)) {
              return { resolvedModel: sdkModel, scenario };
            }
            const entry =
              DEFAULT_OPENCODEGO_MODEL_MAP[scenario] ??
              DEFAULT_OPENCODEGO_MODEL_MAP.default;
            if (!entry) {
              // No mapping at all — leave the SDK model in place; the upstream
              // will most likely 4xx, surfacing a clear error.
              return { resolvedModel: sdkModel, scenario };
            }
            return {
              resolvedModel: entry.modelId,
              scenario,
              temperature: entry.temperature,
              maxTokens: entry.maxTokens,
            };
          },
          // D2 CONSULT: skip both already-attempted models AND models whose
          // circuit is open. `breaker.allowRequest(modelId)` is the admission
          // gate — calling it has the side effect of flipping an `open` model to
          // `half-open` once its 30s window elapses AND counting a half-open admit
          // slot. It MUST therefore be consulted exactly once per returned model,
          // on the candidate about to be attempted.
          // An early-returning scan (NOT `Array.filter`, which would `allowRequest`
          // every candidate and burn the admit slots of half-open models AFTER the
          // chosen one — those are never attempted, never recorded, so they would
          // wedge permanently in half-open). When NO circuit is open this returns
          // the same first non-attempted entry as the prior `!attempted` filter.
          // MODEL FALLBACK IS OPT-IN ONLY: the candidate list comes EXCLUSIVELY
          // from the operator's per-scenario `fallbacks`. There is NO built-in
          // chain — unattended failover belongs to the routing layer (key /
          // upstream provider fallback), never to silent model escalation
          // inside one provider (an explicit model choice must not be re-billed
          // as a different model because one attempt failed). No configured
          // list ⇒ `null` ⇒ the primary's own error surfaces unchanged.
          nextFallback: (scenario, attempted, config) => {
            const list = config?.fallbacks?.[scenario] ?? [];
            for (const entry of list) {
              if (attempted.includes(entry.modelId)) continue;
              // Consult the breaker ONLY for this candidate; on admit, return
              // immediately so no later candidate is consulted (admit-slot-safe).
              if (this.breaker.allowRequest(entry.modelId)) return entry;
            }
            return null;
          },
          // D2 PRIMARY-GATING: admission gate the loops consult for the PRIMARY
          // (mapped) model before attempt #1 — `nextFallback` only covers
          // fallbacks. Same side-effecting `allowRequest` semantics.
          allowModel: (modelId) => this.breaker.allowRequest(modelId),
          // D3 RECORD: the cross-path seam. Both fallback loops call this after
          // each attempt; it drives the per-model breaker. Only the opencodego
          // profile sets it — claude / codex / gemini leave it UNSET (no-op).
          recordModelOutcome: (modelId, ok) =>
            ok ? this.breaker.recordSuccess(modelId) : this.breaker.recordFailure(modelId),
        },
      ],
      [
        'kimi',
        {
          providerId: 'kimi',
          displayName: 'Kimi Code (Moonshot OAuth)',
          authStrategy: kimi,
          mode: 'transformer',
          // Kimi Code's subscription surface speaks standard Anthropic Messages
          // at `api.kimi.com/coding/v1/messages` (plus an OpenAI chat face on
          // /chat/completions that a BYO kimi row already covers). The messages
          // URL ending in `/v1/messages` makes the core plan builder treat it as
          // same-format — the SDK's Anthropic body relays verbatim, with the
          // OAuth bearer + X-Msh-* fingerprint headers injected by the strategy.
          resolveUpstreamUrl: () => 'https://api.kimi.com/coding/v1/messages',
          // Route-to only (Responses/Chat ingress): Unified → Anthropic Messages.
          providerTransformerNames: ['anthropic'],
          modelTransformerNames: [],
        },
      ],
      [
        'grok',
        {
          providerId: 'grok',
          displayName: 'Grok (xAI SuperGrok OAuth)',
          authStrategy: grok,
          mode: 'transformer',
          // SuperGrok's subscription surface speaks the OpenAI Responses API at
          // `api.x.ai/v1/responses` with the OAuth access token as Bearer (the
          // same token shape the paid API-key product uses on this endpoint).
          // Mirrors the codex profile: Unified → Responses via the
          // `openai-response` encoder; effort negotiation is capability-driven
          // (the omit-effort grok models carry `thinkingLevels: ['none']` in the
          // canonical registry, so `reasoning.effort` is never sent to them).
          resolveUpstreamUrl: () => 'https://api.x.ai/v1/responses',
          providerTransformerNames: ['openai-response'],
          modelTransformerNames: [],
        },
      ],
      [
        'copilot',
        {
          providerId: 'copilot',
          displayName: 'Copilot (GitHub OAuth)',
          authStrategy: copilot,
          mode: 'transformer',
          // GitHub Copilot serves THREE wires on ONE host, per model (the
          // opencodego shape-seam pattern): the Claude family rides
          // anthropic-messages at `/v1/messages` (same-format verbatim relay
          // for Anthropic-shape clients), the GPT/Grok/mai-code families ride
          // Responses at `/v1/responses`, and the Gemini/Kimi/raptor families
          // ride chat-completions at `/v1/chat/completions`. The base honors
          // the account's discovered `apiEndpoint` (or GHE domain) via the
          // threaded config, defaulting to api.githubcopilot.com. The identity
          // header set (incl. X-GitHub-Api-Version, which unlocks long-context
          // tiers) is injected by the auth strategy.
          resolveUpstreamUrl: (model, config) =>
            `${copilotBaseUrl(config as CopilotTokenConfig | undefined)}${copilotPathFor(copilotWireFor(model))}`,
          resolveProviderTransformerNames: (model) =>
            copilotTransformerNamesForWire(copilotWireFor(model)),
          providerTransformerNames: ['openai-response'],
          modelTransformerNames: [],
        },
      ],
      [
        'antigravity',
        {
          providerId: 'antigravity',
          displayName: 'Antigravity (Google OAuth)',
          authStrategy: antigravity,
          mode: 'transformer',
          // The Antigravity subscription's CCA endpoint (daily- prefix — a
          // DIFFERENT upstream than gemini-cli's cloudcode-pa). Same wire as
          // the gemini profile (colon-method, model in the body); the
          // `antigravity` transformer owns the outer envelope (requestId/
          // sessionId/labels, per-family decoration) and emits the per-request
          // URL in `config.url`. ONE dispatch profile for all three model
          // families (design D3) — the family differences live inside the
          // transformer's decoration layer, NOT in per-model transformer
          // selection. The sandbox failover (design D5, default OFF) is
          // applied by the dispatch retry seam, not the URL resolver.
          resolveUpstreamUrl: (_model) => buildAntigravityUrl(false),
          providerTransformerNames: ['antigravity'],
          modelTransformerNames: [],
        },
      ],
    ]);
  }

  /** Returns the dispatch profile for a known subscription provider, or
   *  `null` for unknown ids (callers must treat null as "fall back to the
   *  legacy LLM provider DB lookup"). */
  getProfile(providerId: string): SubscriptionDispatchProfile | null {
    return (this.profiles.get(providerId as SubscriptionProviderId) ?? null);
  }

  /** Read the currently-stored OpenCodeGo config so the proxy can pick up
   *  user overrides (modelMap / fallbacks / baseUrl). Wraps the injected
   *  `SubscriptionCredentialStore` so the proxy doesn't need to know about
   *  that surface. */
  async getOpenCodeGoConfig(): Promise<OpenCodeGoTokenConfig | undefined> {
    const full = await this.tokens.getFullConfig();
    return full.opencodego;
  }

  /**
   * Read the ACTIVE Copilot account's config (plan-advertised `apiEndpoint` /
   * GHE `enterpriseUrl`) so the proxy's core route paths can thread it into the
   * profile's per-wire `resolveUpstreamUrl` — the same active-block pattern as
   * `getOpenCodeGoConfig`. Multi-account pools with per-account endpoints get
   * the ACTIVE block's endpoint on core paths (the dispatch path threads the
   * selected account's config); personal accounts are the common case.
   */
  async getCopilotConfig(): Promise<CopilotTokenConfig | undefined> {
    const full = await this.tokens.getFullConfig();
    return full.copilot;
  }
}

let _moduleSingleton: SubscriptionProviderRegistry | null = null;

export function setSubscriptionProviderRegistry(svc: SubscriptionProviderRegistry): void {
  _moduleSingleton = svc;
  // Mirror into the serving-core outbound slot: the outbound API server
  // resolves subscription profiles through that slot WITHOUT importing this
  // package. Feeding it from this setter keeps the existing
  // `setSubscriptionProviderRegistry` test/bootstrap contract intact while
  // pointing the dependency direction DOWN (subscriptions → core).
  setSubscriptionRegistryForOutbound((svc as SubscriptionRegistryLike | null) ?? null);
}

export function getSubscriptionProviderRegistry(): SubscriptionProviderRegistry | null {
  return _moduleSingleton;
}
