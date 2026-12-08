/**
 * Shared contract types for the outbound API server (`outbound-api-server`).
 *
 * The outbound server is a SEPARATE long-lived HTTP listener (distinct from the
 * resident loopback `ProviderProxy`) that authenticates external callers via
 * named API keys and routes their requests through the EXISTING `provider-proxy`
 * ingress parsers + transformer — there is exactly one conversion stack.
 *
 * These types are kept in their own module so the server, router, auth, rate
 * limiter, role detection, and route resolver can share shapes without circular
 * imports.
 *
 * @module outbound-api/types
 */

import type http from 'node:http';

import type { ProxyConfig } from '@omnicross/contracts/account-tokens-types';
import type { AuditConfig } from '@omnicross/contracts/audit-types';
import type { BillingConfig } from '@omnicross/contracts/billing-types';
import type { ThinkLevel } from '@omnicross/contracts/completion-types';
import type { HealthReport } from '@omnicross/contracts/health-logging-types';
import type { VoucherConfig } from '@omnicross/contracts/voucher-types';
import type { WebhookConfig } from '@omnicross/contracts/webhook-types';

import type { ObjectStorageKind, ObjectStorageTarget } from '../object-storage/types';
import type { Logger } from '../ports/logger';
import type { ProviderConfigSource } from '../ports/provider-config-source';
import type { ProviderProxy } from '../provider-proxy';
import type { ProviderProxyDeps } from '../provider-proxy';
import type { CountTokensMode } from '../provider-proxy/ingress/anthropicCountTokens';
import type { BoundAccountFallbackPolicy } from '../pipeline/BoundAccountSelectionError';

import type { SearchApiProviderConfigs } from '../search/api/types';
import type { SearchFrontendModes } from '../search/frontends';
import type { SearchRuntime } from '../search/runtime';

import type { KeySpendReader } from './keySpendTracker';
import type { VoucherDb } from './voucher';

/** The four endpoints, 1:1 with the four wire-format ingress parsers. */
export type OutboundEndpoint = 'chat' | 'responses' | 'messages' | 'gemini';

/** Named-key authorization vocabulary. Images is deliberately not a text route. */
export type OutboundPermission = OutboundEndpoint | 'images';

export type HttpSearchProviderId =
  | 'http-bing' | 'http-duckduckgo' | 'http-startpage'
  | 'http-ecosia' | 'http-mojeek' | 'public';

export type SearchHttpProviderConfigs = Partial<Record<HttpSearchProviderId, { enabled?: boolean }>>;

/**
 * The persisted `search` section (plan §6.3).
 *
 * Deliberately small. It carries the four things assembly cannot invent —
 * which keyed providers exist, where they may egress, who executes per
 * frontend, and the runtime's default policy — and nothing else. The
 * provider-config SHAPES stay core-local (`@omnicross/core/search/api`); the
 * 阶段4 deferral of promoting them into `@omnicross/contracts` is left standing
 * because assembly turned out not to need it.
 *
 * **Secrets are values here, not references.** The
 * `search-provider:<id>:apiKey` secret-ref scheme Elftia uses is host-side and
 * belongs to the Phase-2 cutover; this phase reads what the config holds and
 * never prints it.
 */
export interface SearchServerConfig {
  /**
   * Per-frontend execution modes. Always total after normalization.
   *
   * **These do not all apply at the same moment.** `modes.codex` is read from
   * the live config on every request, so an admin PUT takes effect at once;
   * `modes.responses` / `modes.anthropic` are captured into the proxy deps at
   * bootstrap, as are `providers`, `egress` and `policy` (they build the ONE
   * runtime), so changing those requires a daemon restart. `doctor search`
   * prints this distinction rather than leaving an operator to discover it.
   */
  modes: SearchFrontendModes;
  /** Absent API providers and new HTTP engines are unconfigured; the original HTTP pair stays enabled. */
  providers: SearchApiProviderConfigs & SearchHttpProviderConfigs;
  /** SSRF egress policy knobs. */
  egress: {
    /**
     * Hostnames allowed to resolve into an otherwise-denied address class —
     * the internal-SearXNG escape hatch. Exact, case-insensitive matching.
     */
    allowedPrivateHosts: string[];
  };
  /**
   * The runtime's DEFAULT policy. These are 阶段3's existing knobs surfaced as
   * configuration; no new orchestration semantics are introduced here.
   */
  policy: {
    preferred?: string;
    allowed?: string[];
    fallbackEnabled: boolean;
    maxAttempts?: number;
    /**
     * Race all candidate providers concurrently instead of serial fallback.
     * Always total after normalization; absent means `false` (the serial walk).
     */
    parallel: boolean;
  };
}

/** Built-in subscription identities or configured API-provider instance ids. */
export type ImageProviderId = string;

export const IMAGE_PROVIDER_IDS: readonly ImageProviderId[] = [
  'codex-subscription',
  'antigravity-subscription',
];

/**
 * The pinned default model→provider routing table (multi-provider-image-
 * generation D1). Codex routes Image 2 and both Image 2.5 variants; the canonical antigravity
 * NanoBanana models ride the antigravity identity (gemini-cli is out of scope
 * for images by the 2026-09-08 decision). The table lists ROUTED models only —
 * effective availability is still the per-provider capability intersection.
 */
export const DEFAULT_IMAGE_MODEL_ROUTES: Readonly<Record<string, ImageProviderId>> = Object.freeze({
  'gpt-image-2': 'codex-subscription',
  'gpt-image-2.5-flare': 'codex-subscription',
  'gpt-image-2.5-sunburst': 'codex-subscription',
  'gemini-2.5-flash-image': 'antigravity-subscription',
  'gemini-nano-banana-2.1': 'antigravity-subscription',
  'gemini-3.1-flash-lite-image': 'antigravity-subscription',
  'gemini-3.1-flash-image': 'antigravity-subscription',
  'gemini-3-pro-image': 'antigravity-subscription',
});

export interface ImagesCodexAdapterConfig {
  /** Override for requests using `gpt-image-2`; explicit variant IDs pass through. */
  imageModel: string;
  /** The Responses carrier model wrapping the image tool (default `gpt-5.6-luna`). */
  carrierModel: string;
}

/**
 * Object-storage publishing target for provider inputs that must live at
 * public URLs (WaveSpeed image edit, URL-only video inputs). Absent = the
 * daemon publishes nothing and edit stays capability-off for URL-only routes.
 * Credentials may be literals or `$ENV_NAME` references resolved at publish
 * time (the same convention as provider API keys), so config files stay
 * secret-free when operators prefer it.
 */
export interface ImagesObjectStorageConfig extends ObjectStorageTarget {
  enabled: boolean;
  kind: ObjectStorageKind;
  /** Literal or `$ENV_NAME` reference; masked by the admin GET projection. */
  accessKeyId: string;
  /** Literal or `$ENV_NAME` reference; masked by the admin GET projection. */
  secretAccessKey: string;
  /** Literal or `$ENV_NAME` reference; masked by the admin GET projection. */
  sessionToken?: string;
}

export interface ImagesServerConfig {
  enabled: boolean;
  /** Configured API instances reference the existing credential/provider store. */
  providers?: Record<string, import('../image-generation/api/types').ImageApiProviderConfig>;
  /** Model→provider routing, targeting a built-in or a configured instance. */
  models: Record<string, ImageProviderId>;
  defaultModel: string;
  /** Display aliases → routed model ids (targets must exist in `models`). */
  aliases: Record<string, string>;
  /** Codex private-wire adapter parameters (defaults pinned to the wire constants). */
  codex: ImagesCodexAdapterConfig;
  account: {
    id?: string;
    group?: string;
    fallback: 'strict' | 'pool';
  };
  queue: {
    maxConcurrentJobsPerAccount: number;
    maxQueuedJobs: number;
    queueTimeoutMs: number;
    generationTimeoutMs: number;
  };
  temporary: {
    maxActiveScopes: number;
    maxTotalBytes: number;
    maxTenantBytes: number;
    staleAfterMs: number;
    cleanupIntervalMs: number;
  };
  limits: import('../image-generation/openai-images/types').ImageApiLimits;
  references: {
    ttlMs: number;
    maxArtifactBytes: number;
    maxTotalBytes: number;
    maxTenantBytes: number;
    maxEntries: number;
    maxCalls: number;
    maxResponses: number;
    maxTombstones: number;
    tombstoneTtlMs: number;
    cleanupIntervalMs: number;
    storageRoot?: string;
  };
  remote: { enabled: boolean };
  /** Object-storage publishing target; absent = publishing (and URL-only edit) off. */
  storage?: ImagesObjectStorageConfig;
  evidenceTtlMs: number;
}

/** Non-consuming, account-bound image model discovery injected by the daemon. */
export interface ImageModelCatalogReader {
  listAvailableModels(apiKeyId: string): Promise<readonly string[]>;
}

/** A `"providerId,modelId"` model reference (mirrors `RouterConfig` vocab). */
export type ModelRef = string;

/** The detected request role; precedence background > default. */
export type RequestRole = 'background' | 'default';

/**
 * Dispatch mode for the list-mapped `chat` endpoint (openai-chat-bridge #11).
 *  - `'list'` (default): the client requests one of the endpoint's configured
 *    `models` refs by modelId — the exact current behavior (zero regression).
 *  - `'prefix'`: the requested model's NAME PREFIX (`claude-*` / `gpt-*` /
 *    `gemini-*`) selects a configured target from {@link ModelPrefixTargets},
 *    on a single `/v1/chat/completions` — a routing convenience over the same
 *    conversion machinery. An unmatched prefix is a clear per-request error.
 */
export type ChatDispatchMode = 'list' | 'prefix';

/**
 * Prefix → target `"providerId,modelId"` ref map for the `chat` endpoint's
 * `dispatchMode: 'prefix'` (openai-chat-bridge #11). Each target may be a
 * subscription (e.g. `claude,claude-sonnet-4-5`) or a BYO ref — the same ref
 * vocabulary the list mode uses. Absent prefixes are simply unroutable in prefix
 * mode. The vocabulary is the three core prefixes (claude / gpt / gemini);
 * additional prefixes (deepseek, …) are an additive-later extension.
 */
export interface ModelPrefixTargets {
  claude?: ModelRef;
  gpt?: ModelRef;
  gemini?: ModelRef;
}

/**
 * SSOT of the canonical model KINDS per kind-mapped endpoint.
 *
 * The `messages` (Claude Code) and `responses` (Codex) endpoints route by model
 * KIND rather than role: the user configures one upstream ref per kind, and an
 * incoming versioned client id (`claude-opus-4-8-2026xxxx`) is classified to its
 * kind (`opus`) so CLI upgrades need no reconfig. `chat`/`gemini` are NOT in this
 * map — they keep the role-based (`default`/`background`) config.
 */
export const ENDPOINT_MODEL_KINDS = {
  messages: ['fable', 'opus', 'sonnet', 'haiku'],
  responses: ['codex', 'mini'],
} as const;

/** The endpoints that route by model kind (`messages` | `responses`). */
export type KindMappedEndpoint = keyof typeof ENDPOINT_MODEL_KINDS;
/** Claude Code (`messages`) kinds. */
export type MessagesModelKind = (typeof ENDPOINT_MODEL_KINDS)['messages'][number];
/** Codex (`responses`) kinds. */
export type ResponsesModelKind = (typeof ENDPOINT_MODEL_KINDS)['responses'][number];
/** Any canonical model kind across the kind-mapped endpoints. */
export type ModelKind = MessagesModelKind | ResponsesModelKind;

/**
 * Per-endpoint routing config. Persisted independently of the global
 * "默认模型" settings tab; survives restart.
 *
 * The shape is HETEROGENEOUS by endpoint class:
 *  - kind-mapped (`messages`/`responses`): `modelMap` (kind → ref) is authoritative;
 *    everything else is unused.
 *  - list-mapped (`chat`): `models` (a list of refs) is authoritative — the
 *    client requests one of the listed modelIds directly (`GET /v1/models`
 *    serves the list); no default/background roles.
 *  - role-based (`gemini`): `defaultModel`/`backgroundModel` (+ optional
 *    `backgroundModelIds`) are authoritative.
 */
export interface EndpointRoutingConfig {
  /** Which of the four endpoints this block configures. */
  endpoint: OutboundEndpoint;
  /**
   * Kind-mapped endpoints (`messages`/`responses`): model KIND → `"providerId,modelId"`.
   * Keys are the endpoint's declared {@link ENDPOINT_MODEL_KINDS}.
   */
  modelMap?: Record<string, ModelRef>;
  /**
   * List-mapped endpoint (`chat`): the `"providerId,modelId"` refs this endpoint
   * serves. The ref's modelId is the model name the client requests and the name
   * `GET /v1/models` advertises; a request whose `model` is not in the list is
   * rejected per-request (404-style). Empty ⇒ endpoint unused.
   */
  models?: ModelRef[];
  /**
   * List-mapped endpoint (`chat`) dispatch mode (openai-chat-bridge #11). Absent
   * ⇒ `'list'` (default) — routing is byte-identical to before this change. Only
   * `'prefix'` changes behavior (route by model-name prefix via `prefixTargets`).
   */
  dispatchMode?: ChatDispatchMode;
  /**
   * List-mapped endpoint (`chat`) prefix → target map, consumed ONLY when
   * `dispatchMode === 'prefix'` (openai-chat-bridge #11). Ignored in list mode.
   */
  prefixTargets?: ModelPrefixTargets;
  /** Role-based endpoint (`gemini`): model for normal requests. */
  defaultModel?: ModelRef;
  /** Role-based endpoint (`gemini`): model for background/probe requests. */
  backgroundModel?: ModelRef;
  /** Gates subscription-vs-BYO provider selection. Default FALSE. */
  useSubscription: boolean;
  /**
   * OPTIONAL subscription-mode binding to ONE specific subscription account id
   * (provider/subscription duality). Absent/blank ⇒ the provider's account pool
   * auto-schedules (priority/LRU/health). When set, strict mode requires this
   * account to serve; the pool is a fallback only with the explicit policy below.
   */
  boundAccountId?: string;
  /**
   * What a bound account does when it cannot serve this request. Meaningful
   * only with `boundAccountId`; normalization drops it otherwise. A legacy
   * bound endpoint with no field migrates to `'strict'`. The pool is used only
   * when this is explicitly set to `'pool'`.
   */
  boundAccountFallbackPolicy?: BoundAccountFallbackPolicy;
  /**
   * Runtime-only account-group selector used by a {@link GatewayBinding}.
   * Legacy endpoint persistence does not synthesize this field; it is projected
   * from an independent binding immediately before route resolution.
   */
  boundAccountGroup?: string;
  /**
   * OPTIONAL provider-mode binding to ONE specific BYO key id (from the
   * provider's key pool). Absent/blank ⇒ the provider's default key / key pool.
   */
  boundKeyId?: string;
  /** Strict by default; `'pool'` permits the provider's normal key pool. */
  boundKeyFallbackPolicy?: BoundAccountFallbackPolicy;
  /**
   * OPTIONAL "background model id" override list (role-based `gemini` only).
   * When set, an incoming requested model id appearing in this list is
   * classified as the BACKGROUND role; otherwise the registry small/haiku-class
   * signal is the baseline. Empty/unset → registry signal only. Compared against
   * the requested model id (bare or `providerId,modelId`).
   */
  backgroundModelIds?: string[];
  /**
   * Runtime-only default thinking level projected from the winning
   * {@link GatewayModelMapping.effort} immediately before route resolution.
   * Absent ⇒ no injection; a client's own reasoning intent always wins over
   * this default. Legacy endpoint persistence never sets this field.
   */
  reasoningEffort?: GatewayMappingEffort;
}

/**
 * User-message serial-queue segment (per-upstream-account 防风控). Frozen
 * defaults + valid ranges (SSOT + clamp in `apiServerConfig`):
 *  - `enabled`       default **false** (opt-in).
 *  - `delayMs`       default **200**, valid `0..10000` — min gap between one
 *                    account's serialized requests.
 *  - `waitTimeoutMs` default **60000**, valid `1000..300000` — a waiter past
 *                    this rejects (wire → 503).
 */
export interface UserMessageQueueConfig {
  enabled: boolean;
  delayMs: number;
  waitTimeoutMs: number;
}

/**
 * Per-key concurrency-queue segment (排队而非硬拒). Frozen defaults + valid
 * ranges (SSOT + clamp in `apiServerConfig`):
 *  - `maxQueueSizeFactor` default **2**, valid `1..10` — per-key max queued =
 *    `max(limit*factor, minQueueSize)`.
 *  - `minQueueSize`       default **4**, valid `1..100` — floor of the above.
 *  - `waitTimeoutMs`      default **60000**, valid `1000..300000` — a waiter
 *    past this rejects (wire → 429).
 */
export interface ConcurrencyQueueConfig {
  maxQueueSizeFactor: number;
  minQueueSize: number;
  waitTimeoutMs: number;
}

/**
 * Subscription account-health segment (subscription-account-health, LEAD OQ1).
 * Persisted + strictly validated like the queue segments; applied to the shared
 * `SubscriptionAccountHealth` tracker at daemon boot.
 *  - `overloadCooldownEnabled` default **true** — a 529 places the account in
 *    overload cooldown (enabled by default).
 *  - `overloadCooldownMs`      default **600000** (10 min), valid `60000..3600000`.
 */
export interface AccountHealthConfig {
  overloadCooldownEnabled: boolean;
  overloadCooldownMs: number;
}

/**
 * Scheduled account-probe segment (subscription-account-probe, #8 health-cron).
 * The active complement to #2's passive health machine: a cheap, staggered,
 * default-OFF background probe that discovers a dead/expired account BEFORE real
 * traffic does. Persisted + range-clamped like `accountHealth`; consumed by the
 * daemon `AccountHealthProbeScheduler` (an `unref()`ed interval — omnicross has
 * no cron dep). ALL knobs are load-safety valves:
 *  - `enabled`          default **false** (zero regression — no probes, no /health
 *                       boolean, byte-identical when off).
 *  - `intervalMs`       default **900000** (15 min), valid `60000..86400000`.
 *  - `onlyMultiAccount` default **true** — probe only providers with ≥2 accounts
 *                       (where #2 health-gating actually matters; a single-account
 *                       provider is never probed — #2 keeps it schedulable anyway).
 *  - `timeoutMs`        default **5000** per upstream probe, valid `1000..60000`.
 *  - `historySize`      default **10** rolling per-account records, valid `1..200`.
 *  - `staggerMs`        default **500** gap between consecutive probes, valid
 *                       `0..60000` (so N accounts never fire N simultaneous GETs).
 */
export interface AccountProbeConfig {
  enabled: boolean;
  intervalMs: number;
  onlyMultiAccount: boolean;
  timeoutMs: number;
  historySize: number;
  staggerMs: number;
}

/** A resource selected by a client-to-upstream gateway binding. */
export type GatewayBindingTarget =
  | {
      kind: 'account';
      providerId: string;
      accountId: string;
    }
  | {
      kind: 'account-group';
      providerId: string;
      group: string;
    }
  | {
      /**
       * The provider's WHOLE subscription pool, with no account preference —
       * plain priority/LRU/health scheduling. Distinct from `account-group`,
       * which pins a preferred group, and from `provider`, which is BYO-key.
       */
      kind: 'account-pool';
      providerId: string;
    }
  | {
      kind: 'provider';
      providerId: string;
      keyId?: string;
    };

/**
 * UPSTREAM ROUTING MODEL: one key's ordered upstream set (routing = list
 * order; can-serve misses yield to the next entry; mapping lives on the
 * upstream; conversion is derived per endpoint). See
 * `docs/design/upstream-routing-model.md`.
 *
 * - `'all'` is a LIVE reference to every upstream — kept current as upstreams
 *   are added, and collapsed to `'explicit'` once the operator hand-edits
 *   the list (the list, once customized, is a snapshot).
 * - `'explicit'` with an EMPTY `targets` deliberately binds nothing: the key
 *   authenticates but every request 403s with a "no upstream bound" error.
 * - Absent on a row ⇒ the key is not migrated and keeps the legacy
 *   downstream-route (`server.bindings`) semantics.
 */
export type KeyUpstreamBinding =
  | { mode: 'all' }
  | { mode: 'explicit'; targets: GatewayBindingTarget[] };

/**
 * Behavior when a binding cannot serve the requested model or credential.
 * `next` yields to the next matching route (and lets a bound account fall back
 * to its provider pool); `fail` keeps the route strict and errors instead.
 * A strict binding also holds its list position: no later candidate is ever
 * picked over it, whatever the `UpstreamMatchOrder`.
 */
export type GatewayBindingFallback = 'next' | 'fail';

/** Which named API keys may enter a downstream route. */
export type GatewayBindingKeyScope = 'all' | 'selected';

/** Whether the downstream model id is forwarded or explicitly remapped. */
export type GatewayBindingModelMode = 'passthrough' | 'mapped';

/**
 * UPSTREAM ROUTING MODEL: how a key's ordered upstream list is applied when
 * several bound upstreams can serve a request
 * (`OutboundApiServerConfig.upstreamMatchOrder`).
 *
 * - `exact-first` — the upstream whose mapping table names the requested model
 *   most specifically serves it (exact row, then patterned wildcard, then the
 *   `*` catch-all or passthrough); the list order only breaks ties.
 * - `upstream-order` — the first upstream in list order that can serve wins.
 */
export type UpstreamMatchOrder = 'exact-first' | 'upstream-order';

/**
 * A mapping-pinned thinking level: one of the shared seven levels, OR a
 * provider-native custom string for levels the shared domain doesn't know
 * yet. Custom values ride the SAME-FORMAT wire verbatim (exactly what a user
 * wants when our presets lag a new model); cross-format negotiation does not
 * recognize them and simply leaves the request without injected thinking.
 */
export type GatewayMappingEffort = ThinkLevel | (string & {});

/**
 * One exact or `*` wildcard model-name rewrite owned by a downstream route.
 *
 * `effort` is an OPTIONAL default thinking level for clients that cannot
 * express one on the wire: it applies ONLY when the request carries no
 * reasoning intent of its own (client-sent thinking/reasoning always wins);
 * absent/undefined ⇒ the normal reasoning negotiation runs unchanged.
 */
export interface GatewayModelMapping {
  source: string;
  target: ModelRef;
  effort?: GatewayMappingEffort;
}

/**
 * Independent client-to-upstream route aggregate.
 *
 * A binding belongs to exactly one endpoint and one upstream resource. Keeping
 * it separate from account/provider DTOs lets the same resource participate in
 * multiple client-key routes without changing its identity or secret shape.
 */
export interface GatewayBinding {
  id: string;
  name: string;
  enabled: boolean;
  /** Legacy entries without this field keep the former all-vs-list behavior. */
  keyScope?: GatewayBindingKeyScope;
  /** Used only when `keyScope` resolves to `selected`. */
  apiKeyIds?: string[];
  endpoint: OutboundEndpoint;
  target: GatewayBindingTarget;
  /** Lower values win. Key-scoped bindings win before this comparison. */
  priority?: number;
  /** Next yields to the following matching route; fail keeps the binding strict. */
  fallback: GatewayBindingFallback;
  /** Empty passthrough routes preserve the client's requested model id. */
  modelMode?: GatewayBindingModelMode;
  /** Preferred generic mapping shape; legacy endpoint-specific fields remain readable. */
  modelMappings?: GatewayModelMapping[];
  modelMap?: Record<string, ModelRef>;
  models?: ModelRef[];
  dispatchMode?: ChatDispatchMode;
  prefixTargets?: ModelPrefixTargets;
  defaultModel?: ModelRef;
  backgroundModel?: ModelRef;
  backgroundModelIds?: string[];
}

/**
 * Optional allowance-aware account scheduling. Default-off keeps allowance
 * telemetry display-only. When enabled, only fresh Claude/Codex snapshots are
 * considered: accounts above `demoteAtPercent` receive a temporary priority
 * penalty; accounts above `pauseAtPercent` are excluded until the provider's
 * reset/freshness deadline. Missing or stale data never excludes an account.
 */
export interface AllowanceSchedulingConfig {
  enabled: boolean;
  demoteAtPercent: number;
  pauseAtPercent: number;
  priorityPenalty: number;
}

/**
 * Client-fingerprint segment (subscription-client-fingerprint #7). Opt-in,
 * default OFF: when disabled the claude-subscription outbound headers are
 * byte-identical to before this change (content-type + the OAuth bearer only).
 * When enabled, real client fingerprint headers are captured per account, frozen,
 * and replayed on outbound so relayed traffic presents a stable, REAL per-account
 * client identity. `ua` is an OPTIONAL operator UA baseline applied ONLY when an
 * account has no captured identity yet (never a fabricated stainless value).
 * Persisted + read at daemon boot (like `accountHealth`; a change takes effect on
 * restart). Carries NO secret.
 */
export interface FingerprintConfig {
  /** Master switch; default false ⇒ no capture/replay ⇒ byte-identical outbound. */
  enabled: boolean;
  /** Operator UA baseline for un-captured accounts (piece 4). Absent ⇒ none. */
  ua?: string;
  /**
   * Operator override of the claude-cli version floor applied to REPLAYED
   * identity user-agents (claude-cli-version-floor). Anthropic enforces
   * per-model client-version minimums on the relayed `user-agent`; a frozen
   * fingerprint captured with an older CLI would fail that gate forever, so on
   * replay the version is raised to this floor (never lowered; non-claude-cli
   * UAs untouched). Strict three-part semver — anything else is DROPPED at
   * normalize and the built-in default applies. Absent ⇒ built-in default.
   */
  minCliVersion?: string;
}

/**
 * count_tokens strategy mode (§10 `anthropic.countTokens.mode`). ONE canonical
 * union lives with the handler (`provider-proxy/ingress/anthropicCountTokens`);
 * this alias re-exports it so the config-segment types and the runtime
 * resolver can never drift apart (review B-M2).
 */
export type AnthropicCountTokensMode = CountTokensMode;

/** `GET /v1/models` response shape selector (§10 `anthropic.modelsShape`). */
export type AnthropicModelsShape = 'auto' | 'anthropic' | 'openai';

/**
 * Client-facing model-name presentation (model-name-visibility). Default
 * (`realNames:false`) keeps the CLIENT-VISIBLE aliases — the mapping sources a
 * downstream client names — exactly as before. `realNames:true` advertises the
 * REAL upstream model ids instead: the ids a passthrough route forwards, a
 * wildcard mapping accepts by name, and the wildcard's own targets. Exact-map
 * targets are NOT addressable by their own name and stay unadvertised in this
 * mode (a client wanting a specific upstream should bind it passthrough or via
 * a wildcard).
 */
export interface ModelNamingConfig {
  /**
   * Advertise real upstream model ids in `GET /v1/models` (both shapes) and in
   * the Codex-native catalog endpoint. Default false = client-visible aliases.
   */
  realNames?: boolean;
}

/**
 * Anthropic-protocol tuning segment (`claude-api-protocol-fidelity`, §10
 * skeleton — count_tokens strategy/budget, /v1/models shape, synthetic-SSE
 * heartbeat). Persisted + normalized like the other segments; read live per
 * request (count_tokens/models) or hot-applied via the module setter
 * (heartbeat). `proxyOauthUsage` / `apiHello` land in the follow-up change.
 */
export interface AnthropicConfigSegment {
  /**
   * `/v1/messages/count_tokens` strategy. `mode` absent ⇒ `'auto'`
   * (Anthropic-wire upstream → passthrough; translation upstream → local
   * estimate). `estimateBudgetMs` bounds the local estimator walk (default
   * 2000; a pathological input degrades to a coarser estimate, never fails).
   */
  countTokens?: {
    mode?: AnthropicCountTokensMode;
    estimateBudgetMs?: number;
  };
  /**
   * `GET /v1/models` response shape. `'auto'` (default): a key authorized for
   * the messages endpoint gets the Anthropic list shape, everyone else keeps
   * the OpenAI shape; `'anthropic'` / `'openai'` force one shape (escape
   * hatch for dual-protocol consumers).
   */
  modelsShape?: AnthropicModelsShape;
  /**
   * Synthetic-SSE ping heartbeat interval (ms) for the TRANSLATION path only.
   * Default 20000; ≤0 disables. Hot-applied at `applyConfig` — in-flight
   * streams pick the new value at their next timer arm.
   */
  heartbeatIntervalMs?: number;
  /**
   * Translate-path PDF text extraction budget (`claude-api-transform-fidelity`,
   * R7). `budgetMs` default 2000 — bounds the synchronous zero-dependency
   * text-layer walk; over-budget documents 400 explicitly (never silently
   * dropped, never unbounded work).
   */
  pdfTextExtraction?: { budgetMs?: number };
  /**
   * Serve `GET /api/oauth/usage` on the outbound listener as a PURE-CACHE read
   * of the shared Claude allowance store (R9). Default FALSE — off, the path
   * keeps its current generic 404 byte-for-byte. When on, a messages-authorized
   * key bound to a Claude subscription receives the api.anthropic.com usage
   * wire shape; NO upstream call or refresh is ever triggered by the query.
   */
  proxyOauthUsage?: boolean;
  /**
   * Answer `HEAD /api/hello` with a bare 200 at the listener level (R10 —
   * clients probe "can this endpoint be safely rejected"). Default TRUE.
   */
  apiHello?: boolean;
}

/**
 * Layered upstream-proxy segment (upstream-proxy). Global + per-provider proxy
 * config for outbound EGRESS to upstreams (NOT the inbound listener). Resolved
 * with precedence account > provider > global > env; the per-account layer lives
 * on the account entry (`SubscriptionAccountEntry.proxy`), not here. Absent ⇒ no
 * proxy at these layers (direct fetch). `byProvider` keys are subscription
 * provider ids (`claude`/`codex`/`gemini`/`opencodego`) or `'byo'`. A `ProxyConfig`
 * `password` is a SECRET — encrypted at rest + masked in the admin GET.
 */
export interface OutboundProxyConfig {
  /** Applies to every upstream unless a more specific layer overrides. */
  global?: ProxyConfig;
  /** Per-provider override, keyed by subscription provider id or `'byo'`. */
  byProvider?: Record<string, ProxyConfig>;
}

/** The persisted server config. */
export interface OutboundApiServerConfig {
  /** When false the listener never binds (off by default). */
  enabled: boolean;
  /** When true the listener binds `0.0.0.0` (LAN) instead of `127.0.0.1`. */
  networkBinding: boolean;
  /**
   * LEGACY per-endpoint routing config, one per endpoint (4 entries). No longer
   * a routing source: {@link normalizeServerConfig} projects any configured
   * entry into {@link bindings} once and leaves these blank. Retained as the
   * projection shape {@link EndpointRoutingConfig} and for embedders that build
   * a config by hand.
   */
  endpoints: EndpointRoutingConfig[];
  /**
   * Resource-centric routes — the SSOT for routing. Optional in the raw
   * persisted shape; normalized Omnicross configs always carry an array.
   */
  bindings?: GatewayBinding[];
  /**
   * UPSTREAM ROUTING MODEL: per-upstream model-mapping tables (name rows with
   * wildcards + `default`/`background` role rows), keyed by upstream resource
   * — a BYO provider's id, or `sub:<providerId>` for a subscription pool.
   * Derivation consumes these (`assembleGatewayBindings`); the write edge
   * (admin API) enforces the shape rules (non-blank unique sources; multiple
   * rows without a `*` wildcard are rejected). Absent ⇒ every table empty ⇒
   * passthrough.
   */
  upstreamModelMappings?: Record<string, GatewayModelMapping[]>;
  /**
   * UPSTREAM ROUTING MODEL: per-upstream strict-mapping flag. STRICT is the
   * DEFAULT (absent ⇒ strict): a table serves EXACTLY its configured rows —
   * `*` always applies, no same-name passthrough. An explicit `false` opts an
   * upstream back into AUTO: additionally passes a requested model through
   * VERBATIM when the upstream DECLARES it (implemented as derived identity
   * rows at assembly time; the stored table is never rewritten). Explicit
   * exact rows always win over the derived passthrough.
   */
  upstreamModelMappingForce?: Record<string, boolean>;
  /**
   * UPSTREAM ROUTING MODEL: what a NEWLY created key binds by default —
   * `'all'` (live reference to every upstream) or `'none'` (binds nothing;
   * requests 403 until the operator binds upstreams). Absent ⇒ `'none'`.
   */
  defaultKeyUpstreamBinding?: 'all' | 'none';
  /**
   * UPSTREAM ROUTING MODEL: how a key bound to SEVERAL upstreams picks one per
   * request. `exact-first` is the DEFAULT (absent ⇒ `exact-first`): candidates
   * are ranked by how specifically their own mapping table names the requested
   * model, and the key's list order only breaks ties. `upstream-order` walks
   * the list and takes the first upstream that can serve. Read live per request
   * by the route resolver (`resolveGatewayBinding`).
   */
  upstreamMatchOrder?: UpstreamMatchOrder;
  /**
   * UPSTREAM ROUTING MODEL: set once the one-time legacy→model mapping-table
   * conversion has run (`POST /upstreams/migrate-legacy`); further migrations
   * only materialize key bindings, never resurrect deleted legacy-derived
   * mapping rows. The wholesale rollback clears it.
   */
  upstreamMigrationDone?: boolean;
  /** Persisted port (fixed default; falls back to ephemeral on EADDRINUSE). */
  port?: number;
  /**
   * User-message serial queue segment. Optional in the persisted shape;
   * `normalizeServerConfig` always fills it with the frozen defaults, so a
   * normalized config carries it.
   */
  userMessageQueue?: UserMessageQueueConfig;
  /**
   * Per-key concurrency queue segment. Optional in the persisted shape;
   * `normalizeServerConfig` always fills it with the frozen defaults.
   */
  concurrencyQueue?: ConcurrencyQueueConfig;
  /**
   * Subscription account-health segment. Optional in the persisted shape;
   * `normalizeServerConfig` always fills it with the frozen defaults. Applied to
   * the shared health tracker at daemon boot (change takes effect on restart).
   */
  accountHealth?: AccountHealthConfig;
  /**
   * Scheduled account-probe segment (subscription-account-probe #8). Optional in
   * the persisted shape; `normalizeServerConfig` always fills it with the frozen
   * defaults (enabled:false). Read by the daemon `AccountHealthProbeScheduler` at
   * boot; a change takes effect on restart. Default-off ⇒ no scheduler runs.
   */
  accountProbe?: AccountProbeConfig;
  /** Default-off allowance-aware scheduling; hot-reloaded by the daemon. */
  allowanceScheduling?: AllowanceSchedulingConfig;
  /**
   * Layered upstream-proxy segment (upstream-proxy). Optional; when absent no
   * global/provider proxy applies (direct egress). `normalizeServerConfig` drops
   * malformed entries but does NOT synthesize a default (a missing proxy segment
   * stays absent — zero-config = direct fetch).
   */
  proxy?: OutboundProxyConfig;
  /**
   * Webhook notification segment (webhook-notifications). Optional; when absent
   * (or `enabled:false`) the emit sink is never wired ⇒ `emitWebhookEvent` is a
   * no-op ⇒ byte-identical zero regression. `normalizeServerConfig` drops
   * malformed destinations but does NOT synthesize a default (a missing webhook
   * segment stays absent). A destination `secret` is encrypted at rest + masked
   * in admin views.
   */
  webhook?: WebhookConfig;
  /**
   * Request-audit segment (request-audit-log). Optional; when absent (or
   * `enabled:false`) no capture config or sink is wired ⇒ the capture hook does
   * nothing ⇒ byte-identical zero regression. `normalizeServerConfig` always
   * fills it with the frozen defaults (enabled:false). Read by the daemon at boot
   * + admin PUT to (un)register the core sink + capture config; a change takes
   * effect immediately (hot-reloaded like `webhook`). Carries NO secret.
   */
  audit?: AuditConfig;
  /**
   * Billing-event-stream segment (billing-event-stream). Optional; when absent
   * (or `enabled:false`) no sink is wired ⇒ `publishBillingEvent` is a no-op ⇒ no
   * ledger append, no POST, byte-identical zero regression.
   * `normalizeServerConfig` always fills it with the frozen defaults
   * (enabled:false). Read by the daemon at boot + admin PUT to (un)register the
   * core sink + capture gate; a change takes effect immediately (hot-reloaded like
   * `webhook`/`audit`). Carries ONE secret (`secret`, the HMAC key — encrypted at
   * rest + masked in admin).
   */
  billing?: BillingConfig;
  /**
   * Client-fingerprint segment (subscription-client-fingerprint #7). Optional in
   * the persisted shape; `normalizeServerConfig` always fills it with the frozen
   * defaults (enabled:false). Read at daemon boot to `configure` + seed + wire
   * persistence on the shared identity store; a change takes effect on restart.
   * Default-off ⇒ no capture/replay ⇒ byte-identical outbound headers.
   */
  fingerprint?: FingerprintConfig;
  /**
   * Voucher (redemption-card) segment (voucher-redemption #9). Optional in the
   * persisted shape; `normalizeServerConfig` always fills it with the frozen
   * defaults (enabled:false). When disabled (the default) the `POST /redeem`
   * endpoint rejects + no admin generate is offered ⇒ no key is ever mutated ⇒
   * byte-identical zero regression, purely additive on the #4 key-policy.
   */
  voucher?: VoucherConfig;
  /**
   * Anthropic-protocol tuning segment (claude-api-protocol-fidelity, §10).
   * Optional in the persisted shape; `normalizeServerConfig` always fills it
   * with the frozen defaults (auto/auto/20000).
   */
  anthropic?: AnthropicConfigSegment;
  /** Default-off Images serving policy; capability still requires fresh evidence. */
  images?: ImagesServerConfig;
  /**
   * Client-facing model-name presentation (model-name-visibility). Optional in
   * the persisted shape; `normalizeServerConfig` always fills it with the
   * frozen defaults. Read live per request — the `GET /v1/models` lists and the
   * Codex-native `model_catalog_url` endpoint both resolve from it, so a change
   * reaches clients on their next discovery fetch with no restart.
   */
  modelNaming?: ModelNamingConfig;
  /**
   * Search assembly (plan 阶段5/§6.3): which API providers exist, where they may
   * egress, which frontend runs in which mode, and the runtime's default policy.
   * Absent yields {@link DEFAULT_SEARCH_SERVER_CONFIG} — HTTP-only providers,
   * modes `off`/`native`/`native`, public-only egress.
   */
  search?: SearchServerConfig;
}

/** A live status snapshot the Settings tab renders. */
export interface OutboundApiServerStatus {
  running: boolean;
  /** Actual bound port (0 when not running). */
  port: number;
  /** Loopback base URL (always present when running). */
  loopbackUrl: string | null;
  /** LAN base URL (present only when network binding is on). */
  lanUrl: string | null;
  /** The four format endpoint URLs (loopback). */
  formats: OutboundFormatUrls | null;
  /** The four format endpoint URLs over the LAN (only when network binding on). */
  lanFormats: OutboundFormatUrls | null;
  /** Additive Images endpoints; absent while Images is disabled. */
  images?: { generations: string; edits: string } | null;
  lanImages?: { generations: string; edits: string } | null;
}

/** The format endpoint URLs for one base. */
export interface OutboundFormatUrls {
  chat: string;
  responses: string;
  messages: string;
  gemini: string;
  /** Jev System One decision API (POST), served on the traffic port. */
  jev: string;
}

/** A stored key DTO (never carries the plaintext secret). */
export interface OutboundApiKeyInfo {
  id: string;
  name: string;
  keyPrefix: string;
  /**
   * Whether the operator "view key" affordance is available for this key — true
   * only when a reversibly-encrypted `keySecret` was persisted at creation.
   * Legacy hash-only rows (and any DB without a `SecretBox`) read as absent ⇒
   * not revealable. Optional so a pre-upgrade daemon response type-checks.
   */
  revealable?: boolean;
  enabled: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  revoked: boolean;
  /** Intended consumer. Existing rows default to a general client key. */
  kind?: 'client' | 'integration';
  /** Effective permission list: client keys always hold every permission;
   *  integration keys carry their persisted scope. */
  allowedEndpoints: OutboundPermission[];
  /** When true the key is rejected unless the TCP peer is loopback. */
  loopbackOnly?: boolean;
  /**
   * Per-key concurrency ceiling for the outbound concurrency gate. Absent or
   * `0` = unlimited (the gate is bypassed entirely for this key).
   */
  maxConcurrency?: number;
  // ── Key-policy envelope (outbound-key-policy). All optional; a policy-less key
  //    carries none of these and behaves exactly as before this change. ────────
  /** Fixed-mode absolute expiry (epoch ms). */
  expiresAt?: number | null;
  /** Expiry mode; absent ⇒ `'fixed'`. */
  activationMode?: OutboundKeyActivationMode;
  /** Activation-mode lifetime in days. */
  activationDays?: number | null;
  /** First-use activation stamp (epoch ms); written once, surfaced read-only. */
  activatedAt?: number | null;
  /** Daily USD cost cap. */
  dailyCostLimitUsd?: number | null;
  /** Lifetime USD cost cap. */
  totalCostLimitUsd?: number | null;
  /** Weekly USD cost cap. */
  weeklyCostLimitUsd?: number | null;
  /** Per-key rate-limit max requests per window (absent ⇒ 60; `0` ⇒ unlimited). */
  rateLimitMaxRequests?: number | null;
  /** Per-key rate-limit window (ms; absent ⇒ 60_000). */
  rateLimitWindowMs?: number | null;
  // ── Per-key model restriction (outbound-key-policy #6). All optional; the
  //    master gate is `enableModelRestriction` — false/unset ⇒ no check. ────────
  /** Master switch: when false/unset the model list is inert (no restriction). */
  enableModelRestriction?: boolean;
  /** Restriction mode; absent ⇒ `'blacklist'`. */
  restrictionMode?: OutboundKeyModelRestrictionMode;
  /** The model-id list the mode acts on (bare modelIds; empty allowlist denies all). */
  restrictedModels?: string[];
  /**
   * DIRECT upstream passthrough target (key→upstream binding): a BYO provider
   * row (verbatim transparent relay) or a claude/kimi subscription account /
   * group / pool (Anthropic-wire same-format relay). Absent ⇒ the key is served
   * by the downstream routes. References only — never a credential.
   */
  boundUpstream?: GatewayBindingTarget;
  /** LEGACY first-cut shape of `boundUpstream` (a bare BYO provider id). */
  boundUpstreamProviderId?: string;
  /**
   * UPSTREAM ROUTING MODEL (upstream-routing-model.md): the key's ordered
   * upstream set — routing = list order, mapping = upstream-level table,
   * conversion = automatic per endpoint. `'all'` is a LIVE reference to every
   * upstream (collapses to `'explicit'` the moment the list is hand-edited);
   * an explicit EMPTY list deliberately binds nothing (403). Absent ⇒ the key
   * is not migrated and keeps the legacy downstream-route semantics.
   */
  upstreamBinding?: KeyUpstreamBinding;
  /**
   * The key's OWN accumulated spend (outbound-key-policy), surfaced by the admin
   * so an operator sees spend-vs-limit. Present only when the host wired a spend
   * reader. Leak-safe: each key carries only ITS own numbers — the same data the
   * key's holder already sees in a 402 body.
   */
  spend?: { dailyUsd: number; weeklyUsd: number; totalUsd: number };
}

/** Expiry mode for an outbound key: fixed absolute vs first-use activation. */
export type OutboundKeyActivationMode = 'fixed' | 'activation';

/**
 * Per-key model-restriction mode (outbound-key-policy #6). `blacklist` denies the
 * listed models; `allowlist` permits ONLY the listed models (an empty allowlist
 * denies everything — a deliberate "disabled by model" state).
 */
export type OutboundKeyModelRestrictionMode = 'blacklist' | 'allowlist';

/**
 * The settable key-policy envelope (`outboundApiKeysSetPolicy`). Every field is
 * three-way: a value SETS, explicit `null` CLEARS, and OMISSION keeps the stored
 * value (mirrors the `maxConcurrency` write contract). `activatedAt` is NOT here
 * — it is written once by `outboundApiKeysMarkActivated`, never operator-set.
 * The #6/#9 children extend this shape; do not drift the frozen fields.
 */
export interface OutboundKeyPolicy {
  expiresAt?: number | null;
  activationMode?: OutboundKeyActivationMode | null;
  activationDays?: number | null;
  dailyCostLimitUsd?: number | null;
  totalCostLimitUsd?: number | null;
  weeklyCostLimitUsd?: number | null;
  rateLimitMaxRequests?: number | null;
  rateLimitWindowMs?: number | null;
  // Per-key model restriction (#6). Three-way like the rest of the envelope.
  enableModelRestriction?: boolean | null;
  restrictionMode?: OutboundKeyModelRestrictionMode | null;
  restrictedModels?: string[] | null;
}

/** The one-time create result; `plaintextOnce` is shown exactly once. */
export interface OutboundApiKeyCreated {
  id: string;
  name: string;
  keyPrefix: string;
  createdAt: number;
  /** Exact effective permission list assigned to the new key. */
  allowedEndpoints: OutboundPermission[];
  plaintextOnce: string;
}

/**
 * Structural subset of the DB the outbound server needs — the named-key CRUD
 * surface. Kept structural so the server module does not depend on the full
 * `DbRpc`.
 */
export interface OutboundKeyDbRow {
  id: string;
  name: string;
  keyHash: string;
  keyPrefix: string;
  /**
   * OPTIONAL reversibly-encrypted plaintext of the secret (an `enc:v1:…`
   * envelope produced by the daemon's `SecretBox`). Absent on legacy rows
   * (created before revealable storage) AND on any DB constructed without a
   * `SecretBox` — in both cases the key is NOT revealable. The hash above
   * remains the auth lookup index; this field only powers the operator
   * "view key" affordance.
   */
  keySecret?: string;
  enabled: boolean;
  createdAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
  /** Intended consumer. Existing rows without this field remain client keys. */
  kind?: 'client' | 'integration';
  /** Persisted exact permission list. Absent is a legacy text-only row. */
  allowedEndpoints?: OutboundPermission[];
  /** Restrict use to requests whose direct socket peer is loopback. */
  loopbackOnly?: boolean;
  /**
   * Per-key concurrency ceiling. Absent/`0` = unlimited = the concurrency gate
   * is bypassed for this key. Persisted by the daemon (`omnicross-uqc-daemon`).
   */
  maxConcurrency?: number;
  // ── Key-policy envelope (outbound-key-policy). All optional/nullable; existing
  //    rows (+ tests) parse unchanged and a row with none behaves as before. ────
  /** Fixed-mode absolute expiry (epoch ms). */
  expiresAt?: number | null;
  /** Expiry mode; absent ⇒ `'fixed'`. */
  activationMode?: OutboundKeyActivationMode;
  /** Activation-mode lifetime in days. */
  activationDays?: number | null;
  /** First-use activation stamp (epoch ms); written ONCE on first successful use. */
  activatedAt?: number | null;
  /** Daily USD cost cap. */
  dailyCostLimitUsd?: number | null;
  /** Lifetime USD cost cap. */
  totalCostLimitUsd?: number | null;
  /** Weekly USD cost cap. */
  weeklyCostLimitUsd?: number | null;
  /** Per-key rate-limit max requests per window (absent ⇒ 60; `0` ⇒ unlimited). */
  rateLimitMaxRequests?: number | null;
  /** Per-key rate-limit window (ms; absent ⇒ 60_000). */
  rateLimitWindowMs?: number | null;
  // ── Per-key model restriction (outbound-key-policy #6). All optional; existing
  //    rows parse unchanged and a row with `enableModelRestriction` off behaves
  //    exactly as before. ───────────────────────────────────────────────────────
  /** Master switch; false/unset ⇒ no model check (zero-regression gate). */
  enableModelRestriction?: boolean;
  /** Restriction mode; absent ⇒ `'blacklist'`. */
  restrictionMode?: OutboundKeyModelRestrictionMode;
  /** The model-id list the mode acts on (bare modelIds). */
  restrictedModels?: string[];
  /**
   * DIRECT upstream passthrough (key→upstream binding). A `provider` target
   * relays every request VERBATIM to that BYO provider row — method, path,
   * query, and body pass through untouched, with only the auth headers swapped
   * to the provider's key (no gateway route, protocol translation, model
   * mapping, or usage metering). An `account` / `account-group` /
   * `account-pool` target (claude / kimi — subscriptions whose upstream speaks
   * the same Anthropic Messages wire as the client) is served by the messages
   * pipeline's same-format verbatim relay: OAuth swapped + auto-refreshed,
   * account scheduling, fingerprint replay, usage metering intact. Absent ⇒
   * the key is served by the downstream routes as before.
   */
  boundUpstream?: GatewayBindingTarget;
  /**
   * LEGACY shape of `boundUpstream` (a bare BYO provider id) — written by the
   * first cut of the feature. Read as `{ kind: 'provider', providerId }`;
   * `boundUpstream` wins when both are present.
   */
  boundUpstreamProviderId?: string;
  /**
   * UPSTREAM ROUTING MODEL (upstream-routing-model.md): the key's ordered
   * upstream set — routing = list order, mapping = upstream-level table,
   * conversion = automatic per endpoint. `'all'` is a LIVE reference to every
   * upstream (collapses to `'explicit'` the moment the list is hand-edited);
   * an explicit EMPTY list deliberately binds nothing (403). Absent ⇒ the key
   * is not migrated and keeps the legacy downstream-route semantics.
   */
  upstreamBinding?: KeyUpstreamBinding;
}

export interface OutboundKeyDb {
  outboundApiKeysList(): Promise<OutboundKeyDbRow[]>;
  outboundApiKeysGetByHash(hash: string): Promise<OutboundKeyDbRow | null>;
  outboundApiKeysCreate(input: {
    id: string;
    name: string;
    keyHash: string;
    keyPrefix: string;
    createdAt?: number;
    kind?: 'client' | 'integration';
    allowedEndpoints?: OutboundPermission[];
    loopbackOnly?: boolean;
    /**
     * The generated plaintext secret. When the DB holds a `SecretBox` it
     * persists a reversibly-encrypted copy as `keySecret` (enabling the
     * "view key" affordance); when no box is wired the plaintext is dropped
     * (byte-identical to the legacy hash-only storage). The hash above — NOT
     * this field — remains the auth lookup index.
     */
    plaintext?: string;
  }): Promise<OutboundKeyDbRow>;
  outboundApiKeysRevoke(id: string): Promise<boolean>;
  outboundApiKeysTouchLastUsed(id: string): Promise<boolean>;
  outboundApiKeysSetEnabled(id: string, enabled: boolean): Promise<boolean>;
  /** Atomically replace the exact key permission list. */
  outboundApiKeysSetPermissions(id: string, permissions: OutboundPermission[]): Promise<boolean>;
  /**
   * Set (or clear) a key's per-key concurrency ceiling. `null` clears the field
   * → unlimited (gate bypassed). Mirrors `outboundApiKeysSetEnabled`; returns
   * `false` when the key is missing/revoked. Implemented by the daemon
   * (`omnicross-uqc-daemon`); test fakes implement it inline.
   */
  outboundApiKeysSetMaxConcurrency(
    id: string,
    maxConcurrency: number | null,
  ): Promise<boolean>;
  /**
   * Set (or clear) a key's DIRECT upstream passthrough target (`boundUpstream`):
   * a BYO provider row (verbatim transparent relay) or a claude/kimi
   * subscription account / group / pool (Anthropic-wire same-format relay).
   * `null` clears the field → the key returns to downstream-route serving.
   * Mirrors `outboundApiKeysSetMaxConcurrency`; returns `false` when the key is
   * missing. Target VALIDITY is enforced by the admin write edge, not here.
   */
  outboundApiKeysSetUpstream(
    id: string,
    target: GatewayBindingTarget | null,
  ): Promise<boolean>;
  /**
   * UPSTREAM ROUTING MODEL: set (or clear, with `null`) a key's ordered
   * upstream set — routing = list order, can-serve misses yield to the next
   * entry, mapping/conversion live on the upstream side. `'all'` is the live
   * reference (collapses to `'explicit'` on first hand edit); an explicit
   * EMPTY list deliberately binds nothing (403). `null` returns the key to
   * the legacy downstream-route semantics (rollback). Returns `false` when
   * the key is missing. Target VALIDITY is enforced by the admin write edge.
   */
  outboundApiKeysSetUpstreamBinding(
    id: string,
    binding: KeyUpstreamBinding | null,
  ): Promise<boolean>;
  /**
   * Set (or clear) a key's policy envelope (expiry / activation window / cost
   * limits / per-key rate) in one write (outbound-key-policy). Each field is
   * three-way — a value sets, explicit `null` clears, omission keeps — mirroring
   * `outboundApiKeysSetMaxConcurrency`. Returns `false` when the key is
   * missing/revoked. Does NOT touch `activatedAt`.
   */
  outboundApiKeysSetPolicy(id: string, policy: OutboundKeyPolicy): Promise<boolean>;
  /**
   * Stamp the one-time first-use activation (`activatedAt`) for an
   * activation-mode key. Best-effort like `outboundApiKeysTouchLastUsed`; a
   * no-op returning `false` when the key is missing/revoked or already
   * activated (the original stamp is never overwritten — activation is
   * idempotent).
   */
  outboundApiKeysMarkActivated(id: string, activatedAt: number): Promise<boolean>;
  /**
   * Reveal the stored plaintext for a key (the operator "view key" affordance),
   * or `null` when the key is missing OR was persisted without a `keySecret`
   * (legacy hash-only rows / a DB constructed without a `SecretBox`). The
   * daemon-owned DB decrypts its stored envelope; core never handles the
   * master key.
   */
  outboundApiKeysReveal(id: string): Promise<string | null>;
  /**
   * Permanently remove a key row (hard delete), returning whether a row was
   * removed. Unlike {@link outboundApiKeysRevoke} (a soft revoke that keeps the
   * row for history), this purges the row entirely — intended for cleaning up
   * already-revoked keys. Irreversible; the caller confirms.
   */
  outboundApiKeysDelete(id: string): Promise<boolean>;
}

/**
 * App-session-scoped dependencies the outbound server needs. The resident
 * `ProviderProxy` is shared so the new listener mints routes on the SAME route
 * map and reuses the SAME ingress parsers + transformer.
 */
export interface OutboundApiDeps {
  readonly db: OutboundKeyDb;
  /**
   * OPTIONAL voucher store (voucher-redemption #9). When wired (by the daemon
   * bootstrap), the key-authenticated `POST /redeem` endpoint can redeem cards
   * against the presenting key (gated on `voucher.enabled`). Absent ⇒ `/redeem`
   * is inert (byte-identical zero-regression for embedders/tests that do not wire
   * it, and whenever the feature is disabled).
   */
  readonly voucherDb?: VoucherDb;
  readonly llmConfig: ProviderConfigSource;
  /** The resident proxy — shared for route minting + ingress dispatch. */
  readonly providerProxy: ProviderProxy;
  /** The proxy's app-session deps (reused verbatim for `routeRequest`). */
  readonly proxyDeps: ProviderProxyDeps;
  /** Optional fail-closed Images catalog; absent means no image model is advertised. */
  readonly imageModelCatalog?: ImageModelCatalogReader;
  /**
   * OPTIONAL unauthenticated `/health` provider (daemon-health-endpoint, D1
   * secondary mount). When wired (by the daemon bootstrap — core NEVER imports
   * daemon), the server serves `GET|HEAD /health` (+ `/healthz`) BEFORE its
   * per-request key-auth, so an orchestrator can probe the TRAFFIC port. Absent
   * ⇒ `/health` is not mounted and falls through to normal auth (byte-identical
   * zero-regression for embedders that do not wire it).
   */
  readonly healthReportProvider?: () => HealthReport;
  /**
   * Listener-level mount for the Jev systemone decision API
   * (`POST /v1/systemone`), served on the TRAFFIC port before the chat key
   * auth. The daemon wires the full handler (upstream read via the
   * 'other'-category provider row); returning true means the request was
   * handled and the chat router must not run. Absent → path falls through
   * untouched (zero-regression).
   */
  readonly jevSystemone?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>;
  /**
   * OPTIONAL per-key spend reader (outbound-key-policy). When wired (by the
   * daemon bootstrap), a key carrying a cost limit is checked against its
   * accumulated spend before dispatch (→ 402). Absent ⇒ NO cost-quota check runs
   * (byte-identical zero-regression for embedders/tests that do not wire it, and
   * for every policy-less key regardless).
   */
  readonly keySpendTracker?: KeySpendReader;
  /**
   * OPTIONAL injected logger (configurable-logging). When wired (by the daemon
   * bootstrap), the server's OWN lifecycle lines (listen/stop/error) + the relay
   * dispatch-error route through it — so they honor the configured level / format
   * / file sink. Absent ⇒ the legacy `console.*` fallback (byte-identical for
   * embedders/tests that do not wire it).
   */
  readonly logger?: Logger;
  /**
   * OPTIONAL shared search runtime (plan 阶段5). When wired by the daemon
   * bootstrap, `POST /v1/alpha/search` executes through it in managed mode.
   * Absent ⇒ the route behaves exactly as mode `off`: a structured
   * `unsupported_capability`, never a generic 404.
   *
   * There is exactly ONE of these per daemon, shared with both managed protocol
   * frontends and with `doctor search`. A second instance anywhere would be a
   * second provider order, which is what the whole extraction removes.
   */
  readonly searchRuntime?: SearchRuntime | null;
}
