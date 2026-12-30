import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp, type CreateAppOptions } from '../../app';
import { createRuntimeConfig } from '../../config';
import { CrowdsecDatabase } from '../../database';
import type { InstanceSyncOverrides } from '../../instances-config';
import { createDisabledIpGeolocator } from '../../ip-geolocation';

/*
 * Behavior was often added for the first instance only. These tests run every scenario for both
 * the first and another instance.
 */
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const both = [['first', 0], ['second', 1]] as const;

let close: Array<() => void> = [];
beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  for (const operation of close.splice(0).reverse()) operation();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function fakeClient() {
  const status = { isConnected: true, lastCheck: null, lastError: null, offline_since: null };
  return {
    hasAuthConfig: vi.fn(() => true),
    hasToken: vi.fn(() => true),
    login: vi.fn(async () => true),
    updateStatus: vi.fn((isConnected: boolean) => { status.isConnected = isConnected; }),
    getStatus: () => ({ ...status }),
    heartbeat: vi.fn(async () => {}),
    sendUsageMetrics: vi.fn(async () => {}),
    fetchAlerts: vi.fn(async (): Promise<any[]> => []),
    addDecision: vi.fn(async () => ({ message: 'added' })),
    addDecisions: vi.fn(async () => ({ message: 'added' })),
    fetchAllowlists: vi.fn(async () => []),
    checkAllowlist: vi.fn(async () => ({ allowlisted: false })),
  };
}

function setup(options: {
  /** One entry per instance. */
  overrides?: InstanceSyncOverrides[];
  refreshInterval?: string;
  loaded?: boolean;
  /** Keeps the database when an app starts again on the same directory. */
  dir?: string;
  env?: Record<string, string>;
  /** Sets up a client before the app starts. */
  prepare?: (client: ReturnType<typeof fakeClient>, index: number) => void;
  workers?: Pick<CreateAppOptions, 'queryWorker' | 'syncWorker'>;
} = {}) {
  const dir = options.dir ?? mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-schedule-test-'));
  const config = createRuntimeConfig({
    DB_DIR: dir,
    CROWDSEC_USER: 'watcher',
    CROWDSEC_PASSWORD: 'secret',
    CROWDSEC_BOUNCER_PROPAGATION_DELAY: '0',
    CROWDSEC_HEARTBEAT_INTERVAL: '0',
    CONFIG_STATISTICS_ENABLED: 'false',
    AUTH_ENABLED: 'false',
    ...options.env,
  }, { defaultConfigFile: path.join(dir, 'config.yaml') });
  config.refreshIntervalMs = { '0': 0, '1m': MINUTE, '100ms': 100 }[options.refreshInterval ?? '1m']!;
  config.refreshIntervalManaged = false;
  config.bootstrapRetryDelayMs = 100;
  const base = config.instances[0];
  config.instances = (options.overrides ?? [{}, {}]).map((sync, index) => {
    const id = 'abc'[index];
    return { ...base, id, name: id.toUpperCase(), lapiUrl: `http://${id}:8080`, sync };
  });
  const database = new CrowdsecDatabase({ dataDir: dir });
  const clients = config.instances.map(fakeClient);
  clients.forEach((client, index) => options.prepare?.(client, index));
  const controller = createApp({
    config,
    database,
    ipGeolocator: createDisabledIpGeolocator(),
    lapiClients: new Map(config.instances.map((instance, index) => [instance.id, clients[index] as never])),
    startBackgroundTasks: false,
    ...options.workers,
    ...(options.loaded === false
      ? {}
      : { initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() } }),
    updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
  });
  close.push(() => rmSync(dir, { recursive: true, force: true }), () => database.close(), () => controller.stopBackgroundTasks());
  const request = (url: string, method = 'GET', body?: unknown) => controller.fetch(new Request(`http://localhost${url}`, {
    method,
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  }));
  return { config, controller, database, clients, request };
}

const DAY = 24 * 60 * MINUTE;

function silenceFailures() {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
}

function alertFrom(id: number, daysAgo: number) {
  const time = new Date(Date.now() - daysAgo * DAY).toISOString();
  return {
    id, uuid: `alert-${id}`, created_at: time, start_at: time, stop_at: time, scenario: 'crowdsecurity/ssh-bf', message: 'alert',
    source: { ip: `10.0.0.${id}`, value: `10.0.0.${id}`, scope: 'Ip' }, decisions: [],
  };
}

/** Answers requests for a time window like LAPI does. */
const serveAlerts = (alerts: Array<ReturnType<typeof alertFrom>>) => (async (_since: unknown, _until: unknown, filters: any = {}) => {
  if (filters.hasActiveDecision) return [];
  const window = filters.relativeWindow;
  return alerts.filter(({ start_at: startAt }) => !window
    || (Date.parse(startAt) >= window.startMs - window.paddingMs && Date.parse(startAt) <= window.endMs + window.paddingMs));
}) as () => Promise<any[]>;

const settle = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Workers that answer at once, so that a refresh ends without real time passing. */
const instantWorkers = () => ({
  queryWorker: {
    all: async () => [], get: async () => ({ count: 0 }), close: () => {},
  } as unknown as NonNullable<CreateAppOptions['queryWorker']>,
  syncWorker: {
    persistAlerts: async () => ({ changed: false }),
    deleteAlertsMissingBetween: async () => ({ alerts: 0, decisions: 0 }),
    deleteCachedAlerts: async () => ({ alerts: 0, decisions: 0 }),
    deleteCachedDecisions: async () => 0,
    beginDeferredSearchIndexUpdates: async () => {},
    rebuildSearchIndexes: async () => {},
    refreshDecisionDuplicateFlags: async () => {},
    cleanupOldData: async () => ({ alerts: 0, decisions: 0 }),
    clearSyncData: async () => {},
    setMeta: async () => {},
    runExclusive: async (operation: () => unknown) => operation(),
    close: () => {},
  } as unknown as NonNullable<CreateAppOptions['syncWorker']>,
});

/** Starts the background tasks on a fake clock. */
async function setupOnFakeClock(options: Parameters<typeof setup>[0] = {}) {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const context = setup({ ...options, workers: instantWorkers() });
  const pass = async (durationMs: number) => {
    for (let elapsed = 0; elapsed < durationMs; elapsed += 10 * SECOND) {
      await vi.advanceTimersByTimeAsync(10 * SECOND);
      for (let turn = 0; turn < 3; turn += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  context.controller.startBackgroundTasks();
  await vi.advanceTimersByTimeAsync(0);
  return { ...context, pass };
}

/** Counts refreshes, each of which can take several requests, by the fake time they ran at. */
function countRefreshes(client: ReturnType<typeof fakeClient>) {
  const times = new Set<number>();
  client.fetchAlerts.mockImplementation(async () => { times.add(Math.floor(Date.now() / (10 * SECOND))); return []; });
  return times;
}

describe.each(both)('refresh schedule of the %s instance', (_name, index) => {
  const overridesFor = (sync: InstanceSyncOverrides) => (index === 0 ? [sync, {}] : [{}, sync]);

  test('slows down while idle and refreshes at once when the UI is used again', async () => {
    const { clients, request, pass } = await setupOnFakeClock();
    await pass(4 * MINUTE);
    const refreshes = countRefreshes(clients[index]);
    await pass(20 * MINUTE);
    expect(refreshes.size).toBe(2);

    refreshes.clear();
    await request('/api/config');
    await pass(10 * SECOND);
    expect(refreshes.size).toBe(1);
  });

  test('uses its own idle settings', async () => {
    const { clients, pass } = await setupOnFakeClock({ overrides: overridesFor({ idleRefreshIntervalMs: 5 * MINUTE, idleThresholdMs: 30 * SECOND }) });
    await pass(2 * MINUTE);
    const own = countRefreshes(clients[index]);
    const other = countRefreshes(clients[1 - index]);
    await pass(20 * MINUTE);
    expect(own.size).toBe(4);
    expect(other.size).toBeLessThan(4);
  });

  test('uses its own refresh interval, which activity after a pause does not shorten', async () => {
    const { clients, request, pass } = await setupOnFakeClock({ overrides: overridesFor({ refreshIntervalMs: 60 * MINUTE }) });
    const refreshes = countRefreshes(clients[index]);
    await pass(30 * MINUTE);
    await request('/api/config');
    await pass(10 * SECOND);
    expect(refreshes.size).toBe(0);
    await pass(31 * MINUTE);
    expect(refreshes.size).toBe(1);
  });

  test('follows interval changes in the UI unless it has its own', async () => {
    const { clients, request, pass } = await setupOnFakeClock({ refreshInterval: '0', overrides: overridesFor({}) });
    const refreshes = countRefreshes(clients[index]);
    await pass(3 * MINUTE);
    expect(refreshes.size).toBe(0);
    expect((await request('/api/config/refresh-interval', 'PUT', { interval: '1m' })).status).toBe(200);
    await pass(MINUTE);
    expect(refreshes.size).toBe(1);
    await request('/api/config/refresh-interval', 'PUT', { interval: 'manual' });
    refreshes.clear();
    await pass(3 * MINUTE);
    expect(refreshes.size).toBe(0);
  });

  test('an interval change in the UI does not postpone an instance with its own interval', async () => {
    const { clients, request, pass } = await setupOnFakeClock({ overrides: overridesFor({ refreshIntervalMs: 60 * MINUTE }) });
    const refreshes = countRefreshes(clients[index]);
    await pass(55 * MINUTE);
    await request('/api/config/refresh-interval', 'PUT', { interval: '5m' });
    await pass(6 * MINUTE);
    expect(refreshes.size).toBe(1);
  });

  test('is refreshed by a page read when it has no schedule', async () => {
    const { clients, request } = setup({ overrides: overridesFor({ refreshIntervalMs: 0 }) });
    expect((await request('/api/alerts?page=1')).status).toBe(200);
    expect(clients[index].fetchAlerts).toHaveBeenCalled();
    expect(clients[1 - index].fetchAlerts).not.toHaveBeenCalled();
  });

  test('does not keep the others from starting without LAPI authentication', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { controller, clients } = setup({ refreshInterval: '100ms', loaded: false });
    clients[index].hasAuthConfig.mockReturnValue(false);
    clients[index].hasToken.mockReturnValue(false);
    clients[index].login.mockResolvedValue(false);
    clients[index].fetchAlerts.mockRejectedValue(new Error('no authentication'));
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(clients[1 - index].fetchAlerts).toHaveBeenCalled(), { timeout: 5_000 });
  });

  test('refreshes again after an unexpected error during startup', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { controller, database, clients } = setup({ refreshInterval: '100ms', loaded: false });
    vi.spyOn(database, 'purgeCompletedAlertDeletions').mockImplementationOnce(() => { throw new Error('database or disk is full'); });
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 10_000 });
    clients[index].fetchAlerts.mockClear();
    await vi.waitFor(() => expect(clients[index].fetchAlerts.mock.calls.length).toBeGreaterThan(3), { timeout: 5_000 });
  });

  test('is still retried after an interval change when its history could not be loaded', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { config, controller, clients, request } = setup({ loaded: false });
    config.bootstrapRetryDelayMs = 1_000;
    clients[index].fetchAlerts.mockRejectedValue(new Error('unreachable'));
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('partial'), { timeout: 10_000 });
    expect((await request('/api/config/refresh-interval', 'PUT', { interval: '5m' })).status).toBe(200);
    clients[index].fetchAlerts.mockResolvedValue([]);
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 10_000 });
  });

  test('retries its history with its own delay', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { config, controller, clients } = setup({ loaded: false, overrides: overridesFor({ bootstrapRetryDelayMs: 200 }) });
    config.bootstrapRetryDelayMs = 60 * MINUTE;
    clients[index].fetchAlerts.mockRejectedValueOnce(new Error('unreachable')).mockRejectedValueOnce(new Error('unreachable'));
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('partial'), { timeout: 5_000 });
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 5_000 });
  });

  test('is not retried when its own settings disable that', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { controller, clients } = setup({ loaded: false, overrides: overridesFor({ bootstrapRetryEnabled: false }) });
    clients[index].fetchAlerts.mockRejectedValue(new Error('unreachable'));
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('partial'), { timeout: 5_000 });
    const attempts = clients[index].fetchAlerts.mock.calls.length;
    await settle(1_000);
    expect(clients[index].fetchAlerts.mock.calls.length).toBe(attempts);
  });

  test('refetches everything since its last refresh when the latest window is requested', async () => {
    const { clients, request, pass } = await setupOnFakeClock({ overrides: overridesFor({ refreshIntervalMs: 24 * 60 * MINUTE }) });
    await request('/api/config/manual-refresh', 'PUT', { enabled: true });
    await request('/api/cache/refresh', 'POST', { mode: 'delta' });
    await pass(3 * 60 * MINUTE);
    clients[index].fetchAlerts.mockClear();
    const response = request('/api/cache/refresh', 'POST', { mode: 'latest' });
    await pass(10 * SECOND);
    expect((await response).status).toBe(200);
    const starts = (clients[index].fetchAlerts.mock.calls as any[]).flatMap((call) => call[2]?.relativeWindow?.startMs ?? []);
    expect(Date.now() - Math.min(...starts)).toBeGreaterThanOrEqual(3 * 60 * MINUTE);
  });

  test('does not show the import overlay for a regular refresh', async () => {
    const { controller, clients, request } = setup();
    await request('/api/config/manual-refresh', 'PUT', { enabled: true });
    let release!: () => void;
    clients[index].fetchAlerts.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([]); }));
    const running = request('/api/cache/refresh', 'POST', { mode: 'delta' });
    await vi.waitFor(() => expect(clients[index].fetchAlerts).toHaveBeenCalled());
    const status = controller.getSyncStatus();
    release();
    await running;
    expect(status.isSyncing).toBe(false);
    expect(status.instances?.some((instance) => instance.isSyncing)).toBe(false);
  });

  test('notifies the pages of every instance when its refresh removes outdated rows', async () => {
    const { controller, request } = setup({
      workers: {
        ...instantWorkers(),
        syncWorker: { ...instantWorkers().syncWorker, cleanupOldData: async () => ({ alerts: 1, decisions: 0 }) } as never,
      },
      overrides: overridesFor({ refreshIntervalMs: 0 }),
    });
    const published: string[][] = [];
    controller.subscribeCacheUpdates((_updatedAt, instanceIds) => { published.push(instanceIds); });
    expect((await request('/api/alerts?page=1')).status).toBe(200);
    await vi.waitFor(() => expect(published.flat()).toEqual(expect.arrayContaining(['a', 'b'])));
  });

  test.each([
    ['/api/decisions', { ip: '203.0.113.9' }],
    ['/api/decisions/bulk-add', { values: ['203.0.113.9'] }],
  ])('reports a decision added through %s that cannot be listed yet', async (url, body) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { clients, request } = setup();
    clients[index].fetchAlerts.mockRejectedValue(new Error('timed out'));
    const response = await request(url, 'POST', { ...body, duration: '4h', type: 'ban', scope: 'all' });
    expect(response.status).toBe(200);
    const { results } = await response.json() as { results: Array<{ success: boolean; sync_error?: string }> };
    expect(results.map((result) => result.success)).toEqual([true, true]);
    expect(results[index].sync_error).toContain('timed out');
    expect(results[1 - index].sync_error).toBeUndefined();
  });

  test.each([
    ['/api/decisions', { ip: '203.0.113.9' }],
    ['/api/decisions/bulk-add', { values: ['203.0.113.9'] }],
  ])('holds a decision added through %s during a running sync once the request returns', async (url, body) => {
    const { clients, database, request } = setup();
    await request('/api/config/manual-refresh', 'PUT', { enabled: true });
    const client = clients[index];
    const id = ['a', 'b'][index];
    let alerts: any[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    client.fetchAlerts.mockImplementationOnce(async () => { await gate; return []; });
    client.fetchAlerts.mockImplementation(async () => alerts);
    const add = async () => {
      const createdAt = new Date().toISOString();
      alerts = [{
        id: 7, uuid: 'added', created_at: createdAt, start_at: createdAt, stop_at: createdAt, scenario: 'manual/web-ui', message: 'manual',
        source: { ip: '203.0.113.9', value: '203.0.113.9', scope: 'Ip' },
        decisions: [{ id: 70, type: 'ban', origin: 'cscli', scope: 'Ip', value: '203.0.113.9', duration: '4h', scenario: 'manual/web-ui' }],
      }];
      return { message: 'added' };
    };
    client.addDecision.mockImplementation(add);
    client.addDecisions.mockImplementation(add);

    const running = request('/api/cache/refresh', 'POST', { mode: 'delta' });
    await vi.waitFor(() => expect(client.fetchAlerts).toHaveBeenCalled());
    const added = request(url, 'POST', { ...body, duration: '4h', reason: 'manual', type: 'ban', scope: 'instance', instance_id: id });
    await vi.waitFor(() => expect(alerts).toHaveLength(1));
    release();
    expect((await added).status).toBe(200);
    expect(database.countDecisions(id)).toBe(1);
    await running;
  });

  test('loads its history again after an update from a version that removed it after the global lookback', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-schedule-test-'));
    const options = { loaded: false, dir, env: { CROWDSEC_LOOKBACK_PERIOD: '7d' }, overrides: overridesFor({ lookbackPeriod: '30d' }) };
    const id = ['a', 'b'][index];
    const start = async () => {
      const app = setup(options);
      app.clients[index].fetchAlerts.mockImplementation(serveAlerts([alertFrom(1, 20)]));
      app.controller.startBackgroundTasks();
      await vi.waitFor(() => expect(app.controller.getSyncStatus().state).toBe('complete'), { timeout: 10_000 });
      return app;
    };

    // Earlier versions did not record that an instance keeps its own lookback.
    const stringify = JSON.stringify;
    const older = vi.spyOn(JSON, 'stringify').mockImplementation(((value: any, ...rest: []) => (
      stringify(value?.keepsOwnLookback ? { ...value, keepsOwnLookback: undefined } : value, ...rest)
    )) as typeof JSON.stringify);
    const before = await start();
    older.mockRestore();
    before.controller.stopBackgroundTasks();
    before.database.deleteOldAlerts(new Date(Date.now() - 7 * DAY).toISOString());
    expect(before.database.countAlerts(id)).toBe(0);

    expect((await start()).database.countAlerts(id)).toBe(1);
  });

  test('holds up no reads in manual mode while it does not answer, and is tried again after a while', async () => {
    const { clients, request } = setup({ refreshInterval: '0' });
    const status = { isConnected: false, lastCheck: new Date().toISOString(), lastError: 'timeout', offline_since: null };
    clients[index].getStatus = () => status as never;
    const releases: Array<() => void> = [];
    clients[index].fetchAlerts.mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve([])); }));
    expect((await request('/api/alerts?page=1')).status).toBe(200);
    expect(clients[1 - index].fetchAlerts).toHaveBeenCalled();
    expect(clients[index].fetchAlerts).not.toHaveBeenCalled();

    status.lastCheck = new Date(Date.now() - 2 * MINUTE).toISOString();
    // Its request stays open throughout. Several reads, because the order of the two refreshes varies.
    for (let read = 0; read < 5; read += 1) {
      const refreshes = clients[1 - index].fetchAlerts.mock.calls.length;
      expect((await request('/api/alerts?page=1')).status).toBe(200);
      expect(clients[1 - index].fetchAlerts.mock.calls.length).toBeGreaterThan(refreshes);
    }
    await vi.waitFor(() => expect(clients[index].fetchAlerts).toHaveBeenCalled());
    clients[index].fetchAlerts.mockImplementation(async () => []);
    for (const release of releases) release();
  });

  test('is refreshed after a full refresh when a decision was added to it meanwhile', async () => {
    const { clients, request } = setup();
    await request('/api/config/manual-refresh', 'PUT', { enabled: true });
    const client = clients[index];
    const other = clients[1 - index];
    const releases: Array<() => void> = [];
    other.fetchAlerts.mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve([])); }));
    const full = request('/api/cache/refresh', 'POST', { mode: 'full' });
    await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
    await settle(300);
    const fetches = client.fetchAlerts.mock.calls.length;

    // The full refresh may be past the new decision, and a second sync must not write next to it.
    const added = await request('/api/decisions', 'POST', { ip: '203.0.113.9', duration: '4h', type: 'ban', scope: 'instance', instance_id: ['a', 'b'][index] });
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ results: [{ success: true, sync_error: expect.stringContaining('history is being loaded') }] });
    await settle(300);
    expect(client.fetchAlerts.mock.calls.length).toBe(fetches);

    other.fetchAlerts.mockImplementation(async () => []);
    for (const release of releases) release();
    expect((await full).status).toBe(200);
    const loaded = client.fetchAlerts.mock.calls.length;
    await vi.waitFor(() => expect(client.fetchAlerts.mock.calls.length).toBeGreaterThan(loaded));
  });

  test('reports a decision added to it that cannot be listed because its history could not be loaded', async () => {
    silenceFailures();
    const { clients, request } = setup({ loaded: false });
    clients[index].fetchAlerts.mockRejectedValue(new Error('unreachable'));
    const added = await request('/api/decisions', 'POST', { ip: '203.0.113.9', duration: '4h', type: 'ban', scope: 'instance', instance_id: ['a', 'b'][index] });
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ results: [{ success: true, sync_error: expect.any(String) }] });
  });

  test('is still retried after no instance could log in for a while', async () => {
    silenceFailures();
    const { controller, clients } = setup({ loaded: false });
    clients[index].fetchAlerts.mockRejectedValue(new Error('unreachable'));
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('partial'), { timeout: 10_000 });
    for (const client of clients) { client.hasToken.mockReturnValue(false); client.login.mockResolvedValue(false); }
    for (const client of clients) await vi.waitFor(() => expect(client.login).toHaveBeenCalled(), { timeout: 10_000 });
    await settle(200);
    for (const client of clients) { client.hasToken.mockReturnValue(true); client.login.mockResolvedValue(true); }
    clients[index].fetchAlerts.mockResolvedValue([]);
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 10_000 });
  });

  test('keeps what an import has stored when the cache is to be cleared meanwhile', async () => {
    const { controller, clients, database, request } = setup({ loaded: false, env: { CROWDSEC_LOOKBACK_PERIOD: '4d', CROWDSEC_ALERT_SYNC_CHUNK: '1d' } });
    const id = ['a', 'b'][index];
    const serve = serveAlerts([0.5, 1.5, 2.5, 3.5].map((daysAgo, position) => alertFrom(position + 1, daysAgo))) as (...parameters: unknown[]) => Promise<any[]>;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    clients[index].fetchAlerts.mockImplementation((async (...parameters: unknown[]) => {
      if (database.countAlerts(id) >= 2) await gate;
      return serve(...parameters);
    }) as never);
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(database.countAlerts(id)).toBeGreaterThanOrEqual(2), { timeout: 10_000 });
    const response = await Promise.race([request('/api/cache/clear', 'POST'), settle(2_000)]);
    release();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 10_000 });
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({ code: 'REFRESH_IN_PROGRESS' });
    expect(database.countAlerts(id)).toBe(4);
    // The import reports that it is complete shortly before it ends.
    await vi.waitFor(async () => expect((await request('/api/cache/clear', 'POST')).status).toBe(200), { timeout: 5_000 });
    expect(database.countAlerts(id)).toBe(4);
  });

  test('does not leave the others empty when it is due for a retry while the cache is cleared', async () => {
    silenceFailures();
    const { controller, clients, database, request } = setup({ loaded: false, overrides: overridesFor({ bootstrapRetryDelayMs: 400 }) });
    const other = clients[1 - index];
    const serve = serveAlerts([alertFrom(1, 1)]) as (...parameters: unknown[]) => Promise<any[]>;
    other.fetchAlerts.mockImplementation(serve as never);
    clients[index].fetchAlerts.mockRejectedValue(new Error('unreachable'));
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('partial'), { timeout: 10_000 });

    // The clear waits for this sync, and the retry is due before it ends.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const syncs = other.fetchAlerts.mock.calls.length;
    other.fetchAlerts.mockImplementation((async (...parameters: unknown[]) => { await gate; return serve(...parameters); }) as never);
    const added = request('/api/decisions', 'POST', { ip: '203.0.113.9', duration: '4h', type: 'ban', scope: 'instance', instance_id: ['b', 'a'][index] });
    await vi.waitFor(() => expect(other.fetchAlerts.mock.calls.length).toBeGreaterThan(syncs));
    clients[index].fetchAlerts.mockImplementation(serve as never);
    const cleared = request('/api/cache/clear', 'POST');
    await settle(1_000);
    release();
    await added;
    expect((await cleared).status).toBe(200);
    expect(['a', 'b'].map((id) => database.countAlerts(id))).toEqual([1, 1]);
    expect(controller.getSyncStatus().state).toBe('complete');
  });

  test('holds up no reads while it accepts the login but does not deliver alerts', async () => {
    const { clients, request } = setup({ refreshInterval: '0' });
    const client = clients[index];
    client.updateStatus(false);
    let hasToken = false;
    client.hasToken.mockImplementation(() => hasToken);
    client.login.mockImplementation(async () => { hasToken = true; client.updateStatus(true); return true; });
    client.getStatus = ((getStatus) => () => ({ ...getStatus(), lastCheck: new Date(Date.now() - 2 * MINUTE).toISOString() as never }))(client.getStatus);
    let fail!: () => void;
    client.fetchAlerts.mockImplementation(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('timed out')); }));
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect((await request('/api/alerts?page=1')).status).toBe(200);
    await vi.waitFor(() => expect(client.fetchAlerts).toHaveBeenCalledTimes(1));
    expect((await request('/api/alerts?page=1')).status).toBe(200);

    // A heartbeat still gets through after the refresh failed. That is no reason to wait for the next one.
    fail();
    await settle(200);
    client.updateStatus(true);
    expect((await request('/api/alerts?page=1')).status).toBe(200);
    expect(client.fetchAlerts).toHaveBeenCalledTimes(1);
  });

  test('gets smaller requests when it was unreachable and a large one times out', async () => {
    silenceFailures();
    // A refresh covers its interval, or the time since the last one, which only the first instance has here.
    const { clients, database, request } = setup({ overrides: overridesFor({ refreshIntervalMs: 120 * MINUTE }) });
    await request('/api/config/manual-refresh', 'PUT', { enabled: true });
    if (index === 0) vi.setSystemTime(Date.now() + 119 * MINUTE);
    const client = clients[index];
    const serve = serveAlerts([alertFrom(1, 100 / 1_440), alertFrom(2, 5 / 1_440)]) as (...parameters: unknown[]) => Promise<any[]>;
    client.updateStatus(false);
    let timeouts = 0;
    client.fetchAlerts.mockImplementation((async (since: unknown, until: unknown, filters: any = {}) => {
      if (filters.relativeWindow && filters.relativeWindow.endMs - filters.relativeWindow.startMs > 70 * MINUTE) {
        timeouts += 1;
        throw Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
      }
      return serve(since, until, filters);
    }) as never);
    expect((await request('/api/cache/refresh', 'POST', { mode: 'delta' })).status).toBe(200);
    expect(timeouts).toBeGreaterThan(0);
    expect(database.countAlerts(['a', 'b'][index])).toBe(2);
  });

  test('keeps what a retry of its history loads while an older refresh is still running', async () => {
    silenceFailures();
    const { controller, clients, database, request } = setup({ loaded: false, overrides: overridesFor({ bootstrapRetryDelayMs: 1_000 }) });
    await request('/api/config/manual-refresh', 'PUT', { enabled: true });
    const client = clients[index];
    const id = ['a', 'b'][index];
    client.fetchAlerts.mockRejectedValue(new Error('unreachable'));
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('partial'), { timeout: 10_000 });
    client.fetchAlerts.mockImplementation(serveAlerts([alertFrom(1, 1 / 1_440)]));
    let release!: () => void;
    client.fetchAlerts.mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve([]); }));
    const refreshed = request('/api/cache/refresh', 'POST', { mode: 'delta' });
    await vi.waitFor(() => expect(release).toBeDefined());
    // Long enough for the retry to be due, and to finish if it does not wait.
    for (let waited = 0; waited < 4_000 && database.countAlerts(id) === 0; waited += 100) await settle(100);
    await settle(200);
    release();
    await refreshed;
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 10_000 });
    expect(database.countAlerts(id)).toBe(1);
  }, 20_000);

  test('is retried after a full refresh that could not load all of its history', async () => {
    silenceFailures();
    const { controller, clients, request } = setup({ loaded: false });
    await request('/api/config/manual-refresh', 'PUT', { enabled: true });
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 10_000 });
    clients[index].fetchAlerts.mockRejectedValueOnce(new Error('unreachable'));
    await vi.waitFor(async () => expect((await request('/api/cache/refresh', 'POST', { mode: 'full' })).status).toBe(200), { timeout: 5_000 });
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 10_000 });
    expect(controller.getSyncStatus().instances?.[index].state).toBe('complete');
  }, 20_000);

  test.each([
    ['/api/decisions', { ip: '203.0.113.9' }],
    ['/api/decisions/bulk-add', { values: ['203.0.113.9'] }],
  ])('reports a decision added through %s as added when loading the cache fails unexpectedly', async (url, body) => {
    silenceFailures();
    const { database, request } = setup({ loaded: false });
    vi.spyOn(database, 'countAlerts').mockImplementation(() => { throw new Error('database is locked'); });
    const response = await request(url, 'POST', { ...body, duration: '4h', type: 'ban', scope: 'instance', instance_id: ['a', 'b'][index] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ results: [{ success: true, sync_error: 'database is locked' }] });
  });
});

test('every instance that does not answer is tried again in manual mode', async () => {
  silenceFailures();
  const { clients, request } = setup({ refreshInterval: '0', overrides: [{}, {}, {}] });
  for (const client of clients.slice(1)) {
    const status = { isConnected: false, lastCheck: new Date(Date.now() - 2 * MINUTE).toISOString(), lastError: 'timeout', offline_since: null };
    client.getStatus = () => status as never;
    client.fetchAlerts.mockRejectedValue(new Error('unreachable'));
  }
  expect((await request('/api/alerts?page=1')).status).toBe(200);
  await vi.waitFor(() => { for (const client of clients) expect(client.fetchAlerts).toHaveBeenCalled(); });
});

test('a page opened during a full refresh without a cache does not hold up its cleanup', async () => {
  const { clients, database, request } = setup({ loaded: false, env: { CROWDSEC_LOOKBACK_PERIOD: '7d' } });
  await request('/api/config/manual-refresh', 'PUT', { enabled: true });
  const old = alertFrom(9, 30);
  database.insertAlert({
    $id: 9, $instance_id: 'a', $uuid: old.uuid, $created_at: old.created_at, $scenario: old.scenario,
    $source_ip: old.source.ip, $message: old.message, $raw_data: JSON.stringify(old),
  });
  const releases: Array<() => void> = [];
  for (const client of clients) client.fetchAlerts.mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve([])); }));
  const full = request('/api/cache/refresh', 'POST', { mode: 'full' });
  await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
  const read = request('/api/alerts?page=1');
  await settle(200);
  for (const client of clients) client.fetchAlerts.mockImplementation(async () => []);
  for (const release of releases) release();
  expect((await read).status).toBe(200);
  expect((await full).status).toBe(200);
  expect(database.countAlerts('a')).toBe(0);
});

test.each([1, 2])('%i instance(s): loading starts again after the database could not be read once', async (count) => {
  silenceFailures();
  const { controller, database, request } = setup({ loaded: false, overrides: Array.from({ length: count }, () => ({})) });
  vi.spyOn(database, 'countAlerts').mockImplementationOnce(() => { throw new Error('database is locked'); });
  controller.startBackgroundTasks();
  await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 10_000 });
  await vi.waitFor(async () => expect((await request('/api/cache/clear', 'POST')).status).toBe(200), { timeout: 5_000 });
}, 20_000);

test.each([
  ['a cache clear', '/api/cache/clear', undefined],
  ['a full refresh', '/api/cache/refresh', { mode: 'full' }],
])('%s waits for running syncs of other instances and starts no scheduled ones', async (_name, url, body) => {
  const { controller, clients, request } = setup({ overrides: [{}, { refreshIntervalMs: 50 }] });
  await request('/api/config/manual-refresh', 'PUT', { enabled: true });
  const releases: Array<() => void> = [];
  const block = () => new Promise<any[]>((resolve) => { releases.push(() => resolve([])); });
  clients[1].fetchAlerts.mockImplementation(block);
  controller.startBackgroundTasks();
  await vi.waitFor(() => expect(releases).toHaveLength(1));

  // The history of the first instance only loads once the running sync has ended.
  clients[0].fetchAlerts.mockImplementation(block);
  const replaced = request(url, 'POST', body);
  await settle(200);
  expect(releases).toHaveLength(1);

  clients[1].fetchAlerts.mockImplementation(async () => []);
  releases[0]();
  await vi.waitFor(() => expect(releases.length).toBeGreaterThan(1));
  // Whatever loads now is history. No scheduled sync may join in until all of it is there.
  await settle(200);
  const loaded = clients[1].fetchAlerts.mock.calls.length;
  await settle(300);
  expect(clients[1].fetchAlerts.mock.calls.length).toBe(loaded);

  clients[0].fetchAlerts.mockImplementation(async () => []);
  for (const release of releases) release();
  expect((await replaced).status).toBe(200);
  await vi.waitFor(() => expect(clients[1].fetchAlerts.mock.calls.length).toBeGreaterThan(loaded));
});

test('an instance whose history failed keeps its longer retry delay while another one is retried', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const { controller, clients } = setup({ loaded: false, overrides: [{ bootstrapRetryDelayMs: 100 }, { bootstrapRetryDelayMs: 60 * MINUTE }] });
  clients[0].fetchAlerts.mockRejectedValueOnce(new Error('unreachable')).mockRejectedValueOnce(new Error('unreachable'));
  clients[1].fetchAlerts.mockRejectedValue(new Error('unreachable'));
  controller.startBackgroundTasks();
  // Nothing is cached after the first attempt, so the first retry includes both.
  await vi.waitFor(() => expect(controller.getSyncStatus().instances?.[0].state).toBe('complete'), { timeout: 5_000 });
  await settle(500);
  const attempts = clients[1].fetchAlerts.mock.calls.length;
  await settle(700);
  expect(clients[1].fetchAlerts.mock.calls.length).toBe(attempts);
  expect(controller.getSyncStatus().state).toBe('partial');
});

test('instances whose history failed are each retried at their own time', async () => {
  silenceFailures();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  // Without a schedule, every request belongs to an attempt.
  const attempts = [0, 1, 2].map(() => new Set<number>());
  const start = Date.now();
  const { controller, pass } = await setupOnFakeClock({
    loaded: false,
    refreshInterval: '0',
    env: { CROWDSEC_LOOKBACK_PERIOD: '1h' },
    overrides: [{}, { bootstrapRetryDelayMs: 2 * MINUTE }, { bootstrapRetryDelayMs: 9 * MINUTE }],
    prepare: (client, index) => {
      if (index === 0) return;
      client.fetchAlerts.mockImplementation(async () => {
        attempts[index].add(Math.round((Date.now() - start) / MINUTE));
        throw new Error('unreachable');
      });
    },
  });
  await pass(32 * MINUTE);
  // The delay doubles up to 15 minutes. Neither instance moves the other's next attempt.
  expect([...attempts[1]]).toEqual([0, 2, 6, 14, 29]);
  expect([...attempts[2]]).toEqual([0, 9, 24]);
  expect(controller.getSyncStatus().instances?.map(({ state }) => state)).toEqual(['complete', 'failed', 'failed']);
});
