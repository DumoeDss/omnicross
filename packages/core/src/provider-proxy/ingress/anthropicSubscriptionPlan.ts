/**
 * anthropicSubscriptionPlan — the subscription half of the built-in, factory-less
 * Anthropic `/v1/messages` path (`omnicross-anthropic-subscription-ingress`,
 * RT2.1 + `opencodego-zen-provider` Phase 3).
 *
 * Extracted from `anthropicMessagesByo.ts` (line-cap mitigation, Phase 3 task 3.1)
 * so the ingress file stays a thin dispatcher UNDER its `max-lines` cap. This is a
 * PURE MOVE — behavior unchanged — PLUS the zen shape-aware chain selection
 * (Phase 3 task 3.2/3.3): `buildSubscriptionIterationPlan` now resolves the
 * provider transformer chain NAMES per resolved shape via the profile's OPTIONAL
 * `resolveProviderTransformerNames` seam (absent ⇒ static `providerTransformerNames`,
 * codex byte-identity).
 *
 * Holds: the subscription plan builders (`buildSubscriptionPlan` /
 * `buildSubscriptionIterationPlan` / `buildSubscriptionRequestSummary` /
 * `collectText`), the shared `runPipeline` (one shared-core pass with the
 * Anthropic endpoint transformer — used by BOTH the BYO and subscription relays),
 * the shared plan/options types, and the fallback-loop wrapper
 * (`runPipelineWithSubscriptionRetry` + its `runSubscription*` helpers +
 * `breakerOutcome` / `isFallbackEligibleStatus` / `recordBreakerOutcome`).
 *
 * Core imports NOTHING from `@omnicross/subscriptions` — the same-format signal +
 * chain-name selection are computed from CORE-LOCAL profile fields
 * (`profile.mode`, `upstreamUrl.endsWith('/v1/messages')`, the OPTIONAL
 * `resolveProviderTransformerNames`/`providerTransformerNames`), and the opaque
 * `route.subscriptionConfig` is held as `unknown`.
 *
 * @module provider-proxy/ingress/anthropicSubscriptionPlan
 */

import type http from 'node:http';

import { getAntigravityProjectResolver } from '../../auth/GeminiCodeAssistProjectResolver';
import { getGeminiCodeAssistResolver } from '../../ports/gemini-code-assist-resolver';
import type { AccountRouteActivityRecord } from '../../pipeline/AccountRouteActivity';
import { fetchUpstream, type AccountRouteActivityContext } from '../../pipeline/upstreamFetch';
import { maybeAntigravityFailoverUrl } from '../../transformer/transformers/antigravityFailover';
import { StreamConversionError } from '../../transformer/transformers/AnthropicOpenAIToAnthropicStream';

import { resolveModelRedirect } from '@omnicross/contracts/canonical-models';
import type { LLMProvider } from '@omnicross/contracts/llm-config';
import type { OpenCodeGoScenario } from '@omnicross/contracts/subscription-types';

import type { AuthSource } from '../../pipeline/AuthSource';
import { executeProviderCall } from '../../pipeline/executeProviderCall';
import { getSharedAccountHealth, resolveResetSeconds } from '../../pipeline/SubscriptionAccountHealth';
import { resolveSubscriptionChain } from '../../pipeline/resolveSubscriptionChain';
import { sanitizeAnthropicReplayBody } from '../../transformer/transformers/utils/anthropicReplay';
import {
  type SubscriptionAuthProfile,
  SubscriptionAuthSource,
  applyModelSelection,
} from '../../pipeline/SubscriptionAuthSource';
import type {
  LLMProvider as TransformerLLMProvider,
  RequestConfig,
  ResolvedTransformerChain,
} from '../../transformer';
import {
  buildAnthropicBeta,
  DEFAULT_ANTHROPIC_VERSION,
  DEFAULT_CLAUDE_CODE_HEADERS,
  fillMissingHeaders,
  FORCED_ACCEPT_ENCODING,
} from '../identity/claudeCodeHeaders';
import { applyFingerprint } from '../identity/fingerprintHeaders';
import { getSharedIdentityStore } from '../identity/SubscriptionIdentityStore';
import { collectMatchText, deriveSubscriptionSessionKey } from '../matchText';
import type {
  ProviderProxyDeps,
  RouteContext,
  SubscriptionRequestSummary,
} from '../types';

import {
  type ByoRouteActivityMeta,
  cancelDiscardedResponse,
  getAnthropicEndpointTransformer,
  getSharedExecutor,
  writeError,
} from './providerProxyShared';
import { DocumentNotSupportedError, UnsupportedContentBlockError } from './anthropicTranslateBodyPrep';
import { OpenAIOperationError } from '../../openai-operation';

/** Optional inputs threaded from the ingress handler (which holds the raw `req`). */
export interface AnthropicByoOptions {
  /** The caller's request-side `anthropic-beta` header value, forwarded/merged
   *  onto the outbound request on the same-format fast path (LEAD OQ1). */
  readonly callerAnthropicBeta?: string | null;
  /**
   * The caller's request-side `anthropic-version` header value, forwarded
   * VERBATIM onto the outbound request on the BYO same-format fast path
   * (claude-api-protocol-fidelity, R5 — official gateway protocol: the version
   * header is forwarded as-is). Absent ⇒ the official default `2023-06-01`
   * (see `runSameFormatFetch`).
   */
  readonly callerAnthropicVersion?: string | null;
  /**
   * The caller's WHITELISTED client-fingerprint headers (x-stainless-* / UA /
   * anthropic-beta / x-app / CC headers — NEVER auth/cookie), extracted at the
   * ingress (subscription-client-fingerprint #7). Consumed ONLY on the claude
   * same-format subscription relay, and ONLY when the fingerprint flag is enabled:
   * captured (first-seen freeze) for the selected account then replayed. Absent /
   * flag-off ⇒ the outbound headers stay byte-identical.
   */
  readonly callerIdentity?: Record<string, string>;
  /**
   * The caller's forwardable Claude Code client headers (UA / `x-app` /
   * `x-stainless-*` / accept*), extracted UNGATED at the ingress. Distinct from
   * `callerIdentity`, which exists only for the opt-in fingerprint freeze/replay:
   * these are simply the client's OWN headers passed along so the relayed request
   * still looks like the Claude Code invocation it came from. Absent ⇒ the
   * defaults in `DEFAULT_CLAUDE_CODE_HEADERS` fill in.
   */
  readonly callerClientHeaders?: Record<string, string>;
  /**
   * The caller's `x-opencode-session` value (opencodego-egress-identity),
   * extracted UNGATED at the ingress. Forwarded verbatim to opencode.ai on the
   * OpenCodeGo relay when non-empty; absent ⇒ the strategy falls back to the
   * plan's derived session key. `null`/absent for callers that never set it.
   */
  readonly callerOpenCodeSession?: string | null;
  /**
   * The ingress request scope's cancellation signal (`createRequestAbortScope`
   * over the downstream request/response). Threaded into EVERY upstream fetch
   * and body read on this path so a client that hangs up mid-turn tears the
   * upstream request down instead of leaving it running to completion. Absent ⇒
   * the pre-change behavior (no cancellation), which is what the internal /
   * delegated callers get.
   */
  readonly signal?: AbortSignal;
}

/**
 * The auth-mode-resolved inputs for one `/v1/messages` exchange. The
 * `isSubscription` discriminant (D2) is the plan-level source of truth for which
 * relay runs: subscription plans drive `runSubscriptionSameFormatFetch` /
 * `runPipeline` (headers from the AuthStrategy), BYO plans drive
 * `runSameFormatFetch` / `runPipeline` (headers from `getProviderHeaders`). The
 * BYO-only fields (`provider`, `apiKey`, `extendedContextEnabled`) are OPTIONAL —
 * a subscription plan omits them.
 */
export interface AnthropicCallPlan {
  readonly auth: AuthSource;
  /** Per-request preferred subscription account (subscription routes only). */
  readonly preferredAccountId?: string;
  readonly preferredAccountGroup?: string;
  /** Strict by default; pool fallback is an explicit endpoint opt-in. */
  readonly boundAccountFallbackPolicy?: RouteContext['boundAccountFallbackPolicy'];
  readonly chain: ResolvedTransformerChain;
  readonly transformerProvider: TransformerLLMProvider;
  readonly resolvedModel: string;
  /** Original selection key, retained for configured fallback traversal. */
  readonly configuredModel?: string;
  readonly isStream: boolean;
  readonly resolveUrl: (config: RequestConfig) => string;
  readonly upstreamUrl: string;
  /** BYO: the target provider speaks the `anthropic` wire. Subscription: the
   *  profile is pass-through OR the resolved upstream URL ends in `/v1/messages`.
   *  Either way it drives the verbatim same-format fast path (D4 / D3). */
  readonly sameFormat: boolean;
  /** Discriminant (D2): which relay/run-wrapper family services this plan. */
  readonly isSubscription: boolean;
  /** opencodego scenario the `modelMapper` bucketed into — carried so the
   *  fallback loop (D6b) can pass it to `nextFallback`. `undefined` for BYO /
   *  non-opencodego / unmapped subscription plans (no fallback chain). */
  readonly scenario?: OpenCodeGoScenario;
  /** Provider row + resolved FIRST-CHOICE key — BYO-only; needed by the BYO
   *  same-format fast path to build `anthropic`-format headers and the verbatim
   *  fetch. NOTE: on an ApiKeyPool rebind the same-format retry does NOT read this
   *  field — the failover wrapper passes the rotated `newKey` explicitly so the
   *  verbatim retry sends the rebound key (the transformer path picks the rotated
   *  key up via `auth.applyHeaders` → `LlmConfigProviderAuth.apiKey`). */
  readonly provider?: LLMProvider;
  readonly apiKey?: string;
  /** Route 1M-context opt-in (BYO same-format fast path beta injection). */
  readonly extendedContextEnabled?: boolean;
  /** Stable per-conversation session key (subscription-account-scheduling, D5) —
   *  threaded into `auth.applyHeaders`/`onUnauthorized` so the account pool's
   *  sticky affinity holds across a conversation's turns and its 401 retry. Derived
   *  once in `buildSubscriptionPlan` and carried across fallback iterations. BYO
   *  plans carry the SAME body-anchor derivation (opencodego-egress-identity BYO
   *  half: it feeds `x-opencode-session` when the provider row points at
   *  opencode.ai); `undefined` for no-anchor requests (⇒ pure priority/LRU). */
  readonly sessionKey?: string;
  /** BYO-only: route-activity metadata (provider row id + live key-id resolver).
   *  Set by the BYO plan builder; absent on subscription plans and on delegated
   *  host-built plans (those fall back to provider-name attribution). */
  readonly byoActivity?: ByoRouteActivityMeta;
  /** BYO-only: the internal route session id — the activity fallback session key
   *  (the same id the ApiKeyPool binds) for key-rotation visibility. */
  readonly byoSessionId?: string | null;
  /** PER-REQUEST diagnostics: the upstream's own 4xx/5xx body (truncated) so
   *  this request's log line can carry it. See `ProviderProxyDeps.upstreamErrorSink`. */
  readonly onUpstreamError?: ((info: { status: number; body: string }) => void) | null;
  readonly subscriptionContext?: { route: RouteContext; deps: ProviderProxyDeps };
  readonly modelDefaults?: SubscriptionModelDefaults;
  readonly prepareTranslateBody?: (body: Record<string, unknown>) => Promise<void>;
}

export interface SubscriptionModelDefaults {
  temperature?: number;
  maxTokens?: number;
}

/** Look up defaults for an already selected target without mapping it again. */
export function subscriptionModelDefaults(config: unknown, model: string): SubscriptionModelDefaults {
  if (!config || typeof config !== 'object') return {};
  const record = config as Record<string, unknown>;
  const entries: unknown[] = [];
  if (record.modelMap && typeof record.modelMap === 'object') {
    entries.push(...Object.values(record.modelMap));
  }
  if (record.fallbacks && typeof record.fallbacks === 'object') {
    for (const candidates of Object.values(record.fallbacks)) {
      if (Array.isArray(candidates)) entries.push(...candidates);
    }
  }
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const candidate = entry as Record<string, unknown>;
    if (candidate.modelId !== model) continue;
    return {
      temperature: typeof candidate.temperature === 'number' ? candidate.temperature : undefined,
      maxTokens: typeof candidate.maxTokens === 'number' ? candidate.maxTokens : undefined,
    };
  }
  return {};
}

/** Each attempt starts from the caller's fields, never another attempt's defaults. */
export function withSubscriptionDefaults(
  body: Record<string, unknown>,
  model: string,
  defaults: SubscriptionModelDefaults | undefined,
  tokenField: 'max_tokens' | 'max_output_tokens',
): Record<string, unknown> {
  return {
    ...body,
    model,
    ...(body.temperature === undefined && defaults?.temperature !== undefined
      ? { temperature: defaults.temperature } : {}),
    ...(body[tokenField] === undefined && body.max_completion_tokens === undefined && defaults?.maxTokens !== undefined
      ? { [tokenField]: defaults.maxTokens } : {}),
  };
}

/**
 * Subscription plan (D6/D5/D3) — `SubscriptionAuthSource` over the route's
 * profile. Reads `route.subscriptionProfile` (set by the route resolver for the
 * `anthropic-messages` ingress, RT2.1); applies the profile's `modelMapper`
 * (opencodego scenario routing) to derive the resolved model BEFORE resolving the
 * upstream URL — so the shape (Anthropic `/v1/messages` vs OpenAI
 * `/v1/chat/completions` vs zen responses/gemini) is picked correctly. The
 * same-format signal is CORE-LOCAL (`profile.mode === 'pass-through'` OR the
 * resolved upstream URL ends in `/v1/messages`) — no `@omnicross/subscriptions`
 * import, no `detectOpenCodeGoShape`. The transformer chain is only built/used on
 * the non-same-format path.
 */
export async function buildSubscriptionPlan(
  res: http.ServerResponse,
  route: RouteContext,
  deps: ProviderProxyDeps,
  anthropicBody: Record<string, unknown>,
  routeModel: string,
  isStream: boolean,
): Promise<AnthropicCallPlan | null> {
  const profile = route.subscriptionProfile;
  if (!profile) {
    writeError(res, 502, 'Subscription mode requires an Anthropic subscription profile');
    return null;
  }

  // D6: apply the profile's model mapper (opencodego) BEFORE resolving the
  // upstream URL. The summary's token count uses a CORE-LOCAL chars/4 estimate
  // (NOT `@omnicross/subscriptions`'s encoder) — the mapper only buckets by
  // scenario threshold, for which chars/4 is the documented fallback. The REAL
  // per-account config (the opaque `route.subscriptionConfig`) is passed through
  // so a user `modelMap.<scenario>` override selects the user's model id (D6a /
  // D3-note ③). Core holds the config as `unknown` and hands it back as `never`
  // — it never names `OpenCodeGoTokenConfig`.
  let resolvedModel = routeModel;
  let scenario: OpenCodeGoScenario | undefined;
  let modelDefaults: SubscriptionModelDefaults | undefined;
  if (profile.modelMapper) {
    const summary = buildSubscriptionRequestSummary(anthropicBody);
    const mapped = profile.modelMapper(routeModel, summary, route.subscriptionConfig as never);
    resolvedModel = mapped.resolvedModel;
    scenario = mapped.scenario;
    modelDefaults = mapped;
  }

  // Derive the account-pool session key ONCE (D5) from the stable request anchor
  // and carry it on every iteration plan (fallbacks reuse it).
  const sessionKey = deriveSubscriptionSessionKey(anthropicBody);

  const plan = await buildSubscriptionIterationPlan(profile, route, deps, resolvedModel, isStream, scenario, sessionKey, modelDefaults);
  if (!plan) {
    writeError(res, 502, 'Subscription profile is missing resolveUpstreamUrl');
    return null;
  }
  return plan;
}

/**
 * Build the per-model `AnthropicCallPlan` for ONE opencodego/subscription
 * attempt. Pure function of `(profile, currentModel)` + the opaque
 * `route.subscriptionConfig` — re-callable by the D6b fallback loop because a
 * fallback model may FLIP shape (across go↔zen, minimax ↔ non-minimax,
 * anthropic ↔ responses ↔ gemini ↔ chat), changing the upstream URL, the
 * same-format decision, AND the transformer chain. The `auth`
 * (`SubscriptionAuthSource`) is per-PROFILE (not per-model — the strategy keys
 * its `x-api-key` injection off the resolved upstream URL hint, recomputed per
 * call), so the SAME auth instance is reused across fallbacks. Returns `null`
 * only when the profile has no `resolveUpstreamUrl` (a misconfigured profile).
 */
export async function buildSubscriptionIterationPlan(
  profile: SubscriptionAuthProfile,
  route: RouteContext,
  deps: ProviderProxyDeps,
  resolvedModel: string,
  isStream: boolean,
  scenario: OpenCodeGoScenario | undefined,
  sessionKey?: string,
  modelDefaults?: SubscriptionModelDefaults,
): Promise<AnthropicCallPlan | null> {
  const configuredModel = resolvedModel;
  modelDefaults ??= subscriptionModelDefaults(route.subscriptionConfig, configuredModel);
  resolvedModel = resolveModelRedirect(resolvedModel);
  // D1: pass the opaque per-account config so the opencodego profile honors a
  // user `baseUrl`/`zenBaseUrl` override + the per-model go/zen half; byte-
  // identical when unset.
  const upstreamUrl = profile.resolveUpstreamUrl?.(resolvedModel, route.subscriptionConfig as never);
  if (!upstreamUrl) return null;

  const auth = route.auth ?? new SubscriptionAuthSource(profile);

  // D3: core-local same-format signal — verbatim relay when the profile is
  // pass-through (claude) OR the resolved upstream is an Anthropic-shape
  // `/v1/messages` endpoint (go-MiniMax OR zen-claude/qwen3.7-max). `.endsWith`
  // (not `.includes`) matches only a terminal `/v1/messages` path — zen responses
  // (`/v1/responses`), zen gemini (`:generateContent…`), zen chat
  // (`/v1/chat/completions`) all correctly return false. This is the SAME
  // `/v1/messages` fragment `StaticBearerAuthStrategy` uses to decide its
  // `x-api-key` injection, so the two stay consistent by construction.
  const sameFormat = profile.mode === 'pass-through' || upstreamUrl.endsWith('/v1/messages');

  // zen seam (Phase 3 task 3.2): resolve the provider transformer chain NAMES per
  // resolved shape via the profile's OPTIONAL `resolveProviderTransformerNames`.
  // Absent (claude/codex/gemini) ⇒ `resolveSubscriptionChain` reads the static
  // `providerTransformerNames` exactly as today (codex byte-identity). `config` is
  // the opaque `route.subscriptionConfig` (core never names its type).
  const overrideNames = profile.resolveProviderTransformerNames?.(
    resolvedModel,
    route.subscriptionConfig as never,
  );

  // D5: only the transformer (non-same-format) path needs the chain. For the
  // verbatim path we still supply a (cheap) fallback chain so the plan shape is
  // uniform, but it is never run.
  const chain: ResolvedTransformerChain = sameFormat
    ? { providerTransformers: [], modelTransformers: [] }
    : resolveSubscriptionChain(
        profile,
        deps.llmConfig.getTransformerService(),
        getAnthropicEndpointTransformer(),
        overrideNames,
      );

  const transformerProvider: TransformerLLMProvider = {
    name: profile.authStrategy.providerId,
    baseUrl: upstreamUrl,
    apiKey: '',
    models: [resolvedModel],
    responsesDialect: profile.authStrategy.providerId === 'codex' ? 'codex' : undefined,
  };

  return {
    auth,
    preferredAccountId: route.preferredAccountId,
    preferredAccountGroup: route.preferredAccountGroup,
    boundAccountFallbackPolicy: route.boundAccountFallbackPolicy,
    chain,
    transformerProvider,
    resolvedModel,
    configuredModel,
    isStream,
    // EXCEPTION (the Responses chain) (Phase 3 task 3.3): the `openai-response`
    // provider transformer emits an ABSOLUTE-path `config.url`
    // (`new URL('/v1/responses', baseUrl)`) that DISCARDS any base PATH prefix — so
    // for a path-prefixed base (zen `https://opencode.ai/zen/v1/responses` → drops
    // `/zen/`; codex `https://chatgpt.com/backend-api/codex/responses` → drops
    // `/backend-api/codex/`). On the core `/v1/messages` plan the endpoint
    // transformer is `anthropic` and the codex/zen-responses chain is
    // `['openai-response']` (endpoint != provider), so `transformRequestIn` RUNS
    // and emits the lossy URL. The guard makes this safe REGARDLESS of whether it
    // ran: `usesResponsesChain(['openai-response'])` captures BOTH codex and zen
    // responses, so the profile's complete `upstreamUrl` always wins (codex → its
    // backend-api/codex/responses; zen → its `/zen/...` endpoint). The gemini
    // chain's `config.url` is RELATIVE (`./{model}:{action}`) and PRESERVES the
    // base path, so it correctly wins. The bypass-by-name optimization only applies
    // on the core OpenAI-Responses ingress (endpoint == `openai-response`), NOT
    // here. `// UNVERIFIED (no live zen key)`.
    resolveUrl: usesResponsesChain(overrideNames ?? profile.providerTransformerNames)
      ? () => upstreamUrl
      : (config) =>
          config.url instanceof URL
            ? config.url.toString()
            : typeof config.url === 'string'
              ? config.url
              : upstreamUrl,
    upstreamUrl,
    sameFormat,
    isSubscription: true,
    scenario,
    sessionKey,
    subscriptionContext: { route, deps },
    modelDefaults,
  };
}

/**
 * Whether the resolved provider chain is the Responses chain (`openai-response`).
 * Mirrors `SubscriptionDispatcher.usesResponsesChain` — that transformer's
 * absolute-path `config.url` discards the base path prefix, so the profile's
 * complete `upstreamUrl` must win for it. Other chains keep the normal
 * `config.url ?? upstreamUrl` preference.
 */
function usesResponsesChain(names: readonly string[] | undefined): boolean {
  return !!names && names.includes('openai-response');
}

/**
 * Build the `SubscriptionRequestSummary` the opencodego `modelMapper` consumes,
 * using a CORE-LOCAL `Math.ceil(totalChars / 4)` token estimate over the
 * system + message text (the documented chars/4 fallback used when
 * the cl100k encoder is cold — good enough for scenario bucketing). Deliberately
 * does NOT import `@omnicross/subscriptions`'s `estimateTokensCachedSync`.
 */
export function buildSubscriptionRequestSummary(
  anthropicBody: Record<string, unknown>,
): SubscriptionRequestSummary {
  const messages = Array.isArray(anthropicBody.messages) ? anthropicBody.messages : [];
  let totalChars = collectText(anthropicBody.system);
  for (const message of messages) {
    if (message && typeof message === 'object') {
      totalChars += collectText((message as Record<string, unknown>).content);
    }
  }
  return {
    messageCount: messages.length,
    estimatedInputTokens: Math.ceil(totalChars / 4),
    // Single source of truth (shared with the dispatcher builder) so both
    // ingress paths yield identical `matchText` for the same body.
    matchText: collectMatchText(anthropicBody),
  };
}

/** Recursively sum the character length of a string / content-block value. */
export function collectText(value: unknown): number {
  if (typeof value === 'string') return value.length;
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) sum += collectText(item);
    return sum;
  }
  if (value && typeof value === 'object') {
    const text = (value as Record<string, unknown>).text;
    if (typeof text === 'string') return text.length;
  }
  return 0;
}

/**
 * Run the shared core ONCE with the Anthropic endpoint transformer. The endpoint
 * transformer decodes the Anthropic wire → Unified on the request side and
 * re-encodes the target's response → Anthropic wire on the response side
 * (`runResponseChain: true`; `transformResponseIn` auto-detects
 * `text/event-stream` and pipes through `convertOpenAIStreamToAnthropic`), so
 * the BYO caller gets an Anthropic-shaped response regardless of the target
 * provider's wire format. SHARED by both the BYO (`runPipelineWithPoolReporting`)
 * and subscription (`runPipelineWithSubscriptionRetry`) relays.
 */
/**
 * upstream-proxy ctx provider id for a plan: the subscription provider (for the
 * per-provider proxy layer) or `'byo'` for a BYO plan. Uses the plan's
 * `isSubscription` discriminant — the subscription `transformerProvider.name` is
 * `profile.authStrategy.providerId`.
 */
function proxyProviderId(plan: AnthropicCallPlan): string {
  return plan.isSubscription ? plan.transformerProvider.name : 'byo';
}

/**
 * Route-activity context for one `/v1/messages` fetch attempt — an account row
 * for subscription plans, a provider-key row for BYO. The BYO branch resolves
 * the key id LIVE (per attempt) so an ApiKeyPool rebind retry attributes the
 * rotated key; the session key falls back to the route's internal session id
 * (the same id the pool binds), because the anthropic ingress derives no
 * content session key for BYO requests.
 */
function buildAnthropicRouteActivity(
  plan: AnthropicCallPlan,
  proxyAccountId: string | undefined,
  model: string,
  onRecorded: (record: AccountRouteActivityRecord) => void,
): AccountRouteActivityContext {
  if (!plan.isSubscription) {
    const routeSessionId = plan.byoSessionId || undefined;
    return {
      providerId: plan.byoActivity?.providerId ?? plan.transformerProvider.name,
      credentialKind: 'provider-key',
      keyId: plan.byoActivity?.resolveKeyId(),
      endpoint: 'messages',
      sessionKey: routeSessionId,
      sessionSource: routeSessionId ? 'route-session-id' : 'none',
      model,
      onRecorded,
    };
  }
  return {
    providerId: proxyProviderId(plan),
    credentialKind: 'subscription-account',
    accountId: proxyAccountId,
    endpoint: 'messages',
    sessionKey: plan.sessionKey,
    sessionSource: plan.sessionKey ? 'content-fingerprint' : 'none',
    model,
    onRecorded,
  };
}

/**
 * One pipeline/same-format run's result, widened for the R8 bridge +
 * in-band-overload observer (claude-api-transform-fidelity): the SELECTED
 * account and its route-activity row id ride up to the relay call site so
 * mid-stream events can annotate/record against the right row/account.
 */
export interface AnthropicRunResult {
  response: Response;
  rawStatus: number | null;
  actualModel?: string;
  /** Subscription account selected for the FINAL attempt (BYO: undefined). */
  accountId?: string;
  /** Route-activity row id of the final attempt (BYO / unrecorded: undefined). */
  activityRecordId?: string;
}

interface SelectedAnthropicAttempt {
  plan: AnthropicCallPlan;
  headers: Record<string, string>;
  accountId?: string;
}

async function selectAnthropicAttempt(
  plan: AnthropicCallPlan,
  reportSelection: ((accountId: string, isActive: boolean, remappedModel?: string) => void) | undefined,
  callerOpenCodeSession?: string,
): Promise<SelectedAnthropicAttempt> {
  const context = plan.subscriptionContext;
  const profile = context?.route.subscriptionProfile;
  const selected = await applyModelSelection(plan.auth, {
    upstreamUrl: plan.upstreamUrl,
    model: plan.resolvedModel,
    requestedModel: context?.route.requestedModel,
    sessionKey: plan.sessionKey,
    callerOpenCodeSession,
    preferredAccountId: plan.preferredAccountId,
    preferredAccountGroup: plan.preferredAccountGroup,
    boundAccountFallbackPolicy: plan.boundAccountFallbackPolicy,
    reportSelection,
  }, profile ? (model) => profile.resolveUpstreamUrl?.(model, context?.route.subscriptionConfig as never) : undefined);
  if (selected.model !== plan.resolvedModel || selected.configuredModel !== plan.resolvedModel) {
    if (context && profile) {
      const rebuilt = await buildSubscriptionIterationPlan(
        profile, { ...context.route, auth: plan.auth }, context.deps,
        selected.configuredModel, plan.isStream, plan.scenario, plan.sessionKey,
      );
      if (!rebuilt) throw new Error('Subscription profile is missing resolveUpstreamUrl');
      plan = { ...rebuilt, prepareTranslateBody: plan.prepareTranslateBody };
    } else {
      plan = { ...plan, resolvedModel: selected.model,
        transformerProvider: { ...plan.transformerProvider, models: [selected.model] } };
    }
  }
  const bearer = (selected.headers.Authorization ?? selected.headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
  if (plan.transformerProvider.name === 'antigravity') {
    plan.transformerProvider.geminiProject = bearer
      ? await getAntigravityProjectResolver().resolveProject(bearer) : undefined;
  } else if (plan.transformerProvider.name === 'gemini') {
    plan.transformerProvider.geminiProject = bearer
      ? await getGeminiCodeAssistResolver()?.resolveProject(bearer) : undefined;
  }
  return { plan, headers: selected.headers, accountId: selected.accountId };
}

export async function runPipeline(
  anthropicBody: Record<string, unknown>,
  plan: AnthropicCallPlan,
  reportSelection?: (accountId: string, isActive: boolean) => void,
  signal?: AbortSignal,
  /** The caller's `x-opencode-session` (opencodego-egress-identity) — see
   *  `AnthropicByoOptions.callerOpenCodeSession`. Optional so BYO callers and
   *  tests are unchanged; the subscription relay passes it from its options. */
  callerOpenCodeSession?: string,
  selected?: SelectedAnthropicAttempt,
): Promise<AnthropicRunResult> {
  const executor = getSharedExecutor();
  const endpointTransformer = getAnthropicEndpointTransformer();
  selected ??= await selectAnthropicAttempt(plan, reportSelection, callerOpenCodeSession);
  plan = selected.plan;
  if (plan.isSubscription && plan.sameFormat) {
    return runSubscriptionSameFormatFetch(JSON.stringify(anthropicBody), plan, reportSelection,
      { signal, callerOpenCodeSession }, undefined, selected);
  }
  const { chain, transformerProvider, resolvedModel, isStream, resolveUrl } = plan;
  const { headers: authHeaders, accountId: proxyAccountId } = selected;
  let requestBody = withSubscriptionDefaults(anthropicBody, resolvedModel, plan.modelDefaults, 'max_tokens');
  if (plan.prepareTranslateBody) {
    requestBody = structuredClone(requestBody);
    await plan.prepareTranslateBody(requestBody);
  }

  let rawStatus: number | null = null;
  // Route-activity row id for THIS attempt (R8 bridge): captured from the fetch
  // seam so a mid-stream overload event can amend the row that stamped the 200.
  let activityRecordId: string | undefined;

  const { response } = await executeProviderCall({
    executor,
    request: requestBody,
    provider: transformerProvider,
    chain,
    endpointTransformer,
    resolveUrl,
    buildHeaders: (config) => {
      const headers: Record<string, string> = { ...authHeaders };
      if (config.headers) {
        for (const [key, value] of Object.entries(config.headers as Record<string, string | undefined>)) {
          if (value !== undefined && !(key in headers)) headers[key] = value;
        }
      }
      return headers;
    },
    fetchFn: (url, headers, body) => {
      console.info(`[ProviderProxy:anthropic] -> ${url} model=${resolvedModel} stream=${isStream}`);
      return fetchUpstream(
        url,
        { method: 'POST', headers, body: JSON.stringify(body), signal },
        {
          providerId: proxyProviderId(plan),
          accountId: proxyAccountId,
          routeActivity: buildAnthropicRouteActivity(
            plan,
            proxyAccountId,
            resolvedModel,
            (record) => {
              activityRecordId = record.id;
            },
          ),
        },
      ).then((r) => {
        rawStatus = r.status;
        return r;
      });
    },
    runResponseChain: true,
    preserveEndpointRequestForResponseChain: true,
  });

  return { response, rawStatus, actualModel: resolvedModel, accountId: proxyAccountId, activityRecordId };
}

/**
 * Subscription verbatim relay (D4) — claude pass-through / opencodego anthropic-
 * shape (go-MiniMax / zen-claude/qwen3.7-max). SKIPS the endpoint transformer +
 * chain and forwards `rawBody` BYTE-FOR-BYTE, preserving Anthropic-native
 * server-tool `type` fields. Headers come from the AuthStrategy (via
 * `SubscriptionAuthSource.applyHeaders`), NOT from `getProviderHeaders`: the
 * strategy injects the OAuth Bearer (claude) or `Bearer + x-api-key` (opencodego,
 * because the upstream ends in `/v1/messages`). The caller's `anthropic-beta`
 * merge (RT1 OQ1) is DEFERRED on this path — the body is forwarded as-is and the
 * upstream applies its defaults.
 *
 * `urlOverride` (optional, last): POST a sibling endpoint under the same
 * Anthropic root instead of `plan.upstreamUrl` — used by the count_tokens
 * passthrough. Absent ⇒ `plan.upstreamUrl`, byte-identical to before.
 */
export async function runSubscriptionSameFormatFetch(
  rawBody: string,
  plan: AnthropicCallPlan,
  reportSelection?: (accountId: string, isActive: boolean, remappedModel?: string) => void,
  options: AnthropicByoOptions = {},
  urlOverride?: string,
  selected?: SelectedAnthropicAttempt,
): Promise<AnthropicRunResult> {
  const originalUpstreamUrl = plan.upstreamUrl;
  selected ??= await selectAnthropicAttempt(plan, reportSelection, options.callerOpenCodeSession ?? undefined);
  plan = selected.plan;
  if (urlOverride && plan.upstreamUrl !== originalUpstreamUrl) {
    if (!plan.sameFormat) throw new Error('Selected subscription model does not support Anthropic count_tokens');
    urlOverride = plan.upstreamUrl + urlOverride.slice(originalUpstreamUrl.length);
  }
  const parsed = JSON.parse(rawBody) as Record<string, unknown>;
  if (!plan.sameFormat && !urlOverride) {
    return runPipeline(parsed, plan, reportSelection, options.signal,
      options.callerOpenCodeSession ?? undefined, selected);
  }
  const { headers, accountId: proxyAccountId } = selected;
  fillMissingHeaders(headers, { 'content-type': 'application/json' });
  // subscription-client-fingerprint #7: AFTER `applyHeaders` reported the selected
  // account (accountId known) and BEFORE `fetchUpstream` (#3 proxy), merge the
  // frozen per-account client identity into `headers`. Scoped to the CLAUDE
  // subscription (the risk-control target; claude is always this same-format
  // path — non-claude subscriptions are out of scope). `applyFingerprint` is a
  // strict no-op when the flag is disabled (default) or the account is unknown ⇒
  // outbound headers stay BYTE-IDENTICAL. It NEVER overwrites auth/content-type
  // and NEVER fabricates a stainless value.
  const isClaudeSubscription = plan.isSubscription && plan.transformerProvider.name === 'claude';
  if (isClaudeSubscription) {
    applyFingerprint(
      getSharedIdentityStore(),
      headers,
      plan.transformerProvider.name,
      proxyAccountId,
      options.callerIdentity,
    );
  }
  // Anthropic wire headers. This relay previously sent ONLY `content-type` +
  // `Authorization`: everything else was expected from `applyFingerprint`, which
  // is a strict no-op while the (default-OFF) fingerprint feature is disabled. So
  // a stock install sent NO `anthropic-version` and Anthropic answered
  // `400 anthropic-version: header is required`.
  //
  // SCOPING: this function also serves opencodego (another anthropic-wire
  // subscription). `anthropic-version` and the encoding guard apply to ANY
  // anthropic-wire upstream, but the Claude Code identity and the
  // `oauth-2025-04-20` beta are anthropic.com/Claude-Code specific — sending
  // them to a third-party Claude-compatible endpoint would be wrong, so they are
  // gated on the claude subscription.
  if (isClaudeSubscription) {
    // Order matters. The frozen fingerprint above already had its say, and
    // `fillMissingHeaders` never overwrites — so precedence reads
    // auth > frozen fingerprint > caller's real headers > Claude Code defaults.
    fillMissingHeaders(headers, options.callerClientHeaders ?? {});
    fillMissingHeaders(headers, DEFAULT_CLAUDE_CODE_HEADERS);
  }
  fillMissingHeaders(headers, { 'anthropic-version': DEFAULT_ANTHROPIC_VERSION });
  // Never let the upstream answer with a body we cannot decode (see the constant).
  headers['accept-encoding'] = FORCED_ACCEPT_ENCODING;
  const outboundModel = plan.resolvedModel;
  const outboundRequest = withSubscriptionDefaults(parsed, outboundModel, plan.modelDefaults, 'max_tokens');
  const outboundBody = parsed.model === outboundRequest.model
    && parsed.temperature === outboundRequest.temperature
    && parsed.max_tokens === outboundRequest.max_tokens
    ? rawBody : JSON.stringify(outboundRequest);
  // PROTOCOL, not fingerprint — set whenever this is the claude subscription.
  // `oauth-2025-04-20` is the load-bearing flag: that path authenticates with a
  // subscription OAuth token, not an API key. Keyed off the model ACTUALLY sent,
  // so a per-account remap onto (or off) haiku picks the matching baseline. A
  // non-claude anthropic-wire upstream (opencodego) keeps whatever the caller
  // sent, since these flags are anthropic.com-specific.
  if (isClaudeSubscription) {
    headers['anthropic-beta'] = buildAnthropicBeta(outboundModel, options.callerAnthropicBeta);
  } else if (options.callerAnthropicBeta) {
    fillMissingHeaders(headers, { 'anthropic-beta': options.callerAnthropicBeta });
  }
  console.info(
    `[ProviderProxy:anthropic] (subscription same-format) -> ${urlOverride ?? plan.upstreamUrl} model=${outboundModel} stream=${plan.isStream}`,
  );
  // Route-activity row id for THIS attempt (R11③ in-band observer seam).
  let activityRecordId: string | undefined;
  const response = await fetchUpstream(
    urlOverride ?? plan.upstreamUrl,
    { method: 'POST', headers, body: sanitizeAnthropicReplayBody(outboundBody, plan.transformerProvider), signal: options.signal },
    {
      providerId: proxyProviderId(plan),
      accountId: proxyAccountId,
      routeActivity: buildAnthropicRouteActivity(
        plan,
        proxyAccountId,
        outboundModel,
        (record) => {
          activityRecordId = record.id;
        },
      ),
    },
  );
  return {
    response,
    rawStatus: response.status,
    actualModel: outboundModel,
    accountId: proxyAccountId,
    activityRecordId,
  };
}


/**
 * Run ONE subscription attempt for a given `plan` (same-format verbatim relay OR
 * the transformer pipeline) with the 401-refresh-once wrapper (D7) — mirrors the
 * OpenAI-Responses ingress. If the RAW upstream status was 401 and
 * `auth.onUnauthorized()` resolves true (claude refreshes its OAuth token via the
 * RefreshMutex), re-run ONCE. opencodego's static-bearer `onUnauthorized` returns
 * false → the 401 surfaces. `relayBody` is the verbatim same-format body for THIS
 * attempt (the original `rawBody` on the first attempt; a re-serialized body
 * carrying the fallback model on a fallback iteration). The BYO pool wrapper's
 * `onResult` failover is NOT used (subscription auth has no pool/session).
 */
async function runSubscriptionAttemptWith401Retry(
  anthropicBody: Record<string, unknown>,
  relayBody: string,
  plan: AnthropicCallPlan,
  options: AnthropicByoOptions = {},
): Promise<AnthropicRunResult> {
  // Per-request capture (subscription-account-health, D5): the strategy reports
  // the EFFECTIVE account id it resolved so we mark THAT account's health against
  // the FINAL upstream outcome. Fresh per call ⇒ no cross-request race.
  let selectedAccountId: string | undefined;
  const reportSelection = (accountId: string): void => {
    selectedAccountId = accountId;
  };
  const runOnce = (): Promise<AnthropicRunResult> =>
    plan.sameFormat
      ? runSubscriptionSameFormatFetch(relayBody, plan, reportSelection, options)
      : runPipeline(
          anthropicBody,
          plan,
          reportSelection,
          options.signal,
          options.callerOpenCodeSession ?? undefined,
        );

  const first = await runOnce();
  let result = first;
  if (first.rawStatus === 401) {
    const refreshed = await plan.auth.onUnauthorized?.(plan.sessionKey);
    if (refreshed) {
      console.info('[ProviderProxy:anthropic] 401 → token refreshed; retrying once');
      // The 401 response is never relayed — release its socket BEFORE issuing the
      // replacement, so a refresh storm cannot stack orphan upstream connections.
      await cancelDiscardedResponse(first.response);
      result = await runOnce();
    } else {
      console.warn('[ProviderProxy:anthropic] 401 not recoverable (onUnauthorized returned false)');
    }
  }

  // Mark the account against the FINAL surfaced outcome: a first-401 recovered by
  // a refresh-then-2xx marks 2xx (clears); a final-401 (refresh failed / retry
  // still 401) marks transient — the design's "recovered 401 marks nothing,
  // final-401 marks transient" falls out of marking the FINAL result once.
  await markSubscriptionHealth(plan, selectedAccountId, result);
  return result;
}

/** Bounded read of a response body (clone, so the relayed stream is untouched) —
 *  only used for the 403-ban sniff. `undefined` when unreadable. */
async function readBoundedBody(response: Response, max = 2048): Promise<string | undefined> {
  try {
    const text = await response.clone().text();
    return text.slice(0, max);
  } catch {
    return undefined;
  }
}

/**
 * Mark the served account's health against ONE subscription attempt's final
 * outcome (subscription-account-health, task 3.3). No-op when the account is
 * unknown (the strategy never reported one — e.g. a single-account provider with
 * no active pointer, or a non-pooled test double) ⇒ safely degrades to the
 * pre-health behavior. `providerId` = the plan's bound subscription provider.
 */
async function markSubscriptionHealth(
  plan: AnthropicCallPlan,
  selectedAccountId: string | undefined,
  result: AnthropicRunResult,
): Promise<void> {
  if (!plan.isSubscription || selectedAccountId === undefined) return;
  const providerId = plan.transformerProvider.name;
  const status = result.rawStatus;
  const { resetHeaderSeconds, retryAfterSeconds } = resolveResetSeconds(providerId, result.response.headers);
  // Read the body ONLY on a 403 (rare) for the ban sniff; a streaming/unreadable
  // 403 body falls back to transient (the safer failure direction).
  const bodyText = status === 403 ? await readBoundedBody(result.response) : undefined;
  // R11② (claude-api-transform-fidelity): failure statuses contribute the
  // upstream error body's `error.type` as a DIAGNOSTIC-ONLY field. Read via
  // `response.clone()` (inside readBoundedBody) so the relayed bytes are
  // untouched; parse failures are simply absent. Health DECISIONS never
  // consult this field (table-pinned test).
  let upstreamErrorType: string | undefined;
  if (status !== null && (status === 429 || status === 529 || status >= 500)) {
    const errorBody = await readBoundedBody(result.response, 512);
    if (errorBody) {
      try {
        const parsed = JSON.parse(errorBody) as { error?: { type?: unknown } };
        if (typeof parsed.error?.type === 'string') upstreamErrorType = parsed.error.type;
      } catch {
        // Non-JSON error body — no type to report.
      }
    }
  }
  getSharedAccountHealth().recordUpstreamOutcome(providerId, selectedAccountId, {
    status,
    resetHeaderSeconds,
    retryAfterSeconds,
    bodyText,
    ...(upstreamErrorType !== undefined ? { upstreamErrorType } : {}),
  });
}

/**
 * Whether a TRANSIENT upstream failure should advance the opencodego fallback
 * chain. The criterion is deliberately NARROWER than the dispatcher's "advance on
 * any !ok": we only burn a fallback on a failure another model could plausibly
 * survive —
 *  - a thrown / network error (the iteration caught it; `rawStatus === null`),
 *  - `rawStatus >= 500` (upstream-side failure), OR
 *  - `rawStatus === 429` (opencodego rate-limit — the prime "try the next model"
 *    case).
 * Everything else SURFACES (does NOT advance): other 4xx (400/422/… — a client
 * error fails identically on every model) and 401 (already handled by the
 * `onUnauthorized` 401-retry wrapper INSIDE the iteration; opencodego's static
 * `onUnauthorized` returns false → the 401 surfaces). A thrown error reaches here
 * as `rawStatus === null` because the loop CATCHES it per iteration (see below) —
 * it is NOT a bare-fetch reject escaping to the outer 502 handler.
 */
function isFallbackEligibleStatus(rawStatus: number | null): boolean {
  return rawStatus === null || rawStatus >= 500 || rawStatus === 429;
}

/**
 * Classify an attempt's outcome for the circuit breaker (D5 failure table).
 * Pure status logic (no `@omnicross/subscriptions` import) — the loop records
 * ONLY `success` / `failure`, never `neutral`:
 *  - `failure` : thrown/network (`rawStatus === null`), `>= 500`, or `429` — a
 *                model-health signal (EXACTLY the `isFallbackEligibleStatus` set).
 *  - `success` : a `2xx` — clears the consecutive-failure count / drives recovery.
 *  - `neutral` : a non-429 `4xx` (400/401/422/…) — a client error fails
 *                identically on every model, so it MUST NOT open the breaker
 *                (and is NOT recorded). Also covers odd sub-200 statuses.
 */
function breakerOutcome(rawStatus: number | null): 'success' | 'failure' | 'neutral' {
  if (isFallbackEligibleStatus(rawStatus)) return 'failure';
  // rawStatus is non-null here. 2xx ⇒ success; everything else (incl. non-429 4xx) ⇒ neutral.
  if (rawStatus !== null && rawStatus >= 200 && rawStatus < 300) return 'success';
  return 'neutral';
}

/** Record an attempt's outcome to the breaker via the OPTIONAL profile callback
 *  (D3). NEUTRAL (non-429 4xx) records nothing. Core never names the breaker —
 *  it only invokes `profile.recordModelOutcome?` (the `nextFallback` precedent),
 *  so the cross-layer litmus stays 0. A no-op for claude / codex / gemini (which
 *  omit the callback). */
function recordBreakerOutcome(
  profile: SubscriptionAuthProfile | null | undefined,
  modelId: string,
  rawStatus: number | null,
): void {
  const outcome = breakerOutcome(rawStatus);
  if (outcome === 'neutral') return;
  profile?.recordModelOutcome?.(modelId, outcome === 'success');
}

/** One subscription attempt's outcome: either a returned upstream RESULT (any
 *  status, incl. 5xx/429/4xx) or a THROWN error (network/relay reject). The loop
 *  carries the LAST outcome so chain exhaustion surfaces it faithfully (re-throw a
 *  thrown last attempt → outer 502; relay a returned last attempt's Response). */
type SubscriptionAttemptOutcome =
  | { kind: 'result'; result: AnthropicRunResult }
  | { kind: 'thrown'; error: unknown };

/** Run one attempt, converting a THROWN relay/network error into a
 *  `{ kind: 'thrown' }` outcome so a fetch reject becomes fallback-eligible
 *  instead of escaping to the outer 502 handler. A returned (even 5xx/429)
 *  response is `{ kind: 'result' }`. */
async function runSubscriptionAttemptOutcome(
  anthropicBody: Record<string, unknown>,
  relayBody: string,
  plan: AnthropicCallPlan,
  options: AnthropicByoOptions = {},
): Promise<SubscriptionAttemptOutcome> {
  try {
    return { kind: 'result', result: await runSubscriptionAttemptWith401Retry(anthropicBody, relayBody, plan, options) };
  } catch (error) {
    // Invalid client content is not a model outage and must not advance fallback.
    if (error instanceof DocumentNotSupportedError || error instanceof UnsupportedContentBlockError
      || error instanceof OpenAIOperationError) throw error;
    // A deterministic RESPONSE-CONVERSION failure (the upstream answered 2xx but
    // its body could not be converted) is not a model outage either: re-sending
    // on another model cannot fix a parser problem, bills extra requests, and
    // masks the real cause behind the LAST model's error. Surface it directly;
    // the breaker is not touched because the caller never records this attempt.
    if (error instanceof StreamConversionError) throw error;
    return { kind: 'thrown', error };
  }
}

/** The `rawStatus` an outcome contributes to the advance decision: a thrown
 *  outcome maps to `null` (always fallback-eligible). */
function outcomeStatus(outcome: SubscriptionAttemptOutcome): number | null {
  return outcome.kind === 'thrown' ? null : outcome.result.rawStatus;
}

/** Surface a terminal outcome: a returned result is relayed; a thrown error is
 *  RE-THROWN so the outer `catch` in `handleAnthropicMessagesByo` writes 502. */
function settleOutcome(outcome: SubscriptionAttemptOutcome): AnthropicRunResult {
  if (outcome.kind === 'thrown') throw outcome.error;
  return outcome.result;
}

/**
 * Subscription run wrapper WITH the opencodego `nextFallback` loop (D6b) — mirrors
 * the daemon `SubscriptionDispatcher`'s loop, with a NARROWER advance criterion
 * (`isFallbackEligibleStatus`: throw / 5xx / 429 only — NOT any !ok). The FIRST
 * attempt is byte-identical to the prior single-attempt behavior (verbatim
 * `rawBody` relay on the same-format path, single 401-retry). The loop ENGAGES
 * only on a TRANSIENT failure that yields a `nextFallback`:
 *  - cap = a core-local `MAX_FALLBACK_ATTEMPTS` (core cannot import the
 *    subscriptions constant);
 *  - each fallback re-resolves `upstreamUrl` + recomputes `sameFormat` + re-applies
 *    auth + RE-RESOLVES the chain for the new model (a fallback may flip go↔zen,
 *    Anthropic-shape ↔ OpenAI-shape, responses ↔ gemini ↔ chat), by rebuilding the
 *    iteration plan via `buildSubscriptionIterationPlan`;
 *  - on a FALLBACK iteration the verbatim same-format relay re-serializes a fresh
 *    per-iteration body carrying the new model, matching the dispatcher's
 *    `req.anthropicBody.model = currentModel` rewrite; the first attempt still
 *    relays the original `rawBody` byte-for-byte.
 * Each iteration is wrapped so a THROWN network/relay error becomes a
 * fallback-eligible outcome (advance to the next model) instead of escaping to the
 * outer 502 handler; only an EXHAUSTED chain surfaces the LAST outcome (re-throw a
 * thrown last attempt → 502; relay a returned last attempt's Response).
 * claude / codex / gemini omit `nextFallback` → exactly one attempt (unchanged).
 */
export async function runPipelineWithSubscriptionRetry(
  anthropicBody: Record<string, unknown>,
  rawBody: string,
  initialPlan: AnthropicCallPlan,
  route: RouteContext,
  deps: ProviderProxyDeps,
  options: AnthropicByoOptions = {},
  /**
   * Translate-path content pre-pass (claude-api-transform-fidelity, review
   * C-M3): invoked per TRANSLATE iteration on a DEEP CLONE of that attempt's
   * body. Because the fallback loop recomputes `sameFormat` per model (a
   * fallback may flip Anthropic-shape ↔ OpenAI-shape), the pre-pass must
   * follow the per-ITERATION wire classification — prepping (or not) to the
   * INITIAL plan would either re-silently-drop documents on a translate flip,
   * or leak pre-pass mutations into a same-format iteration's bytes. The
   * clone guarantees the shared `anthropicBody` a same-format iteration
   * re-serializes is never mutated.
   */
  prepareTranslateBody?: (body: Record<string, unknown>) => Promise<void>,
): Promise<AnthropicRunResult> {
  initialPlan = { ...initialPlan, prepareTranslateBody };
  const profile = route.subscriptionProfile;
  const scenario = initialPlan.scenario;
  /**
   * The downstream client is gone (the ingress scope aborted). Its attempt threw
   * an AbortError, which `runSubscriptionAttemptOutcome` normalizes to a
   * `thrown` outcome — and a thrown outcome is fallback-ELIGIBLE. Left unguarded,
   * one hang-up would therefore march the whole fallback chain, issuing a fresh
   * upstream request per model for a response nobody will read: the exact
   * connection pressure this change exists to remove. It would also record those
   * aborts as model FAILURES on the circuit breaker, letting client behavior open
   * a breaker on a healthy upstream. So an aborted scope both stops the loop and
   * suppresses the breaker record.
   */
  const clientGone = (): boolean => options.signal?.aborted === true;

  // No fallback machinery (claude/codex/gemini, or a profile without a scenario):
  // exactly one attempt, byte-identical (verbatim `rawBody` on the same-format
  // path, the parsed `anthropicBody` on the transformer path). No breaker gating
  // and `recordModelOutcome` is unset on those profiles → a pure no-op record.
  if (!profile?.nextFallback || scenario === undefined) {
    const loneBody = anthropicBody;
    let loneOutcome = await runSubscriptionAttemptOutcome(loneBody, rawBody, initialPlan, options);
    if (!clientGone()) recordBreakerOutcome(profile, initialPlan.resolvedModel, outcomeStatus(loneOutcome));
    // Antigravity sandbox failover (design D5): when the switch is ON and the
    // PRIMARY endpoint failed retryably, retry the same plan once against the
    // sandbox host (URL swap only — same chain, same auth). Switch OFF ⇒ a
    // no-op and the original outcome surfaces unchanged.
    if (
      initialPlan.transformerProvider.name === 'antigravity' &&
      !clientGone() &&
      outcomeStatus(loneOutcome) !== null &&
      !is2xxStatus(outcomeStatus(loneOutcome))
    ) {
      const bodyText =
        loneOutcome.kind === 'result' ? await readBoundedBody(loneOutcome.result.response) : undefined;
      const failoverUrl = maybeAntigravityFailoverUrl(
        initialPlan.upstreamUrl,
        outcomeStatus(loneOutcome),
        bodyText,
      );
      if (failoverUrl) {
        console.warn(
          `[ProviderProxy:anthropic] antigravity endpoint failover -> ${failoverUrl} after ${outcomeStatus(loneOutcome)}`,
        );
        if (loneOutcome.kind === 'result') await cancelDiscardedResponse(loneOutcome.result.response);
        const failoverPlan = withUpstreamUrl(initialPlan, failoverUrl);
        loneOutcome = await runSubscriptionAttemptOutcome(loneBody, rawBody, failoverPlan, options);
        if (!clientGone()) {
          recordBreakerOutcome(profile, failoverPlan.resolvedModel, outcomeStatus(loneOutcome));
        }
      }
    }
    return settleOutcome(loneOutcome);
  }

  // D2 PRIMARY-GATING (opencodego): consult the breaker for the mapped primary
  // BEFORE attempt #1. When the primary's circuit is open, advance to the first
  // admitting `nextFallback` candidate WITHOUT an upstream round-trip on the open
  // primary; when EVERY candidate is open (all-open), FAIL OPEN and attempt the
  // primary anyway (never hard-block a request on breaker state alone). When no
  // circuit is open, `allowModel(primary)` is true → the first attempt is the
  // mapped primary, byte-identical to the pre-breaker path.
  const attempted: string[] = [];
  let plan = initialPlan;
  let firstRelayBody = rawBody;
  let firstBodyObj = anthropicBody;

  if (profile.allowModel && !profile.allowModel(initialPlan.resolvedModel)) {
    // Primary open: mark it attempted (skipped, chain index 0)
    // and pick the first admitting fallback as the real first attempt.
    attempted.push(initialPlan.configuredModel ?? initialPlan.resolvedModel);
    const firstAdmitting = profile.nextFallback(scenario, attempted, route.subscriptionConfig as never);
    const gatedPlan = firstAdmitting
      ? await buildSubscriptionIterationPlan(profile, route, deps, firstAdmitting.modelId, initialPlan.isStream, scenario, initialPlan.sessionKey, firstAdmitting)
      : null;
    if (firstAdmitting && gatedPlan) {
      console.warn(
        `[ProviderProxy:anthropic] subscription primary ${initialPlan.resolvedModel} circuit open -> first admitting fallback ${firstAdmitting.modelId}`,
      );
      plan = { ...gatedPlan, prepareTranslateBody };
      firstBodyObj = { ...anthropicBody, model: gatedPlan.resolvedModel };
      firstRelayBody = gatedPlan.sameFormat ? JSON.stringify(firstBodyObj) : rawBody;
    } else {
      // All circuits open (or the profile lost resolveUpstreamUrl): fail open —
      // attempt the original primary anyway. Drop it back off `attempted` so the
      // first real attempt records + (potentially) re-enters the loop normally.
      attempted.length = 0;
      console.warn(
        `[ProviderProxy:anthropic] subscription all opencodego circuits open -> fail open to primary ${initialPlan.resolvedModel}`,
      );
    }
  }

  // First real attempt (the mapped primary, the gated first-admitting fallback,
  // or the failed-open primary). Record its outcome to the breaker.
  let outcome = await runSubscriptionAttemptOutcome(firstBodyObj, firstRelayBody, plan, options);
  if (!clientGone()) recordBreakerOutcome(profile, plan.resolvedModel, outcomeStatus(outcome));
  const attemptedModel = plan.configuredModel ?? plan.resolvedModel;
  if (!attempted.includes(attemptedModel)) attempted.push(attemptedModel);

  while (attempted.length < MAX_FALLBACK_ATTEMPTS) {
    if (clientGone()) return settleOutcome(outcome);
    if (!isFallbackEligibleStatus(outcomeStatus(outcome))) return settleOutcome(outcome);

    const next = profile.nextFallback(scenario, attempted, route.subscriptionConfig as never);
    if (!next) return settleOutcome(outcome);

    const nextPlan = await buildSubscriptionIterationPlan(
      profile,
      route,
      deps,
      next.modelId,
      plan.isStream,
      scenario,
      initialPlan.sessionKey,
      next,
    );
    if (!nextPlan) return settleOutcome(outcome); // profile lost resolveUpstreamUrl — surface last.

    // The failing attempt's response is superseded by the fallback — release it
    // before the next attempt so an exhausting chain holds ONE upstream
    // connection at a time, not one per attempted model.
    if (outcome.kind === 'result') await cancelDiscardedResponse(outcome.result.response);

    const sinceLabel =
      outcome.kind === 'thrown' ? 'thrown error' : `status ${String(outcome.result.rawStatus)}`;
    console.warn(
      `[ProviderProxy:anthropic] subscription fallback ${plan.resolvedModel} -> ${next.modelId} after ${sinceLabel}`,
    );

    // FALLBACK iteration: build a per-iteration body carrying the new model (a
    // fresh copy — NOT a mutation of the shared `anthropicBody` across an await,
    // which would be a race-prone pattern). A TRANSLATE iteration gets a deep
    // clone + the content pre-pass (C-M3); a same-format iteration re-serializes
    // the ORIGINAL, unmutated content. The dispatcher's
    // `req.anthropicBody.model = currentModel` rewrite is mirrored on the copy.
    const fallbackBodyObj: Record<string, unknown> = { ...anthropicBody, model: nextPlan.resolvedModel };
    const fallbackRelayBody = nextPlan.sameFormat ? JSON.stringify(fallbackBodyObj) : rawBody;

    plan = { ...nextPlan, prepareTranslateBody };
    attempted.push(next.modelId);
    outcome = await runSubscriptionAttemptOutcome(fallbackBodyObj, fallbackRelayBody, plan, options);
    if (!clientGone()) recordBreakerOutcome(profile, plan.resolvedModel, outcomeStatus(outcome));
  }

  // Chain exhausted (cap reached): surface the LAST attempt's outcome.
  return settleOutcome(outcome);
}

/** Whether a status is a 2xx success. */
function is2xxStatus(status: number | null): boolean {
  return status !== null && status >= 200 && status < 300;
}

/**
 * A plan twin whose upstream URL is swapped (the antigravity sandbox failover):
 * `upstreamUrl` + a `resolveUrl` that prefers the swapped base. The plan object
 * is otherwise reused verbatim (same chain, auth, transformerProvider).
 */
function withUpstreamUrl(plan: AnthropicCallPlan, url: string): AnthropicCallPlan {
  return {
    ...plan,
    upstreamUrl: url,
    resolveUrl: (config) => {
      // The antigravity transformer emits an absolute daily-cloudcode-pa URL;
      // replace its ORIGIN with the failover base, keeping the method path.
      const resolved = plan.resolveUrl(config);
      if (typeof resolved === 'string' && resolved.includes('googleapis.com')) {
        try {
          const original = new URL(resolved);
          const target = new URL(url);
          return `${target.origin}${original.pathname}${original.search}`;
        } catch {
          return url;
        }
      }
      return resolved || url;
    },
  };
}

/** Core-local copy of the subscriptions `MAX_FALLBACK_ATTEMPTS` cap (core cannot
 *  import the `@omnicross/subscriptions` constant). Kept in sync with the
 *  dispatcher's `MAX_FALLBACK_ATTEMPTS_LOCAL`. */
const MAX_FALLBACK_ATTEMPTS = 3;
