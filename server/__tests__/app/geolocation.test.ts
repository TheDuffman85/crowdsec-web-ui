import { describe, expect, test, vi } from 'vitest';
import path from 'path';
import type { DashboardMapLayersResponse } from '../../../shared/contracts';
import type { AttackLocationResolver } from '../../attack-location-geocoder';
import { CrowdsecDatabase } from '../../database';
import { parseIpValue, type IpGeolocation, type IpGeolocator } from '../../ip-geolocation';
import { DatabaseSyncWorker } from '../../sync-worker-client';
import { createController, destroyTempDir, sampleAlert, seedAlert, tempDir } from './harness';

const ipDatabase: Record<string, IpGeolocation> = {
  '9.9.9.9': { countryCode: 'CH', latitude: 47.37, longitude: 8.54, city: 'Zurich', region: 'Zurich', asName: 'Quad9', asNumber: '19281' },
  '203.0.113.5': { countryCode: 'NL', latitude: 52.37, longitude: 4.89, city: 'Amsterdam', asName: 'Example NL', asNumber: '64501' },
  '198.51.100.0': { countryCode: 'US', latitude: 40.71, longitude: -74.0, city: 'New York' },
};

const ipGeolocator: IpGeolocator = {
  lookup: (value) => ipDatabase[parseIpValue(value)?.address || ''] ?? null,
  status: () => ({ available: true, databases: [], attributions: ['db-ip'] }),
  version: () => 'test-db',
};

// GeoNames names the instance location.
const attackLocationResolver: AttackLocationResolver = {
  resolve: async (locations) => locations.map((location) => (
    location.latitude === 52.52 ? { ...location, countryCode: 'DE', city: 'Berlin', region: 'State of Berlin' } : location
  )),
};

const locationEnv = {
  CONFIG_INSTANCE_ID: 'default',
  CONFIG_INSTANCE_NAME: 'CrowdSec',
  CONFIG_INSTANCE_LAPI_URL: 'http://crowdsec:8080',
  CONFIG_INSTANCE_LOCATION_LATITUDE: '52.52',
  CONFIG_INSTANCE_LOCATION_LONGITUDE: '13.405',
};

describe('IP geolocation', () => {
  test('sync persists all decision locations when the city database recovers mid-blocklist', async () => {
    const blocklist = sampleAlert({
      source: { scope: 'lists:example', value: '0.0.0.0' },
      decisions: ['203.0.113.5', '9.9.9.9'].map((value, id) => ({
        id: id + 1, type: 'ban', value, scope: 'Ip', duration: '4h', origin: 'cscli', simulated: false,
      })),
    });
    let recover = false;
    let available = false;
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const syncWorker = new DatabaseSyncWorker({ dbPath: database.cachePath });
    const persistAlerts = vi.spyOn(syncWorker, 'persistAlerts');
    const { controller } = createController({
      database,
      syncWorker,
      ipGeolocator: {
        ...ipGeolocator,
        version: () => available ? 'city+asn' : 'asn',
        lookup(address) {
          if (recover && address === '9.9.9.9') available = true;
          return available ? ipDatabase[address] : { asName: ipDatabase[address].asName };
        },
      },
      env: { CROWDSEC_LOOKBACK_PERIOD: '1d', CROWDSEC_REFRESH_INTERVAL: '0' },
      fetchResolver: (url) => url.includes('/v1/alerts?') ? Response.json([blocklist]) : undefined,
    });
    const countries = () => database.db.prepare('SELECT country FROM decisions ORDER BY upstream_id').all();
    const refresh = async () => {
      persistAlerts.mockClear();
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full' }),
      }));
      expect(response.status).toBe(200);
      return persistAlerts.mock.calls.flatMap(([mutations]) => mutations);
    };

    try {
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
      expect(countries()).toEqual([{ country: null }, { country: null }]);
      recover = true;
      expect(await refresh()).toHaveLength(1);
      expect(countries()).toEqual([{ country: 'NL' }, { country: 'CH' }]);
      expect(await refresh()).toEqual([]);
    } finally {
      controller.stopBackgroundTasks();
      syncWorker.close();
      database.close();
      destroyTempDir();
    }
  });

  test('sync fills locations CrowdSec left empty without re-persisting unchanged alerts', async () => {
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const decision = (id: number, value: string, scope = 'Ip') => ({
      id, type: 'ban', value, scope, duration: '4h', origin: 'cscli', scenario: 'manual/web-ui', simulated: false,
    });
    const manual = sampleAlert({
      id: 1, uuid: 'alert-1', created_at: at(5), scenario: 'manual/web-ui', events: [],
      source: { scope: 'ip', value: '9.9.9.9', latitude: 0, longitude: 0 },
      decisions: [decision(10, '9.9.9.9')],
    });
    const local = sampleAlert({
      id: 2, uuid: 'alert-2', created_at: at(4), events: [],
      source: { scope: 'Ip', ip: '10.1.2.3', value: '10.1.2.3' },
      decisions: [decision(20, '10.1.2.3')],
    });
    const blocklist = sampleAlert({
      id: 3, uuid: 'alert-3', created_at: at(3), scenario: 'lists:example', events: [],
      source: { scope: 'lists:example', value: '0.0.0.0' },
      decisions: [decision(30, '203.0.113.5'), decision(31, '198.51.100.0/24', 'Range')],
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const syncWorker = new DatabaseSyncWorker({ dbPath: database.cachePath });
    const persistAlerts = vi.spyOn(syncWorker, 'persistAlerts');
    const { controller } = createController({
      database,
      syncWorker,
      ipGeolocator,
      attackLocationResolver,
      env: { CROWDSEC_LOOKBACK_PERIOD: '1d', CROWDSEC_REFRESH_INTERVAL: '0', ...locationEnv },
      fetchResolver: (url) => url.includes('/v1/alerts?') ? Response.json([manual, local, blocklist]) : undefined,
    });
    const alertRow = (id: string) => database.db.prepare(
      'SELECT country, as_name, latitude, longitude, city, region, metadata_hash FROM alerts WHERE upstream_id = ?',
    ).get(id) as Record<string, unknown>;
    const decisionRow = (id: string) => database.db.prepare(
      'SELECT country, as_name, city FROM decisions WHERE upstream_id = ?',
    ).get(id) as Record<string, unknown>;

    try {
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'))).status).toBe(200);
      expect(alertRow('1')).toMatchObject({ country: 'CH', as_name: 'Quad9', latitude: 47.37, longitude: 8.54, city: 'Zurich' });
      expect(decisionRow('10')).toEqual({ country: 'CH', as_name: 'Quad9', city: 'Zurich' });
      expect(alertRow('2')).toMatchObject({ country: 'DE', as_name: null, latitude: 52.52, longitude: 13.405, city: 'Berlin' });
      expect(decisionRow('20')).toEqual({ country: 'DE', as_name: null, city: 'Berlin' });
      expect(alertRow('3')).toMatchObject({ country: null, latitude: null });
      expect(decisionRow('30')).toEqual({ country: 'NL', as_name: 'Example NL', city: 'Amsterdam' });
      expect(decisionRow('31')).toEqual({ country: 'US', as_name: null, city: 'New York' });

      const alertsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50&q=country%3DDE'));
      expect((await alertsResponse.json() as { data: Array<{ id: number }> }).data.map((alert) => alert.id)).toEqual([2]);

      // The lookups repeat with the same result, so a full refresh writes nothing.
      const hashes = ['1', '2', '3'].map((id) => alertRow(id).metadata_hash);
      persistAlerts.mockClear();
      const refresh = await controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full' }),
      }));
      expect(refresh.status).toBe(200);
      expect(persistAlerts.mock.calls.flatMap(([mutations]) => mutations)).toEqual([]);
      expect(['1', '2', '3'].map((id) => alertRow(id).metadata_hash)).toEqual(hashes);
    } finally {
      controller.stopBackgroundTasks();
      syncWorker.close();
      database.close();
      destroyTempDir();
    }
  });

  test('map layers place allowlist entries and instances and flag entries that still raise events', async () => {
    const { controller, database } = createController({
      ipGeolocator,
      attackLocationResolver,
      env: locationEnv,
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    const stopAt = new Date(Date.now() + 60 * 60_000).toISOString();
    seedAlert(database, sampleAlert({
      id: 1, uuid: 'alert-1', source: { scope: 'Ip', ip: '9.9.9.9', value: '9.9.9.9', cn: 'CH' },
      decisions: [{ id: 10, type: 'ban', value: '9.9.9.9', duration: '1h', stop_at: stopAt, origin: 'crowdsec', simulated: false }],
    }));
    seedAlert(database, sampleAlert({
      id: 2, uuid: 'alert-2', source: { scope: 'Ip', ip: '10.1.2.3', value: '10.1.2.3' },
      decisions: [{ id: 20, type: 'ban', value: '10.1.2.3', duration: '1h', stop_at: stopAt, origin: 'crowdsec', simulated: false }],
    }));
    // CrowdSec located 203.0.113.5 in Paris; the database says Amsterdam.
    seedAlert(database, sampleAlert({
      id: 3, uuid: 'alert-3', source: { scope: 'Ip', ip: '203.0.113.5', value: '203.0.113.5', cn: 'FR', latitude: 48.85, longitude: 2.35 },
      decisions: [],
    }));
    database.replaceAllowlists('default', [{
      name: 'office',
      console_managed: false,
      items: [
        { value: '9.9.9.9', expiration: null },
        { value: '10.0.0.0/8', expiration: null },
        { value: '198.51.100.0/24', expiration: stopAt },
        { value: '192.0.2.99', expiration: '2020-01-01T00:00:00.000Z' },
        { value: '192.0.2.1', expiration: null },
        { value: '203.0.113.5', expiration: null },
      ],
    }, {
      // The same range in a second allowlist must not count its activity twice.
      name: 'vpn',
      console_managed: false,
      items: [{ value: '10.0.0.0/8', expiration: null }],
    }], JSON.stringify({ status: 'available' }));

    try {
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/map-layers'));
      expect(response.status).toBe(200);
      const layers = await response.json() as DashboardMapLayersResponse;
      expect(layers.instances).toEqual([{
        instanceId: 'default', name: 'CrowdSec', latitude: 52.52, longitude: 13.405,
        city: 'Berlin', region: 'State of Berlin', countryCode: 'DE',
        localAlerts: 1, localDecisions: 1, localAllowlistEntries: 2,
      }]);
      expect(layers.ipGeolocation).toEqual({ available: true, attributions: ['db-ip'] });
      // The expired entry is left out; 192.0.2.1 is unknown to the database.
      expect(layers.unlocatedAllowlistEntries).toBe(1);
      // Groups with more flagged entries come first.
      expect(layers.allowlists).toEqual([
        expect.objectContaining({
          latitude: 52.52, longitude: 13.405, count: 2, rangeCount: 2, flaggedCount: 2, local: true, countryCode: 'DE',
          entries: [
            { value: '10.0.0.0/8', allowlist: 'office', instanceId: 'default', alerts: 1, activeDecisions: 1 },
            { value: '10.0.0.0/8', allowlist: 'vpn', instanceId: 'default', alerts: 1, activeDecisions: 1 },
          ],
        }),
        expect.objectContaining({
          latitude: 47.37, longitude: 8.54, count: 1, rangeCount: 0, flaggedCount: 1, local: false, countryCode: 'CH',
          entries: [{ value: '9.9.9.9', allowlist: 'office', instanceId: 'default', alerts: 1, activeDecisions: 1 }],
        }),
        expect.objectContaining({
          latitude: 48.85, longitude: 2.35, count: 1, flaggedCount: 1, local: false, countryCode: 'FR',
          entries: [{ value: '203.0.113.5', allowlist: 'office', instanceId: 'default', alerts: 1, activeDecisions: 0 }],
        }),
        expect.objectContaining({
          latitude: 40.71, longitude: -74, count: 1, rangeCount: 1, flaggedCount: 0, local: false,
          entries: [{ value: '198.51.100.0/24', allowlist: 'office', instanceId: 'default', alerts: 0, activeDecisions: 0 }],
        }),
      ]);

      const unknown = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/map-layers?instance=missing'));
      expect(unknown.status).toBe(404);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('map layers match host prefixes and nested ranges and skip placeholder sources', async () => {
    const { controller, database } = createController({
      ipGeolocator,
      attackLocationResolver,
      env: locationEnv,
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    const stopAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const ban = (id: number, value: string, scope = 'Ip') => ({
      id, type: 'ban', value, scope, duration: '1h', stop_at: stopAt, origin: 'crowdsec', simulated: false,
    });
    seedAlert(database, sampleAlert({
      id: 1, uuid: 'alert-1', source: { scope: 'Ip', ip: '10.1.2.3', value: '10.1.2.3' },
      decisions: [ban(10, '10.1.2.3')],
    }));
    seedAlert(database, sampleAlert({
      id: 2, uuid: 'alert-2', source: { scope: 'Ip', ip: 'fd00::1', value: 'fd00::1' },
      decisions: [],
    }));
    // A narrower range and the very same range are both covered, each counted once.
    seedAlert(database, sampleAlert({
      id: 3, uuid: 'alert-3', scenario: 'manual/web-ui', source: { scope: 'Range', range: '10.2.0.0/16', value: '10.2.0.0/16' },
      decisions: [ban(30, '10.2.0.0/16', 'Range'), ban(31, '10.0.0.0/8', 'Range')],
    }));
    // CrowdSec located 203.0.113.5 in Paris; the allowlist names it as a /32.
    seedAlert(database, sampleAlert({
      id: 5, uuid: 'alert-5', source: { scope: 'Ip', ip: '203.0.113.5', value: '203.0.113.5', cn: 'FR', latitude: 48.85, longitude: 2.35 },
      decisions: [],
    }));
    // Blocklist imports use 0.0.0.0 as a placeholder source.
    seedAlert(database, sampleAlert({
      id: 4, uuid: 'alert-4', scenario: 'lists:example', source: { scope: 'lists:example', value: '0.0.0.0', ip: '0.0.0.0' },
      decisions: [],
    }));
    database.replaceAllowlists('default', [{
      name: 'office',
      console_managed: false,
      items: [
        { value: '10.0.0.0/8', expiration: null },
        { value: '10.1.2.3/32', expiration: null },
        { value: 'FD00:0::1/128', expiration: null },
        { value: '203.0.113.5/32', expiration: null },
      ],
    }], JSON.stringify({ status: 'available' }));

    try {
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/map-layers'));
      expect(response.status).toBe(200);
      const layers = await response.json() as DashboardMapLayersResponse;
      expect(layers.instances).toEqual([expect.objectContaining({
        localAlerts: 3, localDecisions: 3, localAllowlistEntries: 3,
      })]);
      expect(layers.allowlists).toEqual([
        expect.objectContaining({
          local: true, count: 3, rangeCount: 1, flaggedCount: 3,
          entries: [
            { value: '10.0.0.0/8', allowlist: 'office', instanceId: 'default', alerts: 2, activeDecisions: 3 },
            { value: '10.1.2.3/32', allowlist: 'office', instanceId: 'default', alerts: 1, activeDecisions: 1 },
            { value: 'FD00:0::1/128', allowlist: 'office', instanceId: 'default', alerts: 1, activeDecisions: 0 },
          ],
        }),
        expect.objectContaining({
          latitude: 48.85, longitude: 2.35, count: 1, rangeCount: 0, flaggedCount: 1, local: false, countryCode: 'FR',
          entries: [{ value: '203.0.113.5/32', allowlist: 'office', instanceId: 'default', alerts: 1, activeDecisions: 0 }],
        }),
      ]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });
});
