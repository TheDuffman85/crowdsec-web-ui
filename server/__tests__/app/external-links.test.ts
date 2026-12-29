import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../../app';
import { createRuntimeConfig } from '../../config';
import { CrowdsecDatabase } from '../../database';
import { createDisabledIpGeolocator } from '../../ip-geolocation';
import { DEFAULT_EXTERNAL_LINKS, type ExternalLink } from '../../../shared/external-links';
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
function start(env: Record<string, string> = { AUTH_ENABLED: 'true' }, { keepDefaultLinks = false } = {}) {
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
  if (!keepDefaultLinks) database.db.exec('DELETE FROM external_links');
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
  places: ['alerts'],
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
    expect(second).toMatchObject({ description: null, places: ['alerts', 'decisions'], time_padding_minutes: 15, instance_ids: ['beta'] });

    let listed = await (await call(controller, '', { cookie: cookies.admin })).json() as { links: ExternalLink[] };
    expect(listed.links.map((link) => link.id)).toEqual([first.id, second.id]);

    const updated = await call(controller, `/${first.id}`, { method: 'PUT', cookie: cookies.admin, body: { ...grafana, name: 'Grafana logs', places: ['decisions'] } });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({ id: first.id, name: 'Grafana logs', places: ['decisions'] });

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
    // The default links do not count towards the limit.
    const { controller, cookies, database } = start({ AUTH_ENABLED: 'true' }, { keepDefaultLinks: true });
    const insert = database.db.query(`INSERT INTO external_links
      (id, sort_order, name, url, description, time_padding_minutes, instance_ids_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, 15, NULL, ?, ?)`);
    const now = new Date().toISOString();
    for (let index = 0; index < 49; index += 1) insert.run(`link-${index}`, index, `Link ${index}`, 'https://example.com', now, now);
    expect((await call(controller, '', { method: 'POST', cookie: cookies.admin, body: grafana })).status).toBe(201);
    expect((await call(controller, '', { method: 'POST', cookie: cookies.admin, body: grafana })).status).toBe(409);
  });

  test('lets anyone manage links when authentication is disabled', async () => {
    const { controller } = start({ AUTH_ENABLED: 'false' });
    expect((await call(controller, '', { method: 'POST', body: grafana })).status).toBe(201);
    const listed = await (await call(controller, '')).json() as { links: ExternalLink[] };
    expect(listed.links).toHaveLength(1);
  });

  test('starts with the default links, which can be edited but not deleted', async () => {
    const { controller, cookies } = start({ AUTH_ENABLED: 'true' }, { keepDefaultLinks: true });
    const list = async () => ((await (await call(controller, '', { cookie: cookies.admin })).json()) as { links: ExternalLink[] }).links;
    expect(await list()).toEqual(DEFAULT_EXTERNAL_LINKS.map((link) => (
      expect.objectContaining({ ...link, description: null, instance_ids: null, enabled: true })
    )));

    const [{ id }] = DEFAULT_EXTERNAL_LINKS;
    expect((await call(controller, `/${id}`, { method: 'DELETE', cookie: cookies.admin })).status).toBe(400);
    expect((await call(controller, `/${id}`, { method: 'PUT', cookie: cookies.admin, body: { ...grafana, name: 'Edited' } })).status).toBe(200);
    expect((await list()).map((link) => link.name)).toEqual(['Edited', ...DEFAULT_EXTERNAL_LINKS.slice(1).map((link) => link.name)]);
  });

  test('disables links for everyone, keeping them for administrators', async () => {
    const { controller, cookies } = start();
    const { id } = await (await call(controller, '', { method: 'POST', cookie: cookies.admin, body: grafana })).json() as ExternalLink;
    const names = async (role: Role) => ((await (await call(controller, '', { cookie: cookies[role] })).json()) as { links: ExternalLink[] })
      .links.map((link) => [link.name, link.enabled]);

    for (const role of ['operator', 'read-only'] as const) {
      expect((await call(controller, `/${id}/enabled`, { method: 'PUT', cookie: cookies[role], body: { enabled: false } })).status).toBe(403);
    }
    expect((await call(controller, `/${id}/enabled`, { method: 'PUT', cookie: cookies.admin, body: { enabled: 'no' } })).status).toBe(400);
    expect((await call(controller, '/missing/enabled', { method: 'PUT', cookie: cookies.admin, body: { enabled: false } })).status).toBe(404);

    const disabled = await call(controller, `/${id}/enabled`, { method: 'PUT', cookie: cookies.admin, body: { enabled: false } });
    expect(await disabled.json()).toMatchObject({ id, enabled: false });
    // Editing a disabled link does not enable it.
    await call(controller, `/${id}`, { method: 'PUT', cookie: cookies.admin, body: { ...grafana, name: 'Renamed' } });
    expect(await names('admin')).toEqual([['Renamed', false]]);
    for (const role of ['operator', 'read-only', 'scoped'] as const) expect(await names(role)).toEqual([]);

    await call(controller, `/${id}/enabled`, { method: 'PUT', cookie: cookies.admin, body: { enabled: true } });
    expect(await names('read-only')).toEqual([['Renamed', true]]);
  });

  test('accepts applies_to from clients that do not know places', async () => {
    const { controller, cookies } = start();
    const created = await call(controller, '', { method: 'POST', cookie: cookies.admin, body: { name: 'Old', url: 'https://example.com', applies_to: 'alerts' } });
    expect(await created.json()).toMatchObject({ places: ['alerts'] });
  });

  test('moves links of earlier versions to places and adds missing default links', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-links-upgrade-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const read = (database: CrowdsecDatabase) => database.db
      .query('SELECT id, places_json FROM external_links ORDER BY sort_order').all() as Array<{ id: string; places_json: string }>;

    let database = new CrowdsecDatabase({ dataDir: dir });
    database.db.exec(`
      DELETE FROM external_links;
      ALTER TABLE external_links DROP COLUMN places_json;
      ALTER TABLE external_links DROP COLUMN enabled;
      ALTER TABLE external_links ADD COLUMN applies_to TEXT NOT NULL DEFAULT 'all';
      INSERT INTO external_links (id, sort_order, name, url, applies_to, time_padding_minutes, created_at, updated_at) VALUES
        ('both', 0, 'Both', 'https://example.com', 'all', 15, '', ''),
        ('alerts', 1, 'Alerts', 'https://example.com', 'alerts', 15, '', ''),
        ('decisions', 2, 'Decisions', 'https://example.com', 'decisions', 15, '', '');
    `);
    database.close();

    database = new CrowdsecDatabase({ dataDir: dir });
    const upgraded = read(database);
    expect(upgraded.slice(0, 3)).toEqual([
      { id: 'both', places_json: '["alerts","decisions"]' },
      { id: 'alerts', places_json: '["alerts"]' },
      { id: 'decisions', places_json: '["decisions"]' },
    ]);
    expect(upgraded.slice(3).map((link) => link.id)).toEqual(DEFAULT_EXTERNAL_LINKS.map((link) => link.id));

    expect(database.db.query('SELECT COUNT(*) AS count FROM external_links WHERE enabled = 1').get()).toEqual({ count: upgraded.length });

    // The next start brings back a missing default link and leaves changed ones alone.
    const [missing, changed] = DEFAULT_EXTERNAL_LINKS;
    database.db.query('DELETE FROM external_links WHERE id = ?').run(missing.id);
    database.db.query("UPDATE external_links SET name = 'Changed', enabled = 0 WHERE id = ?").run(changed.id);
    database.close();
    database = new CrowdsecDatabase({ dataDir: dir });
    expect(read(database).at(-1)?.id).toBe(missing.id);
    expect(read(database)).toHaveLength(upgraded.length);
    expect(database.db.query('SELECT name, enabled FROM external_links WHERE id = ?').get(changed.id)).toEqual({ name: 'Changed', enabled: 0 });
    database.close();
  });
});
