import { afterEach, describe, expect, test, vi } from 'vitest';
import path from 'path';
import type { AlertRecord } from '../../../shared/contracts';
import type { AppController } from '../../app';
import { CrowdsecDatabase } from '../../database';
import { parseGoDuration } from '../../utils/duration';
import { createController, destroyTempDir, sampleAlert, tempDir } from './harness';

const HOUR_MS = 60 * 60 * 1_000;
const CHUNK_HOURS = 6;
const WINDOWS = 4;
// Every window is requested unscoped, by IP and by range.
const SCOPES = 3;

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
    resolver: (request: WindowRequest, controller: AppController) => Response | Promise<Response> | undefined,
  ) {
    const created: ReturnType<typeof createController> = createController({
      database,
      env: {
        CROWDSEC_LOOKBACK_PERIOD: '24h',
        CROWDSEC_ALERT_SYNC_CHUNK: `${CHUNK_HOURS}h`,
        CROWDSEC_ALERT_SYNC_MIN_CHUNK: '1h',
      },
      fetchResolver: (url) => {
        const request = windowRequest(url);
        return request ? resolver(request, created.controller) : undefined;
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
    const requests = [0, 0, 0, 0];
    const controller = await sync(database, async (request) => {
      const index = windowIndex(request);
      requests[index] += 1;
      // Later scopes can arrive after the previous window is stored. Force
      // that ordering so this check cannot depend on worker scheduling.
      if (index > 0 && requests[index] > 1) {
        await vi.waitFor(() => expect(database.countAlerts()).toBe(index));
      }
      // Prefetch starts with the first scope; later scopes must not overwrite it.
      storedWhenRequested[index] ??= database.countAlerts();
      return Response.json(alertsInRange(alerts, request));
    });

    expect(controller.getSyncStatus().state).toBe('complete');
    expect(database.countAlerts()).toBe(WINDOWS);
    expect(requests).toEqual([SCOPES, SCOPES, SCOPES, SCOPES]);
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

  test.each([
    ['by its ID', () => new Request('http://localhost/crowdsec/api/decisions/103', { method: 'DELETE' })],
    ['in bulk', () => new Request('http://localhost/crowdsec/api/decisions/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ['103'] }),
    })],
  ])('requests a prefetched window again when a decision was deleted %s meanwhile', async (_label, deleteRequest) => {
    const database = openDatabase();
    const alerts = windowAlerts(Date.now());
    const requests = [0, 0, 0, 0];
    const controller = await sync(database, async (request, app) => {
      const index = windowIndex(request);
      requests[index] += 1;
      // What LAPI read before the deletion, answered only after it.
      const response = Response.json(alertsInRange(alerts, request));
      if (index === 2 && requests[index] === SCOPES) {
        expect((await app.fetch(deleteRequest())).status).toBe(200);
        alerts[2].decisions = [];
      }
      return response;
    });

    expect(controller.getSyncStatus().state).toBe('complete');
    expect(requests).toEqual([SCOPES, SCOPES, 2 * SCOPES, SCOPES]);
    expect(database.countAlerts()).toBe(WINDOWS);
    expect(database.getDecisionById('102')).not.toBeNull();
    expect(database.getDecisionById('103')).toBeNull();
  });

  test('counts the remaining time of a decision from the response, not from the write', async () => {
    const database = openDatabase();
    const start = Date.now();
    const alerts = windowAlerts(start).map((alert) => ({
      ...alert,
      decisions: alert.decisions?.map(({ stop_at: _stopAt, ...decision }) => ({ ...decision, duration: '48h' })),
    }));
    vi.useFakeTimers({ toFake: ['Date'], now: start });
    cleanups.push(() => vi.useRealTimers());
    const answeredAt: number[] = [];
    const controller = await sync(database, (request) => {
      const index = windowIndex(request);
      answeredAt[index] = Date.now();
      const response = Response.json(alertsInRange(alerts, request));
      // Writing the window before this one takes a minute once this one has arrived.
      if (index > 0) setTimeout(() => vi.setSystemTime(answeredAt[index] + 60_000), 50);
      return response;
    });

    expect(controller.getSyncStatus().state).toBe('complete');
    for (let index = 0; index < WINDOWS; index += 1) {
      const stored = database.db.prepare('SELECT stop_at FROM decisions WHERE id = ?').get(String(101 + index)) as { stop_at: string };
      expect(Date.parse(stored.stop_at) - answeredAt[index]).toBe(48 * HOUR_MS);
    }
  });
});
