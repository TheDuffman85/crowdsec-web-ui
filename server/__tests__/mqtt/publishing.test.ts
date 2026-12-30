import { afterEach, expect, test } from 'vitest';
import type { DashboardStatListItem, DashboardStatsResponse } from '../../../shared/contracts';
import { DEFAULT_MQTT_CONNECTION, DEFAULT_MQTT_PUBLISHING, MQTT_TOP_LISTS } from '../../../shared/mqtt';
import type { DatabaseQueryWorker } from '../../query-worker-client';
import { createLookbackCondition } from '../../app/lookback';
import { collectDashboardData } from '../../mqtt/dashboard-data';
import { buildMessages, getPublishedScopes } from '../../mqtt/messages';
import type { MqttDocument } from '../../mqtt/settings';
import { createController, destroyTempDir, sampleAlert, sampleAppSecAlert, sampleBlocklistImportAlert, sampleSimulatedAlert, seedAlert } from '../app/harness';

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function start(simulationsEnabled = true) {
  const { controller, database } = createController({
    simulationsEnabled,
    env: { CROWDSEC_LOOKBACK_PERIOD: '168h' },
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
  });
  cleanups.push(() => {
    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });
  const queryWorker = {
    all: async (sql: string, params: unknown[] = []) => database.db.prepare(sql).all(...params),
  } as unknown as Pick<DatabaseQueryWorker, 'all'>;
  const collect = (instanceIds = [controller.config.instances[0].id], publishing = {}) => collectDashboardData({
    queryWorker, publishing: { ...DEFAULT_MQTT_PUBLISHING, ...publishing }, instanceIds,
    createLookback: (now) => createLookbackCondition(controller.config, instanceIds, now), simulationsEnabled,
  });
  return { controller, database, collect };
}

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

test('publishes the numbers the dashboard shows', async () => {
  const { controller, database, collect } = start();
  seedAlert(database, sampleAlert({ created_at: daysAgo(1) }));
  seedAlert(database, { ...sampleSimulatedAlert(), created_at: daysAgo(1) });
  seedAlert(database, sampleAppSecAlert());
  seedAlert(database, sampleAppSecAlert({ id: 61, uuid: 'alert-61', decisions: [] }));
  seedAlert(database, sampleBlocklistImportAlert());

  const response = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
  const stats = await response.json() as DashboardStatsResponse;
  const data = await collect();

  // The dashboard includes simulated entries in the number of alerts, but not in the one of decisions.
  expect(data.alerts).toEqual({ count: stats.filteredTotals.alerts, simulated: stats.filteredTotals.simulatedAlerts });
  expect(data.decisions).toEqual({
    count: stats.filteredTotals.decisions + stats.filteredTotals.simulatedDecisions, simulated: stats.filteredTotals.simulatedDecisions,
  });
  expect(data.alerts!.simulated).toBe(1);
  const counts = (items: Array<Pick<DashboardStatListItem, 'label' | 'count'>>) => items.map(({ label, count }) => `${label}: ${count}`).sort();
  expect(counts(data.top.countries!)).toEqual(counts(stats.topCountries));
  expect(counts(data.top.scenarios!)).toEqual(counts(stats.topScenarios));
  expect(counts(data.top.as!)).toEqual(counts(stats.topAS));
  expect(counts(data.top.ips!)).toEqual(counts(stats.topIPs));
  expect(counts(data.top.targets!)).toEqual(counts(stats.topTargets));
  expect(counts(data.top.machines!)).toEqual(counts(stats.topMachines));
  expect(data.top.ips![0]).toEqual({ label: '159.65.167.144', value: '159.65.167.144', count: 2 });

  // Out of the lookback period, and only in the cache until the next refresh.
  seedAlert(database, sampleAlert({ id: 90, uuid: 'alert-90', created_at: daysAgo(20), decisions: [] }));
  expect((await collect()).alerts).toEqual(data.alerts);
});

test('reads only what is published, and no simulated entries when they are turned off', async () => {
  const { database, collect } = start(false);
  seedAlert(database, sampleAlert());
  seedAlert(database, sampleSimulatedAlert());
  await expect(collect(undefined, { decisions: false, topLists: ['ips'] })).resolves.toEqual({
    alerts: { count: 1, simulated: 0 }, top: { ips: [expect.objectContaining({ count: 1 })] },
  });
  await expect(collect(['other'])).resolves.toMatchObject({ alerts: { count: 0 }, decisions: { count: 0 }, top: { ips: [] } });
});

const INSTANCES = [{ id: 'alpha', name: 'Customer A' }, { id: 'edge-2', name: 'Edge' }];

function createDocument(overrides: Partial<MqttDocument> = {}): MqttDocument {
  return {
    id: '0a1b2c3d', enabled: true,
    connection: { ...DEFAULT_MQTT_CONNECTION, url: 'mqtt://broker', password: '' },
    publishing: { ...DEFAULT_MQTT_PUBLISHING, enabled: true },
    homeAssistant: { enabled: true, name: 'CrowdSec', discoveryPrefix: 'homeassistant' },
    topics: [],
    cleanups: [],
    ...overrides,
  };
}

const DATA = {
  alerts: { count: 5, simulated: 1 },
  decisions: { count: 3, simulated: 0 },
  top: { ...Object.fromEntries(MQTT_TOP_LISTS.map((list) => [list, []])), ips: [{ label: '192.0.2.1', value: '192.0.2.1', count: 4 }] },
};

test('chooses the instances to publish', () => {
  const scopes = (publishing: Partial<MqttDocument['publishing']>, instances = INSTANCES) =>
    getPublishedScopes(createDocument({ publishing: { ...DEFAULT_MQTT_PUBLISHING, ...publishing } }), instances);
  expect(scopes({})).toEqual([{ instanceIds: ['alpha', 'edge-2'] }]);
  expect(scopes({ perInstance: true, instanceIds: ['edge-2', 'gone'] })).toEqual([
    { instanceIds: ['edge-2'] }, { instanceIds: ['edge-2'], instance: INSTANCES[1] },
  ]);
  expect(scopes({ perInstance: true }, [INSTANCES[0]])).toEqual([{ instanceIds: ['alpha'] }]);
  expect(scopes({ instanceIds: ['gone'] })).toEqual([]);
});

test('describes every published value to Home Assistant', () => {
  const build = (document: MqttDocument, instance?: typeof INSTANCES[number]) => {
    const { topics, messages } = buildMessages({
      document, scope: { instanceIds: ['alpha'], instance }, data: DATA, version: '1.0.0', period: '168h',
    });
    expect(messages.map(({ topic }) => topic).sort()).toEqual([...topics].sort());
    expect(messages.every(({ retain }) => retain)).toBe(true);
    return Object.fromEntries(messages.map(({ topic, payload }) => [topic, JSON.parse(payload)]));
  };

  const messages = build(createDocument());
  expect(Object.keys(messages)).toHaveLength(16);
  expect(messages['crowdsec/alerts']).toEqual({ count: 5, simulated: 1, period: '168h' });
  expect(messages['crowdsec/decisions']).toEqual({ count: 3, simulated: 0 });
  expect(messages['crowdsec/top/ips']).toEqual({ entries: [{ label: '192.0.2.1', value: '192.0.2.1', count: 4 }], period: '168h' });
  expect(messages['homeassistant/sensor/crowdsec_web_ui_0a1b2c3d/alerts/config']).toEqual({
    device: { identifiers: ['crowdsec_web_ui_0a1b2c3d'], name: 'CrowdSec', manufacturer: 'CrowdSec Web UI', sw_version: '1.0.0' },
    origin: { name: 'crowdsec-web-ui', sw_version: '1.0.0', support_url: expect.any(String) },
    unique_id: 'crowdsec_web_ui_0a1b2c3d_alerts',
    default_entity_id: 'sensor.crowdsec_alerts',
    name: 'Alerts',
    icon: 'mdi:shield-alert-outline',
    state_topic: 'crowdsec/alerts',
    value_template: '{{ value_json.count }}',
    json_attributes_topic: 'crowdsec/alerts',
    availability_topic: 'crowdsec/status',
    payload_available: 'online',
    payload_not_available: 'offline',
    qos: 1,
    state_class: 'measurement',
  });
  expect(messages['homeassistant/sensor/crowdsec_web_ui_0a1b2c3d/top_ips/config']).not.toHaveProperty('state_class');

  const ofInstance = build(createDocument({ publishing: { ...DEFAULT_MQTT_PUBLISHING, topLists: [], decisions: false } }), INSTANCES[1]);
  expect(ofInstance).toEqual({
    'crowdsec/instances/edge-2/alerts': { count: 5, simulated: 1, period: '168h' },
    'homeassistant/sensor/crowdsec_web_ui_0a1b2c3d/edge-2_alerts/config': expect.objectContaining({
      device: expect.objectContaining({
        identifiers: ['crowdsec_web_ui_0a1b2c3d_edge-2'], name: 'CrowdSec Edge', via_device: 'crowdsec_web_ui_0a1b2c3d',
      }),
      default_entity_id: 'sensor.crowdsec_edge_2_alerts',
      state_topic: 'crowdsec/instances/edge-2/alerts',
    }),
  });

  const withoutHomeAssistant = createDocument();
  withoutHomeAssistant.homeAssistant.enabled = false;
  expect(Object.keys(build(withoutHomeAssistant)).some((topic) => topic.startsWith('homeassistant/'))).toBe(false);
});
