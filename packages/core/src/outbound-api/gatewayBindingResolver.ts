import { resolveModelRedirect } from '@omnicross/contracts/canonical-models';
import { detectModelKind, isKindMappedEndpoint, modelKindsForEndpoint } from './kindDetection';
import { resolvePrefixTarget } from './modelPrefixDispatch';
import type {
  EndpointRoutingConfig,
  GatewayBinding,
  GatewayBindingTarget,
  GatewayModelMapping,
  ModelPrefixTargets,
  ModelRef,
  OutboundEndpoint,
  RequestRole,
  UpstreamMatchOrder,
} from './types';

/**
 * Either the winning route projected to the resolver shape, or `none` — no
 * enabled route for this key/endpoint could serve the request. There is no
 * global fallback: `none` is terminal and the caller answers with a route error.
 */
export type GatewayBindingResolution =
  | { source: 'binding'; binding: GatewayBinding; config: EndpointRoutingConfig }
  | { source: 'none' };

export interface ResolveGatewayBindingInput {
  bindings: readonly GatewayBinding[] | undefined;
  apiKeyId: string;
  endpoint: OutboundEndpoint;
  requestedModel?: string;
  role?: RequestRole;
  /**
   * OPTIONAL per-request route pin (the `x-omnicross-binding-id` client
   * header). When set, ONLY that binding may serve the request — and only if
   * it is already among the key's own candidates, so a pin can narrow a key's
   * routing but never widen it.
   */
  pinnedBindingId?: string;
  /**
   * How the key's candidate list is resolved. Absent ⇒ `exact-first`, the
   * configured default (`OutboundApiServerConfig.upstreamMatchOrder`).
   */
  matchOrder?: UpstreamMatchOrder;
}

const MESSAGE_FALLBACK_KINDS = ['sonnet', 'opus', 'haiku', 'fable'] as const;

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/** Preserve legacy unscoped bindings while allowing new routes to start with no keys. */
export function gatewayBindingAllowsKey(binding: GatewayBinding, apiKeyId: string): boolean {
  const scope = binding.keyScope ?? (binding.apiKeyIds?.length ? 'selected' : 'all');
  return scope === 'all' || Boolean(binding.apiKeyIds?.includes(apiKeyId));
}

function wildcardMatches(pattern: string, value: string): boolean {
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`, 'iu').test(value);
}

/**
 * How specifically a binding names the requested model — the lower, the more
 * specific. `undefined` means the binding cannot serve the model at all.
 *
 *  0 — an exact mapping row (or a legacy chat route listing the id)
 *  1 — a patterned wildcard row (`claude-sonnet-*`), a legacy model-kind match
 *  2 — the `*` catch-all, passthrough, a role/default model
 */
type MatchTier = 0 | 1 | 2;

/** A mapping row plus the tier it won at. */
interface FoundGatewayModelMapping {
  row: GatewayModelMapping;
  tier: MatchTier;
}

/**
 * Resolve exact names, then patterned wildcards, then a catch-all wildcard.
 * An exact row with a blank target falls through to the wildcards; a patterned
 * row with a blank target resolves to nothing (the catch-all is not reached).
 */
function findGatewayModelMapping(
  mappings: readonly GatewayModelMapping[] | undefined,
  requestedModel: string | undefined,
): FoundGatewayModelMapping | undefined {
  if (!nonBlank(requestedModel)) return undefined;
  const wanted = requestedModel.trim();
  const exact = (mappings ?? []).find(
    (mapping) => nonBlank(mapping.source) && !mapping.source.includes('*') && mapping.source.trim().toLocaleLowerCase() === wanted.toLocaleLowerCase(),
  );
  if (exact && nonBlank(exact.target)) return { row: exact, tier: 0 };
  const patternedWildcard = (mappings ?? []).find(
    (mapping) => nonBlank(mapping.source) &&
      mapping.source.includes('*') &&
      mapping.source.trim().replace(/\*/gu, '') !== '' &&
      wildcardMatches(mapping.source.trim(), wanted),
  );
  if (patternedWildcard) {
    return nonBlank(patternedWildcard.target) ? { row: patternedWildcard, tier: 1 } : undefined;
  }
  const catchAll = (mappings ?? []).find(
    (mapping) => nonBlank(mapping.source) && /^\*+$/u.test(mapping.source.trim()),
  );
  return catchAll && nonBlank(catchAll.target) ? { row: catchAll, tier: 2 } : undefined;
}

/**
 * The winning mapping row for a requested model: its `target` (trimmed) and the
 * OPTIONAL `effort` default the route should inject when the client expressed
 * no reasoning intent of its own.
 */
export interface ResolvedGatewayModelMapping {
  target: string;
  effort?: GatewayModelMapping['effort'];
}

export function resolveGatewayModelMappingRow(
  mappings: readonly GatewayModelMapping[] | undefined,
  requestedModel: string | undefined,
): ResolvedGatewayModelMapping | undefined {
  const found = findGatewayModelMapping(mappings, requestedModel);
  return found ? { target: found.row.target.trim(), effort: found.row.effort } : undefined;
}

/** Resolve the winning mapping's target; declaration order breaks ties within a tier. */
export function resolveGatewayModelMapping(
  mappings: readonly GatewayModelMapping[] | undefined,
  requestedModel: string | undefined,
): string | undefined {
  return resolveGatewayModelMappingRow(mappings, requestedModel)?.target;
}

/**
 * The `MatchTier` at which a binding can serve the requested model, or
 * `undefined` when it cannot — the single can-serve predicate.
 */
function routeMatchTier(
  binding: GatewayBinding,
  requestedModel: string | undefined,
  role: RequestRole | undefined,
): MatchTier | undefined {
  if (binding.modelMode === 'passthrough') return nonBlank(requestedModel) ? 2 : undefined;
  if (binding.modelMappings?.length) {
    return findGatewayModelMapping(binding.modelMappings, requestedModel)?.tier;
  }
  if (isKindMappedEndpoint(binding.endpoint)) {
    const map = binding.modelMap ?? {};
    const kind = detectModelKind(binding.endpoint, requestedModel);
    // `codex` is the responses endpoint's else-branch kind — every non-blank
    // id resolves to it — so it names the model no more than a catch-all does.
    if (kind && nonBlank(map[kind])) return kind === 'codex' ? 2 : 1;
    if (binding.endpoint === 'messages') {
      return MESSAGE_FALLBACK_KINDS.some((candidate) => nonBlank(map[candidate])) ? 2 : undefined;
    }
    return nonBlank(map.codex) ? 2 : undefined;
  }

  if (binding.endpoint === 'chat' && binding.dispatchMode === 'prefix') {
    return resolvePrefixTarget(binding.prefixTargets, requestedModel) !== null ? 1 : undefined;
  }
  if (binding.endpoint === 'chat') {
    if (!requestedModel) return undefined;
    const wanted = requestedModel.trim().toLowerCase();
    const replacement = resolveModelRedirect(wanted);
    return (binding.models ?? []).some((ref) => {
      const candidate = modelIdOf(ref)?.toLowerCase();
      return candidate === wanted || candidate === replacement;
    }) ? 0 : undefined;
  }

  return role === 'background'
    ? (nonBlank(binding.backgroundModel) ? 2 : undefined)
    : (nonBlank(binding.defaultModel) ? 2 : undefined);
}

function routeCanServe(
  binding: GatewayBinding,
  requestedModel: string | undefined,
  role: RequestRole | undefined,
): boolean {
  return routeMatchTier(binding, requestedModel, role) !== undefined;
}

function modelIdOf(ref: string | undefined): string | undefined {
  if (!nonBlank(ref)) return undefined;
  const trimmed = ref.trim();
  const comma = trimmed.indexOf(',');
  const modelId = comma >= 0 ? trimmed.slice(comma + 1).trim() : trimmed;
  return modelId || undefined;
}

function targetProviderId(target: GatewayBindingTarget): string {
  return target.providerId.trim();
}

function targetRef(target: GatewayBindingTarget, ref: string | undefined): ModelRef {
  const modelId = modelIdOf(ref) ?? '';
  return modelId ? `${targetProviderId(target)},${modelId}` : '';
}

function targetRefs(target: GatewayBindingTarget, refs: readonly string[] | undefined): ModelRef[] {
  return (refs ?? []).map((ref) => targetRef(target, ref)).filter(nonBlank);
}

function targetPrefixRefs(
  target: GatewayBindingTarget,
  refs: ModelPrefixTargets | undefined,
): ModelPrefixTargets | undefined {
  if (!refs) return undefined;
  const mapped: ModelPrefixTargets = {};
  for (const kind of ['claude', 'gpt', 'gemini'] as const) {
    const ref = targetRef(target, refs[kind]);
    if (ref) mapped[kind] = ref;
  }
  return mapped.claude || mapped.gpt || mapped.gemini ? mapped : undefined;
}

function applySingleModel(
  config: EndpointRoutingConfig,
  binding: GatewayBinding,
  targetModel: string,
): void {
  const ref = targetRef(binding.target, targetModel);
  if (!ref) return;
  if (isKindMappedEndpoint(binding.endpoint)) {
    config.modelMap = Object.fromEntries(
      modelKindsForEndpoint(binding.endpoint).map((kind) => [kind, ref]),
    );
  } else if (binding.endpoint === 'chat') {
    config.models = [ref];
    config.dispatchMode = 'list';
  } else {
    config.defaultModel = ref;
    config.backgroundModel = ref;
  }
}

/** Project one downstream route into the legacy route-resolver shape. */
export function gatewayBindingToEndpointConfig(
  binding: GatewayBinding,
  requestedModel?: string,
): EndpointRoutingConfig {
  const target = binding.target;
  const config: EndpointRoutingConfig = {
    endpoint: binding.endpoint,
    useSubscription: target.kind !== 'provider',
  };

  const usesGenericModelHandling =
    binding.modelMode === 'passthrough' || Boolean(binding.modelMappings?.length);
  // Mapped mode keeps the winning ROW (not just its target) so the mapping's
  // optional effort default rides the config into route resolution. Passthrough
  // forwards the client's own id and never carries an effort.
  const winningMapping = binding.modelMode === 'passthrough'
    ? undefined
    : resolveGatewayModelMappingRow(binding.modelMappings, requestedModel);
  const dynamicModel = binding.modelMode === 'passthrough'
    ? requestedModel
    : winningMapping?.target;

  if (usesGenericModelHandling) {
    if (nonBlank(dynamicModel)) applySingleModel(config, binding, dynamicModel);
    if (winningMapping?.effort) config.reasoningEffort = winningMapping.effort;
  } else if (isKindMappedEndpoint(binding.endpoint)) {
    config.modelMap = Object.fromEntries(
      Object.entries(binding.modelMap ?? {}).map(([kind, ref]) => [kind, targetRef(target, ref)]),
    );
  } else if (binding.endpoint === 'chat') {
    config.models = targetRefs(target, binding.models);
    if (binding.dispatchMode === 'prefix') {
      config.dispatchMode = 'prefix';
      config.prefixTargets = targetPrefixRefs(target, binding.prefixTargets);
    }
  } else {
    config.defaultModel = targetRef(target, binding.defaultModel);
    config.backgroundModel = targetRef(target, binding.backgroundModel);
    if (binding.backgroundModelIds) config.backgroundModelIds = [...binding.backgroundModelIds];
  }

  // `account-pool` deliberately sets no bound* hint: `useSubscription` alone is
  // plain provider-pool scheduling (priority/LRU/health), which is exactly what
  // the target means.
  if (target.kind === 'account') {
    config.boundAccountId = target.accountId;
    config.boundAccountFallbackPolicy = binding.fallback === 'next' ? 'pool' : 'strict';
  } else if (target.kind === 'account-group') {
    config.boundAccountGroup = target.group;
    config.boundAccountFallbackPolicy = binding.fallback === 'next' ? 'pool' : 'strict';
  } else if (target.kind === 'provider' && target.keyId) {
    config.boundKeyId = target.keyId;
    config.boundKeyFallbackPolicy = binding.fallback === 'next' ? 'pool' : 'strict';
  }

  return config;
}

/**
 * The enabled routes one verified key may enter on one endpoint, in list
 * order. Exact key-scoped routes outrank unscoped ones (and suppress them
 * entirely); within a tier the lower priority value wins, id breaking ties.
 * `upstream-order` resolves the list as is; `exact-first` re-ranks it by match
 * specificity (see `resolveGatewayBinding`).
 *
 * `pinnedBindingId` (the `x-omnicross-binding-id` client header) narrows the
 * result to that ONE binding when it is among the key's candidates — a pin to
 * a binding the key cannot already enter yields `[]` (never widens access).
 */
export function candidateGatewayBindings(
  bindings: readonly GatewayBinding[] | undefined,
  apiKeyId: string,
  endpoint: OutboundEndpoint,
  pinnedBindingId?: string,
): GatewayBinding[] {
  const candidates = (bindings ?? []).filter(
    (binding) =>
      binding.enabled &&
      binding.endpoint === endpoint &&
      gatewayBindingAllowsKey(binding, apiKeyId) &&
      (pinnedBindingId === undefined || binding.id === pinnedBindingId),
  );
  const scopeOf = (binding: GatewayBinding) =>
    binding.keyScope ?? (binding.apiKeyIds?.length ? 'selected' : 'all');
  const scoped = candidates.filter((binding) => scopeOf(binding) === 'selected');
  const pool = scoped.length > 0
    ? scoped
    : candidates.filter((binding) => scopeOf(binding) === 'all');
  return pool.sort(
    (left, right) =>
      (left.priority ?? 100) - (right.priority ?? 100) || left.id.localeCompare(right.id),
  );
}

/**
 * The background-tier model ids the role-based endpoint should recognize for
 * this request. Role detection runs BEFORE a route is picked (the pick needs the
 * role), so the hint is the union across every candidate route.
 */
export function candidateBackgroundModelIds(
  bindings: readonly GatewayBinding[] | undefined,
  apiKeyId: string,
  endpoint: OutboundEndpoint,
  pinnedBindingId?: string,
): string[] | undefined {
  const ids = [
    ...new Set(
      candidateGatewayBindings(bindings, apiKeyId, endpoint, pinnedBindingId).flatMap(
        (binding) => binding.backgroundModelIds ?? [],
      ),
    ),
  ];
  return ids.length > 0 ? ids : undefined;
}

/**
 * Resolve the resource route for one verified client key.
 *
 * `upstream-order`: a route with `fallback: next` that has no model for this
 * request yields to the next candidate, while `fail` remains selected
 * immediately — the first candidate that can serve wins.
 *
 * `exact-first`: candidates are ranked by `MatchTier` — the upstream whose own
 * mapping table names the requested model most specifically serves it — and the
 * list order only breaks ties. A strict (`fail`) route holds its list position
 * either way: nothing after it is considered, and it is still selected whenever
 * nothing before it can serve the model.
 *
 * When no candidate can serve, the FIRST candidate is still selected so route
 * resolution produces its specific, actionable error (e.g. 404 for a model
 * outside a chat route's list) rather than a generic one. `none` is reserved
 * for having no candidate route at all.
 */
export function resolveGatewayBinding(input: ResolveGatewayBindingInput): GatewayBindingResolution {
  const candidates = candidateGatewayBindings(
    input.bindings,
    input.apiKeyId,
    input.endpoint,
    input.pinnedBindingId,
  );
  const canServe = (candidate: GatewayBinding): boolean =>
    routeCanServe(candidate, input.requestedModel, input.role);
  let selected: GatewayBinding | undefined;
  if (input.matchOrder === 'upstream-order') {
    selected = candidates.find((candidate) => candidate.fallback === 'fail' || canServe(candidate));
  } else {
    const firstStrict = candidates.findIndex((candidate) => candidate.fallback === 'fail');
    const pool = firstStrict === -1 ? candidates : candidates.slice(0, firstStrict + 1);
    let bestTier: MatchTier | undefined;
    for (const candidate of pool) {
      // A strict route ends the scan even when it cannot serve, as in list order.
      const tier = routeMatchTier(candidate, input.requestedModel, input.role)
        ?? (candidate.fallback === 'fail' ? 2 : undefined);
      if (tier === undefined || (bestTier !== undefined && tier >= bestTier)) continue;
      selected = candidate;
      bestTier = tier;
    }
  }
  const binding = selected ?? candidates[0];
  if (!binding) return { source: 'none' };
  return {
    source: 'binding',
    binding,
    config: gatewayBindingToEndpointConfig(binding, input.requestedModel),
  };
}
