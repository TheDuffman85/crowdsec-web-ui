import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../../app';
import { createRuntimeConfig } from '../../config';
import { createDisabledIpGeolocator } from '../../ip-geolocation';
import { LapiClient } from '../../lapi';
import { CrowdsecDatabase } from '../../database';
import { DatabaseSyncWorker } from '../../sync-worker-client';
import { parseGoDuration } from '../../utils/duration';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeClient(name: string, options: { failAdd?: boolean } = {}) {
  const status = { isConnected: true, lastCheck: null, lastError: null, offline_since: null };
  return {
    hasAuthConfig: () => true,
    hasToken: () => true,
    login: vi.fn(async () => true),
    updateStatus: vi.fn(),
    getStatus: () => ({ ...status }),
    heartbeat: vi.fn(async () => {}),
    sendUsageMetrics: vi.fn(async () => {}),
    fetchAlerts: vi.fn(async (): Promise<any[]> => []),
    getAlertById: vi.fn(async (id: string) => ({ id: Number(id), created_at: new Date().toISOString(), decisions: [] })),
    addDecision: vi.fn(async () => {
      if (options.failAdd) throw new Error(`${name} unavailable`);
      return { message: `${name} added` };
    }),
    fetchAllowlists: vi.fn(async (): Promise<any[]> => []),
    checkAllowlist: vi.fn(async (): Promise<{ allowlisted: boolean; reason?: string }> => ({ allowlisted: false })),
    deleteAlert: vi.fn(async () => ({ message: `${name} alert deleted` })),
    deleteDecision: vi.fn(async () => ({ message: `${name} decision deleted` })),
    deleteDecisionsByValue: vi.fn(async (): Promise<number> => 0),
  };
}

function createMultiController(options: {
  secondaryAddFails?: boolean;
  secondarySyncNeverCompletes?: boolean;
  secondaryName?: string;
  manualDecisionScenarios?: string[];
  secondaryManualDecisionScenarios?: string[];
  startBackgroundTasks?: boolean;
  secondaryRefreshIntervalMs?: number;
  createSyncWorker?: (database: CrowdsecDatabase) => DatabaseSyncWorker;
} = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-test-'));
  tempDirs.push(dir);
  const config = createRuntimeConfig({
    DB_DIR: dir,
    CROWDSEC_USER: 'watcher',
    CROWDSEC_PASSWORD: 'secret',
    CROWDSEC_REFRESH_INTERVAL: '1h',
    CROWDSEC_BOUNCER_PROPAGATION_DELAY: '0',
    AUTH_ENABLED: 'false',
  }, { defaultConfigFile: path.join(dir, 'config.yaml') });
  const base = config.instances[0];
  config.manualDecisionScenarios = options.manualDecisionScenarios ?? [];
  config.instances = [
    { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
    {
      ...base,
      id: 'secondary',
      name: options.secondaryName || 'Secondary',
      lapiUrl: 'http://secondary:8080',
      manualDecisionScenarios: options.secondaryManualDecisionScenarios,
      ...(options.secondaryRefreshIntervalMs ? { sync: { ...base.sync, refreshIntervalMs: options.secondaryRefreshIntervalMs } } : {}),
    },
  ];
  const database = new CrowdsecDatabase({ dataDir: dir });
  const primary = fakeClient('primary');
  const secondary = fakeClient('secondary', { failAdd: options.secondaryAddFails });
  if (options.secondarySyncNeverCompletes) {
    secondary.fetchAlerts.mockImplementation(() => new Promise(() => {}));
  }
  const controller = createApp({
    config,
    ipGeolocator: createDisabledIpGeolocator(),
    database,
    syncWorker: options.createSyncWorker?.(database),
    lapiClients: new Map([
      ['primary', primary as never],
      ['secondary', secondary as never],
    ]),
    startBackgroundTasks: options.startBackgroundTasks === true,
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
  });
  return { controller, database, primary, secondary };
}

describe('multi-instance heartbeats', () => {
  test('uses each instance client and interval, including the global fallback', async () => {
    const { controller, database, primary, secondary } = createMultiController();
    controller.config.heartbeatIntervalMs = 5_000;
    controller.config.instances[1].sync = { heartbeatIntervalMs: 2_000 };
    vi.useFakeTimers();
    try {
      controller.startBackgroundTasks();
      controller.startBackgroundTasks();
      await vi.advanceTimersByTimeAsync(0);
      expect(primary.heartbeat).toHaveBeenCalledTimes(1);
      expect(secondary.heartbeat).toHaveBeenCalledTimes(1);
      expect(primary.sendUsageMetrics).toHaveBeenCalledTimes(1);
      expect(secondary.sendUsageMetrics).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(4_000);
      expect(primary.heartbeat).toHaveBeenCalledTimes(1);
      expect(secondary.heartbeat).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(primary.heartbeat).toHaveBeenCalledTimes(2);
      expect(secondary.heartbeat).toHaveBeenCalledTimes(3);

      controller.stopBackgroundTasks();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(primary.heartbeat).toHaveBeenCalledTimes(2);
      expect(secondary.heartbeat).toHaveBeenCalledTimes(3);
    } finally {
      controller.stopBackgroundTasks();
      vi.useRealTimers();
      database.close();
    }
  });

  test.each([
    { global: 5_000, primary: 0, secondary: undefined, expected: [0, 3] },
    { global: 0, primary: undefined, secondary: 5_000, expected: [0, 3] },
    { global: 5_000, primary: undefined, secondary: 0, expected: [3, 0] },
    { global: 0, primary: undefined, secondary: undefined, expected: [0, 0] },
  ])('respects disabled intervals: $global / $primary / $secondary', async (intervals) => {
    const { controller, database, primary, secondary } = createMultiController();
    controller.config.heartbeatIntervalMs = intervals.global;
    controller.config.instances[0].sync = { heartbeatIntervalMs: intervals.primary };
    controller.config.instances[1].sync = { heartbeatIntervalMs: intervals.secondary };
    vi.useFakeTimers();
    try {
      controller.startBackgroundTasks();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(primary.heartbeat).toHaveBeenCalledTimes(intervals.expected[0]);
      expect(primary.sendUsageMetrics).toHaveBeenCalledTimes(intervals.expected[0]);
      expect(secondary.heartbeat).toHaveBeenCalledTimes(intervals.expected[1]);
      expect(secondary.sendUsageMetrics).toHaveBeenCalledTimes(intervals.expected[1]);
    } finally {
      controller.stopBackgroundTasks();
      vi.useRealTimers();
      database.close();
    }
  });

  test('isolates slow requests and does not reschedule an in-flight heartbeat after shutdown', async () => {
    const { controller, database, primary, secondary } = createMultiController();
    controller.config.heartbeatIntervalMs = 1_000;
    let releaseHeartbeat!: () => void;
    primary.heartbeat.mockImplementation(() => new Promise<void>((resolve) => { releaseHeartbeat = resolve; }));
    vi.useFakeTimers();
    try {
      controller.startBackgroundTasks();
      await vi.advanceTimersByTimeAsync(0);
      // Restart while a request is pending must join it without creating a second loop.
      controller.startBackgroundTasks();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(primary.heartbeat).toHaveBeenCalledTimes(1);
      expect(primary.sendUsageMetrics).not.toHaveBeenCalled();
      expect(secondary.heartbeat).toHaveBeenCalledTimes(5);

      releaseHeartbeat();
      await vi.advanceTimersByTimeAsync(0);
      expect(primary.sendUsageMetrics).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(primary.heartbeat).toHaveBeenCalledTimes(2);

      controller.stopBackgroundTasks();
      releaseHeartbeat();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(primary.heartbeat).toHaveBeenCalledTimes(2);
      expect(secondary.heartbeat).toHaveBeenCalledTimes(6);
    } finally {
      controller.stopBackgroundTasks();
      releaseHeartbeat?.();
      await vi.advanceTimersByTimeAsync(0);
      vi.useRealTimers();
      database.close();
    }
  });

  test('retries failures and tracks warning suppression and recovery per instance', async () => {
    const { controller, database, primary, secondary } = createMultiController();
    controller.config.heartbeatIntervalMs = 1_000;
    primary.heartbeat.mockRejectedValueOnce(new Error('primary offline'))
      .mockRejectedValueOnce(new Error('primary offline'));
    secondary.sendUsageMetrics.mockRejectedValue(new Error('secondary metrics offline'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.useFakeTimers();
    try {
      controller.startBackgroundTasks();
      await vi.advanceTimersByTimeAsync(3_000);
      expect(primary.heartbeat).toHaveBeenCalledTimes(4);
      expect(primary.sendUsageMetrics).toHaveBeenCalledTimes(2);
      expect(secondary.heartbeat).toHaveBeenCalledTimes(4);
      expect(secondary.sendUsageMetrics).toHaveBeenCalledTimes(4);
      expect(warnSpy.mock.calls.filter(([message]) => String(message).includes('heartbeat or metrics update failed')))
        .toEqual([
          ['[Primary] CrowdSec machine heartbeat or metrics update failed: primary offline'],
          ['[Secondary] CrowdSec machine heartbeat or metrics update failed: secondary metrics offline'],
        ]);
      expect(logSpy).toHaveBeenCalledWith('[Primary] CrowdSec machine heartbeat restored.');
      expect(logSpy).not.toHaveBeenCalledWith('[Secondary] CrowdSec machine heartbeat restored.');

      secondary.sendUsageMetrics.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(logSpy).toHaveBeenCalledWith('[Secondary] CrowdSec machine heartbeat restored.');
    } finally {
      controller.stopBackgroundTasks();
      vi.useRealTimers();
      warnSpy.mockRestore();
      logSpy.mockRestore();
      database.close();
    }
  });
});

describe('multi-instance startup with unreachable instances', () => {
  function createStartupController(unreachable: Set<string>) {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-test-'));
    tempDirs.push(dir);
    const config = createRuntimeConfig({
      DB_DIR: dir,
      CROWDSEC_USER: 'watcher',
      CROWDSEC_PASSWORD: 'secret',
      CROWDSEC_REFRESH_INTERVAL: '1h',
      CROWDSEC_LOOKBACK_PERIOD: '1h',
      CROWDSEC_BOOTSTRAP_RETRY_DELAY: '1h',
      AUTH_ENABLED: 'false',
    }, { defaultConfigFile: path.join(dir, 'config.yaml') });
    const base = config.instances[0];
    config.instances = ['first', 'second', 'third'].map((id) => ({ ...base, id, name: id, lapiUrl: `http://${id}:8080` }));
    const database = new CrowdsecDatabase({ dataDir: dir });
    const lapiClients = new Map(config.instances.map((instance) => [instance.id, new LapiClient({
      crowdsecUrl: instance.lapiUrl,
      auth: { mode: 'password', user: 'watcher', password: 'secret' },
      lookbackPeriod: '1h',
      version: 'test',
      fetchImpl: async (input) => {
        if (unreachable.has(instance.id)) {
          throw new TypeError('fetch failed', { cause: new Error(`connect ECONNREFUSED ${instance.id}:8080`) });
        }
        return Response.json(String(input).endsWith('/v1/watchers/login') ? { code: 200, token: 'token' } : []);
      },
    })]));
    const controller = createApp({
      config,
      ipGeolocator: createDisabledIpGeolocator(),
      database,
      lapiClients,
      startBackgroundTasks: false,
      updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
    });
    const getInstances = async () => {
      const response = await controller.fetch(new Request('http://localhost/api/config'));
      expect(response.status).toBe(200);
      const { instances } = await response.json() as {
        instances: Array<{ id: string; lapi_status: { isConnected: boolean }; sync_status: { state: string } }>;
      };
      return instances.map((instance) => [instance.id, instance.lapi_status.isConnected, instance.sync_status.state]);
    };
    return { controller, database, getInstances };
  }

  test.each(['first', 'second'])('keeps the other instances usable when the %s one is unreachable', async (down) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { controller, database, getInstances } = createStartupController(new Set([down]));
    try {
      controller.startBackgroundTasks();
      await vi.waitFor(async () => {
        expect(await getInstances()).toEqual(['first', 'second', 'third'].map((id) => (
          id === down ? [id, false, 'failed'] : [id, true, 'complete']
        )));
      }, { timeout: 15_000 });
      expect((await controller.fetch(new Request('http://localhost/api/alerts'))).status).toBe(200);
      expect(errorSpy).toHaveBeenCalledWith(
        `Authentication failed (historical sync: ${down}): fetch failed (connect ECONNREFUSED ${down}:8080)`,
      );
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      vi.restoreAllMocks();
    }
  });

  test('retries without starting an import while every instance is unreachable', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, getInstances } = createStartupController(new Set(['first', 'second', 'third']));
    try {
      controller.startBackgroundTasks();
      await vi.waitFor(() => {
        expect(logSpy).toHaveBeenCalledWith(expect.stringMatching(/^Next bootstrap attempt scheduled in .*authentication failed during startup/));
      }, { timeout: 15_000 });
      expect((await getInstances()).map(([, connected]) => connected)).toEqual([false, false, false]);
      expect(errorSpy).toHaveBeenCalledWith('Authentication failed (bootstrap: startup, second): fetch failed (connect ECONNREFUSED second:8080)');
      expect(errorSpy.mock.calls.some(([message]) => String(message).includes('Historical sync failed'))).toBe(false);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      vi.restoreAllMocks();
    }
  });
});

describe('multi-instance API', () => {
  test('publishes primary reconciliation while a queued secondary transaction remains open', async () => {
    let primaryStarted!: () => void;
    const primaryFetchStarted = new Promise<void>((resolve) => { primaryStarted = resolve; });
    let secondaryQueued!: () => void;
    const secondaryTransactionQueued = new Promise<void>((resolve) => { secondaryQueued = resolve; });
    let secondaryStarted!: () => void;
    const secondaryTransactionStarted = new Promise<void>((resolve) => { secondaryStarted = resolve; });
    let releaseSecondary!: () => void;
    const secondaryGate = new Promise<void>((resolve) => { releaseSecondary = resolve; });
    const { controller, database, primary, secondary } = createMultiController({
      createSyncWorker: (database) => {
        const worker = new DatabaseSyncWorker({ dbPath: database.cachePath });
        const runTransaction = worker.runTransaction.bind(worker);
        let transactionCount = 0;
        vi.spyOn(worker, 'runTransaction').mockImplementation(async (operation, options) => {
          // Transaction 1 is the primary's retention cleanup batch.
          const transactionNumber = ++transactionCount;
          if (transactionNumber === 3) secondaryQueued();
          const result = await runTransaction(async () => {
            if (transactionNumber === 3) secondaryStarted();
            return operation();
          }, options);
          // Force the second writer to hold SQLite's lock before the primary
          // resumes post-commit bookkeeping, making the reported race reliable.
          if (transactionNumber === 2) await secondaryTransactionStarted;
          return result;
        });
        return worker;
      },
    });
    // Keep failures quick if a synchronous main-thread write is reintroduced.
    database.db.exec('PRAGMA busy_timeout = 100');
    primary.fetchAlerts.mockImplementation(async () => {
      primaryStarted();
      await secondaryTransactionQueued;
      return [];
    });
    secondary.addDecision.mockImplementation(async () => {
      await primaryFetchStarted;
      return { message: 'secondary added' };
    });
    secondary.fetchAlerts.mockImplementation(async () => {
      await secondaryGate;
      return [];
    });
    const publishedInstances: string[][] = [];
    const unsubscribe = controller.subscribeCacheUpdates((_revision, instanceIds) => {
      publishedInstances.push(instanceIds);
    });
    const refresh = controller.fetch(new Request('http://localhost/api/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: '1.2.3.4', duration: '4h', type: 'ban', scope: 'all' }),
    }));

    try {
      // The open secondary transaction reaches its fetch independently of the primary's publication.
      await vi.waitFor(() => {
        expect(publishedInstances).toContainEqual(['primary']);
        expect(secondary.fetchAlerts).toHaveBeenCalled();
      }, { timeout: 5_000 });
      expect(primary.updateStatus).toHaveBeenLastCalledWith(true, null);
      const persisted = JSON.parse(database.getMeta('alert_reconcile_window_state')!.value);
      expect(persisted.headLastSuccess > 0 || Object.values(persisted.windows).some((value) => Number(value) > 0)).toBe(true);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect((await controller.fetch(new Request('http://localhost/api/config'))).status).toBe(200);

      releaseSecondary();
      expect((await refresh).status).toBe(200);
      expect(secondary.updateStatus).toHaveBeenLastCalledWith(true, null);
      expect(controller.getCacheLastUpdate()).not.toBeNull();
    } finally {
      releaseSecondary();
      await refresh;
      unsubscribe();
      controller.stopBackgroundTasks();
      database.close();
    }
  }, 10_000);

  test('runs every historical sync through chunk windows with a global concurrency limit of two', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-chunk-test-'));
    tempDirs.push(dir);
    const config = createRuntimeConfig({
      DB_DIR: dir,
      CROWDSEC_USER: 'watcher',
      CROWDSEC_PASSWORD: 'secret',
      CROWDSEC_LOOKBACK_PERIOD: '2d',
      CROWDSEC_ALERT_SYNC_CHUNK: '1d',
      CROWDSEC_REFRESH_INTERVAL: '1h',
      CROWDSEC_MANUAL_REFRESH_ENABLED: 'true',
      AUTH_ENABLED: 'false',
    }, { defaultConfigFile: path.join(dir, 'config.yaml') });
    const base = config.instances[0];
    config.instances = [
      { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
      { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
      { ...base, id: 'edge', name: 'Edge', lapiUrl: 'http://edge:8080' },
    ];
    const database = new CrowdsecDatabase({ dataDir: dir });
    const primary = fakeClient('primary');
    const secondary = fakeClient('secondary');
    const edge = fakeClient('edge');
    let activeRequests = 0;
    let maxActiveRequests = 0;
    const releases = new Map<string, () => void>();
    const firstRequestGates = new Map(['primary', 'secondary', 'edge'].map((instanceId) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      releases.set(instanceId, release);
      return [instanceId, gate] as const;
    }));
    for (const [instanceId, client] of [['primary', primary], ['secondary', secondary], ['edge', edge]] as const) {
      let callCount = 0;
      client.fetchAlerts.mockImplementation(async () => {
        callCount += 1;
        activeRequests += 1;
        maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
        try {
          if (callCount === 1) await firstRequestGates.get(instanceId);
          return [];
        } finally {
          activeRequests -= 1;
        }
      });
    }
    const controller = createApp({
      config,
      ipGeolocator: createDisabledIpGeolocator(),
      database,
      lapiClients: new Map([
        ['primary', primary as never],
        ['secondary', secondary as never],
        ['edge', edge as never],
      ]),
      startBackgroundTasks: false,
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
      updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
    });

    try {
      const refresh = controller.fetch(new Request('http://localhost/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full' }),
      }));
      await vi.waitFor(() => {
        expect(primary.fetchAlerts).toHaveBeenCalledTimes(1);
        expect(secondary.fetchAlerts).toHaveBeenCalledTimes(1);
      });
      expect(edge.fetchAlerts).not.toHaveBeenCalled();

      const pending = await (await controller.fetch(new Request('http://localhost/api/config'))).json() as any;
      expect(pending.sync_status.instances).toEqual(expect.arrayContaining([
        expect.objectContaining({ instance_id: 'primary', state: 'syncing', message: expect.stringContaining('alerts') }),
        expect.objectContaining({ instance_id: 'secondary', state: 'syncing', message: expect.stringContaining('alerts') }),
        expect.objectContaining({ instance_id: 'edge', state: 'idle', progress: 0 }),
      ]));

      releases.get('primary')!();
      await vi.waitFor(() => expect(edge.fetchAlerts).toHaveBeenCalledTimes(1));
      releases.get('secondary')!();
      releases.get('edge')!();
      expect((await refresh).status).toBe(200);
      // Two history chunks plus the query for active decisions older than the lookback.
      expect(primary.fetchAlerts).toHaveBeenCalledTimes(3);
      expect(secondary.fetchAlerts).toHaveBeenCalledTimes(3);
      expect(edge.fetchAlerts).toHaveBeenCalledTimes(3);
      expect(maxActiveRequests).toBe(2);
    } finally {
      for (const release of releases.values()) release();
      controller.stopBackgroundTasks();
      database.close();
    }
  }, 10_000);

  test('resumes every instance from its own sync watermark after a restart', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-resume-test-'));
    tempDirs.push(dir);
    const createConfig = () => {
      const config = createRuntimeConfig({
        DB_DIR: dir,
        CROWDSEC_USER: 'watcher',
        CROWDSEC_PASSWORD: 'secret',
        CROWDSEC_LOOKBACK_PERIOD: '2d',
        CROWDSEC_REFRESH_INTERVAL: '1h',
        AUTH_ENABLED: 'false',
      }, { defaultConfigFile: path.join(dir, 'config.yaml') });
      const base = config.instances[0];
      config.instances = [
        { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
        { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
      ];
      return config;
    };
    const start = (database: CrowdsecDatabase) => {
      const primary = fakeClient('primary');
      const secondary = fakeClient('secondary');
      const controller = createApp({
        config: createConfig(),
        database,
        lapiClients: new Map([
          ['primary', primary as never],
          ['secondary', secondary as never],
        ]),
        startBackgroundTasks: false,
        updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
      });
      return { controller, primary, secondary };
    };
    const earliestWindowStart = (client: ReturnType<typeof fakeClient>) => Math.min(
      ...client.fetchAlerts.mock.calls
        // The query for active decisions older than the lookback has no start.
        .filter((call: any[]) => !call[2]?.hasActiveDecision)
        .map((call: any[]) => call[2]?.relativeWindow?.startMs ?? Number.POSITIVE_INFINITY),
    );
    const database = new CrowdsecDatabase({ dataDir: dir });
    const beginIndexes = vi.spyOn(DatabaseSyncWorker.prototype, 'beginDeferredSearchIndexUpdates');

    try {
      const first = start(database);
      expect((await first.controller.fetch(new Request('http://localhost/api/alerts'))).status).toBe(200);
      first.controller.stopBackgroundTasks();
      expect(database.getMeta('sync_watermark')?.value).toBeTruthy();
      expect(database.getMeta('sync_watermark:secondary')?.value).toBeTruthy();
      expect(earliestWindowStart(first.secondary)).toBeLessThan(Date.now() - 47 * 60 * 60 * 1_000);
      beginIndexes.mockClear();

      const restartedAt = Date.now();
      const second = start(database);
      expect((await second.controller.fetch(new Request('http://localhost/api/alerts'))).status).toBe(200);
      await vi.waitFor(() => expect(second.controller.getSyncStatus().state).toBe('complete'));
      second.controller.stopBackgroundTasks();

      expect(second.primary.fetchAlerts).toHaveBeenCalled();
      expect(second.secondary.fetchAlerts).toHaveBeenCalled();
      expect(earliestWindowStart(second.primary)).toBeGreaterThan(restartedAt - 60 * 60 * 1_000);
      expect(earliestWindowStart(second.secondary)).toBeGreaterThan(restartedAt - 60 * 60 * 1_000);
      expect(beginIndexes).not.toHaveBeenCalled();
    } finally {
      beginIndexes.mockRestore();
      database.close();
    }
  });

  test('retries only an unreachable instance, with backoff and without rebuilding the shared search index', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-retry-test-'));
    tempDirs.push(dir);
    const config = createRuntimeConfig({
      DB_DIR: dir,
      CROWDSEC_USER: 'watcher',
      CROWDSEC_PASSWORD: 'secret',
      CROWDSEC_LOOKBACK_PERIOD: '1h',
      CROWDSEC_REFRESH_INTERVAL: '1h',
      CROWDSEC_BOOTSTRAP_RETRY_DELAY: '200ms',
      AUTH_ENABLED: 'false',
    }, { defaultConfigFile: path.join(dir, 'config.yaml') });
    const base = config.instances[0];
    config.instances = [
      { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
      { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
    ];
    const createdAt = new Date().toISOString();
    const primary = fakeClient('primary');
    primary.fetchAlerts.mockResolvedValue([{
      id: 1, uuid: 'primary-alert', created_at: createdAt, message: 'primaryneedle alert', decisions: [],
    }]);
    const secondary = fakeClient('secondary');
    secondary.fetchAlerts.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const database = new CrowdsecDatabase({ dataDir: dir });
    const controller = createApp({
      config,
      ipGeolocator: createDisabledIpGeolocator(),
      database,
      lapiClients: new Map([
        ['primary', primary as never],
        ['secondary', secondary as never],
      ]),
      startBackgroundTasks: false,
      updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: createdAt }),
    });
    const scheduledDelays = () => logSpy.mock.calls
      .map((call) => /^Next bootstrap attempt scheduled in (\d+)ms/.exec(String(call[0])))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => Number(match[1]));
    const searchRows = (term: string) => (
      database.db.prepare('SELECT COUNT(*) AS count FROM alerts_fts WHERE alerts_fts MATCH ?').get(term) as { count: number }
    ).count;

    try {
      expect((await controller.fetch(new Request('http://localhost/api/alerts'))).status).toBe(200);
      expect(controller.getSyncStatus().state).toBe('partial');
      expect(database.getMeta('sync_watermark')?.value).toBeTruthy();
      expect(database.getMeta('sync_watermark:secondary')?.value).toBeFalsy();
      expect(searchRows('primaryneedle')).toBe(1);
      expect(scheduledDelays()).toHaveLength(1);

      // Only a full rebuild of the shared search index would restore this row.
      database.db.exec('DELETE FROM alerts_fts');
      primary.fetchAlerts.mockClear();
      secondary.fetchAlerts.mockClear();

      await vi.waitFor(() => expect(scheduledDelays()).toHaveLength(2), { timeout: 5_000 });
      expect(secondary.fetchAlerts).toHaveBeenCalled();
      expect(primary.fetchAlerts).not.toHaveBeenCalled();
      expect(searchRows('primaryneedle')).toBe(0);
      expect(controller.getSyncStatus().state).toBe('partial');
      const [firstDelay, secondDelay] = scheduledDelays();
      expect(firstDelay).toBeGreaterThanOrEqual(160);
      expect(firstDelay).toBeLessThanOrEqual(200);
      expect(secondDelay).toBeGreaterThanOrEqual(320);
      expect(secondDelay).toBeLessThanOrEqual(400);

      secondary.fetchAlerts.mockResolvedValue([{
        id: 1, uuid: 'secondary-alert', created_at: createdAt, message: 'secondaryneedle alert', decisions: [],
      }]);
      await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'), { timeout: 5_000 });
      expect(primary.fetchAlerts).not.toHaveBeenCalled();
      // The status turns complete just before the watermark is written.
      await vi.waitFor(() => expect(database.getMeta('sync_watermark:secondary')?.value).toBeTruthy(), { timeout: 5_000 });
      expect(database.db.prepare('SELECT instance_id FROM alerts ORDER BY instance_id').all()).toEqual([
        { instance_id: 'primary' },
        { instance_id: 'secondary' },
      ]);
      // The recovered import wrote rows, so its deferred indexes were rebuilt.
      expect(searchRows('secondaryneedle')).toBe(1);
      expect(searchRows('primaryneedle')).toBe(1);
    } finally {
      controller.stopBackgroundTasks();
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      database.close();
    }
  });

  test('restores the primary sync state from its own history after a failed refresh, not from other instances', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-primary-state-test-'));
    tempDirs.push(dir);
    const config = createRuntimeConfig({
      DB_DIR: dir,
      CROWDSEC_USER: 'watcher',
      CROWDSEC_PASSWORD: 'secret',
      CROWDSEC_LOOKBACK_PERIOD: '1h',
      CROWDSEC_REFRESH_INTERVAL: '1h',
      CROWDSEC_MANUAL_REFRESH_ENABLED: 'true',
      CROWDSEC_BOOTSTRAP_RETRY_DELAY: '1h',
      AUTH_ENABLED: 'false',
    }, { defaultConfigFile: path.join(dir, 'config.yaml') });
    const base = config.instances[0];
    config.instances = [
      { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
      { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
    ];
    const primary = fakeClient('primary');
    const secondary = fakeClient('secondary');
    secondary.fetchAlerts.mockRejectedValue(new Error('connect ECONNREFUSED'));
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const database = new CrowdsecDatabase({ dataDir: dir });
    const controller = createApp({
      config,
      ipGeolocator: createDisabledIpGeolocator(),
      database,
      lapiClients: new Map([
        ['primary', primary as never],
        ['secondary', secondary as never],
      ]),
      startBackgroundTasks: false,
      updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
    });
    const syncStates = async () => {
      const health = await (await controller.fetch(new Request('http://localhost/api/health/lapi'))).json() as {
        instances: Array<{ id: string; sync_state: string }>;
      };
      return Object.fromEntries(health.instances.map((instance) => [instance.id, instance.sync_state]));
    };
    const refresh = () => controller.fetch(new Request('http://localhost/api/cache/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'delta' }),
    }));

    try {
      expect((await controller.fetch(new Request('http://localhost/api/alerts'))).status).toBe(200);
      expect(await syncStates()).toEqual({ primary: 'complete', secondary: 'failed' });

      primary.fetchAlerts.mockRejectedValue(new Error('primary unavailable'));
      await refresh();
      expect((await syncStates()).primary).toBe('failed');

      primary.fetchAlerts.mockResolvedValue([]);
      await refresh();
      // The secondary's failed history leaves the shared cache incomplete, but not the primary's.
      expect(await syncStates()).toEqual({ primary: 'complete', secondary: 'failed' });
    } finally {
      controller.stopBackgroundTasks();
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      database.close();
    }
  });

  test('reports a secondary refresh whose older reconciliation window failed as partial until it succeeds', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-reconcile-state-test-'));
    tempDirs.push(dir);
    const config = createRuntimeConfig({
      DB_DIR: dir,
      CROWDSEC_USER: 'watcher',
      CROWDSEC_PASSWORD: 'secret',
      CROWDSEC_LOOKBACK_PERIOD: '3h',
      CROWDSEC_ALERT_SYNC_CHUNK: '3h',
      CROWDSEC_RECONCILE_WINDOW: '1h',
      CROWDSEC_RECONCILE_RECENT_AGE: '3h',
      CROWDSEC_RECONCILE_RECENT_INTERVAL: '1s',
      CROWDSEC_RECONCILE_ACTIVE_INTERVAL: '1s',
      CROWDSEC_REFRESH_INTERVAL: '1h',
      CROWDSEC_MANUAL_REFRESH_ENABLED: 'true',
      AUTH_ENABLED: 'false',
    }, { defaultConfigFile: path.join(dir, 'config.yaml') });
    const base = config.instances[0];
    config.instances = [
      { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
      { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
    ];
    const primary = fakeClient('primary');
    const secondary = fakeClient('secondary');
    let reconcileFails = false;
    // The delta runs up to now; older reconciliation windows end in the past.
    secondary.fetchAlerts.mockImplementation(async (_since?: string | null, until?: string | null) => {
      if (reconcileFails && parseGoDuration(until || '0s') > 0) throw new Error('secondary window unavailable');
      return [];
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const database = new CrowdsecDatabase({ dataDir: dir });
    const controller = createApp({
      config,
      ipGeolocator: createDisabledIpGeolocator(),
      database,
      lapiClients: new Map([
        ['primary', primary as never],
        ['secondary', secondary as never],
      ]),
      startBackgroundTasks: false,
      updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
    });
    const secondaryState = async () => {
      const health = await (await controller.fetch(new Request('http://localhost/api/health/lapi'))).json() as {
        instances: Array<{ id: string; sync_state: string }>;
      };
      return health.instances.find((instance) => instance.id === 'secondary')?.sync_state;
    };
    const refreshWithDueWindows = async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      await controller.fetch(new Request('http://localhost/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'delta' }),
      }));
    };

    try {
      expect((await controller.fetch(new Request('http://localhost/api/alerts'))).status).toBe(200);
      expect(await secondaryState()).toBe('complete');

      reconcileFails = true;
      await refreshWithDueWindows();
      expect(await secondaryState()).toBe('partial');
      expect(controller.getSyncStatus().instances?.find((instance) => instance.instance_id === 'secondary')?.errors)
        .toEqual(['secondary window unavailable']);

      reconcileFails = false;
      await refreshWithDueWindows();
      expect(await secondaryState()).toBe('complete');
    } finally {
      controller.stopBackgroundTasks();
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      database.close();
    }
  });

  test('a manual full historical refresh synchronizes every configured instance', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-full-refresh-test-'));
    tempDirs.push(dir);
    const config = createRuntimeConfig({
      DB_DIR: dir,
      CROWDSEC_USER: 'watcher',
      CROWDSEC_PASSWORD: 'secret',
      CROWDSEC_LOOKBACK_PERIOD: '1h',
      CROWDSEC_REFRESH_INTERVAL: '1h',
      CROWDSEC_MANUAL_REFRESH_ENABLED: 'true',
      AUTH_ENABLED: 'false',
    }, { defaultConfigFile: path.join(dir, 'config.yaml') });
    const base = config.instances[0];
    config.instances = [
      { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
      { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
      { ...base, id: 'edge', name: 'Edge', lapiUrl: 'http://edge:8080' },
    ];
    const database = new CrowdsecDatabase({ dataDir: dir });
    const primary = fakeClient('primary');
    const secondary = fakeClient('secondary');
    const edge = fakeClient('edge');
    const controller = createApp({
      config,
      ipGeolocator: createDisabledIpGeolocator(),
      database,
      lapiClients: new Map([
        ['primary', primary as never],
        ['secondary', secondary as never],
        ['edge', edge as never],
      ]),
      startBackgroundTasks: false,
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
      updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
    });

    try {
      const response = await controller.fetch(new Request('http://localhost/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full' }),
      }));
      expect(response.status).toBe(200);
      expect(primary.fetchAlerts).toHaveBeenCalled();
      expect(secondary.fetchAlerts).toHaveBeenCalled();
      expect(edge.fetchAlerts).toHaveBeenCalled();

      const configResponse = await (await controller.fetch(new Request('http://localhost/api/config'))).json() as any;
      expect(configResponse.sync_status).toEqual(expect.objectContaining({
        isSyncing: false,
        progress: 100,
        state: 'complete',
      }));
      expect(configResponse.sync_status.instances.map((instance: any) => instance.instance_id)).toEqual([
        'primary',
        'secondary',
        'edge',
      ]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('historical reconciliation keeps colliding upstream IDs isolated by instance', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-reconcile-test-'));
    tempDirs.push(dir);
    const config = createRuntimeConfig({
      DB_DIR: dir,
      CROWDSEC_USER: 'watcher',
      CROWDSEC_PASSWORD: 'secret',
      CROWDSEC_LOOKBACK_PERIOD: '1h',
      CROWDSEC_ALERT_SYNC_CHUNK: '1h',
      CROWDSEC_REFRESH_INTERVAL: '1h',
      CROWDSEC_MANUAL_REFRESH_ENABLED: 'true',
      AUTH_ENABLED: 'false',
    }, { defaultConfigFile: path.join(dir, 'config.yaml') });
    const base = config.instances[0];
    config.instances = [
      { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
      { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
    ];
    const database = new CrowdsecDatabase({ dataDir: dir });
    const createdAt = new Date(Date.now() - 10_000).toISOString();
    const stopAt = new Date(Date.now() + 3_600_000).toISOString();
    const alert = {
      id: 7,
      uuid: 'shared-alert-uuid',
      created_at: createdAt,
      message: 'Colliding alert',
      decisions: [{ id: '9', uuid: 'shared-decision-uuid', created_at: createdAt, stop_at: stopAt, value: '192.0.2.7', type: 'ban' }],
    };
    for (const instanceId of ['primary', 'secondary']) {
      database.insertAlert({
        $id: 7,
        $instance_id: instanceId,
        $uuid: alert.uuid,
        $created_at: createdAt,
        $message: alert.message,
        $record: alert,
      });
      database.insertDecision({
        $id: '9',
        $instance_id: instanceId,
        $uuid: 'shared-decision-uuid',
        $alert_id: 7,
        $created_at: createdAt,
        $stop_at: stopAt,
        $value: '192.0.2.7',
        $type: 'ban',
        $record: alert.decisions[0],
      });
    }
    const primary = fakeClient('primary');
    const secondary = fakeClient('secondary');
    primary.fetchAlerts.mockResolvedValue([alert]);
    secondary.fetchAlerts.mockResolvedValue([]);
    const controller = createApp({
      config,
      ipGeolocator: createDisabledIpGeolocator(),
      database,
      lapiClients: new Map([
        ['primary', primary as never],
        ['secondary', secondary as never],
      ]),
      startBackgroundTasks: false,
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: createdAt },
      updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: createdAt }),
    });

    try {
      const response = await controller.fetch(new Request('http://localhost/api/cache/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'full' }),
      }));
      expect(response.status).toBe(200);
      expect(database.db.prepare('SELECT instance_id, upstream_id FROM alerts ORDER BY instance_id').all()).toEqual([
        { instance_id: 'primary', upstream_id: '7' },
      ]);
      expect(database.db.prepare('SELECT instance_id, upstream_id FROM decisions ORDER BY instance_id').all()).toEqual([
        { instance_id: 'primary', upstream_id: '9' },
      ]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('keeps Combined dashboard pending until every initial instance sync settles', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-dashboard-test-'));
    tempDirs.push(dir);
    const config = createRuntimeConfig({
      DB_DIR: dir,
      CROWDSEC_USER: 'watcher',
      CROWDSEC_PASSWORD: 'secret',
      CROWDSEC_REFRESH_INTERVAL: '1h',
      AUTH_ENABLED: 'false',
    }, { defaultConfigFile: path.join(dir, 'config.yaml') });
    const base = config.instances[0];
    config.instances = [
      { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
      { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
    ];
    const database = new CrowdsecDatabase({ dataDir: dir });
    const createdAt = new Date().toISOString();

    let releaseSecondary!: () => void;
    const secondaryGate = new Promise<void>((resolve) => { releaseSecondary = resolve; });
    const primary = fakeClient('primary');
    primary.fetchAlerts.mockResolvedValue([{
      id: 1,
      uuid: 'primary-dashboard-alert',
      created_at: createdAt,
      message: 'Primary dashboard alert',
      decisions: [],
    }]);
    const secondary = fakeClient('secondary');
    secondary.fetchAlerts.mockImplementation(async () => {
      await secondaryGate;
      return [{
        id: 1,
        uuid: 'secondary-dashboard-alert',
        created_at: createdAt,
        message: 'Secondary dashboard alert',
        decisions: [],
      }];
    });

    const controller = createApp({
      config,
      ipGeolocator: createDisabledIpGeolocator(),
      database,
      lapiClients: new Map([
        ['primary', primary as never],
        ['secondary', secondary as never],
      ]),
      startBackgroundTasks: false,
      initialCacheState: { isInitialized: false, isComplete: false, lastUpdate: null },
      updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: createdAt }),
    });
    database.insertAlert({
      $id: 1,
      $instance_id: 'primary',
      $uuid: 'primary-dashboard-alert',
      $created_at: createdAt,
      $message: 'Primary dashboard alert',
      $record: { id: 1, uuid: 'primary-dashboard-alert', created_at: createdAt, message: 'Primary dashboard alert', decisions: [] },
    });

    try {
      const secondaryPublished = new Promise<void>((resolve) => {
        const unsubscribe = controller.subscribeCacheUpdates((_updatedAt, instanceIds) => {
          if (instanceIds.includes('secondary')) {
            unsubscribe();
            resolve();
          }
        });
      });
      controller.startBackgroundTasks();
      const pendingConfigResponse = await controller.fetch(new Request('http://localhost/api/config'));
      expect(pendingConfigResponse.status).toBe(200);
      const pendingConfig = await pendingConfigResponse.json() as any;
      expect(pendingConfig.sync_status).toEqual(expect.objectContaining({
        isSyncing: true,
        state: 'syncing',
        instances: expect.arrayContaining([
          expect.objectContaining({ instance_id: 'primary', instance_name: 'Primary' }),
          expect.objectContaining({ instance_id: 'secondary', instance_name: 'Secondary' }),
        ]),
      }));
      const pendingResponse = await controller.fetch(new Request('http://localhost/api/dashboard/stats?instance=all'));
      expect(pendingResponse.status).toBe(200);
      expect(await pendingResponse.json()).toEqual(expect.objectContaining({
        pending: true,
        totals: expect.objectContaining({ alerts: 0 }),
      }));
      const secondaryPendingResponse = await controller.fetch(new Request('http://localhost/api/dashboard/stats?instance=secondary'));
      expect(await secondaryPendingResponse.json()).toEqual(expect.objectContaining({ pending: true }));
      const primaryResponse = await controller.fetch(new Request('http://localhost/api/dashboard/stats?instance=primary'));
      expect(await primaryResponse.json()).toEqual(expect.objectContaining({
        pending: true,
      }));

      releaseSecondary();
      await secondaryPublished;
      expect(database.db.prepare('SELECT instance_id FROM alerts ORDER BY instance_id').all()).toEqual([
        { instance_id: 'primary' },
        { instance_id: 'secondary' },
      ]);

      const response = await controller.fetch(new Request('http://localhost/api/dashboard/stats?instance=all'));
      expect(response.status).toBe(200);
      expect((await response.json() as { totals: { alerts: number } }).totals.alerts).toBe(2);
      const completeConfig = await (await controller.fetch(new Request('http://localhost/api/config'))).json() as any;
      expect(completeConfig.sync_status).toEqual(expect.objectContaining({
        isSyncing: false,
        progress: 100,
        state: 'complete',
      }));
    } finally {
      releaseSecondary();
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('tells the clients of the instance a background dashboard calculation was for', async () => {
    const { controller, database } = createMultiController();
    const published: string[][] = [];
    const unsubscribe = controller.subscribeCacheUpdates((_updatedAt, instanceIds) => published.push(instanceIds));
    try {
      const createdAt = new Date().toISOString();
      database.insertAlert({
        $id: 1,
        $instance_id: 'secondary',
        $uuid: 'secondary-dashboard-alert',
        $created_at: createdAt,
        $message: 'Secondary dashboard alert',
        $record: { id: 1, uuid: 'secondary-dashboard-alert', created_at: createdAt, message: 'Secondary dashboard alert', decisions: [] },
      });

      const responses = await Promise.all([1, 2].map(async () => (
        await controller.fetch(new Request('http://localhost/api/dashboard/stats?instance=secondary'))
      ).json() as Promise<{ pending?: boolean }>));
      expect(responses.some((response) => response.pending)).toBe(true);

      await vi.waitFor(() => expect(published).toContainEqual(['secondary']));
      expect(published).not.toContainEqual(['primary']);
    } finally {
      unsubscribe();
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('a scheduled sync of a secondary instance evaluates the notification rules', async () => {
    const next = createMultiController({ startBackgroundTasks: true, secondaryRefreshIntervalMs: 50 });
    try {
      const created = await next.controller.fetch(new Request('http://localhost/api/notification-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'New alerts', type: 'new-alert-decision', enabled: true, severity: 'info', channel_ids: [],
          config: { window_minutes: 60, event_type: 'alert' },
        }),
      }));
      expect(created.status).toBeLessThan(300);
      const alert = { id: 1, uuid: 'secondary-alert', created_at: new Date().toISOString(), message: 'New on secondary', decisions: [] };
      next.secondary.fetchAlerts.mockImplementation(async () => [alert] as never);
      // The primary refreshes once an hour in this setup.
      await vi.waitFor(() => expect(next.database.countNotifications()).toBe(1), { timeout: 10_000 });
    } finally {
      next.controller.stopBackgroundTasks();
      next.database.close();
    }
  }, 20_000);

  test('a failed scheduled sync of a secondary instance can notify that it is unavailable', async () => {
    const { controller, database, secondary } = createMultiController({ startBackgroundTasks: true, secondaryRefreshIntervalMs: 50 });
    try {
      const created = await controller.fetch(new Request('http://localhost/api/notification-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Unavailable', type: 'lapi-availability', enabled: true, severity: 'critical', channel_ids: [],
          config: { outage_threshold_seconds: 1, notify_on_recovery: false },
        }),
      }));
      expect(created.status).toBeLessThan(300);
      const offlineSince = new Date(Date.now() - 60_000).toISOString();
      secondary.getStatus = (() => ({ isConnected: false, lastCheck: null, lastError: 'offline', offline_since: offlineSince })) as never;
      secondary.fetchAlerts.mockRejectedValue(new Error('offline'));
      await vi.waitFor(() => expect(database.countNotifications()).toBe(1), { timeout: 10_000 });
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  }, 20_000);

  test('a sync of a secondary instance does not evaluate the rules while the cache is loaded anew', async () => {
    const { controller, database, primary, secondary } = createMultiController({
      startBackgroundTasks: true,
      secondaryRefreshIntervalMs: 50,
      createSyncWorker: (cache) => {
        const worker = new DatabaseSyncWorker({ dbPath: cache.cachePath });
        const clearSyncData = worker.clearSyncData.bind(worker);
        // Syncs go on after the records are gone and before the cache counts as empty.
        vi.spyOn(worker, 'clearSyncData').mockImplementation(async () => {
          await clearSyncData();
          await new Promise((resolve) => setTimeout(resolve, 300));
        });
        return worker;
      },
    });
    try {
      const alert = { id: 1, uuid: 'primary-alert', created_at: new Date().toISOString(), message: 'On primary', decisions: [] };
      primary.fetchAlerts.mockImplementation(async () => [alert] as never);
      const created = await controller.fetch(new Request('http://localhost/api/notification-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Threshold', type: 'alert-threshold', enabled: true, severity: 'info', channel_ids: [],
          config: { window_minutes: 60, alert_threshold: 1 },
        }),
      }));
      expect(created.status).toBeLessThan(300);
      const clearCache = () => controller.fetch(new Request('http://localhost/api/cache/clear', { method: 'POST' }));
      expect((await clearCache()).status).toBe(200);
      await vi.waitFor(() => expect(database.countNotifications()).toBe(1), { timeout: 10_000 });

      let release = () => {};
      const held = new Promise<void>((resolve) => { release = resolve; });
      primary.fetchAlerts.mockImplementation(async () => { await held; return [alert] as never; });
      const cleared = clearCache();
      const syncs = secondary.fetchAlerts.mock.calls.length;
      await vi.waitFor(() => expect(secondary.fetchAlerts.mock.calls.length).toBeGreaterThan(syncs), { timeout: 10_000 });
      await new Promise((resolve) => setTimeout(resolve, 400));
      release();
      expect((await cleared).status).toBe(200);
      // The alert was only gone for the time of the load, so its incident goes on.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(database.countNotifications()).toBe(1);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  }, 20_000);

  test('Combined reads do not wait for an unfinished secondary bootstrap', async () => {
    const { controller, database } = createMultiController({
      secondarySyncNeverCompletes: true,
      startBackgroundTasks: true,
    });
    const createdAt = new Date().toISOString();
    try {
      database.insertAlert({
        $id: 1,
        $instance_id: 'primary',
        $uuid: 'primary-alert',
        $created_at: createdAt,
        $message: 'Primary is ready',
        $record: { id: 1, uuid: 'primary-alert', created_at: createdAt, message: 'Primary is ready', decisions: [] },
      });

      const response = await Promise.race([
        controller.fetch(new Request('http://localhost/api/alerts?page=1&page_size=50&include_decisions=false&instance=all')),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('Combined read remained blocked')), 10_000)),
      ]);
      expect(response.status).toBe(200);
      expect((await response.json() as any).data).toEqual([
        expect.objectContaining({ instance_id: 'primary', message: 'Primary is ready' }),
      ]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('Combined and scoped reads return rows from every configured instance', async () => {
    const { controller, database } = createMultiController();
    const createdAt = new Date().toISOString();
    const stopAt = new Date(Date.now() + 3_600_000).toISOString();
    try {
      for (const instanceId of ['primary', 'secondary']) {
        database.insertAlert({
          $id: 7,
          $instance_id: instanceId,
          $uuid: 'shared-alert-uuid',
          $created_at: createdAt,
          $message: `${instanceId} alert`,
          $record: { id: 7, uuid: 'shared-alert-uuid', created_at: createdAt, message: `${instanceId} alert`, decisions: [] },
        });
        database.insertDecision({
          $id: '9',
          $instance_id: instanceId,
          $uuid: 'shared-decision-uuid',
          $alert_id: 7,
          $created_at: createdAt,
          $stop_at: stopAt,
          $value: '1.2.3.4',
          $record: { id: 9, uuid: 'shared-decision-uuid', alert_id: 7, created_at: createdAt, stop_at: stopAt, value: '1.2.3.4', type: 'ban' },
        });
      }

      const combinedAlerts = await controller.fetch(new Request('http://localhost/api/alerts?page=1&page_size=50&include_decisions=false&instance=all'));
      expect(combinedAlerts.status).toBe(200);
      expect((await combinedAlerts.json() as any).data.map((row: any) => row.instance_id).sort()).toEqual(['primary', 'secondary']);

      const combinedDecisions = await controller.fetch(new Request('http://localhost/api/decisions?page=1&page_size=50&instance=all'));
      expect(combinedDecisions.status).toBe(200);
      expect((await combinedDecisions.json() as any).data.map((row: any) => row.instance_id).sort()).toEqual(['primary', 'secondary']);

      const secondaryAlerts = await controller.fetch(new Request('http://localhost/api/alerts?page=1&page_size=50&include_decisions=false&instance=secondary'));
      expect((await secondaryAlerts.json() as any).data).toEqual([
        expect.objectContaining({ instance_id: 'secondary', instance_name: 'Secondary' }),
      ]);

      const instanceAlerts = await controller.fetch(new Request(
        'http://localhost/api/alerts/facets?field=instance&instance=primary&q=instance:primary',
      ));
      expect((await instanceAlerts.json() as any).values).toEqual(expect.arrayContaining([
        { value: 'primary', label: 'Primary', count: 1 },
        { value: 'secondary', label: 'Secondary', count: 1 },
      ]));

      const instanceDecisions = await controller.fetch(new Request(
        'http://localhost/api/decisions/facets?field=instance&instance=primary&q=instance:primary',
      ));
      expect((await instanceDecisions.json() as any).values).toEqual(expect.arrayContaining([
        { value: 'primary', label: 'Primary', count: 1 },
        { value: 'secondary', label: 'Secondary', count: 1 },
      ]));
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('filters alerts and decisions by configured instance name', async () => {
    const { controller, database } = createMultiController({ secondaryName: 'Branch Office' });
    const createdAt = new Date().toISOString();
    const stopAt = new Date(Date.now() + 3_600_000).toISOString();
    try {
      for (const instanceId of ['primary', 'secondary']) {
        database.insertAlert({
          $id: 7,
          $instance_id: instanceId,
          $uuid: `${instanceId}-alert-uuid`,
          $created_at: createdAt,
          $message: `${instanceId} alert`,
          $record: { id: 7, uuid: `${instanceId}-alert-uuid`, created_at: createdAt, message: `${instanceId} alert`, decisions: [] },
        });
        database.insertDecision({
          $id: '9',
          $instance_id: instanceId,
          $uuid: `${instanceId}-decision-uuid`,
          $alert_id: 7,
          $created_at: createdAt,
          $stop_at: stopAt,
          $value: '1.2.3.4',
          $record: { id: 9, uuid: `${instanceId}-decision-uuid`, alert_id: 7, created_at: createdAt, stop_at: stopAt, value: '1.2.3.4', type: 'ban' },
        });
      }

      const query = new URLSearchParams({
        page: '1',
        page_size: '50',
        instance: 'all',
        q: 'instance:"Branch Office"',
      });
      const alerts = await controller.fetch(new Request(`http://localhost/api/alerts?${query}`));
      const decisions = await controller.fetch(new Request(`http://localhost/api/decisions?${query}`));

      expect(alerts.status).toBe(200);
      expect((await alerts.json() as any).data).toEqual([
        expect.objectContaining({ instance_id: 'secondary', instance_name: 'Branch Office' }),
      ]);
      expect(decisions.status).toBe(200);
      expect((await decisions.json() as any).data).toEqual([
        expect.objectContaining({ instance_id: 'secondary', instance_name: 'Branch Office' }),
      ]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('exposes each instance\'s effective manual decision scenarios', async () => {
    const { controller, database } = createMultiController({
      manualDecisionScenarios: ['custom/abuse-report', 'manual/web-ui'],
      secondaryManualDecisionScenarios: [],
    });
    try {
      const expected = [['manual/web-ui', 'custom/abuse-report'], ['manual/web-ui']];
      const config = await controller.fetch(new Request('http://localhost/api/config'));
      expect((await config.json() as any).instances.map((instance: any) => instance.manual_decision_scenarios)).toEqual(expected);
      const instances = await controller.fetch(new Request('http://localhost/api/instances'));
      expect((await instances.json() as any).data.map((instance: any) => instance.manual_decision_scenarios)).toEqual(expected);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('returns per-instance partial results for Combined decision creation', async () => {
    const { controller, database, primary, secondary } = createMultiController({ secondaryAddFails: true });
    try {
      const response = await controller.fetch(new Request('http://localhost/api/decisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4', duration: '4h', type: 'ban', scope: 'all' }),
      }));
      expect(response.status).toBe(207);
      expect(await response.json()).toMatchObject({ succeeded: 1, failed: 1, results: [
        { instance_id: 'primary', success: true },
        { instance_id: 'secondary', success: false },
      ] });
      expect(primary.addDecision).toHaveBeenCalledTimes(1);
      expect(secondary.addDecision).toHaveBeenCalledTimes(1);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('lists allowlists per instance and keeps unsupported LAPIs out of the partial flag', async () => {
    const { controller, database, primary, secondary } = createMultiController();
    primary.fetchAllowlists.mockResolvedValue([{ name: 'office', items: [{ value: '10.0.0.0/8' }] }]);
    secondary.fetchAllowlists.mockRejectedValue(Object.assign(new Error('HTTP 404: Not Found'), { status: 404 }));
    try {
      const combined = await controller.fetch(new Request('http://localhost/api/allowlists?instance=all'));
      expect(await combined.json()).toMatchObject({
        partial: false,
        instances: [
          { instance_id: 'primary', status: 'available' },
          { instance_id: 'secondary', status: 'unsupported' },
        ],
        allowlists: [{ name: 'office', instance_ids: ['primary'], entry_count: 1 }],
      });

      const entries = await controller.fetch(new Request('http://localhost/api/allowlists/office/entries?instance=all'));
      expect((await entries.json() as any).data).toEqual([{ value: '10.0.0.0/8', expiration: null, instance_ids: ['primary'] }]);

      const config = await (await controller.fetch(new Request('http://localhost/api/config'))).json() as any;
      expect(config.sync_status.instances.map((instance: any) => instance.allowlists)).toEqual([
        { state: 'complete', allowlists: 1, entries: 1 },
        { state: 'unsupported' },
      ]);

      const scoped = await controller.fetch(new Request('http://localhost/api/allowlists?instance=secondary'));
      expect((await scoped.json() as any).instances.map((instance: any) => instance.instance_id)).toEqual(['secondary']);
      expect(primary.fetchAllowlists).toHaveBeenCalledTimes(1);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('refuses Combined decision creation when any target instance allowlists the value', async () => {
    const { controller, database, primary, secondary } = createMultiController();
    secondary.checkAllowlist.mockResolvedValue({ allowlisted: true, reason: '1.2.3.4 from partners' });
    const add = (body: Record<string, unknown>) => controller.fetch(new Request('http://localhost/api/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: '1.2.3.4', duration: '4h', type: 'ban', ...body }),
    }));
    try {
      const refused = await add({ scope: 'all' });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toMatchObject({
        code: 'ALLOWLISTED',
        allowlisted: [{ instance_id: 'secondary', instance_name: 'Secondary', reason: '1.2.3.4 from partners' }],
      });
      expect(primary.addDecision).not.toHaveBeenCalled();
      expect(secondary.addDecision).not.toHaveBeenCalled();

      // Only the targeted instance's allowlists apply.
      expect((await add({ scope: 'instance', instance_id: 'primary' })).status).toBe(200);
      expect(secondary.checkAllowlist).toHaveBeenCalledTimes(1);

      expect((await add({ scope: 'all', bypass_allowlist: true })).status).toBe(200);
      expect(primary.addDecision).toHaveBeenCalledTimes(2);
      expect(secondary.addDecision).toHaveBeenCalledTimes(1);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('bulk row deletion routes colliding IDs only to their owning LAPIs', async () => {
    const { controller, database, primary, secondary } = createMultiController();
    try {
      const response = await controller.fetch(new Request('http://localhost/api/decisions/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refs: [
          { instance_id: 'primary', id: 7 },
          { instance_id: 'secondary', id: 7 },
        ] }),
      }));
      expect(response.status).toBe(200);
      expect(primary.deleteDecision).toHaveBeenCalledExactlyOnceWith('7');
      expect(secondary.deleteDecision).toHaveBeenCalledExactlyOnceWith('7');

      const ambiguous = await controller.fetch(new Request('http://localhost/api/decisions/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [7] }),
      }));
      expect(ambiguous.status).toBe(400);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('Combined IP cleanup evaluates and deletes on every owning LAPI', async () => {
    const { controller, database, primary, secondary } = createMultiController();
    const alert = {
      id: 7,
      created_at: new Date().toISOString(),
      source: { ip: '1.2.3.4', value: '1.2.3.4' },
      decisions: [{ id: 9, value: '1.2.3.4', type: 'ban' }],
    };
    primary.fetchAlerts.mockResolvedValue([alert]);
    secondary.fetchAlerts.mockResolvedValue([alert]);
    try {
      const response = await controller.fetch(new Request('http://localhost/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4', scope: 'all' }),
      }));
      expect(response.status).toBe(200);
      expect(primary.deleteDecision).toHaveBeenCalledExactlyOnceWith('9');
      expect(primary.deleteAlert).toHaveBeenCalledExactlyOnceWith('7');
      expect(secondary.deleteDecision).toHaveBeenCalledExactlyOnceWith('9');
      expect(secondary.deleteAlert).toHaveBeenCalledExactlyOnceWith('7');
      expect(primary.deleteDecisionsByValue).toHaveBeenCalledExactlyOnceWith('1.2.3.4');
      expect(secondary.deleteDecisionsByValue).toHaveBeenCalledExactlyOnceWith('1.2.3.4');
      expect(await response.json()).toMatchObject({ succeeded: 2, failed: 0 });
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });
});

function seedDeletionAlert(database: CrowdsecDatabase, instanceId: string, alertId = 7, decisionId = 9, lifetime = 3_600_000) {
  const createdAt = new Date().toISOString();
  const stopAt = new Date(Date.now() + lifetime).toISOString();
  const alert = { id: alertId, uuid: `${instanceId}-${alertId}`, created_at: createdAt, source: { ip: '1.2.3.4', value: '1.2.3.4' }, decisions: [{ id: decisionId, value: '1.2.3.4', type: 'ban', stop_at: stopAt }] };
  database.insertAlert({ $id: alertId, $instance_id: instanceId, $uuid: alert.uuid, $created_at: createdAt, $message: 'Test alert', $record: alert });
  database.insertDecision({ $id: String(decisionId), $instance_id: instanceId, $uuid: `${instanceId}-${decisionId}`, $alert_id: alertId, $created_at: createdAt, $stop_at: stopAt, $value: '1.2.3.4', $record: alert.decisions[0] });
  return alert;
}

test.each(['single', 'bulk', 'cleanup'])('%s scoped alert deletion waits for propagation and isolates colliding IDs', async (operation) => {
  const { controller, database, primary, secondary } = createMultiController();
  controller.config.instances[1].sync = { ...controller.config.instances[1].sync, bouncerPropagationDelayMs: 15_000 };
  seedDeletionAlert(database, 'primary');
  const alert = seedDeletionAlert(database, 'secondary');
  secondary.fetchAlerts.mockResolvedValue([alert]);
  database.refreshDecisionDuplicateFlags(new Date().toISOString());
  vi.useFakeTimers();
  try {
    const request = operation === 'single'
      ? new Request('http://localhost/api/instances/secondary/alerts/7', { method: 'DELETE' })
      : new Request(`http://localhost/api/${operation === 'bulk' ? 'alerts/bulk-delete' : 'cleanup/by-ip'}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(operation === 'bulk' ? { refs: [{ instance_id: 'secondary', id: 7 }] } : { ip: '1.2.3.4', scope: 'instance', instance_id: 'secondary' }),
      });
    const response = await controller.fetch(request);
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(database.getAlertDeletionTombstone('secondary\u00007')?.decisions_deleted_at).toBeTruthy());
    expect(secondary.deleteDecision).toHaveBeenCalledExactlyOnceWith('9');
    expect(secondary.deleteAlert).not.toHaveBeenCalled();
    expect(primary.deleteDecision).not.toHaveBeenCalled();
    expect(primary.deleteAlert).not.toHaveBeenCalled();
    expect(database.getAlertInternalId('secondary', 7)).toBeNull();
    expect(database.getAlertInternalId('primary', 7)).not.toBeNull();
    seedDeletionAlert(database, 'secondary');
    expect(database.getAlertInternalId('secondary', 7)).toBeNull();
    expect(database.getDecisionInternalId('secondary', 9)).toBeNull();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(secondary.deleteAlert).toHaveBeenCalledExactlyOnceWith('7');
    expect(database.getAlertDeletionTombstone('secondary\u00007')?.completed_at).toBeTruthy();
  } finally {
    controller.stopBackgroundTasks();
    database.close();
    vi.useRealTimers();
  }
});

test('filters decisions by the alert IDs of a secondary instance', async () => {
  const { controller, database } = createMultiController();
  seedDeletionAlert(database, 'primary', 7, 9);
  seedDeletionAlert(database, 'secondary', 7, 9);
  seedDeletionAlert(database, 'secondary', 8, 10, 1_800_000);
  try {
    const single = await controller.fetch(new Request('http://localhost/api/decisions?page=1&alert_id=7&instance=secondary'));
    expect((await single.json() as any).data).toEqual([expect.objectContaining({ id: 9, instance_id: 'secondary' })]);

    const list = await controller.fetch(new Request('http://localhost/api/decisions?page=1&alert_id=7,8&instance=secondary'));
    expect((await list.json() as any).data.map((row: any) => row.id).sort()).toEqual([10, 9]);
  } finally {
    controller.stopBackgroundTasks();
    database.close();
  }
});

test.each(['decision', 'alert'])('scoped %s deletion promotes the remaining active duplicate immediately', async (kind) => {
  const { controller, database } = createMultiController();
  seedDeletionAlert(database, 'secondary', 7, 9);
  seedDeletionAlert(database, 'secondary', 8, 10, 1_800_000);
  database.refreshDecisionDuplicateFlags(new Date().toISOString());
  try {
    const response = await controller.fetch(new Request(`http://localhost/api/instances/secondary/${kind}s/${kind === 'alert' ? 7 : 9}`, { method: 'DELETE' }));
    expect(response.status).toBe(200);
    const list = await controller.fetch(new Request('http://localhost/api/decisions?page=1&instance=secondary'));
    expect((await list.json() as any).data).toEqual([expect.objectContaining({ id: 10, is_duplicate: false })]);
    if (kind === 'alert') await vi.waitFor(() => expect(database.getAlertDeletionTombstone('secondary\u00007')?.completed_at).toBeTruthy());
  } finally {
    controller.stopBackgroundTasks();
    database.close();
  }
});

test('resumes persisted instance deletion on restart without repeating completed decision removal', async () => {
  const original = createMultiController();
  const { controller, database, primary, secondary } = original;
  const key = 'secondary\u00007';
  database.queueAlertDeletion(key, ['9'], new Date(Date.now() - 60_000).toISOString());
  database.markAlertDeletionDecisionsExpired(key, new Date(Date.now() - 30_000).toISOString(), new Date(Date.now() - 15_000).toISOString());
  const dbPath = database.cachePath;
  controller.stopBackgroundTasks();
  database.close();
  const reopened = new CrowdsecDatabase({ cachePath: dbPath });
  controller.config.lookbackPeriod = '1m';
  controller.config.lookbackMs = 60_000;
  controller.config.heartbeatIntervalMs = 0;
  const restarted = createApp({
    config: controller.config, database: reopened,
    lapiClients: new Map([['primary', primary as never], ['secondary', secondary as never]]),
  });
  try {
    restarted.startBackgroundTasks();
    await vi.waitFor(() => expect(reopened.getAlertDeletionTombstone(key)?.completed_at).toBeTruthy());
    await vi.waitFor(() => expect(restarted.getSyncStatus().state).toBe('complete'));
    expect(secondary.deleteAlert).toHaveBeenCalledExactlyOnceWith('7');
    expect(secondary.deleteDecision).not.toHaveBeenCalled();
    expect(primary.deleteAlert).not.toHaveBeenCalled();
    seedDeletionAlert(reopened, 'secondary');
    expect(reopened.getAlertInternalId('secondary', 7)).toBeNull();
  } finally {
    restarted.stopBackgroundTasks();
    reopened.close();
  }
});

test('queues reachable bulk targets while reporting an uncached target lookup failure', async () => {
  const { controller, database, primary, secondary } = createMultiController();
  secondary.getAlertById.mockRejectedValue(new Error('Secondary unavailable'));
  try {
    const response = await controller.fetch(new Request('http://localhost/api/alerts/bulk-delete', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refs: [{ instance_id: 'primary', id: 7 }, { instance_id: 'secondary', id: 7 }] }),
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ requested_alerts: 2, deleted_alerts: 1, failed: [{ kind: 'alert', id: 'secondary:7', error: 'Secondary unavailable' }] });
    await vi.waitFor(() => expect(database.getAlertDeletionTombstone('primary\u00007')?.completed_at).toBeTruthy());
    expect(primary.deleteAlert).toHaveBeenCalledExactlyOnceWith('7');
    expect(secondary.deleteAlert).not.toHaveBeenCalled();
  } finally {
    controller.stopBackgroundTasks();
    database.close();
  }
});

test.each([
  { window: 'head', now: '2026-10-21T00:35:00.000Z', dueRefreshes: 1 },
  { window: 'closed', now: '2026-10-21T00:05:00.000Z', dueRefreshes: 2 },
])('reconciles secondary instance $window windows to find alerts created after their start passed the delta cursor', async ({ now, dueRefreshes }) => {
  // Keep worker I/O and application timers real while controlling window boundaries.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(now));
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-reconcile-test-'));
  tempDirs.push(dir);
  const config = createRuntimeConfig({
    DB_DIR: dir,
    CROWDSEC_USER: 'watcher',
    CROWDSEC_PASSWORD: 'secret',
    CROWDSEC_LOOKBACK_PERIOD: '1d',
    CROWDSEC_REFRESH_INTERVAL: '1h',
    CROWDSEC_MANUAL_REFRESH_ENABLED: 'true',
    CROWDSEC_BOUNCER_PROPAGATION_DELAY: '0',
    CROWDSEC_RECONCILE_ACTIVE_INTERVAL: '1s',
    CROWDSEC_RECONCILE_RECENT_INTERVAL: '1s',
    AUTH_ENABLED: 'false',
  }, { defaultConfigFile: path.join(dir, 'config.yaml') });
  const base = config.instances[0];
  config.instances = [
    { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
    { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
  ];
  const database = new CrowdsecDatabase({ dataDir: dir });
  const primary = fakeClient('primary');
  const secondary = fakeClient('secondary');
  const lapiAlerts: any[] = [];
  // LAPI applies since/until to started_at, not created_at.
  secondary.fetchAlerts.mockImplementation(async (_since?: unknown, _until?: unknown, filters: any = {}) => {
    const window = filters.relativeWindow;
    return lapiAlerts.filter((alert) => {
      const startedAt = Date.parse(alert.start_at);
      return !window || (startedAt >= window.startMs - window.paddingMs && startedAt <= window.endMs + window.paddingMs);
    });
  });
  const controller = createApp({
    config,
    ipGeolocator: createDisabledIpGeolocator(),
    database,
    lapiClients: new Map([['primary', primary as never], ['secondary', secondary as never]]),
    startBackgroundTasks: false,
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
  });
  const syncSecondary = async () => {
    const response = await controller.fetch(new Request('http://localhost/api/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: '10.0.0.1', duration: '1m', type: 'ban', scope: 'instance', instance_id: 'secondary' }),
    }));
    expect(response.status).toBe(200);
  };
  const cachedSecondaryDecisionIds = () => (database.db
    .prepare('SELECT upstream_id FROM decisions WHERE instance_id = ?')
    .all('secondary') as Array<{ upstream_id: string }>).map((row) => String(row.upstream_id));

  try {
    const refresh = await controller.fetch(new Request('http://localhost/api/cache/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'full' }),
    }));
    expect(refresh.status).toBe(200);

    // A slow leaky bucket started before the history sync, but overflowed
    // (and was created in LAPI) only afterwards.
    const startedAt = new Date(Date.now() - 20 * 60_000).toISOString();
    lapiAlerts.push({
      id: 135227,
      uuid: 'slow-bf',
      scenario: 'crowdsecurity/ssh-slow-bf',
      message: 'slow bruteforce',
      start_at: startedAt,
      stop_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      source: { scope: 'Ip', value: '77.239.124.66', ip: '77.239.124.66' },
      decisions: [{ id: 193753, origin: 'crowdsec', scenario: 'crowdsecurity/ssh-slow-bf', scope: 'Ip', value: '77.239.124.66', type: 'ban', duration: '59m' }],
    });

    await syncSecondary();
    expect(cachedSecondaryDecisionIds()).not.toContain('193753');

    // The first due refresh selects the head and the oldest due window.
    // A bucket in the previous hour is selected on the next due refresh.
    for (let refresh = 0; refresh < dueRefreshes; refresh += 1) {
      vi.setSystemTime(Date.now() + 1_100);
      await syncSecondary();
    }
    expect(cachedSecondaryDecisionIds()).toContain('193753');
    expect(database.db.prepare('SELECT created_at FROM decisions WHERE instance_id = ? AND upstream_id = ?')
      .get('secondary', '193753')).toEqual({ created_at: lapiAlerts[0].created_at });
    expect(database.getMeta('alert_reconcile_window_state:secondary')).not.toBeNull();
  } finally {
    controller.stopBackgroundTasks();
    database.close();
    vi.useRealTimers();
  }
}, 15_000);

test('a manual latest-window refresh finds secondary alerts created after the delta cursor passed their start', async () => {
  // Keep worker I/O and application timers real while controlling window boundaries.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-21T00:35:00.000Z'));
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-multi-latest-test-'));
  tempDirs.push(dir);
  const config = createRuntimeConfig({
    DB_DIR: dir,
    CROWDSEC_USER: 'watcher',
    CROWDSEC_PASSWORD: 'secret',
    CROWDSEC_LOOKBACK_PERIOD: '1d',
    CROWDSEC_REFRESH_INTERVAL: '1h',
    CROWDSEC_MANUAL_REFRESH_ENABLED: 'true',
    AUTH_ENABLED: 'false',
  }, { defaultConfigFile: path.join(dir, 'config.yaml') });
  const base = config.instances[0];
  config.instances = [
    { ...base, id: 'primary', name: 'Primary', lapiUrl: 'http://primary:8080' },
    { ...base, id: 'secondary', name: 'Secondary', lapiUrl: 'http://secondary:8080' },
  ];
  const database = new CrowdsecDatabase({ dataDir: dir });
  const primary = fakeClient('primary');
  const secondary = fakeClient('secondary');
  const lapiAlerts: any[] = [];
  // LAPI applies since/until to started_at, not created_at.
  secondary.fetchAlerts.mockImplementation(async (_since?: unknown, _until?: unknown, filters: any = {}) => {
    const window = filters.relativeWindow;
    return lapiAlerts.filter((alert) => {
      const startedAt = Date.parse(alert.start_at);
      return !window || (startedAt >= window.startMs - window.paddingMs && startedAt <= window.endMs + window.paddingMs);
    });
  });
  const controller = createApp({
    config,
    ipGeolocator: createDisabledIpGeolocator(),
    database,
    lapiClients: new Map([['primary', primary as never], ['secondary', secondary as never]]),
    startBackgroundTasks: false,
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
  });
  const refresh = async (mode: string) => {
    const response = await controller.fetch(new Request('http://localhost/api/cache/refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode }),
    }));
    expect(response.status).toBe(200);
  };
  const cachedSecondaryDecisionIds = () => (database.db
    .prepare('SELECT upstream_id FROM decisions WHERE instance_id = ?')
    .all('secondary') as Array<{ upstream_id: string }>).map((row) => String(row.upstream_id));

  try {
    await refresh('full');
    vi.setSystemTime(Date.now() + 1_100);
    lapiAlerts.push({
      id: 135228,
      uuid: 'slow-bf-latest',
      scenario: 'crowdsecurity/ssh-slow-bf',
      message: 'slow bruteforce',
      start_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      stop_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      source: { scope: 'Ip', value: '77.239.124.67', ip: '77.239.124.67' },
      decisions: [{ id: 193754, origin: 'crowdsec', scenario: 'crowdsecurity/ssh-slow-bf', scope: 'Ip', value: '77.239.124.67', type: 'ban', duration: '59m' }],
    });

    // A delta only looks back to the previous refresh, so it misses the alert.
    await refresh('delta');
    expect(cachedSecondaryDecisionIds()).not.toContain('193754');

    vi.setSystemTime(Date.now() + 1_100);
    await refresh('latest');
    expect(cachedSecondaryDecisionIds()).toContain('193754');
  } finally {
    controller.stopBackgroundTasks();
    database.close();
    vi.useRealTimers();
  }
}, 15_000);
