/**
 * types.ts — the daemon admin-API wire DTOs + the LLM-config API subset the
 * Provider page consumes (design D3/D5). The adapter (`llmConfigAdapter.ts`)
 * maps between the daemon DTOs and the page's `LLMProvider` shape.
 *
 * The Phase-2 page DTOs (server/status/keys + accounts) live in
 * `types-server.ts` / `types-accounts.ts` (type-file size discipline) and are
 * re-exported here so the seam has one import surface.
 */

import type {
  ApiKeyEntry,
  ApiKeyEntryInput,
  KeyHealthMap,
  LLMProvider,
  LLMProviderInput,
  LLMProviderResult,
  LLMProviderUpdateInput,
  ModelConfig,
  ProviderModelDiscoveryResult,
  TransformerConfig,
} from '@shared/llm-config';

import type {
  AccountAllowancesResult,
  AccountBatchInput,
  AccountConnectionTestResult,
  AccountManagementPatch,
  AccountProbeRecord,
  AccountsListResponse,
  AccountTokenInput,
  SubscriptionListEntry,
  SubscriptionProviderId,
} from './types-accounts';
import type {
  AccountRouteActivityResponse,
  AccountAllowanceSchedulingStatus,
  AllowanceSchedulingConfig,
  AuditRecord,
  BillingDeliveryStatus,
  EndpointRoutingConfig,
  GatewayBinding,
  GatewayBindingTarget,
  ImagesCapabilityStatus,
  KeyUpstreamBinding,
  ImagesVerifyLiveResult,
  OutboundApiKeyCreated,
  OutboundApiKeyInfo,
  OutboundApiServerConfig,
  OutboundApiServerStatus,
  OutboundPermissionId,
  OutboundKeyPolicyPatch,
  OverloadCounterResponse,
  ProxyConfig,
  SearchDiagnosticsSnapshot,
  SearchQueryResult,
  UpstreamCatalogResult,
  SearchServerConfig,
  SearchTestResult,
  UsagePruneResult,
  UsageStoreInfo,
  VoucherCreated,
  VoucherInfo,
  VoucherType,
} from './types-server';

export type * from './types-server';
export type * from './types-accounts';

/** Uniform mutation result mirroring `llmConfigAdapter`'s `{ success, message }`. */
export interface MutationResult {
  success: boolean;
  message?: string;
}

/** Outcome of a webhook `test` delivery (webhook-notifications) — secret-free. */
export interface WebhookTestResult {
  ok: boolean;
  status?: number;
  error?: string;
}

/** Outcome of a search-provider fixed-query test (search-settings-ui). */
export type SearchTestOutcome =
  | { ok: true; result: SearchTestResult }
  | { ok: false; error: string };

/**
 * Outcome of an INTERACTIVE per-provider query (search-settings-tab): the
 * diagnostic plus the sanitized results, or a refusal/error. Result-shaped,
 * never thrown — a 4xx/5xx surfaces as `{ ok:false, error }` like the fixed-
 * query test before it.
 */
export type SearchQueryOutcome =
  | { ok: true; result: SearchQueryResult }
  | { ok: false; error: string };

// ── Daemon wire DTOs ────────────────────────────────────────────────────────────

/** `GET /admin/api/providers` row (secrets IN-never-OUT; literal key absent). */
export interface DaemonProviderView {
  logjev?: import('@omnicross/contracts/logjev').LogJevSettings;
  id: string;
  /** app-parity-2 child 1: optional mutable display name (absent → app falls back to id). */
  name?: string;
  apiFormat: 'openai' | 'anthropic' | 'gemini';
  baseUrl: string;
  models: string[];
  /**
   * app-parity child 2: optional per-model metadata, parallel to the flat
   * `models[]` (named-five only: id/name/enabled/group/vision/reasoning). Absent
   * for a flat-models-only row. Non-secret — round-trips verbatim. The wider
   * `ModelConfig` fields the daemon does not store are simply never present.
   */
  modelConfigs?: ModelConfig[];
  hasApiKey: boolean;
  apiKeyMasked: string;
  /** app-foundation D8: absent reads as enabled. */
  enabled?: boolean;
  /** app-parity child 1: optional non-secret scalar fields (absent = prior default). */
  isOfficial?: boolean;
  /** Catalog category: 'other' = key-storage row for a non-chat tool (e.g. Jev). */
  category?: 'other';
  apiVersion?: string;
  maxConcurrency?: number;
  modelsEndpoint?: string;
  /**
   * app-parity child 5: optional provider transformer config (the provider-level
   * `use[]` chain + any per-model keys preserved verbatim). Non-secret —
   * round-trips verbatim. PERSISTED-NOT-ENFORCED: the daemon stores it but derives
   * its transform chain from `apiFormat`, so this is the STORED config view (the
   * count badge + the minimal editor), not a routing claim.
   */
  transformer?: TransformerConfig;
  /**
   * app-parity-2 child 3: optional coding-plan endpoint, MASKED — the secret
   * `apiKey` is NEVER returned (only `hasApiKey`). Enforced by core's
   * `resolveProviderEndpoint`. Absent for a row with no coding-plan.
   */
  codingPlan?: { enabled: boolean; baseUrl?: string; hasApiKey: boolean; note?: string };
  /**
   * app-parity-2 child 4: optional API modes, MASKED — each mode's secret `apiKey`
   * is NEVER returned (only a per-mode `hasApiKey`). Enforced by core's
   * `resolveProviderEndpoint` (layer 1). Absent for a row with no modes.
   */
  apiModes?: Array<{ id: string; label: string; baseUrl: string; hasApiKey: boolean; apiKeyPrefix?: string; note?: string }>;
  selectedApiModeId?: string;
  /**
   * Static identity/attribution headers the daemon merges into every request
   * (non-secret; values may carry `{{platform}}`, expanded daemon-side at
   * request time). Absent for rows created before the field existed.
   */
  extraHeaders?: Record<string, string>;
  /**
   * MULTI-FORMAT FAN-OUT: extra-wire base URLs (dual/tri-wire providers).
   * Non-secret — round-trips verbatim; consumed by the serving ingresses'
   * per-wire view swap.
   */
  formatVariants?: Partial<Record<'openai' | 'anthropic' | 'openai-response', string>>;
}

/** `GET /admin/api/providers/:id/keys` pool-health row (masked). */
export interface DaemonPoolKeyView {
  id: string;
  label: string;
  enabled: boolean;
  weight: number;
  apiKeyMasked: string;
  health?: {
    cooldown?: { until: number; errors: number; lastStatus: number | null };
    autoDisabled?: { status: number; at: number; reason: string };
  };
  /**
   * Plan-usage windows for providers with a quota adapter (Z.AI coding plan,
   * MiniMax Token Plan, …). Same secret-free window DTO as the subscription
   * allowance view; absent on providers without an adapter.
   */
  quota?: {
    adapter: string;
    observedAt: string;
    expiresAt: string;
    windows: import('./types-accounts').AllowanceWindow[];
    errorCode?: string;
    /** zai monitor payload's plan tier, when it names one. */
    planLevel?: string;
    /**
     * Upstream-rejection diagnostic learned from a real 429 (plan expired /
     * balance / fair-use / model permission) — more specific than `errorCode`.
     */
    learnedDiagnostic?: string;
  };
}

/**
 * `GET /admin/api/presets` row — the curated catalog's whitelist DTO.
 *
 * `id/presetId/name/apiFormat/baseUrl/models` are the ROW shape (what a provider
 * write needs). The optional trailing fields are non-secret PRESENTATION
 * metadata the template picker renders (`nameKey` for a translated display name,
 * `icon`/`description`/`features` for the card, `website` for the docs link),
 * plus the preset's `modelsEndpoint` so a prefilled row can discover models.
 */
export interface DaemonPresetView {
  logjev?: import('@omnicross/contracts/logjev').LogJevSettings;
  id: string;
  presetId: string;
  name: string;
  apiFormat: 'openai' | 'anthropic' | 'gemini' | 'openai-response';
  baseUrl: string;
  models: string[];
  nameKey?: string;
  /** Catalog grouping ('other' = not a chat backend; rendered in its own section). */
  category?: string;
  icon?: string;
  description?: string;
  features?: string[];
  website?: string;
  modelsEndpoint?: string;
  /** Static identity headers seeded onto the row on add (non-secret; verbatim). */
  extraHeaders?: Record<string, string>;
  /**
   * MULTI-FORMAT FAN-OUT: extra-wire base URLs seeded onto the row on add
   * (dual/tri-wire providers — deepseek, z.ai, mimo). Non-secret.
   */
  formatVariants?: Partial<Record<'openai' | 'anthropic' | 'openai-response', string>>;
}

/** `POST /admin/api/providers/:id/discover-models` response. */
export interface DaemonDiscoverResponse {
  models: string[];
  unsupportedFormat?: boolean;
  error?: string;
}

/** `POST /admin/api/providers/:id/test` result (provider key NEVER echoed). */
export interface ModelTestResult {
  ok: boolean;
  status?: number;
  latencyMs?: number;
  message?: string;
  sample?: string;
  unsupportedFormat?: boolean;
}

/** `POST /admin/api/providers/logjev-probe` result — whether the selected
 * upstream + model serves the top_logprobs evidence LogJev reads. */
export interface LogJevProbeResult {
  ok: boolean;
  supported: boolean;
  latencyMs?: number;
  message?: string;
}

// ── The LLM-config API subset the page calls ────────────────────────────────────
//
// UI contract for the supported `AgentLLMConfigApi` methods.
// Methods the daemon does not back (router/transformer/coding-plan/default-models
// CRUD) are intentionally OMITTED — the page never calls them.
export interface AgentLLMConfigApi {
  getProviders(): Promise<LLMProvider[]>;
  getProvider(id: string): Promise<LLMProvider | null>;
  /**
   * Return the DECRYPTED stored API key for a provider (the "view key"
   * affordance). The BYO key is stored reversibly at rest, so unlike the masked
   * list this returns the real key — only on this explicit per-key request.
   * `apiKey` is '' when no key is stored.
   */
  revealProviderKey?(id: string): Promise<{ success: boolean; apiKey?: string; message?: string }>;
  /**
   * Create a provider. `id` is OPTIONAL — omit it and the adapter mints a unique
   * one from the name. Pass it when the row must land on a SPECIFIC id (the
   * template picker sends the preset's own id so the synthesized catalog row
   * dedups against the created provider and flips in place).
   */
  addProvider(payload: LLMProviderInput & { id?: string }): Promise<LLMProviderResult>;
  updateProvider(payload: LLMProviderUpdateInput & { id: string }): Promise<LLMProviderResult>;
  deleteProvider(id: string): Promise<{ success: boolean; message?: string }>;
  toggleProvider(id: string, enabled: boolean): Promise<LLMProviderResult>;
  reorderProviders(orderedIds: string[]): Promise<{ success: boolean; message?: string }>;
  resetProvider(id: string): Promise<LLMProviderResult>;
  discoverModels(id: string, options?: { forceRefresh?: boolean }): Promise<ProviderModelDiscoveryResult>;
  /** Issue one minimal upstream completion for `model` via the provider's key. */
  testModel(providerId: string, model: string): Promise<ModelTestResult>;
  /** Probe whether the referenced upstream + `model` return top_logprobs
   * (LogJev support) — a provider row or an opencodego account pool. */
  probeLogJev(target: {
    kind: 'provider' | 'account-pool';
    id: string;
    model: string;
  }): Promise<LogJevProbeResult>;
  addFromPreset(payload: {
    presetId: string;
    apiKey?: string;
    enabled?: boolean;
    /** Operator-configured LogJev block overriding the preset's default. */
    logjev?: import('@omnicross/contracts/logjev').LogJevSettings;
  }): Promise<LLMProviderResult>;
  // API key pool — READ + MUTATIONS are daemon-backed (app-parity child 3). Each
  // mutation maps a provider-scoped pool-key write endpoint and returns the masked
  // entry (the submitted key is never echoed back); a failure returns
  // `{ success: false }` (never fake success). The daemon routes are
  // provider-scoped, so the mutation signatures carry `providerId` (D7 option a) —
  // this is the app-local interface, NOT shared with the host.
  getApiKeys(providerId: string): Promise<ApiKeyEntry[]>;
  getKeyHealth(providerId: string): Promise<KeyHealthMap>;
  /** Force one pool key's plan-quota probe past the read-through cache. */
  refreshKeyQuota(
    providerId: string,
    keyId: string,
  ): Promise<{ success: boolean; message?: string }>;
  addApiKey(input: ApiKeyEntryInput): Promise<{ success: boolean; entry?: ApiKeyEntry; message?: string }>;
  updateApiKey(
    providerId: string,
    id: string,
    updates: Partial<Pick<ApiKeyEntry, 'label' | 'weight' | 'enabled' | 'apiKey'>>,
  ): Promise<{ success: boolean; entry?: ApiKeyEntry; message?: string }>;
  deleteApiKey(providerId: string, id: string): Promise<{ success: boolean; message?: string }>;
  toggleApiKey(
    providerId: string,
    id: string,
    enabled: boolean,
  ): Promise<{ success: boolean; message?: string }>;
  // Preset catalog (used by the preset grid)
  getPresets(): Promise<DaemonPresetView[]>;
}

// ── API Service adapter (server config + status + named-key CRUD) ─────────────

/** Create-key result carrying the one-time `plaintextOnce`, or a failure. */
export type CreateKeyResult =
  | { success: true; created: OutboundApiKeyCreated }
  | { success: false; message: string };

/** The admin voucher-generate input (voucher-redemption #9). */
export interface VoucherGenerateInput {
  type: VoucherType;
  /** Required for `credit` — USD added to the redeeming key's total limit. */
  creditUsd?: number;
  /** Required for `renewal` — days added to the redeeming key's expiry. */
  renewalDays?: number;
  /** Per-card cap on the resulting key total limit (anti-abuse). */
  maxTotalCostLimitUsd?: number;
  /** Per-card cap on the resulting key lifetime, in days (anti-abuse). */
  maxExpiryDays?: number;
}

/** Generate-voucher result carrying the one-time plaintext code, or a failure. */
export type GenerateVoucherResult =
  | { success: true; created: VoucherCreated }
  | { success: false; message: string };

/**
 * `agent.apiService` — the daemon server-config + status + keys surface. All
 * mutations return `{ success, message? }` (never fake success).
 */
export interface AgentApiServiceApi {
  getConfig(): Promise<OutboundApiServerConfig | null>;
  getStatus(): Promise<OutboundApiServerStatus | null>;
  /** Non-consuming authenticated Images capability/runtime projection. */
  getImagesCapability(): Promise<ImagesCapabilityStatus | null>;
  /**
   * EXPLICITLY-CONSUMING live verification (`POST /admin/api/images/verify-live`
   * — the admin twin of `doctor images --live`; one low-quality PNG on the
   * Codex wire). Callers MUST warn the operator before invoking.
   */
  verifyImagesLive(): Promise<ImagesVerifyLiveResult | null>;
  setEnabled(enabled: boolean): Promise<MutationResult>;
  setNetworkBinding(networkBinding: boolean): Promise<MutationResult>;
  /** UPSTREAM ROUTING MODEL: the default binding materialized on NEW keys. */
  setDefaultKeyUpstreamBinding(mode: 'all' | 'none'): Promise<MutationResult>;
  /** UPSTREAM ROUTING MODEL: how a key bound to several upstreams picks one per request. */
  setUpstreamMatchOrder(order: 'exact-first' | 'upstream-order'): Promise<MutationResult>;
  /** Replace the complete independent gateway-binding aggregate. */
  updateBindings(bindings: GatewayBinding[]): Promise<MutationResult>;
  /**
   * Set a key's outbound concurrency ceiling (`POST /keys/:id/max-concurrency`).
   * `null` clears the ceiling → unlimited. Mirrors `setKeyEnabled`'s `{ ok }`
   * handling (`ok:false` → "key not found").
   */
  setKeyMaxConcurrency(id: string, maxConcurrency: number | null): Promise<MutationResult>;
  /**
   * UPSTREAM ROUTING MODEL: the upstream catalog (providers + non-empty
   * subscription pools) with each entry's model-mapping table, plus the
   * derived + legacy route aggregate actually being served.
   */
  listUpstreams(): Promise<UpstreamCatalogResult>;
  /**
   * Replace one upstream's model-mapping table (write-edge validated). The
   * optional third argument sets the strict-mapping flag; `undefined` keeps
   * the stored value.
   */
  setUpstreamMappings(
    upstreamKey: string,
    mappings: Array<{ source: string; target: string; effort?: string }>,
    force?: boolean,
  ): Promise<MutationResult>;
  /**
   * Set (or clear, with `null`) a key's ordered upstream set. `'all'` is the
   * live whole-catalog reference; an explicit empty list binds nothing (403).
   * `null` rolls the key back to the legacy downstream-route semantics.
   */
  setKeyUpstreamBinding(id: string, binding: KeyUpstreamBinding | null): Promise<MutationResult>;
  /**
   * Set a key's DIRECT upstream passthrough target (`POST /keys/:id/upstream`).
   * A BYO provider target relays VERBATIM; a claude/kimi subscription
   * account/group/pool rides the messages same-format relay; `null` clears →
   * the key returns to downstream-route serving. The daemon validates the
   * target (404 unknown provider; 400 non-claude/kimi subscription).
   */
  setKeyUpstream(id: string, target: GatewayBindingTarget | null): Promise<MutationResult>;
  /**
   * Set a key's policy envelope (`POST /keys/:id/policy`, outbound-key-policy):
   * expiry / activation / cost limits / per-key rate. Each field is three-way
   * (omit keeps, `null` clears, value sets). Mirrors `setKeyMaxConcurrency`'s
   * `{ ok }` handling.
   */
  setKeyPolicy(id: string, policy: OutboundKeyPolicyPatch): Promise<MutationResult>;
  /**
   * Persist one or both queue-config segments (`PUT /server`), reusing the
   * `applyServerPut` cache-refresh + `incomplete-model-config` envelope handling.
   * Send only the changed segment(s).
   */
  updateQueueConfig(patch: {
    userMessageQueue?: OutboundApiServerConfig['userMessageQueue'];
    concurrencyQueue?: OutboundApiServerConfig['concurrencyQueue'];
  }): Promise<MutationResult>;
  /** Persist the complete strict Images configuration segment. */
  updateImagesConfig(config: NonNullable<OutboundApiServerConfig['images']>): Promise<MutationResult>;
  /**
   * Persist the search segment (`PUT /server` with `{ search }`,
   * search-settings-ui). LAYER-REPLACED like Images/proxy: the adapter rebuilds
   * the FULL segment (markers stripped, untouched providers carried over from
   * the last-loaded masked config) and the daemon preserves stored secrets for
   * omitted/blanked fields. Editing one provider never wipes another's key.
   */
  updateSearchConfig(search: NonNullable<OutboundApiServerConfig['search']>): Promise<MutationResult>;
  /**
   * Read-only secret-free search diagnostics snapshot (`GET
   * /admin/api/search/diagnostics`). `null` when the connected daemon predates
   * the endpoint — the status area shows the unsupported notice, configuration
   * remains fully editable.
   */
  getSearchDiagnostics(): Promise<SearchDiagnosticsSnapshot | null>;
  /**
   * Run ONE operator-typed query through one provider's PERSISTED config
   * (`POST /admin/api/search/query`, search-settings-tab — the interactive test
   * panel's channel). Never throws to the page: failures (incl. the
   * unconfigured/unknown refusal) surface as `{ ok:false, error }`. The
   * daemon-side fixed-query probe (`POST /search/test`) stays available for
   * automation and is deliberately left without a UI consumer.
   */
  runSearchQuery(providerId: string, query: string): Promise<SearchQueryOutcome>;
  /** Persist the default-off allowance-aware account scheduling policy. */
  updateAllowanceSchedulingConfig(config: AllowanceSchedulingConfig): Promise<MutationResult>;
  /** Read the secret-free recent demote/pause decisions; null means unsupported/unavailable. */
  getAllowanceSchedulingStatus(): Promise<AccountAllowanceSchedulingStatus | null>;
  /**
   * Persist the layered upstream proxy segment (`PUT /server` with `{ proxy }`,
   * upstream-proxy). Pass `undefined` to clear all global/provider layers. The
   * daemon preserves each untouched layer's write-only password.
   */
  updateProxyConfig(proxy: OutboundApiServerConfig['proxy'] | undefined): Promise<MutationResult>;
  /**
   * Persist the webhook segment (`PUT /server` with `{ webhook }`,
   * webhook-notifications). Pass `undefined` to clear it. The daemon preserves
   * each destination's write-only secret when the patch masks/omits it.
   */
  updateWebhookConfig(webhook: OutboundApiServerConfig['webhook'] | undefined): Promise<MutationResult>;
  /**
   * Deliver a `test` event to one configured destination (webhook-notifications,
   * `POST /webhook-test`). Returns the delivery outcome (secret-free).
   */
  testWebhook(destinationId: string): Promise<WebhookTestResult>;
  /**
   * Persist the audit segment (`PUT /server` with `{ audit }`, request-audit-log).
   * Pass `undefined` to reset to defaults (disabled). Carries no secret.
   */
  updateAuditConfig(audit: OutboundApiServerConfig['audit'] | undefined): Promise<MutationResult>;
  /**
   * Query the audit log (`GET /admin/api/audit`, request-audit-log) by key id +
   * time window. Authed-only on the daemon; returns records newest-first.
   */
  /**
   * Run cross-session body compaction now (`POST /admin/api/audit/compact`,
   * audit-store-sharding). Closed days only; a day is compacted at most once.
   */
  compactAudit(): Promise<{ days: number; shards: number; savedBytes: number }>;
  /**
   * Read the usage store's retention window + on-disk footprint
   * (`GET /admin/api/usage-store`). Secret-free; `null` when the daemon predates
   * the endpoint or the read fails.
   */
  getUsageStore(): Promise<UsageStoreInfo | null>;
  /**
   * Persist the usage retention window (`PUT /admin/api/usage-store`). `0` keeps
   * everything; per-day rollups are never pruned. Applied live — no restart.
   */
  updateUsageRetention(retentionDays: number): Promise<MutationResult>;
  /**
   * Run one usage retention pass now (`POST /admin/api/usage-store/prune`).
   * Bounded by the SAVED window — it cannot delete a day retention keeps.
   */
  pruneUsageStore(): Promise<UsagePruneResult>;
  queryAudit(query: {
    keyId?: string;
    from?: number;
    to?: number;
    limit?: number;
  }): Promise<AuditRecord[]>;
  /** Read process-local, metadata-only upstream routing activity — subscription
   *  accounts and BYO provider keys (key ids only) on one timeline. */
  queryAccountRouteActivity(query?: {
    providerId?: string;
    accountId?: string;
    sessionKey?: string;
    credentialKind?: 'subscription-account' | 'provider-key';
    limit?: number;
  }): Promise<AccountRouteActivityResponse>;
  /** Read process-local, metadata-only per-account server-overload tally. */
  queryOverloadCounters(query?: {
    providerId?: string;
    accountId?: string;
  }): Promise<OverloadCounterResponse>;
  /**
   * Persist the billing segment (`PUT /server` with `{ billing }`,
   * billing-event-stream). Pass `undefined` to reset to defaults (disabled). The
   * daemon preserves the write-only HMAC secret when the patch masks/omits it.
   */
  updateBillingConfig(billing: OutboundApiServerConfig['billing'] | undefined): Promise<MutationResult>;
  /**
   * Read the billing delivery status (`GET /admin/api/billing-status`,
   * billing-event-stream). Secret-free total/delivered/pending counts.
   */
  queryBillingStatus(): Promise<BillingDeliveryStatus>;
  /**
   * Persist the client-fingerprint segment (`PUT /server` with `{ fingerprint }`,
   * subscription-client-fingerprint #7). Pass `undefined` to reset to defaults
   * (disabled). Carries no secret. A change takes effect on daemon restart.
   */
  updateFingerprintConfig(
    fingerprint: OutboundApiServerConfig['fingerprint'] | undefined,
  ): Promise<MutationResult>;
  listKeys(): Promise<OutboundApiKeyInfo[]>;
  createKey(name: string): Promise<CreateKeyResult>;
  revokeKey(id: string): Promise<MutationResult>;
  setKeyEnabled(id: string, enabled: boolean): Promise<MutationResult>;
  /**
   * Reveal the stored plaintext of a key (`GET /keys/:id/reveal`) — the operator
   * "view key" affordance, mirroring the provider key reveal. Succeeds only for
   * keys persisted with a reversible `keySecret` (created after revealable key
   * storage); a legacy hash-only key resolves `{ success: false }`. The UI gates
   * the affordance on each key's `revealable` flag so this is only invoked for
   * revealable keys.
   */
  revealKey(id: string): Promise<{ success: boolean; key?: string; message?: string }>;
  /**
   * Persist the voucher segment (`PUT /server` with `{ voucher }`,
   * voucher-redemption #9). Pass `undefined` to reset to defaults (disabled).
   * Carries no secret.
   */
  updateVoucherConfig(voucher: OutboundApiServerConfig['voucher'] | undefined): Promise<MutationResult>;
  /**
   * Persist the modelNaming segment (`PUT /server` with `{ modelNaming }`,
   * model-name-visibility). Pass `undefined` to reset to defaults (aliases).
   * Carries no secret; the daemon rewrites the Claude integration file when
   * `realNames` changed.
   */
  updateModelNamingConfig(
    modelNaming: OutboundApiServerConfig['modelNaming'] | undefined,
  ): Promise<MutationResult>;
  /** List redemption cards (`GET /admin/api/voucher`) — safe DTOs (no code hash). */
  listVouchers(): Promise<VoucherInfo[]>;
  /**
   * Generate a card (`POST /admin/api/voucher`). Returns the plaintext `CC_…` code
   * ONCE; only the hash is stored. Gated on `voucher.enabled` (403 when disabled).
   */
  generateVoucher(input: VoucherGenerateInput): Promise<GenerateVoucherResult>;
  /** Revoke an UNREDEEMED card (`POST /admin/api/voucher/:id/revoke`). */
  revokeVoucher(id: string): Promise<MutationResult>;
}

// ── Accounts adapter (subscription token management) ──────────────────────────

/** Write-token result — status-only (the submitted token NEVER round-trips). */
export interface WriteTokensResult {
  success: boolean;
  status?: SubscriptionListEntry;
  message?: string;
  /**
   * OAuth-complete only: the daemon answered 410 — the pending sign-in session
   * is gone (expired past its TTL, or the daemon restarted). The pasted code can
   * never succeed against it, so the UI must drop the inline panel and let the
   * user start a fresh authorize round rather than re-submit into a dead session.
   */
  sessionExpired?: boolean;
}

/** Result of an OAuth `start` — the public authorize URL + an opaque session id. */
export interface StartOAuthResult {
  authUrl: string;
  sessionId: string;
  /** Kimi device flow: the code the user enters at the verification URL. */
  userCode?: string;
  /** Copilot GHE sign-ins: the normalized enterprise domain the session rides on. */
  enterpriseUrl?: string;
}

/**
 * Result of an active-account token refresh. `ok` is the daemon's HONEST refresh
 * outcome (false → no refresh token / upstream refresh failed); `status` is the
 * re-read token-free entry. `success` is false only on a transport/HTTP error.
 */
export interface RefreshResult {
  success: boolean;
  ok?: boolean;
  status?: SubscriptionListEntry;
  message?: string;
}

/**
 * Token-free codex loopback sign-in status (app-parity-2 child 5). The daemon
 * captures + persists the token entirely server-side; this poll body NEVER carries
 * a token (`message` is a loopback/exchange failure reason on `error`).
 */
export interface CodexOAuthStatus {
  state: 'pending' | 'done' | 'error';
  message?: string;
}

/**
 * `agent.accounts` — the subscription-account surface. `writeTokens` serializes
 * ONLY the per-provider allowlisted fields (deny-by-default) and reads back only
 * the sanitized status. `startOAuth`/`completeOAuth` drive the daemon's two-phase
 * interactive OAuth login for the OAuth-capable providers (claude/gemini); the
 * submitted code crosses IN only — the minted token never round-trips back.
 */
export interface SubscriptionModelCatalogEntry {
  id: string;
  origin: 'static' | 'discovered';
  displayName?: string;
  supportsImages?: boolean;
  supportsThinking?: boolean;
  thinkingBudget?: number;
  maxTokens?: number;
  maxOutputTokens?: number;
}

export interface SubscriptionModelsResult {
  models: SubscriptionModelCatalogEntry[];
  discovered: boolean;
}

/** `GET /accounts/opencodego/models` — the live zen-half `/v1/models` list. */
export interface OpenCodeGoModelsResult {
  models: string[];
  discovered: boolean;
  error?: string;
}

export interface AgentAccountsApi {
  list(): Promise<AccountsListResponse>;
  listAntigravityModels(): Promise<SubscriptionModelsResult>;
  /** Fetch one (or the ACTIVE) opencodego account's live model list. */
  listOpenCodeGoModels(accountId?: string): Promise<OpenCodeGoModelsResult>;
  /** Read secret-free five-hour/weekly (or provider-equivalent) allowance snapshots. */
  listAllowances(): Promise<AccountAllowancesResult>;
  /** Force-refresh one account's usage endpoint (Claude, Codex, Kimi, OpenCodeGo, Grok, Copilot, Gemini, Antigravity). */
  refreshAllowance(
    providerId: 'claude' | 'codex' | 'kimi' | 'opencodego' | 'grok' | 'copilot' | 'gemini' | 'antigravity',
    accountId: string,
  ): Promise<AccountAllowancesResult>;
  /** Replace the ACTIVE account's credential (token-paste parity). */
  writeTokens(payload: AccountTokenInput): Promise<WriteTokensResult>;
  /**
   * APPEND a new account (+ activate it) with an optional label. The only path
   * that adds a second manual account (the generic write replaces the active one).
   */
  appendTokens(payload: AccountTokenInput, label?: string): Promise<WriteTokensResult>;
  setActive(providerId: SubscriptionProviderId, id: string): Promise<MutationResult>;
  removeAccount(providerId: SubscriptionProviderId, accountId: string): Promise<MutationResult>;
  patchAccount(
    providerId: SubscriptionProviderId,
    accountId: string,
    patch: AccountManagementPatch,
  ): Promise<MutationResult>;
  batchManage(input: AccountBatchInput): Promise<MutationResult & { affected?: number }>;
  testAccount(
    providerId: SubscriptionProviderId,
    accountId: string,
  ): Promise<AccountConnectionTestResult>;
  listAccountEvents(
    providerId: SubscriptionProviderId,
    accountId: string,
  ): Promise<{ success: boolean; events: AccountProbeRecord[]; message?: string }>;
  /** Rename one account's label (label-only; no token touched). */
  renameAccount(
    providerId: SubscriptionProviderId,
    accountId: string,
    label: string,
  ): Promise<MutationResult>;
  /** Set one account's scheduling priority (subscription-account-scheduling;
   *  secret-free, lower = higher precedence). */
  setAccountPriority(
    providerId: SubscriptionProviderId,
    accountId: string,
    priority: number,
  ): Promise<MutationResult>;
  /** Set (or CLEAR, with `undefined`) one account's per-account proxy override
   *  (upstream-proxy). The proxy password is masked on read + preserved write-only. */
  setAccountProxy(
    providerId: SubscriptionProviderId,
    accountId: string,
    proxy: ProxyConfig | undefined,
  ): Promise<MutationResult>;
  /** Set (or CLEAR, with `undefined`) one account's `supportedModels`
   *  (subscription-account-model-map) — an array allow-list (skip-only) or an
   *  object logical→actual remap. Secret-free (model ids only). */
  setAccountSupportedModels(
    providerId: SubscriptionProviderId,
    accountId: string,
    supportedModels: string[] | Record<string, string> | undefined,
  ): Promise<MutationResult>;
  /** Set (or CLEAR, with `undefined`) one account's model mapping override
   *  (account-pool model routing) — `{ source, target }` rows. Secret-free. */
  setAccountModelMappings(
    providerId: SubscriptionProviderId,
    accountId: string,
    modelMappings: import('./types-accounts').AccountModelMappingView[] | undefined,
  ): Promise<MutationResult>;
  /** Refresh the ACTIVE account's OAuth token (claude/codex/gemini only). */
  refreshProvider(providerId: SubscriptionProviderId): Promise<RefreshResult>;
  clearProvider(providerId: SubscriptionProviderId): Promise<MutationResult>;
  startOAuth(
    providerId: SubscriptionProviderId,
    options?: { enterpriseUrl?: string },
  ): Promise<StartOAuthResult>;
  completeOAuth(
    providerId: SubscriptionProviderId,
    input: { sessionId: string; code: string; label?: string },
  ): Promise<WriteTokensResult>;
  /**
   * Poll a codex loopback sign-in's status (app-parity-2 child 5). codex is
   * loopback+poll (not code-paste): `startOAuth('codex')` arms the daemon loopback,
   * the browser completes the redirect, and this polls the token-free status until
   * `done`/`error`. The token is captured + persisted entirely daemon-side.
   */
  pollCodexOAuth(sessionId: string): Promise<CodexOAuthStatus>;
  pollKimiOAuth(sessionId: string): Promise<CodexOAuthStatus>;
  pollGrokOAuth(sessionId: string): Promise<CodexOAuthStatus>;
  pollCopilotOAuth(sessionId: string): Promise<CodexOAuthStatus>;
  pollAntigravityOAuth(sessionId: string): Promise<CodexOAuthStatus>;
  cancelAntigravityOAuth(sessionId: string): Promise<MutationResult>;
  /** Cancel an in-flight kimi/grok/copilot device-code sign-in. */
  cancelKimiOAuth(sessionId: string): Promise<MutationResult>;
  cancelGrokOAuth(sessionId: string): Promise<MutationResult>;
  cancelCopilotOAuth(sessionId: string): Promise<MutationResult>;
  cancelCodexOAuth(sessionId: string): Promise<MutationResult>;
  /**
   * Import the daemon machine's external CLI login (~/.claude/.credentials.json
   * / ~/.codex/auth.json) as a new managed account (external-cli-sync). The
   * read + append happen entirely daemon-side; the response is status-only.
   */
  importExternalCli(providerId: 'claude' | 'codex', label?: string): Promise<MutationResult>;
}

// ── Code CLI launch adapter (dashboard parity) ────────────────────────────────

/** One tracked CLI + whether its binary is on the daemon host's PATH. */
export interface CliStatus {
  id: string;
  displayName: string;
  command: string;
  installed: boolean;
  /** Has a known global install command (the card shows an Install button). */
  installable: boolean;
  /** Has a launcher builder (install-only CLIs hide the Launch button). */
  launchable?: boolean;
}

/** Version probe outcome for one installed CLI (each field is best-effort). */
export interface CliVersionStatus {
  /** Version reported by the installed binary (`--version`). */
  installed?: string;
  /** Latest release on the npm registry (npm-installed CLIs only). */
  latest?: string;
}

/** CLI id → version status (installed CLIs only). */
export type CliVersionMap = Record<string, CliVersionStatus>;

/** Upgrade outcome; `version` is the re-probed version after a successful run. */
export interface CliUpgradeResult extends MutationResult {
  version?: string;
}

/** A running launch (token-free — the route token rides only the terminal env). */
export interface CliSession {
  id: string;
  cli: string;
  providerId: string;
  model: string;
  /**
   * Key-scoped codex rows: the gateway key the terminal authenticates as.
   * providerId/model are empty for these — routing follows the key's bindings.
   */
  keyId?: string;
  keyName?: string;
  /** Route-pinned codex rows: the downstream route this terminal is pinned to. */
  bindingId?: string;
  bindingName?: string;
  startedAt: string;
}

/** Secret-free metadata for one Codex rollout discovered under CODEX_HOME. */
export interface CodexSessionSummary {
  id: string;
  cwd: string;
  rolloutPath: string;
  provider: string | null;
  jsonlProvider: string | null;
  model: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  fileSize: number | null;
  fileModifiedAt: string | null;
  status: 'ready' | 'missing_rollout' | 'unreadable_rollout';
  inStateDatabase: boolean;
}

export interface CodexStateDatabaseStatus {
  path: string;
  available: boolean;
  reason?: string;
}

export interface CodexSessionListResponse {
  projectPath: string;
  codexHome: string;
  stateDatabase: CodexStateDatabaseStatus;
  sessions: CodexSessionSummary[];
  warnings: string[];
}

export interface CodexSessionProviderPlan {
  id: string;
  provider: string | null;
  model: string | null;
  rolloutPath: string;
  status: 'ready' | 'missing_rollout' | 'unreadable_rollout' | 'blocked';
  providers: string[];
  matchingFields: number;
  changedFields: number;
  sqliteWillUpdate: boolean;
  action: 'update' | 'no_change' | 'blocked';
  reason?: string;
}

export interface CodexSessionProviderPreview {
  projectPath: string;
  fromProvider: string | null;
  toProvider: string;
  stateDatabase: CodexStateDatabaseStatus;
  sessions: CodexSessionProviderPlan[];
  warnings: string[];
}

export interface CodexSessionProviderApplyResult {
  ok: true;
  projectPath: string;
  fromProvider: string | null;
  toProvider: string;
  updatedSessions: number;
  jsonlFiles: number;
  jsonlFields: number;
  sqliteRows: number;
  backups: string[];
}

export type CodexSessionListResult =
  | { success: true; result: CodexSessionListResponse }
  | { success: false; message: string };
export type CodexSessionPreviewResult =
  | { success: true; result: CodexSessionProviderPreview }
  | { success: false; message: string };
export type CodexSessionApplyResult =
  | { success: true; result: CodexSessionProviderApplyResult }
  | { success: false; message: string };

/** Result of a launch — sessionId + the resolved provider/model (or key), or a failure. */
export interface CliLaunchResult {
  success: boolean;
  sessionId?: string;
  providerId?: string;
  model?: string;
  /** Key-scoped codex launches: the gateway key the terminal authenticates as. */
  keyId?: string;
  keyName?: string;
  /** Route-pinned codex launches: the downstream route the terminal is pinned to. */
  bindingId?: string;
  bindingName?: string;
  message?: string;
}

/** Native CLI whose ordinary invocation is persistently routed through Omnicross. */
export type CliIntegrationClient = 'codex' | 'claude';

/** Secret-free reconciliation state returned by `GET /admin/api/integrations`. */
export type CliIntegrationStatusKind =
  | 'not-installed'
  | 'enabled'
  | 'configuration-drift'
  | 'configuration-missing'
  | 'key-missing';

export interface CliIntegrationKeyStatus {
  id: string;
  name: string;
  keyPrefix: string;
  ownership: 'managed' | 'selected';
  revealable: boolean;
  enabled: boolean;
  revoked: boolean;
  allowedEndpoints: OutboundPermissionId[];
  requiredEndpoints: OutboundPermissionId[];
  loopbackOnly: boolean;
}

/**
 * One persistent native-CLI integration. The shared gateway key is deliberately
 * absent from this DTO: neither the admin response nor the React layer may see it.
 */
export interface CliIntegrationStatus {
  client: CliIntegrationClient;
  status: CliIntegrationStatusKind;
  configPath: string;
  installedAt?: number;
  gatewayBaseUrl?: string;
  message?: string;
  key?: CliIntegrationKeyStatus;
}

export interface CliIntegrationsOverview {
  integrations: CliIntegrationStatus[];
  gateway: OutboundApiServerStatus;
}

/** Redacted, side-effect-free preview of a persistent integration change. */
export interface CliIntegrationPlan {
  client: CliIntegrationClient;
  configPath: string;
  action: 'install' | 'none' | 'repair';
  canApply: boolean;
  /** Logical field names only — never native file content or a credential value. */
  changes: string[];
  warnings: string[];
}

export type CliIntegrationPlanResult =
  | { success: true; plan: CliIntegrationPlan }
  | { success: false; message: string };

export type CliIntegrationsResult =
  | { success: true; overview: CliIntegrationsOverview }
  | { success: false; message: string };

/**
 * `agent.cli` — the Code CLI launch surface. `launch` opens an external terminal
 * (on the daemon host) running the CLI pointed at the daemon proxy; the route
 * token never crosses back to the dashboard (it rides only the terminal env).
 */
export interface AgentCliApi {
  list(): Promise<CliStatus[]>;
  /** Run the CLI's global install command on the daemon host (npm/curl). */
  install(cli: string): Promise<MutationResult>;
  /**
   * Installed + npm-latest versions per CLI id (installed CLIs only; empty map
   * when the daemon is unreachable). Drives the version display + Upgrade hint.
   */
  versions(): Promise<CliVersionMap>;
  /** Re-install the CLI at its latest release on the daemon host. */
  upgrade(cli: string): Promise<CliUpgradeResult>;
  launch(
    cli: string,
    input?: {
      cwd?: string;
      providerId?: string;
      model?: string;
      keyId?: string;
      /** Codex only: pin the launch to ONE downstream route (id). */
      bindingId?: string;
      /** Launch with auto-approve (codex --approve-for-me, claude
       *  --dangerously-skip-permissions); absent keeps the CLI's own policy. */
      autoApprove?: boolean;
    },
  ): Promise<CliLaunchResult>;
  sessions(): Promise<CliSession[]>;
  stop(id: string): Promise<MutationResult>;
  listCodexSessions(projectPath: string): Promise<CodexSessionListResult>;
  previewCodexSessionProviderSwitch(input: {
    projectPath: string;
    sessionIds: string[];
    fromProvider?: string;
    toProvider: string;
  }): Promise<CodexSessionPreviewResult>;
  applyCodexSessionProviderSwitch(input: {
    projectPath: string;
    sessionIds: string[];
    fromProvider?: string;
    toProvider: string;
  }): Promise<CodexSessionApplyResult>;
  /** Inspect the two persistent CLI integrations without returning their shared key. */
  getIntegrations(): Promise<CliIntegrationsResult>;
  planIntegration(
    client: CliIntegrationClient,
    input?: { configPath?: string },
  ): Promise<CliIntegrationPlanResult>;
  /** Write the managed native CLI config. An omitted path selects the platform default. */
  installIntegration(
    client: CliIntegrationClient,
    input?: { configPath?: string },
  ): Promise<MutationResult>;
  /** Restore the native CLI config captured before Omnicross installed the integration. */
  removeIntegration(client: CliIntegrationClient): Promise<MutationResult>;
  /** Reconcile a moved or changed managed config while preserving unrelated settings. */
  repairIntegration(client: CliIntegrationClient): Promise<MutationResult>;
  /** Bind a revealable access key; the daemon grants the client's required endpoints. */
  bindIntegrationKey(client: CliIntegrationClient, keyId: string): Promise<MutationResult>;
  /** Rotate the shared least-privilege key. Its plaintext never crosses this API. */
  rotateIntegrationKey(): Promise<MutationResult>;
}
