import { describe, expect, test, vi } from 'vitest';
import path from 'path';
import { CrowdsecDatabase } from '../../database';
import type { CreateAppOptions } from '../../app';
import { DatabaseSyncWorker } from '../../sync-worker-client';
import { parseGoDuration } from '../../utils/duration';
import {
  createController,
  destroyTempDir,
  sampleAlert,
  sampleImplicitSimulatedAlert,
  sampleRangeAlert,
  sampleSimulatedAlert,
  seedAlert,
  tempDir,
} from './harness';

describe('createApp synchronization consistency and pruning', () => {
  test.each([false, true])('uses alert creation time for decisions from long-running buckets (legacy cache: %s)', async (legacyCache) => {
    const createdAt = new Date(Date.now() - 10_000).toISOString();
    const startedAt = new Date(Date.now() - 18 * 60 * 60 * 1_000).toISOString();
    const explicitCreatedAt = new Date(Date.now() - 5_000).toISOString();
    const stopAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const alert = sampleAlert({
      created_at: createdAt,
      start_at: startedAt,
      stop_at: createdAt,
      scenario: 'ssh-persistent-bf',
      decisions: [
        { id: 10, type: 'ban', origin: 'crowdsec', value: '1.2.3.4', duration: '59m' },
        { id: 11, type: 'ban', origin: 'crowdsec', value: '1.2.3.4', created_at: explicitCreatedAt, stop_at: stopAt },
      ],
    });
    const { controller, database } = createController({
      env: { CROWDSEC_LOOKBACK_PERIOD: '1d', CROWDSEC_REFRESH_INTERVAL: '0' },
      fetchResolver: (url) => url.includes('/v1/alerts?') ? Response.json([alert]) : undefined,
    });

    try {
      if (legacyCache) {
        // Reproduce the old cached timestamp and unversioned metadata hash.
        seedAlert(database, alert);
        const hash = database.getAlertDecisionSnapshot(1, 'default')!.metadata_hash!;
        database.db.prepare('UPDATE alerts SET metadata_hash = ?').run(hash.split(':').at(-1)!);
        database.db.prepare('UPDATE decisions SET created_at = ? WHERE upstream_id = ?').run(startedAt, '10');
        expect(database.db.prepare('SELECT created_at FROM decisions WHERE upstream_id = ?').get('10'))
          .toEqual({ created_at: startedAt });
      }

      const response = await controller.fetch(new Request(
        'http://localhost/crowdsec/api/decisions?page=1&page_size=50&hide_duplicates=false&include_expired=true',
      ));
      expect(response.status).toBe(200);
      const body = await response.json() as { data: Array<{ id: number; created_at: string }> };
      expect(body.data).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 10, created_at: createdAt }),
        expect.objectContaining({ id: 11, created_at: explicitCreatedAt }),
      ]));
      expect(database.db.prepare('SELECT created_at FROM decisions WHERE upstream_id = ?').get('10'))
        .toEqual({ created_at: createdAt });
      // Alert history still uses bucket start time to match LAPI window filters.
      expect(database.db.prepare('SELECT created_at FROM alerts WHERE upstream_id = ?').get('1'))
        .toEqual({ created_at: startedAt });
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('copies the latest known country and AS onto manual alerts without re-persisting them on later syncs', async () => {
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    const olderEnriched = sampleAlert({
      id: 1, uuid: 'alert-1', created_at: at(30), decisions: [],
      source: { scope: 'Ip', ip: '1.2.3.4', value: '1.2.3.4', cn: 'FR', as_name: 'Old AS', latitude: 48.85, longitude: 2.35 },
    });
    const enriched = sampleAlert({
      id: 2, uuid: 'alert-2', created_at: at(20), decisions: [],
      source: { scope: 'Ip', ip: '1.2.3.4', value: '1.2.3.4', cn: 'CA', as_name: 'GOOGLE-CLOUD-PLATFORM', as_number: '396982', range: '1.2.0.0/16', latitude: 43.65, longitude: -79.38 },
    });
    // Like LAPI returns a `cscli decisions add` or web UI alert: unknown fields are empty.
    const manual = sampleAlert({
      id: 3, uuid: 'alert-3', created_at: at(1), scenario: 'manual/web-ui', message: 'Manual decision from Web UI: abuse', events: [],
      source: { scope: 'ip', value: '1.2.3.4', cn: '', as_name: '', as_number: '', range: '', latitude: 0, longitude: 0 },
      decisions: [{ id: 30, type: 'ban', value: '1.2.3.4', duration: '4h', origin: 'cscli', scenario: 'manual/web-ui', simulated: false }],
    });
    const unknownManual = sampleAlert({
      id: 4, uuid: 'alert-4', created_at: at(1), scenario: 'manual/web-ui', events: [],
      source: { scope: 'ip', value: '9.9.9.9' },
      decisions: [{ id: 40, type: 'ban', value: '9.9.9.9', duration: '4h', origin: 'cscli', scenario: 'manual/web-ui', simulated: false }],
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const syncWorker = new DatabaseSyncWorker({ dbPath: database.cachePath });
    const persistAlerts = vi.spyOn(syncWorker, 'persistAlerts');
    const { controller } = createController({
      database,
      syncWorker,
      env: { CROWDSEC_LOOKBACK_PERIOD: '1d', CROWDSEC_REFRESH_INTERVAL: '0' },
      fetchResolver: (url) => url.includes('/v1/alerts?') ? Response.json([olderEnriched, enriched, manual, unknownManual]) : undefined,
    });
    const row = (table: 'alerts' | 'decisions', id: string) => database.db.prepare(
      `SELECT country, as_name${table === 'alerts' ? ', source_as_number, source_range, latitude, longitude, metadata_hash' : ''} FROM ${table} WHERE upstream_id = ?`,
    ).get(id) as Record<string, unknown>;

    try {
      // The first import fills the manual alert from the newest enriched alert of the same batch.
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'))).status).toBe(200);
      const manualRow = row('alerts', '3');
      expect(manualRow).toMatchObject({
        country: 'CA', as_name: 'GOOGLE-CLOUD-PLATFORM', source_as_number: '396982',
        source_range: '1.2.0.0/16', latitude: 43.65, longitude: -79.38,
      });
      expect(row('decisions', '30')).toEqual({ country: 'CA', as_name: 'GOOGLE-CLOUD-PLATFORM' });
      expect(row('alerts', '4')).toMatchObject({ country: null, as_name: null });

      // A full refresh compares every alert again; unchanged LAPI data compares
      // equal, so nothing is written again.
      persistAlerts.mockClear();
      const refresh = await controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full' }),
      }));
      expect(refresh.status).toBe(200);
      const persisted = persistAlerts.mock.calls.flatMap(([mutations]) => mutations.map((mutation) => String(mutation.alert?.$id ?? mutation.alertId)));
      expect(persisted).toEqual([]);
      expect(row('alerts', '3').metadata_hash).toBe(manualRow.metadata_hash);
    } finally {
      controller.stopBackgroundTasks();
      syncWorker.close();
      database.close();
      destroyTempDir();
    }
  });

  test('repairs manual alerts cached without country and AS on their next sync', async () => {
    const enriched = sampleAlert({ id: 1, uuid: 'alert-1', created_at: new Date(Date.now() - 20 * 60_000).toISOString(), decisions: [] });
    const manual = sampleAlert({
      id: 2, uuid: 'alert-2', scenario: 'manual/web-ui', events: [], source: { scope: 'ip', value: '1.2.3.4' },
      decisions: [{ id: 20, type: 'ban', value: '1.2.3.4', duration: '4h', origin: 'cscli', scenario: 'manual/web-ui', simulated: false }],
    });
    const { controller, database } = createController({
      env: { CROWDSEC_LOOKBACK_PERIOD: '1d', CROWDSEC_REFRESH_INTERVAL: '0' },
      fetchResolver: (url) => url.includes('/v1/alerts?') ? Response.json([enriched, manual]) : undefined,
    });
    seedAlert(database, enriched);
    seedAlert(database, manual);
    expect(database.db.prepare('SELECT country FROM decisions WHERE upstream_id = ?').get('20')).toEqual({ country: null });

    try {
      // Startup reconciles the existing cache with LAPI.
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'))).status).toBe(200);
      expect(database.db.prepare('SELECT country, as_name FROM alerts WHERE upstream_id = ?').get('2')).toEqual({ country: 'DE', as_name: 'Hetzner' });
      expect(database.db.prepare('SELECT country, as_name FROM decisions WHERE upstream_id = ?').get('20')).toEqual({ country: 'DE', as_name: 'Hetzner' });
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('keeps alerts and decisions endpoints consistent when sync repairs stale cached decisions', async () => {
    const createdAt = new Date().toISOString();
    const stopAt = new Date(Date.now() + 30 * 60 * 1_000).toISOString();
    const syncedAlert = sampleAlert({
      id: 200,
      uuid: 'alert-200',
      created_at: createdAt,
      source: {
        ip: '2.2.2.2',
        value: '2.2.2.2',
        cn: 'DE',
        as_name: 'Hetzner',
      },
      events: [
        { meta: [{ key: 'target_fqdn', value: 'api.example.test' }] },
        { meta: [{ key: 'target_host', value: 'admin.example.test' }] },
        { meta: [{ key: 'target_fqdn', value: 'api.example.test' }] },
        { meta: [{ key: 'service', value: 'ssh' }] },
        { meta: [{ key: 'target_fqdn', value: 'api.example.test' }] },
      ],
      decisions: [
        {
          id: 2001,
          type: 'ban',
          value: '2.2.2.2',
          duration: '30m',
          stop_at: stopAt,
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
      simulated: false,
    });

    const { controller, database } = createController({
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
      },
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          return Response.json([syncedAlert]);
        }
        return undefined;
      },
    });

    seedAlert(database, syncedAlert);
    database.insertDecision({
      $id: '2999',
      $uuid: '2999',
      $alert_id: 200,
      $created_at: createdAt,
      $stop_at: new Date(Date.now() + 45 * 60 * 1_000).toISOString(),
      $value: '2.2.2.2',
      $type: 'ban',
      $origin: 'manual',
      $scenario: 'crowdsecurity/ssh-bf',
      $raw_data: JSON.stringify({
        id: 2999,
        created_at: createdAt,
        scenario: 'crowdsecurity/ssh-bf',
        value: '2.2.2.2',
        stop_at: new Date(Date.now() + 45 * 60 * 1_000).toISOString(),
        type: 'ban',
        origin: 'manual',
        country: 'DE',
        as: 'Hetzner',
        target: 'ssh',
        alert_id: 200,
        simulated: false,
      }),
    });

    const alertsResponse = await controller.fetch(new Request(
      'http://localhost/crowdsec/api/alerts?page=1&page_size=50&include_decisions=false',
    ));
    expect(alertsResponse.status).toBe(200);
    const alertsJson = await alertsResponse.json() as {
      data: Array<{
        id: number;
        target?: string;
        target_count?: number;
        decisions: unknown[];
        decision_summary: { active_count: number; expired_count: number };
      }>;
    };
    const alertRow = alertsJson.data.find((alert) => alert.id === 200);
    expect(alertRow).toMatchObject({
      target: 'api.example.test',
      target_count: 3,
      decisions: [],
      decision_summary: { active_count: 1, expired_count: 0 },
    });

    const decisionsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions?page=1&page_size=50&alert_id=200&include_expired=true'));
    expect(decisionsResponse.status).toBe(200);
    const decisionsJson = await decisionsResponse.json() as {
      data: Array<{ id: number; detail: { target?: string; target_count?: number } }>;
      pagination: { total: number };
    };
    expect(decisionsJson.pagination.total).toBe(1);
    expect(decisionsJson.data.map((decision) => decision.id)).toEqual([2001]);
    expect(decisionsJson.data[0]?.detail).toMatchObject({
      target: 'api.example.test',
      target_count: 3,
    });
    expect(database.getDecisionById('2999')).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('removes stale decisions during scheduled window reconciliation and updates alert payloads to match', async () => {
    const createdAt = new Date(Date.now() - 30_000).toISOString();
    const initialStopAt = new Date(Date.now() + 30 * 60 * 1_000).toISOString();
    const staleStopAt = new Date(Date.now() + 45 * 60 * 1_000).toISOString();
    const initialAlert = sampleAlert({
      id: 210,
      uuid: 'alert-210',
      created_at: createdAt,
      source: {
        ip: '3.3.3.3',
        value: '3.3.3.3',
        cn: 'US',
        as_name: 'DigitalOcean',
      },
      decisions: [
        {
          id: 2101,
          type: 'ban',
          value: '3.3.3.3',
          duration: '30m',
          stop_at: initialStopAt,
          origin: 'manual',
          scenario: 'crowdsecurity/http-probing',
          simulated: false,
        },
        {
          id: 2102,
          type: 'ban',
          value: '3.3.3.3',
          duration: '45m',
          stop_at: staleStopAt,
          origin: 'manual',
          scenario: 'crowdsecurity/http-probing',
          simulated: false,
        },
      ],
      simulated: false,
    });
    const refreshedAlert = sampleAlert({
      id: 210,
      uuid: 'alert-210',
      created_at: createdAt,
      source: initialAlert.source,
      decisions: [
        {
          id: 2101,
          type: 'ban',
          value: '3.3.3.3',
          duration: '30m',
          stop_at: initialStopAt,
          origin: 'manual',
          scenario: 'crowdsecurity/http-probing',
          simulated: false,
        },
      ],
      simulated: false,
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    seedAlert(database, initialAlert);
    const { controller } = createController({
      database,
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
      },
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date().toISOString(),
      },
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          return Response.json(new URL(url).searchParams.has('until') ? [refreshedAlert] : []);
        }
        return undefined;
      },
    });

    const refreshedAlertsResponse = await controller.fetch(new Request(
      'http://localhost/crowdsec/api/alerts?page=1&page_size=50&include_decisions=false',
    ));
    expect(refreshedAlertsResponse.status).toBe(200);
    const refreshedAlertsJson = await refreshedAlertsResponse.json() as {
      data: Array<{ id: number; decisions: unknown[]; decision_summary: { active_count: number; expired_count: number } }>;
    };
    const refreshedAlertRow = refreshedAlertsJson.data.find((alert) => alert.id === 210);
    expect(refreshedAlertRow).toMatchObject({
      decisions: [],
      decision_summary: { active_count: 1, expired_count: 0 },
    });

    const refreshedDecisionsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions?page=1&page_size=50&alert_id=210&include_expired=true'));
    expect(refreshedDecisionsResponse.status).toBe(200);
    const refreshedDecisionsJson = await refreshedDecisionsResponse.json() as {
      data: Array<{ id: number }>;
      pagination: { total: number };
    };
    expect(refreshedDecisionsJson.pagination.total).toBe(1);
    expect(refreshedDecisionsJson.data.map((decision) => decision.id)).toEqual([2101]);
    expect(database.getDecisionById('2102')).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('prunes cached alerts missing from a successful historical sync window', async () => {
    const createdAt = new Date(Date.now() - 30_000).toISOString();
    const syncedAlert = sampleAlert({
      id: 220,
      uuid: 'alert-220',
      created_at: createdAt,
      decisions: [
        {
          id: 2201,
          type: 'ban',
          value: '4.4.4.4',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });
    const staleAlert = sampleAlert({
      id: 221,
      uuid: 'alert-221',
      created_at: createdAt,
      decisions: [
        {
          id: 2211,
          type: 'ban',
          value: '5.5.5.5',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });

    const { controller, database } = createController({
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          return Response.json([syncedAlert]);
        }
        return undefined;
      },
    });

    seedAlert(database, syncedAlert);
    seedAlert(database, staleAlert);

    const alertsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
    expect(alertsResponse.status).toBe(200);
    const alertsJson = await alertsResponse.json() as {
      data: Array<{ id: number }>;
      pagination: { total: number };
    };

    expect(alertsJson.pagination.total).toBe(1);
    expect(alertsJson.data.map((alert) => alert.id)).toEqual([220]);
    expect(database.getAlertsSince(new Date(Date.now() - 60_000).toISOString())).toHaveLength(1);
    expect(database.getDecisionById('2201')).not.toBeNull();
    expect(database.getDecisionById('2211')).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('does not prune cached alerts when historical sync has a partial scope failure', async () => {
    const createdAt = new Date(Date.now() - 30_000).toISOString();
    const syncedAlert = sampleAlert({
      id: 240,
      uuid: 'alert-240',
      created_at: createdAt,
      decisions: [
        {
          id: 2401,
          type: 'ban',
          value: '7.7.7.7',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });
    const cachedOnlyAlert = sampleAlert({
      id: 241,
      uuid: 'alert-241',
      created_at: createdAt,
      decisions: [
        {
          id: 2411,
          type: 'ban',
          value: '8.8.8.8',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });

    const { controller, database } = createController({
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?') && url.includes('scope=ip')) {
          throw new Error('ip scope failed');
        }
        if (url.includes('/v1/alerts?')) {
          return Response.json([syncedAlert]);
        }
        return undefined;
      },
    });

    seedAlert(database, syncedAlert);
    seedAlert(database, cachedOnlyAlert);

    const alertsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
    expect(alertsResponse.status).toBe(200);
    const alertsJson = await alertsResponse.json() as {
      data: Array<{ id: number }>;
      pagination: { total: number };
    };

    expect(alertsJson.pagination.total).toBe(2);
    expect(alertsJson.data.map((alert) => alert.id).sort()).toEqual([240, 241]);
    expect(database.getDecisionById('2411')).not.toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('does not prune a cached alert when LAPI returns its record without an ID', async () => {
    const createdAt = new Date(Date.now() - 30_000).toISOString();
    const syncedAlert = sampleAlert({
      id: 240,
      uuid: 'alert-240',
      created_at: createdAt,
      decisions: [
        {
          id: 2401,
          type: 'ban',
          value: '7.7.7.7',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });
    const cachedOnlyAlert = sampleAlert({
      id: 241,
      uuid: 'alert-241',
      created_at: createdAt,
      decisions: [
        {
          id: 2411,
          type: 'ban',
          value: '8.8.8.8',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { controller, database } = createController({
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          // The cached alert is still in LAPI, but its record cannot be matched to it.
          const { id: _id, ...cachedOnlyWithoutId } = cachedOnlyAlert;
          return Response.json([syncedAlert, cachedOnlyWithoutId]);
        }
        return undefined;
      },
    });

    seedAlert(database, syncedAlert);
    seedAlert(database, cachedOnlyAlert);

    const alertsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
    expect(alertsResponse.status).toBe(200);
    const alertsJson = await alertsResponse.json() as {
      data: Array<{ id: number }>;
      pagination: { total: number };
    };

    expect(alertsJson.pagination.total).toBe(2);
    expect(alertsJson.data.map((alert) => alert.id).sort()).toEqual([240, 241]);
    expect(database.getDecisionById('2411')).not.toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    errorSpy.mockRestore();
    destroyTempDir();
  });

  test('does not prune a cached alert when LAPI returns its record without a time', async () => {
    const createdAt = new Date(Date.now() - 30_000).toISOString();
    const syncedAlert = sampleAlert({
      id: 240,
      uuid: 'alert-240',
      created_at: createdAt,
      decisions: [
        {
          id: 2401,
          type: 'ban',
          value: '7.7.7.7',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });
    const cachedOnlyAlert = sampleAlert({
      id: 241,
      uuid: 'alert-241',
      created_at: createdAt,
      decisions: [
        {
          id: 2411,
          type: 'ban',
          value: '8.8.8.8',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { controller, database } = createController({
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          // The cached alert is still in LAPI, but its record cannot be placed in a window.
          const { created_at: _createdAt, ...cachedOnlyWithoutTime } = cachedOnlyAlert;
          return Response.json([syncedAlert, cachedOnlyWithoutTime]);
        }
        return undefined;
      },
    });

    seedAlert(database, syncedAlert);
    seedAlert(database, cachedOnlyAlert);

    const alertsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
    expect(alertsResponse.status).toBe(200);
    const alertsJson = await alertsResponse.json() as {
      data: Array<{ id: number }>;
      pagination: { total: number };
    };

    expect(alertsJson.pagination.total).toBe(2);
    expect(alertsJson.data.map((alert) => alert.id).sort()).toEqual([240, 241]);
    expect(database.getDecisionById('2411')).not.toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    errorSpy.mockRestore();
    destroyTempDir();
  });

  test('uses replay alert start time for cache history, visibility, and dashboard buckets', async () => {
    const replayStartMs = Date.now() - 2 * 24 * 60 * 60 * 1_000;
    const replayStartAt = new Date(replayStartMs).toISOString();
    const replayCreatedAt = new Date().toISOString();
    const replayStopAt = new Date(replayStartMs + 30 * 60 * 1_000).toISOString();
    const replayAlert = sampleAlert({
      id: 242,
      uuid: 'alert-242',
      created_at: replayCreatedAt,
      start_at: replayStartAt,
      stop_at: replayStopAt,
      decisions: [
        {
          id: 2421,
          type: 'ban',
          value: '10.10.10.10',
          duration: '30m',
          stop_at: replayStopAt,
          origin: 'crowdsec',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });

    const { controller, database } = createController({
      env: {
        CROWDSEC_LOOKBACK_PERIOD: '72h',
        CROWDSEC_ALERT_SYNC_CHUNK: '24h',
      },
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          const params = new URL(url).searchParams;
          const sinceMs = parseGoDuration(params.get('since'));
          const untilMs = parseGoDuration(params.get('until') || '0s');
          const requestNow = Date.now();
          const windowStart = requestNow - sinceMs;
          const windowEnd = requestNow - untilMs;
          return Response.json(replayStartMs >= windowStart && replayStartMs < windowEnd ? [replayAlert] : []);
        }
        return undefined;
      },
    });

    const alertsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
    expect(alertsResponse.status).toBe(200);
    const alertsJson = await alertsResponse.json() as {
      data: Array<{ id: number; created_at: string }>;
      pagination: { total: number };
    };
    expect(alertsJson.pagination.total).toBe(1);
    expect(alertsJson.data).toEqual([
      expect.objectContaining({ id: 242, created_at: replayStartAt }),
    ]);

    const storedAlerts = database.db.query('SELECT id, created_at FROM alerts ORDER BY id').all() as Array<{ id: number; created_at: string }>;
    expect(storedAlerts).toEqual([{ id: 242, created_at: replayStartAt }]);

    const dashboardResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats?granularity=day'));
    expect(dashboardResponse.status).toBe(200);
    const dashboardJson = await dashboardResponse.json() as {
      series: { alertsHistory: Array<{ date: string; count: number }> };
    };
    expect(dashboardJson.series.alertsHistory).toEqual(
      expect.arrayContaining([expect.objectContaining({ date: replayStartAt.slice(0, 10), count: 1 })]),
    );

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('prunes stale cached alerts from the refreshed delta window without full lookback reconciliation', async () => {
    const createdAt = new Date().toISOString();
    const keptAlert = sampleAlert({
      id: 250,
      uuid: 'alert-250',
      created_at: createdAt,
      decisions: [],
    });
    const deletedAlert = sampleAlert({
      id: 251,
      uuid: 'alert-251',
      created_at: createdAt,
      decisions: [],
    });
    let phase: 'initial' | 'refresh' = 'initial';

    const { controller, database } = createController({
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
      },
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          return Response.json(phase === 'initial' ? [keptAlert, deletedAlert] : [keptAlert]);
        }
        return undefined;
      },
    });

    const initialResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
    expect(initialResponse.status).toBe(200);
    expect(((await initialResponse.json()) as { pagination: { total: number } }).pagination.total).toBe(2);

    phase = 'refresh';

    const refreshedResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
    expect(refreshedResponse.status).toBe(200);
    const refreshedJson = await refreshedResponse.json() as {
      data: Array<{ id: number }>;
      pagination: { total: number };
    };

    expect(refreshedJson.pagination.total).toBe(1);
    expect(refreshedJson.data.map((alert) => alert.id)).toEqual([250]);
    expect(database.getAlertsSince(new Date(Date.now() - 60_000).toISOString())).toHaveLength(1);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('imports a real LAPI alert created after one delta cutoff on the next overlapped refresh', async () => {
    vi.useFakeTimers();
    const firstCutoff = Date.parse('2026-07-15T13:10:02.116Z');
    vi.setSystemTime(firstCutoff);
    const lateAlert = sampleAlert({
      id: 252,
      uuid: 'alert-252',
      created_at: new Date(firstCutoff + 1_000).toISOString(),
      decisions: [{
        id: 2520,
        type: 'ban',
        value: '192.0.2.252',
        stop_at: new Date(firstCutoff + 60 * 60_000).toISOString(),
        origin: 'crowdsec',
        simulated: false,
      }],
    });
    let advancedPastFirstCutoff = false;
    const { controller, database } = createController({
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
      },
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date(firstCutoff - 30_000).toISOString(),
      },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        if (!advancedPastFirstCutoff) {
          // Emulate CrowdSec creating an alert while the first delta request is
          // in flight. The padded response may contain it, but the application
          // must not advance its authoritative cursor past the earlier cutoff.
          advancedPastFirstCutoff = true;
          vi.setSystemTime(firstCutoff + 2_000);
        }
        return Response.json([lateAlert]);
      },
    });

    try {
      const firstResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
      expect(firstResponse.status).toBe(200);
      expect(((await firstResponse.json()) as { pagination: { total: number } }).pagination.total).toBe(0);
      expect(database.getAlertDecisionSnapshot(252)).toBeNull();

      const secondResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
      expect(secondResponse.status).toBe(200);
      const secondJson = await secondResponse.json() as {
        data: Array<{ id: number }>;
        pagination: { total: number };
      };
      expect(secondJson.pagination.total).toBe(1);
      expect(secondJson.data.map((alert) => alert.id)).toEqual([252]);
      expect(database.getDecisionById('2520')).not.toBeNull();
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      vi.useRealTimers();
      destroyTempDir();
    }
  });

  test('prunes stale cached alerts only from a complete unfiltered reconciliation window', async () => {
    const createdAt = new Date(Date.now() - 30_000).toISOString();
    const keptAlert = sampleAlert({
      id: 260,
      uuid: 'alert-260',
      created_at: createdAt,
      decisions: [
        {
          id: 2601,
          type: 'ban',
          value: '11.11.11.11',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });
    const deletedActiveAlert = sampleAlert({
      id: 261,
      uuid: 'alert-261',
      created_at: createdAt,
      decisions: [
        {
          id: 2611,
          type: 'ban',
          value: '12.12.12.12',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    seedAlert(database, keptAlert);
    seedAlert(database, deletedActiveAlert);
    const { controller } = createController({
      database,
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
      },
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date().toISOString(),
      },
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          return Response.json(new URL(url).searchParams.has('until') ? [keptAlert] : []);
        }
        return undefined;
      },
    });

    const refreshedResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=50'));
    expect(refreshedResponse.status).toBe(200);
    const refreshedJson = await refreshedResponse.json() as {
      data: Array<{ id: number }>;
      pagination: { total: number };
    };

    expect(refreshedJson.pagination.total).toBe(1);
    expect(refreshedJson.data.map((alert) => alert.id)).toEqual([260]);
    expect(database.getDecisionById('2601')).not.toBeNull();
    expect(database.getDecisionById('2611')).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('deleting already removed LAPI resources still cleans up the local cache', async () => {
    const staleAlert = sampleAlert({
      id: 230,
      uuid: 'alert-230',
      decisions: [
        {
          id: 2301,
          type: 'ban',
          value: '6.6.6.6',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'manual',
          scenario: 'crowdsecurity/ssh-bf',
          simulated: false,
        },
      ],
    });

    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.endsWith('/v1/decisions/2301') && init?.method === 'DELETE') {
          return new Response('', { status: 404, statusText: 'Not Found' });
        }
        if (url.endsWith('/v1/alerts/230') && init?.method === 'DELETE') {
          return new Response('', { status: 404, statusText: 'Not Found' });
        }
        return undefined;
      },
    });

    seedAlert(database, staleAlert);
    await lapiClient.login();

    const deleteResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/230', { method: 'DELETE' }));
    expect(deleteResponse.status).toBe(200);
    expect(await deleteResponse.json()).toEqual(expect.objectContaining({
      requested_alerts: 1,
      requested_decisions: 1,
      deleted_alerts: 1,
      deleted_decisions: 1,
      failed: [],
    }));
    await vi.waitFor(() => {
      expect(database.getAlertDeletionTombstone('default\u0000230')?.completed_at).not.toBeNull();
    });
    expect(database.getAlertsSince(new Date(Date.now() - 60_000).toISOString())).toHaveLength(0);
    expect(database.getDecisionById('2301')).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });
 });
