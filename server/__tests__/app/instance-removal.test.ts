import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../../app';
import { createRuntimeConfig } from '../../config';
import { CrowdsecDatabase } from '../../database';
import { createDisabledIpGeolocator } from '../../ip-geolocation';
import { createAuthSessionCookie, sampleAlert, seedAlert } from './harness';

const API = 'http://localhost/api';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function auditEntries(logSpy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return logSpy.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith('[audit] '))
    .map((line) => JSON.parse(line.slice('[audit] '.length)) as Record<string, unknown>);
}

/**
 * A cache written while two instances were configured, "old" (the primary then) and "edge", both
 * with alert 1 and decision 10, opened after "old" was removed from the configuration. The cache
 * still holds the rows of "old", whose internal IDs equal their upstream IDs.
 */
function start(options: {
  /** Writes to the databases of the earlier run, before the app starts on them. */
  beforeStart?: (database: CrowdsecDatabase) => void;
  /** Starts with a new cache, as after cache.db was lost; state.db is kept. */
  loseCache?: boolean;
} = {}) {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-removal-test-'));
  const earlier = new CrowdsecDatabase({ dataDir: dir });
  earlier.setMeta('multi_instance_primary_id', 'old');
  const decision = (value: string) => ({ id: 10, type: 'ban', value, duration: '30m', origin: 'cscli' });
  seedAlert(earlier, sampleAlert({ id: 1, uuid: 'old-1', source: { ip: '6.6.6.6', value: '6.6.6.6' }, decisions: [decision('6.6.6.6')] } as never), 'old');
  seedAlert(earlier, sampleAlert({ id: 1, uuid: 'edge-1', source: { ip: '7.7.7.7', value: '7.7.7.7' }, decisions: [decision('7.7.7.7')] } as never), 'edge');
  options.beforeStart?.(earlier);
  const cachePath = earlier.cachePath;
  earlier.close();
  if (options.loseCache) {
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${cachePath}${suffix}`, { force: true });
  }
  const database = new CrowdsecDatabase({ dataDir: dir });

  const config = createRuntimeConfig({
    DB_DIR: dir,
    CROWDSEC_USER: 'watcher',
    CROWDSEC_PASSWORD: 'secret',
    CROWDSEC_REFRESH_INTERVAL: '1h',
    CROWDSEC_BOUNCER_PROPAGATION_DELAY: '0',
    AUTH_ENABLED: 'true',
  }, { defaultConfigFile: path.join(dir, 'config.yaml') });
  config.instances = [{ ...config.instances[0], id: 'edge', name: 'Edge', lapiUrl: 'http://edge:8080' }];
  const status = { isConnected: true, lastCheck: null, lastError: null, offline_since: null };
  const edge = {
    hasAuthConfig: () => true,
    hasToken: () => true,
    login: vi.fn(async () => true),
    updateStatus: vi.fn(),
    getStatus: () => ({ ...status }),
    heartbeat: vi.fn(async () => {}),
    sendUsageMetrics: vi.fn(async () => {}),
    fetchAlerts: vi.fn(async (): Promise<unknown[]> => []),
    fetchAllowlists: vi.fn(async (): Promise<unknown[]> => []),
    getAlertById: vi.fn(async () => ({ id: 1, created_at: new Date().toISOString(), source: { ip: '7.7.7.7', value: '7.7.7.7' }, decisions: [{ id: 10 }] })),
    deleteAlert: vi.fn(async () => ({ message: 'Deleted' })),
    deleteDecision: vi.fn(async () => ({ message: 'Deleted' })),
  };
  const controller = createApp({
    config,
    ipGeolocator: createDisabledIpGeolocator(),
    database,
    lapiClients: new Map([['edge', edge as never]]),
    startBackgroundTasks: false,
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
  });
  cleanups.push(() => {
    controller.stopBackgroundTasks();
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const userId = database.createAuthUser({ username: 'admin', passwordHash: 'hash', role: 'admin', authProvider: 'password' });
  const cookie = createAuthSessionCookie(database, { userId, username: 'admin', role: 'admin', authMethod: 'password' });
  const call = (urlPath: string, method = 'GET', body?: unknown) => controller.fetch(new Request(`${API}${urlPath}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const cachedDecisionValue = (instanceId: string) => {
    const internalId = database.getDecisionInternalId(instanceId, 10);
    return internalId === null ? null : database.getDecisionById(internalId)?.value ?? null;
  };
  return { database, edge, call, logSpy, warnSpy, cachedDecisionValue };
}

describe('single-instance routes after an instance was removed from the configuration', () => {
  test('alert details read the configured instance’s cached alert and decisions', async () => {
    const { call } = start();

    const cached = await (await call('/alerts/1?include_decisions=false')).json() as { source: { ip: string } };
    expect(cached.source.ip).toBe('7.7.7.7');

    const live = await (await call('/alerts/1')).json() as { decisions: Array<{ value?: string }> };
    expect(live.decisions.map((decision) => decision.value)).toEqual(['7.7.7.7']);
  });

  test('deleting a decision removes and audits the configured instance’s cached decision', async () => {
    const { call, edge, logSpy, cachedDecisionValue } = start();

    expect((await call('/decisions/10', 'DELETE')).status).toBe(200);
    expect(edge.deleteDecision).toHaveBeenCalledWith('10');
    expect(cachedDecisionValue('edge')).toBeNull();
    expect(cachedDecisionValue('old')).toBe('6.6.6.6');
    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({ action: 'decision.delete', values: ['7.7.7.7'], instance_id: 'edge' })]);
  });

  test('bulk decision deletion by ID removes the configured instance’s cached decisions', async () => {
    const { call, logSpy, cachedDecisionValue } = start();

    expect((await call('/decisions/bulk-delete', 'POST', { ids: ['10'] })).status).toBe(200);
    expect(cachedDecisionValue('edge')).toBeNull();
    expect(cachedDecisionValue('old')).toBe('6.6.6.6');
    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({ action: 'decision.delete', values: ['7.7.7.7'] })]);
  });

  test('deleting an alert removes the configured instance’s cached alert and keeps sync from restoring it', async () => {
    const { call, database } = start();

    expect((await call('/alerts/1', 'DELETE')).status).toBe(200);
    expect(database.getAlertInternalId('edge', 1)).toBeNull();
    expect(database.getAlertInternalId('old', 1)).not.toBeNull();
    expect(database.getAlertDeletionTombstone('edge\u00001')?.decision_ids_json).toBe('["10"]');
    expect(database.getAlertDeletionTombstone('1')).toBeNull();

    // The queued deletion stands for the configured instance, so its next sync does not restore the alert.
    const restored = database.insertAlert({
      $id: 1,
      $instance_id: 'edge',
      $uuid: 'edge-1',
      $created_at: new Date().toISOString(),
      $scenario: 'crowdsecurity/ssh-bf',
      $source_ip: '7.7.7.7',
      $message: '',
      $raw_data: JSON.stringify(sampleAlert({ id: 1 })),
    });
    expect(restored).toBe(false);
  });

  test('a deletion queued without an instance stays with the primary it was queued under', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { call, database, edge } = start({
      // Written by a single-instance version while "old" was the primary.
      beforeStart: (db) => db.queueAlertDeletion('4', ['11'], new Date().toISOString()),
    });

    expect(database.getAlertDeletionTombstone('4')).toBeNull();
    expect(database.getAlertDeletionTombstone('old\u00004')?.decision_ids_json).toBe('["11"]');

    // A new deletion runs the queue, which holds both rows.
    expect((await call('/alerts/1', 'DELETE')).status).toBe(200);
    await vi.waitFor(() => {
      expect(database.getAlertDeletionTombstone('edge\u00001')?.completed_at).not.toBeNull();
      expect(database.getAlertDeletionTombstone('old\u00004')?.last_error).toBe('Instance old is not configured');
    });
    expect(edge.deleteAlert.mock.calls).toEqual([['1']]);
    expect(edge.deleteDecision.mock.calls).toEqual([['10']]);

    // Its tombstone holds only the alert of "old", not the configured instance's alert with the same ID.
    expect(database.insertAlert({
      $id: 4,
      $instance_id: 'edge',
      $uuid: 'edge-4',
      $created_at: new Date().toISOString(),
      $scenario: 'crowdsecurity/ssh-bf',
      $source_ip: '7.7.7.7',
      $message: '',
      $raw_data: JSON.stringify(sampleAlert({ id: 4 })),
    })).toBe(true);
  });

  test('a deletion queued without an instance is stopped when the cache that recorded its instance is lost', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { call, database, edge, warnSpy } = start({
      beforeStart: (db) => db.queueAlertDeletion('4', ['11'], new Date().toISOString()),
      loseCache: true,
    });

    expect(database.getAlertDeletionTombstone('4')).toBeNull();
    expect(database.getAlertDeletionTombstone('\u00004')).toEqual(expect.objectContaining({
      decision_ids_json: '["11"]',
      completed_at: expect.any(String),
      last_error: expect.stringContaining('can no longer be determined'),
    }));
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('Stopped 1 queued alert deletion(s)'))).toBe(true);

    seedAlert(database, sampleAlert({ id: 1, uuid: 'edge-1', decisions: [] }), 'edge');
    expect((await call('/alerts/1', 'DELETE')).status).toBe(200);
    await vi.waitFor(() => {
      expect(database.getAlertDeletionTombstone('edge\u00001')?.completed_at).not.toBeNull();
    });
    expect(edge.deleteAlert.mock.calls).toEqual([['1']]);
    expect(edge.deleteDecision.mock.calls.flat()).not.toContain('11');

    // Its tombstone holds no instance's alert.
    expect(database.insertAlert({
      $id: 4,
      $instance_id: 'edge',
      $uuid: 'edge-4',
      $created_at: new Date().toISOString(),
      $scenario: 'crowdsecurity/ssh-bf',
      $source_ip: '7.7.7.7',
      $message: '',
      $raw_data: JSON.stringify(sampleAlert({ id: 4 })),
    })).toBe(true);
  });

  test('unpaginated lists leave out the removed instance’s cached rows', async () => {
    const { call } = start();

    const alerts = await (await call('/alerts')).json() as Array<{ instance_id: string }>;
    expect(alerts.map((alert) => alert.instance_id)).toEqual(['edge']);
    const decisions = await (await call('/decisions')).json() as Array<{ instance_id: string }>;
    expect(decisions.map((decision) => decision.instance_id)).toEqual(['edge']);
    expect(await (await call('/alerts?instance=old')).json()).toEqual([]);
  });

  test('paginated lists and statistics leave out the removed instance’s cached rows', async () => {
    const { call } = start();
    const page = async (urlPath: string) => (await (await call(urlPath)).json() as { data: Array<{ instance_id: string }> }).data
      .map((row) => row.instance_id);

    expect(await page('/alerts?page=1&limit=10')).toEqual(['edge']);
    expect(await page('/alerts?page=1&limit=10&instance=old')).toEqual([]);
    expect(await page('/decisions?page=1&limit=10')).toEqual(['edge']);
    expect(await page('/decisions?page=1&limit=10&instance=old')).toEqual([]);

    const alertStats = await (await call('/stats/alerts')).json() as Array<{ source: { ip?: string } | null }>;
    expect(alertStats.map((alert) => alert.source?.ip)).toEqual(['7.7.7.7']);
    const decisionStats = await (await call('/stats/decisions')).json() as Array<{ value?: string }>;
    expect(decisionStats.map((decision) => decision.value)).toEqual(['7.7.7.7']);
  });
});
