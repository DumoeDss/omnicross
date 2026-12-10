/**
 * StaticBearerAuthStrategy — OpenCodeGo subscription path.
 *
 * Reads the static API key from the credential store's `getValidOpenCodeGoApiKey`,
 * applies `Authorization: Bearer <key>` (plus `x-api-key` fallback when the
 * upstream is the Anthropic-shape `/v1/messages` endpoint), and never
 * triggers a refresh — OpenCodeGo issues opaque keys and rotation is a
 * user-driven re-entry of the key.
 */

import type { SubscriptionStatusEntry } from '@omnicross/contracts/subscription-types';
import type { SubscriptionAccountHealth } from '@omnicross/core/pipeline/SubscriptionAccountHealth';
import {
  getOpenCodeGoUserAgent,
  OPENCODE_SESSION_HEADER,
  resolveOpenCodeSessionHeader,
} from '@omnicross/core/provider-proxy/identity/openCodeGoHeaders';

import type { SubscriptionCredentialStore } from '../ports/credential-store';
import { resolveSelectedToken } from '../scheduler/accountSelection';
import { resolveAccountModelMapping } from '../scheduler/accountModelMap';
import type { SubscriptionAccountSelector } from '../scheduler/SubscriptionAccountSelector';

import type { AuthApplyHints, AuthStrategy } from './AuthStrategy';

/** URL fragment that identifies an Anthropic-shape OpenCodeGo upstream. */
const ANTHROPIC_SHAPE_PATH = '/v1/messages';

export class StaticBearerAuthStrategy implements AuthStrategy {
  readonly kind = 'static-bearer' as const;
  readonly providerId = 'opencodego' as const;

  constructor(
    private readonly tokens: SubscriptionCredentialStore,
    /** Shared account-pool scheduler (subscription-account-scheduling). Absent ⇒
     *  the pre-change single-account active-mirror behavior. */
    private readonly selector?: SubscriptionAccountSelector,
    /** Shared account health tracker (subscription-account-health). Absent ⇒ no
     *  health gating (all accounts schedulable). */
    private readonly health?: SubscriptionAccountHealth,
  ) {}

  async applyHeaders(headers: Record<string, string>, hints?: AuthApplyHints): Promise<void> {
    // opencodego-egress-identity: the outbound identity headers opencode.ai's
    // announcement asks proxy tools to carry. Applied BEFORE the keyless
    // early-return — a keyless request still egresses (as the upstream's own
    // 401), and identity is exactly what that exchange should not lose.
    //  - `user-agent`: the library-configured UA (daemon config
    //    `opencodego.userAgent`, e.g. an embedding app's name) or the product
    //    default `omnicross/<version>` — never the bare `node` fallback.
    //  - `x-opencode-session`: the caller's own session id forwarded verbatim
    //    when the downstream client sent one; otherwise the relay's stable
    //    per-conversation affinity key. The two live paths derive that key
    //    differently (Anthropic ingress: FNV-1a 8-hex over the body anchor;
    //    Responses ingress: header-aware SHA-256 32-hex) — both are stable,
    //    non-sensitive digests fit for the upstream's cache-affinity purpose.
    headers['user-agent'] = getOpenCodeGoUserAgent();
    const session = resolveOpenCodeSessionHeader(hints?.callerOpenCodeSession, hints?.sessionKey);
    if (session) headers[OPENCODE_SESSION_HEADER] = session;

    // Account pool: a non-active pick uses that account's static key by id;
    // otherwise the active `getValidOpenCodeGoApiKey()` path runs verbatim.
    const key = await resolveSelectedToken(
      this.selector,
      this.tokens,
      'opencodego',
      hints?.sessionKey,
      () => this.tokens.getValidOpenCodeGoApiKey(),
      {
        health: this.health,
        reportSelection: hints?.reportSelection,
        resolvedModel: hints?.resolvedModel,
        requestedModel: hints?.requestedModel,
        preferredAccountId: hints?.preferredAccountId,
        preferredAccountGroup: hints?.preferredAccountGroup,
        boundAccountFallbackPolicy: hints?.boundAccountFallbackPolicy,
        // Account-pool model routing: an account's own `modelMappings` rows
        // override the pool-level mapping for requests THIS account serves.
        // Matched against the client's requested model (falling back to the
        // resolved model); no matching row ⇒ the pool mapping stands unchanged.
        resolveAccountModel: (entry, requestedModel, logicalModel) => {
          if (!entry) return undefined;
          const rows = entry.modelMappings;
          if (!rows || rows.length === 0) return undefined;
          return resolveAccountModelMapping(rows, requestedModel ?? logicalModel);
        },
      },
    );
    if (!key) {
      // Let the upstream surface the 401 with its own body — clearer than
      // synthesizing an error here.
      return;
    }
    headers['Authorization'] = `Bearer ${key}`;

    // Anthropic-shaped upstreams (including MiniMax) may require x-api-key too.
    if (hints?.upstreamUrl?.includes(ANTHROPIC_SHAPE_PATH)) {
      headers['x-api-key'] = key;
    }
  }

  async onUnauthorized(_sessionKey?: string): Promise<boolean> {
    // Static keys have no refresh affordance; the user must re-enter the key —
    // whichever pooled account served it, the 401 surfaces unchanged.
    return false;
  }

  async describeStatus(): Promise<SubscriptionStatusEntry> {
    const config = await this.tokens.getFullConfig();
    const oc = config.opencodego;
    if (!oc?.apiKey) {
      return { providerId: 'opencodego', ok: false, reason: 'missing-credential' };
    }
    if (oc.status === 'error') {
      return { providerId: 'opencodego', ok: false, reason: 'unknown' };
    }
    return { providerId: 'opencodego', ok: true };
  }
}
