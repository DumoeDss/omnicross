/**
 * anthropicTranslateContent — content only the Anthropic wire can spell, on
 * TRANSLATE routes (`claude-api-transform-fidelity`).
 *
 * Claude Code's Read hands the model an image as an `image` block INSIDE a
 * `tool_result`, and a PDF as a `document` block there. The OpenAI-chat tool
 * message carries text only, so the image rides the user turn after the tool
 * run; the pre-pass (`prepareAnthropicTranslateBody`) extracts the document
 * before the decoder runs. Neither is ever a one-off failure: the block stays
 * in the conversation the client replays on every later turn, so a refusal
 * fails each retry and each new prompt the same way.
 *
 * The same pre-pass folds Claude Code's mid-conversation tool changes — a
 * `system` turn inside `messages` carrying `tool_addition` / `tool_removal`
 * blocks — into the tool list the conversation ends on, and carries a
 * `ToolSearch` round trip (`tool_reference` blocks) with every tool declared
 * up front, under a system-prompt note saying the schemas are loaded.
 *
 * Driven at the chain level (no sockets): Anthropic body → pre-pass →
 * endpoint decoder → OpenAI-chat encoder, with the fetch seam capturing the
 * upstream wire body.
 *
 * @module provider-proxy/__tests__/anthropicTranslateContent.test
 */

import { deflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { executeProviderCall } from '../../pipeline/executeProviderCall';
import type { LLMProvider } from '../../transformer/types';
import { TransformerChainExecutor } from '../../transformer/TransformerChainExecutor';
import { AnthropicTransformer } from '../../transformer/transformers/AnthropicTransformer';
import { OpenAITransformer } from '../../transformer/transformers/OpenAITransformer';
import { prepareAnthropicTranslateBody, TOOL_SEARCH_NOTE } from '../ingress/anthropicTranslateBodyPrep';

const provider: LLMProvider = {
  name: 'chat-upstream',
  baseUrl: 'https://example.test/v1/',
  apiKey: 'test-key',
  models: ['mapped-model'],
};

const completion = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  created: 1,
  model: 'mapped-model',
  choices: [{
    index: 0,
    message: { role: 'assistant', content: 'a red square' },
    finish_reason: 'stop',
  }],
};

const image = {
  type: 'image',
  source: { type: 'base64', media_type: 'image/png', data: 'QUJD' },
};
const imageUrl = { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' }, media_type: 'image/png' };
const tool = (name: string): Record<string, unknown> => ({
  name,
  description: `${name} tool`,
  input_schema: { type: 'object', properties: {} },
});
const readCall = {
  role: 'assistant',
  content: [{ type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: 'shot.png' } }],
};

/** A Claude Code turn after Read answered: the tool call, then its result. */
function readTurn(...content: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return [
    readCall,
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_read', content }] },
  ];
}

function pdfWithText(text: string): string {
  const bytes = deflateSync(Buffer.from(`BT /F1 12 Tf (${text}) Tj ET`, 'latin1'));
  return Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj << /Length ${bytes.length} >>\nstream\n`, 'latin1'),
    bytes,
    Buffer.from('\nendstream\nendobj\ntrailer\n', 'latin1'),
  ]).toString('base64');
}

/** The built-in messages handler's translate branch, up to the upstream call. */
async function send(
  body: Record<string, unknown>,
  target: LLMProvider = provider,
): Promise<{ wire: Record<string, unknown>; client: Response }> {
  await prepareAnthropicTranslateBody(body);
  let wire: Record<string, unknown> | undefined;
  const { response } = await executeProviderCall({
    executor: new TransformerChainExecutor(),
    request: body,
    provider: target,
    chain: { providerTransformers: [new OpenAITransformer()], modelTransformers: [] },
    endpointTransformer: new AnthropicTransformer(),
    resolveUrl: () => 'https://example.test/v1/chat/completions',
    buildHeaders: () => ({}),
    fetchFn: async (_url, _headers, upstreamBody) => {
      wire = upstreamBody as Record<string, unknown>;
      return new Response(JSON.stringify(completion), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
    runResponseChain: true,
    preserveEndpointRequestForResponseChain: true,
  });
  return { wire: wire!, client: response };
}

async function translate(
  messages: Array<Record<string, unknown>>,
  target: LLMProvider = provider,
): Promise<{ wire: Record<string, unknown>; client: Response }> {
  return send({ model: 'mapped-model', max_tokens: 256, system: 'You are terse.', messages }, target);
}

describe('tool-result media on translate routes', () => {
  it('Read(image): the image rides the user turn after the tool run', async () => {
    const { wire, client } = await translate([
      { role: 'user', content: 'what is in shot.png?' },
      ...readTurn(image),
    ]);

    const messages = wire.messages as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'user']);
    expect(messages[1]?.content).toBe('what is in shot.png?');
    expect(messages[2]?.tool_calls).toEqual([{
      id: 'toolu_read',
      type: 'function',
      function: { name: 'Read', arguments: '{"file_path":"shot.png"}' },
    }]);
    expect(messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'toolu_read',
      content: '[image output: attached in the following user message]',
    });
    expect(messages[4]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Image returned by tool call toolu_read:' }, imageUrl],
    });

    // The client sees an ordinary assistant reply, not a gateway error.
    expect(client.status).toBe(200);
    expect(await client.json()).toMatchObject({
      type: 'message',
      content: [{ type: 'text', text: 'a red square' }],
    });
  });

  it('a result carrying text and the image keeps its text in the tool message', async () => {
    const { wire } = await translate([
      ...readTurn({ type: 'text', text: 'shot.png (128x128)' }, image),
    ]);
    const messages = wire.messages as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.role)).toEqual(['system', 'assistant', 'tool', 'user']);
    expect(messages[2]).toMatchObject({ role: 'tool', content: 'shot.png (128x128)' });
    expect(messages[3]).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'Image returned by tool call toolu_read:' }, imageUrl],
    });
  });

  it('the next prompt replays the relocated image in place, between the same turns', async () => {
    const { wire } = await translate([
      { role: 'user', content: 'what is in shot.png?' },
      ...readTurn(image),
      { role: 'assistant', content: [{ type: 'text', text: 'a red square' }] },
      { role: 'user', content: 'and the corners?' },
    ]);
    const messages = wire.messages as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.role)).toEqual([
      'system', 'user', 'assistant', 'tool', 'user', 'assistant', 'user',
    ]);
    expect(messages[4]).toMatchObject({ role: 'user' });
    expect((messages[4]?.content as unknown[]).at(-1)).toEqual(imageUrl);
    expect(messages[5]?.content).toBe('a red square');
    expect(messages[6]?.content).toBe('and the corners?');
  });

  it('a model flagged without image input gets a placeholder and no image on the wire', async () => {
    const textOnly: LLMProvider = {
      ...provider,
      modelConfigs: [{ id: 'mapped-model', name: 'mapped-model', enabled: true, vision: false }],
    };
    const { wire, client } = await translate([...readTurn({ type: 'text', text: 'shot.png' }, image)], textOnly);

    const messages = wire.messages as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.role)).toEqual(['system', 'assistant', 'tool']);
    expect(messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'toolu_read',
      content: 'shot.png\n[image omitted: the target model does not support image input]',
    });
    expect(JSON.stringify(wire)).not.toContain('QUJD');
    expect(client.status).toBe(200);
  });

  it('Read(PDF): a document nested in the tool result is extracted like a top-level one', async () => {
    const { wire, client } = await translate([
      ...readTurn({
        type: 'document',
        title: 'spec.pdf',
        source: { type: 'base64', media_type: 'application/pdf', data: pdfWithText('Deployment notes') },
      }),
    ]);

    const messages = wire.messages as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.role)).toEqual(['system', 'assistant', 'tool']);
    expect(messages[2]).toEqual({
      role: 'tool',
      tool_call_id: 'toolu_read',
      content: '[document: spec.pdf]\nDeployment notes',
    });
    expect(JSON.stringify(wire)).not.toContain('ZERU');
    expect(client.status).toBe(200);
  });
});

describe('mid-conversation tool changes on translate routes', () => {
  it('declare the tool list the conversation ends on, with a note where the change happened', async () => {
    const { wire, client } = await send({
      model: 'mapped-model',
      max_tokens: 256,
      system: 'You are terse.',
      tools: [tool('Read'), tool('OldSearch')],
      messages: [
        { role: 'user', content: 'list the notes' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_search', name: 'OldSearch', input: {} }],
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_search', content: 'none' }] },
        {
          role: 'system',
          content: [
            { type: 'tool_removal', tool: { type: 'tool_reference', name: 'OldSearch' } },
            { type: 'tool_addition', tool: { type: 'tool_definition', definition: tool('Paint') } },
          ],
        },
      ],
    });

    const declared = (wire.tools as Array<{ function: { name: string } }>)
      .map((entry) => entry.function.name);
    expect(declared).toEqual(['Read', 'Paint']);
    const messages = wire.messages as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.role)).toEqual([
      'system', 'user', 'assistant', 'tool', 'system',
    ]);
    expect(messages[4]).toEqual({
      role: 'system',
      content: [
        { type: 'text', text: '[Tool removed: OldSearch]' },
        { type: 'text', text: '[Tool added: Paint]' },
      ],
    });
    expect(client.status).toBe(200);
  });
});

describe('tool search on translate routes', () => {
  it("runs Claude Code's ToolSearch round trip with every tool declared up front", async () => {
    const { wire, client } = await send({
      model: 'mapped-model',
      max_tokens: 256,
      system: 'You are terse.',
      tools: [tool('Read'), { ...tool('mcp__github__search'), defer_loading: true }, tool('ToolSearch')],
      messages: [
        { role: 'user', content: 'search my github issues' },
        {
          role: 'assistant',
          content: [{
            type: 'tool_use',
            id: 'toolu_search',
            name: 'ToolSearch',
            input: { query: 'select:mcp__github__search' },
          }],
        },
        {
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_search',
            content: [{ type: 'tool_reference', tool_name: 'mcp__github__search' }],
          }],
        },
        {
          role: 'system',
          content: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'mcp__github__search' } }],
        },
      ],
    });

    const declared = (wire.tools as Array<{ function: { name: string } }>)
      .map((entry) => entry.function.name);
    expect(declared).toEqual(['Read', 'mcp__github__search', 'ToolSearch']);
    const messages = wire.messages as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.role)).toEqual(['system', 'user', 'assistant', 'tool', 'system']);
    // The client's prompt says the schemas are not loaded; the route says otherwise.
    expect(messages[0]).toEqual({
      role: 'system',
      content: `You are terse.\n\n${TOOL_SEARCH_NOTE}`,
    });
    expect(messages[3]).toEqual({
      role: 'tool',
      tool_call_id: 'toolu_search',
      content: '[Tool loaded: mcp__github__search]',
    });
    // A lone text block goes out as a plain string.
    expect(messages[4]).toEqual({
      role: 'system',
      content: '[Tool added: mcp__github__search]',
    });
    expect(JSON.stringify(wire)).not.toContain('defer_loading');
    expect(client.status).toBe(200);
  });
});
