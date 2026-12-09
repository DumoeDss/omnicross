/**
 * OpenAIResponseTransformer — codex bookkeeping input items on the reduced chain.
 *
 * Two item shapes recorded by a codex desktop session were refused by the
 * reduced gate, so every later turn of that session 400'd on a translated
 * route (caught by `codexSessionAudit`, 342 + 31 occurrences):
 *
 *  1. A `function_call_output` with NO `call_id` — codex desktop injects
 *     Companion Page snapshots addressed by `name`/`namespace`; no call item
 *     precedes them. A chat `tool` message cannot exist without a
 *     `tool_call_id`, and the output is conversation content, so it rides as a
 *     user note instead of being dropped.
 *  2. `configuration_update` — the harness's marker that the reasoning effort
 *     changed mid-session; pure bookkeeping, must emit nothing.
 *
 * @module transformer/__tests__/OpenAIResponseTransformer.bookkeeping.test
 */

import { describe, expect, it } from 'vitest';

import { OpenAIResponseTransformer } from '../transformers/OpenAIResponseTransformer';
import type { TransformerContext } from '../types';

const SNAPSHOT_OUTPUT = 'Companion Page snapshot part 1 of 1:\n{"page_id":null,"document_view":null}';

/** Real rollout shape: addressed by `name`/`namespace`, no `call_id`, no call. */
function pageSnapshot(output: unknown = SNAPSHOT_OUTPUT): Record<string, unknown> {
  return {
    type: 'function_call_output',
    id: 'fco_01a1ef2a-e8a1-7b23-874b-32ae62c54b3c',
    name: 'codex_apps_selected_page_part_1_of_1',
    namespace: 'agent',
    output,
    internal_chat_message_metadata_passthrough: { turn_id: '01a1ef2a-690b', create_time: 1795013929.12 },
  };
}

async function decode(input: unknown[]): Promise<Array<Record<string, any>>> {
  const unified = (await new OpenAIResponseTransformer().transformRequestOut(
    { model: 'glm', stream: true, input },
    {} as TransformerContext
  )) as any;
  return unified.messages;
}

describe('OpenAIResponseTransformer — call_id-less tool results (Responses → unified)', () => {
  it('carries the output as a user note labelled with namespace and tool name', async () => {
    const messages = await decode([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look at this page' }] },
      pageSnapshot(),
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'summarize it' }] },
    ]);

    expect(messages).toEqual([
      { role: 'user', content: 'look at this page' },
      { role: 'user', content: `[Tool result: agent.codex_apps_selected_page_part_1_of_1]\n${SNAPSHOT_OUTPUT}` },
      { role: 'user', content: 'summarize it' },
    ]);
  });

  it('leaves the real call/output pair untouched and emits no tool message without an id', async () => {
    const messages = await decode([
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'exec', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'a.txt' },
      { ...pageSnapshot('{"page_id":null}'), name: 'codex_apps_open_page' },
    ]);

    expect(messages.map((message) => message.role)).toEqual(['assistant', 'tool', 'user']);
    expect(messages[1].tool_call_id).toBe('call_1');
    expect(messages[2]).toEqual({
      role: 'user',
      content: '[Tool result: agent.codex_apps_open_page]\n{"page_id":null}',
    });
    expect(messages.some((message) => message.role === 'tool' && message.tool_call_id === undefined)).toBe(false);
  });

  it('joins an array output under the label and falls back to a generic name', async () => {
    const [segmented, nameless] = await Promise.all([
      decode([pageSnapshot([
        { type: 'input_text', text: 'Wall time' },
        { type: 'input_text', text: '0:00.03' },
      ])]),
      decode([{ type: 'function_call_output', output: 'orphan' }]),
    ]);

    expect(segmented).toEqual([{
      role: 'user',
      content: '[Tool result: agent.codex_apps_selected_page_part_1_of_1]\nWall time\n0:00.03',
    }]);
    expect(nameless).toEqual([{ role: 'user', content: '[Tool result: unknown tool]\norphan' }]);
  });

  it('treats a custom tool result without a call_id the same way', async () => {
    const messages = await decode([
      { type: 'custom_tool_call_output', name: 'view_page', namespace: 'agent', output: 'page text' },
    ]);

    expect(messages).toEqual([{ role: 'user', content: '[Tool result: agent.view_page]\npage text' }]);
  });

  it('still drops the codex_tui thread-delivery receipt, which carries no content', async () => {
    const messages = await decode([
      { type: 'function_call_output', namespace: 'codex_tui', name: 'send_message_to_thread', output: 'delivered' },
    ]);

    expect(messages).toEqual([]);
  });
});

describe('OpenAIResponseTransformer — configuration_update items (Responses → unified)', () => {
  it('emits nothing for the harness effort marker and keeps the surrounding turns', async () => {
    const messages = await decode([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'before' }] },
      // Real rollout shape: recorded when the reasoning effort changed to xhigh.
      { type: 'configuration_update', reasoning: { effort: 'xhigh' } },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'after' }] },
    ]);

    expect(messages).toEqual([
      { role: 'user', content: 'before' },
      { role: 'user', content: 'after' },
    ]);
  });
});
