import { describe, expect, test } from 'vitest';
import { Hono } from 'hono';
import type { LapiHealthSync, LapiStatus } from '../../../shared/contracts';
import { healthPaths, registerHealthRoutes } from '../../app/health-routes';

const CHECKED_AT = '2026-11-30T10:00:00.000Z';
const OFFLINE_SINCE = '2026-11-30T09:55:00.000Z';
const SYNCED_THROUGH = '2026-11-30T09:59:30.000Z';
const SYNCED: LapiHealthSync = { sync_state: 'complete', synced_through: SYNCED_THROUGH };

function status(isConnected: boolean): LapiStatus {
  return {
    isConnected,
    lastCheck: CHECKED_AT,
    lastError: isConnected ? null : 'connect ECONNREFUSED 10.0.0.5:8080',
    offline_since: isConnected ? null : OFFLINE_SINCE,
  };
}

function createHealthApp(
  connected: Record<string, boolean | null>,
  basePath = '',
  sync: Record<string, LapiHealthSync> = {},
) {
  const app = new Hono();
  const instances = Object.keys(connected).map((id) => ({ id, name: id.toUpperCase() }));
  const statuses = new Map(Object.entries(connected).map(([id, value]) => [id, value === null
    ? { isConnected: false, lastCheck: null, lastError: null, offline_since: null }
    : status(value)]));
  registerHealthRoutes({
    app,
    basePath,
    instances,
    lapiClients: new Map([...statuses].map(([id, value]) => [id, { getStatus: () => value }])),
    syncHealth: () => new Map(Object.entries(sync)),
  });
  return app;
}

describe('health routes', () => {
  test('liveness stays 200 and summarizes LAPI connectivity', async () => {
    for (const [connected, expected] of [
      [{ eu: true, us: true }, { status: 'healthy', connected: true }],
      [{ eu: true, us: false }, { status: 'partial', connected: false }],
      [{ eu: false, us: false }, { status: 'offline', connected: false }],
    ] as const) {
      const response = await createHealthApp(connected).request('/api/health');
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ status: 'ok', lapi: expected });
    }
  });

  test('readiness returns 200 only when every instance is connected', async () => {
    const healthy = await createHealthApp({ eu: true, us: true }, '', { eu: SYNCED, us: SYNCED }).request('/api/health/lapi');
    expect(healthy.status).toBe(200);
    expect(healthy.headers.get('Cache-Control')).toBe('no-store');
    expect(await healthy.json()).toEqual({
      status: 'healthy',
      connected: true,
      instances: [
        { id: 'eu', name: 'EU', connected: true, last_check: CHECKED_AT, offline_since: null, ...SYNCED },
        { id: 'us', name: 'US', connected: true, last_check: CHECKED_AT, offline_since: null, ...SYNCED },
      ],
    });

    const partial = await createHealthApp({ eu: true, us: false }).request('/api/health/lapi');
    expect(partial.status).toBe(503);
    expect(await partial.json()).toMatchObject({
      status: 'partial',
      connected: false,
      instances: [
        { id: 'eu', connected: true },
        { id: 'us', connected: false, offline_since: OFFLINE_SINCE },
      ],
    });

    const offline = await createHealthApp({ eu: false }).request('/api/health/lapi');
    expect(offline.status).toBe(503);
    expect(await offline.json()).toMatchObject({ status: 'offline', connected: false });
  });

  test('readiness reports an instance that has not been checked yet as not ready', async () => {
    const response = await createHealthApp({ eu: null }).request('/api/health/lapi');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'offline',
      connected: false,
      instances: [{
        id: 'eu',
        name: 'EU',
        connected: false,
        last_check: null,
        offline_since: null,
        sync_state: 'idle',
        synced_through: null,
      }],
    });
  });

  test('readiness reports sync state without letting it change the connectivity result', async () => {
    const app = createHealthApp({ eu: true, us: true }, '', {
      eu: { sync_state: 'partial', synced_through: SYNCED_THROUGH },
      us: { sync_state: 'failed', synced_through: null },
    });

    const response = await app.request('/api/health/lapi');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      status: 'healthy',
      connected: true,
      instances: [
        { id: 'eu', connected: true, sync_state: 'partial', synced_through: SYNCED_THROUGH },
        { id: 'us', connected: true, sync_state: 'failed', synced_through: null },
      ],
    });

    const liveness = await app.request('/api/health');
    expect(await liveness.json()).toEqual({ status: 'ok', lapi: { status: 'healthy', connected: true } });
  });

  test('readiness can be scoped to one instance', async () => {
    const app = createHealthApp({ eu: true, us: false });

    const eu = await app.request('/api/health/lapi?instance=eu');
    expect(eu.status).toBe(200);
    expect(await eu.json()).toMatchObject({ status: 'healthy', connected: true, instances: [{ id: 'eu' }] });

    const us = await app.request('/api/health/lapi?instance=us');
    expect(us.status).toBe(503);
    expect(await us.json()).toMatchObject({ status: 'offline', connected: false, instances: [{ id: 'us' }] });

    const unknown = await app.request('/api/health/lapi?instance=missing');
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'Unknown instance' });
  });

  test('does not expose LAPI error messages', async () => {
    const app = createHealthApp({ eu: false });
    for (const path of ['/api/health', '/api/health/lapi']) {
      const body = await (await app.request(path)).text();
      expect(body).not.toContain('ECONNREFUSED');
      expect(body).not.toContain('10.0.0.5');
    }
  });

  test('serves both routes at the root and below the base path', async () => {
    const app = createHealthApp({ eu: true }, '/crowdsec');
    for (const path of healthPaths('/crowdsec')) {
      expect((await app.request(path)).status).toBe(200);
    }
    expect(healthPaths('/crowdsec')).toEqual([
      '/api/health',
      '/api/health/lapi',
      '/crowdsec/api/health',
      '/crowdsec/api/health/lapi',
    ]);
    expect(healthPaths('')).toEqual(['/api/health', '/api/health/lapi']);
  });
});
