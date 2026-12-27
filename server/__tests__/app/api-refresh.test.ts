import { describe, expect, test, vi } from 'vitest';
import path from 'path';
import type { AlertRecord, DashboardStatsResponse, PaginatedResponse, SlimAlert } from '../../../shared/contracts';
import { CrowdsecDatabase } from '../../database';
import { DatabaseQueryWorker } from '../../query-worker-client';
import { DatabaseSyncWorker } from '../../sync-worker-client';
import {
  createController,
  dashboardDateKey,
  destroyTempDir,
  sampleAlert,
  sampleSimulatedAlert,
  seedAlert,
  tempDir,
} from './harness';

describe('createApp refresh API', () => {
  test('reports the next scheduled automatic refresh', async () => {
    const { controller } = createController({
      env: { CROWDSEC_REFRESH_INTERVAL: undefined },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    const beforeUpdate = Date.now();

    const update = await controller.fetch(new Request('http://localhost/crowdsec/api/config/refresh-interval', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interval: '5s' }),
    }));
    expect(update.status).toBe(200);
    const updatePayload = await update.json() as { next_refresh_at: string | null };
    expect(Date.parse(updatePayload.next_refresh_at || '')).toBeGreaterThanOrEqual(beforeUpdate + 4_900);

    const config = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    expect(await config.json()).toMatchObject({ next_refresh_at: updatePayload.next_refresh_at });
    controller.stopBackgroundTasks();
  });

  test('disables manual refresh by default and allows it to be enabled in settings', async () => {
    const { controller, database } = createController({
      env: { CROWDSEC_MANUAL_REFRESH_ENABLED: undefined },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });

    const initialConfig = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    expect(await initialConfig.json()).toEqual(expect.objectContaining({ manual_refresh_enabled: false }));

    const blockedRefresh = await controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'delta' }),
    }));
    expect(blockedRefresh.status).toBe(403);
    expect(await blockedRefresh.json()).toEqual({
      error: 'Manual refresh is disabled',
      code: 'MANUAL_REFRESH_DISABLED',
    });

    const invalidUpdate = await controller.fetch(new Request('http://localhost/crowdsec/api/config/manual-refresh', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: 'yes' }),
    }));
    expect(invalidUpdate.status).toBe(400);

    const update = await controller.fetch(new Request('http://localhost/crowdsec/api/config/manual-refresh', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    }));
    expect(update.status).toBe(200);
    expect(await update.json()).toEqual({ success: true, manual_refresh_enabled: true });
    expect(database.getMeta('manual_refresh_enabled')?.value).toBe('true');

    const updatedConfig = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    expect(await updatedConfig.json()).toEqual(expect.objectContaining({ manual_refresh_enabled: true }));
  });

  test('keeps the IP Inspector on by default and blocks its API once disabled in settings', async () => {
    const { controller, database } = createController({
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    const get = (route: string) => controller.fetch(new Request(`http://localhost/crowdsec/api${route}`));
    const update = (enabled: unknown) => controller.fetch(new Request('http://localhost/crowdsec/api/config/ip-inspector', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    }));

    expect(await (await get('/config')).json()).toMatchObject({ ip_inspector_enabled: true });
    // Enabled: the request reaches address validation.
    expect((await get('/ip-inspector?ip=invalid')).status).toBe(400);
    expect((await update('no')).status).toBe(400);

    const disabled = await update(false);
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({ success: true, ip_inspector_enabled: false });
    expect(database.getMeta('ip_inspector_enabled')?.value).toBe('false');
    expect(await (await get('/config')).json()).toMatchObject({ ip_inspector_enabled: false });
    const blocked = await get('/ip-inspector?ip=1.2.3.4');
    expect(blocked.status).toBe(403);
    expect(await blocked.json()).toMatchObject({ code: 'IP_INSPECTOR_DISABLED' });

    // A new process reads the saved value.
    const restarted = createController({ database });
    expect(await (await restarted.controller.fetch(new Request('http://localhost/crowdsec/api/config'))).json()).toMatchObject({ ip_inspector_enabled: false });
    restarted.controller.stopBackgroundTasks();
    controller.stopBackgroundTasks();
  });

  test('reports a failed save of the IP Inspector setting and keeps the current state', async () => {
    const { controller, database } = createController();
    const setMeta = database.setMeta.bind(database);
    vi.spyOn(database, 'setMeta').mockImplementation((key, value) => {
      if (key === 'ip_inspector_enabled') throw new Error('database or disk is full');
      return setMeta(key, value);
    });
    const update = await controller.fetch(new Request('http://localhost/crowdsec/api/config/ip-inspector', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    }));
    expect(update.status).toBe(500);
    const config = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    expect(await config.json()).toMatchObject({ ip_inspector_enabled: true });
    controller.stopBackgroundTasks();
  });

  test('prefers the configured IP Inspector setting over the saved one and locks it', async () => {
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    database.setMeta('ip_inspector_enabled', 'true');
    const { controller } = createController({ env: { CONFIG_UI_IP_INSPECTOR_ENABLED: 'false' }, database });

    const config = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    expect(await config.json()).toMatchObject({
      ip_inspector_enabled: false,
      managed_settings: { ip_inspector_enabled: { path: 'ui.ipInspectorEnabled', env: 'CONFIG_UI_IP_INSPECTOR_ENABLED' } },
    });
    const update = await controller.fetch(new Request('http://localhost/crowdsec/api/config/ip-inspector', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    }));
    expect(update.status).toBe(409);
    expect(await update.json()).toMatchObject({ code: 'MANAGED_BY_CONFIG' });
    controller.stopBackgroundTasks();
  });

  test('locks refresh settings that the application config sets', async () => {
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    // Values saved in Settings earlier no longer apply once the config sets them.
    database.setMeta('refresh_interval_ms', '5000');
    database.setMeta('manual_refresh_enabled', 'false');
    const { controller } = createController({
      env: { CROWDSEC_REFRESH_INTERVAL: '30s', CROWDSEC_MANUAL_REFRESH_ENABLED: undefined, CONFIG_CROWDSEC_SYNC_MANUAL_REFRESH_ENABLED: 'true' },
      database,
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });

    const config = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    expect(await config.json()).toMatchObject({
      refresh_interval: 30_000,
      manual_refresh_enabled: true,
      managed_settings: {
        refresh_interval: { path: 'crowdsec.sync.refreshInterval' },
        manual_refresh_enabled: { path: 'crowdsec.sync.manualRefreshEnabled', env: 'CONFIG_CROWDSEC_SYNC_MANUAL_REFRESH_ENABLED' },
      },
    });

    for (const [route, body] of [['refresh-interval', { interval: '5m' }], ['manual-refresh', { enabled: false }]] as const) {
      const update = await controller.fetch(new Request(`http://localhost/crowdsec/api/config/${route}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }));
      expect(update.status).toBe(409);
      expect(await update.json()).toMatchObject({ code: 'MANAGED_BY_CONFIG' });
    }
    expect(database.getMeta('refresh_interval_ms')?.value).toBe('5000');
    controller.stopBackgroundTasks();
  });

  test('validates manual refresh modes and exposes full refresh as a historical sync', async () => {
    let releaseFirstAlertRequest: ((response: Response) => void) | null = null;
    let holdFirstAlertRequest = true;
    // A value saved in Settings rather than the application config, so it can still be changed below.
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    database.setMeta('refresh_interval_ms', '1000');
    const { controller, lapiClient } = createController({
      env: { CROWDSEC_REFRESH_INTERVAL: undefined },
      database,
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
      fetchResolver: (url) => {
        if (holdFirstAlertRequest && url.includes('/v1/alerts?')) {
          holdFirstAlertRequest = false;
          return new Promise<Response>((resolve) => {
            releaseFirstAlertRequest = resolve;
          });
        }
        return undefined;
      },
    });
    await lapiClient.login();

    const invalid = await controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'recent' }),
    }));
    expect(invalid.status).toBe(400);

    const fullRefreshPromise = controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full' }),
    }));

    await vi.waitFor(() => expect(controller.getSyncStatus()).toMatchObject({
      isSyncing: true,
      state: 'syncing',
    }));
    // The sync worker prunes cached entries before requesting alerts.
    await vi.waitFor(() => expect(releaseFirstAlertRequest).not.toBeNull());

    controller.startBackgroundTasks();
    const scheduledBefore = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    const scheduledBeforeAt = Date.parse((await scheduledBefore.json() as { next_refresh_at: string }).next_refresh_at);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const scheduledAfter = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    const scheduledAfterAt = Date.parse((await scheduledAfter.json() as { next_refresh_at: string }).next_refresh_at);
    expect(scheduledAfterAt).toBeGreaterThan(scheduledBeforeAt);

    const manualInterval = await controller.fetch(new Request('http://localhost/crowdsec/api/config/refresh-interval', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ interval: '0' }),
    }));
    expect(manualInterval.status).toBe(200);

    const readWhileRefreshing = await Promise.race([
      controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=10')),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
    ]);
    expect(readWhileRefreshing).not.toBeNull();
    expect(readWhileRefreshing?.status).toBe(200);

    const release = releaseFirstAlertRequest as unknown;
    if (typeof release !== 'function') throw new Error('Alert request was not held');
    release(Response.json([]));

    const fullRefresh = await fullRefreshPromise;
    expect(fullRefresh.status).toBe(200);
    expect(await fullRefresh.json()).toMatchObject({ success: true, mode: 'full' });
    expect(controller.getSyncStatus()).toMatchObject({ isSyncing: false, state: 'complete' });
    controller.stopBackgroundTasks();
  }, 10_000);

  test('runs delta and latest-window manual refresh modes', async () => {
    const { controller, lapiClient, fetchCalls } = createController({
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date(Date.now() - 5_000).toISOString(),
      },
    });
    await lapiClient.login();

    for (const mode of ['delta', 'latest'] as const) {
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ success: true, mode });
    }

    expect(fetchCalls.some((call) => call.url.includes('/v1/alerts?'))).toBe(true);
  });

  test('does not publish unchanged on-demand deltas so page reads cannot trigger a refresh loop', async () => {
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const cachedAlert = sampleAlert({ id: 941, uuid: 'on-demand-941', decisions: [] });
    seedAlert(database, cachedAlert);
    const lastUpdate = new Date(Date.now() - 10_000).toISOString();
    const { controller, lapiClient, fetchCalls } = createController({
      database,
      env: { CROWDSEC_REFRESH_INTERVAL: '0' },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate },
      fetchResolver: (url) => url.includes('/v1/alerts?') ? Response.json([cachedAlert]) : undefined,
    });
    const published = vi.fn();
    const unsubscribe = controller.subscribeCacheUpdates(published);

    try {
      await lapiClient.login();
      for (let request = 0; request < 3; request += 1) {
        expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
      }

      expect(fetchCalls.filter((call) => call.url.includes('/v1/alerts?')).length).toBeGreaterThanOrEqual(3);
      expect(controller.getCacheLastUpdate()).not.toBe(lastUpdate);
      expect(published).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('publishes an explicit delta refresh even when no data changed', async () => {
    const { controller, lapiClient } = createController({
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date(Date.now() - 5_000).toISOString(),
      },
    });
    const published = vi.fn();
    const unsubscribe = controller.subscribeCacheUpdates(published);

    try {
      await lapiClient.login();
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'delta' }),
      }));
      expect(response.status).toBe(200);
      const payload = await response.json() as { completed_at: string };
      expect(published).toHaveBeenCalledExactlyOnceWith(payload.completed_at, expect.anything());
    } finally {
      unsubscribe();
      controller.stopBackgroundTasks();
    }
  });

  test.each(['delta', 'latest'] as const)('rolls back %s data and reconciliation state when commit fails', async (mode) => {
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const initialAlert = sampleAlert({ id: 931, uuid: 'rollback-931', decisions: [] });
    const refreshedAlert = sampleAlert({ id: 932, uuid: 'rollback-932', decisions: [] });
    seedAlert(database, initialAlert);
    const syncWorker = new DatabaseSyncWorker({ dbPath: database.cachePath });
    const runTransaction = syncWorker.runTransaction.bind(syncWorker);
    const saveMetadata = vi.spyOn(syncWorker, 'setMeta');
    const cleanupOldData = vi.spyOn(syncWorker, 'cleanupOldData');
    let commitFailed = false;
    vi.spyOn(syncWorker, 'runTransaction').mockImplementation((operation, options) => {
      const cleanupCalls = cleanupOldData.mock.calls.length;
      return runTransaction(operation, {
        ...options,
        beforeCommit: async () => {
          await options?.beforeCommit?.();
          // Retention cleanup commits separately; fail the refresh commit.
          if (commitFailed || cleanupOldData.mock.calls.length > cleanupCalls) return;
          commitFailed = true;
          throw new Error('commit failed after metadata save');
        },
      });
    });
    const lastUpdate = new Date(Date.now() - 10_000).toISOString();
    const { controller, lapiClient } = createController({
      database,
      syncWorker,
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
        CROWDSEC_RECONCILE_WINDOW: '1m',
        CROWDSEC_RECONCILE_RECENT_INTERVAL: '1h',
        CROWDSEC_RECONCILE_WINDOWS_PER_REFRESH: '3',
      },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate },
      fetchResolver: (url) => url.includes('/v1/alerts?')
        ? Response.json([initialAlert, refreshedAlert])
        : undefined,
    });
    const published = vi.fn();
    const unsubscribe = controller.subscribeCacheUpdates(published);

    try {
      await lapiClient.login();
      const response = await controller.fetch(mode === 'latest'
        ? new Request('http://localhost/crowdsec/api/cache/refresh', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mode }),
          })
        : new Request('http://localhost/crowdsec/api/alerts'));
      expect(response.status).toBe(mode === 'latest' ? 502 : 200);
      expect(saveMetadata).toHaveBeenCalledTimes(1);
      expect(database.countAlerts()).toBe(1);
      expect(database.getMeta('alert_reconcile_window_state')).toBeNull();
      expect(controller.getCacheLastUpdate()).toBe(lastUpdate);
      expect(published).not.toHaveBeenCalled();

      // The failed head/window successes must remain due in memory, so the
      // next automatic delta retries them and persists its own cutoff.
      const retryStartedAt = Date.now();
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
      expect(saveMetadata).toHaveBeenCalledTimes(2);
      const persisted = JSON.parse(database.getMeta('alert_reconcile_window_state')!.value);
      expect(persisted.headLastSuccess).toBeGreaterThanOrEqual(retryStartedAt);
      expect(persisted.headLastSuccess).toBeLessThanOrEqual(Date.parse(controller.getCacheLastUpdate()!));
      expect(database.countAlerts()).toBe(2);
      expect(published).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('invalidates cached analytics when cleanup commits before a delta that later fails', async () => {
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const oldAlert = sampleAlert({
      id: 941,
      uuid: 'cleanup-941',
      created_at: new Date(Date.now() - 10 * 24 * 60 * 60 * 1_000).toISOString(),
      decisions: [],
    });
    seedAlert(database, oldAlert);
    seedAlert(database, sampleAlert({ id: 942, uuid: 'cleanup-942', decisions: [] }));
    const syncWorker = new DatabaseSyncWorker({ dbPath: database.cachePath });
    const analyticsQueryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath, maxWorkers: 1 });
    const analyticsQueries = vi.spyOn(analyticsQueryWorker, 'all');
    let lapiStarted!: () => void;
    const lapiFetchStarted = new Promise<void>((resolve) => { lapiStarted = resolve; });
    let releaseLapi!: () => void;
    const lapiGate = new Promise<void>((resolve) => { releaseLapi = resolve; });
    const { controller, lapiClient } = createController({
      database,
      syncWorker,
      analyticsQueryWorker,
      env: { CROWDSEC_REFRESH_INTERVAL: '1h', CROWDSEC_HEARTBEAT_INTERVAL: 'manual' },
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date(Date.now() - 5_000).toISOString(),
      },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        lapiStarted();
        return lapiGate.then(() => new Response('unavailable', { status: 500 }));
      },
    });
    const published = vi.fn();
    const unsubscribe = controller.subscribeCacheUpdates(published);
    const readAlertTotal = async () => {
      const response = await controller.fetch(
        new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=10&include_decisions=false'),
      );
      return ((await response.json()) as PaginatedResponse<SlimAlert>).pagination.total;
    };
    let refresh: Promise<Response> | Response | null = null;

    try {
      await lapiClient.login();
      expect(await readAlertTotal()).toBe(1);
      const primedDashboard = (await (await controller.fetch(
        new Request('http://localhost/crowdsec/api/dashboard/stats'),
      )).json()) as DashboardStatsResponse;
      expect(primedDashboard.totals.alerts).toBe(1);

      const refreshResponse = controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'delta' }),
      }));
      refresh = refreshResponse;
      await lapiFetchStarted;

      // Cleanup has committed while the delta is still waiting for LAPI. Its
      // commit must already have dropped the cached analytics generation.
      expect(database.countAlerts()).toBe(1);
      const queriesBeforeRead = analyticsQueries.mock.calls.length;
      const dashboard = (await (await controller.fetch(
        new Request('http://localhost/crowdsec/api/dashboard/stats'),
      )).json()) as DashboardStatsResponse;
      expect(dashboard.pending === true || dashboard.totals.alerts === 1).toBe(true);
      await vi.waitFor(() => expect(analyticsQueries.mock.calls.length).toBeGreaterThan(queriesBeforeRead));
      expect(await readAlertTotal()).toBe(1);

      releaseLapi();
      expect((await refreshResponse).status).not.toBe(200);
      expect(database.countAlerts()).toBe(1);
      expect(await readAlertTotal()).toBe(1);
      expect(published).toHaveBeenCalledOnce();
    } finally {
      releaseLapi();
      await refresh;
      unsubscribe();
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('publishes the committed revision while dashboard analytics warm in the background', async () => {
    const initialAlert = sampleAlert({
      id: 901,
      uuid: 'refresh-consistency-901',
      created_at: new Date(Date.now() - 4_000).toISOString(),
      source: { ip: '192.0.2.10', value: '192.0.2.10', cn: 'DE' },
      decisions: [{
        id: 9010,
        value: '192.0.2.10',
        stop_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        type: 'ban',
        origin: 'manual',
        simulated: false,
      }],
    });
    const refreshedAlert = sampleAlert({
      id: 902,
      uuid: 'refresh-consistency-902',
      created_at: new Date(Date.now() - 1_000).toISOString(),
      source: { ip: '192.0.2.20', value: '192.0.2.20', cn: 'US' },
      decisions: [{
        id: 9020,
        value: '192.0.2.20',
        stop_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        type: 'ban',
        origin: 'manual',
        simulated: false,
      }],
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    seedAlert(database, initialAlert);
    const { controller, lapiClient } = createController({
      database,
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date(Date.now() - 5_000).toISOString(),
      },
      fetchResolver: (url) => url.includes('/v1/alerts?')
        ? Response.json([initialAlert, refreshedAlert])
        : undefined,
    });
    await lapiClient.login();

    try {
      const initialDashboard = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      expect(((await initialDashboard.json()) as DashboardStatsResponse).totals.alerts).toBe(1);

      const publishedRevisions: string[] = [];
      const unsubscribe = controller.subscribeCacheUpdates((revision) => {
        publishedRevisions.push(revision);
      });
      const refresh = await controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'delta' }),
      }));
      unsubscribe();

      expect(refresh.status).toBe(200);
      const refreshPayload = await refresh.json() as { completed_at: string };
      expect(publishedRevisions).toEqual([refreshPayload.completed_at]);

      const [dashboardResponse, alertsResponse, decisionsResponse] = await Promise.all([
        controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats')),
        controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=10&include_decisions=false')),
        controller.fetch(new Request('http://localhost/crowdsec/api/decisions?page=1&page_size=10')),
      ]);
      let dashboard = (await dashboardResponse.json()) as DashboardStatsResponse;
      const alerts = (await alertsResponse.json()) as PaginatedResponse<SlimAlert>;
      const decisions = (await decisionsResponse.json()) as PaginatedResponse<{ id: string | number }>;

      if (dashboard.pending) {
        expect(dashboard.totals.alerts).toBe(1);
        await vi.waitFor(async () => {
          const response = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
          dashboard = (await response.json()) as DashboardStatsResponse;
          expect(dashboard.pending).not.toBe(true);
        });
      }
      expect(dashboard.totals.alerts).toBe(alerts.pagination.total);
      expect(dashboard.filteredTotals.alerts).toBe(alerts.pagination.total);
      expect(
        dashboard.filteredTotals.decisions + dashboard.filteredTotals.simulatedDecisions,
      ).toBe(decisions.pagination.total);
      expect(alerts.data.map((alert) => alert.id).sort()).toEqual([901, 902]);
      expect(decisions.data.map((decision) => Number(decision.id)).sort()).toEqual([9010, 9020]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('serves the previous complete revision on every page while a high-load refresh is uncommitted', async () => {
    const initialAlert = sampleAlert({
      id: 921,
      uuid: 'atomic-refresh-921',
      created_at: new Date(Date.now() - 4_000).toISOString(),
      decisions: [{
        id: 9210,
        value: '192.0.2.21',
        stop_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        type: 'ban',
        origin: 'manual',
        simulated: false,
      }],
    });
    const refreshedAlert = sampleAlert({
      id: 922,
      uuid: 'atomic-refresh-922',
      created_at: new Date(Date.now() - 1_000).toISOString(),
      decisions: [{
        id: 9220,
        value: '192.0.2.22',
        stop_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        type: 'ban',
        origin: 'manual',
        simulated: false,
      }],
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    seedAlert(database, initialAlert);
    const queryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const syncWorker = new DatabaseSyncWorker({ dbPath: database.cachePath });
    const realDuplicateRefresh = syncWorker.refreshDecisionDuplicateFlags.bind(syncWorker);
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let duplicateRefreshReached!: () => void;
    const duplicateRefreshStarted = new Promise<void>((resolve) => {
      duplicateRefreshReached = resolve;
    });
    vi.spyOn(syncWorker, 'refreshDecisionDuplicateFlags').mockImplementation(async (now) => {
      await realDuplicateRefresh(now);
      duplicateRefreshReached();
      await commitGate;
    });
    const { controller, lapiClient } = createController({
      database,
      queryWorker,
      syncWorker,
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date(Date.now() - 5_000).toISOString(),
      },
      fetchResolver: (url) => url.includes('/v1/alerts?')
        ? Response.json([initialAlert, refreshedAlert])
        : undefined,
    });
    await lapiClient.login();

    try {
      const initialDashboard = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      expect(((await initialDashboard.json()) as DashboardStatsResponse).totals.alerts).toBe(1);

      const refreshPromise = controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'delta' }),
      }));
      await duplicateRefreshStarted;

      const [dashboardResponse, alertsResponse, decisionsResponse] = await Promise.all([
        controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats')),
        controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=10&include_decisions=false')),
        controller.fetch(new Request('http://localhost/crowdsec/api/decisions?page=1&page_size=10')),
      ]);
      const dashboard = (await dashboardResponse.json()) as DashboardStatsResponse;
      const alerts = (await alertsResponse.json()) as PaginatedResponse<SlimAlert>;
      const decisions = (await decisionsResponse.json()) as PaginatedResponse<{ id: string | number }>;
      expect(dashboard.totals.alerts).toBe(1);
      expect(alerts.data.map((alert) => alert.id)).toEqual([921]);
      expect(decisions.data.map((decision) => Number(decision.id))).toEqual([9210]);

      releaseCommit();
      expect((await refreshPromise).status).toBe(200);

      const committedAlerts = await controller.fetch(
        new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=10&include_decisions=false'),
      );
      expect(((await committedAlerts.json()) as PaginatedResponse<SlimAlert>).data.map((alert) => alert.id).sort())
        .toEqual([921, 922]);
    } finally {
      releaseCommit();
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('releases page reads after commit while the matching dashboard revision warms', async () => {
    const initialAlert = sampleAlert({
      id: 931,
      uuid: 'publication-barrier-931',
      created_at: new Date(Date.now() - 4_000).toISOString(),
      decisions: [{
        id: 9310,
        value: '192.0.2.31',
        stop_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        type: 'ban',
        origin: 'manual',
        simulated: false,
      }],
    });
    const refreshedAlert = sampleAlert({
      id: 932,
      uuid: 'publication-barrier-932',
      created_at: new Date(Date.now() - 1_000).toISOString(),
      decisions: [{
        id: 9320,
        value: '192.0.2.32',
        stop_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        type: 'ban',
        origin: 'manual',
        simulated: false,
      }],
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    seedAlert(database, initialAlert);
    const queryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const analyticsQueryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath, maxWorkers: 1 });
    const realAll = analyticsQueryWorker.all.bind(analyticsQueryWorker);
    let holdDashboardIndex = false;
    let dashboardIndexHeld = false;
    let releaseDashboard!: () => void;
    const dashboardGate = new Promise<void>((resolve) => {
      releaseDashboard = resolve;
    });
    let dashboardBuildReached!: () => void;
    const dashboardBuildStarted = new Promise<void>((resolve) => {
      dashboardBuildReached = resolve;
    });
    vi.spyOn(analyticsQueryWorker, 'all').mockImplementation(async (sql, params, options) => {
      if (
        holdDashboardIndex
        && !dashboardIndexHeld
      ) {
        dashboardIndexHeld = true;
        dashboardBuildReached();
        await dashboardGate;
      }
      return realAll(sql, params, options);
    });
    const { controller, lapiClient } = createController({
      database,
      queryWorker,
      analyticsQueryWorker,
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date(Date.now() - 5_000).toISOString(),
      },
      fetchResolver: (url) => url.includes('/v1/alerts?')
        ? Response.json([initialAlert, refreshedAlert])
        : undefined,
    });
    await lapiClient.login();

    try {
      const initialDashboard = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      expect(((await initialDashboard.json()) as DashboardStatsResponse).totals.alerts).toBe(1);
      holdDashboardIndex = true;

      const refreshPromise = controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'delta' }),
      }));
      await dashboardBuildStarted;

      // This checks independence from the held dashboard build, not response
      // latency. Cold SQLite workers can take more than 500ms to start on CI.
      const whileDashboardHeld = async <T>(operation: T | Promise<T>, label: string): Promise<T> => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            operation,
            new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(() => reject(new Error(`${label} remained blocked by dashboard preparation`)), 10_000);
            }),
          ]);
        } finally {
          clearTimeout(timeout);
        }
      };
      const completedRefresh = await whileDashboardHeld(refreshPromise, 'Refresh response');
      expect(completedRefresh.status).toBe(200);

      const readsPromise = Promise.all([
        controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=10&include_decisions=false')),
        controller.fetch(new Request('http://localhost/crowdsec/api/decisions?page=1&page_size=10')),
      ]).then(async ([alertsResponse, decisionsResponse]) => ({
        alerts: (await alertsResponse.json()) as PaginatedResponse<SlimAlert>,
        decisions: (await decisionsResponse.json()) as PaginatedResponse<{ id: string | number }>,
      }));
      const pendingReads = await whileDashboardHeld(readsPromise, 'Page reads');
      expect(pendingReads.alerts.pagination.total).toBe(2);
      expect(pendingReads.decisions.pagination.total).toBe(2);

      const pendingDashboardResponse = await controller.fetch(
        new Request('http://localhost/crowdsec/api/dashboard/stats'),
      );
      const pendingDashboard = (await pendingDashboardResponse.json()) as DashboardStatsResponse;
      expect(pendingDashboard.pending).toBe(true);
      expect(pendingDashboard.stale).toBe(true);
      expect(pendingDashboard.totals.alerts).toBe(1);

      releaseDashboard();
    } finally {
      releaseDashboard();
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('does not keep rebuilding a large dashboard after dashboard requests stop', async () => {
    const initialAlert = sampleAlert({
      id: 911,
      uuid: 'refresh-demand-911',
      created_at: new Date(Date.now() - 4_000).toISOString(),
      decisions: [{
        id: 9110,
        value: '192.0.2.11',
        stop_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        type: 'ban',
        origin: 'manual',
        simulated: false,
      }],
    });
    const refreshedAlert = sampleAlert({
      id: 912,
      uuid: 'refresh-demand-912',
      created_at: new Date(Date.now() - 1_000).toISOString(),
      decisions: [{
        id: 9120,
        value: '192.0.2.12',
        stop_at: new Date(Date.now() + 30 * 60_000).toISOString(),
        type: 'ban',
        origin: 'manual',
        simulated: false,
      }],
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const queryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const queryAllSpy = vi.spyOn(queryWorker, 'all');
    seedAlert(database, initialAlert);
    const { controller, lapiClient } = createController({
      database,
      queryWorker,
      env: { CROWDSEC_REFRESH_INTERVAL: '5s' },
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date(Date.now() - 5_000).toISOString(),
      },
      fetchResolver: (url) => url.includes('/v1/alerts?')
        ? Response.json([initialAlert, refreshedAlert])
        : undefined,
    });
    await lapiClient.login();
    const nowSpy = vi.spyOn(Date, 'now');

    try {
      const initialDashboard = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      expect(((await initialDashboard.json()) as DashboardStatsResponse).totals.alerts).toBe(1);
      const decisionIndexQueryCount = () => queryAllSpy.mock.calls.filter(([sql]) => (
        sql.includes('SELECT rowid')
        && sql.includes('FROM decisions')
        && sql.includes('ORDER BY rowid ASC')
      )).length;
      const initialDecisionIndexQueries = decisionIndexQueryCount();

      nowSpy.mockReturnValue(Date.now() + 11_000);
      const refresh = await controller.fetch(new Request('http://localhost/crowdsec/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'delta' }),
      }));
      expect(refresh.status).toBe(200);
      expect(decisionIndexQueryCount()).toBe(initialDecisionIndexQueries);

      const currentDashboard = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      expect(((await currentDashboard.json()) as DashboardStatsResponse).totals.alerts).toBe(2);
      expect(decisionIndexQueryCount()).toBe(initialDecisionIndexQueries);
      expect(queryAllSpy.mock.calls.some(([sql]) => sql.includes('dashboard_record_changes'))).toBe(true);
    } finally {
      nowSpy.mockRestore();
      controller.stopBackgroundTasks();
      database.close();
    }
  });

});
