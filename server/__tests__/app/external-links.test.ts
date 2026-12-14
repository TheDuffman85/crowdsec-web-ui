import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../../app';
import { createRuntimeConfig } from '../../config';
import { CrowdsecDatabase } from '../../database';
import { createDisabledIpGeolocator } from '../../ip-geolocation';
import type { ExternalLink } from '../../../shared/external-links';
import { createAuthSessionCookie } from './harness';

type Role = 'admin' | 'operator' | 'read-only' | 'scoped';

const API = 'http://localhost/api/external-links';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function fakeClient() {
  const status = { isConnected: true, lastCheck: null, lastError: null, offline_since: null };
  return {
    hasAuthConfig: () => true,
    hasToken: () => true,
    login: vi.fn(async () => true),
    updateStatus: vi.fn(),
    getStatus: () => ({ ...status }),
    heartbeat: vi.fn(async () => {}),
    sendUsageMetrics: vi.fn(async () => {}),
    fetchAlerts: vi.fn(async (): Promise<unknown[]> => []),
    fetchAllowlists: vi.fn(async (): Promise<unknown[]> => []),
  };
}

/** Two instances, alpha and beta, and one account per role; "scoped" is a read-only account limited to alpha. */
function start(env: Record<string, string> = { AUTH_ENABLED: 'true' }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-links-test-'));
  const config = createRuntimeConfig({
    DB_DIR: dir,
    CROWDSEC_USER: 'watcher',
    CROWDSEC_PASSWORD: 'secret',
    CROWDSEC_REFRESH_INTERVAL: '1h',
    ...env,
  }, { defaultConfigFile: path.join(dir, 'config.yaml') });
  const base = config.instances[0];
  config.instances = [
    { ...base, id: 'alpha', name: 'Customer A', lapiUrl: 'http://alpha:8080' },
    { ...base, id: 'beta', name: 'Customer B', lapiUrl: 'http://beta:8080' },
  ];
  const database = new CrowdsecDatabase({ dataDir: dir });
  const controller = createApp({
    config,
    ipGeolocator: createDisabledIpGeolocator(),
    database,
    lapiClients: new Map([['alpha', fakeClient() as never], ['beta', fakeClient() as never]]),
    startBackgroundTasks: false,
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
  });
  cleanups.push(() => {
    controller.stopBackgroundTasks();
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const cookies = {} as Record<Role, string>;
  for (const role of ['admin', 'operator', 'read-only', 'scoped'] as const) {
    const dbRole = role === 'scoped' ? 'read-only' : role;
    const userId = database.createAuthUser({
      username: role,
      passwordHash: 'hash',
      role: dbRole,
      authProvider: 'password',
      instanceScope: role === 'scoped' ? ['alpha'] : null,
    });
    cookies[role] = createAuthSessionCookie(database, { userId, username: role, role: dbRole, authMethod: 'password' });
  }
  return { controller, database, cookies };
}

async function call(
  controller: ReturnType<typeof start>['controller'],
  urlPath: string,
  options: { method?: string; cookie?: string; body?: unknown } = {},
) {
  return await controller.fetch(new Request(`${API}${urlPath}`, {
    method: options.method ?? 'GET',
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  }));
}

const grafana = {
  name: 'Grafana',
  url: 'https://grafana.example.com/d/crowdsec?var-ip={{ip}}&from={{from_ms}}&to={{to_ms}}',
  description: 'Logs around the alert',
  applies_to: 'alerts',
  time_padding_minutes: 30,
  instance_ids: null,
};

describe('external links', () => {
  test('lets administrators create, update, reorder, and delete links', async () => {
    const { controller, cookies } = start();
    const created = await call(controller, '', { method: 'POST', cookie: cookies.admin, body: grafana });
    expect(created.status).toBe(201);
    const first = await created.json() as ExternalLink;
    expect(first).toMatchObject({ ...grafana, id: expect.any(String) });

    const second = await (await call(controller, '', {
      method: 'POST',
      cookie: cookies.admin,
      body: { name: 'AbuseIPDB', url: 'https://www.abuseipdb.com/check/{{ip}}', instance_ids: ['beta'] },
    })).json() as ExternalLink;
    expect(second).toMatchObject({ description: null, applies_to: 'all', time_padding_minutes: 15, instance_ids: ['beta'] });

    let listed = await (await call(controller, '', { cookie: cookies.admin })).json() as { links: ExternalLink[] };
    expect(listed.links.map((link) => link.id)).toEqual([first.id, second.id]);

    const updated = await call(controller, `/${first.id}`, { method: 'PUT', cookie: cookies.admin, body: { ...grafana, name: 'Grafana logs', applies_to: 'decisions' } });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ id: first.id, name: 'Grafana logs', applies_to: 'decisions' });

    const reordered = await call(controller, '/order', { method: 'PUT', cookie: cookies.admin, body: { ids: [second.id, first.id] } });
    expect(reordered.status).toBe(200);
    expect(((await reordered.json()) as { links: ExternalLink[] }).links.map((link) => link.id)).toEqual([second.id, first.id]);

    expect((await call(controller, `/${second.id}`, { method: 'DELETE', cookie: cookies.admin })).status).toBe(200);
    expect((await call(controller, `/${second.id}`, { method: 'DELETE', cookie: cookies.admin })).status).toBe(404);
    expect((await call(controller, `/${second.id}`, { method: 'PUT', cookie: cookies.admin, body: grafana })).status).toBe(404);
    listed = await (await call(controller, '', { cookie: cookies.admin })).json() as { links: ExternalLink[] };
    expect(listed.links.map((link) => link.name)).toEqual(['Grafana logs']);
  });

  test('lets every signed-in user read the links but only administrators change them', async () => {
    const { controller, cookies } = start();
    const link = await (await call(controller, '', { method: 'POST', cookie: cookies.admin, body: grafana })).json() as ExternalLink;

    expect((await call(controller, '')).status).toBe(401);
    for (const role of ['operator', 'read-only'] as const) {
      const read = await call(controller, '', { cookie: cookies[role] });
      expect(read.status).toBe(200);
      expect(((await read.json()) as { links: ExternalLink[] }).links).toHaveLength(1);
      expect((await call(controller, '', { method: 'POST', cookie: cookies[role], body: grafana })).status).toBe(403);
      expect((await call(controller, `/${link.id}`, { method: 'PUT', cookie: cookies[role], body: grafana })).status).toBe(403);
      expect((await call(controller, `/${link.id}`, { method: 'DELETE', cookie: cookies[role] })).status).toBe(403);
      expect((await call(controller, '/order', { method: 'PUT', cookie: cookies[role], body: { ids: [link.id] } })).status).toBe(403);
    }
  });

  test('gives users limited to some instances only their links, without the IDs of other instances', async () => {
    const { controller, cookies } = start();
    for (const [name, instanceIds] of [['Everywhere', null], ['Alpha only', ['alpha']], ['Beta only', ['beta']], ['Both', ['alpha', 'beta']]] as const) {
      expect((await call(controller, '', {
        method: 'POST',
        cookie: cookies.admin,
        body: { name, url: 'https://example.com/{{ip}}', instance_ids: instanceIds },
      })).status).toBe(201);
    }

    const scoped = await (await call(controller, '', { cookie: cookies.scoped })).json() as { links: ExternalLink[] };
    expect(scoped.links.map((link) => [link.name, link.instance_ids])).toEqual([
      ['Everywhere', null],
      ['Alpha only', ['alpha']],
      ['Both', ['alpha']],
    ]);
    expect(JSON.stringify(scoped)).not.toContain('beta');

    const unlimited = await (await call(controller, '', { cookie: cookies['read-only'] })).json() as { links: ExternalLink[] };
    expect(unlimited.links).toHaveLength(4);
  });

  test('rejects invalid links with a code the client can translate', async () => {
    const { controller, cookies } = start();
    const invalidScheme = await call(controller, '', { method: 'POST', cookie: cookies.admin, body: { ...grafana, url: 'javascript:alert({{ip}})' } });
    expect(invalidScheme.status).toBe(400);
    expect(await invalidScheme.json()).toMatchObject({ code: 'schemeNotAllowed', values: { scheme: 'javascript' } });

    const unknownInstance = await call(controller, '', { method: 'POST', cookie: cookies.admin, body: { ...grafana, instance_ids: ['gamma'] } });
    expect(unknownInstance.status).toBe(400);
    expect(await unknownInstance.json()).toMatchObject({ code: 'unknownInstance', values: { instance: 'gamma' } });

    expect((await controller.fetch(new Request(API, {
      method: 'POST',
      headers: { cookie: cookies.admin, 'Content-Type': 'application/json' },
      body: '[]',
    }))).status).toBe(400);
  });

  test('refuses an order that does not name every link once', async () => {
    const { controller, cookies } = start();
    const first = await (await call(controller, '', { method: 'POST', cookie: cookies.admin, body: grafana })).json() as ExternalLink;
    const second = await (await call(controller, '', { method: 'POST', cookie: cookies.admin, body: { ...grafana, name: 'Second' } })).json() as ExternalLink;

    expect((await call(controller, '/order', { method: 'PUT', cookie: cookies.admin, body: { ids: [first.id] } })).status).toBe(409);
    expect((await call(controller, '/order', { method: 'PUT', cookie: cookies.admin, body: { ids: [first.id, first.id] } })).status).toBe(409);
    expect((await call(controller, '/order', { method: 'PUT', cookie: cookies.admin, body: { ids: [first.id, 'missing'] } })).status).toBe(409);
    expect((await call(controller, '/order', { method: 'PUT', cookie: cookies.admin, body: { ids: 'nope' } })).status).toBe(400);
    const listed = await (await call(controller, '', { cookie: cookies.admin })).json() as { links: ExternalLink[] };
    expect(listed.links.map((link) => link.id)).toEqual([first.id, second.id]);
  });

  test('limits the number of links', async () => {
    const { controller, cookies, database } = start();
    const insert = database.db.query(`INSERT INTO external_links
      (id, sort_order, name, url, description, time_padding_minutes, instance_ids_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, 15, NULL, ?, ?)`);
    const now = new Date().toISOString();
    for (let index = 0; index < 50; index += 1) insert.run(`link-${index}`, index, `Link ${index}`, 'https://example.com', now, now);
    expect((await call(controller, '', { method: 'POST', cookie: cookies.admin, body: grafana })).status).toBe(409);
  });

  test('lets anyone manage links when authentication is disabled', async () => {
    const { controller } = start({ AUTH_ENABLED: 'false' });
    expect((await call(controller, '', { method: 'POST', body: grafana })).status).toBe(201);
    const listed = await (await call(controller, '')).json() as { links: ExternalLink[] };
    expect(listed.links).toHaveLength(1);
  });
});
