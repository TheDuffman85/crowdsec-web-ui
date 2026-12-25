import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { DEFAULT_MQTT_CONNECTION, DEFAULT_MQTT_PUBLISHING, type HomeAssistantSettings, type MqttPublishing } from '../../../shared/mqtt';
import { CrowdsecDatabase } from '../../database';
import { createMqttService, type MqttService } from '../../mqtt/service';
import { createNotificationSecretStore } from '../../notifications/secret-store';
import type { DatabaseQueryWorker } from '../../query-worker-client';
import { sampleAlert, seedAlert } from '../app/harness';
import { createFakeBroker } from './harness';

const HOUR = 3_600_000;
const connection = (url = 'mqtt://broker') => ({ ...DEFAULT_MQTT_CONNECTION, url, username: 'ops', password: 'secret' });
const publishing = (overrides: Partial<MqttPublishing> = {}): MqttPublishing => ({ ...DEFAULT_MQTT_PUBLISHING, enabled: true, topLists: ['ips'], ...overrides });
const homeAssistant = (overrides: Partial<HomeAssistantSettings> = {}): HomeAssistantSettings => ({ enabled: false, name: 'CrowdSec', discoveryPrefix: 'homeassistant', ...overrides });

let dir: string;
let database: CrowdsecDatabase;
let services: MqttService[] = [];
const secretStore = createNotificationSecretStore('key');

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-mqtt-'));
  database = new CrowdsecDatabase({ cachePath: path.join(dir, 'test.db') });
});

afterEach(async () => {
  for (const service of services.splice(0)) await service.stop();
  database.close();
  rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function create(broker: ReturnType<typeof createFakeBroker>, overrides: Partial<Parameters<typeof createMqttService>[0]> = {}) {
  const service = createMqttService({
    config: { instances: [{ id: 'default', name: 'CrowdSec' }] as never, lookbackMs: 168 * HOUR, lookbackPeriod: '168h', simulationsEnabled: true, version: '1.0.0' },
    database,
    secretStore,
    outboundGuard: { assertUrlAllowed: async () => {}, lookup: (() => {}) as never },
    queryWorker: { all: async (sql: string, params: unknown[] = []) => database.db.prepare(sql).all(...params) } as unknown as Pick<DatabaseQueryWorker, 'all'>,
    writeDatabase: async (operation) => operation(),
    isComplete: () => true,
    acquireRead: async () => () => {},
    open: broker.open,
    ...overrides,
  });
  services.push(service);
  return service;
}

/** Lets everything that is not waiting for a timer finish. */
const settle = () => vi.advanceTimersByTimeAsync(1);

async function startPublishing(broker: ReturnType<typeof createFakeBroker>, settings: object = {}) {
  const service = create(broker);
  service.start();
  await service.updateSettings({ connection: connection(), publishing: publishing(), homeAssistant: homeAssistant(), ...settings });
  await settle();
  return service;
}

test('publishes dashboard data and only what has changed later', async () => {
  const broker = createFakeBroker();
  seedAlert(database, sampleAlert());
  const service = await startPublishing(broker, { homeAssistant: homeAssistant({ enabled: true }) });

  expect(service.settings()).toMatchObject({ status: 'connected', error: null, connection: { passwordStored: true } });
  expect(service.settings().connection).not.toHaveProperty('password');
  expect(broker.retained().get('crowdsec/status')).toBe('online');
  expect(JSON.parse(broker.retained().get('crowdsec/alerts')!)).toEqual({ count: 1, simulated: 0, period: '168h' });
  expect([...broker.retained().keys()].filter((topic) => topic.startsWith('homeassistant/'))).toHaveLength(3);
  // The data is there before Home Assistant shows it.
  expect(broker.messages.at(-1)).toMatchObject({ topic: 'crowdsec/status', payload: 'online' });

  broker.messages.length = 0;
  service.refresh();
  await settle();
  expect(broker.messages).toEqual([]);

  seedAlert(database, sampleAlert({ id: 77, uuid: 'alert-77', source: { ip: '198.51.100.7', value: '198.51.100.7' }, decisions: [] }));
  service.refresh();
  service.refresh();
  await settle();
  expect(broker.messages.map(({ topic }) => topic)).toEqual(['crowdsec/alerts', 'crowdsec/top/ips']);

  await service.stop();
  expect(broker.retained().get('crowdsec/status')).toBe('offline');
  expect(broker.openCount()).toBe(0);
});

test('notices expired decisions without a change of the cache', async () => {
  const broker = createFakeBroker();
  seedAlert(database, sampleAlert());
  await startPublishing(broker);
  const count = () => JSON.parse(broker.retained().get('crowdsec/decisions')!).count;
  expect(count()).toBeGreaterThan(0);
  database.db.prepare("UPDATE decisions SET stop_at = '2020-01-01T00:00:00.000Z'").run();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(count()).toBe(0);
});

test('keeps the last numbers until the cache is complete', async () => {
  const broker = createFakeBroker();
  let isReady = false;
  const service = create(broker, { isComplete: () => isReady });
  service.start();
  await service.updateSettings({ connection: connection(), publishing: publishing(), homeAssistant: homeAssistant({ enabled: true }) });
  await settle();
  expect(broker.retained().has('crowdsec/alerts')).toBe(false);
  expect(broker.retained().get('crowdsec/status')).toBe('online');
  isReady = true;
  service.refresh();
  await settle();
  expect(broker.retained().has('crowdsec/alerts')).toBe(true);
});

test('connects again and publishes everything when the broker comes back', async () => {
  const broker = createFakeBroker();
  const service = await startPublishing(broker);
  broker.goDown();
  await settle();
  expect(service.settings()).toMatchObject({ status: 'disconnected', error: 'read ECONNRESET' });
  expect(broker.retained().get('crowdsec/status')).toBe('offline');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(service.settings().error).toBe('connect ECONNREFUSED');
  // The same problem is logged once and not with every attempt.
  expect(vi.mocked(console.warn).mock.calls.filter(([message]) => String(message).includes('ECONNREFUSED'))).toHaveLength(1);

  // A broker without persistence has lost everything.
  broker.retained().clear();
  broker.goUp();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(service.settings().status).toBe('connected');
  expect(broker.retained().get('crowdsec/status')).toBe('online');
  expect(broker.retained().has('crowdsec/alerts')).toBe(true);
});

test('removes what is no longer published', async () => {
  const broker = createFakeBroker();
  const service = await startPublishing(broker, { homeAssistant: homeAssistant({ enabled: true }) });
  await service.updateSettings({ connection: connection(), publishing: publishing({ topLists: [] }) });
  await settle();
  expect(broker.retained().has('crowdsec/top/ips')).toBe(false);
  expect([...broker.retained().keys()].filter((topic) => topic.startsWith('homeassistant/'))).toHaveLength(2);

  await service.updateSettings({ connection: connection(), homeAssistant: homeAssistant(), publishing: publishing({ baseTopic: 'security' }) });
  await settle();
  expect([...broker.retained().keys()].sort()).toEqual(['security/alerts', 'security/decisions', 'security/status', 'security/top/ips']);

  await service.updateSettings({ connection: connection(), publishing: publishing({ enabled: false }) });
  await settle();
  expect([...broker.retained().keys()]).toEqual([]);
  expect(broker.openCount()).toBe(0);
  expect(service.settings().status).toBe('idle');
});

test('cleans up a broker that is not used any more once it can be reached', async () => {
  const broker = createFakeBroker((url) => url);
  const service = await startPublishing(broker);
  broker.goDown('mqtt://broker');
  await service.updateSettings({ connection: connection('mqtt://new') });
  await settle();
  expect(broker.retained('mqtt://new').get('crowdsec/status')).toBe('online');
  expect(broker.retained('mqtt://broker').size).toBe(4);

  broker.goUp('mqtt://broker');
  await vi.advanceTimersByTimeAsync(HOUR + 15_000);
  expect(broker.retained('mqtt://broker').size).toBe(0);
  expect(broker.retained('mqtt://new').size).toBe(4);
  expect(broker.openCount('mqtt://broker')).toBe(0);
});

test('keeps the data when the broker only got another address', async () => {
  const broker = createFakeBroker();
  const service = await startPublishing(broker, { homeAssistant: homeAssistant({ enabled: true }) });
  const before = [...broker.retained().keys()].sort();
  broker.messages.length = 0;
  await service.updateSettings({ connection: connection('mqtt://192.0.2.10') });
  await vi.advanceTimersByTimeAsync(10_000);
  expect([...broker.retained().keys()].sort()).toEqual(before);
  // Home Assistant would drop the entities if their configuration was empty for a moment.
  expect(broker.messages.filter(({ payload }) => payload === '')).toEqual([]);

  // It is known to be the same now, so nothing is left to do.
  const { length } = broker.connections;
  await vi.advanceTimersByTimeAsync(HOUR * 2);
  expect(broker.connections).toHaveLength(length);
});

test.each([
  { name: 'delivers slowly between its addresses', options: { delayMs: 3_000 } },
  { name: 'does not let one of the logins listen', options: { mayListen: (url: string) => url !== 'mqtt://broker' } },
])('keeps the data when a broker with another address $name', async ({ options }) => {
  const broker = createFakeBroker(undefined, options);
  const service = await startPublishing(broker, { homeAssistant: homeAssistant({ enabled: true }) });
  broker.messages.length = 0;
  await service.updateSettings({ connection: connection('mqtt://192.0.2.10') });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(broker.messages.filter(({ payload }) => payload === '')).toEqual([]);
  expect(broker.retained().get('crowdsec/status')).toBe('online');
});

test('brings the data back should two addresses of a broker look like different ones', async () => {
  const broker = createFakeBroker(undefined, { delayMs: 60_000 });
  const service = await startPublishing(broker, { homeAssistant: homeAssistant({ enabled: true }) });
  const before = [...broker.retained().keys()].sort();
  broker.messages.length = 0;
  await service.updateSettings({ connection: connection('mqtt://192.0.2.10') });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(broker.messages.some(({ payload }) => payload === '')).toBe(true);
  expect([...broker.retained().keys()].sort()).toEqual(before);
});

test('does not remove notifications that use an old topic by now', async () => {
  const broker = createFakeBroker();
  const service = await startPublishing(broker);
  broker.goDown();
  await service.updateSettings({ connection: connection(), publishing: publishing({ enabled: false }) });
  await settle();
  addDestination('Ops', { topic: 'crowdsec/alerts', retainEvents: true });
  addDestination('Other', { topic: 'crowdsec/decisions', retainEvents: false });
  broker.goUp();
  await service.publish({ topic: 'crowdsec/alerts', payload: 'notification', retain: true });
  await vi.advanceTimersByTimeAsync(HOUR + 1_000);
  expect([...broker.retained()]).toEqual([['crowdsec/alerts', 'notification']]);
});

test('removes the broker with everything on it', async () => {
  const broker = createFakeBroker();
  const service = await startPublishing(broker, { homeAssistant: homeAssistant({ enabled: true }) });
  await service.removeSettings();
  await settle();
  expect(broker.retained().size).toBe(0);
  expect(service.settings()).toMatchObject({ connection: null, status: 'idle', publishing: { enabled: false }, homeAssistant: { enabled: false } });
  await expect(service.publish({ topic: 'a', payload: 'b', retain: false })).rejects.toThrow('MQTT is not set up');
});

test('continues after a restart and removes what the last run left', async () => {
  const broker = createFakeBroker();
  const first = await startPublishing(broker);
  broker.goDown();
  await first.updateSettings({ connection: connection(), publishing: publishing({ alerts: false }) });
  await first.stop();
  broker.goUp();
  create(broker).start();
  await settle();
  expect([...broker.retained().keys()].sort()).toEqual(['crowdsec/decisions', 'crowdsec/status', 'crowdsec/top/ips']);
  expect(broker.retained().get('crowdsec/status')).toBe('online');
});

test('sends notifications with the open connection or one of their own', async () => {
  const broker = createFakeBroker();
  const service = create(broker);
  const own = { ...connection(), clientId: 'web-ui' };
  await service.updateSettings({ connection: own });
  await Promise.all([1, 2].map((number) => service.publish({ topic: 'alerts', payload: String(number), retain: false })));
  expect(broker.messages).toHaveLength(2);
  expect(broker.connections.map(({ clientId }) => clientId)).toEqual(['web-ui', 'web-ui-2']);
  expect(broker.openCount()).toBe(0);

  service.start();
  await service.updateSettings({ connection: own, publishing: publishing() });
  await settle();
  const { length } = broker.connections;
  await service.publish({ topic: 'alerts', payload: '3', retain: false });
  expect(broker.connections).toHaveLength(length);
  // A test must not cut the open connection.
  await expect(service.test(own)).resolves.toEqual({ success: true });
  expect(broker.connections.at(-1)?.clientId).toBe('web-ui-2');
  expect(service.settings().status).toBe('connected');
});

test('tests a connection without saving it', async () => {
  const broker = createFakeBroker();
  const service = create(broker, { outboundGuard: {
    assertUrlAllowed: async (url) => { if (url.includes('internal')) throw new Error('MQTT broker URL points to a restricted address'); }, lookup: (() => {}) as never,
  } });
  await expect(service.test(connection('mqtt://internal'))).resolves.toEqual({ success: false, error: 'MQTT broker URL points to a restricted address' });
  broker.goDown();
  await expect(service.test(connection())).resolves.toEqual({ success: false, error: 'connect ECONNREFUSED' });
  await expect(service.test({ url: 'http://broker' })).rejects.toThrow('must use mqtt://');
  expect(service.settings().connection).toBeNull();
});

test('refuses settings that do not fit together', async () => {
  const service = create(createFakeBroker());
  await expect(service.updateSettings(null)).rejects.toThrow('connection is required');
  await expect(service.updateSettings({ connection: connection('mqtt://a:b@broker') })).rejects.toThrow('must not contain a login');
  await expect(service.updateSettings({ connection: connection(), homeAssistant: homeAssistant({ enabled: true }) })).rejects.toThrow('needs publishing');
  await expect(service.updateSettings({ connection: connection(), publishing: publishing({ instanceIds: ['other'] }) })).rejects.toThrow('configured instances');
  await expect(service.updateSettings({ connection: connection(), publishing: publishing({ baseTopic: 'a/#' }) })).rejects.toThrow('wildcards');
  await expect(service.updateSettings({ connection: connection(), publishing: publishing({ topLists: ['cities' as never] }) })).rejects.toThrow('topLists');
  await expect(service.updateSettings({ connection: { ...connection(), keepaliveSeconds: 0 } })).rejects.toThrow('from 1 to 3600');
  expect(service.settings().connection).toBeNull();
});

test('stores the password encrypted and keeps it when a request has none', async () => {
  const broker = createFakeBroker();
  const service = create(broker);
  await service.updateSettings({ connection: connection() });
  expect(database.getMeta('mqtt_settings')?.value).not.toContain('secret');
  const { password: _password, ...withoutPassword } = connection();
  await service.updateSettings({ connection: { ...withoutPassword, keepaliveSeconds: 30 } });
  await service.publish({ topic: 'a', payload: 'b', retain: false });
  expect(broker.connections[0]).toMatchObject({ password: 'secret', keepaliveSeconds: 30 });
  await service.updateSettings({ connection: { ...withoutPassword, password: '' } });
  expect(service.settings().connection?.passwordStored).toBe(false);
});

test('does not hand the stored password to another broker', async () => {
  const broker = createFakeBroker((url) => url);
  const service = create(broker);
  await service.updateSettings({ connection: connection() });
  const { password: _password, ...elsewhere } = connection('mqtt://elsewhere');
  await expect(service.test(elsewhere)).rejects.toThrow('Enter the password again');
  await expect(service.updateSettings({ connection: elsewhere })).rejects.toThrow('Enter the password again');
  expect(broker.connections).toEqual([]);
  expect(service.settings().connection?.url).toBe('mqtt://broker');
  // Having no password there is a choice as well.
  await expect(service.test({ ...elsewhere, password: '' })).resolves.toEqual({ success: true });
  expect(broker.connections[0].password).toBe('');
});

test('publishes instances with a complete history while another one is not', async () => {
  const broker = createFakeBroker();
  seedAlert(database, sampleAlert());
  const service = create(broker, {
    config: { instances: [{ id: 'default', name: 'One' }, { id: 'down', name: 'Two' }] as never, lookbackMs: 168 * HOUR, lookbackPeriod: '168h', simulationsEnabled: true, version: '1.0.0' },
    isComplete: (ids) => !ids.includes('down'),
  });
  service.start();
  await service.updateSettings({ connection: connection(), publishing: publishing({ perInstance: true, topLists: [], decisions: false }) });
  await settle();
  expect([...broker.retained().keys()].sort()).toEqual(['crowdsec/instances/default/alerts', 'crowdsec/status']);
});

test('copes with instances that are gone from the configuration', async () => {
  const instances = (...ids: string[]) => ({ config: { instances: ids.map((id) => ({ id, name: id })) as never, lookbackMs: HOUR, lookbackPeriod: '1h', simulationsEnabled: true, version: '1.0.0' } });
  const settings = (overrides: Partial<MqttPublishing>) => ({ connection: connection(), publishing: publishing(overrides) });
  await create(createFakeBroker(), instances('default', 'gone')).updateSettings(settings({ instanceIds: ['gone'] }));

  const service = create(createFakeBroker(), instances('default'));
  expect(service.settings().publishing.instanceIds).toEqual(['gone']);
  await expect(service.updateSettings(settings({ instanceIds: ['gone'] }))).rejects.toThrow('at least one configured instance');
  await service.updateSettings(settings({ enabled: false, instanceIds: ['gone'] }));
  await service.updateSettings(settings({ enabled: false, instanceIds: [] }));
  await expect(service.updateSettings(settings({ instanceIds: [] }))).rejects.toThrow('at least one configured instance');
  await service.updateSettings(settings({ instanceIds: null }));
  expect(service.settings().publishing).toMatchObject({ enabled: true, instanceIds: null });
});

test('keeps notifications off the topics of the dashboard data', async () => {
  const broker = createFakeBroker();
  const service = await startPublishing(broker, { homeAssistant: homeAssistant({ enabled: true }) });
  const managed = [...broker.retained().keys()];
  expect(managed.map((topic) => service.checkNotificationTopic(topic)).filter((problem) => !problem)).toEqual([]);
  // Also what is not published at the moment, because that can be turned on later.
  expect(service.checkNotificationTopic('crowdsec/top/machines')).toContain('dashboard data');
  for (const topic of ['crowdsec', 'crowdsec/notifications', 'crowdsec/alerts/new', 'other/alerts', 'homeassistant/sensor/other/config']) {
    expect(service.checkNotificationTopic(topic)).toBeNull();
  }
  const before = broker.retained().get('crowdsec/alerts');
  await expect(service.publish({ topic: 'crowdsec/alerts', payload: 'x', retain: true })).rejects.toThrow('dashboard data');
  expect(broker.retained().get('crowdsec/alerts')).toBe(before);

  await service.updateSettings({ connection: connection(), publishing: publishing({ enabled: false }), homeAssistant: homeAssistant() });
  expect(service.checkNotificationTopic('crowdsec/alerts')).toBeNull();
  database.upsertNotificationChannel({
    $id: 'a', $created_at: '2026-01-01', $updated_at: '2026-01-01', $name: 'Ops', $type: 'mqtt', $enabled: 1, $config_json: JSON.stringify({ topic: 'crowdsec/alerts', retainEvents: true }),
  });
  await expect(service.updateSettings({ connection: connection(), publishing: publishing() })).rejects.toThrow('"Ops"');
  await service.updateSettings({ connection: connection(), publishing: publishing({ baseTopic: 'security' }) });
});

// --- Destinations from before the broker was set up in Settings ---

function addDestination(name: string, config: Record<string, unknown>, enabled = 1) {
  database.upsertNotificationChannel({
    $id: name, $created_at: '2026-01-01', $updated_at: '2026-01-01', $name: name, $type: 'mqtt', $enabled: enabled,
    $config_json: secretStore.serializeConfig(config, true),
  });
}
const addOldDestination = (name: string, config: Record<string, unknown>, enabled = 1) =>
  addDestination(name, { clientId: '', keepaliveSeconds: 60, connectTimeoutMs: 10_000, qos: 1, retainEvents: false, ...config }, enabled);
const destinations = () => Object.fromEntries(database.listNotificationChannels().map((row) => [
  row.name, { enabled: row.enabled, ...secretStore.parseConfig(String(row.config_json)).config },
]));

test('moves the broker of existing destinations to the settings', async () => {
  addOldDestination('off', { brokerUrl: 'mqtt://unused', topic: 'off' }, 0);
  addOldDestination('one', { brokerUrl: 'mqtt://ops:p%40ss@broker:1883', topic: 'one', retainEvents: true, keepaliveSeconds: 45 });
  addOldDestination('same', { brokerUrl: 'mqtt://broker:1883', username: 'ops', password: 'p@ss', topic: 'same' });
  addOldDestination('other', { brokerUrl: 'mqtt://elsewhere', topic: 'other' });
  const broker = createFakeBroker();
  const service = create(broker);

  expect(service.settings()).toMatchObject({
    connection: { url: 'mqtt://broker:1883', username: 'ops', passwordStored: true, keepaliveSeconds: 45 }, publishing: { enabled: false }, status: 'idle',
  });
  expect(destinations()).toEqual({
    off: { enabled: 0, topic: 'off', retainEvents: false },
    one: { enabled: 1, topic: 'one', retainEvents: true },
    same: { enabled: 1, topic: 'same', retainEvents: false },
    other: { enabled: 0, topic: 'other', retainEvents: false },
  });
  expect(console.warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('"other"'));
  await service.publish({ topic: 'one', payload: 'x', retain: false });
  expect(broker.connections[0].password).toBe('p@ss');
});

test('keeps the destinations when the settings cannot be read', async () => {
  addOldDestination('one', { brokerUrl: 'mqtt://broker', topic: 'one' });
  database.setMeta('mqtt_settings', createNotificationSecretStore('another key').serializeConfig({ id: '0a1b2c3d' }, true));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const service = create(createFakeBroker());
  expect(service.settings().connection).toBeNull();
  expect(destinations().one).toMatchObject({ enabled: 1, brokerUrl: 'mqtt://broker' });

  // Once a broker is saved, it is clear which destinations belong to it.
  addOldDestination('same', { brokerUrl: 'mqtt://new', username: 'ops', password: 'secret', topic: 'same' });
  await service.updateSettings({ connection: connection('mqtt://new') });
  expect(destinations()).toEqual({
    one: { enabled: 0, topic: 'one', retainEvents: false }, same: { enabled: 1, topic: 'same', retainEvents: false },
  });
});

test('turning MQTT off removes the published data, sends nothing, and keeps the settings', async () => {
  const broker = createFakeBroker();
  seedAlert(database, sampleAlert());
  const service = await startPublishing(broker, { homeAssistant: homeAssistant({ enabled: true }) });
  const before = service.settings();
  const topics = [...broker.retained().keys()].sort();
  expect(before).toMatchObject({ enabled: true, status: 'connected' });

  await service.setEnabled(false);
  await settle();
  expect(service.settings()).toEqual({ ...before, enabled: false, status: 'idle' });
  expect(broker.retained().size).toBe(0);
  expect(broker.openCount()).toBe(0);
  const { length } = broker.connections;
  await expect(service.publish({ topic: 'alerts', payload: 'x', retain: false })).rejects.toThrow('MQTT is turned off');
  await vi.advanceTimersByTimeAsync(2 * HOUR);
  expect(broker.connections).toHaveLength(length);

  // Saving other settings does not turn it on, and neither does a restart.
  await service.updateSettings({ connection: connection() });
  await service.stop();
  const restarted = create(broker);
  restarted.start();
  await settle();
  expect(restarted.settings().enabled).toBe(false);
  expect(broker.connections).toHaveLength(length);

  // Home Assistant finds the same entities again.
  await restarted.setEnabled(true);
  await settle();
  expect(restarted.settings()).toMatchObject({ enabled: true, status: 'connected' });
  expect([...broker.retained().keys()].sort()).toEqual(topics);
});

test('turning MQTT off also removes the data from the topic of a destination that is turned off', async () => {
  const broker = createFakeBroker();
  addDestination('Off', { topic: 'crowdsec/alerts', retainEvents: true }, 0);
  const service = await startPublishing(broker);
  expect(broker.retained().has('crowdsec/alerts')).toBe(true);
  await service.setEnabled(false);
  await settle();
  expect(broker.retained().size).toBe(0);
});

test('turning MQTT off stops an update between two messages', async () => {
  const broker = createFakeBroker();
  const service = create(broker, { open: async (...args) => {
    const link = await broker.open(...args);
    return { ...link, publish: async (messages) => {
      await link.publish(messages);
      if (messages[0]?.topic === 'crowdsec/alerts' && messages[0].payload) await service.setEnabled(false);
    } };
  } });
  service.start();
  await service.updateSettings({ connection: connection(), publishing: publishing() });
  await settle();
  expect(broker.messages.filter(({ payload }) => payload).map(({ topic, payload }) => [topic, payload === 'offline'])).toEqual([
    ['crowdsec/alerts', false], ['crowdsec/status', true],
  ]);
  expect(broker.retained().size).toBe(0);
});

test('does not send a notification that was still connecting when MQTT was turned off', async () => {
  const broker = createFakeBroker();
  const service = create(broker);
  await service.updateSettings({ connection: connection() });
  const sending = service.publish({ topic: 'alerts', payload: 'x', retain: false });
  await service.setEnabled(false);
  await expect(sending).rejects.toThrow('MQTT is turned off');
  expect(broker.connections).toHaveLength(1);
  expect(broker.messages).toEqual([]);
  expect(broker.openCount()).toBe(0);
});

test.each([
  ['replaced', async (service: MqttService) => service.updateSettings({ connection: connection('mqtt://new') })],
  ['turned off, replaced, and turned on again', async (service: MqttService) => {
    await service.setEnabled(false);
    await service.updateSettings({ connection: connection('mqtt://new') });
    await service.setEnabled(true);
  }],
  ['turned off and on again', async (service: MqttService) => {
    await service.setEnabled(false);
    await service.setEnabled(true);
  }],
])('does not send a notification through a connection that was %s while it was established', async (_, reconfigure) => {
  const broker = createFakeBroker();
  let connected = () => {};
  const isConnected = new Promise<void>((resolve) => { connected = resolve; });
  const service = create(broker, { open: async (...args) => {
    await isConnected;
    return broker.open(...args);
  } });
  await service.updateSettings({ connection: connection('mqtt://old') });
  const sending = service.publish({ topic: 'alerts', payload: 'x', retain: false });
  const failure = expect(sending).rejects.toThrow('settings were changed');
  await reconfigure(service);
  connected();
  await failure;
  expect(broker.messages).toEqual([]);
  // The next one uses the current settings.
  await service.publish({ topic: 'alerts', payload: 'y', retain: false });
  expect(broker.messages.map(({ payload }) => payload)).toEqual(['y']);
  expect(broker.openCount()).toBe(0);
});

test('a broker set up after removing one that was turned off is used right away', async () => {
  const service = create(createFakeBroker());
  await expect(service.setEnabled(false)).rejects.toThrow('not set up');
  await service.updateSettings({ connection: connection() });
  await expect(service.setEnabled('no')).rejects.toThrow('must be a boolean');
  await service.setEnabled(false);
  await service.removeSettings();
  expect(service.describeTurnedOff()).toBeNull();
  await service.updateSettings({ connection: connection() });
  expect(service.settings().enabled).toBe(true);
});
