import { describe, expect, test, vi } from 'vitest';
import type { LapiHealthResponse } from '../../../shared/contracts';
import { parseGoDuration } from '../../utils/duration';
import { createController, destroyTempDir, sampleAlert } from './harness';

type Controller = ReturnType<typeof createController>['controller'];

async function syncHealth(controller: Controller) {
  const response = await controller.fetch(new Request('http://localhost/api/health/lapi'));
  const { instances: [instance] } = await response.json() as LapiHealthResponse;
  return { sync_state: instance.sync_state, synced_through: instance.synced_through };
}

function refresh(controller: Controller, mode: 'delta' | 'latest') {
  return controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode }),
  }));
}

describe('sync state in the LAPI readiness check', () => {
  test('reports no cache coverage when every initial import window fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { controller, database } = createController({
      env: { CROWDSEC_LOOKBACK_PERIOD: '1h', CROWDSEC_ALERT_SYNC_CHUNK: '30m', CROWDSEC_ALERT_SYNC_MIN_CHUNK: '30m' },
      fetchResolver: (url) => (url.includes('/v1/alerts?') ? new Response('unavailable', { status: 503 }) : undefined),
    });

    try {
      await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
      expect(controller.getSyncStatus().state).toBe('failed');
      expect(await syncHealth(controller)).toEqual({ sync_state: 'failed', synced_through: null });
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
      errorSpy.mockRestore();
    }
  });

  test('reports coverage only through the newest import window that synced completely', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { controller, database } = createController({
      env: {
        CROWDSEC_LOOKBACK_PERIOD: '2h',
        CROWDSEC_ALERT_SYNC_CHUNK: '1h',
        CROWDSEC_ALERT_SYNC_MIN_CHUNK: '1h',
      },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        // The older hourly window ends an hour ago and succeeds; the newest one ends now and fails.
        const params = new URL(url).searchParams;
        const newestWindow = params.has('until') && parseGoDuration(params.get('until')!) === 0;
        return newestWindow ? new Response('unavailable', { status: 503 }) : Response.json([]);
      },
    });

    try {
      await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
      const health = await syncHealth(controller);
      expect(health.sync_state).toBe('partial');
      const coverageAgeMs = Date.now() - Date.parse(health.synced_through!);
      expect(coverageAgeMs).toBeGreaterThan(59 * 60_000);
      expect(coverageAgeMs).toBeLessThan(61 * 60_000);
      // The delta cursor still ends where the attempt did; only the reported coverage is held back.
      expect(Date.now() - Date.parse(controller.getCacheLastUpdate()!)).toBeLessThan(60_000);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
      errorSpy.mockRestore();
    }
  });

  test('reports failed primary refreshes after a complete bootstrap and recovers on the next success', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let lapiDown = false;
    const { controller, database } = createController({
      env: { CROWDSEC_LOOKBACK_PERIOD: '1h', CROWDSEC_REFRESH_INTERVAL: '0' },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        return lapiDown ? new Response('unavailable', { status: 503 }) : Response.json([sampleAlert({ id: 91, uuid: 'alert-91' })]);
      },
    });

    try {
      await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
      const bootstrapped = await syncHealth(controller);
      expect(bootstrapped).toEqual({ sync_state: 'complete', synced_through: expect.any(String) });

      lapiDown = true;
      for (const mode of ['delta', 'latest'] as const) {
        expect((await refresh(controller, mode)).status).toBe(502);
        // A failed refresh commits nothing, so the coverage stays where the bootstrap left it.
        expect(await syncHealth(controller)).toEqual({ sync_state: 'failed', synced_through: bootstrapped.synced_through });
      }
      expect(controller.getSyncStatus()).toMatchObject({ isSyncing: false, state: 'failed' });

      lapiDown = false;
      expect((await refresh(controller, 'delta')).status).toBe(200);
      const recovered = await syncHealth(controller);
      expect(recovered.sync_state).toBe('complete');
      expect(Date.parse(recovered.synced_through!)).toBeGreaterThan(Date.parse(bootstrapped.synced_through!));
      expect(controller.getSyncStatus().errors).toEqual([]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
      errorSpy.mockRestore();
    }
  });

  test('reports a delta whose older reconciliation window failed as partial until reconciliation succeeds', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let reconcileFails = false;
    const { controller, database } = createController({
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
        CROWDSEC_LOOKBACK_PERIOD: '3h',
        CROWDSEC_ALERT_SYNC_CHUNK: '3h',
        CROWDSEC_RECONCILE_WINDOW: '1h',
        CROWDSEC_RECONCILE_RECENT_AGE: '3h',
        CROWDSEC_RECONCILE_RECENT_INTERVAL: '1s',
        CROWDSEC_RECONCILE_ACTIVE_INTERVAL: '1s',
      },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        // The delta runs up to now; older reconciliation windows end in the past.
        const olderWindow = parseGoDuration(new URL(url).searchParams.get('until') || '0s') > 0;
        return olderWindow && reconcileFails ? new Response('unavailable', { status: 503 }) : Response.json([]);
      },
    });
    // With an on-demand refresh interval, a page read runs the delta with its due reconciliation.
    const readWithDueWindows = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
    };

    try {
      await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
      expect((await syncHealth(controller)).sync_state).toBe('complete');

      reconcileFails = true;
      await readWithDueWindows();
      expect((await syncHealth(controller)).sync_state).toBe('partial');
      expect(controller.getSyncStatus().errors).toHaveLength(1);

      reconcileFails = false;
      await readWithDueWindows();
      expect((await syncHealth(controller)).sync_state).toBe('complete');
      expect(controller.getSyncStatus().errors).toEqual([]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
      errorSpy.mockRestore();
    }
  });
});
