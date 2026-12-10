/**
 * types-accounts.ts — hand-mirrored daemon admin-API DTOs for the Accounts /
 * Subscriptions page (`/admin/api/accounts`).
 *
 * SECRET SPINE: the sanitized read shapes NEVER carry a raw token; the write
 * input shapes carry ONLY the per-provider allowlisted fields the daemon's
 * `validateTokenBody` accepts. The write RESPONSE is status-only (a
 * `SubscriptionListEntry`) — the submitted token never round-trips.
 */

/** Stable IDs for built-in subscription providers. */
export type SubscriptionProviderId =
  | 'claude'
  | 'codex'
  | 'gemini'
  | 'opencodego'
  | 'kimi'
  | 'grok'
  | 'copilot'
  | 'antigravity';

/** Token lifecycle status. */
export type TokenStatus = 'unconfigured' | 'authorized' | 'configured' | 'expired' | 'error';

/** Managed-account credential warning code computed by the daemon. */
export type SyncWarningCode = 'duplicate-token';

/**
 * One per-account model mapping row (account-pool model routing): `source` is
 * an exact requested model id, a `*`-wildcard pattern, or `*`; `target` is the
 * model this account sends for a match.
 */
export interface AccountModelMappingView {
  source: string;
  target: string;
}

/** Status of a single subscription provider's credential. */
export interface SubscriptionStatusEntry {
  providerId: SubscriptionProviderId;
  ok: boolean;
  reason?:
    | 'missing-credential'
    | 'expired'
    | 'reauth-required'
    | 'refresh-failed'
    | 'not-refreshable'
    | 'unknown';
  /** ISO timestamp when the credential expires (OAuth providers only). */
  expiresAt?: string;
}

/** Catalog entry (`accounts` array from `GET /accounts`). */
export interface SubscriptionListEntry {
  providerId: SubscriptionProviderId;
  displayName: string;
  kind: 'pass-through' | 'oauth-bearer' | 'static-bearer';
  credentialStatus: SubscriptionStatusEntry;
}

/**
 * Sanitized view of a single account (`providerAccounts[providerId][]`).
 * NEVER carries raw token material.
 *
 * The daemon's sanitizer already projects the non-secret metadata below
 * (`authMethod` / `subscriptionLevel` / `lastRefreshedAt` / `isSetupToken`); the
 * app surfaces them in the expandable account-row detail panel. They remain
 * optional — a row missing any of them simply omits that detail line.
 */
export interface SubscriptionAccountSanitized {
  id: string;
  label?: string;
  enabled: boolean;
  group: string;
  tags: string[];
  status: TokenStatus;
  authMethod?: string;
  subscriptionLevel?: string;
  expiresAt?: string;
  lastRefreshedAt?: string;
  isSetupToken?: boolean;
  hasAccessToken: boolean;
  isActive: boolean;
  schedulable: boolean;
  /** Read-only projection of the configured allowance scheduling policy. */
  allowanceAction?: 'normal' | 'demote' | 'pause' | 'ignore';
  allowanceEffectivePriority?: number;
  allowanceUsedPercent?: number;
  allowanceResumeAt?: string;
  errorMessage?: string;
  /** Editable scheduling precedence (subscription-account-scheduling); default 50
   *  when absent (lower = higher precedence). */
  priority?: number;
  /** Display-only ISO timestamp of the last scheduler selection. */
  lastUsedAt?: string;
  /** Credential-sync warning for this account (external-cli-sync). */
  syncWarning?: SyncWarningCode;
  /** Live scheduling-health state (subscription-account-health); in-memory. */
  health?: 'healthy' | 'rate_limited' | 'overloaded' | 'transient' | 'quota_exhausted' | 'blocked';
  /** ISO instant the current health cooldown elapses (absent for healthy/blocked). */
  cooldownUntil?: string;
  /** Secret-free per-account proxy view (upstream-proxy); password masked. */
  proxy?: SanitizedProxyConfig;
  /** Per-account model support / remap (subscription-account-model-map): an array
   *  allow-list (skip-only) or an object logical→actual map. Absent ⇒ all models,
   *  no remap. Secret-free (model ids only). */
  supportedModels?: string[] | Record<string, string>;
  /** Per-account model mapping OVERRIDE (account-pool model routing): rows match
   *  the client's requested model (exact → `*`-pattern → catch-all) and their
   *  target replaces the pool-level mapping for requests THIS account serves.
   *  Absent ⇒ the account pool's own mapping applies. Secret-free. */
  modelMappings?: AccountModelMappingView[];
  /** COARSE client-fingerprint captured-status (subscription-client-fingerprint #7):
   *  whether this account has a frozen client identity. Present only when replay is
   *  enabled (claude only). Boolean ONLY — the raw captured headers never leave. */
  identityCaptured?: boolean;
  /** ISO instant the fingerprint identity was frozen / last refreshed. */
  identityCapturedAt?: string;
}

/**
 * Secret-free per-account/global proxy view (upstream-proxy) — mirrors the daemon
 * `SanitizedProxyConfig`. The password is NEVER carried, only a `hasPassword` flag
 * plus a display-safe `host:port` endpoint.
 */
export interface SanitizedProxyConfig {
  kind: 'url' | 'http' | 'https' | 'socks5';
  endpoint?: string;
  username?: string;
  hasPassword: boolean;
}

/** `GET /admin/api/accounts` response. */
export interface AccountsListResponse {
  accounts: SubscriptionListEntry[];
  providerAccounts: Record<SubscriptionProviderId, SubscriptionAccountSanitized[]>;
  /**
   * Which providers have a usable external CLI login file on the daemon's
   * machine (external-cli-sync) — drives the "import existing CLI login"
   * affordance. Pure presence booleans, never a token. Absent on older daemons.
   */
  externalCli?: { claude?: boolean; codex?: boolean };
}

/** Deny-by-default non-secret account metadata patch accepted by the daemon. */
export interface AccountManagementPatch {
  label?: string;
  enabled?: boolean;
  priority?: number;
  group?: string | null;
  tags?: string[];
}

export interface AccountManagementRef {
  providerId: SubscriptionProviderId;
  accountId: string;
}

export type AccountBatchInput =
  | { action: 'enable' | 'disable' | 'delete'; accounts: AccountManagementRef[] }
  | { action: 'set-group'; accounts: AccountManagementRef[]; group: string | null };

export interface AccountProbeRecord {
  ts: number;
  ok: boolean;
  status?: number | null;
  latencyMs?: number;
  tier: 'local' | 'upstream' | 'generation';
}

export interface AccountConnectionTestResult {
  success: boolean;
  ok?: boolean;
  marked?: boolean;
  tier?: AccountProbeRecord['tier'];
  model?: string;
  /** Upstream HTTP status when the probe reached the upstream. */
  status?: number;
  message?: string;
}

/** Availability/freshness of one normalized subscription allowance window. */
export type AllowanceWindowState = 'fresh' | 'stale' | 'unavailable' | 'unsupported';

/** Secret-free normalized allowance window returned by the daemon. */
export interface AllowanceWindow {
  id: string;
  label: string;
  scope: 'all' | 'model-family';
  modelFamily?: string;
  usedPercent: number | null;
  windowMinutes?: number;
  resetsAt?: string;
  remainingSeconds?: number;
  state: AllowanceWindowState;
}

/** Secret-free allowance snapshot for one managed subscription account. */
export interface AccountAllowanceSnapshot {
  providerId: SubscriptionProviderId;
  accountId: string;
  source: 'oauth-usage-api' | 'response-headers';
  observedAt: string;
  expiresAt?: string;
  windows: AllowanceWindow[];
  lastErrorCode?: string;
  primaryOverSecondaryLimitPercent?: number;
}

/** Honest adapter result: a failed allowance request never erases cached rows. */
export interface AccountAllowancesResult {
  success: boolean;
  allowances: AccountAllowanceSnapshot[];
  message?: string;
}

// ── Per-provider token-write input shapes (allowlisted fields ONLY) ───────────
//
// These are the shapes the app's write form collects and the adapter serializes
// field-by-field (deny-by-default). Each mirrors the daemon's per-provider
// `validateTokenBody` allowlist exactly — a field outside the list is never sent.

/** Claude write input — `authMethod ∈ {oauth,setup_token,manual}`. */
export interface ClaudeTokenInput {
  authMethod: 'oauth' | 'setup_token' | 'manual';
  status: TokenStatus;
  subscriptionLevel?: 'Free' | 'Pro' | 'Max';
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  setupTokenExpiresAt?: string;
  lastRefreshedAt?: string;
  errorMessage?: string;
  scopes?: string[];
  isSetupToken?: boolean;
}

/** Codex write input — `authMethod ∈ {oauth,manual}`. */
export interface CodexTokenInput {
  authMethod: 'oauth' | 'manual';
  status: TokenStatus;
  accessToken?: string;
  refreshToken?: string;
  idToken?: string;
  expiresAt?: string;
  accountId?: string;
  email?: string;
  organizationId?: string;
  lastRefreshedAt?: string;
  errorMessage?: string;
}

/** Gemini write input — `authMethod ∈ {oauth,manual}`. */
export interface GeminiTokenInput {
  authMethod: 'oauth' | 'manual';
  status: TokenStatus;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  lastRefreshedAt?: string;
  errorMessage?: string;
}

/** OpenCodeGo write input — `authMethod === 'manual'` ONLY. */
export interface OpenCodeGoTokenInput {
  authMethod: 'manual';
  status: 'unconfigured' | 'configured' | 'error';
  apiKey?: string;
  baseUrl?: string;
  zenBaseUrl?: string;
  lastRefreshedAt?: string;
  errorMessage?: string;
}

/** The discriminated union of all four write inputs. */
/** Kimi manual-token write input (device-flow logins fill the rest daemon-side). */
export interface KimiTokenInput {
  authMethod: 'oauth' | 'manual';
  status: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  accountId?: string;
  deviceId?: string;
  lastRefreshedAt?: string;
  errorMessage?: string;
}

/** Grok manual-token write input (device-flow logins fill the rest daemon-side). */
export interface GrokTokenInput {
  authMethod: 'oauth' | 'manual';
  status: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  accountId?: string;
  lastRefreshedAt?: string;
  errorMessage?: string;
}

/** Copilot manual-token write input (device-flow logins fill the rest daemon-side). */
export interface CopilotTokenInput {
  authMethod: 'oauth' | 'manual';
  status: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  accountId?: string;
  email?: string;
  apiEndpoint?: string;
  enterpriseUrl?: string;
  lastRefreshedAt?: string;
  errorMessage?: string;
}

/** Manual antigravity token entry (the daemon's antigravity field allowlist). */
export interface AntigravityTokenInput {
  authMethod: 'oauth' | 'manual';
  status: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: string;
  email?: string;
  projectId?: string;
  lastRefreshedAt?: string;
  errorMessage?: string;
}

export type AccountTokenInput =
  | { providerId: 'claude'; input: ClaudeTokenInput }
  | { providerId: 'codex'; input: CodexTokenInput }
  | { providerId: 'gemini'; input: GeminiTokenInput }
  | { providerId: 'opencodego'; input: OpenCodeGoTokenInput }
  | { providerId: 'kimi'; input: KimiTokenInput }
  | { providerId: 'grok'; input: GrokTokenInput }
  | { providerId: 'copilot'; input: CopilotTokenInput }
  | { providerId: 'antigravity'; input: AntigravityTokenInput };
