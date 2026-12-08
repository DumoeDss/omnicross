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
  TOOL_SEARCH_NOTE,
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
      // The decoder, strict as ever, now accepts the turn. No deferred tool
      // survives the fold, so the request gets no "nothing is deferred" note.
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

  describe('tool search', () => {
    const tool = (name: string): Record<string, unknown> => ({
      name,
      description: `${name} tool`,
      input_schema: { type: 'object', properties: {} },
    });
    const hi = [{ role: 'user', content: 'hi' }];
    const serverSearch = { type: 'tool_search_tool_regex_20251119', name: 'tool_search_tool_regex' };

    it('turns the references a ToolSearch result carries into text notes', async () => {
      const tools = [{ ...tool('mcp__github__search'), defer_loading: true }, tool('ToolSearch')];
      const body = {
        tools,
        messages: [{
          role: 'user',
          content: [{
            type: 'tool_result',
            tool_use_id: 'toolu_search',
            content: [
              { type: 'text', text: 'loaded 2 tools' },
              { type: 'tool_reference', tool_name: 'mcp__github__search' },
              { type: 'tool_reference', tool_name: 'mcp__github__issues' },
            ],
          }],
        }],
      };

      await prepareAnthropicTranslateBody(body);

      expect(body.messages[0]!.content).toEqual([{
        type: 'tool_result',
        tool_use_id: 'toolu_search',
        content: [
          { type: 'text', text: 'loaded 2 tools' },
          { type: 'text', text: '[Tool loaded: mcp__github__search]' },
          { type: 'text', text: '[Tool loaded: mcp__github__issues]' },
        ],
      }]);
      // Nothing deferred means nothing to rewrite in the tool list itself.
      expect(body.tools).toBe(tools);
    });

    it('drops the server-side search tool, and only a tool_choice forcing it', async () => {
      const forcedByName = await prepareAnthropicTranslateBody({
        tools: [tool('Read'), serverSearch],
        tool_choice: { type: 'tool', name: 'tool_search_tool_regex' },
        messages: hi,
      });
      expect(forcedByName.tools).toEqual([tool('Read')]);
      expect(forcedByName).not.toHaveProperty('tool_choice');

      const forcedByType = await prepareAnthropicTranslateBody({
        tools: [tool('Read'), serverSearch],
        tool_choice: { type: 'tool_search_tool_bm25_20251119' },
        messages: hi,
      });
      expect(forcedByType).not.toHaveProperty('tool_choice');

      const forcedElsewhere = await prepareAnthropicTranslateBody({
        tools: [tool('Read'), serverSearch],
        tool_choice: { type: 'tool', name: 'Read' },
        messages: hi,
      });
      expect(forcedElsewhere.tool_choice).toEqual({ type: 'tool', name: 'Read' });
    });

    it('keeps only the outcome of a server-side search replayed in assistant history', async () => {
      const webSearch = [
        { type: 'server_tool_use', id: 'srvtoolu_2', name: 'web_search', input: { query: 'x' } },
        { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_2', content: [] },
      ];
      const body = {
        messages: [{
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: '', signature: 'sig' },
            { type: 'server_tool_use', id: 'srvtoolu_1', name: 'tool_search_tool_regex', input: { pattern: 'github' } },
            {
              type: 'tool_search_tool_result',
              tool_use_id: 'srvtoolu_1',
              content: [{ type: 'tool_reference', tool_name: 'mcp__github__search' }],
            },
            ...webSearch,
          ],
        }],
      };

      await prepareAnthropicTranslateBody(body);

      // The search itself never ran on this wire; web search has its own path.
      expect(body.messages[0]!.content).toEqual([
        { type: 'thinking', thinking: '', signature: 'sig' },
        { type: 'text', text: '[Tool search loaded: mcp__github__search]' },
        ...webSearch,
      ]);
    });
  });

  describe('the note that nothing is deferred', () => {
    const tool = (name: string): Record<string, unknown> => ({
      name,
      description: `${name} tool`,
      input_schema: { type: 'object', properties: {} },
    });
    const hi = [{ role: 'user', content: 'hi' }];
    const deferred = [{ ...tool('mcp__github__search'), defer_loading: true }];

    it('lands once at the end of the system prompt when tools arrive deferred', async () => {
      const asBlocks = { system: [{ type: 'text', text: 'You are terse.' }], tools: deferred, messages: hi };
      await prepareAnthropicTranslateBody(asBlocks);
      expect(asBlocks.system).toEqual([
        { type: 'text', text: 'You are terse.' },
        { type: 'text', text: TOOL_SEARCH_NOTE },
      ]);

      const asString = { system: 'You are terse.', tools: deferred, messages: hi };
      await prepareAnthropicTranslateBody(asString);
      expect(asString.system).toBe(`You are terse.\n\n${TOOL_SEARCH_NOTE}`);

      const without = { tools: deferred, messages: hi };
      await prepareAnthropicTranslateBody(without);
      expect(without.system).toBe(TOOL_SEARCH_NOTE);
    });

    it('lands for a ToolSearch tool on its own, and not for plain requests', async () => {
      const searched = { system: 'You are terse.', tools: [tool('Read'), tool('ToolSearch')], messages: hi };
      await prepareAnthropicTranslateBody(searched);
      expect(searched.system).toBe(`You are terse.\n\n${TOOL_SEARCH_NOTE}`);

      const plain = { system: 'You are terse.', tools: [tool('Read')], messages: hi };
      await prepareAnthropicTranslateBody(plain);
      expect(plain.system).toBe('You are terse.');
    });

    it('is not appended twice when the same body is prepared again', async () => {
      const body = { system: [{ type: 'text', text: 'You are terse.' }], tools: deferred, messages: hi };
      await prepareAnthropicTranslateBody(body);
      const once = JSON.stringify(body);
      await prepareAnthropicTranslateBody(body);
      expect(JSON.stringify(body)).toBe(once);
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
