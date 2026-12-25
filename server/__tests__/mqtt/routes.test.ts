import { afterEach, expect, test, vi } from 'vitest';
import { createAuthSessionCookie, createController, destroyTempDir, sampleAlert, seedAlert } from '../app/harness';
import { createFakeBroker } from './harness';

let started: ReturnType<typeof createController> | null = null;
afterEach(() => {
  started?.controller.stopBackgroundTasks();
  started?.database.close();
  started = null;
  destroyTempDir();
  vi.restoreAllMocks();
});

function start(role: 'admin' | 'operator' | 'read-only' = 'admin', env: Record<string, string> = {}, isComplete = true) {
  const broker = createFakeBroker();
  started = createController({
    env: { AUTH_ENABLED: 'true', CROWDSEC_LOOKBACK_PERIOD: '168h', ...env },
    initialCacheState: { isInitialized: true, isComplete, lastUpdate: new Date().toISOString() },
    mqttOpen: broker.open,
  });
  const { controller, database } = started;
  seedAlert(database, sampleAlert());
  const userId = database.createAuthUser({ username: role, passwordHash: 'hash', role, authProvider: 'password' });
  const cookie = createAuthSessionCookie(database, { userId, username: role, role, authMethod: 'password' });
  const api = async (path: string, method = 'GET', body?: unknown, headers: Record<string, string> = { cookie }) => {
    const response = await controller.fetch(new Request(`http://localhost/crowdsec/api${path}`, {
      method, headers: { ...headers, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: response.status, body: await response.json() as any };
  };
  controller.startBackgroundTasks();
  return { api, broker };
}

const connection = { url: 'mqtt://broker', username: 'ops', password: 'secret' };
const publishing = { enabled: true, baseTopic: 'crowdsec', alerts: true, decisions: false, topLists: [], instanceIds: null, perInstance: false };

test('lets administrators set up, test and remove the broker', async () => {
  const { api, broker } = start();
  expect((await api('/mqtt/settings')).body).toMatchObject({ connection: null, status: 'idle', homeAssistant: { enabled: false, name: 'CrowdSec Web UI' } });
  expect(await api('/mqtt/test', 'POST', connection)).toEqual({ status: 200, body: { success: true } });

  const saved = await api('/mqtt/settings', 'PUT', { connection, publishing });
  expect(saved.status).toBe(200);
  expect(JSON.stringify(saved.body)).not.toContain('secret');
  await vi.waitFor(() => expect(JSON.parse(broker.retained().get('crowdsec/alerts') ?? '{}')).toMatchObject({ count: 1 }));
  expect((await api('/mqtt/settings')).body.status).toBe('connected');

  expect(await api('/mqtt/settings', 'PUT', { connection, publishing: { ...publishing, baseTopic: '' } }))
    .toEqual({ status: 400, body: { error: 'MQTT base topic is required' } });

  expect((await api('/mqtt/settings', 'DELETE')).body).toMatchObject({ connection: null, status: 'idle' });
  await vi.waitFor(() => expect(broker.retained().size).toBe(0));
});

test('keeps everybody else out', async () => {
  const { api } = start('operator');
  for (const [path, method] of [['/mqtt/settings', 'GET'], ['/mqtt/settings', 'PUT'], ['/mqtt/settings', 'PATCH'], ['/mqtt/settings', 'DELETE'], ['/mqtt/test', 'POST']]) {
    expect((await api(path, method, method === 'GET' ? undefined : { connection })).status).toBe(403);
    expect((await api(path, method, method === 'GET' ? undefined : { connection }, {})).status).toBe(401);
  }
});

test('refuses destinations that would overwrite the dashboard data', async () => {
  const { api } = start();
  await api('/mqtt/settings', 'PUT', { connection, publishing });
  const create = (topic: string) => api('/notification-channels', 'POST', { name: 'MQTT', type: 'mqtt', enabled: true, config: { topic } });
  expect(await create('crowdsec/alerts')).toEqual({ status: 400, body: { error: expect.stringContaining('dashboard data') } });
  expect((await create('crowdsec/notifications')).status).toBe(201);
});

test('waits for a complete history before publishing numbers', async () => {
  const { api, broker } = start('admin', {}, false);
  await api('/mqtt/settings', 'PUT', { connection, publishing });
  await vi.waitFor(() => expect(broker.retained().get('crowdsec/status')).toBe('online'));
  expect(broker.retained().has('crowdsec/alerts')).toBe(false);
});

test('refuses destinations that bring their own broker', async () => {
  const { api } = start();
  const create = (config: object) => api('/notification-channels', 'POST', { name: 'MQTT', type: 'mqtt', enabled: true, config });
  expect(await create({ topic: 'alerts', brokerUrl: 'mqtt://other' })).toEqual({ status: 400, body: { error: expect.stringContaining('Settings → Integrations') } });
  const created = await create({ topic: 'alerts' });
  expect(created.status).toBe(201);
  expect(await api(`/notification-channels/${created.body.id}/test`, 'POST')).toMatchObject({ status: expect.any(Number), body: { error: expect.stringContaining('MQTT is not set up') } });
});

test('does not turn a destination that still has its own broker into one of the common broker', async () => {
  const { api, broker } = start();
  await api('/mqtt/settings', 'PUT', { connection });
  started!.database.upsertNotificationChannel({
    $id: 'old', $created_at: '2026-01-01', $updated_at: '2026-01-01', $name: 'Old', $type: 'mqtt', $enabled: 1,
    $config_json: JSON.stringify({ brokerUrl: 'mqtt://old', topic: 'alerts' }),
  });
  expect((await api('/notification-channels/old', 'PUT', { name: 'New', type: 'mqtt', enabled: true, config: { topic: 'alerts' } })).body.error).toContain('still has its own MQTT broker');
  expect((await api('/notification-channels/old/test', 'POST')).body.error).toContain('still has its own MQTT broker');
  expect(broker.connections).toEqual([]);
  // Saving the settings tries to move it again, and turns it off because its broker is another one.
  await api('/mqtt/settings', 'PUT', { connection });
  expect((await api('/notifications/settings')).body.channels).toEqual([expect.objectContaining({ name: 'Old', enabled: false, config: { topic: 'alerts', retainEvents: false } })]);
});

test('turns MQTT off and on, and says so for its destinations', async () => {
  const { api, broker } = start();
  expect(await api('/mqtt/settings', 'PATCH', { enabled: false })).toEqual({ status: 400, body: { error: 'MQTT is not set up' } });
  await api('/mqtt/settings', 'PUT', { connection });
  expect((await api('/mqtt/settings', 'PATCH', {})).status).toBe(400);
  const { body: channel } = await api('/notification-channels', 'POST', { name: 'MQTT', type: 'mqtt', enabled: true, config: { topic: 'alerts' } });

  expect((await api('/mqtt/settings', 'PATCH', { enabled: false })).body).toMatchObject({ enabled: false, connection: { url: 'mqtt://broker' } });
  expect((await api('/notifications/settings')).body).toMatchObject({ turned_off_types: ['mqtt'], channels: [{ enabled: true }] });
  expect((await api(`/notification-channels/${channel.id}/test`, 'POST')).body.error).toContain('MQTT is turned off');
  expect(broker.messages).toEqual([]);

  expect((await api('/mqtt/settings', 'PATCH', { enabled: true })).body.enabled).toBe(true);
  expect((await api('/notifications/settings')).body.turned_off_types).toEqual([]);
  expect((await api(`/notification-channels/${channel.id}/test`, 'POST')).status).toBe(200);
  expect(broker.messages).toHaveLength(1);
});
