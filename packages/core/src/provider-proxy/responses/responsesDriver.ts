import { resolveModelRedirect } from '@omnicross/contracts/canonical-models';
import type { LLMProvider } from '@omnicross/contracts/llm-config';

import { buildProviderApiUrl, resolveApiFormat } from '../../completion';
import type { AuthSource } from '../../pipeline/AuthSource';
import { executeProviderCall } from '../../pipeline/executeProviderCall';
import { LlmConfigProviderAuth } from '../../pipeline/LlmConfigProviderAuth';
import { resolveProviderChain, resolveRedirectedModelConfigs } from '../../pipeline/resolveProviderChain';
import { resolveSubscriptionChain } from '../../pipeline/resolveSubscriptionChain';
import { SubscriptionAuthSource, applyModelSelection } from '../../pipeline/SubscriptionAuthSource';
import type { AccountRouteActivityRecord } from '../../pipeline/AccountRouteActivity';
import { fetchUpstream, type AccountRouteActivityContext } from '../../pipeline/upstreamFetch';
import { getAntigravityProjectResolver } from '../../auth/GeminiCodeAssistProjectResolver';
import { fetchWithAntigravityFailover } from '../../transformer/transformers/antigravityFailover';
import { getGeminiCodeAssistResolver } from '../../ports/gemini-code-assist-resolver';
import type {
  LLMProvider as TransformerLLMProvider,
  RequestConfig,
  ResolvedTransformerChain,
} from '../../transformer';
import { OpenAIOperationError } from '../../openai-operation';
import {
  codexAcceptHeader,
  ensureCodexSessionIdHeader,
  extractCodexClientHeaders,
  fillMissingCodexCliIdentity,
} from '../identity/codexCliHeaders';
import { fillMissingHeaders } from '../identity/headerMerge';
import { extractOpenCodeSessionHeader } from '../identity/openCodeGoHeaders';
import type { SessionKeySource, SessionRequestHeaders } from '../matchText';
import type { ProviderProxyDeps, RouteContext } from '../types';
import {
  subscriptionModelDefaults,
  withSubscriptionDefaults,
  type SubscriptionModelDefaults,
} from '../ingress/anthropicSubscriptionPlan';
import {
  armNativeDsmlSalvage,
  salvageNativeResponsesJson,
  wrapNativeResponsesSse,
} from './nativeResponsesDsml';
import {
  ensureCodexSearchReplayTools,
  sanitizeCodexResponsesRequest,
  sanitizeResponsesRequest,
  stripUnencryptedResponsesReasoning,
} from './responsesInputSanitizer';
import {
  buildByoRouteActivityMeta,
  type ByoRouteActivityMeta,
  getResponsesEndpointTransformer,
  getSharedExecutor,
  providerForWire,
  resolvePoolBoundKey,
} from '../ingress/providerProxyShared';
import {
  downgradeJsonSchemaBody,
  isJsonSchemaUnsupported,
  isResponseFormatRejection,
  markJsonSchemaUnsupported,
} from '../../transformer/transformers/utils/structuredOutput';
import {
  isReasoningContentForbidden,
  isReasoningReplayRejection,
  markReasoningReplayRequired,
  reasoningReplayKey,
  stripReasoningReplay,
} from '../../transformer/transformers/utils/reasoningReplay';
import { markCodexUsageLimitExhaustion } from '../ingress/codexUsageLimitDetection';

import type { ResponsesAffinityEntry, ResponsesCredentialIdentity } from './responsesAffinity';
import { previousResponseNotFound } from './responsesAffinity';
import { throwIfResponsesAborted } from './responsesAbort';
import {
  classifyResponsesProfile,
  type ReducedResponsesCapabilities,
  resolveReducedResponsesCapabilities,
  type ResponsesProfile,
  validateReducedResponsesRequest,
  unsupportedResponsesCapability,
} from './responsesProfile';
import { deriveCodexSearchUrl, deriveResponsesCompactUrl } from './responsesUrl';

export type ResponsesOperationKind = 'create' | 'compact';
type NativeOperationKind = ResponsesOperationKind | 'search';

export interface ResolvedResponsesRouteProfile {
  readonly profile: ResponsesProfile;
  readonly capabilities: ReducedResponsesCapabilities;
  readonly provider?: LLMProvider;
  readonly upstreamUrl?: string;
  readonly providerIdentity: string;
  readonly modelDefaults?: SubscriptionModelDefaults;
}

export interface ResponsesCallPlan {
  readonly profile: ResponsesProfile;
  readonly auth: AuthSource;
  readonly sessionKey?: string;
  readonly sessionSource?: SessionKeySource;
  readonly preferredAccountId?: string;
  readonly preferredAccountGroup?: string;
  readonly boundAccountFallbackPolicy?: RouteContext['boundAccountFallbackPolicy'];
  /** The client's ORIGINAL requested model (pre route mapping) — matched
   *  against the selected account's own `modelMappings` override. */
  readonly requestedModel?: string;
  readonly chain: ResolvedTransformerChain;
  readonly transformerProvider: TransformerLLMProvider;
  readonly resolvedModel: string;
  readonly isStream: boolean;
  readonly resolveUrl: (config: RequestConfig) => string;
  readonly upstreamUrl: string;
  readonly proxyProviderId: string;
  readonly providerIdentity: string;
  readonly callerClientHeaders?: Record<string, string>;
  /** The caller's `x-opencode-session` value (opencodego-egress-identity) —
   *  forwarded verbatim to opencode.ai; absent ⇒ the plan's `sessionKey` stands
   *  in. Set on opencodego subscription plans AND BYO provider rows pointing at
   *  opencode.ai (the same host gate, applied via `LlmConfigProviderAuth`). */
  readonly callerOpenCodeSession?: string;
  readonly statefulContinuation: boolean;
  readonly credential: ResponsesCredentialIdentity;
  readonly resolveCredential?: () => ResponsesCredentialIdentity;
  /** BYO-only: route-activity metadata (provider row id + live key-id resolver). */
  readonly byoActivity?: ByoRouteActivityMeta;
  /** BYO-only: the internal route session id — the activity fallback session key
   *  (the same id the ApiKeyPool binds) when no content session key exists. */
  readonly byoSessionId?: string | null;
  /**
   * PER-REQUEST diagnostics: the upstream's own error body on a 4xx/5xx, so the
   * caller's request-log line can carry it. Sourced from the per-request
   * `ProviderProxyDeps.upstreamErrorSink`; absent on paths without a request log.
   */
  readonly onUpstreamError?: ((info: { status: number; body: string }) => void) | null;
  readonly modelDefaults?: SubscriptionModelDefaults;
  readonly capabilities?: ReducedResponsesCapabilities;
  readonly resolveModelUrl?: (model: string) => string | undefined;
  readonly rebuildForModel?: (model: string) => Promise<ResponsesCallPlan>;
}

export interface ResponsesPipelineResult {
  readonly response: Response;
  readonly rawStatus: number | null;
  readonly accountId: string | undefined;
  readonly actualModel?: string;
  readonly activityRecordId: string | undefined;
  readonly credential: ResponsesCredentialIdentity;
}

export async function resolveResponsesRouteProfile(
  route: RouteContext,
  deps: ProviderProxyDeps,
  resolvedModel: string,
): Promise<ResolvedResponsesRouteProfile> {
  resolvedModel = resolveModelRedirect(resolvedModel);
  if (route.authMode === 'byo') {
    const providerId = route.providerId;
    if (!providerId) {
      throw new OpenAIOperationError({ status: 502, code: 'provider_configuration_error', message: 'BYO route is missing a provider' });
    }
    const storedProvider = await deps.llmConfig.getProvider(providerId);
    if (!storedProvider) {
      throw new OpenAIOperationError({ status: 502, code: 'provider_configuration_error', message: 'Configured provider was not found' });
    }
    // MULTI-FORMAT FAN-OUT — OFFICIAL ROWS ONLY: an openai-response variant on
    // an official row classifies as NATIVE and relays verbatim to that base.
    // A THIRD-PARTY row (commandcode &c.) advertises Responses compatibility
    // but rejects OpenAI-exclusive tool types (namespace / web_search) and
    // extension fields that a verbatim relay forwards untouched — observed in
    // production as upstream 400 invalid_request_error on every codex turn.
    // Non-official rows therefore keep their PRIMARY wire and take the REDUCED
    // path: the translation chain degrades hosted tools (responsesProfile #63)
    // and the URL + chain stay consistent (both derive from the stored row).
    const official = storedProvider.isOfficial === true;
    const provider = official
      ? providerForWire(storedProvider, 'openai-response')
      : storedProvider;
    const declaration = { authMode: 'byo', providerApiFormat: resolveApiFormat(provider) } as const;
    return {
      profile: classifyResponsesProfile(declaration),
      capabilities: resolveReducedResponsesCapabilities(declaration),
      provider,
      providerIdentity: `byo:${providerId}`,
    };
  }

  const subscriptionProfile = route.subscriptionProfile;
  if (!subscriptionProfile) {
    throw new OpenAIOperationError({ status: 502, code: 'provider_configuration_error', message: 'Subscription route is missing its profile' });
  }
  const upstreamUrl = subscriptionProfile.resolveUpstreamUrl?.(resolvedModel, route.subscriptionConfig as never);
  if (!upstreamUrl) {
    throw new OpenAIOperationError({ status: 502, code: 'provider_configuration_error', message: 'Subscription profile is missing its Responses URL' });
  }
  const providerId = subscriptionProfile.authStrategy.providerId;
  const declaration = {
    authMode: 'subscription',
    subscriptionProviderId: providerId,
    subscriptionTransformerNames: subscriptionProfile.chatBridgeTransformerNames?.(resolvedModel, route.subscriptionConfig)
      ?? subscriptionProfile.resolveProviderTransformerNames?.(resolvedModel, route.subscriptionConfig)
      ?? subscriptionProfile.providerTransformerNames,
    upstreamUrl,
  } as const;
  return {
    profile: classifyResponsesProfile(declaration),
    capabilities: resolveReducedResponsesCapabilities(declaration),
    upstreamUrl,
    providerIdentity: `subscription:${providerId}`,
  };
}

export async function buildResponsesCallPlan(
  route: RouteContext,
  deps: ProviderProxyDeps,
  resolved: ResolvedResponsesRouteProfile,
  resolvedModel: string,
  isStream: boolean,
  sessionKey: string,
  sessionSource: SessionKeySource,
  requestHeaders: SessionRequestHeaders,
  affinity?: ResponsesAffinityEntry,
): Promise<ResponsesCallPlan> {
  if (route.authMode === 'byo') {
    return buildByoPlan(
      route,
      deps,
      resolved,
      resolvedModel,
      isStream,
      sessionKey,
      sessionSource,
      affinity,
      // opencodego-egress-identity (BYO half): the caller's own session id,
      // forwarded verbatim when the provider row points at opencode.ai.
      extractOpenCodeSessionHeader(requestHeaders),
    );
  }
  return buildSubscriptionPlan(
    route,
    deps,
    resolved,
    resolvedModel,
    isStream,
    sessionKey,
    sessionSource,
    requestHeaders,
    affinity,
  );
}

async function buildByoPlan(
  route: RouteContext,
  deps: ProviderProxyDeps,
  resolved: ResolvedResponsesRouteProfile,
  resolvedModel: string,
  isStream: boolean,
  sessionKey: string,
  sessionSource: SessionKeySource,
  affinity?: ResponsesAffinityEntry,
  callerOpenCodeSession?: string,
): Promise<ResponsesCallPlan> {
  const providerId = route.providerId!;
  const provider = resolved.provider!;
  const affinityKeyId = affinity?.credential.kind === 'byo-key' ? affinity.credential.id : undefined;
  const preferredKeyId = affinityKeyId ?? route.preferredKeyId;
  const apiKey = await resolvePoolBoundKey(
    deps,
    providerId,
    provider,
    route.sessionId,
    preferredKeyId,
    affinity ? 'strict' : route.boundKeyFallbackPolicy,
  );
  if (!apiKey) {
    if (affinity) throw previousResponseNotFound();
    throw new OpenAIOperationError({ status: 502, code: 'provider_configuration_error', message: 'Provider credential is unavailable' });
  }

  const selectedKeyId = preferredKeyId ?? (
    route.sessionId && typeof deps.apiKeyPool?.getKeyIdForSession === 'function'
      ? deps.apiKeyPool.getKeyIdForSession(providerId, route.sessionId) ?? undefined
      : undefined
  );
  const credential: ResponsesCredentialIdentity = selectedKeyId
    ? { kind: 'byo-key', id: selectedKeyId }
    : { kind: 'provider-key', id: providerId };
  const auth = affinityKeyId
    ? new LlmConfigProviderAuth({ provider, apiKey, apiKeyPool: null, providerId, sessionId: route.sessionId })
    : route.auth ?? new LlmConfigProviderAuth({
        provider,
        apiKey,
        apiKeyPool: deps.apiKeyPool ?? null,
        providerId,
        sessionId: route.sessionId,
      });
  const chain = resolved.profile === 'native'
    ? { providerTransformers: [], modelTransformers: [] }
    : (await resolveProviderChain(deps.llmConfig, providerId, resolvedModel)).chain;
  const configuredModel = resolvedModel;
  resolvedModel = resolveModelRedirect(resolvedModel);
  const transformerProvider: TransformerLLMProvider = {
    name: provider.name,
    baseUrl: provider.api_base_url,
    apiKey,
    models: provider.models || [],
    modelConfigs: resolveRedirectedModelConfigs(provider.modelConfigs, configuredModel),
  };
  const upstreamUrl = buildProviderApiUrl(provider, { model: resolvedModel, stream: isStream });
  return {
    profile: resolved.profile,
    auth,
    chain,
    transformerProvider,
    resolvedModel,
    isStream,
    resolveUrl: (config) => (config.url instanceof URL ? config.url.toString() : upstreamUrl),
    upstreamUrl,
    proxyProviderId: 'byo',
    providerIdentity: resolved.providerIdentity,
    statefulContinuation: !!affinity,
    credential,
    resolveCredential: () => {
      const keyId = route.sessionId && typeof deps.apiKeyPool?.getKeyIdForSession === 'function'
        ? deps.apiKeyPool.getKeyIdForSession(providerId, route.sessionId)
        : null;
      return keyId ? { kind: 'byo-key', id: keyId } : credential;
    },
    byoActivity: buildByoRouteActivityMeta(deps, providerId, route.sessionId),
    byoSessionId: route.sessionId ?? null,
    onUpstreamError: route.upstreamErrorSink ?? null,
    callerOpenCodeSession,
    sessionKey,
    sessionSource,
  };
}

async function buildSubscriptionPlan(
  route: RouteContext,
  deps: ProviderProxyDeps,
  resolved: ResolvedResponsesRouteProfile,
  resolvedModel: string,
  isStream: boolean,
  sessionKey: string,
  sessionSource: SessionKeySource,
  requestHeaders: SessionRequestHeaders,
  affinity?: ResponsesAffinityEntry,
): Promise<ResponsesCallPlan> {
  const modelDefaults = resolved.modelDefaults ?? subscriptionModelDefaults(route.subscriptionConfig, resolvedModel);
  resolvedModel = resolveModelRedirect(resolvedModel);
  const profile = route.subscriptionProfile!;
  const upstreamUrl = resolved.upstreamUrl!;
  const affinityAccountId = affinity?.credential.kind === 'subscription-account'
    ? affinity.credential.id
    : undefined;
  const auth = route.auth ?? new SubscriptionAuthSource(profile);
  const chain = resolved.profile === 'native'
    ? { providerTransformers: [], modelTransformers: [] }
    : resolveSubscriptionChain(
        profile,
        deps.llmConfig.getTransformerService(),
        getResponsesEndpointTransformer(),
        profile.chatBridgeTransformerNames?.(resolvedModel, route.subscriptionConfig)
          ?? profile.resolveProviderTransformerNames?.(resolvedModel, route.subscriptionConfig),
      );
  const transformerProvider: TransformerLLMProvider = {
    name: profile.authStrategy.providerId,
    baseUrl: upstreamUrl,
    apiKey: '',
    models: [resolvedModel],
    responsesDialect: profile.authStrategy.providerId === 'codex' ? 'codex' : undefined,
  };
  return {
    profile: resolved.profile,
    auth,
    sessionKey,
    sessionSource,
    preferredAccountId: affinityAccountId ?? route.preferredAccountId,
    preferredAccountGroup: affinity ? undefined : route.preferredAccountGroup,
    boundAccountFallbackPolicy: affinity ? 'strict' : route.boundAccountFallbackPolicy,
    requestedModel: route.requestedModel,
    chain,
    transformerProvider,
    resolvedModel,
    isStream,
    resolveUrl: (config) => profile.authStrategy.providerId === 'antigravity'
      ? config.url instanceof URL ? config.url.toString()
        : typeof config.url === 'string' ? config.url : upstreamUrl
      : upstreamUrl,
    upstreamUrl,
    proxyProviderId: profile.authStrategy.providerId,
    providerIdentity: resolved.providerIdentity,
    onUpstreamError: route.upstreamErrorSink ?? null,
    callerClientHeaders: profile.authStrategy.providerId === 'codex'
      ? extractCodexClientHeaders(requestHeaders)
      : undefined,
    // opencodego-egress-identity: the caller's own session id, forwarded
    // verbatim to opencode.ai (the codex callerClientHeaders precedent).
    callerOpenCodeSession: profile.authStrategy.providerId === 'opencodego'
      ? extractOpenCodeSessionHeader(requestHeaders)
      : undefined,
    statefulContinuation: !!affinity,
    credential: affinityAccountId
      ? { kind: 'subscription-account', id: affinityAccountId }
      : { kind: 'subscription-account', id: 'pending-selection' },
    modelDefaults,
    capabilities: resolved.capabilities,
    resolveModelUrl: (model) => profile.resolveUpstreamUrl?.(model, route.subscriptionConfig as never),
    rebuildForModel: async (model) => buildSubscriptionPlan(
      { ...route, auth }, deps, await resolveResponsesRouteProfile(route, deps, model),
      model, isStream, sessionKey, sessionSource, requestHeaders, affinity,
    ),
  };
}


export async function executeResponsesUpstream(
  body: Record<string, unknown>,
  plan: ResponsesCallPlan,
  operation: NativeOperationKind,
  signal: AbortSignal,
  rawBody?: string,
): Promise<ResponsesPipelineResult> {
  if (operation === 'search' && plan.profile !== 'native') {
    throw new OpenAIOperationError({
      status: 400,
      code: 'unsupported_capability',
      message: 'Native Codex search requires a native Responses upstream',
    });
  }
  // SINGLE EGRESS REPAIR — the one place every Responses call passes through,
  // whatever produced it (a live client, the native DSML salvage, or a session
  // rollout recorded by an older build). Two upstreams were measured with
  // DIFFERENT strictness, so each gets only the repair it actually needs —
  // rewriting a body an upstream accepts is a gratuitous byte change, and a
  // byte change is a prompt-cache miss (measured: an unrepaired turn keeps
  // 97.5% of its prefix cached, so the repairs stay tail-local and
  // deterministic):
  //
  // - Command Code & co. (third party): refuse a message/reasoning item inside
  //   a tool block → `sanitizeResponsesRequest` moves it out.
  // - ChatGPT's codex backend: tolerates that layout but needs encrypted
  //   reasoning for stateless replay and `rs_`/`msg_` prefixed item ids
  //   → `sanitizeCodexResponsesRequest`.
  //
  // See `responsesInputSanitizer` for the measured rules. Search bodies carry
  // opaque history for the upstream's own search route, so they stay verbatim.
  if (operation !== 'search') {
    if (plan.proxyProviderId === 'codex') {
      sanitizeCodexResponsesRequest(body);
      if (operation === 'create') ensureCodexSearchReplayTools(body);
    } else {
      if (plan.profile === 'native' && (body.store === false || operation === 'compact')) {
        stripUnencryptedResponsesReasoning(body);
      }
      sanitizeResponsesRequest(body);
    }
  }

  const originalBody = rawBody === undefined ? undefined
    : { text: rawBody, model: (JSON.parse(rawBody) as Record<string, unknown>).model };
  const run = async (): Promise<ResponsesPipelineResult> => {
    const attemptBody = { ...body };
    const selected = await applyPlanAuth(attemptBody, plan, operation);
    const attemptPlan = selected.plan;
    if (attemptPlan.profile !== 'native') {
      if (operation !== 'create') throw unsupportedResponsesCapability('$', 'requires a native Responses provider');
      if (attemptPlan.capabilities) validateReducedResponsesRequest(attemptBody, attemptPlan.capabilities);
    }
    return attemptPlan.profile === 'native'
      ? runNative(attemptBody, attemptPlan, operation, signal, selected, originalBody)
      : runReduced(attemptBody, attemptPlan, signal, selected);
  };
  let result = await run();
  throwIfResponsesAborted(signal);

  if (!plan.statefulContinuation) {
    if (plan.proxyProviderId === 'byo') {
      const outcome = await plan.auth.onResult?.(result.rawStatus);
      if (outcome?.rebound) {
        await result.response.body?.cancel().catch(() => undefined);
        throwIfResponsesAborted(signal);
        result = await run();
      }
    } else if (result.rawStatus === 401) {
      const refreshed = await plan.auth.onUnauthorized?.(plan.sessionKey);
      if (refreshed) {
        await result.response.body?.cancel().catch(() => undefined);
        throwIfResponsesAborted(signal);
        result = await run();
      }
    }
    result = await retryAroundCodexUsageLimit(body, plan, result, run, signal);
  }
  return result;
}

/**
 * Route-activity context for one Responses fetch attempt — an account row for
 * subscription plans, a provider-key row for BYO. The BYO branch resolves the
 * key id LIVE (per attempt), so an ApiKeyPool rebind retry attributes the
 * second attempt to the rotated key. The session key prefers the content-
 * derived key (same derivation the subscription rows use) and falls back to the
 * route's internal session id — the same id the pool binds, so key rotation
 * still surfaces as `switched`.
 */
function buildResponsesRouteActivity(
  plan: ResponsesCallPlan,
  accountId: string | undefined,
  actualModel: string,
  onRecorded: (record: AccountRouteActivityRecord) => void,
  operation: NativeOperationKind = 'create',
): AccountRouteActivityContext {
  if (plan.proxyProviderId === 'byo') {
    const contentKey = plan.sessionKey?.trim() || undefined;
    const routeSessionId = plan.byoSessionId || undefined;
    return {
      providerId: plan.byoActivity?.providerId ?? plan.providerIdentity,
      credentialKind: 'provider-key',
      keyId: plan.byoActivity?.resolveKeyId(),
      endpoint: operation === 'search' ? 'search' : 'responses',
      sessionKey: contentKey ?? routeSessionId,
      sessionSource: contentKey ? plan.sessionSource ?? 'none' : routeSessionId ? 'route-session-id' : 'none',
      model: actualModel,
      onRecorded,
    };
  }
  return {
    providerId: plan.proxyProviderId,
    credentialKind: 'subscription-account',
    accountId,
    endpoint: operation === 'search' ? 'search' : 'responses',
    sessionKey: plan.sessionKey,
    sessionSource: plan.sessionSource ?? 'none',
    model: actualModel,
    onRecorded,
  };
}

interface SelectedResponsesAttempt {
  headers: Record<string, string>;
  accountId: string | undefined;
  actualModel: string;
  plan: ResponsesCallPlan;
}

async function applyPlanAuth(
  body: Record<string, unknown>,
  plan: ResponsesCallPlan,
  operation: NativeOperationKind = 'create',
): Promise<SelectedResponsesAttempt> {
  const selected = await applyModelSelection(plan.auth, {
    upstreamUrl: operation === 'search' ? deriveCodexSearchUrl(plan.upstreamUrl) : plan.upstreamUrl,
    model: plan.resolvedModel,
    sessionKey: plan.sessionKey,
    callerOpenCodeSession: plan.callerOpenCodeSession,
    preferredAccountId: plan.preferredAccountId,
    preferredAccountGroup: plan.preferredAccountGroup,
    boundAccountFallbackPolicy: plan.boundAccountFallbackPolicy,
    requestedModel: plan.requestedModel,
  }, plan.resolveModelUrl);
  const { headers, accountId, model: actualModel } = selected;
  if ((actualModel !== plan.resolvedModel || selected.configuredModel !== plan.resolvedModel) && plan.rebuildForModel) {
    plan = await plan.rebuildForModel(selected.configuredModel);
  }
  Object.assign(body, withSubscriptionDefaults(body, actualModel, plan.modelDefaults, 'max_output_tokens'));
  const bearer = (headers.Authorization ?? headers.authorization ?? '').replace(/^Bearer\s+/i, '').trim();
  if (plan.proxyProviderId === 'antigravity') {
    plan.transformerProvider.geminiProject = bearer
      ? await getAntigravityProjectResolver().resolveProject(bearer) : undefined;
  } else if (plan.proxyProviderId === 'gemini') {
    plan.transformerProvider.geminiProject = bearer
      ? await getGeminiCodeAssistResolver()?.resolveProject(bearer) : undefined;
  }
  // The ChatGPT Codex backend (2026-09) rejects any /codex/responses call whose
  // body lacks `store: false` — 400 `{"detail":"Store must be set to false"}` —
  // and one whose body asks `stream: false` — 400 `{"detail":"Stream must be set
  // to true"}`. The relay forces BOTH (idempotent for a compliant codex CLI
  // caller: `disable_response_storage` sends store:false and the CLI always
  // streams). A NON-streaming client is served by the ingress collapsing the
  // forced SSE back into the single `response` JSON it expects. Scoped to the
  // codex SUBSCRIPTION relay: a BYO OpenAI-compatible endpoint keeps the
  // caller's body verbatim (its backend may legitimately allow both).
  if (plan.proxyProviderId === 'codex' && operation !== 'search') {
    body.store = false;
    if (!plan.isStream) body.stream = true;
  }
  return { headers, accountId, actualModel, plan };
}

function decorateCodexHeaders(
  headers: Record<string, string>,
  plan: ResponsesCallPlan,
  body: Record<string, unknown>,
  operation: NativeOperationKind = 'create',
): void {
  if (operation === 'search') {
    fillMissingHeaders(headers, plan.callerClientHeaders ?? {});
    fillMissingHeaders(headers, { accept: codexAcceptHeader(false) });
    if (plan.proxyProviderId === 'codex') {
      if (typeof body.id === 'string' && body.id.trim()) {
        fillMissingHeaders(headers, { 'session-id': body.id });
      }
      fillMissingCodexCliIdentity(headers);
    }
    return;
  }
  if (plan.proxyProviderId !== 'codex') return;
  fillMissingHeaders(headers, plan.callerClientHeaders ?? {});
  // Accept follows the EFFECTIVE stream flag — the codex upstream ALWAYS
  // streams (the caller's own stream, or the forced one for a non-stream
  // client), so accept is always the SSE variant on this branch.
  fillMissingHeaders(headers, { accept: codexAcceptHeader(true) });
  // Cache affinity on the HEADER (ChatGPT's authoritative signal, codex
  // #44862): a caller that brought no `session-id` gets the request's
  // `prompt_cache_key` mirrored into the header so body and header agree.
  // After the caller merge above, so a forwarded caller value wins.
  ensureCodexSessionIdHeader(headers, body);
  // Identity LAST, after the caller's own markers merged: a real Codex CLI
  // keeps its own (user-agent, version) and gets only the originator marker —
  // never a fabricated `version` under its UA (see fillMissingCodexCliIdentity).
  fillMissingCodexCliIdentity(headers);
}

async function runNative(
  body: Record<string, unknown>,
  plan: ResponsesCallPlan,
  operation: NativeOperationKind,
  signal: AbortSignal,
  selected: SelectedResponsesAttempt,
  originalBody?: { text: string; model: unknown },
): Promise<ResponsesPipelineResult> {
  throwIfResponsesAborted(signal);
  const { headers, accountId, actualModel } = selected;
  fillMissingHeaders(headers, { 'content-type': 'application/json' });
  decorateCodexHeaders(headers, plan, body, operation);
  const url = operation === 'search'
    ? deriveCodexSearchUrl(plan.upstreamUrl)
    : operation === 'compact' ? deriveResponsesCompactUrl(plan.upstreamUrl) : plan.upstreamUrl;
  // Search bodies contain opaque history and forward-compatible commands.
  // Preserve their original bytes unless this route/account maps the model.
  const wireBody = operation === 'search' && originalBody && originalBody.model === body.model
    ? originalBody.text
    : JSON.stringify(body);
  let activityRecordId: string | undefined;
  const response = await fetchUpstream(
    url,
    { method: 'POST', headers, body: wireBody, signal },
    {
      providerId: plan.proxyProviderId,
      accountId,
      onUpstreamError: plan.onUpstreamError ?? undefined,
      routeActivity: buildResponsesRouteActivity(plan, accountId, actualModel, (record) => {
        activityRecordId = record.id;
      }, operation),
    },
  );
  return {
    response: await wrapNativeDsml(response, body),
    rawStatus: response.status,
    accountId,
    actualModel,
    activityRecordId,
    credential: accountId
      ? { kind: 'subscription-account', id: accountId }
      : plan.resolveCredential?.() ?? plan.credential,
  };
}

/**
 * Apply the DeepSeek DSML salvage to a NATIVE relay response — see
 * `nativeResponsesDsml`. A no-op (same Response object back) for every model
 * the salvage is not armed for, so the relay stays byte-for-byte except on the
 * exact DeepSeek-family routes that leak their tool calls as markup.
 */
async function wrapNativeDsml(
  response: Response,
  body: Record<string, unknown>,
): Promise<Response> {
  const declarations = armNativeDsmlSalvage(body);
  if (!declarations) return response;

  const contentType = response.headers.get('content-type') ?? '';
  if (contentType.includes('text/event-stream') && response.body) {
    return new Response(wrapNativeResponsesSse(response.body, declarations), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  if (contentType.includes('application/json')) {
    // Buffered rewrite: only non-streaming clients land here, and they get the
    // whole answer in one JSON body anyway.
    const text = await response.text();
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return new Response(text, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    if (data && typeof data === 'object') {
      salvageNativeResponsesJson(data as Record<string, unknown>, declarations);
    }
    return new Response(JSON.stringify(data), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }
  return response;
}

async function runReduced(
  body: Record<string, unknown>,
  plan: ResponsesCallPlan,
  signal: AbortSignal,
  selected: SelectedResponsesAttempt,
): Promise<ResponsesPipelineResult> {
  throwIfResponsesAborted(signal);
  const { headers: authHeaders, accountId, actualModel } = selected;
  let rawStatus: number | null = null;
  let activityRecordId: string | undefined;
  const { response } = await executeProviderCall({
    executor: getSharedExecutor(),
    request: body,
    provider: plan.transformerProvider,
    chain: plan.chain,
    endpointTransformer: getResponsesEndpointTransformer(),
    resolveUrl: plan.resolveUrl,
    buildHeaders: (config) => {
      const headers = { ...authHeaders };
      if (config.headers) {
        for (const [key, value] of Object.entries(config.headers as Record<string, string | undefined>)) {
          if (value !== undefined && !(key in headers)) headers[key] = value;
        }
      }
      decorateCodexHeaders(headers, plan, body);
      return headers;
    },
    fetchFn: async (url, headers, requestBody) => {
      // STRUCTURED-OUTPUT FALLBACK: a provider that rejects
      // `response_format.type = 'json_schema'` (DeepSeek: 400 "This
      // response_format type is unavailable now") would otherwise kill the
      // whole turn — codex's structured requests (`exec --output-schema`, TUI
      // recap, guardian review) all carry one. The chat body is rewritten to
      // `json_object` with the schema folded into a system instruction, and
      // the exchange retried ONCE; the provider+model is remembered so later
      // turns skip the doomed first attempt. Known json_object-only providers
      // are downgraded by the chat encoder before this point, so this path
      // only pays a round trip for an upstream nobody has classified yet.
      const wireBody = requestBody as Record<string, unknown>;
      const formatKey = `${plan.providerIdentity}|${actualModel}`;
      if (isJsonSchemaUnsupported(formatKey)) downgradeJsonSchemaBody(wireBody);
      const send = (target: string) => fetchUpstream(
        target,
        { method: 'POST', headers, body: JSON.stringify(wireBody), signal },
        {
          providerId: plan.proxyProviderId,
          accountId,
          onUpstreamError: plan.onUpstreamError ?? undefined,
          routeActivity: buildResponsesRouteActivity(plan, accountId, actualModel, (record) => {
            activityRecordId = record.id;
          }),
        },
      );
      const attempt = () => plan.proxyProviderId === 'antigravity'
        ? fetchWithAntigravityFailover(url, send, signal)
        : send(url);
      let upstream = await attempt();
      if (upstream.status === 400) {
        // Read the rejection from a CLONE so the original body still reaches
        // the client if the fallback does not apply.
        const errorText = await upstream.clone().text().catch(() => '');
        // REASONING-REPLAY LEARNING: DeepSeek v4 thinking mode 400s with "The
        // `reasoning_content` in the thinking mode must be passed back to the
        // API." The chat encoder replays it proactively for classified
        // providers; for an unclassified one, remember the endpoint so the
        // NEXT request injects (the reasoning text rides the ingress
        // transformer context and is out of reach here, so — unlike the
        // json_schema fallback below — this cannot rewrite-and-retry in
        // place).
        if (isReasoningReplayRejection(upstream.status, errorText)) {
          markReasoningReplayRequired(reasoningReplayKey(plan.transformerProvider, actualModel));
        }
        // REASONING-REPLAY STRIP: the mirror rejection — an upstream that
        // FORBIDS `reasoning_content` in input (e.g. a legacy R1 upstream).
        // A mis-classified or provider-key-poisoned route (the learned key is
        // endpoint-scoped, not model-scoped) would otherwise hard-fail every
        // turn; strip the field and retry ONCE.
        if (
          isReasoningContentForbidden(upstream.status, errorText) &&
          stripReasoningReplay(wireBody)
        ) {
          await upstream.body?.cancel().catch(() => undefined);
          throwIfResponsesAborted(signal);
          upstream = await attempt();
        } else if (
          isResponseFormatRejection(upstream.status, errorText) &&
          downgradeJsonSchemaBody(wireBody)
        ) {
          markJsonSchemaUnsupported(formatKey);
          await upstream.body?.cancel().catch(() => undefined);
          throwIfResponsesAborted(signal);
          upstream = await attempt();
        }
      }
      rawStatus = upstream.status;
      return upstream;
    },
    runResponseChain: true,
    preserveEndpointRequestForResponseChain: true,
  });
  return {
    response,
    rawStatus,
    accountId,
    actualModel,
    activityRecordId,
    credential: accountId
      ? { kind: 'subscription-account', id: accountId }
      : plan.resolveCredential?.() ?? plan.credential,
  };
}

const MAX_QUOTA_RETRIES = 3;

interface ResponsesQuotaRetryResult {
  readonly response: Response;
  readonly rawStatus: number | null;
  readonly accountId: string | undefined;
}

/**
 * Retry a Codex subscription quota wall against another schedulable account.
 * Exported with an injectable attempt runner for the ingress compatibility
 * tests; production supplies the shared driver's current operation attempt.
 */
export async function retryAroundCodexUsageLimit<T extends ResponsesQuotaRetryResult>(
  body: Record<string, unknown>,
  plan: ResponsesCallPlan,
  first: T,
  runAttempt: (body: Record<string, unknown>, plan: ResponsesCallPlan) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (plan.proxyProviderId !== 'codex' || !first.accountId || first.rawStatus !== 429) return first;
  let current = first;
  for (let attempt = 0; attempt < MAX_QUOTA_RETRIES; attempt++) {
    if (signal) throwIfResponsesAborted(signal);
    const errorBody = await current.response.text().catch(() => '');
    markCodexUsageLimitExhaustion(current.accountId!, errorBody);
    const next = await runAttempt(body, plan);
    if (next.rawStatus !== 429 || !next.accountId) return next;
    current = next;
  }
  return current;
}
