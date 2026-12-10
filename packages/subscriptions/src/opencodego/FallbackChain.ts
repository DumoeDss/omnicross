/**
 * FallbackChain — pick the next OpenCodeGo model entry after an unrecoverable
 * upstream error.
 *
 * OPT-IN ONLY: the list comes exclusively from the operator's
 * `OpenCodeGoTokenConfig.fallbacks[scenario]`. There is NO built-in chain —
 * unattended failover belongs to the routing layer (key/upstream provider
 * fallback), not to silent model escalation inside one provider. Without a
 * configured list this returns `null` for every call, so the proxy keeps the
 * primary's own error.
 *
 * Caller tracks the list of `attemptedModels` (including the primary that
 * just failed). Returns `null` when the per-scenario fallback list is
 * exhausted; the proxy caps total attempts at 3 (primary + 2 fallbacks).
 */

import type { OpenCodeGoModelEntry, OpenCodeGoScenario, OpenCodeGoTokenConfig } from '@omnicross/contracts/subscription-types';

/** Maximum number of attempts (primary + fallbacks) per inbound request. */
export const MAX_FALLBACK_ATTEMPTS = 3;

/** Next entry, or `null` when exhausted / not configured (caller MUST also
 *  enforce `attemptedModels.length < MAX_FALLBACK_ATTEMPTS`). */
export function nextFallbackEntry(
  scenario: OpenCodeGoScenario,
  attemptedModels: readonly string[],
  config: OpenCodeGoTokenConfig | undefined,
): OpenCodeGoModelEntry | null {
  if (attemptedModels.length >= MAX_FALLBACK_ATTEMPTS) return null;
  const list = config?.fallbacks?.[scenario] ?? [];
  const remaining = list.filter((e) => !attemptedModels.includes(e.modelId));
  return remaining[0] ?? null;
}
