/**
 * admin-upstream-match-order.test.ts — the gateway-wide `upstreamMatchOrder`
 * setting end to end: `PUT /admin/api/server` persists it, live reapplication
 * after unrelated writes keeps it, and a key bound to SEVERAL upstreams is
 * routed by it on real traffic.
 *
 * Two providers share one mock upstream and are told apart by credential:
 * `alpha` is first in the key's list and only has a `*` row; `beta` comes
 * second and names `exact-model` exactly.
 *
 * @module daemon/__tests__/admin-upstream-match-order
 */

import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadServerConfig } from '@omnicross/core/outbound-api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { assembledGatewayBindings } from '../admin/upstreamRoutingAdmin';
import { buildDaemon, type Daemon, resetDaemonSingletonsForTests } from '../bootstrap';
import { loadConfig } from '../config';

const CANNED_COMPLETION = {
  id: 'chatcmpl-mock',
  object: 'chat.completion',
  created: 1,
  model: 'mock-model',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content: 'pong' },
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
};

interface MockUpstream {
  server: HttpServer;
  port: number;
  /** The credential of the provider the last request was sent as. */
  lastAuth: string | undefined;
  lastModel: string | undefined;
}

function startMockUpstream(): Promise<MockUpstream> {
  const state: MockUpstream = {
    server: undefined as unknown as HttpServer,
    port: 0,
    lastAuth: undefined,
    lastModel: undefined,
  };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      state.lastAuth = req.headers.authorization;
      try {
        state.lastModel = (JSON.parse(body) as { model?: string }).model;
      } catch {
        state.lastModel = undefined;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(CANNED_COMPLETION));
    });
  });
  state.server = server;
  return new Promise((resolve) => {
    server.listen(
      0,
      '127.0.0.1',
      () => {
        state.port = (server.address() as AddressInfo).port;
        resolve(state);
      },
    );
  });
}

function stopServer(server: HttpServer): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

let tmpDir: string;
let upstream: MockUpstream;
let daemon: Daemon;
let gatewayBase: string;
let adminBase: string;

async function adminFetch(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; text: string; json: any }> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${adminBase}${path}`, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json };
}

async function gatewayChat(key: string, model: string): Promise<number> {
  const res = await fetch(`${gatewayBase}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }] }),
  });
  await res.text();
  return res.status;
}

/** Which upstream served the last request, and under which model id. */
function servedBy(): { provider: 'alpha' | 'beta' | 'other'; model: string | undefined } {
  const auth = upstream.lastAuth ?? '';
  return {
    provider: auth.includes('sk-beta') ? 'beta' : auth.includes('sk-alpha') ? 'alpha' : 'other',
    model: upstream.lastModel,
  };
}

beforeEach(async () => {
  resetDaemonSingletonsForTests();
  upstream = await startMockUpstream();
  tmpDir = mkdtempSync(join(tmpdir(), 'omnicross-upstream-match-order-'));

  const configPath = join(tmpDir, 'config.json');
  const providerBase = `http://127.0.0.1:${upstream.port}/v1`;
  writeFileSync(
    configPath,
    JSON.stringify(
      {
        providers: [
          { id: 'alpha', apiFormat: 'openai', baseUrl: providerBase, apiKey: 'sk-alpha', models: ['alpha-default'] },
          { id: 'beta', apiFormat: 'openai', baseUrl: providerBase, apiKey: 'sk-beta', models: ['beta-exact', 'beta-default'] },
        ],
        server: { enabled: true, networkBinding: false, port: 0 },
      },
      null,
      2,
    ),
    'utf8',
  );

  const config = loadConfig(configPath);
  daemon = buildDaemon(config, {
    configPath,
    keysPath: join(tmpDir, 'keys.json'),
    tokensPath: join(tmpDir, 'tokens.json'),
    masterKeyFilePath: join(tmpDir, 'master.key'),
  });
  await daemon.llmConfig.ready();
  await daemon.providerProxy.start();

  // Mirror commands/start: boot applies the DERIVED aggregate plus the live
  // per-request routing knobs.
  const serverConfig = await loadServerConfig(daemon.settingsStore);
  await daemon.outboundApiServer.applyConfig({
    enabled: true,
    networkBinding: serverConfig.networkBinding,
    endpoints: serverConfig.endpoints,
    bindings: await assembledGatewayBindings(daemon, serverConfig),
    upstreamMatchOrder: serverConfig.upstreamMatchOrder,
    port: serverConfig.port,
  });
  await daemon.adminServer.start();

  gatewayBase = daemon.outboundApiServer.getStatus().loopbackUrl as string;
  adminBase = daemon.adminServer.getStatus().url as string;
});

afterEach(async () => {
  resetDaemonSingletonsForTests();
  await daemon.adminServer.stop();
  await daemon.outboundApiServer.stop();
  await daemon.providerProxy.stop();
  daemon.apiKeyPool.dispose();
  await stopServer(upstream.server);
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

interface CreatedKey {
  id: string;
  plaintextOnce: string;
}

/** A key bound to [alpha, beta]; `beta` names `exact-model` exactly. */
async function createTwoUpstreamKey(): Promise<CreatedKey> {
  const betaTable = await adminFetch('PUT', '/admin/api/upstreams/beta/mappings', {
    mappings: [{ source: 'exact-model', target: 'beta-exact' }, { source: '*', target: 'beta-default' }],
  });
  expect(betaTable.status).toBe(200);

  const created = await adminFetch('POST', '/admin/api/keys', { name: 'match-order' });
  expect(created.status).toBe(201);
  const key = created.json as CreatedKey;
  const bound = await adminFetch('POST', `/admin/api/keys/${key.id}/upstream-binding`, {
    binding: {
      mode: 'explicit',
      targets: [{ kind: 'provider', providerId: 'alpha' }, { kind: 'provider', providerId: 'beta' }],
    },
  });
  expect(bound.status).toBe(200);
  return key;
}

async function storedMatchOrder(): Promise<unknown> {
  const read = await adminFetch('GET', '/admin/api/server');
  expect(read.status).toBe(200);
  return (read.json as { server: { upstreamMatchOrder?: unknown } }).server.upstreamMatchOrder;
}

describe('upstreamMatchOrder (gateway setting + routing e2e)', () => {
  it('defaults to exact-first: the upstream naming the model wins, ties keep the list order', async () => {
    const key = await createTwoUpstreamKey();
    expect(await storedMatchOrder()).toBe('exact-first');

    expect(await gatewayChat(key.plaintextOnce, 'exact-model')).toBe(200);
    expect(servedBy()).toEqual({ provider: 'beta', model: 'beta-exact' });

    // Nothing names it: both `*` rows tie and the first-listed upstream serves.
    expect(await gatewayChat(key.plaintextOnce, 'other-model')).toBe(200);
    expect(servedBy()).toEqual({ provider: 'alpha', model: 'alpha-default' });
  });

  it('upstream-order restores list-order routing, survives unrelated writes, and the GET echoes it', async () => {
    const key = await createTwoUpstreamKey();
    const put = await adminFetch('PUT', '/admin/api/server', { upstreamMatchOrder: 'upstream-order' });
    expect(put.status).toBe(200);
    expect(await storedMatchOrder()).toBe('upstream-order');

    expect(await gatewayChat(key.plaintextOnce, 'exact-model')).toBe(200);
    expect(servedBy()).toEqual({ provider: 'alpha', model: 'alpha-default' });

    // Unrelated settings writes and a re-save of the key's binding re-apply the
    // live config and must carry the setting through each time.
    expect((await adminFetch('PUT', '/admin/api/server', { defaultKeyUpstreamBinding: 'all' })).status).toBe(200);
    expect((await adminFetch('POST', `/admin/api/keys/${key.id}/upstream-binding`, {
      binding: {
        mode: 'explicit',
        targets: [{ kind: 'provider', providerId: 'alpha' }, { kind: 'provider', providerId: 'beta' }],
      },
    })).status).toBe(200);
    expect(await storedMatchOrder()).toBe('upstream-order');
    expect(await gatewayChat(key.plaintextOnce, 'exact-model')).toBe(200);
    expect(servedBy()).toEqual({ provider: 'alpha', model: 'alpha-default' });
  });

  it('switching back takes effect on the next request without a restart', async () => {
    const key = await createTwoUpstreamKey();
    await adminFetch('PUT', '/admin/api/server', { upstreamMatchOrder: 'upstream-order' });
    expect(await gatewayChat(key.plaintextOnce, 'exact-model')).toBe(200);
    expect(servedBy().provider).toBe('alpha');

    expect((await adminFetch('PUT', '/admin/api/server', { upstreamMatchOrder: 'exact-first' })).status).toBe(200);
    expect(await gatewayChat(key.plaintextOnce, 'exact-model')).toBe(200);
    expect(servedBy().provider).toBe('beta');
  });

  it('an unknown value is not a setting: it reads back as the default', async () => {
    const put = await adminFetch('PUT', '/admin/api/server', { upstreamMatchOrder: 'provider-order' });
    expect(put.status).toBe(200);
    expect(await storedMatchOrder()).toBe('exact-first');
  });
});
