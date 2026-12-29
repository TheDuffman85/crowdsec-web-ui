import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { AppController } from '../app';
import { attachCacheUpdateWebSocket } from '../cache-update-websocket';

const cleanups: Array<() => Promise<void>> = [];
const revision = '2026-10-29T10:00:00.000Z';
/** What `/api/config` answers an administrator of the test's two instances. */
const CONFIG_BODY = JSON.stringify({ instances: [{ id: 'alpha' }, { id: 'beta' }] });

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type CacheUpdateListener = (updatedAt: string, instanceIds: string[]) => void;
type ConfigChangeListener = (instanceIds: string[]) => void;

async function startServer(
  fetch = vi.fn<AppController['fetch']>().mockImplementation(async () => new Response(CONFIG_BODY)),
  listeners: CacheUpdateListener[] = [],
  configListeners: ConfigChangeListener[] = [],
) {
  const server = createServer((_request, response) => response.end('ok'));
  const sockets = new Set<Socket>();
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  const handler = attachCacheUpdateWebSocket(server, {
    config: { basePath: '', instances: [{ id: 'alpha' }, { id: 'beta' }] },
    fetch,
    getCacheLastUpdate: () => revision,
    subscribeCacheUpdates: (listener: CacheUpdateListener) => {
      listeners.push(listener);
      return () => {};
    },
    subscribeConfigChanges: (listener: ConfigChangeListener) => {
      configListeners.push(listener);
      return () => {};
    },
  } as unknown as AppController);
  cleanups.push(async () => {
    handler.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return { server, port, url: `ws://127.0.0.1:${port}/api/cache-updates` };
}

async function connectRaw(port: number) {
  const client = connect(port, '127.0.0.1');
  cleanups.push(async () => { client.destroy(); });
  await once(client, 'connect');
  client.write([
    'GET /api/cache-updates HTTP/1.1',
    `Host: 127.0.0.1:${port}`,
    'Upgrade: websocket',
    'Connection: Upgrade',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Sec-WebSocket-Version: 13',
    '\r\n',
  ].join('\r\n'));
  return client;
}

async function expectHealthyConnection(url: string) {
  const client = new WebSocket(url);
  try {
    const [message] = await once(client, 'message');
    expect(JSON.parse(message.toString())).toEqual({ type: 'ready', updated_at: revision });
    const closed = once(client, 'close');
    client.close();
    await closed;
  } finally {
    client.terminate();
  }
}

test.each([
  ['an unmasked frame', Buffer.from([0x81, 0x00])],
  ['invalid UTF-8', Buffer.from([0x81, 0x81, 0, 0, 0, 0, 0xff])],
])('closes only the offending WebSocket after receiving %s', async (_description, frame) => {
  const { port, url } = await startServer();
  const client = await connectRaw(port);
  const [response] = await once(client, 'data');
  expect(response.toString()).toContain('HTTP/1.1 101 Switching Protocols');

  const closed = once(client, 'close');
  client.write(frame);
  await closed;

  await expectHealthyConnection(url);
});

test.each([200, 401])('survives a TCP reset while authentication is pending and later returns %s', async (status) => {
  let resolveAuthentication!: (response: Response) => void;
  const authentication = new Promise<Response>((resolve) => { resolveAuthentication = resolve; });
  const fetch = vi.fn<AppController['fetch']>()
    .mockImplementation(async () => new Response(CONFIG_BODY))
    .mockImplementationOnce(() => authentication);
  const { server, port, url } = await startServer(fetch);
  const upgraded = new Promise<Socket>((resolve) => {
    server.once('upgrade', (_request, socket) => resolve(socket as Socket));
  });
  const client = await connectRaw(port);
  const socket = await upgraded;
  expect(fetch).toHaveBeenCalledTimes(1);

  // Do not use events.once(): its error listener would hide the regression.
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  client.resetAndDestroy();
  await closed;
  expect(socket.destroyed).toBe(true);

  resolveAuthentication(new Response(CONFIG_BODY, { status }));
  await setImmediate();
  await expectHealthyConnection(url);
});

async function openClient(url: string) {
  const client = new WebSocket(url);
  cleanups.push(async () => { client.terminate(); });
  const messages: unknown[] = [];
  client.on('message', (data) => messages.push(JSON.parse(data.toString())));
  await once(client, 'open');
  await vi.waitFor(() => expect(messages).toHaveLength(1));
  return messages;
}

test('sends cache updates and configuration changes only for the instances a connection may see', async () => {
  const listeners: CacheUpdateListener[] = [];
  const configListeners: ConfigChangeListener[] = [];
  const fetch = vi.fn<AppController['fetch']>().mockImplementation(async (request) => new Response(
    request.headers.get('cookie') === 'limited' ? JSON.stringify({ instances: [{ id: 'alpha' }] }) : CONFIG_BODY,
  ));
  const { url } = await startServer(fetch, listeners, configListeners);
  const admin = await openClient(url);
  const limitedClient = new WebSocket(url, { headers: { cookie: 'limited' } });
  cleanups.push(async () => { limitedClient.terminate(); });
  const limited: unknown[] = [];
  limitedClient.on('message', (data) => limited.push(JSON.parse(data.toString())));
  await once(limitedClient, 'open');
  await vi.waitFor(() => expect(limited).toHaveLength(1));

  for (const listener of listeners) {
    listener('t1', ['beta']);
    listener('t2', ['alpha', 'beta']);
    listener('t3', []);
  }
  for (const listener of configListeners) {
    listener(['beta']);
    listener(['alpha']);
  }

  await vi.waitFor(() => expect(admin).toHaveLength(6));
  await vi.waitFor(() => expect(limited).toHaveLength(4));
  expect(admin.slice(1)).toEqual([
    { type: 'cache-updated', updated_at: 't1', instance_ids: ['beta'] },
    { type: 'cache-updated', updated_at: 't2', instance_ids: ['alpha', 'beta'] },
    { type: 'cache-updated', updated_at: 't3', instance_ids: [] },
    { type: 'config-changed', instance_ids: ['beta'] },
    { type: 'config-changed', instance_ids: ['alpha'] },
  ]);
  expect(limited.slice(1)).toEqual([
    { type: 'cache-updated', updated_at: 't2', instance_ids: ['alpha'] },
    { type: 'cache-updated', updated_at: 't3', instance_ids: [] },
    { type: 'config-changed', instance_ids: ['alpha'] },
  ]);
});

test('refuses the upgrade when the configuration lists no instances', async () => {
  const fetch = vi.fn<AppController['fetch']>().mockImplementation(async () => new Response('{}'));
  const { url } = await startServer(fetch);
  const client = new WebSocket(url);
  // Closing a socket the server refused reports an error; it is the expected outcome here.
  client.on('error', () => {});
  cleanups.push(async () => { client.terminate(); });
  const [, response] = await once(client, 'unexpected-response');
  expect(response.statusCode).toBe(401);
});
