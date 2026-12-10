/**
 * accountsAdapter.ts — the daemon ⇄ Accounts page adapter (design D2/D3).
 *
 * SECRET SPINE (the load-bearing invariant): the token flows IN via the write
 * body and NEVER OUT. `writeTokens` builds the body FIELD-BY-FIELD from the
 * per-provider allowlist (deny-by-default — never spreads arbitrary keys),
 * mirroring `llmConfigAdapter.fromClientInput`. The daemon's `validateTokenBody`
 * 400s on any field outside its allowlist (e.g. opencodego is manual-only;
 * gemini rejects `setupTokenExpiresAt`), so the form constrains authMethod/status
 * per provider; on failure the daemon's 400 message is surfaced honestly.
 *
 * The write RESPONSE is parsed as the sanitized status only (`SubscriptionListEntry`)
 * — the submitted token never round-trips. `startOAuth`/`completeOAuth` drive the
 * daemon's two-phase interactive OAuth login (claude/gemini): `start` returns the
 * public authorize URL + an opaque sessionId; `complete` submits the pasted code
 * and parses ONLY the sanitized status (never the minted token).
 */

import { adminClient, AdminApiError } from './adminClient';
import type {
  AccountAllowanceSnapshot,
  AccountAllowancesResult,
  AccountBatchInput,
  AccountConnectionTestResult,
  AccountManagementPatch,
  AgentAccountsApi,
  CodexOAuthStatus,
  MutationResult,
  ProxyConfig,
  RefreshResult,
  StartOAuthResult,
  WriteTokensResult,
} from './types';
import type {
  AccountsListResponse,
  AccountTokenInput,
  AntigravityTokenInput,
  ClaudeTokenInput,
  CodexTokenInput,
  GeminiTokenInput,
  KimiTokenInput,
  GrokTokenInput,
  CopilotTokenInput,
  OpenCodeGoTokenInput,
  SubscriptionListEntry,
  SubscriptionProviderId,
} from './types-accounts';

/** Set a body field only when the value is a non-empty string. */
function setStr(body: Record<string, unknown>, key: string, value: string | undefined): void {
  if (typeof value === 'string' && value.length > 0) body[key] = value;
}

/** Build the claude write body — only the daemon's claude allowlist. */
function fromClaude(input: ClaudeTokenInput): Record<string, unknown> {
  const body: Record<string, unknown> = { authMethod: input.authMethod, status: input.status };
  if (input.subscriptionLevel) body['subscriptionLevel'] = input.subscriptionLevel;
  setStr(body, 'accessToken', input.accessToken);
  setStr(body, 'refreshToken', input.refreshToken);
  setStr(body, 'expiresAt', input.expiresAt);
  setStr(body, 'setupTokenExpiresAt', input.setupTokenExpiresAt);
  setStr(body, 'lastRefreshedAt', input.lastRefreshedAt);
  setStr(body, 'errorMessage', input.errorMessage);
  if (Array.isArray(input.scopes) && input.scopes.length > 0) body['scopes'] = input.scopes;
  if (typeof input.isSetupToken === 'boolean') body['isSetupToken'] = input.isSetupToken;
  return body;
}

/** Build the codex write body — only the daemon's codex allowlist. */
function fromCodex(input: CodexTokenInput): Record<string, unknown> {
  const body: Record<string, unknown> = { authMethod: input.authMethod, status: input.status };
  setStr(body, 'accessToken', input.accessToken);
  setStr(body, 'refreshToken', input.refreshToken);
  setStr(body, 'idToken', input.idToken);
  setStr(body, 'expiresAt', input.expiresAt);
  setStr(body, 'accountId', input.accountId);
  setStr(body, 'email', input.email);
  setStr(body, 'organizationId', input.organizationId);
  setStr(body, 'lastRefreshedAt', input.lastRefreshedAt);
  setStr(body, 'errorMessage', input.errorMessage);
  return body;
}

/** Build the gemini write body — only the daemon's gemini allowlist. */
function fromGemini(input: GeminiTokenInput): Record<string, unknown> {
  const body: Record<string, unknown> = { authMethod: input.authMethod, status: input.status };
  setStr(body, 'accessToken', input.accessToken);
  setStr(body, 'refreshToken', input.refreshToken);
  setStr(body, 'expiresAt', input.expiresAt);
  setStr(body, 'lastRefreshedAt', input.lastRefreshedAt);
  setStr(body, 'errorMessage', input.errorMessage);
  return body;
}

/** Build the opencodego write body — manual-only; only its allowlist. */
function fromOpenCodeGo(input: OpenCodeGoTokenInput): Record<string, unknown> {
  const body: Record<string, unknown> = { authMethod: 'manual', status: input.status };
  setStr(body, 'apiKey', input.apiKey);
  setStr(body, 'baseUrl', input.baseUrl);
  setStr(body, 'zenBaseUrl', input.zenBaseUrl);
  setStr(body, 'lastRefreshedAt', input.lastRefreshedAt);
  setStr(body, 'errorMessage', input.errorMessage);
  return body;
}

/** Build the kimi write body — only the daemon's kimi allowlist. */
function fromKimi(input: KimiTokenInput): Record<string, unknown> {
  const body: Record<string, unknown> = { authMethod: input.authMethod, status: input.status };
  setStr(body, 'accessToken', input.accessToken);
  setStr(body, 'refreshToken', input.refreshToken);
  setStr(body, 'expiresAt', input.expiresAt);
  setStr(body, 'accountId', input.accountId);
  setStr(body, 'deviceId', input.deviceId);
  setStr(body, 'lastRefreshedAt', input.lastRefreshedAt);
  setStr(body, 'errorMessage', input.errorMessage);
  return body;
}

/** Build the grok write body — only the daemon's grok allowlist. */
function fromGrok(input: GrokTokenInput): Record<string, unknown> {
  const body: Record<string, unknown> = { authMethod: input.authMethod, status: input.status };
  setStr(body, 'accessToken', input.accessToken);
  setStr(body, 'refreshToken', input.refreshToken);
  setStr(body, 'expiresAt', input.expiresAt);
  setStr(body, 'accountId', input.accountId);
  setStr(body, 'lastRefreshedAt', input.lastRefreshedAt);
  setStr(body, 'errorMessage', input.errorMessage);
  return body;
}

/** Build the copilot write body — only the daemon's copilot allowlist. */
function fromCopilot(input: CopilotTokenInput): Record<string, unknown> {
  const body: Record<string, unknown> = { authMethod: input.authMethod, status: input.status };
  setStr(body, 'accessToken', input.accessToken);
  setStr(body, 'refreshToken', input.refreshToken);
  setStr(body, 'expiresAt', input.expiresAt);
  setStr(body, 'accountId', input.accountId);
  setStr(body, 'email', input.email);
  setStr(body, 'apiEndpoint', input.apiEndpoint);
  setStr(body, 'enterpriseUrl', input.enterpriseUrl);
  setStr(body, 'lastRefreshedAt', input.lastRefreshedAt);
  setStr(body, 'errorMessage', input.errorMessage);
  return body;
}

/** Build the antigravity write body — only the daemon's antigravity allowlist. */
function fromAntigravity(input: AntigravityTokenInput): Record<string, unknown> {
  const body: Record<string, unknown> = { authMethod: input.authMethod, status: input.status };
  setStr(body, 'accessToken', input.accessToken);
  setStr(body, 'refreshToken', input.refreshToken);
  setStr(body, 'expiresAt', input.expiresAt);
  setStr(body, 'email', input.email);
  setStr(body, 'projectId', input.projectId);
  setStr(body, 'lastRefreshedAt', input.lastRefreshedAt);
  setStr(body, 'errorMessage', input.errorMessage);
  return body;
}

/** Dispatch a write payload to the per-provider field-by-field builder. */
function buildBody(payload: AccountTokenInput): Record<string, unknown> {
  switch (payload.providerId) {
    case 'claude':
      return fromClaude(payload.input);
    case 'codex':
      return fromCodex(payload.input);
    case 'gemini':
      return fromGemini(payload.input);
    case 'opencodego':
      return fromOpenCodeGo(payload.input);
    case 'kimi':
      return fromKimi(payload.input);
    case 'grok':
      return fromGrok(payload.input);
    case 'copilot':
      return fromCopilot(payload.input);
    case 'antigravity':
      return fromAntigravity(payload.input);
  }
}

export function createAccountsAdapter(): AgentAccountsApi {
  return {
    async list(): Promise<AccountsListResponse> {
      try {
        return await adminClient.get<AccountsListResponse>('/accounts');
      } catch {
        return {
          accounts: [],
          providerAccounts: { claude: [], codex: [], gemini: [], opencodego: [], kimi: [], grok: [], copilot: [], antigravity: [] },
        };
      }
    },

    async listAntigravityModels() {
      try {
        return await adminClient.get<import('./types').SubscriptionModelsResult>('/accounts/antigravity/models');
      } catch {
        return { models: [], discovered: false };
      }
    },

    async listOpenCodeGoModels(accountId?: string) {
      try {
        const query = accountId ? `?accountId=${encodeURIComponent(accountId)}` : '';
        return await adminClient.get<import('./types').OpenCodeGoModelsResult>(
          `/accounts/opencodego/models${query}`,
        );
      } catch (err) {
        return {
          models: [],
          discovered: false,
          error: err instanceof Error ? err.message : 'failed to fetch model list',
        };
      }
    },

    async writeTokens(payload: AccountTokenInput): Promise<WriteTokensResult> {
      try {
        const body = buildBody(payload);
        // Read back ONLY the sanitized status — never the submitted token.
        const data = await adminClient.put<{ account?: SubscriptionListEntry; ok?: boolean }>(
          `/accounts/${encodeURIComponent(payload.providerId)}`,
          body,
        );
        return { success: true, status: data.account };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to write tokens' };
      }
    },

    async appendTokens(payload: AccountTokenInput, label?: string): Promise<WriteTokensResult> {
      try {
        const body = buildBody(payload);
        if (label && label.length > 0) body['label'] = label;
        // Append + activate; read back ONLY the sanitized status (never the token).
        const data = await adminClient.post<{ account?: SubscriptionListEntry; ok?: boolean }>(
          `/accounts/${encodeURIComponent(payload.providerId)}/accounts`,
          body,
        );
        return { success: true, status: data.account };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to add account' };
      }
    },

    async refreshProvider(providerId: SubscriptionProviderId): Promise<RefreshResult> {
      try {
        // Token-free: the daemon refreshes the active account server-side and
        // returns ONLY { ok, account? } (never a token).
        const data = await adminClient.post<{ ok: boolean; account?: SubscriptionListEntry }>(
          `/accounts/${encodeURIComponent(providerId)}/refresh`,
        );
        return { success: true, ok: data.ok, status: data.account };
      } catch (err) {
        return {
          success: false,
          ok: false,
          message: err instanceof Error ? err.message : 'failed to refresh token',
        };
      }
    },

    async renameAccount(
      providerId: SubscriptionProviderId,
      accountId: string,
      label: string,
    ): Promise<MutationResult> {
      try {
        await adminClient.post(
          `/accounts/${encodeURIComponent(providerId)}/${encodeURIComponent(accountId)}/label`,
          { label },
        );
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to rename account' };
      }
    },

    async setAccountPriority(
      providerId: SubscriptionProviderId,
      accountId: string,
      priority: number,
    ): Promise<MutationResult> {
      try {
        // Secret-free metadata write (subscription-account-scheduling).
        await adminClient.post(
          `/accounts/${encodeURIComponent(providerId)}/${encodeURIComponent(accountId)}/priority`,
          { priority },
        );
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to set priority' };
      }
    },

    async setAccountProxy(
      providerId: SubscriptionProviderId,
      accountId: string,
      proxy: ProxyConfig | undefined,
    ): Promise<MutationResult> {
      try {
        // upstream-proxy: `null` clears the override; a config sets it. The password
        // is masked on read + preserved write-only by the daemon when omitted.
        await adminClient.post(
          `/accounts/${encodeURIComponent(providerId)}/${encodeURIComponent(accountId)}/proxy`,
          { proxy: proxy ?? null },
        );
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to set account proxy' };
      }
    },

    async setAccountSupportedModels(
      providerId: SubscriptionProviderId,
      accountId: string,
      supportedModels: string[] | Record<string, string> | undefined,
    ): Promise<MutationResult> {
      try {
        // subscription-account-model-map: `null` clears; an array = allow-list
        // (skip-only), an object = allow-list keys + logical→actual remap. Secret-free.
        await adminClient.post(
          `/accounts/${encodeURIComponent(providerId)}/${encodeURIComponent(accountId)}/supported-models`,
          { supportedModels: supportedModels ?? null },
        );
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to set supported models' };
      }
    },

    async setAccountModelMappings(
      providerId: SubscriptionProviderId,
      accountId: string,
      modelMappings: import('./types-accounts').AccountModelMappingView[] | undefined,
    ): Promise<MutationResult> {
      try {
        // account-pool model routing: `null` clears the override (the pool's own
        // mapping applies again); rows match the client's requested model.
        await adminClient.post(
          `/accounts/${encodeURIComponent(providerId)}/${encodeURIComponent(accountId)}/model-mappings`,
          { modelMappings: modelMappings ?? null },
        );
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to set model mappings' };
      }
    },

    async setActive(providerId: SubscriptionProviderId, id: string): Promise<MutationResult> {
      try {
        await adminClient.put(`/accounts/${encodeURIComponent(providerId)}/active`, { id });
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to set active account' };
      }
    },

    async removeAccount(
      providerId: SubscriptionProviderId,
      accountId: string,
    ): Promise<MutationResult> {
      try {
        await adminClient.delete(
          `/accounts/${encodeURIComponent(providerId)}/${encodeURIComponent(accountId)}`,
        );
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to remove account' };
      }
    },

    async clearProvider(providerId: SubscriptionProviderId): Promise<MutationResult> {
      try {
        await adminClient.delete(`/accounts/${encodeURIComponent(providerId)}`);
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to clear provider' };
      }
    },

    async startOAuth(
      providerId: SubscriptionProviderId,
      options?: { enterpriseUrl?: string },
    ): Promise<StartOAuthResult> {
      // Returns ONLY the public authorize URL + an opaque sessionId (no secret).
      // `enterpriseUrl` (copilot GHE) is the only start option today.
      return adminClient.post<StartOAuthResult>(
        `/accounts/${encodeURIComponent(providerId)}/oauth/start`,
        options?.enterpriseUrl ? { enterpriseUrl: options.enterpriseUrl } : undefined,
      );
    },

    async completeOAuth(
      providerId: SubscriptionProviderId,
      input: { sessionId: string; code: string; label?: string },
    ): Promise<WriteTokensResult> {
      try {
        const body: Record<string, unknown> = { sessionId: input.sessionId, code: input.code };
        if (input.label && input.label.length > 0) body['label'] = input.label;
        // Parse ONLY the sanitized status — the minted token never round-trips.
        const data = await adminClient.post<{ account?: SubscriptionListEntry; ok?: boolean }>(
          `/accounts/${encodeURIComponent(providerId)}/oauth/complete`,
          body,
        );
        return { success: true, status: data.account };
      } catch (err) {
        // 410 = the pending session is gone for good (TTL lapsed / daemon
        // restarted). Flag it so the card resets to a fresh authorize round
        // instead of letting the user re-submit into a dead session.
        const sessionExpired = err instanceof AdminApiError && err.status === 410;
        return {
          success: false,
          sessionExpired,
          message: err instanceof Error ? err.message : 'failed to complete sign-in',
        };
      }
    },

    async importExternalCli(
      providerId: 'claude' | 'codex',
      label?: string,
    ): Promise<MutationResult> {
      try {
        const body: Record<string, unknown> = {};
        if (label && label.length > 0) body['label'] = label;
        // Daemon-side read + append; the imported credential never crosses the wire.
        await adminClient.post(
          `/accounts/${encodeURIComponent(providerId)}/import-external`,
          body,
        );
        return { success: true };
      } catch (err) {
        return {
          success: false,
          message: err instanceof Error ? err.message : 'failed to import CLI login',
        };
      }
    },

    async pollCodexOAuth(sessionId: string): Promise<CodexOAuthStatus> {
      // Token-free poll: the daemon captures + persists the codex token entirely
      // server-side; this only reads `{ state, message? }` (never a token).
      return adminClient.get<CodexOAuthStatus>(
        `/accounts/codex/oauth/${encodeURIComponent(sessionId)}/status`,
      );
    },

    async patchAccount(
      providerId: SubscriptionProviderId,
      accountId: string,
      patch: AccountManagementPatch,
    ): Promise<MutationResult> {
      try {
        await adminClient.patch(
          `/accounts/${encodeURIComponent(providerId)}/${encodeURIComponent(accountId)}`,
          patch,
        );
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to update account' };
      }
    },

    async batchManage(input: AccountBatchInput): Promise<MutationResult & { affected?: number }> {
      try {
        const data = await adminClient.post<{ ok: boolean; affected: number }>('/accounts/batch', input);
        return { success: data.ok, affected: data.affected };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to update accounts' };
      }
    },

    async testAccount(
      providerId: SubscriptionProviderId,
      accountId: string,
    ): Promise<AccountConnectionTestResult> {
      try {
        const data = await adminClient.post<{
          ok: boolean;
          marked: boolean;
          tier?: import('./types-accounts').AccountProbeRecord['tier'];
          model?: string;
          status?: number;
          message?: string;
        }>(
          `/accounts/${encodeURIComponent(providerId)}/${encodeURIComponent(accountId)}/test`,
        );
        return {
          success: true,
          ok: data.ok,
          marked: data.marked,
          tier: data.tier,
          model: data.model,
          status: data.status,
          message: data.message,
        };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'account test failed' };
      }
    },

    async listAccountEvents(providerId: SubscriptionProviderId, accountId: string) {
      try {
        const data = await adminClient.get<{ events?: import('./types-accounts').AccountProbeRecord[] }>(
          `/accounts/${encodeURIComponent(providerId)}/${encodeURIComponent(accountId)}/events`,
        );
        return { success: true, events: Array.isArray(data.events) ? data.events : [] };
      } catch (err) {
        return {
          success: false,
          events: [],
          message: err instanceof Error ? err.message : 'failed to load account events',
        };
      }
    },

    async listAllowances(): Promise<AccountAllowancesResult> {
      try {
        const data = await adminClient.get<{ allowances?: AccountAllowanceSnapshot[] }>(
          '/accounts/allowances',
        );
        return {
          success: true,
          allowances: Array.isArray(data.allowances) ? data.allowances : [],
        };
      } catch (err) {
        return {
          success: false,
          allowances: [],
          message: err instanceof Error ? err.message : 'failed to load account allowances',
        };
      }
    },

    async refreshAllowance(
      providerId: 'claude' | 'codex' | 'kimi' | 'opencodego' | 'grok' | 'copilot' | 'gemini',
      accountId: string,
    ): Promise<AccountAllowancesResult> {
      try {
        const data = await adminClient.post<{ allowances?: AccountAllowanceSnapshot[] }>(
          '/accounts/allowances/refresh',
          { providerId, accountId },
        );
        return {
          success: true,
          allowances: Array.isArray(data.allowances) ? data.allowances : [],
        };
      } catch (err) {
        return {
          success: false,
          allowances: [],
          message: err instanceof Error ? err.message : 'failed to refresh account allowance',
        };
      }
    },

    async pollKimiOAuth(sessionId: string): Promise<CodexOAuthStatus> {
      try {
        return await adminClient.get<CodexOAuthStatus>(
          `/accounts/kimi/oauth/${encodeURIComponent(sessionId)}/status`,
        );
      } catch {
        return { state: 'error' };
      }
    },

    async cancelKimiOAuth(sessionId: string): Promise<MutationResult> {
      try {
        await adminClient.delete(`/accounts/kimi/oauth/${encodeURIComponent(sessionId)}`);
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to cancel' };
      }
    },

    async pollGrokOAuth(sessionId: string): Promise<CodexOAuthStatus> {
      try {
        return await adminClient.get<CodexOAuthStatus>(
          `/accounts/grok/oauth/${encodeURIComponent(sessionId)}/status`,
        );
      } catch {
        return { state: 'error' };
      }
    },

    async cancelGrokOAuth(sessionId: string): Promise<MutationResult> {
      try {
        await adminClient.delete(`/accounts/grok/oauth/${encodeURIComponent(sessionId)}`);
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to cancel' };
      }
    },

    async pollCopilotOAuth(sessionId: string): Promise<CodexOAuthStatus> {
      try {
        return await adminClient.get<CodexOAuthStatus>(
          `/accounts/copilot/oauth/${encodeURIComponent(sessionId)}/status`,
        );
      } catch {
        return { state: 'error' };
      }
    },

    async cancelCopilotOAuth(sessionId: string): Promise<MutationResult> {
      try {
        await adminClient.delete(`/accounts/copilot/oauth/${encodeURIComponent(sessionId)}`);
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to cancel' };
      }
    },

    async pollAntigravityOAuth(sessionId: string): Promise<CodexOAuthStatus> {
      try {
        return await adminClient.get<CodexOAuthStatus>(
          `/accounts/antigravity/oauth/${encodeURIComponent(sessionId)}/status`,
        );
      } catch {
        return { state: 'error' };
      }
    },

    async cancelAntigravityOAuth(sessionId: string): Promise<MutationResult> {
      try {
        await adminClient.delete(`/accounts/antigravity/oauth/${encodeURIComponent(sessionId)}`);
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to cancel' };
      }
    },

    async cancelCodexOAuth(sessionId: string): Promise<MutationResult> {
      try {
        await adminClient.delete(`/accounts/codex/oauth/${encodeURIComponent(sessionId)}`);
        return { success: true };
      } catch (err) {
        return { success: false, message: err instanceof Error ? err.message : 'failed to cancel sign-in' };
      }
    },
  };
}
