import { afterEach, describe, expect, test, vi } from 'vitest';
import path from 'path';
import type { AlertRecord } from '../../../shared/contracts';
import { CrowdsecDatabase, SYNC_WATERMARK_META_KEY } from '../../database';
import { DatabaseSyncWorker } from '../../sync-worker-client';
import { parseGoDuration } from '../../utils/duration';
import { createController, destroyTempDir, sampleAlert, tempDir } from './harness';

const HOUR_MS = 60 * 60 * 1_000;

type Controller = ReturnType<typeof createController>;

function readWatermark(database: CrowdsecDatabase): { syncedThrough: number; fingerprint: string } | null {
  const value = database.getMeta(SYNC_WATERMARK_META_KEY)?.value;
  return value ? JSON.parse(value) : null;
}

// The widest `since` of the alert queries, i.e. how far back the sync reached.
function widestAlertSinceMs(fetchCalls: Controller['fetchCalls'], fromIndex = 0): number {
  return Math.max(0, ...fetchCalls.slice(fromIndex)
    .filter((call) => call.url.includes('/v1/alerts?'))
    .map((call) => parseGoDuration(new URL(call.url).searchParams.get('since') || '0s')));
}

function alertsResolver(alerts: () => AlertRecord[]) {
  return (url: string) => (url.includes('/v1/alerts?') ? Response.json(alerts()) : undefined);
}

describe('startup sync resume', () => {
  const cleanups: Array<() => void> = [];
  let logSpy: ReturnType<typeof vi.spyOn> | null = null;

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    logSpy?.mockRestore();
    logSpy = null;
    vi.restoreAllMocks();
    destroyTempDir();
  });

  function openDatabase(): CrowdsecDatabase {
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'resume.db') });
    cleanups.push(() => database.close());
    return database;
  }

  async function start(
    database: CrowdsecDatabase,
    alerts: () => AlertRecord[],
    env: Record<string, string> = {},
  ): Promise<Controller> {
    const created = createController({
      database,
      env: { CROWDSEC_LOOKBACK_PERIOD: '24h', ...env },
      fetchResolver: alertsResolver(alerts),
    });
    cleanups.unshift(() => created.controller.stopBackgroundTasks());
    const response = await created.controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
    expect(response.status).toBe(200);
    return created;
  }

  function stop(created: Controller): void {
    created.controller.stopBackgroundTasks();
  }

  test('writes a watermark after a complete initial sync', async () => {
    const database = openDatabase();
    const before = Date.now();
    const first = await start(database, () => [sampleAlert({ id: 1 })]);

    const watermark = readWatermark(database);
    expect(watermark?.syncedThrough).toBeGreaterThanOrEqual(before);
    expect(watermark?.syncedThrough).toBeLessThanOrEqual(Date.now());
    expect(widestAlertSinceMs(first.fetchCalls)).toBeGreaterThanOrEqual(24 * HOUR_MS);
  });

  test('resumes from the watermark after a restart instead of re-importing the lookback', async () => {
    logSpy = vi.spyOn(console, 'log');
    const database = openDatabase();
    const olderAlert = sampleAlert({ id: 1, uuid: 'alert-1', created_at: new Date(Date.now() - 2 * HOUR_MS).toISOString() });
    stop(await start(database, () => [olderAlert]));
    const firstWatermark = readWatermark(database)!;
    const reconcileStateBefore = database.getMeta('alert_reconcile_window_state')?.value;

    const beginIndexes = vi.spyOn(DatabaseSyncWorker.prototype, 'beginDeferredSearchIndexUpdates');
    const newAlert = sampleAlert({
      id: 2,
      uuid: 'alert-2',
      decisions: [{ ...sampleAlert().decisions![0], id: 20, value: '5.6.7.8' }],
      source: { ...sampleAlert().source!, ip: '5.6.7.8', value: '5.6.7.8' },
    });
    // LAPI no longer returns the older alert. A full re-import would prune it,
    // while a resume only covers the time since the previous sync.
    const second = await start(database, () => [newAlert]);

    expect(widestAlertSinceMs(second.fetchCalls)).toBeLessThan(HOUR_MS);
    expect(beginIndexes).not.toHaveBeenCalled();
    expect(logSpy.mock.calls.some((call: unknown[]) => String(call[0]).includes('Resuming from sync watermark'))).toBe(true);
    const cachedIds = database.getAlertsSince(new Date(0).toISOString())
      .map((row) => (JSON.parse(row.raw_data) as AlertRecord).id)
      .sort();
    expect(cachedIds).toEqual([1, 2]);
    expect(second.controller.getSyncStatus().state).toBe('complete');
    expect(readWatermark(database)!.syncedThrough).toBeGreaterThan(firstWatermark.syncedThrough);
    // The persisted reconcile schedule survives, so overdue windows are
    // verified by the background reconciler instead of being marked fresh.
    expect(database.getMeta('alert_reconcile_window_state')?.value).toBe(reconcileStateBefore);
  });

  test('advances the watermark with each successful delta refresh', async () => {
    const database = openDatabase();
    const first = await start(database, () => [], { CONFIG_CROWDSEC_SYNC_MANUAL_REFRESH_ENABLED: 'true' });
    const initial = readWatermark(database)!.syncedThrough;
    await new Promise((resolve) => setTimeout(resolve, 5));

    const refresh = await first.controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'delta' }),
    }));
    expect(refresh.status).toBe(200);
    expect(readWatermark(database)!.syncedThrough).toBeGreaterThan(initial);
  });

  test('re-imports the whole lookback when full resync on startup is enabled', async () => {
    const database = openDatabase();
    stop(await start(database, () => []));

    const beginIndexes = vi.spyOn(DatabaseSyncWorker.prototype, 'beginDeferredSearchIndexUpdates');
    const second = await start(database, () => [], { CONFIG_CROWDSEC_SYNC_FULL_RESYNC_ON_STARTUP: 'true' });

    expect(widestAlertSinceMs(second.fetchCalls)).toBeGreaterThanOrEqual(24 * HOUR_MS);
    expect(beginIndexes).toHaveBeenCalled();
    expect(readWatermark(database)).not.toBeNull();
  });

  test('re-imports the whole lookback when the sync configuration changed', async () => {
    const database = openDatabase();
    stop(await start(database, () => []));
    const firstFingerprint = readWatermark(database)!.fingerprint;

    const second = await start(database, () => [], { CONFIG_CROWDSEC_SYNC_LOOKBACK: '48h' });

    expect(widestAlertSinceMs(second.fetchCalls)).toBeGreaterThanOrEqual(48 * HOUR_MS);
    expect(readWatermark(database)!.fingerprint).not.toBe(firstFingerprint);
  });

  test('re-imports the whole lookback when the watermark is older than the lookback', async () => {
    const database = openDatabase();
    stop(await start(database, () => []));
    const watermark = readWatermark(database)!;
    database.setMeta(SYNC_WATERMARK_META_KEY, JSON.stringify({
      version: 1,
      fingerprint: watermark.fingerprint,
      syncedThrough: Date.now() - 25 * HOUR_MS,
    }));

    const second = await start(database, () => []);

    expect(widestAlertSinceMs(second.fetchCalls)).toBeGreaterThanOrEqual(24 * HOUR_MS);
  });

  test('keeps the previous watermark when the catch-up fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const database = openDatabase();
    stop(await start(database, () => []));
    const watermark = readWatermark(database)!;

    const created = createController({
      database,
      env: { CROWDSEC_LOOKBACK_PERIOD: '24h' },
      fetchResolver: (url) => (url.includes('/v1/alerts?') ? new Response('unavailable', { status: 503 }) : undefined),
    });
    cleanups.unshift(() => created.controller.stopBackgroundTasks());
    await created.controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));

    expect(created.controller.getSyncStatus().state).toBe('failed');
    expect(widestAlertSinceMs(created.fetchCalls)).toBeLessThan(HOUR_MS);
    expect(readWatermark(database)).toEqual(watermark);
  });

  test('always re-imports the whole lookback for a manual full refresh', async () => {
    const database = openDatabase();
    const first = await start(database, () => [], { CONFIG_CROWDSEC_SYNC_MANUAL_REFRESH_ENABLED: 'true' });
    const fetchIndex = first.fetchCalls.length;

    const refresh = await first.controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full' }),
    }));

    expect(refresh.status).toBe(200);
    expect(widestAlertSinceMs(first.fetchCalls, fetchIndex)).toBeGreaterThanOrEqual(24 * HOUR_MS);
    expect(readWatermark(database)).not.toBeNull();
  });

  test('removes the watermark together with the cached sync data', () => {
    const database = openDatabase();
    database.setMeta(SYNC_WATERMARK_META_KEY, '{"version":1}');
    database.setMeta(`${SYNC_WATERMARK_META_KEY}:secondary`, '{"version":1}');

    database.clearSyncData();

    expect(database.getMeta(SYNC_WATERMARK_META_KEY)).toBeNull();
    expect(database.getMeta(`${SYNC_WATERMARK_META_KEY}:secondary`)).toBeNull();
  });
});
