import { describe, expect, it } from 'vitest';

import {
  classifyResponsesProfile,
  resolveReducedResponsesCapabilities,
  validateReducedResponsesRequest,
} from '../responsesProfile';

const chatCapabilities = resolveReducedResponsesCapabilities({
  authMode: 'subscription',
  subscriptionTransformerNames: ['openai'],
});
const anthropicCapabilities = resolveReducedResponsesCapabilities({
  authMode: 'subscription',
  subscriptionTransformerNames: ['anthropic'],
});
const responsesCapabilities = resolveReducedResponsesCapabilities({
  authMode: 'subscription',
  subscriptionTransformerNames: ['openai-response'],
});

describe('classifyResponsesProfile', () => {
  it('classifies only explicitly declared BYO Responses providers as native', () => {
    expect(classifyResponsesProfile({ authMode: 'byo', providerApiFormat: 'openai-response' })).toBe('native');
    for (const providerApiFormat of ['openai', 'anthropic', 'google', 'azure-openai'] as const) {
      expect(classifyResponsesProfile({ authMode: 'byo', providerApiFormat })).toBe('reduced');
    }
  });

  it('classifies the declared Codex subscription Responses profile as native', () => {
    expect(classifyResponsesProfile({
      authMode: 'subscription',
      subscriptionProviderId: 'codex',
      subscriptionTransformerNames: ['metrics-hook', 'openai-response'],
      upstreamUrl: 'https://chatgpt.com/backend-api/codex/responses?feature=1',
    })).toBe('native');
  });

  it('does not infer native support from matching transformer arrays', () => {
    expect(classifyResponsesProfile({
      authMode: 'subscription',
      subscriptionProviderId: 'opencodego',
      subscriptionTransformerNames: ['openai-response'],
      upstreamUrl: 'https://example.test/v1/responses',
    })).toBe('reduced');
    expect(classifyResponsesProfile({
      authMode: 'subscription',
      subscriptionProviderId: 'codex',
      subscriptionTransformerNames: ['openai-response'],
      upstreamUrl: 'https://example.test/v1/chat/completions',
    })).toBe('reduced');
  });

  it('derives reasoning-summary fidelity from declarative target metadata', () => {
    for (const providerApiFormat of ['openai', 'anthropic', 'google', 'azure-openai'] as const) {
      expect(resolveReducedResponsesCapabilities({
        authMode: 'byo',
        providerApiFormat,
      }).reasoningSummary).toBe(false);
    }
    for (const transformerName of ['openai', 'anthropic', 'gemini'] as const) {
      expect(resolveReducedResponsesCapabilities({
        authMode: 'subscription',
        subscriptionTransformerNames: [transformerName],
      }).reasoningSummary).toBe(false);
    }
    expect(responsesCapabilities.reasoningSummary).toBe(true);
    expect(resolveReducedResponsesCapabilities({
      authMode: 'subscription',
      subscriptionTransformerNames: [],
    }).reasoningSummary).toBe(true);
  });
});

describe('validateReducedResponsesRequest', () => {
  it('accepts the tested text, reasoning, function, and custom-tool subset', () => {
    expect(() => validateReducedResponsesRequest({
      model: 'client-model',
      instructions: 'Be precise',
      stream: true,
      max_output_tokens: 512,
      temperature: 0.2,
      reasoning: { effort: 'high', summary: 'concise' },
      tools: [
        { type: 'function', name: 'lookup', description: 'Look up', parameters: { type: 'object' } },
        { type: 'custom', name: 'exec', description: 'Run free-form input' },
      ],
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
        {
          type: 'function_call', call_id: 'call_1', name: 'lookup',
          namespace: 'collaboration', arguments: '{}',
        },
        { type: 'function_call_output', call_id: 'call_1', output: 'done' },
        { type: 'custom_tool_call', call_id: 'call_2', name: 'exec', input: 'pwd' },
        { type: 'custom_tool_call_output', call_id: 'call_2', output: [{ type: 'input_text', text: 'ok' }] },
        { type: 'additional_tools', role: 'developer', tools: [
          { type: 'function', name: 'send', parameters: { type: 'object' } },
          { type: 'custom', name: 'shell' },
          { type: 'namespace', name: 'collaboration', tools: [
            { type: 'function', name: 'spawn_agent', parameters: { type: 'object' } },
          ] },
        ] },
      ],
    }, responsesCapabilities)).not.toThrow();
  });

  it('rejects reasoning summary when the declared target cannot preserve it', () => {
    expect(() => validateReducedResponsesRequest({
      input: 'think',
      reasoning: { effort: 'high', summary: 'detailed' },
    }, chatCapabilities)).toThrow(expect.objectContaining({
      code: 'unsupported_capability',
      message: expect.stringContaining('$.reasoning.summary'),
    }));
  });

  it('accepts the codex CLI request surface over reduced targets', () => {
    expect(validateReducedResponsesRequest({
      model: 'glm-4.7',
      instructions: 'Be precise',
      input: [{ type: 'message', role: 'user', content: 'hello' }],
      tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      top_p: 0.9,
      // 'auto' is best-effort: a summary-less target answers without summaries.
      reasoning: { effort: 'high', summary: 'auto' },
      store: false,
      stream: true,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: 'codex-session',
      truncation: 'auto',
      text: { verbosity: 'medium' },
    }, chatCapabilities)).toEqual([]);
  });

  it('admits unknown top-level fields and returns their names for the audit', () => {
    // A codex/CLI update adding a request field must degrade to an ignored
    // knob (audit-dropped downstream), not a hard 400.
    expect(validateReducedResponsesRequest({
      input: 'x',
      future_field: true,
      another_new_knob: 'value',
    }, chatCapabilities)).toEqual(['future_field', 'another_new_knob']);
  });

  it('admits unknown reasoning sub-fields (knob container) with audit names', () => {
    // codex started sending `reasoning.context` in the wild — same tier as an
    // unknown top-level knob, NOT a structural rejection.
    expect(validateReducedResponsesRequest({
      input: 'x',
      reasoning: { effort: 'high', context: { compress: true } },
    }, chatCapabilities)).toEqual(['reasoning.context']);
  });

  it('admits replayed assistant output parts with annotations/logprobs bookkeeping', () => {
    // Real rollout shape (951 occurrences in the 2026-10-17 audit): codex
    // records annotations+logprobs on EVERY assistant output_text part. They
    // are the ORIGINAL provider's citation/logprob metadata — the transformer
    // reads only .text — so a resumed session must not 400 on them.
    expect(validateReducedResponsesRequest({
      input: [{ type: 'message', role: 'assistant', status: 'completed', content: [
        { type: 'output_text', text: 'answer', annotations: [], logprobs: [] },
      ] }],
    }, chatCapabilities)).toEqual([
      '$.input[0].status',
      '$.input[0].content[0].annotations',
      '$.input[0].content[0].logprobs',
    ]);
  });

  it('admits a final_answer message with empty content (no text streamed)', () => {
    // Real rollout shape (44 occurrences): a commentary/final_answer message
    // whose content is []. Carries nothing; the transformer drops a
    // contentless message anyway.
    expect(validateReducedResponsesRequest({
      input: [
        { type: 'message', role: 'user', content: 'hi' },
        { type: 'message', role: 'assistant', phase: 'final_answer', content: [] },
      ],
    }, chatCapabilities)).toEqual([
      '$.input[1].phase',
      '$.input[1].content[]',
    ]);
  });

  it('admits replayed web_search_call history items with a named audit line', () => {
    // Real rollout shape (13 occurrences): a native turn's hosted-search call
    // replayed as history. The reduced target has no server-side search
    // state; the transformer skips the item (no role → nothing emitted), so
    // admission degrades to a lost-capability audit line, not a 400.
    expect(validateReducedResponsesRequest({
      input: [
        { type: 'web_search_call', id: 'ws_1', status: 'completed', action: { type: 'search', query: 'q' } },
        { type: 'message', role: 'user', content: 'summarize' },
      ],
    }, chatCapabilities)).toEqual([
      '$.input[0](web_search_call)',
    ]);
  });

  it('admits local thread-delivery receipts with a named audit line', () => {
    const receipt = { type: 'function_call_output', id: 'fco_local', namespace: 'codex_tui',
      name: 'send_message_to_thread', output: 'delivered' };
    expect(validateReducedResponsesRequest({ input: [receipt] }, chatCapabilities))
      .toEqual(['$.input[0](codex_tui.send_message_to_thread)']);
  });

  it('admits client-side tool results addressed by name instead of call_id', () => {
    // Real rollout shape (342 occurrences): codex desktop injects Companion
    // Page snapshots as a `function_call_output` carrying `name`/`namespace`
    // and NO `call_id` — there is no call to answer. The output is
    // conversation content, which the transformer carries as a user note.
    const snapshot = { type: 'function_call_output', id: 'fco_01a1ef2a', namespace: 'agent',
      name: 'codex_apps_selected_page_part_1_of_1', output: 'Companion Page snapshot part 1 of 1:\n{}',
      internal_chat_message_metadata_passthrough: { turn_id: 't1', create_time: 1 } };
    for (const capabilities of [chatCapabilities, anthropicCapabilities, responsesCapabilities]) {
      expect(validateReducedResponsesRequest({ input: [snapshot] }, capabilities)).toEqual([
        '$.input[0].id',
        '$.input[0].internal_chat_message_metadata_passthrough',
      ]);
    }
    // Nothing addresses a nameless result, and the content fields stay typed.
    const { name: _name, ...nameless } = snapshot;
    for (const [item, detail] of [
      [nameless, '$.input[0].name must be a string'],
      [{ ...snapshot, call_id: null }, '$.input[0].call_id must be a string'],
      [{ ...snapshot, namespace: 7 }, '$.input[0].namespace must be a string'],
      [{ ...snapshot, output: {} }, '$.input[0].output must be text or a non-empty array of text parts'],
    ] as const) {
      expect(() => validateReducedResponsesRequest({ input: [item] }, chatCapabilities)).toThrow(detail);
    }
  });

  it('admits harness configuration_update markers as droppable bookkeeping', () => {
    // Real rollout shape (31 occurrences): recorded when the reasoning effort
    // changes mid-session. The transformer skips it, so nothing reaches the
    // upstream; admission costs a named audit line, not a 400.
    expect(validateReducedResponsesRequest({
      input: [
        { type: 'configuration_update', reasoning: { effort: 'xhigh' } },
        { type: 'message', role: 'user', content: 'hi' },
      ],
    }, chatCapabilities)).toEqual(['$.input[0].reasoning']);
    expect(validateReducedResponsesRequest({
      input: [{ type: 'configuration_update' }],
    }, responsesCapabilities)).toEqual([]);
  });

  it('admits the full codex Responses-Lite item surface (bookkeeping = droppable)', () => {
    // Everything codex 0.155.x puts on items when use_responses_lite is on:
    // deterministic dedup ids on prefix items, status/phase bookkeeping,
    // passthrough metadata blocks, reasoning history, encrypted duplicates.
    // All metadata-tier: admitted, dropped by name, never a 400.
    expect(validateReducedResponsesRequest({
      model: 'glm-4.7',
      instructions: '',
      input: [
        {
          type: 'additional_tools',
          id: 'at_dedup_1',
          role: 'developer',
          tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' }, strict: true }],
        },
        {
          type: 'message',
          id: 'msg_dedup_1',
          role: 'user',
          content: 'build it',
          status: 'completed',
          phase: 'commentary',
        },
        {
          type: 'reasoning',
          id: 'rs_dedup_1',
          summary: [{ type: 'summary_text', text: 'thinking' }],
          encrypted_content: 'ENCRYPTED_SENTINEL',
        },
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'shell',
          arguments: '{"cmd":"ls"}',
          encrypted_function_args: ['ENCRYPTED_ARGS_SENTINEL'],
        },
        {
          type: 'function_call_output',
          id: 'fco_1',
          call_id: 'call_1',
          output: 'ok',
          status: 'completed',
        },
      ],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      reasoning: { effort: 'high', summary: 'auto', context: 'all_turns' },
      store: false,
      stream: true,
      include: ['reasoning.encrypted_content'],
      prompt_cache_key: 'codex-session',
      text: { verbosity: 'medium' },
    }, chatCapabilities)).toEqual([
      'reasoning.context',
      '$.input[0].id',
      '$.input[0].tools[0].strict',
      '$.input[1].id',
      '$.input[1].status',
      '$.input[1].phase',
      '$.input[2].id',
      '$.input[2].summary',
      '$.input[2].encrypted_content',
      '$.input[3].id',
      '$.input[3].encrypted_function_args',
      '$.input[4].id',
      '$.input[4].status',
    ]);
  });

  it('maps text.format where the target wire has a structured-output counterpart', () => {
    expect(validateReducedResponsesRequest({
      input: 'x',
      text: {
        verbosity: 'medium',
        format: { type: 'json_schema', name: 'plan', strict: true, schema: { type: 'object' } },
      },
    }, chatCapabilities)).toEqual([]);
  });

  it('refuses text.format on wires with no structured-output counterpart', () => {
    // Anthropic-shaped wires have no response_format: silently answering free
    // text where the caller parses JSON corrupts the caller — fail loudly.
    for (const format of [{ type: 'json_object' }, { type: 'json_schema', schema: { type: 'object' } }]) {
      expect(() => validateReducedResponsesRequest({
        input: 'x',
        text: { format },
      }, anthropicCapabilities)).toThrow(expect.objectContaining({
        code: 'unsupported_capability',
        message: expect.stringContaining('$.text.format.type'),
      }));
    }
    // The plain "text" format is a no-op and stays admissible everywhere.
    expect(validateReducedResponsesRequest({
      input: 'x',
      text: { format: { type: 'text' } },
    }, anthropicCapabilities)).toEqual([]);
  });

  it('accepts the function and allowed_tools tool_choice forms', () => {
    expect(() => validateReducedResponsesRequest({
      input: 'x',
      tool_choice: { type: 'function', name: 'shell' },
    }, chatCapabilities)).not.toThrow();
    expect(() => validateReducedResponsesRequest({
      input: 'x',
      tool_choice: {
        type: 'allowed_tools',
        mode: 'required',
        tools: [{ type: 'function', name: 'shell' }],
      },
    }, chatCapabilities)).not.toThrow();
  });

  // Bookkeeping remains droppable; executable tool contracts do not.
  it('relays inline input_image parts (message content and tool outputs)', () => {
    // codex's view_image results / pasted screenshots ride as input_image
    // parts; every reduced target has a vision shape, so they are relayed.
    expect(validateReducedResponsesRequest({
      input: [
        { type: 'message', role: 'user', content: [
          { type: 'input_text', text: 'what is this' },
          { type: 'input_image', image_url: 'data:image/png;base64,QUJD', detail: 'high' },
        ] },
        { type: 'function_call', call_id: 'call_1', name: 'view_image', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_1', output: [
          { type: 'input_text', text: 'screenshot' },
          { type: 'input_image', image_url: 'data:image/png;base64,REVG' },
        ] },
      ],
    }, chatCapabilities)).toEqual([]);
  });

  it('admits inline input_audio parts (degraded by the decoder, not a 400)', () => {
    // codex's script runner turns printed audio data URLs into `input_audio`
    // output parts. No reduced wire can carry audio, so the gate admits the
    // inline shape and the decode leaves an explicit omission note.
    expect(validateReducedResponsesRequest({
      input: [
        { type: 'message', role: 'user', content: [
          { type: 'input_audio', audio_url: 'data:audio/wav;base64,QUJD' },
        ] },
        { type: 'custom_tool_call', call_id: 'call_1', name: 'exec', input: 'python -c ...' },
        { type: 'custom_tool_call_output', call_id: 'call_1', output: [
          { type: 'input_text', text: 'Script completed' },
          { type: 'input_audio', audio_url: 'data:audio/wav;base64,REVG' },
        ] },
      ],
    }, chatCapabilities)).toEqual([]);
  });

  const rejected: Array<[string, Record<string, unknown>, string]> = [
    ['state reference', { input: 'x', previous_response_id: 'resp_secret' }, '$.previous_response_id'],
    ['background', { input: 'x', background: true }, '$.background'],
    ['stateful store', { input: 'x', store: true }, '$.store'],
    ['top_p type', { input: 'x', top_p: '0.9' }, '$.top_p'],
    ['tool choice mode', { input: 'x', tool_choice: 'sometimes' }, '$.tool_choice'],
    ['hosted tool choice', { input: 'x', tool_choice: { type: 'web_search' } }, '$.tool_choice.type'],
    ['allowed_tools mode', { input: 'x', tool_choice: { type: 'allowed_tools', mode: 'sometimes', tools: [{ type: 'function', name: 'f' }] } }, '$.tool_choice.mode'],
    ['allowed_tools hosted entry', { input: 'x', tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'web_search' }] } }, '$.tool_choice.tools[0].type'],
    ['parallel_tool_calls type', { input: 'x', parallel_tool_calls: 'no' }, '$.parallel_tool_calls'],
    ['include type', { input: 'x', include: [7] }, '$.include'],
    ['truncation value', { input: 'x', truncation: 'aggressive' }, '$.truncation'],
    ['text format type', { input: 'x', text: { format: { type: 'yaml' } } }, '$.text.format.type'],
    ['text format schema shape', { input: 'x', text: { format: { type: 'json_schema', schema: 'oops' } } }, '$.text.format.schema'],
    // Single hosted tool = NOTHING executable remains -> loud 400 at the
    // array level (a coding agent with no hands must not fail silently).
    ['hosted-only tools', { input: 'x', tools: [{ type: 'web_search_preview' }] }, '$.tools'],
    ['image file reference', { input: [{ role: 'user', content: [{ type: 'input_image', file_id: 'file_secret' }] }] }, '$.input[0].content[0].file_id'],
    ['audio reference', { input: [{ role: 'user', content: [{ type: 'input_audio', audio_url: '' }] }] }, '$.input[0].content[0].audio_url'],
    ['audio file field', { input: [{ role: 'user', content: [{ type: 'input_audio', file_id: 'file_secret' }] }] }, '$.input[0].content[0].file_id'],
    ['file part', { input: [{ role: 'user', content: [{ type: 'input_file', file_id: 'file_secret' }] }] }, '$.input[0].content[0].type'],
    ['hosted call item', { input: [{ type: 'local_shell_call', call_id: 'call_1', action: {} }] }, '$.input[0].type'],
    ['unknown item type', { input: [{ type: 'future_item', role: 'user', content: 'x' }] }, '$.input[0].type'],
    ['bad reasoning shape', { input: 'x', reasoning: { effort: 7 } }, '$.reasoning.effort'],
    ['invalid function namespace', { input: [{ type: 'function_call', call_id: 'call_1', name: 'f', arguments: '{}', namespace: 7 }] }, '$.input[0].namespace'],
    ['invalid custom namespace', { input: [{ type: 'custom_tool_call', call_id: 'call_1', name: 'f', input: 'raw', namespace: 7 }] }, '$.input[0].namespace'],
    ['missing call id', { input: [{ type: 'function_call', name: 'f', arguments: '{}' }] }, '$.input[0].call_id'],
    // Top-level namespace (dropped by the gate) + nothing else executable.
    ['top-level namespace declaration', { input: 'x', tools: [{ type: 'namespace', name: 'ns', tools: [] }] }, '$.tools'],
  ];

  it.each(['web_search', 'view_image', 'brand_new_hosted_tool'])(
    'rejects native tool %s even alongside executable functions', (type) => {
      expect(() => validateReducedResponsesRequest({
        input: 'x',
        tools: [{ type: 'function', name: 'shell' }, { type }],
      }, chatCapabilities)).toThrow(expect.objectContaining({
        code: 'unsupported_capability', status: 400,
        message: expect.stringContaining('$.tools[1].type'),
      }));
    },
  );


  it('a tools array of ONLY hosted declarations fails loudly with the honest reason', () => {
    expect(() => validateReducedResponsesRequest({
      input: 'x',
      tools: [{ type: 'local_shell' }, { type: 'web_search' }],
    }, chatCapabilities)).toThrow(expect.objectContaining({
      name: 'OpenAIOperationError',
      code: 'unsupported_capability',
      status: 400,
      message: expect.stringContaining('$.tools[0].type'),
    }));
  });

  it.each(rejected)('rejects %s with a safe structured path', (_name, body, path) => {
    expect(() => validateReducedResponsesRequest(body, chatCapabilities)).toThrow(expect.objectContaining({
      name: 'OpenAIOperationError',
      code: 'unsupported_capability',
      status: 400,
      retryable: false,
      message: expect.stringContaining(path),
    }));
  });
});
