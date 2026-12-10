/**
 * opencodego/probe — the narrow subpath the daemon's account connection TEST
 * consumes (a real, minimal model request on the account's own half + wire).
 *
 * Registered as its own tsup entry (`opencodego/probe`) because consumers
 * resolve `@omnicross/subscriptions/*` against the BUILT dist, and tsup only
 * emits the files named as entries. The barrel deliberately does not re-export
 * these low-level routing helpers; this entry is their one consumer surface.
 *
 * @module @omnicross/subscriptions/opencodego/probe
 */

export { DEFAULT_OPENCODEGO_MODEL_MAP } from './defaults';
export { buildOpenCodeGoUrl } from './endpoints';
export { resolveOpenCodeGoHalf, resolveOpenCodeGoShape } from './model-shape';
export type { OpenCodeGoHalf, OpenCodeGoShape } from './model-shape';
