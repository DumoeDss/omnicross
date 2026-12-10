/**
 * providerAdmin model-test URL normalization + failure detail.
 *
 * The per-model "test" probe used to POST the row's baseUrl VERBATIM for
 * chat/anthropic rows, so a base-shaped row (`…/zen/go/v1`) answered 405 with
 * an empty body — the dialog rendered "test failed" with nothing else. These
 * tests pin (a) the endpoint helpers and (b) `testProviderModel`'s actual
 * request URL + the non-empty failure message.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@omnicross/core/pipeline/upstreamFetch', () => ({ fetchUpstream: vi.fn() }));

import { fetchUpstream } from '@omnicross/core/pipeline/upstreamFetch';

import {
  anthropicMessagesUrlForRow,
  chatCompletionsUrlForRow,
  responsesUrlForRow,
  testProviderModel,
} from '../providerAdmin';

const fetchUpstreamMock = vi.mocked(fetchUpstream);

let tmpDir: string;
let configPath: string;

function writeConfig(providers: Array<Record<string, unknown>>): void {
  writeFileSync(configPath, JSON.stringify({ providers }, null, 2), 'utf8');
}

function jsonResponse(status: number, body: string, contentType = 'application/json'): Response {
  return new Response(body, { status, headers: { 'content-type': contentType } });
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'omnicross-provider-admin-'));
  configPath = join(tmpDir, 'config.json');
  fetchUpstreamMock.mockReset();
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('endpoint helpers from a row baseUrl', () => {
  it('chat: appends /chat/completions only when missing', () => {
    expect(chatCompletionsUrlForRow('https://opencode.ai/zen/go/v1')).toBe(
      'https://opencode.ai/zen/go/v1/chat/completions',
    );
    expect(chatCompletionsUrlForRow('https://api.deepseek.com/v1/chat/completions')).toBe(
      'https://api.deepseek.com/v1/chat/completions',
    );
  });

  it('anthropic: normalizes both the full endpoint and bare bases', () => {
    expect(anthropicMessagesUrlForRow('https://api.z.ai/api/anthropic')).toBe(
      'https://api.z.ai/api/anthropic/v1/messages',
    );
    expect(anthropicMessagesUrlForRow('https://api.example.com/v1')).toBe(
      'https://api.example.com/v1/messages',
    );
    expect(anthropicMessagesUrlForRow('https://api.example.com/v1/messages')).toBe(
      'https://api.example.com/v1/messages',
    );
  });

  it('responses: never doubles the /v1 prefix', () => {
    expect(responsesUrlForRow('https://api.example.com/v1')).toBe('https://api.example.com/v1/responses');
    expect(responsesUrlForRow('https://api.example.com/v1/responses')).toBe(
      'https://api.example.com/v1/responses',
    );
  });
});

describe('testProviderModel', () => {
  it('POSTs the CHAT endpoint for a base-shaped openai row', async () => {
    writeConfig([
      {
        id: 'opencodego-go',
        apiFormat: 'openai',
        baseUrl: 'https://opencode.ai/zen/go/v1',
        apiKey: 'oc_test',
        models: ['deepseek-v4.1-flash'],
      },
    ]);
    fetchUpstreamMock.mockResolvedValue(jsonResponse(200, '{"choices":[{"message":{"content":"OK"}}]}'));

    const result = await testProviderModel({ configPath }, 'opencodego-go', { model: 'deepseek-v4.1-flash' });

    expect(fetchUpstreamMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchUpstreamMock.mock.calls[0]!;
    expect(url).toBe('https://opencode.ai/zen/go/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect((result.body as { ok: boolean; sample?: string }).ok).toBe(true);
    expect((result.body as { sample?: string }).sample).toBe('OK');
  });

  it('POSTs the ANTHROPIC endpoint for a base-shaped anthropic row', async () => {
    writeConfig([
      {
        id: 'z-ai',
        apiFormat: 'anthropic',
        baseUrl: 'https://api.z.ai/api/anthropic',
        apiKey: 'zai_test',
        models: ['glm-5.4'],
      },
    ]);
    fetchUpstreamMock.mockResolvedValue(jsonResponse(200, '{"content":[{"text":"OK"}]}'));

    await testProviderModel({ configPath }, 'z-ai', { model: 'glm-5.4' });

    const [url, init] = fetchUpstreamMock.mock.calls[0]!;
    expect(url).toBe('https://api.z.ai/api/anthropic/v1/messages');
    expect((init.headers as Record<string, string>)['x-api-key']).toBe('zai_test');
  });

  it('an empty upstream body still yields an actionable message (status included)', async () => {
    writeConfig([
      {
        id: 'broken',
        apiFormat: 'openai',
        baseUrl: 'https://example.com/v1',
        apiKey: 'k',
        models: ['m'],
      },
    ]);
    fetchUpstreamMock.mockResolvedValue(jsonResponse(405, ''));

    const result = await testProviderModel({ configPath }, 'broken', { model: 'm' });
    const body = result.body as { ok: boolean; status?: number; message?: string };
    expect(body.ok).toBe(false);
    expect(body.status).toBe(405);
    expect(body.message).toBe('upstream returned HTTP 405 with an empty body');
  });
});
