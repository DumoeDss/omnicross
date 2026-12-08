/**
 * outboundApiRouter — the per-request pipeline for the outbound API server
 * (`outbound-api-server`, design D1/D2).
 *
 * For every inbound request:
 *   1. AUTH — extract the external named API key (`Authorization: Bearer <key>`
 *      / `x-api-key` / `x-goog-api-key`) and verify it (→ 401 on miss / disabled
 *      / revoked). API-key auth is enforced on EVERY request incl. loopback.
 *   2. RATE LIMIT — per-key sliding window (→ 429 + `Retry-After`).
 *   3. ENDPOINT SELECT — match method+path to one of the four endpoints (→ 404).
 *   4. ROLE + ROUTE — read the body, detect the role, resolve a `RouteContext`
 *      from that endpoint's live config (→ 503 on a routing error).
 *   5. DISPATCH — mint the route on the SHARED `ProviderProxyRouteMap`
 *      (`addRoute → token`), shim the forwarded request's auth header to the
 *      route token, and delegate to the existing `routeRequest()` so the four
 *      ingress parsers + transformer are reused. `removeRoute(token)` in a
 *      `finally`. Streaming is preserved (no buffering).
 *
 * @module outbound-api/outboundApiRouter
 */

import type http from 'node:http';
import { Readable } from 'node:stream';

import { resolveModelCapabilities } from '@omnicross/contracts/canonical-models';
import type { LLMProvider } from '@omnicross/contracts/llm-config';
import { SUBSCRIPTION_MODEL_CATALOG } from '@omnicross/contracts/subscription-model-catalog';
import type { VoucherConfig } from '@omnicross/contracts/voucher-types';

import { serializeError } from '@omnicross/core/serializeError';

import { getProviderHeaders } from '../completion/header-builder';
import { resolveApiFormat } from '../completion/url-builder';
import { fetchUpstream } from '../pipeline/upstreamFetch';

import {
  classifyOpenAIOperation,
  unsupportedOpenAIOperation,
  writeOpenAIOperationError,
} from '../openai-operation';
import { isAccountAllowanceExhaustedError } from '../pipeline/AccountAllowanceScheduling';
import {
  boundAccountSelectionMessage,
  isBoundAccountSelectionError,
} from '../pipeline/BoundAccountSelectionError';
import { emitWebhookEvent } from '../pipeline/webhookEmit';
import { requestLifecycleSignal } from '../pipeline/requestLifecycleSignal';
import { getSharedAccountAllowanceStore } from '../pipeline/AccountAllowanceStore';
import { isAnthropicMessagesRequest } from '../provider-proxy/ingress/anthropicMessagesIngress';
import { classifyAnthropicMessagesPath } from '../provider-proxy/ingress/anthropicPathMatch';
import { providerForWire } from '../provider-proxy/ingress/providerProxyShared';
import { extractOpenCodeSessionHeader } from '../provider-proxy/identity/openCodeGoHeaders';
import {
  isAnthropicProtocolResponse,
  markAnthropicProtocolResponse,
  writeAnthropicError,
} from '../provider-proxy/ingress/anthropicErrorEnvelope';
import { routeRequest } from '../provider-proxy/providerProxyRouter';
import type { RouteContext } from '../provider-proxy/types';
import { DEFAULT_SEARCH_FRONTEND_MODES } from '../search/frontends';

import { DEFAULT_CONCURRENCY_QUEUE } from './apiServerConfig';
import {
  beginAuditCapture,
  beginRequestLogging,
  type AuditCaptureContext,
  type RequestLogContext,
} from './auditCapture';
import { deriveAuditSessionKey } from './auditSessionKey';
import { beginBillingCapture } from './billingCapture';
import {
  candidateBackgroundModelIds,
  candidateGatewayBindings,
  gatewayBindingToEndpointConfig,
  resolveGatewayBinding,
  resolveGatewayModelMappingRow,
} from './gatewayBindingResolver';
import { buildCodexModelCatalog, EMPTY_CODEX_MODEL_CATALOG, type RealModelEntry } from './codexModelCatalog';
import {
  resolveNativeImagePassthrough,
  type NativeImageAction,
} from './nativeImagePassthrough';
import { injectMappingEffortDefault } from './mappingEffortInjection';
import { isKindMappedEndpoint } from './kindDetection';
import { verifyKey, type VerifiedKey } from './outboundApiKeyAuth';
import { checkKeyQuota, checkModelAllowed } from './keyPolicy';
import { computeQuotaWarnings, markQuotaWarnedOnce } from './quotaWarn';
import { type GateSlot, isConcurrencyRejection, type OutboundConcurrencyGate } from './outboundConcurrencyGate';
import { OutboundRateLimiter } from './outboundRateLimiter';
import { detectRequestRole, endpointToIngressFormat, extractRequestedModel } from './roleDetection';
import { handleCodexSearchRequest, isCodexSearchRequest } from './searchRoute';
import { parseModelRef, resolveRoute } from './routeResolver';
import type {
  AnthropicConfigSegment,
  ConcurrencyQueueConfig,
  EndpointRoutingConfig,
  GatewayBinding,
  GatewayBindingTarget,
  ModelNamingConfig,
  OutboundApiDeps,
  OutboundEndpoint,
  OutboundPermission,
  SearchServerConfig,
  UpstreamMatchOrder,
  UserMessageQueueConfig,
} from './types';
import type { KeyedMutex } from './keyedMutex';
import { isUserMessageRequest } from './userMessageDetection';
import { isSerialQueueTimeout, type UserMessageSerialQueue } from './userMessageSerialQueue';
import { handleVoucherRedeem, isRedeemRequest } from './voucherRedeem';

/**
 * Request header that pins ONE downstream route for the verified key
 * (`x-omnicross-binding-id`). Sent by route-pinned Codex terminal launches
 * (the daemon's `--key-id` + binding-scoped `-c` overrides) so a terminal that
 * chose a specific route is served by exactly that route instead of the key's
 * priority-ordered candidates. SECURITY: the pin only NARROWS routing — the
 * binding must already be among the key's own candidates
 * (`candidateGatewayBindings` filters on it), so no client can use the header
 * to reach a route its key cannot already enter.
 */
export const GATEWAY_BINDING_PIN_HEADER = 'x-omnicross-binding-id';

/** Read the optional route-pin header as a trimmed non-blank string. */
export function readBindingPin(headers: http.IncomingHttpHeaders): string | undefined {
  const raw = headers[GATEWAY_BINDING_PIN_HEADER];
  const value = Array.isArray(raw) ? raw[0] : raw;
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Lazily-constructed fallback redeem-attempt limiter (voucher-redemption #9) for
 * callers that do not supply one. The real server passes its own; this only
 * covers direct callers (tests) that send a `/redeem` request without a limiter.
 */
let fallbackRedeemLimiter: OutboundRateLimiter | null = null;
function getFallbackRedeemLimiter(): OutboundRateLimiter {
  fallbackRedeemLimiter ??= new OutboundRateLimiter({ maxRequests: 10, windowMs: 60_000 });
  return fallbackRedeemLimiter;
}

/** Per-request config the listener supplies (read live, no restart). */
export interface OutboundRequestConfig {
  endpoints: EndpointRoutingConfig[];
  /** Independent key/resource routes; absent keeps legacy endpoint behavior. */
  bindings?: GatewayBinding[];
  /**
   * UPSTREAM ROUTING MODEL: how a key bound to several upstreams picks one per
   * request. Read live per request at the route pick; absent ⇒ `exact-first`.
   */
  upstreamMatchOrder?: UpstreamMatchOrder;
  /**
   * User-message serial-queue segment (opt-in; `enabled` default false). When
   * present + enabled the serial queue engages for real user-message turns; the
   * server threads the normalized segment (see `apiServerConfig`).
   */
  userMessageQueue?: UserMessageQueueConfig;
  /**
   * Per-key concurrency-queue sizing/timeout segment. Read when the concurrency
   * gate engages (a key with a positive `maxConcurrency`); falls back to the
   * frozen defaults when absent.
   */
  concurrencyQueue?: ConcurrencyQueueConfig;
  /**
   * Voucher segment (voucher-redemption #9). Gates the key-authenticated
   * `POST /redeem` endpoint; absent or `enabled:false` ⇒ redeem is rejected and no
   * key is ever mutated (byte-identical zero regression).
   */
  voucher?: VoucherConfig;
  /**
   * Anthropic-protocol tuning segment (claude-api-protocol-fidelity, §10):
   * count_tokens strategy/budget, /v1/models shape, synthetic-SSE heartbeat.
   * Absent ⇒ the frozen defaults (auto / auto / 20000).
   */
  anthropic?: AnthropicConfigSegment;
  /**
   * Search assembly segment (plan 阶段5). The router reads ONLY the Codex mode
   * from it; the two managed protocol frontends read their own modes from the
   * proxy deps, and provider/egress/policy are consumed once at bootstrap when
   * the single runtime is built. Absent ⇒ the frontend defaults
   * (`off`/`native`/`native`), which preserve today's behavior.
   */
  search?: SearchServerConfig;
  /**
   * Client-facing model-name presentation (model-name-visibility). Read live
   * per request: `GET /v1/models` (both shapes) and the Codex-native
   * `/codex-model-catalog` route both resolve from it. Absent ⇒ the frozen
   * default (`realNames:false` = client-visible aliases).
   */
  modelNaming?: ModelNamingConfig;
}

/**
 * Write a JSON error response with a status + optional headers.
 *
 * On an Anthropic-protocol request (res marked at the pipeline entry — see
 * `anthropicErrorEnvelope`) the body takes the Anthropic error shape so
 * Anthropic SDK clients can type-parse it (details fold into `error`); every
 * other path keeps the legacy `outbound_api_error` envelope byte-for-byte.
 */
function writeJsonError(
  res: http.ServerResponse,
  status: number,
  message: string,
  headers: Record<string, string> = {},
  details: { code?: string; reason?: string } = {},
): void {
  if (isAnthropicProtocolResponse(res)) {
    writeAnthropicError(res, status, message, headers, details);
    return;
  }
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ error: { type: 'outbound_api_error', message, ...details } }));
}

/**
 * Write the 402 cost-limit body (outbound-key-policy). Secret-safe: it names the
 * presented key's OWN exceeded scope + its own limit/spend and NOTHING about any
 * other key. The numbers are this caller's own attributed spend, so surfacing
 * them leaks no cross-key data.
 */
function writeCostLimitError(
  res: http.ServerResponse,
  scope: 'daily' | 'weekly' | 'total',
  limitUsd: number,
  spentUsd: number,
): void {
  const message = `Cost limit reached for this key (${scope}): $${spentUsd.toFixed(4)} of $${limitUsd.toFixed(4)}`;
  // Anthropic-protocol requests get the spend-cap semantics (`rate_limit_error`)
  // with the scope/limit/spend fields folded into `error`.
  if (isAnthropicProtocolResponse(res)) {
    writeAnthropicError(res, 402, message, {}, { scope, limitUsd, spentUsd });
    return;
  }
  if (res.headersSent) return;
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: {
        type: 'outbound_api_error',
        message,
      },
      scope,
      limitUsd,
      spentUsd,
    }),
  );
}

/**
 * Write the 403 model-restriction body (outbound-key-policy #6). Secret-safe: it
 * names ONLY the disallowed resolved model + this key's own restriction mode, and
 * NOTHING about any other key. 403 (authorized-but-forbidden) is deliberately
 * distinct from the 401 (invalid/expired credential), 402 (spend), and 429 (rate)
 * rejections so a client can react correctly.
 */
function writeModelNotAllowedError(
  res: http.ServerResponse,
  model: string,
  mode: 'blacklist' | 'allowlist',
): void {
  const message = `Model '${model}' is not permitted for this key (${mode})`;
  if (isAnthropicProtocolResponse(res)) {
    writeAnthropicError(res, 403, message, {}, { model, mode });
    return;
  }
  if (res.headersSent) return;
  res.writeHead(403, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      error: {
        type: 'outbound_api_error',
        message,
      },
      model,
      mode,
    }),
  );
}

/** Extract the presented external API key from the auth headers. */
export function extractPresentedKey(req: http.IncomingMessage): string | undefined {
  const auth = req.headers['authorization'];
  if (typeof auth === 'string' && auth.trim()) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    return (m ? m[1] : auth).trim() || undefined;
  }
  const xApiKey = req.headers['x-api-key'];
  const xApi = Array.isArray(xApiKey) ? xApiKey[0] : xApiKey;
  if (xApi?.trim()) return xApi.trim();
  const goog = req.headers['x-goog-api-key'];
  const g = Array.isArray(goog) ? goog[0] : goog;
  return g?.trim() || undefined;
}

/** True only for direct loopback peers; forwarded headers are deliberately ignored. */
export function isLoopbackPeer(address: string | undefined): boolean {
  if (!address) return false;
  const normalized = address.toLowerCase().split('%')[0];
  return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.') ||
    normalized.startsWith('::ffff:127.');
}

/** Project a classified operation onto one of the four persisted endpoints. */
export function selectEndpoint(
  method: string | undefined,
  url: string | undefined,
): OutboundEndpoint | null {
  if (method !== 'POST' || !url) return null;
  const openAIOperation = classifyOpenAIOperation(method, url);
  if (
    openAIOperation?.policyFamily === 'chat' ||
    openAIOperation?.policyFamily === 'responses'
  ) {
    return openAIOperation.policyFamily;
  }
  const path = url.split('?')[0]?.replace(/\/+$/, '') ?? '';
  // m3: the `/v1/messages` family routes through the SHARED classifier
  // (`classifyAnthropicMessagesPath`), the same function the resident
  // dispatcher's `isAnthropicMessagesRequest` derives from — selection and
  // dispatch agree BY CONSTRUCTION. Only the root (`/v1/messages`, incl.
  // prefix/query/trailing-slash tolerance and the unfolded doubled tail) and
  // `count_tokens` (authorized like `messages`) select the endpoint; other
  // `/v1/messages/*` subpaths and lookalikes (`/v1/messagesfoo`, bare
  // `/messages`) select nothing.
  const classified = classifyAnthropicMessagesPath(url);
  if (classified === 'messages' || classified === 'count_tokens') return 'messages';
  const lastSeg = path.split('/').pop() ?? '';
  if (lastSeg.endsWith(':generateContent') || lastSeg.endsWith(':streamGenerateContent')) {
    return 'gemini';
  }
  return null;
}

/**
 * Extract the model id from a Gemini generateContent URL
 * (`.../v1beta/models/<model>:generateContent` or `:streamGenerateContent`).
 * Returns `undefined` when the path doesn't match. Used for background-tier role
 * detection (m4) since Gemini carries the model in the path, not the body.
 */
export function extractGeminiModelFromUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const path = url.split('?')[0] ?? '';
  const m = /\/models\/([^/:]+):(?:stream)?[gG]enerateContent$/.exec(path.replace(/\/+$/, ''));
  return m ? decodeURIComponent(m[1]) : undefined;
}

/** True for `GET <base>/models` (the OpenAI model-list discovery route). */
export function isModelsListRequest(url: string | undefined): boolean {
  if (!url) return false;
  const path = url.split('?')[0]?.replace(/\/+$/, '') ?? '';
  return path.endsWith('/models');
}

/**
 * True for `GET <base>/codex-model-catalog` — the Codex-native catalog route
 * the managed integration's `model_catalog_url` points at. Codex appends its
 * own `client_version` query param (tolerated); the trailing-slash and
 * base-path tolerance mirror `isModelsListRequest`. Deliberately NOT a
 * `/models` suffix so it can never collide with the OpenAI discovery route.
 */
export function isCodexModelCatalogRequest(url: string | undefined): boolean {
  if (!url) return false;
  const path = url.split('?')[0]?.replace(/\/+$/, '') ?? '';
  return path.endsWith('/codex-model-catalog');
}

/**
 * True for the EXACT `/api/oauth/usage` path (query + trailing slash tolerated)
 * — the R9 usage-proxy route. Kept SEPARATE from the messages-family
 * classifier: it is not a generation endpoint, and marking it is GATED on
 * `anthropic.proxyOauthUsage` (config-off ⇒ the path keeps its current generic
 * behavior byte-for-byte).
 */
export function isAnthropicOauthUsagePath(url: string | undefined): boolean {
  if (!url) return false;
  const path = url.split('?')[0]?.replace(/\/+$/, '') ?? '';
  return path === '/api/oauth/usage';
}

/**
 * Resolve the `GET /v1/models` response shape (claude-api-protocol-fidelity,
 * R4). Explicit `anthropic`/`openai` config wins; `'auto'` (default) gives a
 * messages-authorized key the Anthropic shape (client keys now hold every
 * permission, so messages is the distinguishing signal — Claude-protocol
 * clients are the ones that hard-fail on the wrong shape); an Images-only
 * key (e.g. a codex integration key) keeps the OpenAI shape. Explicit
 * configuration still wins.
 */
export function resolveModelsShape(
  modelsShape: AnthropicConfigSegment['modelsShape'] | undefined,
  allowedEndpoints: readonly OutboundPermission[] | undefined,
): 'anthropic' | 'openai' {
  if (modelsShape === 'anthropic') return 'anthropic';
  if (modelsShape === 'openai') return 'openai';
  if (allowedEndpoints?.includes('messages')) return 'anthropic';
  if (allowedEndpoints?.includes('images')) return 'openai';
  if (!allowedEndpoints || allowedEndpoints.length === 0) return 'anthropic';
  return 'openai';
}

// ── Live upstream models discovery (passthrough provider routes) ─────────────
//
// `GET /v1/models` advertises, per candidate route, what the client may ask
// for. A passthrough PROVIDER route forwards whatever model id the client
// names, so the honest advertisement is the upstream's own catalog — the same
// `GET <base>/models` the admin discover-models probe uses. A provider with a
// CONFIGURED `models[]` advertises exactly that (the operator's curated set +
// the per-model `enabled` gate); discovery runs ONLY for a passthrough route
// whose provider row has an EMPTY list (nothing curated to advertise).

/** How long a successful discovery stays cached (per provider id). */
const UPSTREAM_MODELS_TTL_MS = 60_000;
/** A failed/empty discovery caches shorter so a recovering upstream re-arms fast. */
const UPSTREAM_MODELS_NEGATIVE_TTL_MS = 5_000;
/** Per-discovery upstream timeout — a slow catalog never stalls the list route. */
const UPSTREAM_MODELS_TIMEOUT_MS = 10_000;

interface UpstreamModelsCacheEntry {
  at: number;
  ids: string[];
  ok: boolean;
}

const upstreamModelsCache = new Map<string, UpstreamModelsCacheEntry>();
const upstreamModelsInFlight = new Map<string, Promise<string[]>>();

/** Test hook: the module-level discovery cache would otherwise leak across cases. */
export function resetUpstreamModelsDiscoveryCache(): void {
  upstreamModelsCache.clear();
  upstreamModelsInFlight.clear();
}

/** Resolve a `$ENV_VAR` key reference or return the literal (routeResolver idiom). */
function resolveProviderKeyLiteral(apiKey: string | undefined): string {
  if (!apiKey) return '';
  if (apiKey.startsWith('$')) return process.env[apiKey.slice(1)] || '';
  return apiKey;
}

/**
 * Derive the `GET` models-collection URL from a provider row's base URL +
 * wire format, mirroring the completion-URL builders' base normalization:
 *  - a base that already names the collection (`.../v1beta/models`) is used as-is;
 *  - a base that names the completion endpoint strips that suffix first
 *    (`.../v1/chat/completions` → `.../v1/models`, `.../v1/messages` → `.../v1/models`,
 *    `.../v1/responses` → `.../v1/models`);
 *  - a versioned base appends `/models` (`.../v1` → `.../v1/models`);
 *  - a bare host gets the conventional `/v1/models` default.
 * Returns `null` for a blank base (no fetch is attempted).
 */
export function buildProviderModelsUrl(baseUrl: string, format: ReturnType<typeof resolveApiFormat>): string | null {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) return null;
  if (format === 'google') {
    return /\/models$/.test(base) ? base : `${base}/models`;
  }
  if (format === 'anthropic') {
    if (base.endsWith('/messages')) return `${base.slice(0, -'/messages'.length)}/models`;
    if (/\/v\d+$/.test(base)) return `${base}/models`;
    return `${base}/v1/models`;
  }
  const completionSuffix = format === 'openai-response' ? '/responses' : '/chat/completions';
  const root = base.endsWith(completionSuffix) ? base.slice(0, -completionSuffix.length) : base;
  if (root !== base || /\/v\d+$/.test(base)) return `${root}/models`;
  return `${base}/v1/models`;
}

/** One uncached upstream catalog GET (never throws — failures read as empty). */
async function fetchUpstreamModelsUncached(provider: LLMProvider): Promise<string[]> {
  const format = resolveApiFormat(provider);
  const url = buildProviderModelsUrl(provider.api_base_url ?? '', format);
  if (!url) return [];
  const headers = getProviderHeaders(provider, resolveProviderKeyLiteral(provider.api_key));
  delete headers['Content-Type'];
  headers['Accept'] = 'application/json';
  const response = await fetchUpstream(
    url,
    { method: 'GET', headers, signal: AbortSignal.timeout(UPSTREAM_MODELS_TIMEOUT_MS) },
    { providerId: 'byo' },
  );
  if (!response.ok) return [];
  const body = (await response.json()) as {
    data?: Array<{ id?: unknown }>; // OpenAI + Anthropic shapes
    models?: Array<{ name?: unknown }>; // Gemini shape ({models:[{name:'models/<id>'}]})
  };
  const fromData = Array.isArray(body?.data)
    ? body.data
        .map((entry) => (typeof entry?.id === 'string' ? entry.id.trim() : ''))
        .filter((id): id is string => id !== '')
    : [];
  if (fromData.length > 0) return fromData;
  return Array.isArray(body?.models)
    ? body.models
        .map((entry) =>
          typeof entry?.name === 'string' ? entry.name.replace(/^models\//, '').trim() : '',
        )
        .filter((id): id is string => id !== '')
    : [];
}

/**
 * Cached, in-flight-deduped upstream catalog read for `GET /v1/models`. The
 * TTL cache (60s positive / 5s negative) keeps a polling client from hammering
 * the upstream; the in-flight map collapses a concurrent burst into ONE GET.
 * Any failure resolves to `[]` — discovery is a display enhancement and never
 * breaks the list route.
 */
async function discoverUpstreamModels(provider: LLMProvider): Promise<string[]> {
  const cached = upstreamModelsCache.get(provider.id);
  if (cached) {
    const ttl = cached.ok ? UPSTREAM_MODELS_TTL_MS : UPSTREAM_MODELS_NEGATIVE_TTL_MS;
    if (Date.now() - cached.at < ttl) return cached.ids;
    upstreamModelsCache.delete(provider.id);
  }
  const existing = upstreamModelsInFlight.get(provider.id);
  if (existing) return existing;
  const pending = (async () => {
    let ids: string[] = [];
    try {
      ids = await fetchUpstreamModelsUncached(provider);
    } catch {
      ids = [];
    }
    upstreamModelsCache.set(provider.id, { at: Date.now(), ids, ok: ids.length > 0 });
    return ids;
  })();
  upstreamModelsInFlight.set(provider.id, pending);
  try {
    return await pending;
  } finally {
    upstreamModelsInFlight.delete(provider.id);
  }
}

/** The ids a passthrough provider route advertises: curated list, else live discovery. */
async function passthroughProviderModelIds(
  llmConfig: OutboundApiDeps['llmConfig'],
  providerId: string,
): Promise<string[]> {
  const provider = await llmConfig.getProvider(providerId);
  if (!provider) return [];
  const configured = provider.models ?? [];
  return configured.length > 0 ? configured : await discoverUpstreamModels(provider);
}

/**
 * `created_at` for the synthetic Anthropic models list (review B-M1). The
 * entries are ROUTING CONFIG projections, not artifacts with real creation
 * timestamps, so a per-process constant (server start) is the honest stable
 * value: present (the SDK `Model` type declares it), ISO-8601, identical
 * across entries, and carrying no provider/account data. Fresh per server
 * restart — a client re-discovering after a restart sees it move, which is
 * the truthful signal that the serving process changed.
 */
const ANTHROPIC_MODELS_CREATED_AT = new Date().toISOString();

/** True when a mapping set carries a USABLE wildcard (any client id routable). */
function hasWildcardMapping(binding: GatewayBinding): boolean {
  return (binding.modelMappings ?? []).some(
    (mapping) => mapping.source.includes('*') && mapping.target.trim() !== '',
  );
}

/**
 * Advertise a binding target's servable catalog into `push`: a BYO provider's
 * configured list (or its LIVE-discovered upstream catalog when unconfigured)
 * or the subscription model catalog. Shared by the passthrough- and
 * wildcard-mapping advertisement paths — a wildcard accepts ANY client model
 * id, so every id the target can serve is a valid client-facing name.
 */
async function pushTargetCatalog(
  llmConfig: OutboundApiDeps['llmConfig'],
  target: GatewayBindingTarget,
  push: (id: string) => void,
): Promise<void> {
  if (target.kind === 'provider') {
    for (const id of await passthroughProviderModelIds(llmConfig, target.providerId)) {
      push(id);
    }
  } else if (Object.prototype.hasOwnProperty.call(SUBSCRIPTION_MODEL_CATALOG, target.providerId)) {
    for (const id of SUBSCRIPTION_MODEL_CATALOG[
      target.providerId as keyof typeof SUBSCRIPTION_MODEL_CATALOG
    ]) {
      push(id);
    }
  }
}

/** One Anthropic models-list entry (display_name only when the upstream is known). */
interface AnthropicModelEntry {
  id: string;
  type: 'model';
  display_name?: string;
  created_at: string;
}

/** The endpoints `GET /v1/models` enumerates, in both response shapes. The
 *  envelope is a wire format; model VISIBILITY is cross-endpoint — a provider
 *  bound on chat/responses must be discoverable exactly like a messages one. */
const MODEL_LIST_ENDPOINTS = ['chat', 'responses', 'messages', 'gemini'] as const;

/** Parse the `limit` query param (positive int; absent/invalid → unlimited). */
function parseModelsLimit(url: string | undefined): number | undefined {
  const query = url?.split('?')[1];
  if (!query) return undefined;
  const raw = new URLSearchParams(query).get('limit');
  if (raw === null) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * Serve the models visible to this key in the Anthropic `GET /v1/models` shape
 * (R4): `data[].id` is the CLIENT-VISIBLE name the binding actually routes —
 * binding `modelMappings` source aliases and CONFIGURED (non-empty ref)
 * `modelMap` kind keys, both annotated `"<name> (via <upstream>)"` in
 * `display_name` (the ModelRef's modelId only — never the providerId, account
 * ids, or credentials) — plus passthrough provider catalogs (live discovery)
 * and subscription catalog ids (display omitted). Unconfigured kinds are NOT
 * advertised. Deduped, insertion-stable, `limit`-respecting with `has_more`,
 * direct 200 (no redirect, no upstream call).
 *
 * Discovery is CROSS-ENDPOINT: every endpoint the key may use contributes, the
 * envelope is only a wire format. Enumerating messages alone hid chat/responses-
 * bound providers entirely — an app configured against /v1/chat/completions
 * then saw an EMPTY list from /v1/models even though its route served fine.
 */
async function writeModelsListAnthropic(
  res: http.ServerResponse,
  llmConfig: OutboundApiDeps['llmConfig'],
  config: OutboundRequestConfig,
  apiKeyId: string,
  allowedEndpoints: readonly OutboundPermission[] | undefined,
  limit: number | undefined,
  /** The key's direct passthrough provider (its catalog joins the union). */
  directTarget?: GatewayBindingTarget | null,
  /** Optional route pin (`x-omnicross-binding-id`): list only that route. */
  pinnedBindingId?: string,
  /** Capability-gated image model ids (client keys hold the Images permission,
   *  so the auto shape no longer implies the client's protocol family — the
   *  image models join the Anthropic list too, or an OpenAI-SDK user listing
   *  models could never find them). */
  imageModels: readonly string[] = [],
): Promise<void> {
  const entries: AnthropicModelEntry[] = [];
  const seen = new Set<string>();
  const push = (id: string | undefined, displayName?: string): void => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    entries.push(
      displayName
        ? { id, type: 'model', display_name: displayName, created_at: ANTHROPIC_MODELS_CREATED_AT }
        : { id, type: 'model', created_at: ANTHROPIC_MODELS_CREATED_AT },
    );
  };
  /** `"<name> (via <upstream modelId>)"` — the ModelRef's modelId ONLY (never
   *  the providerId / account ids / credentials). `undefined` when the target
   *  ref is unparseable (display omitted). */
  const viaLabel = (name: string, ref: string | undefined): string | undefined => {
    const modelId = ref ? parseModelRef(ref)?.modelId : undefined;
    return modelId ? `${name} (via ${modelId})` : undefined;
  };

  for (const endpoint of MODEL_LIST_ENDPOINTS) {
    if (allowedEndpoints && !allowedEndpoints.includes(endpoint)) continue;
    for (const binding of candidateGatewayBindings(config.bindings, apiKeyId, endpoint, pinnedBindingId)) {
      if (binding.modelMode === 'passthrough') {
        await pushTargetCatalog(llmConfig, binding.target, push);
        continue;
      }
      if (binding.modelMappings?.length) {
        for (const mapping of binding.modelMappings) {
          const source = mapping.source.trim();
          if (source === '' || source.includes('*')) continue;
          push(source, viaLabel(source, mapping.target));
        }
        // A wildcard mapping routes ANY client model id — the target's whole
        // servable catalog is therefore client-facing and joins the list, and
        // so does the wildcard's own TARGET id (always reachable by name; for
        // targets with no static catalog — e.g. opencodego, whose models are
        // resolved per account — it is the one honest entry).
        if (hasWildcardMapping(binding)) {
          await pushTargetCatalog(llmConfig, binding.target, push);
          for (const mapping of binding.modelMappings ?? []) {
            if (!mapping.source.includes('*') || mapping.target.trim() === '') continue;
            push(parseModelRef(mapping.target)?.modelId ?? mapping.target.trim());
          }
        }
        continue;
      }
      // Kind-mapped: advertise ONLY configured kinds (a blank ref is unroutable).
      for (const [kind, ref] of Object.entries(binding.modelMap ?? {})) {
        if (typeof ref !== 'string' || ref.trim() === '') continue;
        push(kind, viaLabel(kind, ref));
      }
    }
  }
  // DIRECT TIER: the key's direct passthrough provider contributes its catalog
  // to the union (the verbatim fallback serves any of these models).
  if (directTarget?.kind === 'provider') {
    for (const id of await passthroughProviderModelIds(llmConfig, directTarget.providerId)) {
      push(id);
    }
  }
  for (const id of imageModels) {
    push(id);
  }

  const limited = limit !== undefined ? entries.slice(0, limit) : entries;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      data: limited,
      first_id: limited[0]?.id ?? null,
      has_more: limited.length < entries.length,
      last_id: limited[limited.length - 1]?.id ?? null,
    }),
  );
}

// ── Real-model presentation (model-name-visibility) ───────────────────────────
//
// `modelNaming.realNames` swaps every discovery surface from the CLIENT-VISIBLE
// aliases (the mapping sources a downstream names) to the REAL upstream ids
// that are addressable BY NAME: passthrough catalogs, wildcard-mapping target
// catalogs + the wildcard's own target ids, and kind-mapped target refs (the
// same ids the alias mode already advertises). Exact-map TARGETS are excluded
// in this mode — a request naming them does not resolve through the mapping.

/** Resolve one real model id's metadata: provider-row config over canonical. */
function realModelEntryFor(
  id: string,
  provider?: LLMProvider | null,
): RealModelEntry {
  const rowConfig = provider?.modelConfigs?.find((mc) => mc.id === id);
  const capabilities = resolveModelCapabilities(id, undefined, rowConfig);
  const entry: RealModelEntry = {
    id,
    displayName: rowConfig?.name,
    contextWindow: capabilities.contextLength,
    thinkingLevels: capabilities.thinkingLevels,
  };
  return entry;
}

/**
 * Collect the deduped, insertion-stable real model entries a key may name.
 * The ENUMERATION mirrors the alias-mode list (same binding walk, same wildcard
 * and kind-mapped advertisement rules) minus the exact-mapping sources; the
 * ENRICHMENT is new — each id carries the provider row's `modelConfigs` entry
 * fused with the canonical capability registry.
 */
async function collectRealModelEntries(
  llmConfig: OutboundApiDeps['llmConfig'],
  config: OutboundRequestConfig,
  apiKeyId: string,
  allowedEndpoints: readonly OutboundPermission[] | undefined,
  /** The key's direct passthrough provider (its catalog joins the union). */
  directTarget?: GatewayBindingTarget | null,
  /** Optional route pin (`x-omnicross-binding-id`): list only that route. */
  pinnedBindingId?: string,
): Promise<RealModelEntry[]> {
  const entries: RealModelEntry[] = [];
  const seen = new Set<string>();
  const push = (id: string | undefined, provider?: LLMProvider | null): void => {
    if (!id || id.trim() === '' || seen.has(id)) return;
    seen.add(id);
    entries.push(realModelEntryFor(id, provider));
  };
  /** A provider target's servable ids (with row metadata); subscription ids
   * carry canonical-only metadata. */
  const pushTargetEntries = async (
    target: GatewayBindingTarget,
    metadataProvider?: LLMProvider | null,
  ): Promise<void> => {
    if (target.kind === 'provider') {
      const provider = metadataProvider ?? (await llmConfig.getProvider(target.providerId)) ?? null;
      for (const id of await passthroughProviderModelIds(llmConfig, target.providerId)) {
        push(id, provider);
      }
    } else if (Object.prototype.hasOwnProperty.call(SUBSCRIPTION_MODEL_CATALOG, target.providerId)) {
      for (const id of SUBSCRIPTION_MODEL_CATALOG[
        target.providerId as keyof typeof SUBSCRIPTION_MODEL_CATALOG
      ]) {
        push(id, null);
      }
    }
  };
  for (const endpoint of MODEL_LIST_ENDPOINTS) {
    if (allowedEndpoints && !allowedEndpoints.includes(endpoint)) continue;
    for (const binding of candidateGatewayBindings(config.bindings, apiKeyId, endpoint, pinnedBindingId)) {
      const targetProvider = binding.target.kind === 'provider'
        ? (await llmConfig.getProvider(binding.target.providerId)) ?? null
        : null;
      if (binding.modelMode === 'passthrough') {
        await pushTargetEntries(binding.target, targetProvider);
        continue;
      }
      if (binding.modelMappings?.length) {
        // A wildcard mapping routes ANY client model id — the target's whole
        // servable catalog plus the wildcard's own TARGET id are name-addressable.
        if (hasWildcardMapping(binding)) {
          await pushTargetEntries(binding.target, targetProvider);
          for (const mapping of binding.modelMappings ?? []) {
            if (!mapping.source.includes('*') || mapping.target.trim() === '') continue;
            push(parseModelRef(mapping.target)?.modelId ?? mapping.target.trim(), targetProvider);
          }
        }
        continue;
      }
      const endpointConfig = gatewayBindingToEndpointConfig(binding);
      const refs: string[] = [];
      if (endpointConfig.endpoint === 'chat') refs.push(...(endpointConfig.models ?? []));
      else if (endpointConfig.endpoint === 'messages' || endpointConfig.endpoint === 'responses') {
        refs.push(...Object.values(endpointConfig.modelMap ?? {}));
      } else {
        if (endpointConfig.defaultModel) refs.push(endpointConfig.defaultModel);
        if (endpointConfig.backgroundModel) refs.push(endpointConfig.backgroundModel);
      }
      for (const ref of refs) {
        push(parseModelRef(ref)?.modelId, targetProvider);
      }
    }
  }
  // DIRECT TIER: the key's direct passthrough provider contributes its catalog.
  if (directTarget?.kind === 'provider') {
    await pushTargetEntries(directTarget);
  }
  return entries;
}

/** Anthropic-shape `GET /v1/models` for `realNames` mode (same envelope as the
 *  alias list: `data[]` + first/last/has_more, display_name from row config,
 *  route pin honored, image models joined like the alias list). */
async function writeRealModelsListAnthropic(
  res: http.ServerResponse,
  llmConfig: OutboundApiDeps['llmConfig'],
  config: OutboundRequestConfig,
  apiKeyId: string,
  allowedEndpoints: readonly OutboundPermission[] | undefined,
  limit: number | undefined,
  directTarget: GatewayBindingTarget | null | undefined,
  pinnedBindingId: string | undefined,
  imageModels: readonly string[] = [],
): Promise<void> {
  const collected = await collectRealModelEntries(
    llmConfig,
    config,
    apiKeyId,
    allowedEndpoints,
    directTarget,
    pinnedBindingId,
  );
  const seen = new Set(collected.map((entry) => entry.id));
  const entries = [
    ...collected.map((entry) => ({
      id: entry.id,
      type: 'model' as const,
      ...(entry.displayName ? { display_name: entry.displayName } : {}),
      created_at: ANTHROPIC_MODELS_CREATED_AT,
    })),
    // Image models join BOTH shapes in realNames mode too (same rationale as
    // the alias list: an OpenAI-SDK user listing models must find them).
    ...imageModels
      .filter((id) => (seen.has(id) ? false : (seen.add(id), true)))
      .map((id) => ({ id, type: 'model' as const, created_at: ANTHROPIC_MODELS_CREATED_AT })),
  ];
  const limited = limit !== undefined ? entries.slice(0, limit) : entries;
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(
    JSON.stringify({
      data: limited,
      first_id: limited[0]?.id ?? null,
      has_more: limited.length < entries.length,
      last_id: limited[limited.length - 1]?.id ?? null,
    }),
  );
}

/** OpenAI-shape `GET /v1/models` for `realNames` mode (image models appended —
 *  they are real, evidence-gated ids the alias mode also lists). */
async function writeRealModelsList(
  res: http.ServerResponse,
  llmConfig: OutboundApiDeps['llmConfig'],
  config: OutboundRequestConfig,
  apiKeyId: string,
  allowedEndpoints: readonly OutboundPermission[] | undefined,
  imageModels: readonly string[] = [],
  directTarget?: GatewayBindingTarget | null,
  pinnedBindingId?: string,
): Promise<void> {
  const entries = await collectRealModelEntries(
    llmConfig,
    config,
    apiKeyId,
    allowedEndpoints,
    directTarget,
    pinnedBindingId,
  );
  const seen = new Set(entries.map((entry) => entry.id));
  const data = [
    ...entries.map((entry) => ({ id: entry.id, object: 'model', owned_by: 'omnicross' })),
    ...imageModels
      .filter((id) => (seen.has(id) ? false : (seen.add(id), true)))
      .map((id) => ({ id, object: 'model', owned_by: 'omnicross' })),
  ];
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ object: 'list', data }));
}

/** The api.anthropic.com usage wire keys ↔ the store's stable window ids. */
const OAUTH_USAGE_WINDOW_IDS: ReadonlyArray<[wireKey: string, windowId: string]> = [
  ['five_hour', 'five-hour'],
  ['seven_day', 'seven-day'],
  ['seven_day_sonnet', 'seven-day-sonnet'],
];

/**
 * Serve `GET /api/oauth/usage` (R9) from the SHARED Claude allowance store —
 * a pure cache read rendered back to the upstream wire shape
 * (`{five_hour:{utilization,resets_at},seven_day:{…},seven_day_sonnet:{…}}`)
 * so Claude Code's /usage parsing works unchanged. Requirements:
 *  - the key must be bound to a Claude SUBSCRIPTION on the messages endpoint
 *    (else Anthropic-shaped 404 `not_found_error` — the marked res shapes it);
 *  - the account snapshot = the binding's preferred account when it matches,
 *    else the FIRST snapshot with a fresh window (Q1);
 *  - missing/stale/unavailable windows render `utilization: null` — the store
 *    read NEVER triggers a collection or refresh;
 *  - output is sanitized to the window fields only (no account ids, no
 *    internal state labels).
 */
function handleOauthUsageProxy(
  res: http.ServerResponse,
  config: OutboundRequestConfig,
  apiKeyId: string,
): void {
  const claudeBinding = candidateGatewayBindings(config.bindings, apiKeyId, 'messages').find(
    (binding) => binding.target.kind !== 'provider' && binding.target.providerId === 'claude',
  );
  if (!claudeBinding) {
    writeJsonError(res, 404, 'No Claude subscription route is bound to this key');
    return;
  }

  const snapshots = getSharedAccountAllowanceStore().list({ providerId: 'claude' });
  const preferredAccountId =
    claudeBinding.target.kind === 'account' ? claudeBinding.target.accountId : undefined;
  const snapshot =
    (preferredAccountId !== undefined
      ? snapshots.find((s) => s.accountId === preferredAccountId)
      : undefined) ??
    snapshots.find((s) => s.windows.some((w) => w.state === 'fresh')) ??
    snapshots[0];

  const body: Record<string, { utilization: number | null; resets_at: string | null }> = {};
  for (const [wireKey, windowId] of OAUTH_USAGE_WINDOW_IDS) {
    const window = snapshot?.windows.find((w) => w.id === windowId);
    // FRESH-ONLY rendering (review D-M1): a stale window's last-known numbers
    // are expired data and a past `resets_at` is not truth either — both null
    // until the background collector refreshes the snapshot. Missing /
    // unavailable / unsupported windows are null the same way.
    const usable = window?.state === 'fresh';
    body[wireKey] = {
      utilization: usable ? (window.usedPercent ?? null) : null,
      resets_at: usable ? (window.resetsAt ?? null) : null,
    };
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

// ── DIRECT upstream passthrough (key→upstream binding) ───────────────────────

/**
 * The provider's URL ROOT for direct passthrough: the configured base minus
 * the wire's completion/collection suffix, so a client request path can be
 * appended. `.../v1/chat/completions` → `.../v1`; `.../v1/messages` → `.../v1`;
 * `.../v1beta/models` → `.../v1beta`; a bare host stays bare. `null` when the
 * row carries no usable base URL.
 */
function directUpstreamRoot(baseUrl: string, format: ReturnType<typeof resolveApiFormat>): string | null {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) return null;
  if (format === 'google') return base.replace(/\/models$/, '');
  if (format === 'anthropic') return base.replace(/\/messages$/, '');
  if (format === 'openai-response') return base.replace(/\/responses$/, '');
  return base.replace(/\/chat\/completions$/, '');
}

/**
 * Map a gateway request URL onto the directly-bound provider's base. The
 * client's path + query pass through 1:1, EXCEPT a leading version segment
 * (`/v1`, `/v1beta`, …) is dropped when the root already carries that same
 * segment — so base `…/v1` + client `/v1/chat/completions` resolves to
 * `…/v1/chat/completions` (not `…/v1/v1/…`), while a bare-host root keeps the
 * client's `/v1/…` intact. Returns `null` when the provider has no base URL.
 */
export function directUpstreamUrl(
  provider: Pick<LLMProvider, 'api_base_url'> &
    Partial<Pick<LLMProvider, 'apiFormat' | 'chatApiFormat' | 'apiType'>>,
  requestUrl: string | undefined,
): string | null {
  // `resolveApiFormat` reads only apiFormat/chatApiFormat/apiType — the cast
  // keeps the parameter structural for callers holding partial provider rows.
  const root = directUpstreamRoot(
    provider.api_base_url ?? '',
    resolveApiFormat(provider as LLMProvider),
  );
  if (!root) return null;
  const raw = requestUrl ?? '/';
  const queryIndex = raw.indexOf('?');
  const path = (queryIndex >= 0 ? raw.slice(0, queryIndex) : raw) || '/';
  const query = queryIndex >= 0 ? raw.slice(queryIndex) : '';
  const versionSegment = /\/v\d+[a-z]*$/.exec(root)?.[0];
  let tail = path;
  if (versionSegment) {
    if (path === versionSegment) tail = '';
    else {
      // Strip EVERY leading copy of the root's version segment: a client whose
      // base URL carries `/v1` (a common shell-env shape) makes the ingress
      // path `/v1/v1/messages`, and a single strip left `…/v1/v1/messages`
      // upstream — the multi-wire providers answer that with a path-shape 400.
      let cursor = tail;
      while (cursor.startsWith(`${versionSegment}/`)) cursor = cursor.slice(versionSegment.length);
      if (cursor !== tail && cursor !== '') tail = cursor;
      else if (cursor === '') tail = '';
    }
  }
  return `${root}${tail}${query}`;
}

/**
 * The ONE synthesized passthrough binding a direct-bound SUBSCRIPTION key
 * rides (claude / kimi — subscriptions whose upstream speaks the same
 * Anthropic Messages wire as the client). Scoped to exactly this key on the
 * `messages` endpoint at the given precedence — injected at 1000 (below the
 * default 100 of operator routes) so an explicit messages route WINS and the
 * subscription serves everything else. The normal pipeline then does the
 * serving — including the messages ingress's same-format VERBATIM relay
 * (byte-for-byte body, OAuth swapped + auto-refreshed, account scheduling,
 * fingerprint replay, allowance + usage metering) and the `GET /v1/models`
 * catalog advertising.
 */
export function directUpstreamBinding(
  target: GatewayBindingTarget,
  apiKeyId: string,
  priority = 1000,
): GatewayBinding {
  return {
    id: `direct:${apiKeyId}`,
    name: 'direct upstream',
    enabled: true,
    keyScope: 'selected',
    apiKeyIds: [apiKeyId],
    endpoint: 'messages',
    target,
    priority,
    fallback: 'fail',
    modelMode: 'passthrough',
  };
}

/**
 * Relay one request VERBATIM to the key's directly-bound BYO provider — a
 * transparent reverse proxy. Method, path, query, and body bytes are forwarded
 * untouched; only the auth headers are swapped to the provider's credential
 * (`getProviderHeaders`: format-correct auth + static extra headers + the
 * OpenRouter attribution set). The upstream's status, content-type, and body
 * (streaming, SSE included) are piped back unchanged, so the client sees the
 * REAL upstream response — including its 404s for paths this gateway does not
 * itself implement. What deliberately does NOT run for such a key: downstream
 * route resolution, protocol translation, model mapping, endpoint permissions,
 * and usage/billing metering (verbatim bytes carry no parsed usage — spend
 * tracking and cost limits cannot account direct-passthrough traffic).
 *
 * Per-key rate limit + revocation/expiry were enforced before this branch; the
 * per-key concurrency ceiling is applied here with the same acquire/release
 * semantics as the routed path. The concurrency slot is released by the
 * `res.close` listener alone — every exit below ends or destroys the response,
 * and this function RETURNS while the body still streams, so a `finally`
 * release would fire early (the slot must cover the whole stream).
 */
async function relayDirectUpstream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: OutboundApiDeps,
  verified: VerifiedKey,
  config: OutboundRequestConfig,
  concurrencyGate: OutboundConcurrencyGate,
  audit: AuditCaptureContext | null,
  /**
   * The ALREADY-READ request body, when the caller consumed the stream before
   * falling back to the direct tier (the resolution-fallback path). Absent ⇒
   * the relay reads the (still-fresh) stream itself. A second read of an
   * exhausted stream would hang forever waiting for an `end` that already
   * fired, so late callers MUST pass the buffered body.
   */
  preReadBody?: string,
  rlog?: RequestLogContext,
): Promise<void> {
  const direct = verified.boundUpstream;
  const providerId = direct?.kind === 'provider' ? direct.providerId : '';
  const provider = await deps.llmConfig.getProvider(providerId);
  if (!provider) {
    writeJsonError(
      res,
      503,
      `direct upstream provider '${providerId}' is not configured for this key`,
    );
    return;
  }
  // MULTI-FORMAT FAN-OUT on the DIRECT tier: a verbatim relay of an
  // Anthropic-Messages request to a row that declares an anthropic variant
  // must target THAT base — the primary wire (chat) rejects Anthropic bodies
  // and Claude model ids outright (commandcode: "Model X must be called via
  // /provider/v1/messages"). The relay stays verbatim; only the wire changes.
  const directProvider = isAnthropicMessagesRequest(req.method, req.url)
    ? providerForWire(provider, 'anthropic')
    : provider;
  const url = directUpstreamUrl(directProvider, req.url);
  if (!url) {
    writeJsonError(res, 503, `direct upstream provider '${providerId}' has no base URL`);
    return;
  }

  // Per-key concurrency ceiling (mirrors the routed path's gate block).
  const concurrencyLimit = verified.maxConcurrency;
  let releaseConcurrency: (() => void) | null = null;
  if (typeof concurrencyLimit === 'number' && concurrencyLimit > 0) {
    const cq = config.concurrencyQueue ?? DEFAULT_CONCURRENCY_QUEUE;
    const acquisition = concurrencyGate.acquire(verified.id, concurrencyLimit, {
      maxQueueSizeFactor: cq.maxQueueSizeFactor,
      minQueueSize: cq.minQueueSize,
      waitTimeoutMs: cq.waitTimeoutMs,
    });
    const cancelOnClose = (): void => acquisition.cancel();
    res.once('close', cancelOnClose);
    let slot: GateSlot;
    try {
      slot = await acquisition.granted;
    } catch (err) {
      res.removeListener('close', cancelOnClose);
      if (isConcurrencyRejection(err)) {
        writeJsonError(res, 429, 'Concurrency limit exceeded', { 'Retry-After': '5' });
        return;
      }
      throw err;
    }
    res.removeListener('close', cancelOnClose);
    const release = (): void => slot.release();
    releaseConcurrency = release;
    res.once('close', release);
  }

  try {
    const rawBody = preReadBody !== undefined ? preReadBody : await readBody(req);
    if (audit) {
      audit.setRequestBody(rawBody);
      try {
        audit.sessionKey = deriveAuditSessionKey(
          rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
          req.headers,
          { fallbackKey: verified.id, endpoint: 'direct' },
        );
      } catch {
        /* malformed JSON — the audit stays metadata-only for this request */
      }
    }

    // Upstream headers: the provider's format-correct credential set, plus the
    // client's own Content-Type/Accept (body framing matters; the gateway's
    // named-key credential must NEVER reach the upstream).
    // opencodego-egress-identity (BYO half): a provider row pointing at
    // opencode.ai picks up the identity headers; the caller's own
    // `x-opencode-session` is forwarded verbatim when present.
    const headers = getProviderHeaders(provider, resolveProviderKeyLiteral(provider.api_key), {
      openCodeSession: extractOpenCodeSessionHeader(req.headers),
    });
    delete headers['Content-Type'];
    const clientContentType = req.headers['content-type'];
    if (typeof clientContentType === 'string' && clientContentType) {
      headers['Content-Type'] = clientContentType;
    }
    const clientAccept = req.headers['accept'];
    if (typeof clientAccept === 'string' && clientAccept) headers['Accept'] = clientAccept;

    const hasRequestBody = req.method !== 'GET' && req.method !== 'HEAD';
    const upstream = await fetchUpstream(
      url,
      {
        method: req.method ?? 'GET',
        headers,
        ...(hasRequestBody ? { body: rawBody } : {}),
        // Client hang-up aborts the upstream call (no egress after cancel).
        signal: requestLifecycleSignal(req, res),
      },
      {
        providerId: 'byo',
        // This tier relays VERBATIM and never enters `routeRequest`, so it
        // installs the sink itself — otherwise a passthrough 4xx would be the
        // one upstream rejection with no explanation on its log line.
        ...(rlog
          ? { onUpstreamError: (info: { status: number; body: string }) => { rlog.upstreamError = info.body; } }
          : {}),
      },
    );
    if (audit) audit.provider = provider.id;
    if (rlog) rlog.provider = provider.id;

    const responseHeaders: Record<string, string> = {};
    const contentType = upstream.headers.get('content-type');
    if (contentType) responseHeaders['Content-Type'] = contentType;
    res.writeHead(upstream.status, responseHeaders);
    if (!upstream.body) {
      res.end();
      return;
    }
    // Pipe the upstream body through UNBUFFERED so SSE streams chunk-by-chunk.
    // `pipe` ends `res` on completion; a mid-stream error destroys it (the
    // `close` listener above then releases the concurrency slot).
    const bodyStream = Readable.fromWeb(
      upstream.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
    );
    bodyStream.on('error', () => {
      res.destroy();
    });
    bodyStream.pipe(res);
    // Hold this handler open until the response is fully written — the same
    // completion contract the routed dispatch paths have — so the per-key
    // concurrency slot and the audit capture span the whole stream. Every exit
    // above ends or destroys the response, and a real `http.ServerResponse`
    // always emits `close`; the mock used by tests emits it in `end`/`destroy`.
    await new Promise<void>((resolve) => {
      res.once('close', resolve);
    });
  } catch (err) {
    const message = serializeError(err);
    if (deps.logger) deps.logger.error('[OutboundApi] direct relay error:', message);
    else console.error('[OutboundApi] direct relay error:', message);
    emitWebhookEvent({ kind: 'server.error', at: Date.now(), message });
    if (audit) audit.error = message;
    if (rlog) rlog.error = message;
    if (!res.headersSent) writeJsonError(res, 502, message);
    else res.destroy();
  }
}

/**
 * Native image fallback for a DISABLED Omnicross image runtime.
 *
 * Resolves the key's bound upstream (the Responses binding — the same axis the
 * text traffic takes) and, when that upstream natively speaks the images wire
 * (codex subscription / official OpenAI), relays the request VERBATIM with the
 * upstream's own credential. Returns `true` when the request was relayed; the
 * caller keeps its structured "unsupported" answer otherwise.
 *
 * Codex's built-in `image_gen` tool executes locally and POSTs to
 * `<provider>/images/generations`, so with the Omnicross image feature off this
 * is the ONLY path that keeps a codex-subscription user's image generation
 * working — the exact behavior the feature switch must not remove.
 */
async function resolveImagePassthroughForRequest(args: {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  deps: OutboundApiDeps;
  verified: VerifiedKey;
  config: OutboundRequestConfig;
  pinnedBindingId: string | undefined;
  action: NativeImageAction;
  audit: AuditCaptureContext | null;
  rlog?: RequestLogContext;
}): Promise<boolean> {
  const { req, res, deps, verified, config, pinnedBindingId, action, audit, rlog } = args;
  const binding = candidateGatewayBindings(config.bindings, verified.id, 'responses', pinnedBindingId)[0];
  const target = binding?.target ?? verified.boundUpstream;
  if (!target) return false;

  // The body is read ONCE here: the images operations never reached their own
  // reader (the runtime declined), so the stream is still fresh.
  const rawBody = await readBody(req);
  let model = '';
  try {
    const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    if (typeof parsed.model === 'string') model = parsed.model;
  } catch {
    /* not JSON — relay the bytes as-is */
  }
  if (audit) audit.setRequestBody(rawBody);

  const endpointConfig = binding
    ? gatewayBindingToEndpointConfig(binding, model || undefined)
    : { endpoint: 'responses' as const, useSubscription: target.kind !== 'provider' };
  const plan = await resolveNativeImagePassthrough({
    target,
    endpointConfig,
    llmConfig: deps.llmConfig,
    action,
    model: model || 'gpt-image-2',
    sessionKey: `outbound:images:${verified.id}`,
    clientHeaders: req.headers,
  });
  if (!plan) return false;

  try {
    const upstream = await fetchUpstream(
      plan.url,
      {
        method: 'POST',
        headers: plan.headers,
        body: rawBody,
        signal: requestLifecycleSignal(req, res),
      },
      {
        providerId: plan.providerId,
        ...(rlog
          ? { onUpstreamError: (info: { status: number; body: string }) => { rlog.upstreamError = info.body; } }
          : {}),
      },
    );
    if (audit) audit.provider = plan.providerId;
    if (rlog) rlog.provider = plan.providerId;

    const responseHeaders: Record<string, string> = {};
    const contentType = upstream.headers.get('content-type');
    if (contentType) responseHeaders['Content-Type'] = contentType;
    res.writeHead(upstream.status, responseHeaders);
    if (!upstream.body) {
      res.end();
      return true;
    }
    const bodyStream = Readable.fromWeb(
      upstream.body as unknown as import('node:stream/web').ReadableStream<Uint8Array>,
    );
    bodyStream.on('error', () => {
      res.destroy();
    });
    bodyStream.pipe(res);
    await new Promise<void>((resolve) => {
      res.once('close', resolve);
    });
    return true;
  } catch (err) {
    const message = serializeError(err);
    if (audit) audit.error = message;
    if (rlog) rlog.error = message;
    if (!res.headersSent) writeJsonError(res, 502, message);
    else res.destroy();
    return true;
  }
}

/** Serve the models visible to this key in the OpenAI `GET /v1/models` shape. */
async function writeModelsList(
  res: http.ServerResponse,
  llmConfig: OutboundApiDeps['llmConfig'],
  config: OutboundRequestConfig,
  apiKeyId: string,
  allowedEndpoints: readonly OutboundPermission[] | undefined,
  imageModels: readonly string[] = [],
  /** The key's direct passthrough provider (its catalog joins the union). */
  directTarget?: GatewayBindingTarget | null,
  /** Optional route pin (`x-omnicross-binding-id`): list only that route. */
  pinnedBindingId?: string,
): Promise<void> {
  const modelIds: string[] = [];
  for (const endpoint of MODEL_LIST_ENDPOINTS) {
    if (allowedEndpoints && !allowedEndpoints.includes(endpoint)) continue;
    for (const binding of candidateGatewayBindings(config.bindings, apiKeyId, endpoint, pinnedBindingId)) {
      if (binding.modelMode === 'passthrough') {
        await pushTargetCatalog(llmConfig, binding.target, (id) => modelIds.push(id));
        continue;
      }
      if (binding.modelMappings?.length) {
        modelIds.push(
          ...binding.modelMappings
            .map((mapping) => mapping.source.trim())
            .filter((source) => source !== '' && !source.includes('*')),
        );
        // A wildcard mapping routes ANY client model id — the target's whole
        // servable catalog is therefore client-facing and joins the list, and
        // so does the wildcard's own TARGET id (always reachable by name).
        if (hasWildcardMapping(binding)) {
          await pushTargetCatalog(llmConfig, binding.target, (id) => modelIds.push(id));
          for (const mapping of binding.modelMappings ?? []) {
            if (!mapping.source.includes('*') || mapping.target.trim() === '') continue;
            modelIds.push(parseModelRef(mapping.target)?.modelId ?? mapping.target.trim());
          }
        }
        continue;
      }
      const endpointConfig = gatewayBindingToEndpointConfig(binding);
      const refs: string[] = [];
      if (endpointConfig.endpoint === 'chat') refs.push(...(endpointConfig.models ?? []));
      else if (endpointConfig.endpoint === 'messages' || endpointConfig.endpoint === 'responses') {
        refs.push(...Object.values(endpointConfig.modelMap ?? {}));
      } else {
        if (endpointConfig.defaultModel) refs.push(endpointConfig.defaultModel);
        if (endpointConfig.backgroundModel) refs.push(endpointConfig.backgroundModel);
      }
      modelIds.push(
        ...refs
          .map((ref) => parseModelRef(ref)?.modelId)
          .filter((modelId): modelId is string => modelId !== undefined),
      );
    }
  }
  // DIRECT TIER: the key's direct passthrough provider contributes its catalog
  // to the union (the verbatim fallback serves any of these models).
  if (directTarget?.kind === 'provider') {
    modelIds.push(...(await passthroughProviderModelIds(llmConfig, directTarget.providerId)));
  }
  // Image models arrive pre-filtered by the runtime (route keys × fresh
  // per-provider evidence — multi-provider-image-generation 6.1); the retired
  // gpt-image-2-only hardcode is gone.
  modelIds.push(...imageModels);
  const seen = new Set<string>();
  const data = modelIds
    .filter((modelId) => {
      if (seen.has(modelId)) return false;
      seen.add(modelId);
      return true;
    })
    .map((modelId) => ({ id: modelId, object: 'model', owned_by: 'omnicross' }));
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ object: 'list', data }));
}

/** Read the full request body as a string (used to detect the role). */
function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/**
 * Rewrite the forwarded request so the shared `routeRequest()` authenticates by
 * the freshly minted route token. `routeRequest` reads `Authorization` first
 * then `x-goog-api-key`; we set `authorization` to the token and clear the
 * Gemini header so there's no ambiguity. The external key never reaches the
 * shared dispatch.
 */
function shimAuthHeader(req: http.IncomingMessage, routeToken: string): void {
  req.headers['authorization'] = `Bearer ${routeToken}`;
  delete req.headers['x-goog-api-key'];
  delete req.headers['x-api-key'];
}

/** Remove the external named-key credential before trusted local Images dispatch. */
function stripPresentedAuthHeaders(req: http.IncomingMessage): void {
  delete req.headers['authorization'];
  delete req.headers['x-goog-api-key'];
  delete req.headers['x-api-key'];
}

/**
 * Minimal structural route for extension dispatch. Images runtime resolution
 * trusts only `apiKeyId`; provider/model/account policy comes from the pinned
 * runtime generation rather than caller headers or text-route bindings.
 */
function trustedImageRoute(apiKeyId: string): RouteContext {
  return {
    sessionId: `outbound:images:${apiKeyId}`,
    targetProviderFormat: 'openai-responses',
    model: 'image-runtime-configured',
    apiKeyId,
    ingressFormat: 'openai-responses',
    authMode: 'subscription',
  };
}

/**
 * Handle one outbound request end-to-end. `deps` carries the shared proxy +
 * llmConfig; `config` is the live per-endpoint routing config.
 */
export async function handleOutboundRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  deps: OutboundApiDeps,
  config: OutboundRequestConfig,
  rateLimiter: OutboundRateLimiter,
  serialQueue: UserMessageSerialQueue,
  concurrencyGate: OutboundConcurrencyGate,
  /**
   * Redeem-attempt limiter (voucher-redemption #9). OPTIONAL so existing callers
   * (tests) that predate vouchers compile unchanged; the real server always
   * supplies its own instance. A caller that omits it AND sends a `/redeem`
   * request falls back to a lazily-constructed shared limiter.
   */
  redeemLimiter?: OutboundRateLimiter,
  /**
   * Per-key redeem mutex (voucher-redemption #9, MJ1 fix). OPTIONAL; the handler
   * falls back to a process-shared instance when omitted (tests). The real server
   * supplies its own so serialization spans concurrent requests.
   */
  redeemMutex?: KeyedMutex,
): Promise<void> {
  // One clock for the whole request so expiry / rate / quota agree.
  const now = Date.now();

  // ANTHROPIC-PROTOCOL MARK (claude-api-routing-errors, design D4). Classify
  // the path FIRST — before auth — so every LOCAL error on a `/v1/messages*`
  // request (incl. the 401/429 below) carries the Anthropic error envelope an
  // Anthropic SDK can type-parse. Method is deliberately ignored: a
  // `GET /v1/messages` gets an Anthropic-shaped 404 (harmless, more uniform).
  // The classification result also drives the count_tokens bypass below.
  // Relay paths never consult the mark — upstream errors stay verbatim.
  const anthropicPathClass = classifyAnthropicMessagesPath(req.url);
  const isCountTokens = anthropicPathClass === 'count_tokens';
  const classifiedOperation = classifyOpenAIOperation(req.method, req.url);
  const imageOperation = classifiedOperation?.policyFamily === 'images'
    ? classifiedOperation
    : null;
  if (anthropicPathClass !== null) markAnthropicProtocolResponse(res);
  // R9 (claude-api-experience-extras): with the proxy ENABLED, the usage route
  // also takes the Anthropic error envelope (auth 401 / unbound 404). GATED so
  // config-off keeps the path byte-identical (never marked, never handled).
  const proxyOauthUsageEnabled = config.anthropic?.proxyOauthUsage === true;
  const isOauthUsagePath = proxyOauthUsageEnabled && isAnthropicOauthUsagePath(req.url);
  if (isOauthUsagePath) markAnthropicProtocolResponse(res);

  // AUDIT (request-audit-log, design D5). Gated inside `beginAuditCapture` on the
  // core capture-config slot: audit-disabled ⇒ `null` (one slot read, no work,
  // zero regression). When enabled it registers a `res.close` listener that emits
  // the record fire-and-forget at response end, covering EVERY exit path below
  // (incl. the 401/429/402/403 early-returns). The handler enriches it (keyId /
  // model / provider / body / error) as it progresses. NEVER captures headers.
  const audit = beginAuditCapture(req, res, now, {
    suppressBodies: imageOperation !== null,
  });
  // REQUEST LOG (request-logging P0) — the ALWAYS-ON access log. Unlike the
  // audit capture above this is NOT gated on the audit config: one line per
  // request with method/path/status/latency (+ keyId/provider/model/reason as
  // the handler progresses) so a bug-report log answers "what happened to my
  // request" without reading a second store.
  const rlog = beginRequestLogging(req, res, now, deps.logger);

  // BILLING (billing-event-stream, design D4). Gated inside `beginBillingCapture`
  // on the core billing-config slot: billing-disabled ⇒ `null` (one slot read, no
  // work, zero regression). When enabled it registers a `res.close` listener that
  // emits a metered-fact event fire-and-forget at response end — but ONLY for a
  // BILLABLE request (one that produced usage), reusing the already-computed cost.
  // The handler enriches it (keyId / model / provider / authMode) as it progresses.
  const billing = beginBillingCapture(req, res, now);

  // 1. AUTH — external named API key (enforced on every request incl. loopback).
  // Reason-bearing (outbound-key-policy): an expired / not-yet-valid key is a
  // 401 (OQ1), same status as a missing/disabled/revoked key. First use of an
  // activation-mode key stamps its activation inside `verifyKey` (best-effort).
  const presented = extractPresentedKey(req);
  const verification = await verifyKey(deps.db, presented, now);
  if (verification.status !== 'ok') {
    rlog.reason = verification.status === 'expired' ? 'auth-expired' : 'auth-invalid';
    writeJsonError(
      res,
      401,
      verification.status === 'expired' ? 'API key has expired' : 'Invalid or missing API key',
    );
    return;
  }
  const verified = verification.key;
  if (audit) audit.keyId = verified.id;
  rlog.keyId = verified.id;
  if (billing) billing.keyId = verified.id;
  // Route pin (route-pinned Codex launches): narrows this key's candidate
  // routes to the one named by the header, everywhere candidates are computed.
  const pinnedBindingId = readBindingPin(req.headers);
  // UPSTREAM ROUTING MODEL: a migrated key's binding is AUTHORITATIVE — the
  // key is served only by its derived (`keyup:<id>:*`) bindings, never by
  // legacy stored routes. Zero derived bindings ⇒ zero candidates ⇒ the
  // pre-body gate answers with the actionable 403.
  if (verified.upstreamBinding) {
    const derivedPrefix = `keyup:${verified.id}:`;
    config = {
      ...config,
      bindings: (config.bindings ?? []).filter((binding) => binding.id.startsWith(derivedPrefix)),
    };
  }

  if (verified.loopbackOnly && !isLoopbackPeer(req.socket?.remoteAddress)) {
    rlog.reason = 'loopback-only-key';
    writeJsonError(res, 403, 'This integration key is restricted to loopback clients');
    return;
  }

  // 1a. VOUCHER REDEEM (voucher-redemption #9, design D1). A key-authenticated
  // `POST /redeem` applies a card's value to THIS verified key. Handled right
  // after auth (the key is now known) and BEFORE the traffic rate-limit / endpoint
  // select — redemption is NOT relay traffic and carries its OWN attempt limiter
  // (design D6). The redeem code is a CREDENTIAL: the handler hashes it, never logs
  // it, and this branch returns before any request body is stashed for audit, so
  // the plaintext code never reaches the audit/billing capture.
  if (isRedeemRequest(req.method, req.url)) {
    if (verified.kind === 'integration') {
      rlog.reason = 'redeem-not-allowed';
      writeJsonError(res, 403, 'Integration keys cannot redeem vouchers');
      return;
    }
    await handleVoucherRedeem(
      req,
      res,
      deps,
      config.voucher?.enabled === true,
      redeemLimiter ?? getFallbackRedeemLimiter(),
      verified.id,
      presented ?? '',
      now,
      redeemMutex,
    );
    return;
  }

  // 2. RATE LIMIT — per-key window when the key configures one (else 60/60s).
  const decision = rateLimiter.check(verified.id, now, verified.rateLimit);
  if (!decision.allowed) {
    rlog.reason = 'rate-limit';
    writeJsonError(res, 429, 'Rate limit exceeded', {
      'Retry-After': String(decision.retryAfterSeconds),
    });
    return;
  }

  // 2-DIRECT. DIRECT UPSTREAM (key→upstream binding) — an ADDITIVE layer that
  // COEXISTS with the downstream routes (they are not disabled by it):
  //
  //  - A `provider` target is a VERBATIM FALLBACK TIER under the routes. A
  //    request some route can serve (endpoint + model matched) is served by
  //    that route through the normal pipeline — so one key can mix a direct
  //    Responses upstream with a translated Anthropic route, or a mapped route
  //    on the same endpoint (the route takes ITS models, the direct tier takes
  //    the rest). Anything UNROUTED — an endpoint with no route for this key,
  //    a model outside a route's list, or a path this gateway does not itself
  //    implement — is relayed VERBATIM to the provider: method, path, query,
  //    and body pass through with only the auth headers swapped. No protocol
  //    translation, model mapping, or usage metering runs on that tier.
  //    `GET /v1/models` stays the gateway's OWN rendered list (the union of
  //    what the routes advertise plus the direct provider's catalog), because
  //    a multi-upstream key must not get a single upstream's raw list.
  //
  //  - A claude/kimi SUBSCRIPTION target (account / account-group /
  //    account-pool) rides the messages pipeline instead: the config below
  //    gains ONE synthesized passthrough binding at the LOWEST precedence
  //    (priority 1000), so an operator-managed messages route still wins and
  //    the subscription serves everything else through its same-format
  //    VERBATIM relay (byte-for-byte body, OAuth swapped + auto-refreshed,
  //    account scheduling, fingerprint replay, usage metering intact).
  //
  // Per-key rate limit + revocation/expiry (above) and the per-key concurrency
  // ceiling still apply to both flavors.
  const directProvider =
    verified.boundUpstream?.kind === 'provider' && !verified.upstreamBinding
      ? verified.boundUpstream
      : null;
  if (verified.boundUpstream && !directProvider && !verified.upstreamBinding) {
    config = {
      ...config,
      bindings: [
        ...(config.bindings ?? []),
        directUpstreamBinding(verified.boundUpstream, verified.id, 1000),
      ],
    };
  }

  // 2a. USAGE PROXY (R9, claude-api-experience-extras) — placed AFTER auth +
  // rate limit, BEFORE models-list/endpoint select. A PURE-CACHE read of the
  // shared Claude allowance store: zero upstream calls, zero refreshes (the
  // daemon's background scheduler keeps the cache warm; a cold/stale cache
  // renders as `utilization: null` windows). Never enters the concurrency gate.
  if (isOauthUsagePath) {
    if (req.method !== 'GET') {
      writeJsonError(res, 404, `Unsupported: ${req.method} ${req.url}`);
      return;
    }
    handleOauthUsageProxy(res, config, verified.id);
    return;
  }

  // 2b. IMAGES OWN-BODY DISPATCH. The shared classifier identifies the two
  // closed Images operations. Explicit Images permission is required even for
  // legacy unrestricted rows, whose effective permissions remain text-only.
  // This branch intentionally precedes text binding, cost/model policy, generic
  // concurrency, JSON buffering/replay, and text ingress. The registered image
  // contribution receives the original request stream after the external named
  // key headers have been removed from its trusted local context.
  if (imageOperation) {
    if (!verified.allowedEndpoints.includes('images')) {
      rlog.reason = 'endpoint-not-allowed';
      writeJsonError(res, 403, 'API key is not allowed to access this endpoint');
      return;
    }
    // The registered image contributions stay installed while the runtime is
    // DISABLED (they answer 501 themselves), so availability is consulted
    // BEFORE dispatch — otherwise the runtime's own refusal would win over the
    // native passthrough below.
    const imageRuntimeEnabled = deps.proxyDeps.imageRuntimeEnabled?.() ?? true;
    const registry = deps.proxyDeps.openAIOperationRegistry;
    let handled = false;
    if (imageRuntimeEnabled && registry) {
      stripPresentedAuthHeaders(req);
      handled = await registry.dispatch({
        operation: imageOperation,
        request: req,
        response: res,
        route: trustedImageRoute(verified.id),
        deps: deps.proxyDeps,
      });
    }
    if (!handled) {
      // The Omnicross image runtime is not serving (the feature switch is off
      // or no runtime is registered). That must not kill an upstream that
      // speaks images NATIVELY — codex's own `image_gen` tool calls
      // `<provider>/images/generations` and lands here. Relay verbatim to a
      // codex-subscription account or the official OpenAI API; every other
      // target keeps the structured "not available" answer.
      const passthrough = await resolveImagePassthroughForRequest({
        req,
        res,
        deps,
        verified,
        config,
        pinnedBindingId,
        action: imageOperation.id === 'images.edit' ? 'edit' : 'generate',
        audit,
        rlog,
      });
      if (passthrough) return;
      writeOpenAIOperationError(res, unsupportedOpenAIOperation(imageOperation));
      return;
    }
    return;
  }

  // 2c. CODEX SEARCH ROUTE (plan 阶段5 / §8.2). Detected BEFORE endpoint select
  // so it never reaches the generic 404 at the bottom of this function — the
  // exact failure the plan calls out and §15 forbids. Placed after auth + rate
  // limit like every other route, and before the models list so an operator
  // cannot accidentally shadow it. Default mode `off` answers a structured
  // `unsupported_capability`; `managed` executes through the shared runtime.
  //
  // Search follows the normal configured audit policy for request bodies.
  //
  // GATING for managed search: this branch checks no `allowedEndpoints`
  // permission, unlike Images. Search is not one of the four text endpoints and
  // inventing a fifth permission value would ripple through the key schema, the
  // admin surface and every stored key for a capability that is OFF by default
  // and enabled process-wide by an operator editing config. The gate is
  // therefore the MODE, not the key. Per-key gating is a real option if search
  // ever becomes on-by-default; it is recorded as an open decision rather than
  // an oversight (behavior-comparison-report.md §5.6).
  const codexSearch = isCodexSearchRequest(req.method, req.url);
  const nativeCodexSearch = codexSearch && config.search?.modes.codex === 'native';
  // Native search uses the same authorized Responses binding, account/key
  // selection, quotas, and concurrency gate as this client's model requests.
  if (codexSearch && !nativeCodexSearch) {
    await handleCodexSearchRequest(req, res, {
      mode: config.search?.modes.codex ?? DEFAULT_SEARCH_FRONTEND_MODES.codex,
      runtime: deps.searchRuntime ?? null,
      // This handler EXECUTES rather than relays, and `handleOutboundRequest`
      // has no signal of its own to hand down, so it builds one. Without it a
      // client that hangs up mid-search keeps its query walking the remaining
      // fallback providers — egress after cancellation.
      signal: requestLifecycleSignal(req, res),
      onRequestBody: (raw, parsed) => {
        if (!audit) return;
        audit.setRequestBody(raw);
        // The session key is what `AuditWriter.appendBody` requires before it
        // will persist a body at all — the missing link that dropped all 11
        // baselined `/v1/alpha/search` bodies.
        audit.sessionKey = deriveAuditSessionKey(parsed, req.headers, {
          fallbackKey: verified.id,
          endpoint: 'search',
        });
      },
    });
    return;
  }

  // 3a. CODEX-NATIVE CATALOG (model-name-visibility). The managed Codex
  // integration's `model_catalog_url` points here; Codex fetches it at runtime
  // (command-auth discovery) and merges the response into its bundled catalog.
  // Same authorization rule as the models list — discovery metadata, not a
  // chat-only operation; a key may discover for any endpoint it can use.
  if (req.method === 'GET' && isCodexModelCatalogRequest(req.url)) {
    if (verified.allowedEndpoints && verified.allowedEndpoints.length === 0) {
      rlog.reason = 'endpoint-not-allowed';
      writeJsonError(res, 403, 'API key is not allowed to access this endpoint');
      return;
    }
    const catalog = config.modelNaming?.realNames === true
      ? buildCodexModelCatalog(
          await collectRealModelEntries(
            deps.llmConfig,
            config,
            verified.id,
            verified.allowedEndpoints,
            verified.boundUpstream,
            pinnedBindingId,
          ),
        )
      : EMPTY_CODEX_MODEL_CATALOG;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(catalog));
    return;
  }

  // 3. ENDPOINT SELECT. `GET <base>/models` is shared discovery metadata rather
  // than a chat-only operation. A scoped key may discover models for any endpoint
  // it can use, but never sees models belonging only to another endpoint.
  if (req.method === 'GET' && isModelsListRequest(req.url)) {
    if (verified.allowedEndpoints && verified.allowedEndpoints.length === 0) {
      rlog.reason = 'endpoint-not-allowed';
      writeJsonError(res, 403, 'API key is not allowed to access this endpoint');
      return;
    }
    // The capability-gated image models join BOTH shapes: client keys hold
    // every permission now, so the auto shape no longer encodes client
    // orientation — an OpenAI-SDK user listing models to find the image model
    // must see it even when their key's auto shape is Anthropic.
    let imageModels: readonly string[] = [];
    if (verified.allowedEndpoints.includes('images') && deps.imageModelCatalog) {
      try {
        imageModels = await deps.imageModelCatalog.listAvailableModels(verified.id);
      } catch {
        // Discovery is fail-closed: capability inspection never breaks the list route.
      }
    }
    // model-name-visibility: `realNames` swaps BOTH shapes onto the real
    // name-addressable upstream ids (see collectRealModelEntries).
    const realNames = config.modelNaming?.realNames === true;
    // R4: a messages-authorized key (auto) gets the Anthropic list shape so
    // Anthropic SDK `models.list()` parses and Claude Code's gateway discovery
    // sees the CLIENT-visible aliases; other keys keep the OpenAI shape.
    if (
      resolveModelsShape(config.anthropic?.modelsShape, verified.allowedEndpoints) === 'anthropic'
    ) {
      if (realNames) {
        await writeRealModelsListAnthropic(
          res,
          deps.llmConfig,
          config,
          verified.id,
          verified.allowedEndpoints,
          parseModelsLimit(req.url),
          verified.boundUpstream,
          pinnedBindingId,
          imageModels,
        );
      } else {
        await writeModelsListAnthropic(
          res,
          deps.llmConfig,
          config,
          verified.id,
          verified.allowedEndpoints,
          parseModelsLimit(req.url),
          verified.boundUpstream,
          pinnedBindingId,
          imageModels,
        );
      }
    } else {
      if (realNames) {
        await writeRealModelsList(
          res,
          deps.llmConfig,
          config,
          verified.id,
          verified.allowedEndpoints,
          imageModels,
          verified.boundUpstream,
          pinnedBindingId,
        );
      } else {
        await writeModelsList(
          res,
          deps.llmConfig,
          config,
          verified.id,
          verified.allowedEndpoints,
          imageModels,
          verified.boundUpstream,
          pinnedBindingId,
        );
      }
    }
    return;
  }
  const endpoint = nativeCodexSearch ? 'responses' : selectEndpoint(req.method, req.url);
  if (!endpoint) {
    // No gateway endpoint matches — a direct-bound key still relays the path
    // VERBATIM to its provider (the transparent-proxy tier); the upstream's
    // own 404 answers, not this server's.
    if (directProvider) {
      await relayDirectUpstream(req, res, deps, verified, config, concurrencyGate, audit, undefined, rlog);
      return;
    }
    writeJsonError(res, 404, `Unsupported: ${req.method} ${req.url}`);
    rlog.reason = 'unsupported-path';
    return;
  }
  // A direct-bound key's binding IS the authorization (the provider flavor
  // bypasses this check entirely); the messages flavor serves whatever its
  // upstream natively speaks, so the four-endpoint permission vocabulary
  // would only produce a confusing 403 here.
  if (verified.allowedEndpoints && !verified.boundUpstream && !verified.allowedEndpoints.includes(endpoint)) {
    rlog.reason = 'endpoint-not-allowed';
    writeJsonError(res, 403, 'API key is not allowed to access this endpoint');
    return;
  }
  // Routing lives entirely in the downstream routes: a key with no enabled route
  // on this endpoint can never be served — UNLESS the direct tier can relay it.
  // (The route pin applies here too: a pin to a route this key cannot enter
  // leaves zero candidates, and the specific 503 below names the endpoint.)
  // UPSTREAM ROUTING MODEL: a key carrying an upstream binding that resolves
  // to nothing (explicit empty list / 'all' with no upstreams) is a DECISION,
  // not a misconfiguration — answer with an actionable 403, not the 503.
  if (
    candidateGatewayBindings(config.bindings, verified.id, endpoint, pinnedBindingId).length === 0 &&
    !directProvider
  ) {
    if (verified.upstreamBinding) {
      writeJsonError(
        res,
        403,
        'this key has no upstream bound — bind one on the Access Keys page (or set the key to all upstreams)',
      );
      return;
    }
    writeJsonError(res, 503, `endpoint '${endpoint}' has no downstream route for this key`);
    return;
  }

  // 3a. COST QUOTA (outbound-key-policy, design D4). Runs ONLY when the key has a
  // cost limit AND the host wired a spend reader — a policy-less key (or a
  // tracker-less embedder/test) does zero work here (byte-identical). Placed
  // after endpoint validation so `GET /v1/models` + non-POST early-return above
  // never trigger a quota computation. The 402 body names ONLY this key's
  // exceeded scope + its own limit/spend — never any other key's data.
  if (verified.costLimits && deps.keySpendTracker) {
    const spend = await deps.keySpendTracker.getSpend(verified.id, now);
    const quota = checkKeyQuota(verified.costLimits, spend);
    if (!quota.allowed) {
      // webhook-notifications D3: fire the quota-exceeded event ALONGSIDE the 402
      // (fire-and-forget — a no-op unless a sink is wired). Secret-free: keyId +
      // this key's own scope/limit/spend.
      emitWebhookEvent({
        kind: 'key.quotaExceeded',
        at: now,
        keyId: verified.id,
        scope: quota.scope,
        limitUsd: quota.limitUsd,
        spentUsd: quota.spentUsd,
      });
      writeCostLimitError(res, quota.scope, quota.limitUsd, quota.spentUsd);
      return;
    }
    // webhook-notifications D3 (Phase 2): fire quota-WARNING once per window when a
    // scope crosses the warn ratio but is not yet exceeded (deduped per window so
    // it doesn't spam every request past 80%).
    for (const warn of computeQuotaWarnings(verified.costLimits, spend)) {
      if (markQuotaWarnedOnce(verified.id, warn.scope, warn.windowStart)) {
        emitWebhookEvent({
          kind: 'key.quotaWarning',
          at: now,
          keyId: verified.id,
          scope: warn.scope,
          limitUsd: warn.limitUsd,
          spentUsd: warn.spentUsd,
        });
      }
    }
  }

  // 3b. CONCURRENCY GATE (design D-WIRE-1/2). Placed AFTER endpoint validation so
  // `GET /v1/models` + non-POST early-return above and never engage the gate.
  // Keyed by `verified.id`; the gate is bypassed entirely when the key has no
  // positive `maxConcurrency`. The acquired slot is held to request end and
  // released idempotently from BOTH the dispatch `finally` AND a `res.close`
  // listener to prevent slot leaks; a still-WAITING acquisition is cancelled
  // when the client disconnects mid-queue. count_tokens requests SKIP the gate
  // entirely (a free endpoint — it must never queue behind generation).
  const concurrencyLimit = verified.maxConcurrency;
  let releaseConcurrency: (() => void) | null = null;
  if (!isCountTokens && typeof concurrencyLimit === 'number' && concurrencyLimit > 0) {
    const cq = config.concurrencyQueue ?? DEFAULT_CONCURRENCY_QUEUE;
    const acquisition = concurrencyGate.acquire(verified.id, concurrencyLimit, {
      maxQueueSizeFactor: cq.maxQueueSizeFactor,
      minQueueSize: cq.minQueueSize,
      waitTimeoutMs: cq.waitTimeoutMs,
    });
    // Cancel the queued wait if the client disconnects before the grant.
    const cancelOnClose = (): void => acquisition.cancel();
    res.once('close', cancelOnClose);
    let slot: GateSlot;
    try {
      slot = await acquisition.granted;
    } catch (err) {
      res.removeListener('close', cancelOnClose);
      if (isConcurrencyRejection(err)) {
        writeJsonError(res, 429, 'Concurrency limit exceeded', { 'Retry-After': '5' });
        return;
      }
      throw err;
    }
    // Granted: stop cancelling-on-close, switch to release-on-close. The core
    // slot's `release()` is idempotent, so the finally + close double-fire is
    // safe and never double-decrements.
    res.removeListener('close', cancelOnClose);
    const release = (): void => slot.release();
    releaseConcurrency = release;
    res.once('close', release);
  }

  // Everything from here (body read → resolveRoute → serial → dispatch) runs
  // inside the concurrency finally so a routing error or a serial-queue timeout
  // after the acquire still frees the held slot.
  try {
    // 4. ROLE + ROUTE. Read the body to detect role, then re-feed it downstream.
    const ingressFormat = endpointToIngressFormat(endpoint);
    const rawBody = await readBody(req);
    let parsedBody: Record<string, unknown> = {};
    try {
      parsedBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    } catch {
      rlog.reason = 'invalid-json';
      writeJsonError(res, 400, 'Invalid JSON in request body');
      return;
    }
    // AUDIT: stash the raw request body (a no-op unless `captureBodies`). Captured
    // even for a routing error below so the audited request is complete. The
    // session key shards the body store and anchors its per-turn delta chain, so
    // it is derived here — the first point a parsed body exists.
    if (audit) {
      audit.setRequestBody(rawBody);
      audit.sessionKey = deriveAuditSessionKey(parsedBody, req.headers, {
        fallbackKey: verified.id,
        endpoint,
      });
    }

    // m4: Gemini carries its model in the URL path
    // (`/v1beta/models/<model>:generateContent`), not the body, so background-tier
    // detection would never fire. Inject the URL-derived model into the parsed
    // body (detection-only copy — `rawBody` is what gets replayed downstream).
    if (endpoint === 'gemini' && typeof parsedBody['model'] !== 'string') {
      const urlModel = extractGeminiModelFromUrl(req.url);
      if (urlModel) parsedBody['model'] = urlModel;
    }

    // pool-seam (omnicross-daemon-parity-poolseam, design D1/D2(a)): synthesize a
    // STABLE per-verified-key sessionId so the BYO ingress can seed a pool session
    // binding and 429/529/401/403 failover actually fires. Synthesize ONLY when
    // the pool is wired — pool-null embedders/tests keep `route.sessionId === null`
    // (byte-identical to pre-seam). The `outbound:` prefix is namespace-isolated
    // from real chat-session ids; `verified.id` is a small operator-controlled set,
    // so `sessionBindings` stays bounded (one binding per named key, not per
    // request — `sessionBindings` has no TTL).
    const requestedModel = extractRequestedModel(ingressFormat, parsedBody);
    const role =
      isKindMappedEndpoint(endpoint) || endpoint === 'chat'
        ? undefined
        : detectRequestRole(ingressFormat, parsedBody, {
            // Role detection precedes the route pick (the pick consumes the
            // role), so the hint is the union across the candidate routes.
            backgroundModelIds: candidateBackgroundModelIds(
              config.bindings,
              verified.id,
              endpoint,
              pinnedBindingId,
            ),
          });
    const bindingResolution = resolveGatewayBinding({
      bindings: config.bindings,
      apiKeyId: verified.id,
      endpoint,
      requestedModel,
      role,
      pinnedBindingId,
      matchOrder: config.upstreamMatchOrder,
    });
    // Unreachable in practice — the pre-body gate above already rejects a key
    // with no candidate route and no direct tier — but keeps the resolution total.
    if (bindingResolution.source === 'none') {
      if (directProvider) {
        await relayDirectUpstream(req, res, deps, verified, config, concurrencyGate, audit, rawBody, rlog);
        return;
      }
      writeJsonError(res, 503, `endpoint '${endpoint}' has no downstream route for this key`);
      return;
    }
    const effectiveEndpointConfig = bindingResolution.config;
    const bindingAffinitySuffix = `:${bindingResolution.binding.id}`;
    const sessionId = deps.proxyDeps.apiKeyPool
      ? `outbound:${verified.id}${bindingAffinitySuffix}`
      : null;

    // MAPPING EFFORT DEFAULT (model-mapping-effort): when the winning route's
    // model mapping pins a thinking level and the client expressed NO reasoning
    // intent of their own, stamp the ingress wire's native field onto the parsed
    // body and replay THAT downstream. One seam covers every dispatch path —
    // including the same-format verbatim relays — because the replayed bytes are
    // byte-equivalent to a client that sent the intent natively; capability
    // negotiation stays in the transformer-chain reasoning encoders. The audit
    // stash above keeps the ORIGINAL client bytes; the direct-tier fallback
    // below keeps the original `rawBody` (no mapping ⇒ no injection).
    // count_tokens skips it — a thinking level never changes a token count.
    let replayBody = rawBody;
    if (
      !isCountTokens && !nativeCodexSearch &&
      effectiveEndpointConfig.reasoningEffort &&
      injectMappingEffortDefault(endpoint, effectiveEndpointConfig.reasoningEffort, parsedBody)
    ) {
      replayBody = JSON.stringify(parsedBody);
    }

    // D2: dispatch the classifier by endpoint CLASS. The kind-mapped endpoints
    // (`messages`/`responses`) route by model KIND and carry the client's original
    // requested id through to the response `model` passthrough; the list-mapped
    // `chat` endpoint matches the requested id against its configured model list;
    // the role-based `gemini` endpoint keeps detecting default/background.
    const hostedImageGenerationAllowed = verified.allowedEndpoints.includes('images');
    // For a MAPPED chat route the model mapping already resolved the client's
    // alias (exact or wildcard) to the upstream target — `routeCanServe` gated on
    // exactly that — so the list match below must see the TARGET, not the alias;
    // otherwise a renamed alias (`gpt-5.6-sol-xhigh` → `gpt-5.6-sol`) 404s against
    // the single-entry list. Kind-mapped endpoints keep the CLIENT id (it selects
    // the kind and drives the response `model` passthrough rewrite); a mapped
    // binding whose mapping does NOT match falls back to the client id so the
    // legacy per-request 404 behavior is preserved.
    const listResolvedModel =
      endpoint === 'chat' && bindingResolution.binding.modelMode === 'mapped'
        ? resolveGatewayModelMappingRow(bindingResolution.binding.modelMappings, requestedModel)?.target ?? requestedModel
        : requestedModel;
    const resolved =
      isKindMappedEndpoint(endpoint) || endpoint === 'chat'
        ? await resolveRoute({
            config: effectiveEndpointConfig,
            ingressFormat,
            llmConfig: deps.llmConfig,
            sessionId,
            // The id the route resolves against: the client's ORIGINAL id for
            // kind-mapped endpoints (it selects the kind AND is stamped onto
            // `route.requestedModel`), the mapping-resolved target for chat.
            requestedModel: listResolvedModel,
            // Attribution: stamp the verified named-key id onto the route.
            apiKeyId: verified.id,
            hostedImageGenerationAllowed,
          })
        : await resolveRoute({
            config: effectiveEndpointConfig,
            role,
            ingressFormat,
            llmConfig: deps.llmConfig,
            sessionId,
            // Attribution: stamp the verified named-key id onto the route.
            apiKeyId: verified.id,
            hostedImageGenerationAllowed,
          });
    if (!resolved.ok) {
      // DIRECT-TIER FALLBACK: the routes cannot serve THIS request (no route on
      // the endpoint for this key, or the requested model is outside a route's
      // list/mappings). A direct-bound key relays the request VERBATIM to its
      // provider instead of erroring — the route keeps its models, the direct
      // tier takes everything else. A key with NO direct binding keeps the
      // per-request error unchanged.
      if (directProvider) {
        await relayDirectUpstream(req, res, deps, verified, config, concurrencyGate, audit, rawBody, rlog);
        return;
      }
      writeJsonError(res, resolved.error.status, resolved.error.message);
      return;
    }
    // AUDIT: record the RESOLVED upstream model + provider (post kind-mapping).
    if (audit) {
      audit.model = resolved.route.model;
      audit.provider = resolved.route.providerId;
    }
    rlog.model = resolved.route.model;
    rlog.provider = resolved.route.providerId;
    // BILLING: stamp the RESOLVED model + provider + the re-auth mode the request
    // billed under (byo vs subscription) onto the metered-fact context.
    if (billing) {
      billing.model = resolved.route.model;
      billing.provider = resolved.route.providerId;
      billing.authMode = resolved.route.authMode;
    }

    // 4a. MODEL RESTRICTION (outbound-key-policy #6, design D3/D4). Runs ONLY when
    // the key has restriction enabled (`verified.modelRestriction` is populated by
    // `verifyKey` only then) — a restriction-less key does zero work here
    // (byte-identical). Enforced on the RESOLVED upstream model (`route.model`,
    // post kind-mapping / list resolution), NOT the raw client string, so an
    // aliased/versioned id cannot bypass a block. Sits AFTER route resolution
    // (the resolved model only exists here) and BEFORE dispatch, so a disallowed
    // model is rejected before any upstream call. On a deny → 403 naming ONLY this
    // model + this key's mode (no other-key leak).
    if (verified.modelRestriction) {
      const modelDecision = checkModelAllowed(verified.modelRestriction, resolved.route.model);
      if (!modelDecision.allowed) {
        writeModelNotAllowedError(res, modelDecision.model, verified.modelRestriction.mode);
        return;
      }
    }

    // 4b. USER-MESSAGE SERIAL QUEUE (design D-WIRE-3/4). Keyed by the resolved
    // upstream account (`route.providerId`); engages ONLY when the queue is
    // enabled AND this is a real user-message turn (tool-loop / non-user turns
    // bypass so agent latency is preserved). The lock releases on RESPONSE START
    // (the wrapped `writeHead` below) with a finally backstop.
    let releaseSerial: (() => void) | null = null;
    const providerKey = resolved.route.providerId;
    if (
      config.userMessageQueue?.enabled &&
      providerKey &&
      !isCountTokens && !nativeCodexSearch &&
      isUserMessageRequest(endpoint, parsedBody)
    ) {
      const umq = config.userMessageQueue;
      try {
        const serialSlot = await serialQueue.acquire(providerKey, {
          waitTimeoutMs: umq.waitTimeoutMs,
          delayMs: umq.delayMs,
        });
        releaseSerial = () => serialSlot.release();
      } catch (err) {
        if (isSerialQueueTimeout(err)) {
          // Nothing has streamed yet (`res.headersSent` is false) → plain 503
          // JSON. The enclosing finally releases the held concurrency slot.
          writeJsonError(res, 503, 'User-message serial queue wait timed out');
          return;
        }
        throw err;
      }
    }

    // Release the serial lock on RESPONSE START so the next account request can
    // begin while this response streams. Wrap `res.writeHead` as a one-shot: the
    // FIRST call releases (seeding the `delayMs` gap) then restores + delegates
    // to the original. Format-agnostic — covers the Anthropic host-handler path
    // without threading a callback through the shared relay.
    if (releaseSerial) {
      const original = res.writeHead.bind(res) as http.ServerResponse['writeHead'];
      const releaseOnce = releaseSerial;
      res.writeHead = ((...args: Parameters<http.ServerResponse['writeHead']>) => {
        res.writeHead = original;
        releaseOnce();
        return (original as (...a: unknown[]) => http.ServerResponse)(...args);
      }) as http.ServerResponse['writeHead'];
    }

    // 5. DISPATCH — mint a route on the SHARED map, shim the auth header, delegate
    // to the existing routeRequest, and remove the route in a finally.
    const routeMap = deps.providerProxy.getRouteMap();
    // count_tokens requests carry the configured strategy mode + estimate
    // budget on the minted route (absent ⇒ 'auto' / estimator default);
    // Anthropic-protocol GENERATION requests additionally carry the PDF
    // extraction budget (translate-path document handling). All other requests
    // mint the route unchanged.
    // The upstream-error sink rides the ROUTE (per request), never `proxyDeps`:
    // the deps container's IDENTITY is load-bearing — `getResponsesAffinityStore`
    // keys its store by it (`WeakMap<object, …>`), so handing a shallow copy to
    // `routeRequest` gives every request its own empty store and a multi-turn
    // session's `previous_response_id` stops resolving (404). Same seam, and same
    // reason, as the per-request `suppressAuditBodies` callback below.
    const requestRoute = {
      ...resolved.route,
      upstreamErrorSink: (info: { status: number; body: string }): void => {
        // Only ever the upstream's own words, already truncated by the egress.
        rlog.upstreamError = info.body;
      },
      ...(audit ? { suppressAuditBodies: (): void => audit.suppressBodies() } : {}),
    };
    const token = routeMap.addRoute(
      isCountTokens
        ? {
            ...requestRoute,
            anthropicCountTokensMode: config.anthropic?.countTokens?.mode,
            anthropicCountTokensEstimateBudgetMs: config.anthropic?.countTokens?.estimateBudgetMs,
            anthropicPdfTextExtractionBudgetMs: config.anthropic?.pdfTextExtraction?.budgetMs,
          }
        : anthropicPathClass !== null
          ? {
              ...requestRoute,
              anthropicPdfTextExtractionBudgetMs: config.anthropic?.pdfTextExtraction?.budgetMs,
            }
          : requestRoute,
    );
    try {
      shimAuthHeader(req, token);
      // We consumed the request stream once to detect the role. Every shared
      // ingress consumer (`readBody` / the Anthropic delegation's own reader)
      // re-reads the body via `req.on('data'/'end')`, so replay the buffered
      // bytes through a fresh readable that carries the request's metadata.
      const replay = makeReplayRequest(req, replayBody);
      // PER-REQUEST deps: bind the upstream-error sink to THIS request's log
      // context so a 4xx/5xx from upstream lands on its line as
      // `upstreamError`, beside the key/provider/model it belongs to. The rest
      // of `proxyDeps` is a long-lived shared snapshot, so it is copied rather
      // than mutated (the same pattern `searchFrontendModes` uses below).
      await routeRequest(replay, res, routeMap, nativeCodexSearch
        ? {
            ...deps.proxyDeps,
            searchFrontendModes: {
              ...DEFAULT_SEARCH_FRONTEND_MODES,
              ...deps.proxyDeps.searchFrontendModes,
              codex: 'native',
            },
          }
        : deps.proxyDeps);
    } catch (err) {
      if (isBoundAccountSelectionError(err)) {
        const headers: Record<string, string> = {};
        if (err.status === 429 && err.resumeAt) {
          const resumeMs = Date.parse(err.resumeAt);
          if (Number.isFinite(resumeMs)) {
            headers['Retry-After'] = String(Math.max(1, Math.ceil((resumeMs - Date.now()) / 1000)));
          }
        }
        writeJsonError(
          res,
          err.status,
          boundAccountSelectionMessage(err.reason),
          headers,
          { code: err.code, reason: err.reason },
        );
        return;
      }
      const message = serializeError(err);
      // Relay request-dispatch error → injected logger when wired (honors level/
      // format/sink), else the legacy console.error (byte-identical fallback).
      if (deps.logger) deps.logger.error('[OutboundApi] dispatch error:', message);
      else console.error('[OutboundApi] dispatch error:', message);
      // webhook-notifications D3 (OQ3): a relay/dispatch FAILURE (thrown → 502) is a
      // REAL server error → fire the event (fire-and-forget; no-op unless a sink is
      // wired). Client 4xx early-returns above never reach here, so no 4xx noise.
      // The message is the already-sanitized `serializeError` string (no secrets).
      emitWebhookEvent({ kind: 'server.error', at: Date.now(), message });
      // AUDIT: record the sanitized failure message (redacted again at assembly).
      if (audit) audit.error = message;
      if (rlog) rlog.error = message;
      writeJsonError(res, isAccountAllowanceExhaustedError(err) ? 429 : 502, message);
    } finally {
      routeMap.removeRoute(token);
      // Backstop for paths that end the response without a `writeHead` (errors);
      // idempotent with the writeHead one-shot above.
      if (releaseSerial) releaseSerial();
    }
  } finally {
    if (releaseConcurrency) releaseConcurrency();
  }
}

/**
 * Build a fresh `IncomingMessage`-shaped readable that replays an
 * already-consumed body. The shared ingress parsers read the body via
 * `req.on('data'/'end')`; the original stream is already at EOF, so we back the
 * replay with a `Readable` carrying the buffered bytes and copy over the
 * request's `method` / `url` / `headers` / `socket` so downstream sees a valid
 * request. Streaming of the RESPONSE is unaffected — only the (already-buffered)
 * REQUEST body is replayed.
 */
function makeReplayRequest(
  req: http.IncomingMessage,
  rawBody: string,
): http.IncomingMessage {
  const buf = Buffer.from(rawBody, 'utf8');
  const readable = Readable.from(buf.length > 0 ? [buf] : []) as unknown as http.IncomingMessage;
  readable.method = req.method;
  readable.url = req.url;
  readable.headers = req.headers;
  readable.httpVersion = req.httpVersion;
  // The original request reached `end` before this replay was constructed, so
  // its buffered body is truthfully complete. `Readable.from()` has no
  // IncomingMessage completion metadata of its own; without this marker the
  // operation registry interprets the replay's normal auto-destroy `close` as
  // a client disconnect and aborts still-pending compact upstream work.
  readable.complete = true;
  readable.aborted = false;
  // The socket is referenced by some downstream loggers; reuse the live one.
  (readable as unknown as { socket: unknown }).socket = req.socket;
  return readable;
}
