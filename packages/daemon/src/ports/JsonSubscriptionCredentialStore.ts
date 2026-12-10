/**
 * JsonSubscriptionCredentialStore — the daemon's file-backed
 * `SubscriptionCredentialStore` port impl (design D1).
 *
 * Implements `@omnicross/subscriptions`' narrow six-method credential surface
 * over a sibling `tokens.json` holding an `AccountTokensConfig`-shaped object
 * (`{ claude?, codex?, gemini?, opencodego?, updatedAt }`). Modeled on
 * `JsonOutboundKeyDb`: the constructor takes the path; reads are
 * `existsSync` `readFileSync` `JSON.parse`. A MISSING file returns a minimal
 * `{ updatedAt }` config (first boot; the strategies already guard
 * `?.accessToken`, so a partial/empty config never crashes dispatch). A file
 * that EXISTS but will not parse as a JSON object is first QUARANTINED to a
 * sibling `tokens.json.corrupt-<stamp>` backup (see `quarantineCorrupt`) and
 * only then treated as empty — a corrupt file is DATA, not "no accounts"
 * (2026-09-06 incident: a truncated write read as empty, then the re-login
 * persist overwrote the only copy of every stored account).
 *
 * The PORT surface is read-only by design: the codex / gemini strategies pull
 * their access token via `getFullConfig().<provider>.accessToken`; only claude /
 * opencodego have dedicated getters. No OAuth login flow is initiated here
 * (strategies only consume + refresh, never log in).
 *
 * DAEMON-ONLY WRITE PATH (token-paste, design D1): `writeProviderTokens` /
 * `clearProvider` are CONCRETE-CLASS methods NOT part of the
 * `SubscriptionCredentialStore` port. The registry / auth strategies / account
 * service never see them (they hold the port type), so a mutation can never leak
 * into the subscription block. Only the daemon admin API (which holds the
 * concrete instance via `Daemon.credentialStore`) calls them. They read-merge a
 * single provider block into `tokens.json` and re-persist; since `readConfig`
 * re-reads on every call (NO cache), the next read immediately sees the write.
 *
 * AT-REST ENCRYPTION (secrets design D6/D7): the constructor takes a `SecretBox`.
 * `readConfig` decrypts the token-material fields on read (so every getter +
 * `getFullConfig` returns PLAINTEXT tokens the subscription bearer path is
 * byte-identical), and `persist` encrypts them before writing. Because EVERY
 * write funnels through `persist`, the OAuth-refresh writes below are encrypted
 * at-rest with NO extra work (the store API guarantees it). The "re-read on every
 * call, no cache" semantics are unchanged.
 *
 * DURABILITY: `persist` writes through the shared same-directory temp + fsync +
 * rename (`atomicReplaceUtf8`) — a crashed/failed/interrupted write discards
 * only the temp file and the prior `tokens.json` survives byte-equal. This is
 * the other half of the 2026-09-06 fix: the store previously used a bare
 * truncate-then-write `writeFileSync`, which could leave a half-written file.
 *
 * REAL TOKEN REFRESH (oauth design D4): `refresh{Claude,Codex,Gemini}Token` mint
 * a new access token via the shared host-clean OAuth refresh functions
 * (`@omnicross/subscriptions/oauth`, injected `FetchLike` default global
 * `fetch`), then read-merge the refreshed fields into the provider block and
 * write back through `persist` (encrypted). Field-writes:
 * claude/codex write access+refresh(+codex idToken)
 * +expiresAt+status:authorized+lastRefreshedAt; gemini writes ONLY access+
 * expiresAt (its refresh response omits refresh_token the OLD value is reused,
 * never overwritten). On any failure the block is marked `status:'expired'` +
 * errorMessage and `false` is returned. When the block has NO refresh_token
 * (claude setup-token, manual token), it is an HONEST `false` BEFORE any upstream
 * call the block is not touched and no refresh_token is invented.
 *
 * @module @omnicross/daemon/ports/JsonSubscriptionCredentialStore
 */

import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

import type {
  AccountClientIdentity,
  AccountModelMapping,
  AccountTokensConfig,
  AntigravityTokenConfig,
  ClaudeTokenConfig,
  CodexTokenConfig,
  GeminiTokenConfig,
  GrokTokenConfig,
  KimiTokenConfig,
  CopilotTokenConfig,
  ProxyConfig,
  SubscriptionAccountSanitized,
} from '@omnicross/contracts/account-tokens-types';
import type {
  OpenCodeGoTokenConfig,
  SubscriptionProviderId,
} from '@omnicross/contracts/subscription-types';
import { getAntigravityProjectResolver } from '@omnicross/core/auth/GeminiCodeAssistProjectResolver';
import { getSharedAccountHealth } from '@omnicross/core/pipeline/SubscriptionAccountHealth';
import { getSharedAccountAllowanceScheduling } from '@omnicross/core/pipeline/AccountAllowanceScheduling';
import { fetchUpstream } from '@omnicross/core/pipeline/upstreamFetch';
import { getSharedIdentityStore } from '@omnicross/core/provider-proxy/identity/SubscriptionIdentityStore';

import { preserveProxyConfigSecret } from '../proxy/sanitizeProxy';
import {
  antigravityOAuth,
  claudeOAuth,
  codexOAuth,
  copilotOAuth,
  type FetchLike,
  geminiOAuth,
  grokOAuth,
  kimiOAuth,
  type SubscriptionCredentialStore,
} from '@omnicross/subscriptions';

import { decryptTokens, encryptTokens, type SecretBox } from '../secrets';

import { atomicReplaceUtf8, type AtomicFileReplace } from './atomicFile';
import * as accountMulti from './account-multi';
import { buildTokensFromExternal, findDuplicateCredentialIds } from './account-sync';
import {
  type ExternalCliProvider,
  type ExternalCliReader,
  readExternalCliCredentials,
} from './external-cli-credentials';

/**
 * The per-provider token block accepted by `writeProviderTokens`. Mirrors the
 * `AccountTokensConfig` per-provider field types (one of the four contract token
 * shapes), keyed by `SubscriptionProviderId` the daemon admin layer validates
 * the wire body to one of these before calling the writer.
 */
export type SubscriptionTokenBlock =
  | ClaudeTokenConfig
  | CodexTokenConfig
  | GeminiTokenConfig
  | OpenCodeGoTokenConfig
  | KimiTokenConfig
  | GrokTokenConfig
  | CopilotTokenConfig
  | AntigravityTokenConfig;

/** By-id near-expiry OAuth refresh lead window (mirrors the codex/gemini active
 *  strategy's `REFRESH_LEAD_MS`) subscription-account-scheduling. */
const ACCOUNT_REFRESH_LEAD_MS = 5 * 60_000;

export class JsonSubscriptionCredentialStore implements SubscriptionCredentialStore {
  /**
   * @param tokensPath  on-disk `tokens.json` location.
   * @param box         at-rest `SecretBox` (encrypt-on-write / decrypt-on-read).
   * @param fetchImpl   OPTIONAL injectable HTTP port for the OAuth refresh
   *                    round-trips (oauth design D4). A TEST-injected transport is
   *                    used verbatim. When ABSENT (production), each refresh uses a
   *                    proxy-aware {@link fetchUpstream} that threads the
   *                    `{ providerId, accountId }` ctx (upstream-proxy M1) so a
   *                    per-account/per-provider proxy is honored on refresh exactly
   *                    as on relay refresh egresses from the SAME proxy IP as the
   *                    account's traffic. NOT used by any read/write path.
   */
  constructor(
    private readonly tokensPath: string,
    private readonly box: SecretBox,
    private readonly fetchImpl: FetchLike | undefined = undefined,
    /** Injectable, strictly read-only external CLI native-store reader. */
    private readonly externalCliReader: ExternalCliReader = readExternalCliCredentials,
    /** Injectable atomic-replace seam (tests prove a failed write keeps the prior file). */
    private readonly atomicReplace: AtomicFileReplace = atomicReplaceUtf8,
  ) {}

  /**
   * The proxy-aware `FetchLike` for one refresh round-trip (upstream-proxy M1). A
   * TEST-injected `fetchImpl` is returned verbatim; otherwise the refresh routes
   * through {@link fetchUpstream} with the account's `{ providerId, accountId }`
   * ctx so the per-account/provider proxy applies. `@internal` also a test seam.
   *
   * `redactBodies` is REQUIRED here: this round-trip sends the refresh_token and
   * receives a fresh access/refresh token pair. Carrying a `providerId` opts the
   * call into the upstream trace (so a failing refresh is diagnosable), and the
   * trace captures bodies verbatim — without this flag every refresh would write
   * a plaintext token pair into `upstream-trace.jsonl`.
   */
  buildRefreshFetch(providerId: string, accountId?: string): FetchLike {
    return (
      this.fetchImpl ??
      ((url, init) => fetchUpstream(url, init, { providerId, accountId, redactBodies: true }))
    );
  }

  /**
   * In-flight refresh coalescing. OAuth refresh tokens are
   * SINGLE-USE: two concurrent refreshes of one account each spend the same
   * token and the loser bricks a healthy account. Every refresh entry point
   * (auth-strategy lazy refresh, 401 retry, background scheduler) funnels
   * through `coalesce`, so overlapping callers share ONE upstream round-trip.
   */
  private readonly inFlightRefreshes = new Map<string, Promise<boolean>>();
  private clearingCredentials = false;

  private coalesce(key: string, task: () => Promise<boolean>): Promise<boolean> {
    if (this.clearingCredentials) return Promise.resolve(false);
    const existing = this.inFlightRefreshes.get(key);
    if (existing) return existing;
    const run = task().finally(() => this.inFlightRefreshes.delete(key));
    this.inFlightRefreshes.set(key, run);
    return run;
  }

  /** Full parsed account-tokens config (or a minimal `{ updatedAt }` when the
   *  file is absent/corrupt). This is the hot read the codex / gemini auth
   *  strategies pull `accessToken` / `expiresAt` / `status` from it. */
  async getFullConfig(): Promise<AccountTokensConfig> {
    return this.readConfig();
  }

  /** Current Claude OAuth access token, or `null` when none is stored. No inline
   *  refresh here the lead-window / 401-retry refresh is driven by the
   *  subscription auth strategy, which calls `refreshClaudeToken` (now real). */
  async getValidClaudeAccessToken(): Promise<string | null> {
    return this.readConfig().claude?.accessToken ?? null;
  }

  /** Current OpenCodeGo static API key, or `null` when none is stored. */
  async getValidOpenCodeGoApiKey(): Promise<string | null> {
    return this.readConfig().opencodego?.apiKey ?? null;
  }

  /**
   * DAEMON-ONLY per-account proxy lookup by id (upstream-proxy). Returns the
   * DECRYPTED `ProxyConfig` for the account (`readConfig` decrypts on read), or
   * `undefined` for an unknown provider/account or no per-account proxy. Feeds the
   * winning per-account layer of the upstream-proxy resolver. Synchronous like the
   * other hot reads. Never returns token material.
   */
  getAccountProxy(providerId: string, accountId: string): ProxyConfig | undefined {
    if (
      providerId !== 'claude' &&
      providerId !== 'codex' &&
      providerId !== 'gemini' &&
      providerId !== 'opencodego' &&
      providerId !== 'kimi' &&
      providerId !== 'grok' &&
      providerId !== 'copilot' &&
      providerId !== 'antigravity'
    ) {
      return undefined;
    }
    return accountMulti.getAccountProxy(this.readConfig(), providerId, accountId);
  }

  /**
   * DAEMON-ONLY sanitized accounts list (design D8, NOT on the port). Projects
   * each provider's accounts to the secret-free `SubscriptionAccountSanitized`
   * shape (id/label/status/expiresAt/hasAccessToken/isActive) NEVER a token.
   * Used by the admin accounts GET (secret-IN-never-OUT).
   *
   * Every provider key is ALWAYS present (empty array when unused) — the wire
   * shape must match the UI's `AccountsListResponse`, whose consumers index
   * `providerAccounts[provider]` directly. An earlier sparse variant (keys
   * omitted when empty) crashed the Images page for users without Codex
   * accounts (`undefined.map`).
   */
  async listSanitizedAccounts(): Promise<Record<string, SubscriptionAccountSanitized[]>> {
    const config = this.readConfig();
    const health = getSharedAccountHealth();
    const allowanceScheduling = getSharedAccountAllowanceScheduling();
    // subscription-client-fingerprint #7 (D7): surface a COARSE per-account
    // captured-status ONLY when replay is enabled fingerprint is claude-only, so
    // the indicator is attached to claude accounts only. NEVER the raw headers.
    const identityStore = getSharedIdentityStore();
    const fingerprintOn = identityStore.isEnabled();
    const now = Date.now();
    const PROVIDERS = ['claude', 'codex', 'gemini', 'opencodego', 'kimi', 'grok', 'copilot', 'antigravity'] as const;
    const out: Record<string, SubscriptionAccountSanitized[]> = Object.fromEntries(
      PROVIDERS.map((provider) => [provider, [] as SubscriptionAccountSanitized[]]),
    );
    for (const provider of PROVIDERS) {
      const sanitized = accountMulti.sanitizeAccounts(config, provider);
      if (sanitized.length === 0) continue;
      // Attach the live (in-memory) scheduling-health state so the admin accounts
      // view can render "rate-limited until  (subscription-account-health, 6.1).
      for (const account of sanitized) {
        const status = health.getStatus(provider, account.id, now);
        const allowance = allowanceScheduling.preview(provider, account.id, account.priority ?? 50, now);
        account.health = status.state;
        account.schedulable = account.enabled && status.state === 'healthy' && allowance.schedulable;
        account.allowanceAction = allowance.action;
        account.allowanceEffectivePriority = allowance.effectivePriority;
        account.allowanceUsedPercent = allowance.usedPercent;
        account.allowanceResumeAt = allowance.resumeAt;
        account.cooldownUntil =
          status.cooldownUntil !== undefined ? new Date(status.cooldownUntil).toISOString() : undefined;
        // Coarse fingerprint captured-status (boolean + timestamp ONLY).
        if (fingerprintOn && provider === 'claude') {
          account.identityCaptured = identityStore.hasIdentity(provider, account.id);
          const capturedAt = identityStore.capturedAt(provider, account.id);
          account.identityCapturedAt =
            capturedAt !== undefined ? new Date(capturedAt).toISOString() : undefined;
        }
      }
      out[provider] = this.attachDuplicateWarnings(config, provider, sanitized);
    }
    return out;
  }

  /**
   * List-time managed-credential conflict warnings. Computed, not persisted:
   * `duplicate-token` is projected when two accounts of one provider share a
   * credential. This deliberately does not inspect either native CLI file.
   */
  private attachDuplicateWarnings(
    config: AccountTokensConfig,
    provider: 'claude' | 'codex' | 'gemini' | 'opencodego' | 'kimi' | 'grok' | 'copilot' | 'antigravity',
    sanitized: SubscriptionAccountSanitized[],
  ): SubscriptionAccountSanitized[] {
    const duplicates = findDuplicateCredentialIds(accountMulti.listAccounts(config, provider));
    return sanitized.map((account) => {
      const computed = duplicates.has(account.id) ? ('duplicate-token' as const) : undefined;
      const persisted = account.syncWarning === 'duplicate-token' ? account.syncWarning : undefined;
      if (!persisted && !computed) {
        const { syncWarning: _obsoleteWarning, ...withoutWarning } = account;
        return withoutWarning;
      }
      return { ...account, syncWarning: persisted ?? computed };
    });
  }

  /** Read the external CLI store, never letting an fs/parse error escape. */
  private safeReadExternal(provider: ExternalCliProvider) {
    try {
      return this.externalCliReader(provider);
    } catch {
      return null;
    }
  }

  /**
   * Refresh the Claude OAuth access token (oauth design D4). HONEST `false` when
   * the block has no refresh_token (setup-token / manual) no upstream call, the
   * block is untouched. Otherwise mint via the shared claude refresh flow and
   * write back access+refresh+expiresAt+status:authorized+lastRefreshedAt.
   * On failure status:expired +
   * errorMessage `false`.
   */
  async refreshClaudeToken(): Promise<boolean> {
    return this.coalesce('claude:active', async () => {
      // Capture the active account + id AT READ TIME (oauth design D4).
      const config = this.readConfig();
      const active = accountMulti.getActiveAccount(config, 'claude');
      const claude = active?.tokens as ClaudeTokenConfig | undefined;
      if (!active || !claude?.refreshToken) return false;
      const capturedId = active.id;
      // Materialize a freshly-synthesized account id to disk so the write-back
      // (which re-reads) keys against the SAME, now-durable id (D3 lazy migration).
      this.materializeMigration(config);

      const refreshFetch = this.buildRefreshFetch('claude', capturedId);
      try {
        const result = await claudeOAuth.refreshAccessToken(claude.refreshToken, refreshFetch);
        const expiresAt = new Date(Date.now() + result.expiresIn * 1000).toISOString();
        const next: ClaudeTokenConfig = {
          ...claude,
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          expiresAt,
          status: 'authorized',
          lastRefreshedAt: new Date().toISOString(),
          errorMessage: undefined,
          syncWarning: undefined,
        };
        this.writeBackById('claude', capturedId, next);
        return true;
      } catch (error) {
        this.markExpiredById('claude', capturedId, claude, error);
        return false;
      }
    });
  }

  /**
   * Refresh the Codex (ChatGPT) OAuth access token. Same shape
   * as claude, additionally writing back the refreshed `idToken`.
   * HONEST `false` when no refresh_token.
   */
  async refreshCodexToken(): Promise<boolean> {
    return this.coalesce('codex:active', async () => {
      const config = this.readConfig();
      const active = accountMulti.getActiveAccount(config, 'codex');
      const codex = active?.tokens as CodexTokenConfig | undefined;
      if (!active || !codex?.refreshToken) return false;
      const capturedId = active.id;
      this.materializeMigration(config);

      const refreshFetch = this.buildRefreshFetch('codex', capturedId);
      try {
        const result = await codexOAuth.refreshAccessToken(codex.refreshToken, refreshFetch);
        const expiresAt = new Date(Date.now() + result.expiresIn * 1000).toISOString();
        const next: CodexTokenConfig = {
          ...codex,
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          idToken: result.idToken,
          expiresAt,
          status: 'authorized',
          lastRefreshedAt: new Date().toISOString(),
          errorMessage: undefined,
          syncWarning: undefined,
        };
        this.writeBackById('codex', capturedId, next);
        return true;
      } catch (error) {
        this.markExpiredById('codex', capturedId, codex, error);
        return false;
      }
    });
  }

  /**
   * Refresh the Gemini (Google) OAuth access token. The Google
   * refresh response does NOT return a refresh_token, so this writes ONLY
   * access+expiresAt (+status/lastRefreshedAt) and DELIBERATELY leaves the
   * existing `refreshToken` untouched (overwriting it with `undefined` would
   * destroy the ability to refresh again). HONEST `false` when no refresh_token.
   */
  async refreshGeminiToken(): Promise<boolean> {
    return this.coalesce('gemini:active', async () => {
      const config = this.readConfig();
      const active = accountMulti.getActiveAccount(config, 'gemini');
      const gemini = active?.tokens as GeminiTokenConfig | undefined;
      if (!active || !gemini?.refreshToken) return false;
      const capturedId = active.id;
      this.materializeMigration(config);

      const refreshFetch = this.buildRefreshFetch('gemini', capturedId);
      try {
        const result = await geminiOAuth.refreshAccessToken(gemini.refreshToken, refreshFetch);
        const expiresAt = new Date(Date.now() + result.expiresIn * 1000).toISOString();
        const next: GeminiTokenConfig = {
          ...gemini, // KEEP the existing refreshToken (response omits it).
          accessToken: result.accessToken,
          expiresAt,
          status: 'authorized',
          lastRefreshedAt: new Date().toISOString(),
          errorMessage: undefined,
        };
        this.writeBackById('gemini', capturedId, next);
        return true;
      } catch (error) {
        this.markExpiredById('gemini', capturedId, gemini, error);
        return false;
      }
    });
  }

  /**
   * Refresh the Kimi Code (Moonshot) OAuth access token (device-flow grant).
   * Kimi ROTATES the refresh token, so the response's pair is written back
   * whole; the account's stable `deviceId` (fingerprint header input) is
   * preserved. The refresh call carries the CLI fingerprint headers. HONEST
   * `false` when no refresh_token.
   */
  async refreshKimiToken(): Promise<boolean> {
    return this.coalesce('kimi:active', async () => {
      const config = this.readConfig();
      const active = accountMulti.getActiveAccount(config, 'kimi');
      const kimi = active?.tokens as KimiTokenConfig | undefined;
      if (!active || !kimi?.refreshToken) return false;
      const capturedId = active.id;
      this.materializeMigration(config);

      const refreshFetch = this.buildRefreshFetch('kimi', capturedId);
      try {
        const result = await kimiOAuth.refreshAccessToken(
          kimi.refreshToken,
          refreshFetch,
          kimiOAuth.kimiFingerprintHeaders(kimi.deviceId),
        );
        const expiresAt = new Date(Date.now() + result.expiresIn * 1000).toISOString();
        const next: KimiTokenConfig = {
          ...kimi,
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          expiresAt,
          status: 'authorized',
          lastRefreshedAt: new Date().toISOString(),
          errorMessage: undefined,
          syncWarning: undefined,
        };
        this.writeBackById('kimi', capturedId, next);
        return true;
      } catch (error) {
        this.markExpiredById('kimi', capturedId, kimi, error);
        return false;
      }
    });
  }

  /**
   * Refresh the Grok (xAI SuperGrok) OAuth access token. The token endpoint is
   * resolved through OIDC discovery on every refresh (process-cached 1h by the
   * flow module) so a rotated endpoint document is picked up without a daemon
   * restart. HONEST `false` when no refresh_token.
   */
  async refreshGrokToken(): Promise<boolean> {
    return this.coalesce('grok:active', async () => {
      const config = this.readConfig();
      const active = accountMulti.getActiveAccount(config, 'grok');
      const grok = active?.tokens as GrokTokenConfig | undefined;
      if (!active || !grok?.refreshToken) return false;
      const capturedId = active.id;
      this.materializeMigration(config);

      const refreshFetch = this.buildRefreshFetch('grok', capturedId);
      try {
        const tokenEndpoint = await grokOAuth.resolveGrokTokenEndpoint(refreshFetch);
        const result = await grokOAuth.refreshGrokAccessToken(grok.refreshToken, tokenEndpoint, refreshFetch);
        const expiresAt = new Date(Date.now() + result.expiresIn * 1000).toISOString();
        const next: GrokTokenConfig = {
          ...grok,
          accessToken: result.accessToken,
          refreshToken: result.refreshToken,
          expiresAt,
          status: 'authorized',
          lastRefreshedAt: new Date().toISOString(),
          errorMessage: undefined,
          syncWarning: undefined,
        };
        this.writeBackById('grok', capturedId, next);
        return true;
      } catch (error) {
        this.markExpiredById('grok', capturedId, grok, error);
        return false;
      }
    });
  }

  /**
   * "Refresh" a GitHub Copilot token — there is nothing to refresh (ghu_
   * tokens are long-lived with no exchange endpoint). A call here means the
   * strategy saw a 401 (the token was revoked); mark the account `expired`
   * with a re-authenticate message and return `false` (the proxy then declines
   * the retry instead of looping on a dead token).
   */
  async refreshCopilotToken(): Promise<boolean> {
    return this.coalesce('copilot:active', async () => {
      const config = this.readConfig();
      const active = accountMulti.getActiveAccount(config, 'copilot');
      const copilot = active?.tokens as CopilotTokenConfig | undefined;
      if (!active || !copilot?.accessToken) return false;
      this.materializeMigration(config);
      this.markExpiredById(
        'copilot',
        active.id,
        copilot,
        new Error('GitHub Copilot tokens cannot be refreshed — re-authenticate the account'),
      );
      return false;
    });
  }

  /**
   * Refresh the Antigravity (Google) OAuth access token. Like gemini, the
   * Google token endpoint does NOT return a refresh_token on refresh, so this
   * writes ONLY access+expiresAt (+status/lastRefreshedAt) and DELIBERATELY
   * preserves the stored `refreshToken` — plus the account's `projectId`
   * (a handshake product; the post-refresh re-validation is the refresh
   * scheduler's hook, not this write) and `email`. HONEST `false` when no
   * refresh_token.
   */
  async refreshAntigravityToken(): Promise<boolean> {
    return this.coalesce('antigravity:active', async () => {
      const config = this.readConfig();
      const active = accountMulti.getActiveAccount(config, 'antigravity');
      const antigravity = active?.tokens as AntigravityTokenConfig | undefined;
      if (!active || !antigravity?.refreshToken) return false;
      const capturedId = active.id;
      this.materializeMigration(config);

      const refreshFetch = this.buildRefreshFetch('antigravity', capturedId);
      try {
        const result = await antigravityOAuth.refreshAccessToken(antigravity.refreshToken, refreshFetch);
        const expiresAt = new Date(Date.now() + result.expiresIn * 1000).toISOString();
        const next: AntigravityTokenConfig = {
          ...antigravity, // KEEP the existing refreshToken/projectId/email.
          accessToken: result.accessToken,
          expiresAt,
          status: 'authorized',
          lastRefreshedAt: new Date().toISOString(),
          errorMessage: undefined,
        };
        this.writeBackById('antigravity', capturedId, next);
        await this.revalidateAntigravityProject(capturedId);
        return true;
      } catch (error) {
        this.markExpiredById('antigravity', capturedId, antigravity, error);
        return false;
      }
    });
  }

  /**
   * Post-refresh project re-validation hook (antigravity design D8): after a
   * successful antigravity token refresh, re-run the Code Assist project
   * handshake and write the (possibly rotated) `projectId` back to the account.
   * A handshake FAILURE keeps the stored projectId untouched (logged) so the
   * account keeps serving with the last-known-good project until a later
   * refresh succeeds. Returns whether the handshake produced a project.
   */
  async revalidateAntigravityProject(accountId: string): Promise<boolean> {
    const before = accountMulti.getAccountById(this.readConfig(), 'antigravity', accountId);
    const accessToken = (before?.tokens as AntigravityTokenConfig | undefined)?.accessToken;
    if (!accessToken) return false;
    try {
      const projectId = await getAntigravityProjectResolver().resolveProject(accessToken);
      if (projectId !== undefined) {
        const config = this.readConfig();
        const account = accountMulti.getAccountById(config, 'antigravity', accountId);
        const tokens = account?.tokens as AntigravityTokenConfig | undefined;
        if (account && tokens?.accessToken === accessToken && tokens.projectId !== projectId) {
          this.writeBackById('antigravity', accountId, { ...tokens, projectId });
        }
        return true;
      }
      return false;
    } catch (error) {
      // Keep the old projectId; the next refresh retries the handshake.
      console.warn(
        `[JsonSubscriptionCredentialStore] antigravity project re-validation failed for account ${accountId}: ` +
          (error instanceof Error ? error.message : String(error)),
      );
      return false;
    }
  }

  /**
   * Refresh a SPECIFIC managed account by id (background scheduler sweep and
   * account-pool resolution). It uses only that account's stored refresh
   * token. Coalesced per `provider:id`; on failure flags ONLY that account
   * `expired`.
   */
  async refreshAccountById(provider: 'claude' | 'codex' | 'gemini' | 'kimi' | 'grok' | 'copilot' | 'antigravity', id: string): Promise<boolean> {
    return this.coalesce(`${provider}:${id}`, async () => {
      const config = this.readConfig();
      const account = accountMulti.getAccountById(config, provider, id);
      const captured = account?.tokens as
        | (ClaudeTokenConfig | CodexTokenConfig | GeminiTokenConfig | KimiTokenConfig | GrokTokenConfig | CopilotTokenConfig | AntigravityTokenConfig)
        | undefined;
      if (!account || !captured?.refreshToken) return false;
      this.materializeMigration(config);

      try {
        // upstream-proxy M1: thread the account id so the by-id refresh egresses
        // through THIS account's proxy (residential-IP isolation holds on refresh).
        const refreshed = await this.refreshUpstream(provider, captured.refreshToken, id);
        const next = {
          ...captured,
          accessToken: refreshed.accessToken,
          // Gemini's refresh response omits a new refresh token keep the captured.
          refreshToken: refreshed.refreshToken ?? captured.refreshToken,
          expiresAt: refreshed.expiresAt,
          status: 'authorized',
          lastRefreshedAt: new Date().toISOString(),
          errorMessage: undefined,
          syncWarning: undefined,
        } as ClaudeTokenConfig | CodexTokenConfig | GeminiTokenConfig | KimiTokenConfig | GrokTokenConfig | CopilotTokenConfig | AntigravityTokenConfig;
        if (refreshed.idToken) (next as CodexTokenConfig).idToken = refreshed.idToken;
        this.writeBackById(provider, id, next);
        if (provider === 'antigravity') await this.revalidateAntigravityProject(id);
        return true;
      } catch (error) {
        this.markExpiredById(provider, id, captured, error);
        return false;
      }
    });
  }

  // By-id account-pool surface (subscription-account-scheduling, design D6)
  /**
   * Resolve a SPECIFIC account's access token by id (design D6). Mirrors each
   * provider's ACTIVE-getter policy, keyed by id: claude returns the stored token
   * (refresh is 401-driven, like `getValidClaudeAccessToken`); codex/gemini refresh
   * a near-expiry token via `refreshAccountById` (like `resolveAccessToken`);
   * opencodego returns the account's static key. `null` when unknown/expired/
   * tokenless.
   */
  async getAccessTokenForAccount(
    providerId: SubscriptionProviderId,
    accountId: string,
  ): Promise<string | null> {
    const account = accountMulti.getAccountById(this.readConfig(), providerId, accountId);
    if (!account) return null;
    if (providerId === 'opencodego') {
      return (account.tokens as OpenCodeGoTokenConfig).apiKey ?? null;
    }
    const oauth = account.tokens as ClaudeTokenConfig | CodexTokenConfig | GeminiTokenConfig | KimiTokenConfig | GrokTokenConfig | CopilotTokenConfig | AntigravityTokenConfig;
    if (!oauth.accessToken) return null;
    if (providerId === 'codex' || providerId === 'gemini' || providerId === 'kimi' || providerId === 'grok' || providerId === 'copilot' || providerId === 'antigravity') {
      const expiresAtMs = oauth.expiresAt ? Date.parse(oauth.expiresAt) : 0;
      const expiringSoon = expiresAtMs > 0 && Date.now() >= expiresAtMs - ACCOUNT_REFRESH_LEAD_MS;
      if (expiringSoon && oauth.refreshToken) {
        const ok = await this.refreshAccountById(providerId, accountId);
        if (!ok) return null;
        const fresh = accountMulti.getAccountById(this.readConfig(), providerId, accountId);
        return (fresh?.tokens as CodexTokenConfig | GeminiTokenConfig | KimiTokenConfig | GrokTokenConfig | CopilotTokenConfig | AntigravityTokenConfig | undefined)?.accessToken ?? null;
      }
    }
    if (oauth.status === 'expired') return null;
    return oauth.accessToken;
  }

  /**
   * Refresh a SPECIFIC account's OAuth token by id (design D6/D7). Delegates to
   * `refreshAccountById` (coalesced per `provider:id`); opencodego is a static key
   * `false` (no refresh affordance).
   */
  async refreshAccountToken(providerId: SubscriptionProviderId, accountId: string): Promise<boolean> {
    if (providerId === 'opencodego') return false;
    return this.refreshAccountById(providerId, accountId);
  }

  /**
   * Best-effort record of a selection time onto the account's `lastUsedAt` by id
   * (design D4). Entry-metadata only (the token mirror is untouched); a no-op for
   * an unknown id. The selector throttles the call frequency, so this stays cheap.
   */
  async touchAccountLastUsed(
    providerId: SubscriptionProviderId,
    accountId: string,
    iso: string,
  ): Promise<void> {
    const config = this.readConfig();
    const result = accountMulti.setAccountLastUsed(config, providerId, accountId, iso);
    if (!result.ok) return;
    this.persist({ ...config, updatedAt: new Date().toISOString() });
  }

  /**
   * Best-effort write-through of a per-account client `identity`
   * (subscription-client-fingerprint #7, P2). Entry-metadata only (NON-secret
   * whitelisted fingerprint headers; the token mirror is untouched); a no-op for
   * an unknown id. Called by the identity store's persistence port on a first-seen
   * freeze / TTL refresh, so it stays infrequent. Never throws to the caller the
   * store's port wrapper swallows a rejection so the relay hot path is unaffected.
   */
  async setAccountIdentity(
    providerId: SubscriptionProviderId,
    accountId: string,
    identity: AccountClientIdentity,
  ): Promise<void> {
    const config = this.readConfig();
    const result = accountMulti.setAccountIdentity(config, providerId, accountId, identity);
    if (!result.ok) return;
    this.persist({ ...config, updatedAt: new Date().toISOString() });
  }

  /**
   * DAEMON-ONLY set-priority (subscription-account-scheduling, admin write, NOT on
   * the port). Set one account's scheduling `priority` by id. Secret-free
   * (entry-metadata only; the mirror invariant is untouched). Rejects an unknown id.
   */
  async setAccountPriority(
    providerId: SubscriptionProviderId,
    accountId: string,
    priority: number,
  ): Promise<{ ok: boolean }> {
    const config = this.readConfig();
    const result = accountMulti.setAccountPriority(config, providerId, accountId, priority);
    if (!result.ok) return result;
    this.persist({ ...config, updatedAt: new Date().toISOString() });
    return result;
  }

  /**
   * DAEMON-ONLY set/clear per-account proxy (upstream-proxy, admin write, NOT on
   * the port). Passing `undefined` clears the override. Write-only password: when
   * the incoming structured proxy omits the password but the account already had
   * one, the current (decrypted) password is preserved editing host/port never
   * wipes the secret. Persist re-encrypts `proxy.password` via the tokens SecretBox.
   */
  async setAccountProxy(
    providerId: SubscriptionProviderId,
    accountId: string,
    proxy: ProxyConfig | undefined,
  ): Promise<{ ok: boolean }> {
    const config = this.readConfig();
    const merged = proxy
      ? preserveProxyConfigSecret(proxy, accountMulti.getAccountProxy(config, providerId, accountId))
      : undefined;
    const result = accountMulti.setAccountProxy(config, providerId, accountId, merged);
    if (!result.ok) return result;
    this.persist({ ...config, updatedAt: new Date().toISOString() });
    return result;
  }

  /**
   * DAEMON-ONLY set/clear per-account `supportedModels` (subscription-account-
   * model-map, admin write, NOT on the port). Passing `undefined` clears it.
   * Secret-free (model ids only; the mirror invariant is untouched). Rejects an
   * unknown id.
   */
  async setAccountSupportedModels(
    providerId: SubscriptionProviderId,
    accountId: string,
    supportedModels: string[] | Record<string, string> | undefined,
  ): Promise<{ ok: boolean }> {
    const config = this.readConfig();
    const result = accountMulti.setAccountSupportedModels(config, providerId, accountId, supportedModels);
    if (!result.ok) return result;
    this.persist({ ...config, updatedAt: new Date().toISOString() });
    return result;
  }

  /**
   * Set (or CLEAR, with `undefined`) one account's model mapping override
   * (account-pool model routing). Secret-free (model ids/patterns only; the
   * mirror invariant is untouched). Rejects an unknown id.
   */
  async setAccountModelMappings(
    providerId: SubscriptionProviderId,
    accountId: string,
    modelMappings: AccountModelMapping[] | undefined,
  ): Promise<{ ok: boolean }> {
    const config = this.readConfig();
    const result = accountMulti.setAccountModelMappings(config, providerId, accountId, modelMappings);
    if (!result.ok) return result;
    this.persist({ ...config, updatedAt: new Date().toISOString() });
    return result;
  }

  /** Dispatch one OAuth refresh round-trip to the provider's shared flow. */
  private async refreshUpstream(
    provider: 'claude' | 'codex' | 'gemini' | 'kimi' | 'grok' | 'copilot' | 'antigravity',
    refreshToken: string,
    accountId?: string,
  ): Promise<{ accessToken: string; refreshToken?: string; idToken?: string; expiresAt: string }> {
    // upstream-proxy M1: thread the account ctx so refresh honors the per-account proxy.
    const refreshFetch = this.buildRefreshFetch(provider, accountId);
    if (provider === 'kimi') {
      // The fingerprint headers need the account's stable device id.
      const account = accountId
        ? accountMulti.getAccountById(this.readConfig(), 'kimi', accountId)
        : undefined;
      const deviceId = (account?.tokens as KimiTokenConfig | undefined)?.deviceId;
      const r = await kimiOAuth.refreshAccessToken(
        refreshToken,
        refreshFetch,
        kimiOAuth.kimiFingerprintHeaders(deviceId),
      );
      return {
        accessToken: r.accessToken,
        refreshToken: r.refreshToken,
        expiresAt: new Date(Date.now() + r.expiresIn * 1000).toISOString(),
      };
    }
    if (provider === 'grok') {
      // The token endpoint comes from OIDC discovery (host-pinned, 1h-cached).
      const tokenEndpoint = await grokOAuth.resolveGrokTokenEndpoint(refreshFetch);
      const r = await grokOAuth.refreshGrokAccessToken(refreshToken, tokenEndpoint, refreshFetch);
      return {
        accessToken: r.accessToken,
        refreshToken: r.refreshToken,
        expiresAt: new Date(Date.now() + r.expiresIn * 1000).toISOString(),
      };
    }
    if (provider === 'copilot') {
      // ghu_ tokens have NO refresh endpoint. A refresh request can only mean
      // the token was REVOKED upstream (a 401 surfaced here) — throw so the
      // caller marks the account `expired` with this message (the strategy
      // then declines the retry instead of looping on a dead token).
      throw new Error('GitHub Copilot tokens cannot be refreshed — re-authenticate the account');
    }
    // Antigravity: same Google token endpoint shape as gemini (no refresh_token
    // on refresh — the caller keeps the captured one via `refreshToken ?? captured`).
    if (provider === 'antigravity') {
      const r = await antigravityOAuth.refreshAccessToken(refreshToken, refreshFetch);
      return {
        accessToken: r.accessToken,
        expiresAt: new Date(Date.now() + r.expiresIn * 1000).toISOString(),
      };
    }
    const flow = provider === 'claude' ? claudeOAuth : provider === 'codex' ? codexOAuth : geminiOAuth;
    const r = await flow.refreshAccessToken(refreshToken, refreshFetch);
    return {
      accessToken: r.accessToken,
      refreshToken: (r as { refreshToken?: string }).refreshToken,
      idToken: (r as { idToken?: string }).idToken,
      expiresAt: new Date(Date.now() + r.expiresIn * 1000).toISOString(),
    };
  }

  /** Atomically patch one account's non-secret management metadata. */
  async patchAccountMetadata(
    providerId: SubscriptionProviderId,
    accountId: string,
    patch: accountMulti.AccountMetadataPatch,
  ): Promise<{ ok: boolean }> {
    const config = this.readConfig();
    const result = accountMulti.patchAccountMetadata(config, providerId, accountId, patch);
    if (!result.ok) return result;
    this.persist({ ...config, updatedAt: new Date().toISOString() });
    return result;
  }

  /** Validate every target, then persist one all-or-nothing batch mutation. */
  async batchManageAccounts(
    refs: accountMulti.AccountRef[],
    mutation: accountMulti.AccountBatchMutation,
  ): Promise<{ ok: true; affected: number } | { ok: false; missing: accountMulti.AccountRef }> {
    const config = this.readConfig();
    const result = accountMulti.batchManageAccounts(config, refs, mutation);
    if (!result.ok) return result;
    this.persist({ ...config, updatedAt: new Date().toISOString() });
    return result;
  }

  /**
   * DAEMON-ONLY (admin import button): which providers have a usable external
   * CLI credential on THIS machine. Pure detection reads the native files,
   * never mutates anything, never returns a token.
   */
  async listExternalCliAvailability(): Promise<Record<ExternalCliProvider, boolean>> {
    return {
      claude: Boolean(this.safeReadExternal('claude')?.accessToken),
      codex: Boolean(this.safeReadExternal('codex')?.accessToken),
    };
  }

  /**
   * DAEMON-ONLY (admin import button): import the external CLI's current login
   * as a NEW account (+ activate). This is a COPY-ONLY import: Omnicross never
   * claims, writes, moves, restores, or deletes the native CLI credential file
   * or any legacy `.omnicross-managed` marker/backup beside it. Subsequent
   * refreshes persist only Omnicross's encrypted token store.
   */
  async importExternalCliAccount(
    provider: ExternalCliProvider,
    label?: string,
  ): Promise<
    | {
        ok: true;
        id: string;
        nativeCredentialMode: 'read-only';
        refreshWritesNativeCredentials: false;
      }
    | { ok: false; reason: 'no-credential' }
  > {
    const external = this.safeReadExternal(provider);
    if (!external?.accessToken) return { ok: false, reason: 'no-credential' };

    const tokens = buildTokensFromExternal(provider, external);
    const result = await this.appendProviderAccount(provider, tokens, label);
    return {
      ok: true,
      id: result.id,
      nativeCredentialMode: 'read-only' as const,
      refreshWritesNativeCredentials: false as const,
    };
  }

  /**
   * Materialize a lazily-synthesized account id to disk (design D3). On a legacy
   * single-slot file, `readConfig` synthesizes a NON-deterministic account id
   * per read; without persisting it, the later write-back (which re-reads) would
   * synthesize a DIFFERENT id and miss the captured account. Persisting the
   * migrated config here makes the id durable so the write-back keys correctly.
   * Idempotent: a config whose ids are already on disk re-persists byte-equal.
   */
  private materializeMigration(migrated: AccountTokensConfig): void {
    this.persist(migrated);
  }

  /**
   * Write refreshed tokens back to the captured account by id (oauth design D4),
   * re-derive the mirror from the CURRENT active id, re-stamp + persist. A switch
   * mid-refresh leaves the refreshed tokens in the captured (now non-active)
   * account and keeps the CURRENT active account's tokens in the mirror.
   */
  private writeBackById(
    providerId: 'claude' | 'codex' | 'gemini' | 'kimi' | 'grok' | 'copilot' | 'antigravity',
    capturedId: string,
    block: ClaudeTokenConfig | CodexTokenConfig | GeminiTokenConfig | KimiTokenConfig | GrokTokenConfig | CopilotTokenConfig | AntigravityTokenConfig,
  ): void {
    const config = this.readConfig();
    accountMulti.writeBackRefreshById(config, providerId, capturedId, block);
    this.persist({ ...config, updatedAt: new Date().toISOString() });
  }

  /**
   * Mark the captured account `status:'expired'` + errorMessage on a refresh
   * failure, keyed by id, then re-derive the mirror.
   */
  private markExpiredById(
    providerId: 'claude' | 'codex' | 'gemini' | 'kimi' | 'grok' | 'copilot' | 'antigravity',
    capturedId: string,
    block: ClaudeTokenConfig | CodexTokenConfig | GeminiTokenConfig | KimiTokenConfig | GrokTokenConfig | CopilotTokenConfig | AntigravityTokenConfig,
    error: unknown,
  ): void {
    const errorMessage = error instanceof Error ? error.message : 'Refresh failed';
    this.writeBackById(providerId, capturedId, {
      ...block,
      status: 'expired',
      errorMessage,
      syncWarning:
        'syncWarning' in block && block.syncWarning === 'duplicate-token'
          ? 'duplicate-token'
          : undefined,
    });
  }

  /**
   * DAEMON-ONLY WRITE (design D1, NOT on the port). Read-merge the given
   * provider's token block into the current `AccountTokensConfig`, stamp a fresh
   * `updatedAt`, and re-persist `tokens.json` as pretty JSON. Preserves every
   * OTHER provider's existing block (read-merge-write, not overwrite). Reuses the
   * tolerate-on-read base (`{ updatedAt: '' }` when the file is absent/corrupt),
   * so a first-ever write still produces a valid config. No cache the next read
   * sees this write.
   */
  async writeProviderTokens(
    providerId: SubscriptionProviderId,
    config: SubscriptionTokenBlock,
  ): Promise<void> {
    const current = this.readConfig();
    // Update the ACTIVE account (or append + activate a first account when none
    // exists), then re-derive the top-level mirror (D5 token-paste parity).
    accountMulti.writeActiveTokens(current, providerId, config);
    this.persist({ ...current, updatedAt: new Date().toISOString() });
  }

  /**
   * DAEMON-ONLY login append (design D5, NOT on the port). Append a NEW account
   * (optional label) and set it active, then re-derive the mirror used by
   * `omnicross login <provider> --label` to add an account instead of overwriting.
   */
  async appendProviderAccount(
    providerId: SubscriptionProviderId,
    config: SubscriptionTokenBlock,
    label?: string,
  ): Promise<{ id: string }> {
    const current = this.readConfig();
    const result = accountMulti.addAccount(current, providerId, config, label);
    this.persist({ ...current, updatedAt: new Date().toISOString() });
    return result;
  }

  /**
   * DAEMON-ONLY active switch (design D5, NOT on the port). Switch the active
   * account for a provider; rejects an unknown id. Re-derives the mirror.
   */
  async setActiveAccount(
    providerId: SubscriptionProviderId,
    id: string,
  ): Promise<{ ok: boolean }> {
    const current = this.readConfig();
    const result = accountMulti.setActiveAccount(current, providerId, id);
    if (!result.ok) return result;
    this.persist({ ...current, updatedAt: new Date().toISOString() });
    return result;
  }

  /**
   * DAEMON-ONLY per-account remove (design D5, NOT on the port). Remove one
   * account; promote the most-recent remaining on active-removal (or clear the
   * mirror when none remain). Re-derives the mirror.
   */
  async removeAccount(
    providerId: SubscriptionProviderId,
    id: string,
  ): Promise<{ removed: boolean }> {
    const current = this.readConfig();
    const result = accountMulti.removeAccount(current, providerId, id);
    if (!result.removed) return result;
    this.persist({ ...current, updatedAt: new Date().toISOString() });
    return result;
  }

  /**
   * DAEMON-ONLY per-account rename (NOT on the port). Update one account's label;
   * rejects an unknown id. Label-only no token material is read or written
   * (the secret-free invariant holds).
   */
  async renameAccount(
    providerId: SubscriptionProviderId,
    id: string,
    label: string,
  ): Promise<{ ok: boolean }> {
    const current = this.readConfig();
    const result = accountMulti.renameAccount(current, providerId, id, label);
    if (!result.ok) return result;
    this.persist({ ...current, updatedAt: new Date().toISOString() });
    return result;
  }

  /**
   * DAEMON-ONLY CLEAR (design D1/D3, NOT on the port). Remove a single provider's
   * block from `tokens.json` and re-persist (the strategies already tolerate an
   * absent block). Stamps a fresh `updatedAt`. A no-op-shaped write when the
   * provider was already absent (still re-stamps + persists).
   */
  async clearProvider(providerId: SubscriptionProviderId): Promise<void> {
    const current = this.readConfig();
    // Remove the provider's accounts + active id + top-level mirror (D3).
    accountMulti.clearProvider(current, providerId);
    this.persist({ ...current, updatedAt: new Date().toISOString() });
  }

  /** Recovery waits for refresh write-backs so they cannot restore old credentials. */
  async clearAllCredentials(): Promise<void> {
    this.clearingCredentials = true;
    try {
      await Promise.allSettled([...this.inFlightRefreshes.values()]);
      this.persist({ updatedAt: new Date().toISOString() });
    } finally { this.clearingCredentials = false; }
  }

  /** Write the merged config to disk as pretty JSON (mkdir parent if needed).
   *  Encrypt-on-write: the token-material fields are encrypted (legacy plaintext
   *  `enc:v1:`; already-`enc:`/`$ENV` untouched) before serializing, so any
   *  write incl. child 4's future refresh writes lands encrypted.
   *  ATOMIC: temp + fsync + rename (`atomicReplaceUtf8`) — a failed or
   *  interrupted write discards only the temp file; the prior `tokens.json`
   *  survives byte-equal (bare `writeFileSync` truncate-writes lost every
   *  account on a mid-write failure, 2026-09-06). */
  private persist(config: AccountTokensConfig): void {
    mkdirSync(dirname(this.tokensPath), { recursive: true });
    const encrypted = encryptTokens(config, this.box);
    this.atomicReplace(this.tokensPath, JSON.stringify(encrypted, null, 2) + '\n');
  }

  /**
   * Read + parse `tokens.json`, then DECRYPT the token-material fields so every
   * getter returns plaintext (the subscription bearer path is byte-identical).
   *
   * A MISSING file is a legitimate first-boot state → minimal `{ updatedAt: '' }`.
   * A file that EXISTS but cannot be parsed as a JSON object is CORRUPT →
   * `quarantineCorrupt` moves it aside (once) before the empty config is
   * returned, so the unreadable accounts survive for manual recovery.
   *
   * The DECRYPT runs OUTSIDE any try, so a wrong/missing master key or a
   * tampered `enc:` envelope FAILS FAST with the box's clear, secret-free
   * error (secrets spec "/ UX": SHALL fail-fast, SHALL NOT a swallowed
   * decrypt would report "no tokens" and silently send the WRONG bearer
   * upstream 401). Mirrors `config.ts loadConfig`, which decrypts outside
   * its parse try.
   */
  private readConfig(): AccountTokensConfig {
    if (!existsSync(this.tokensPath)) return { updatedAt: '' };
    let parsed: AccountTokensConfig;
    try {
      const raw = JSON.parse(readFileSync(this.tokensPath, 'utf8')) as unknown;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return this.quarantineCorrupt('parsed JSON is not an object');
      }
      parsed = raw as AccountTokensConfig;
    } catch {
      return this.quarantineCorrupt('unparseable JSON');
    }
    // Decrypt OUTSIDE the try a wrong-key / tampered-envelope failure propagates.
    const decrypted = decryptTokens(parsed, this.box);
    // Lazy, idempotent, read-pure multi-account migration (D3): a legacy
    // single-slot file synthesizes one account in-memory; ids materialize on
    // the next write through `persist`.
    return accountMulti.migrateLazily(decrypted);
  }

  /** One-shot latch: a corrupt file is quarantined (or found unmovable) at
   *  most once per process, so the hot read path never re-attempts or re-logs. */
  private corruptQuarantined = false;

  /**
   * Quarantine a present-but-corrupt `tokens.json`, then treat it as empty.
   *
   * Renames the file to a sibling `tokens.json.corrupt-<stamp>` backup and
   * logs loudly (the daemon's stderr log; secret-free — reason + paths only).
   * The daemon KEEPS SERVING (API-key routing is unaffected; subscription
   * routing reports no credential, same as an absent file) while the corrupt
   * bytes survive for manual recovery — and, critically, the NEXT persist
   * (e.g. the user re-logging in) can no longer overwrite the only copy of
   * the old accounts, which is exactly how the 2026-09-06 incident turned a
   * recoverable truncated file into permanent account loss.
   *
   * Best-effort: if the rename fails (file locked, permissions), the corrupt
   * file is left in place and every later read still tolerates it as empty;
   * the latch still trips so the attempt + log happen exactly once.
   */
  private quarantineCorrupt(reason: string): AccountTokensConfig {
    if (!this.corruptQuarantined) {
      this.corruptQuarantined = true;
      const backup = `${this.tokensPath}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      let moved = false;
      try {
        renameSync(this.tokensPath, backup);
        moved = true;
      } catch {
        // Leave the corrupt file in place; reads keep tolerating it as empty.
      }
      console.error(
        `[JsonSubscriptionCredentialStore] tokens.json is corrupt (${reason}); ` +
          (moved
            ? `moved to '${backup}' and treated as empty — recover accounts from that backup before re-adding them`
            : `could not move '${this.tokensPath}' — treated as empty`),
      );
    }
    return { updatedAt: '' };
  }
}
