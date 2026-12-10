/**
 * accountsWrite — the daemon admin API's subscription-token WRITE path
 * (`PUT|POST|DELETE /admin/api/accounts/:providerId`, design D1/D3/D4/D5).
 *
 * Extracted from `adminApi.ts` (file-size discipline, design D6) so the write
 * handler + the per-provider body validators live in one focused module.
 *
 * SECRET SPINE (the load-bearing invariant): the token flows IN via the POST/PUT
 * body and NEVER OUT. The write/clear response is STATUS-ONLY — the token-free
 * `SubscriptionListEntry` for that provider (or a `{ ok: true }` ack). The handler
 * NEVER serializes the request body (or any token field) back. The least-authority
 * `SubscriptionTokenWriter` dep exposes ONLY `writeProviderTokens` / `clearProvider`,
 * so this layer is structurally unable to read a stored token.
 *
 * @module @omnicross/daemon/admin/accountsWrite
 */

import type {
  AccountModelMapping,
  ClaudeTokenConfig,
  CodexTokenConfig,
  GeminiTokenConfig,
  GrokTokenConfig,
  KimiTokenConfig,
  CopilotTokenConfig,
  ProxyConfig,
  SubscriptionAccountSanitized,
  TokenStatus,
} from '@omnicross/contracts/account-tokens-types';
import type {
  OpenCodeGoTokenConfig,
  SubscriptionListEntry,
  SubscriptionProviderId,
} from '@omnicross/contracts/subscription-types';

import type { SubscriptionTokenBlock } from '../ports/JsonSubscriptionCredentialStore';
import type {
  AccountBatchMutation,
  AccountMetadataPatch,
  AccountRef,
} from '../ports/account-multi';

/**
 * Least-authority writer handle (design D4): the admin write path sees ONLY the
 * mutation methods of the credential store, never a token-returning read. Wired
 * in `bootstrap.ts` from the concrete `daemon.credentialStore`.
 */
export interface SubscriptionTokenWriter {
  writeProviderTokens(providerId: SubscriptionProviderId, config: SubscriptionTokenBlock): Promise<void>;
  clearProvider(providerId: SubscriptionProviderId): Promise<void>;
  // Multi-account management (subscription-multi-account D5/D8). All secret-free:
  // a switch/remove/rename never returns a token; the sanitized list omits all
  // token material. These are daemon-only concrete-store methods, NOT on the port.
  setActiveAccount(providerId: SubscriptionProviderId, id: string): Promise<{ ok: boolean }>;
  removeAccount(providerId: SubscriptionProviderId, id: string): Promise<{ removed: boolean }>;
  /** Rename one account's label (label-only; rejects an unknown id). */
  renameAccount(providerId: SubscriptionProviderId, id: string, label: string): Promise<{ ok: boolean }>;
  /** Set one account's scheduling priority (secret-free; rejects an unknown id).
   *  subscription-account-scheduling — lets an operator order a pool. */
  setAccountPriority(providerId: SubscriptionProviderId, id: string, priority: number): Promise<{ ok: boolean }>;
  /** Patch non-secret account management metadata in one write. */
  patchAccountMetadata(
    providerId: SubscriptionProviderId,
    id: string,
    patch: AccountMetadataPatch,
  ): Promise<{ ok: boolean }>;
  /** All-or-nothing multi-provider account management mutation. */
  batchManageAccounts(
    refs: AccountRef[],
    mutation: AccountBatchMutation,
  ): Promise<{ ok: true; affected: number } | { ok: false; missing: AccountRef }>;
  /** Set (or CLEAR, with `undefined`) one account's per-account proxy override
   *  (upstream-proxy). The `proxy.password` is a secret (encrypted at rest, masked
   *  in the sanitized view). Rejects an unknown id. */
  setAccountProxy(
    providerId: SubscriptionProviderId,
    id: string,
    proxy: ProxyConfig | undefined,
  ): Promise<{ ok: boolean }>;
  /** Set (or CLEAR, with `undefined`) one account's `supportedModels`
   *  (subscription-account-model-map). Secret-free (model ids only). Rejects an
   *  unknown id. An array = allow-list (skip-only); an object = allow-list keys +
   *  logical→actual remap values. */
  setAccountSupportedModels(
    providerId: SubscriptionProviderId,
    id: string,
    supportedModels: string[] | Record<string, string> | undefined,
  ): Promise<{ ok: boolean }>;
  /** Set (or CLEAR, with `undefined`) one account's per-account MODEL MAPPING
   *  override (account-pool model routing). Secret-free (model ids/patterns
   *  only). Rejects an unknown id. */
  setAccountModelMappings(
    providerId: SubscriptionProviderId,
    id: string,
    modelMappings: AccountModelMapping[] | undefined,
  ): Promise<{ ok: boolean }>;
  listSanitizedAccounts(): Promise<Record<string, SubscriptionAccountSanitized[]>>;
  // Active-account OAuth token refresh (oauth design D4). Each returns an HONEST
  // boolean (false when the active block has no refresh_token, or the upstream
  // refresh failed) and NEVER returns a token. opencodego has no refresh (static).
  refreshClaudeToken(): Promise<boolean>;
  refreshCodexToken(): Promise<boolean>;
  refreshGeminiToken(): Promise<boolean>;
  // External CLI import: detection is pure file presence (never a token); import
  // appends + activates a COPY-ONLY account. It never takes ownership of, writes,
  // or changes the native CLI store. Both run entirely daemon-side — the
  // credential files live on the daemon's machine.
  listExternalCliAvailability(): Promise<Record<'claude' | 'codex', boolean>>;
  importExternalCliAccount(
    providerId: 'claude' | 'codex',
    label?: string,
  ): Promise<
    | {
        ok: true;
        id: string;
        nativeCredentialMode: 'read-only';
        refreshWritesNativeCredentials: false;
      }
    | { ok: false; reason: 'no-credential' }
  >;
}

/** Token-free status reader for the write response (NOT a token-returning surface). */
export interface AccountsStatusReader {
  listAll(): Promise<unknown[]>;
}

const VALID_PROVIDER_IDS: readonly SubscriptionProviderId[] = [
  'claude',
  'codex',
  'gemini',
  'opencodego',
  'kimi',
  'grok',
  'copilot',
  'antigravity',
];

/** Narrow a path segment to a known `SubscriptionProviderId` (or `null`). */
export function asSubscriptionProviderId(id: string | undefined): SubscriptionProviderId | null {
  return VALID_PROVIDER_IDS.includes(id as SubscriptionProviderId)
    ? (id as SubscriptionProviderId)
    : null;
}

const ACCOUNT_PATCH_KEYS = new Set(['label', 'enabled', 'priority', 'group', 'tags']);

/** Validate a deny-by-default metadata patch. No credential field is accepted. */
export function validateAccountMetadataPatch(
  body: Record<string, unknown>,
): AccountMetadataPatch | null {
  const keys = Object.keys(body);
  if (keys.length === 0 || keys.some((key) => !ACCOUNT_PATCH_KEYS.has(key))) return null;
  const patch: AccountMetadataPatch = {};
  if ('label' in body) {
    if (typeof body['label'] !== 'string' || body['label'].trim().length > 120) return null;
    patch.label = body['label'].trim();
  }
  if ('enabled' in body) {
    if (typeof body['enabled'] !== 'boolean') return null;
    patch.enabled = body['enabled'];
  }
  if ('priority' in body) {
    const priority = body['priority'];
    if (typeof priority !== 'number' || !Number.isFinite(priority) || priority < -10_000 || priority > 10_000) return null;
    patch.priority = priority;
  }
  if ('group' in body) {
    const group = body['group'];
    if (group !== null && typeof group !== 'string') return null;
    const normalized = typeof group === 'string' ? group.trim() : null;
    if (normalized !== null && normalized.length > 80) return null;
    patch.group = normalized || null;
  }
  if ('tags' in body) {
    const tags = body['tags'];
    if (!Array.isArray(tags) || tags.length > 20) return null;
    const normalized = tags.map((tag) => typeof tag === 'string' ? tag.trim() : '');
    if (normalized.some((tag) => !tag || tag.length > 40)) return null;
    patch.tags = [...new Set(normalized)];
  }
  return patch;
}

export type ValidAccountBatch = { refs: AccountRef[]; mutation: AccountBatchMutation };

/** Validate a bounded, duplicate-free multi-provider batch request. */
export function validateAccountBatchBody(body: Record<string, unknown>): ValidAccountBatch | null {
  const action = body['action'];
  const rawAccounts = body['accounts'];
  if (!Array.isArray(rawAccounts) || rawAccounts.length < 1 || rawAccounts.length > 100) return null;
  if (action !== 'enable' && action !== 'disable' && action !== 'set-group' && action !== 'delete') return null;
  const refs: AccountRef[] = [];
  const seen = new Set<string>();
  for (const raw of rawAccounts) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    const providerId = typeof row['providerId'] === 'string' ? asSubscriptionProviderId(row['providerId']) : null;
    const accountId = typeof row['accountId'] === 'string' ? row['accountId'].trim() : '';
    if (!providerId || !accountId || accountId.length > 200) return null;
    const key = `${providerId}\0${accountId}`;
    if (seen.has(key)) return null;
    seen.add(key);
    refs.push({ providerId, accountId });
  }
  if (action === 'set-group') {
    const group = body['group'];
    if (group !== null && typeof group !== 'string') return null;
    const normalized = typeof group === 'string' ? group.trim() : null;
    if (normalized !== null && normalized.length > 80) return null;
    return { refs, mutation: { action, group: normalized || null } };
  }
  return { refs, mutation: { action } };
}

// ── Per-provider body validators ──────────────────────────────────────────────
//
// Each returns the typed block on a valid shape, or `null` on malformed input
// (→ 400). They REQUIRE `authMethod` + `status` and copy through only the known
// optional fields (no arbitrary keys reach `tokens.json`). The token strings are
// NOT logged or echoed — they are written through the store and dropped here.

const CLAUDE_AUTH_METHODS = new Set(['oauth', 'setup_token', 'manual']);
const OAUTH_AUTH_METHODS = new Set(['oauth', 'manual']);
const TOKEN_STATUSES = new Set<TokenStatus>([
  'unconfigured',
  'authorized',
  'configured',
  'expired',
  'error',
]);
const OPENCODEGO_STATUSES = new Set(['unconfigured', 'configured', 'error']);

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function strArr(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  return v.filter((x): x is string => typeof x === 'string');
}

function validateClaude(body: Record<string, unknown>): ClaudeTokenConfig | null {
  const authMethod = str(body['authMethod']);
  const status = str(body['status']);
  if (!authMethod || !CLAUDE_AUTH_METHODS.has(authMethod)) return null;
  if (!status || !TOKEN_STATUSES.has(status as TokenStatus)) return null;
  const subscriptionLevel = str(body['subscriptionLevel']);
  const out: ClaudeTokenConfig = {
    authMethod: authMethod as ClaudeTokenConfig['authMethod'],
    status: status as TokenStatus,
  };
  if (subscriptionLevel === 'Free' || subscriptionLevel === 'Pro' || subscriptionLevel === 'Max') {
    out.subscriptionLevel = subscriptionLevel;
  }
  copyOptional(out, body, ['accessToken', 'refreshToken', 'expiresAt', 'setupTokenExpiresAt', 'lastRefreshedAt', 'errorMessage']);
  const scopes = strArr(body['scopes']);
  if (scopes) out.scopes = scopes;
  if (typeof body['isSetupToken'] === 'boolean') out.isSetupToken = body['isSetupToken'];
  return out;
}

function validateCodex(body: Record<string, unknown>): CodexTokenConfig | null {
  const authMethod = str(body['authMethod']);
  const status = str(body['status']);
  if (!authMethod || !OAUTH_AUTH_METHODS.has(authMethod)) return null;
  if (!status || !TOKEN_STATUSES.has(status as TokenStatus)) return null;
  const out: CodexTokenConfig = {
    authMethod: authMethod as CodexTokenConfig['authMethod'],
    status: status as TokenStatus,
  };
  copyOptional(out, body, [
    'accessToken', 'refreshToken', 'idToken', 'expiresAt', 'accountId',
    'email', 'organizationId', 'lastRefreshedAt', 'errorMessage',
  ]);
  return out;
}

function validateGemini(body: Record<string, unknown>): GeminiTokenConfig | null {
  const authMethod = str(body['authMethod']);
  const status = str(body['status']);
  if (!authMethod || !OAUTH_AUTH_METHODS.has(authMethod)) return null;
  if (!status || !TOKEN_STATUSES.has(status as TokenStatus)) return null;
  const out: GeminiTokenConfig = {
    authMethod: authMethod as GeminiTokenConfig['authMethod'],
    status: status as TokenStatus,
  };
  copyOptional(out, body, ['accessToken', 'refreshToken', 'expiresAt', 'lastRefreshedAt', 'errorMessage']);
  return out;
}

function validateKimi(body: Record<string, unknown>): KimiTokenConfig | null {
  const authMethod = str(body['authMethod']);
  const status = str(body['status']);
  if (!authMethod || !OAUTH_AUTH_METHODS.has(authMethod)) return null;
  if (!status || !TOKEN_STATUSES.has(status as TokenStatus)) return null;
  const out: KimiTokenConfig = {
    authMethod: authMethod as KimiTokenConfig['authMethod'],
    status: status as TokenStatus,
  };
  copyOptional(out, body, ['accessToken', 'refreshToken', 'expiresAt', 'accountId', 'deviceId', 'lastRefreshedAt', 'errorMessage']);
  return out;
}

function validateGrok(body: Record<string, unknown>): GrokTokenConfig | null {
  const authMethod = str(body['authMethod']);
  const status = str(body['status']);
  if (!authMethod || !OAUTH_AUTH_METHODS.has(authMethod)) return null;
  if (!status || !TOKEN_STATUSES.has(status as TokenStatus)) return null;
  const out: GrokTokenConfig = {
    authMethod: authMethod as GrokTokenConfig['authMethod'],
    status: status as TokenStatus,
  };
  copyOptional(out, body, ['accessToken', 'refreshToken', 'expiresAt', 'accountId', 'lastRefreshedAt', 'errorMessage']);
  return out;
}

function validateCopilot(body: Record<string, unknown>): CopilotTokenConfig | null {
  const authMethod = str(body['authMethod']);
  const status = str(body['status']);
  if (!authMethod || !OAUTH_AUTH_METHODS.has(authMethod)) return null;
  if (!status || !TOKEN_STATUSES.has(status as TokenStatus)) return null;
  const out: CopilotTokenConfig = {
    authMethod: authMethod as CopilotTokenConfig['authMethod'],
    status: status as TokenStatus,
  };
  copyOptional(out, body, [
    'accessToken', 'refreshToken', 'expiresAt', 'accountId', 'email',
    'apiEndpoint', 'enterpriseUrl', 'lastRefreshedAt', 'errorMessage',
  ]);
  return out;
}

function validateOpenCodeGo(body: Record<string, unknown>): OpenCodeGoTokenConfig | null {
  const authMethod = str(body['authMethod']);
  const status = str(body['status']);
  if (authMethod !== 'manual') return null;
  if (!status || !OPENCODEGO_STATUSES.has(status)) return null;
  const out: OpenCodeGoTokenConfig = {
    authMethod: 'manual',
    status: status as OpenCodeGoTokenConfig['status'],
  };
  copyOptional(out, body, ['apiKey', 'baseUrl', 'zenBaseUrl', 'lastRefreshedAt', 'errorMessage']);
  // modelMap / fallbacks are structured passthroughs (object shapes); copy as-is
  // when present (the OpenCodeGo router validates entries at read time).
  if (body['modelMap'] && typeof body['modelMap'] === 'object') {
    out.modelMap = body['modelMap'] as OpenCodeGoTokenConfig['modelMap'];
  }
  if (body['fallbacks'] && typeof body['fallbacks'] === 'object') {
    out.fallbacks = body['fallbacks'] as OpenCodeGoTokenConfig['fallbacks'];
  }
  return out;
}

/** Copy through only the named string fields that are present + string-typed. */
function copyOptional(out: object, body: Record<string, unknown>, keys: string[]): void {
  const sink = out as Record<string, unknown>;
  for (const key of keys) {
    const v = body[key];
    if (typeof v === 'string') sink[key] = v;
  }
}

/** Validate the wire body to the provider's token shape (`null` → 400). */
export function validateTokenBody(
  providerId: SubscriptionProviderId,
  body: Record<string, unknown>,
): SubscriptionTokenBlock | null {
  switch (providerId) {
    case 'claude':
      return validateClaude(body);
    case 'codex':
      return validateCodex(body);
    case 'gemini':
      return validateGemini(body);
    case 'opencodego':
      return validateOpenCodeGo(body);
    case 'kimi':
      return validateKimi(body);
    case 'grok':
      return validateGrok(body);
    case 'copilot':
      return validateCopilot(body);
    default:
      return null;
  }
}

/**
 * Validate a `supportedModels` wire value (subscription-account-model-map, admin
 * write). Accepts: `null`/absent → CLEAR (`undefined`); a NON-EMPTY `string[]` of
 * non-blank model ids (array allow-list, skip-only); a NON-EMPTY flat
 * `Record<string,string>` of non-blank keys → non-blank actual models (the remap).
 * Rejects (→ `{ ok: false }` → 400): a non-string/blank array element, an empty
 * array (a "supports nothing" footgun), an empty object, a non-string/blank object
 * value (a remap to `""` is invalid), or a blank key. Model ids are NOT token
 * material; nothing is logged or echoed back beyond the status ack.
 */
export function validateSupportedModelsBody(
  raw: unknown,
): { ok: true; value: string[] | Record<string, string> | undefined } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, value: undefined };
  if (Array.isArray(raw)) {
    if (raw.length === 0) return { ok: false };
    if (!raw.every((x) => typeof x === 'string' && x.trim().length > 0)) return { ok: false };
    return { ok: true, value: raw as string[] };
  }
  if (typeof raw === 'object') {
    const entries = Object.entries(raw as Record<string, unknown>);
    if (entries.length === 0) return { ok: false };
    const valid = entries.every(
      ([k, v]) => k.trim().length > 0 && typeof v === 'string' && v.trim().length > 0,
    );
    if (!valid) return { ok: false };
    return { ok: true, value: Object.fromEntries(entries) as Record<string, string> };
  }
  return { ok: false };
}

/**
 * Validate a `modelMappings` wire value (account-pool model routing, admin
 * write). Accepts: `null`/absent → CLEAR (`undefined`); a NON-EMPTY array
 * (≤100 rows) of `{ source, target }` objects whose values are non-blank
 * strings (trimmed on the way in). The same shape as the gateway/upstream
 * mapping rows — `source` is an exact id, a `*`-wildcard pattern, or `*`.
 * Rejects (→ `{ ok: false }` → 400) a non-array, an empty array, a bad row, or
 * an over-long table. Model ids are NOT token material; nothing is echoed.
 */
export function validateAccountModelMappingsBody(
  raw: unknown,
): { ok: true; value: AccountModelMapping[] | undefined } | { ok: false } {
  if (raw === null || raw === undefined) return { ok: true, value: undefined };
  if (!Array.isArray(raw)) return { ok: false };
  if (raw.length === 0) return { ok: false };
  if (raw.length > 100) return { ok: false };
  const rows: AccountModelMapping[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false };
    const row = entry as Record<string, unknown>;
    const source = typeof row['source'] === 'string' ? row['source'].trim() : '';
    const target = typeof row['target'] === 'string' ? row['target'].trim() : '';
    if (!source || !target) return { ok: false };
    if (source.length > 200 || target.length > 200) return { ok: false };
    rows.push({ source, target });
  }
  return { ok: true, value: rows };
}

// ── Status-only response projection ───────────────────────────────────────────

/** Build the token-free `SubscriptionListEntry` for one provider (or `null`). */
export async function statusEntryFor(
  reader: AccountsStatusReader,
  providerId: SubscriptionProviderId,
): Promise<SubscriptionListEntry | null> {
  const all = (await reader.listAll()) as SubscriptionListEntry[];
  return all.find((a) => a.providerId === providerId) ?? null;
}
