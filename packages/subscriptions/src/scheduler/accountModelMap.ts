/**
 * accountModelMap — pure helpers for the per-account `supportedModels` field
 * (subscription-account-model-map, design D1).
 *
 * Dual-format `SubscriptionAccountEntry.supportedModels`:
 *  - **array** — an ALLOW-LIST of supported logical models; no remap.
 *  - **object** — the KEYS are the same allow-list AND each VALUE is the
 *    account's ACTUAL upstream model (a logical→actual remap).
 *  - **absent** — supports every model, no remap (zero regression).
 *
 * Both helpers are pure. They fold into the EXISTING `accountSelection`
 * eligibility path (`accountSupportsModel` → `gateSchedulable`) and the outbound
 * body-model finalize point (`remapForAccount`); they add no new mechanism.
 *
 * Model ids are compared on ONE canonical form — the bare, trimmed, lower-cased
 * id (a `"providerId,modelId"` ref reduces to its `modelId`) — identical to the
 * key-model restriction's `canonicalModelId` (#6), so membership is case- and
 * ref-shape-insensitive and an alias cannot slip past.
 *
 * @module scheduler/accountModelMap
 */

/** The `supportedModels` value shape (mirrors the contract field). */
export type SupportedModels = string[] | Record<string, string>;

/**
 * Canonicalize a model id (or `"providerId,modelId"` ref) to the one comparison
 * form: the bare, trimmed, lower-cased modelId. Mirrors `keyPolicy.canonicalModelId`
 * (#6) so the account-model allow-list matches models exactly the way the key
 * restriction does.
 */
function canonicalModelId(value: string): string {
  const idx = value.indexOf(',');
  const bare = idx >= 0 ? value.slice(idx + 1) : value;
  return bare.trim().toLowerCase();
}

/**
 * Whether an account with this `supportedModels` supports the resolved model.
 *  - absent ⇒ `true` (supports everything — zero regression).
 *  - array  ⇒ case-insensitive membership.
 *  - object ⇒ the model is one of the KEYS (the keys are the allow-list).
 */
export function accountSupportsModel(
  supportedModels: SupportedModels | undefined,
  model: string,
): boolean {
  if (!supportedModels) return true;
  const target = canonicalModelId(model);
  if (Array.isArray(supportedModels)) {
    return supportedModels.some((m) => canonicalModelId(m) === target);
  }
  return Object.keys(supportedModels).some((k) => canonicalModelId(k) === target);
}

/**
 * The ACTUAL upstream model this account serves the logical model as. Only the
 * OBJECT form remaps: when a key matches the resolved model its value is
 * returned; an array form, an absent map, or a missing key ⇒ the model unchanged.
 */
export function remapForAccount(
  supportedModels: SupportedModels | undefined,
  model: string,
): string {
  if (!supportedModels || Array.isArray(supportedModels)) return model;
  const target = canonicalModelId(model);
  for (const [key, actual] of Object.entries(supportedModels)) {
    if (canonicalModelId(key) === target) return actual;
  }
  return model;
}

/**
 * The remapped model to REPORT to the relay, or `undefined` when there is no
 * actual change (array form / absent / no matching key / a remap equal to the
 * resolved model). Returning `undefined` on a no-op keeps the outbound body
 * byte-identical on the same-format path (the relay only rewrites `body.model`
 * when a value is present).
 */
export function remapReportForAccount(
  supportedModels: SupportedModels | undefined,
  model: string | undefined,
): string | undefined {
  if (!model) return undefined;
  const remapped = remapForAccount(supportedModels, model);
  return remapped === model ? undefined : remapped;
}

/** One account-level mapping row (mirrors `AccountModelMapping` in contracts). */
export interface AccountModelMappingRow {
  source: string;
  target: string;
}

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Glob-ish `*` matcher, case-insensitive — the gateway mapping's semantics. */
function wildcardMatches(pattern: string, value: string): boolean {
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`, 'iu').test(value);
}

/**
 * The winning account-level mapping target for a client-REQUESTED model, or
 * `undefined` when the account defines no matching row.
 *
 * Precedence MIRRORS the gateway/upstream mapping table
 * (`findGatewayModelMapping` in core): exact name → patterned wildcard
 * (`claude-sonnet-*`) → `*` catch-all. An exact row with a blank target falls
 * through to the wildcards; a patterned row with a blank target resolves to
 * nothing (the catch-all is not consulted). Rows are declaration-ordered
 * within a tier.
 */
export function resolveAccountModelMapping(
  mappings: readonly AccountModelMappingRow[] | undefined,
  requestedModel: string | undefined,
): string | undefined {
  if (!nonBlank(requestedModel)) return undefined;
  const wanted = requestedModel.trim();
  const rows = mappings ?? [];
  const exact = rows.find(
    (row) =>
      nonBlank(row.source) &&
      !row.source.includes('*') &&
      row.source.trim().toLocaleLowerCase() === wanted.toLocaleLowerCase(),
  );
  if (exact && nonBlank(exact.target)) return exact.target.trim();
  const patterned = rows.find(
    (row) =>
      nonBlank(row.source) &&
      row.source.includes('*') &&
      row.source.trim().replace(/\*/gu, '') !== '' &&
      wildcardMatches(row.source.trim(), wanted),
  );
  if (patterned) return nonBlank(patterned.target) ? patterned.target.trim() : undefined;
  const catchAll = rows.find(
    (row) => nonBlank(row.source) && /^\*+$/u.test(row.source.trim()),
  );
  return catchAll && nonBlank(catchAll.target) ? catchAll.target.trim() : undefined;
}
