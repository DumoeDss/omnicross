import { describe, expect, it } from 'vitest';

import { executeProviderCall } from '../../../pipeline/executeProviderCall';
import type { LLMProvider, Transformer } from '../../../transformer';
import { TransformerChainExecutor } from '../../../transformer/TransformerChainExecutor';
import { AnthropicTransformer } from '../../../transformer/transformers/AnthropicTransformer';
import { GeminiTransformer } from '../../../transformer/transformers/GeminiTransformer';
import { OpenAIResponseTransformer } from '../../../transformer/transformers/OpenAIResponseTransformer';
import { OpenAITransformer } from '../../../transformer/transformers/OpenAITransformer';
import {
  resolveReducedResponsesCapabilities,
  validateReducedResponsesRequest,
} from '../responsesProfile';

interface ReducedTargetCase {
  readonly name: string;
  readonly transformer: Transformer;
  readonly responseBody: Record<string, unknown>;
  readonly findToolName: (body: Record<string, unknown>) => unknown;
}

const provider: LLMProvider = {
  name: 'reduced-target',
  baseUrl: 'https://example.test/v1/',
  apiKey: 'test-key',
  models: ['mapped-model'],
};

const request = {
  model: 'mapped-model',
  input: [
    {
      type: 'additional_tools',
      role: 'developer',
      tools: [{
        type: 'namespace',
        name: 'collaboration',
        tools: [{
          type: 'function',
          name: 'spawn_agent',
          description: 'Spawn an agent',
          parameters: { type: 'object', properties: { task: { type: 'string' } } },
        }],
      }],
    },
    { type: 'message', role: 'user', content: 'delegate' },
  ],
};

const targets: ReducedTargetCase[] = [
  {
    name: 'OpenAI Chat',
    transformer: new OpenAITransformer(),
    responseBody: {
      id: 'chatcmpl-openai',
      object: 'chat.completion',
      created: 1,
      model: 'mapped-model',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_openai',
            type: 'function',
            function: { name: 'collaboration__spawn_agent', arguments: '{"task":"x"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    },
    findToolName: (body) => (
      (body.tools as Array<{ function: { name: string } }>)[0]?.function.name
    ),
  },
  {
    name: 'Anthropic',
    transformer: new AnthropicTransformer(),
    responseBody: {
      id: 'msg_anthropic',
      type: 'message',
      role: 'assistant',
      model: 'mapped-model',
      content: [{
        type: 'tool_use',
        id: 'call_anthropic',
        name: 'collaboration__spawn_agent',
        input: { task: 'x' },
      }],
      stop_reason: 'tool_use',
      usage: { input_tokens: 1, output_tokens: 1 },
    },
    findToolName: (body) => (
      (body.tools as Array<{ name: string }>)[0]?.name
    ),
  },
  {
    name: 'Gemini',
    transformer: new GeminiTransformer(),
    responseBody: {
      responseId: 'resp_gemini',
      modelVersion: 'mapped-model',
      candidates: [{
        content: {
          role: 'model',
          parts: [{
            functionCall: { id: 'call_gemini', name: 'collaboration__spawn_agent', args: { task: 'x' } },
          }],
        },
        finishReason: 'STOP',
      }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
    },
    findToolName: (body) => (
      (body.tools as Array<{ functionDeclarations: Array<{ name: string }> }>)[0]
        ?.functionDeclarations[0]?.name
    ),
  },
];

/** Gate a request exactly as the ingress would for this target's chain. */
function validateReducedRequestsForTarget(
  body: Record<string, unknown>,
  transformer: Transformer,
): string[] {
  return validateReducedResponsesRequest(body, resolveReducedResponsesCapabilities({
    authMode: 'subscription',
    subscriptionTransformerNames: [transformer.name],
  }));
}

describe('reduced Responses target chains', () => {
  it.each(targets)('$name receives bare namespace tools and restores the namespace on output', async ({
    transformer,
    responseBody,
    findToolName,
  }) => {
    expect(validateReducedRequestsForTarget(request, transformer)).toEqual([]);
    let upstreamBody: Record<string, unknown> | undefined;

    const result = await executeProviderCall({
      executor: new TransformerChainExecutor(),
      request,
      provider,
      chain: { providerTransformers: [transformer], modelTransformers: [] },
      endpointTransformer: new OpenAIResponseTransformer(),
      resolveUrl: () => 'https://example.test/upstream',
      buildHeaders: () => ({}),
      fetchFn: async (_url, _headers, body) => {
        upstreamBody = body as Record<string, unknown>;
        return new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      runResponseChain: true,
      preserveEndpointRequestForResponseChain: true,
    });

    expect(upstreamBody).toBeDefined();
    expect(findToolName(upstreamBody!)).toBe('collaboration__spawn_agent');

    const response = await result.response.json() as {
      output: Array<Record<string, unknown>>;
    };
    expect(response.output).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'function_call',
        namespace: 'collaboration',
        name: 'spawn_agent',
      }),
    ]));
  });

  // The codex CLI puts tool_choice + parallel_tool_calls + the stateless
  // session hints on every request; the reduced gate must admit them and each
  // target wire must receive its representable equivalent.
  const codexRequest = {
    model: 'mapped-model',
    input: [
      { type: 'message', role: 'user', content: 'delegate' },
      { type: 'function_call', call_id: 'call_shell', name: 'shell', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_shell', output: [
        { type: 'input_text', text: 'exit code: 0' },
        { type: 'input_text', text: 'stdout: done' },
      ] },
    ],
    tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }],
    tool_choice: 'auto',
    parallel_tool_calls: false,
    top_p: 0.9,
    store: false,
    include: ['reasoning.encrypted_content'],
    prompt_cache_key: 'codex-session',
    // Stands in for whatever field the NEXT codex release adds: admitted by
    // the gate, audit-dropped, and physically unable to reach the upstream.
    future_field: true,
    stream: false,
  };

  const wireExpectations: Record<string, (body: Record<string, unknown>) => void> = {
    'OpenAI Chat': (body) => {
      expect(body.tool_choice).toBe('auto');
      expect(body.parallel_tool_calls).toBe(false);
      expect(body.top_p).toBe(0.9);
      const toolMessage = (body.messages as Array<Record<string, unknown>>).find((m) => m.role === 'tool');
      expect(toolMessage?.tool_call_id).toBe('call_shell');
      expect(toolMessage?.content).toBe('exit code: 0\nstdout: done');
    },
    Anthropic: (body) => {
      expect(body.tool_choice).toEqual({ type: 'auto', disable_parallel_tool_use: true });
      expect(body.top_p).toBe(0.9);
      expect('parallel_tool_calls' in body).toBe(false);
      const userTurn = (body.messages as Array<Record<string, unknown>>).find(
        (m) => m.role === 'user' && Array.isArray(m.content),
      );
      const toolResult = (userTurn?.content as Array<Record<string, unknown>>).find(
        (block) => block.type === 'tool_result',
      );
      expect(toolResult?.tool_use_id).toBe('call_shell');
      expect(toolResult?.content).toBe('exit code: 0\nstdout: done');
    },
    Gemini: (body) => {
      expect(body.toolConfig).toMatchObject({ functionCallingConfig: { mode: 'AUTO' } });
      expect((body.generationConfig as Record<string, unknown>).topP).toBe(0.9);
      expect('parallel_tool_calls' in body).toBe(false);
      const allParts = (body.contents as Array<{ parts: Array<Record<string, unknown>> }>).flatMap((c) => c.parts);
      const functionResponse = allParts.find((part) => 'functionResponse' in part)?.functionResponse as {
        name: string;
        response: { result: unknown };
      };
      expect(functionResponse?.name).toBe('shell');
      expect(functionResponse?.response.result).toBe('exit code: 0\nstdout: done');
    },
  };

  it.each(targets)('$name forwards codex tool_choice / parallel_tool_calls / drops session hints', async ({
    name,
    transformer,
    responseBody,
  }) => {
    expect(validateReducedRequestsForTarget(codexRequest, transformer)).toEqual(['future_field']);
    let upstreamBody: Record<string, unknown> | undefined;

    await executeProviderCall({
      executor: new TransformerChainExecutor(),
      request: codexRequest,
      provider,
      chain: { providerTransformers: [transformer], modelTransformers: [] },
      endpointTransformer: new OpenAIResponseTransformer(),
      resolveUrl: () => 'https://example.test/upstream',
      buildHeaders: () => ({}),
      fetchFn: async (_url, _headers, body) => {
        upstreamBody = body as Record<string, unknown>;
        return new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      runResponseChain: true,
      preserveEndpointRequestForResponseChain: true,
    });

    expect(upstreamBody).toBeDefined();
    wireExpectations[name]?.(upstreamBody!);
    expect(JSON.stringify(upstreamBody)).not.toContain('prompt_cache_key');
    expect(JSON.stringify(upstreamBody)).not.toContain('encrypted_content');
    expect(JSON.stringify(upstreamBody)).not.toContain('future_field');
  });

  it.each(targets)('$name preserves tool-result images', async ({
    name,
    transformer,
    responseBody,
  }) => {
    const imageRequest = {
      ...codexRequest,
      input: [
        { type: 'message', role: 'user', content: 'inspect the screenshot' },
        { type: 'function_call', call_id: 'call_image', name: 'view_image', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call_image', output: [
          { type: 'input_text', text: 'screenshot' },
          { type: 'input_image', image_url: 'data:image/png;base64,QUJD' },
        ] },
      ],
      tools: [{ type: 'function', name: 'view_image', parameters: { type: 'object' } }],
    };
    let upstreamBody: Record<string, unknown> | undefined;
    const pending = executeProviderCall({
      executor: new TransformerChainExecutor(),
      request: imageRequest,
      provider,
      chain: { providerTransformers: [transformer], modelTransformers: [] },
      endpointTransformer: new OpenAIResponseTransformer(),
      resolveUrl: () => 'https://example.test/upstream',
      buildHeaders: () => ({}),
      fetchFn: async (_url, _headers, body) => {
        upstreamBody = body as Record<string, unknown>;
        return new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    await pending;
    expect(upstreamBody).toBeDefined();
    if (name === 'OpenAI Chat') {
      // A chat tool message carries text only: the image rides the user turn
      // that follows the tool run instead of being refused.
      const messages = upstreamBody!.messages as Array<Record<string, unknown>>;
      const toolIndex = messages.findIndex((message) => message.role === 'tool');
      expect(toolIndex).toBeGreaterThan(0);
      expect(messages[toolIndex]).toMatchObject({ tool_call_id: 'call_image', content: 'screenshot' });
      expect(messages[toolIndex + 1]).toMatchObject({
        role: 'user',
        content: [
          { type: 'text', text: 'Image returned by tool call call_image:' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,QUJD' } },
        ],
      });
      return;
    }
    if (name === 'Anthropic') {
      const blocks = (upstreamBody!.messages as Array<{ content: unknown }>).flatMap(
        (message) => Array.isArray(message.content) ? message.content as Array<Record<string, unknown>> : [],
      );
      expect(blocks.find((block) => block.type === 'tool_result')).toMatchObject({
        tool_use_id: 'call_image',
        content: [
          { type: 'text', text: 'screenshot' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
        ],
      });
    } else {
      const parts = (upstreamBody!.contents as Array<{ parts: Array<Record<string, unknown>> }>)
        .flatMap((content) => content.parts);
      expect(parts.find((part) => 'functionResponse' in part)).toMatchObject({
        functionResponse: {
          id: 'call_image',
          name: 'view_image',
          response: { result: 'screenshot' },
          parts: [{ inlineData: { mimeType: 'image/png', data: 'QUJD' } }],
        },
      });
    }
  });

  // Structured output (codex TextControls' `text.format`): mapped onto the
  // wires with a counterpart; Anthropic-shaped targets refuse it loudly
  // before any upstream byte.
  const structuredRequest = {
    model: 'mapped-model',
    input: [{ type: 'message', role: 'user', content: 'emit json' }],
    tools: [{ type: 'function', name: 'shell', parameters: { type: 'object' } }],
    text: {
      verbosity: 'medium',
      format: {
        type: 'json_schema',
        name: 'plan',
        strict: true,
        schema: {
          type: 'object',
          properties: { step: { type: 'string', minLength: 1 } },
          required: ['step'],
          additionalProperties: false,
        },
      },
    },
    stream: false,
  };

  it.each(targets)('$name maps codex text.format onto its structured-output wire', async ({
    name,
    transformer,
    responseBody,
  }) => {
    if (name === 'Anthropic') {
      expect(() => validateReducedRequestsForTarget(structuredRequest, transformer)).toThrow(
        expect.objectContaining({ code: 'unsupported_capability' }),
      );
      return;
    }
    expect(validateReducedRequestsForTarget(structuredRequest, transformer)).toEqual([]);
    let upstreamBody: Record<string, unknown> | undefined;

    await executeProviderCall({
      executor: new TransformerChainExecutor(),
      request: structuredRequest,
      provider,
      chain: { providerTransformers: [transformer], modelTransformers: [] },
      endpointTransformer: new OpenAIResponseTransformer(),
      resolveUrl: () => 'https://example.test/upstream',
      buildHeaders: () => ({}),
      fetchFn: async (_url, _headers, body) => {
        upstreamBody = body as Record<string, unknown>;
        return new Response(JSON.stringify(responseBody), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
      runResponseChain: true,
      preserveEndpointRequestForResponseChain: true,
    });

    expect(upstreamBody).toBeDefined();
    if (name === 'OpenAI Chat') {
      expect(upstreamBody!.response_format).toEqual({
        type: 'json_schema',
        json_schema: {
          name: 'plan',
          strict: true,
          schema: structuredRequest.text.format.schema,
        },
      });
    } else {
      const generationConfig = upstreamBody!.generationConfig as Record<string, unknown>;
      expect(generationConfig.responseMimeType).toBe('application/json');
      expect(generationConfig.responseJsonSchema).toEqual(structuredRequest.text.format.schema);
    }
    // verbosity is a dropped knob — only the format maps.
    expect(JSON.stringify(upstreamBody)).not.toContain('verbosity');
  });
});
