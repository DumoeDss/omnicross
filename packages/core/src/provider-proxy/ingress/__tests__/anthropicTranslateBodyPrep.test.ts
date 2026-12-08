/**
 * Unit tests for the translate-path content pre-pass
 * (`claude-api-transform-fidelity`, design D3): what the built-in messages
 * handler rewrites before the decoder runs, and what it refuses with a typed
 * error instead of letting the decoder fail the request as a gateway error.
 *
 * The rewrites pinned here are the ones Claude Code produces on a long-lived
 * session: a `tool_result` carrying a PDF, and a `system` turn inside
 * `messages` that declares a tool change with non-text blocks.
 *
 * @module provider-proxy/ingress/__tests__/anthropicTranslateBodyPrep.test
 */

import { deflateSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { transformAnthropicRequestToUnified } from '../../../transformer/transformers/AnthropicConversion';
import {
  DocumentNotSupportedError,
  prepareAnthropicTranslateBody,
  UnsupportedContentBlockError,
} from '../anthropicTranslateBodyPrep';

function pdfWithText(text: string): string {
  const bytes = deflateSync(Buffer.from(`BT /F1 12 Tf (${text}) Tj ET`, 'latin1'));
  return Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj << /Length ${bytes.length} >>\nstream\n`, 'latin1'),
    bytes,
    Buffer.from('\nendstream\nendobj\ntrailer\n', 'latin1'),
  ]).toString('base64');
}

const document = (title: string, text = 'Deployment notes'): Record<string, unknown> => ({
  type: 'document',
  title,
  source: { type: 'base64', media_type: 'application/pdf', data: pdfWithText(text) },
});

describe('prepareAnthropicTranslateBody', () => {
  it('extracts a document nested in a tool_result exactly like a top-level one', async () => {
    const body = {
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'see both' },
            document('top.pdf'),
            {
              type: 'tool_result',
              tool_use_id: 'toolu_read',
              content: [{ type: 'text', text: 'attached' }, document('nested.pdf', 'Release steps')],
            },
          ],
        },
        // A result given as a plain string is left alone.
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_cat', content: 'plain' }] },
      ],
    };

    expect(await prepareAnthropicTranslateBody(body)).toBe(body);
    const blocks = (body.messages[0]!.content as Array<Record<string, unknown>>);
    expect(blocks[1]).toEqual({ type: 'text', text: '[document: top.pdf]\nDeployment notes' });
    expect(blocks[2]!.content).toEqual([
      { type: 'text', text: 'attached' },
      { type: 'text', text: '[document: nested.pdf]\nRelease steps' },
    ]);
    expect((body.messages[1]!.content as Array<Record<string, unknown>>)[0]).toEqual({
      type: 'tool_result',
      tool_use_id: 'toolu_cat',
      content: 'plain',
    });
  });

  it('reports an unreadable nested document with the same typed error as a top-level one', async () => {
    const body = {
      messages: [{
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_read',
          content: [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'not-a-pdf' } }],
        }],
      }],
    };
    await expect(prepareAnthropicTranslateBody(body)).rejects.toBeInstanceOf(DocumentNotSupportedError);
  });

  it('refuses a nested block with no cross-wire representation by type', async () => {
    const body = {
      messages: [{
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: 'toolu_fetch',
          content: [{ type: 'search_result', source: { url: 'https://example.test' }, title: 'hit', content: [] }],
        }],
      }],
    };
    await expect(prepareAnthropicTranslateBody(body)).rejects.toMatchObject({
      name: 'UnsupportedContentBlockError',
      blockType: 'search_result',
      code: 'unsupported_content_block',
    });
  });

  it('refuses other non-text system blocks by type, in the top-level system and in-message turns alike', async () => {
    const inMessages = await prepareAnthropicTranslateBody({
      system: [{ type: 'text', text: 'You are terse.' }],
      messages: [
        { role: 'system', content: [{ type: 'image', source: { type: 'url', url: 'x' } }] },
        { role: 'user', content: 'hi' },
      ],
    }).catch((error: unknown) => error);
    expect(inMessages).toBeInstanceOf(UnsupportedContentBlockError);
    expect((inMessages as UnsupportedContentBlockError).blockType).toBe('image');

    const untyped = await prepareAnthropicTranslateBody({
      system: [{ type: 'text', text: 'You are terse.' }, { text: 'no type' }],
      messages: [{ role: 'user', content: 'hi' }],
    }).catch((error: unknown) => error);
    expect(untyped).toBeInstanceOf(UnsupportedContentBlockError);
    expect((untyped as UnsupportedContentBlockError).blockType).toBe('untyped');
  });

  describe('mid-conversation tool changes', () => {
    const tool = (name: string): Record<string, unknown> => ({
      name,
      description: `${name} tool`,
      input_schema: { type: 'object', properties: {} },
    });
    const removal = (name: string): Record<string, unknown> => ({
      type: 'tool_removal', tool: { type: 'tool_reference', name },
    });
    const addition = (
      name: string,
      definition?: Record<string, unknown>,
    ): Record<string, unknown> => ({
      type: 'tool_addition',
      tool: definition ? { type: 'tool_definition', definition } : { type: 'tool_reference', name },
    });

    it('folds them into the tool list the conversation ends on and leaves notes in place', async () => {
      const body = {
        tools: [tool('Read'), { ...tool('Search'), defer_loading: true }],
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'You are terse.' }] },
          { role: 'user', content: 'hi' },
          {
            role: 'system',
            content: [
              { type: 'text', text: 'reminder: cwd changed' },
              removal('Read'),
              addition('Search'),
              addition('Paint', tool('Paint')),
              // A reference to a definition the request never declared.
              addition('NeverDeclared'),
            ],
          },
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
          { role: 'system', content: [removal('Search')] },
        ],
      };

      await prepareAnthropicTranslateBody(body);

      expect(body.tools).toEqual([tool('Paint')]);
      expect((body.messages[2]!.content as unknown[])).toEqual([
        { type: 'text', text: 'reminder: cwd changed' },
        { type: 'text', text: '[Tool removed: Read]' },
        { type: 'text', text: '[Tool added: Search]' },
        { type: 'text', text: '[Tool added: Paint]' },
      ]);
      expect(body.messages[4]!.content).toEqual([{ type: 'text', text: '[Tool removed: Search]' }]);
      // The decoder, strict as ever, now accepts the turn.
      const unified = transformAnthropicRequestToUnified(body);
      expect(unified.tools?.map((entry) => entry.function.name)).toEqual(['Paint']);
      expect(unified.messages[2]?.content).toEqual(body.messages[2]!.content);
    });

    it('brings a removed tool back when a later turn adds it by reference', async () => {
      const body = {
        tools: [tool('Read'), tool('Search')],
        messages: [
          { role: 'system', content: [removal('Search')] },
          { role: 'system', content: [addition('Search')] },
        ],
      };
      await prepareAnthropicTranslateBody(body);
      expect(body.tools).toEqual([tool('Read'), tool('Search')]);
    });

    it('leaves `tools` untouched when no turn declares a change', async () => {
      const tools = [tool('Read')];
      const body = { tools, messages: [{ role: 'system', content: [{ type: 'text', text: 'hi' }] }] };
      await prepareAnthropicTranslateBody(body);
      expect(body.tools).toBe(tools);
    });

    it('drops a turn left empty once its changes are folded', async () => {
      const body = {
        tools: [tool('Read')],
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'system', content: [removal('NeverDeclared'), addition('NeverDeclared')] },
          { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        ],
      };
      await prepareAnthropicTranslateBody(body);
      expect(body.messages).toEqual([
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      ]);
      expect(body.tools).toEqual([tool('Read')]);
    });
  });

  it('leaves text-only system prompts and bodies without block arrays untouched', async () => {
    const body = {
      system: 'plain string prompt',
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'in-message', cache_control: { type: 'ephemeral' } }] },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      ],
    };
    const snapshot = JSON.stringify(body);
    expect(await prepareAnthropicTranslateBody(body)).toBe(body);
    expect(JSON.stringify(body)).toBe(snapshot);
  });
});
