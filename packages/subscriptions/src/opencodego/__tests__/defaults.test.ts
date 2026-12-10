/**
 * Defaults tests for the built-in OpenCodeGo scenario model map.
 *
 * CURRENT-PLAN DISCIPLINE: every built-in id must be a model the live Go plan
 * serves. The previous table (kimi-k2.6 / minimax-m2.5 / glm-5 / qwen3.6-plus)
 * predates the plan's model refresh and made the scenario router send dead ids
 * (`400 Model … isn't included in OpenCode Go`).
 *
 * There is NO built-in fallback chain: model fallback is operator opt-in via
 * `OpenCodeGoTokenConfig.fallbacks` (see FallbackChain.test cases below).
 */

import { describe, expect, it } from 'vitest';

import { DEFAULT_OPENCODEGO_MODEL_MAP } from '../defaults';
import { nextFallbackEntry } from '../FallbackChain';

describe('DEFAULT_OPENCODEGO_MODEL_MAP', () => {
  it('maps complex to the current Go-plan GLM flagship (glm-5.4)', () => {
    expect(DEFAULT_OPENCODEGO_MODEL_MAP.complex.modelId).toBe('glm-5.4');
  });

  it('maps background to qwen3.8-flash with the configured temperature/maxTokens', () => {
    const bg = DEFAULT_OPENCODEGO_MODEL_MAP.background;
    expect(bg.modelId).toBe('qwen3.8-flash');
    expect(bg.temperature).toBe(0.5);
    expect(bg.maxTokens).toBe(2048);
  });

  it('keeps the expected primary model defaults', () => {
    expect(DEFAULT_OPENCODEGO_MODEL_MAP.default.modelId).toBe('deepseek-v4.1-flash');
    expect(DEFAULT_OPENCODEGO_MODEL_MAP.long_context.modelId).toBe('minimax-m4');
    expect(DEFAULT_OPENCODEGO_MODEL_MAP.think.modelId).toBe('kimi-k3.1-pro');
    expect(DEFAULT_OPENCODEGO_MODEL_MAP.fast.modelId).toBe('glm-5.3-flash');
  });

  it('never names a stale pre-refresh id anywhere in the built-in map', () => {
    const stale = ['kimi-k2.6', 'kimi-k2.7-code', 'minimax-m2.5', 'minimax-m2.7', 'glm-5', 'glm-5.2', 'qwen3.5-plus', 'qwen3.6-plus', 'mimo-v2-pro', 'deepseek-flash', 'deepseek-v4-flash'];
    const all = Object.values(DEFAULT_OPENCODEGO_MODEL_MAP).map((entry) => entry.modelId);
    expect(all.filter((id) => stale.includes(id))).toEqual([]);
  });
});

describe('nextFallbackEntry — model fallback is OPT-IN ONLY', () => {
  it('returns null with no configured fallbacks (no built-in chain)', () => {
    expect(nextFallbackEntry('default', [], undefined)).toBeNull();
    expect(nextFallbackEntry('background', [], { authMethod: 'manual', status: 'configured' })).toBeNull();
  });

  it('walks ONLY the operator-configured per-scenario list', () => {
    const config = {
      authMethod: 'manual' as const,
      status: 'configured' as const,
      fallbacks: { background: [{ modelId: 'qwen3.8-flash' }, { modelId: 'deepseek-v4.1-flash' }] },
    };
    expect(nextFallbackEntry('background', [], config)?.modelId).toBe('qwen3.8-flash');
    expect(nextFallbackEntry('background', ['qwen3.8-flash'], config)?.modelId).toBe('deepseek-v4.1-flash');
    expect(nextFallbackEntry('background', ['qwen3.8-flash', 'deepseek-v4.1-flash'], config)).toBeNull();
    // A scenario without a configured list stays null even when another one has one.
    expect(nextFallbackEntry('default', [], config)).toBeNull();
  });
});
