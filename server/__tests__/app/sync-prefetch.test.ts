import { afterEach, describe, expect, test, vi } from 'vitest';
import path from 'path';
import type { AlertRecord } from '../../../shared/contracts';
import { CrowdsecDatabase } from '../../database';
import { parseGoDuration } from '../../utils/duration';
import { createController, destroyTempDir, sampleAlert, tempDir } from './harness';

const HOUR_MS = 60 * 60 * 1_000;
const CHUNK_HOURS = 6;
const WINDOWS = 4;

// One alert in the middle of each 6 h window of a 24 h lookback, oldest first.
function windowAlerts(now: number): AlertRecord[] {
  return Array.from({ length: WINDOWS }, (_, window) => {
    const createdAt = new Date(now - (WINDOWS - window - 0.5) * CHUNK_HOURS * HOUR_MS).toISOString();
    const id = window + 1;
    const alert = sampleAlert({ id, uuid: `alert-${id}`, created_at: createdAt });
    alert.decisions = alert.decisions?.map((decision) => ({ ...decision, id: 100 + id }));
    return alert;
  });
}

type WindowRequest = { sinceMs: number; untilMs: number };

function windowRequest(url: string): WindowRequest | null {
  if (!url.includes('/v1/alerts?')) return null;
  const params = new URL(url).searchParams;
  if (params.get('has_active_decision')) return null;
  return {
    sinceMs: parseGoDuration(params.get('since') || '0s'),
    untilMs: parseGoDuration(params.get('until') || '0s'),
  };
}

// The window a request belongs to: the one containing the middle of its range.
function windowIndex(request: WindowRequest): number {
  const middleAgoHours = (request.sinceMs + request.untilMs) / 2 / HOUR_MS;
  return WINDOWS - 1 - Math.floor(middleAgoHours / CHUNK_HOURS);
}

function alertsInRange(alerts: AlertRecord[], request: WindowRequest): AlertRecord[] {
  const now = Date.now();
  return alerts.filter((alert) => {
    const created = Date.parse(alert.created_at);
    return created >= now - request.sinceMs && created <= now - request.untilMs;
  });
}

describe('historical sync prefetch', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const cleanup of cleanups.splice(0)) cleanup();
    vi.restoreAllMocks();
    destroyTempDir();
  });

  function openDatabase(): CrowdsecDatabase {
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'prefetch.db') });
    cleanups.push(() => database.close());
    return database;
  }

  async function sync(
    database: CrowdsecDatabase,
    resolver: (request: WindowRequest, url: string) => Response | Promise<Response> | undefined,
  ) {
    const created = createController({
      database,
      env: {
        CROWDSEC_LOOKBACK_PERIOD: '24h',
        CROWDSEC_ALERT_SYNC_CHUNK: `${CHUNK_HOURS}h`,
        CROWDSEC_ALERT_SYNC_MIN_CHUNK: '1h',
      },
      fetchResolver: (url) => {
        const request = windowRequest(url);
        return request ? resolver(request, url) : undefined;
      },
    });
    cleanups.unshift(() => created.controller.stopBackgroundTasks());
    await created.controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
    return created.controller;
  }

  test('requests the next window before the current one is written', async () => {
    const database = openDatabase();
    const alerts = windowAlerts(Date.now());
    const storedWhenRequested: number[] = [];
    const controller = await sync(database, (request) => {
      storedWhenRequested[windowIndex(request)] = database.countAlerts();
      return Response.json(alertsInRange(alerts, request));
    });

    expect(controller.getSyncStatus().state).toBe('complete');
    expect(database.countAlerts()).toBe(WINDOWS);
    // Window n is requested while window n - 1 is still being written, so only
    // the windows before that one are stored.
    expect(storedWhenRequested).toEqual([0, 0, 1, 2]);
  });

  test('splits a prefetched window that timed out and still imports every window', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const database = openDatabase();
    const alerts = windowAlerts(Date.now());
    let timedOut = false;
    const controller = await sync(database, (request) => {
      if (!timedOut && windowIndex(request) === 2) {
        timedOut = true;
        throw Object.assign(new Error('LAPI request timeout'), { code: 'ETIMEDOUT' });
      }
      return Response.json(alertsInRange(alerts, request));
    });

    expect(timedOut).toBe(true);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('splitting into smaller windows'));
    expect(controller.getSyncStatus().state).toBe('complete');
    expect(database.countAlerts()).toBe(WINDOWS);
  });

  test('records a failed prefetched window without losing the others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const database = openDatabase();
    const alerts = windowAlerts(Date.now());
    const controller = await sync(database, (request) => (
      windowIndex(request) === 2
        ? new Response('unavailable', { status: 503 })
        : Response.json(alertsInRange(alerts, request))
    ));

    expect(controller.getSyncStatus().state).toBe('partial');
    const stored = database.getAlertsSince(new Date(0).toISOString())
      .map((row) => (JSON.parse(row.raw_data) as AlertRecord).uuid)
      .sort();
    expect(stored).toEqual(['alert-1', 'alert-2', 'alert-4']);
  });
});
