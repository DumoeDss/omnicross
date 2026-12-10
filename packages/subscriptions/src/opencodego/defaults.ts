/**
 * Built-in default OpenCodeGo SCENARIO MODEL MAP (no fallback chain — model
 * fallback is operator opt-in via `OpenCodeGoTokenConfig.fallbacks` only).
 *
 * Users may override per-scenario entries via `OpenCodeGoTokenConfig.modelMap`;
 * unset entries fall back to these. This map is the last resort for CLIENT
 * ALIASES (`claude-…` / `gpt-…`); an explicit or OpenCode-native model id never
 * passes through it.
 */

import type { OpenCodeGoModelEntry, OpenCodeGoScenario } from '@omnicross/contracts/subscription-types';

/** Default cl100k_base token threshold for the `long_context` scenario. */
export const DEFAULT_OPENCODEGO_LONG_CONTEXT_THRESHOLD = 80_000;

/**
 * CURRENT-PLAN DISCIPLINE: every id below MUST be in the live OpenCode Go
 * model list (verified `GET https://opencode.ai/zen/go/v1/models`, 2026-12-10).
 * A stale id here is not cosmetic — the scenario router sends it whenever the
 * client model is an alias (`claude-…` / `gpt-…`) and the upstream answers
 * `400 Model … isn't included in OpenCode Go`, masking the real failure. The
 * previous table still named kimi-k2.6 / minimax-m2.5 / glm-5 / qwen3.6-plus,
 * all of which are no longer served.
 */
export const DEFAULT_OPENCODEGO_MODEL_MAP: Record<OpenCodeGoScenario, OpenCodeGoModelEntry> = {
  default: {
    modelId: 'deepseek-v4.1-flash',
    temperature: 0.7,
    maxTokens: 4096,
  },
  long_context: {
    modelId: 'minimax-m4',
    contextThreshold: DEFAULT_OPENCODEGO_LONG_CONTEXT_THRESHOLD,
  },
  think: {
    modelId: 'kimi-k3.1-pro',
  },
  complex: {
    // Complex tasks use the higher-capability GLM variant by default.
    // GLM-5.x was deprecated upstream across several generations; glm-5.4 is
    // the current Go-plan flagship (unlike opus-class models, it is included).
    modelId: 'glm-5.4',
  },
  fast: {
    modelId: 'glm-5.3-flash',
  },
  // AUTO-SELECTABLE (D3): the scenario router auto-selects `background` via the
  // keyword heuristics in `ScenarioRouter.resolveOpenCodeGoScenario` (NO
  // tool-blocker keyword AND ≥1 background keyword). It also remains reachable via
  // an explicit user `modelMap.background` key.
  background: {
    modelId: 'qwen3.8-flash',
    temperature: 0.5,
    maxTokens: 2048,
  },
};

// NO built-in fallback chain. Cross-model fallback inside ONE provider is an
// operator opt-in only (`OpenCodeGoTokenConfig.fallbacks` per scenario) — the
// product rule is that UNATTENDED failover belongs to the routing layer
// (key/upstream provider fallback), not to silent model escalation inside a
// provider: an explicit model choice must not be re-billed as a different,
// possibly far more expensive, model because one attempt failed. A provider
// without a user-configured `fallbacks` list answers the primary's error
// as-is. (The old table — kimi-k2.6 / minimax-m2.5 / glm-5 / qwen3.6-plus —
// also predated the plan's model refresh and made every escalation a
// guaranteed `400 … isn't included in OpenCode Go`.)
