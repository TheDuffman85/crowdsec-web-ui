import { describe, expect, test, vi } from 'vitest';
import path from 'path';
import type { AlertRecord, DashboardStatsResponse, PaginatedResponse, SlimAlert } from '../../../shared/contracts';
import { parseDashboardBucketKey } from '../../app/dashboard-stats';
import { CrowdsecDatabase } from '../../database';
import { DatabaseQueryWorker, QueryWorkerTimeoutError } from '../../query-worker-client';
import { RecordTableBuilder } from '../../utils/record-table';
import {
  createController,
  dashboardDateKey,
  destroyTempDir,
  sampleAlert,
  sampleSimulatedAlert,
  seedAlert,
  tempDir,
} from './harness';

describe('createApp dashboard API', () => {
  test('applies the current lookback to shared alert tables and cached responses', async () => {
    const now = Date.now();
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const analyticsQueryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const queries = vi.spyOn(analyticsQueryWorker, 'all');
    const { controller } = createController({
      database,
      analyticsQueryWorker,
      env: { CROWDSEC_LOOKBACK_PERIOD: '1h' },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date(now).toISOString() },
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      seedAlert(database, sampleAlert({ created_at: new Date(now - 3_590_000).toISOString(), decisions: [] }));
      seedAlert(database, { ...sampleSimulatedAlert(), created_at: new Date(now - 3_580_000).toISOString(), decisions: [] });
      const stats = async (query = '') => await (await controller.fetch(
        new Request(`http://localhost/crowdsec/api/dashboard/stats${query}`),
      )).json() as DashboardStatsResponse;
      expect((await stats()).totals).toMatchObject({ alerts: 2, simulatedAlerts: 1 });
      queries.mockClear();

      clock.mockReturnValue(now + 20_000);
      const filtered = await stats('?country=DE');
      expect(filtered.totals).toMatchObject({ alerts: 1, simulatedAlerts: 1 });
      expect(filtered.globalTotal).toBe(1);
      expect(filtered.filteredTotals.alerts).toBe(0);
      expect(filtered.topCountries).toEqual([]);
      expect(filtered.attackLocations).toEqual([]);

      // The simulated alert was exactly on the inclusive cutoff. One ms later
      // both modes must exclude it even though no database changes occurred.
      clock.mockReturnValue(now + 20_001);
      for (const query of ['?country=DE', '']) {
        const expired = await stats(query);
        expect(expired.totals).toMatchObject({ alerts: 0, simulatedAlerts: 0 });
        expect(expired.globalTotal).toBe(0);
        expect(expired.topIPs).toEqual([]);
      }
      expect(queries.mock.calls.some(([, , options]) => options?.label === 'dashboard alert index')).toBe(false);
    } finally {
      clock.mockRestore();
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('kind searches keep active decisions when their alerts age out before or after the index build', async () => {
    const now = Date.parse('2026-12-17T14:00:00Z');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const { controller, database } = createController({
      env: { CROWDSEC_LOOKBACK_PERIOD: '1h' },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date(now).toISOString() },
    });
    try {
      for (const id of [1, 2, 3]) {
        const ip = `1.2.3.${id}`;
        seedAlert(database, sampleAlert({
          id,
          uuid: `retained-${id}`,
          kind: id === 3 ? 'crowdsec' : 'waf',
          created_at: new Date(now - (id === 1 ? 3_590_000 : 7_200_000)).toISOString(),
          source: { ip, value: ip, cn: 'DE' },
          decisions: [{
            id, type: 'ban', value: ip, origin: 'manual',
            created_at: new Date(now - 120_000).toISOString(),
            stop_at: new Date(now + 7_200_000).toISOString(),
          }],
        }));
      }

      for (const elapsed of [0, 20_000]) {
        vi.setSystemTime(now + elapsed);
        const params = new URLSearchParams({ q: 'kind=waf', decision_q: 'kind=waf' });
        const response = await controller.fetch(new Request(`http://localhost/crowdsec/api/dashboard/stats?${params}`));
        const stats = await response.json() as DashboardStatsResponse;
        const alerts = elapsed === 0 ? 1 : 0;
        expect(stats.filteredTotals).toMatchObject({ alerts, decisions: 2 });
        expect(stats.globalTotal).toBe(alerts);
        expect(stats.series.activeDecisionsHistory.reduce((total, bucket) => total + bucket.count, 0)).toBe(2);
        expect(stats.allCountries).toMatchObject([{ countryCode: 'DE', count: alerts, activeLiveDecisionCount: 2 }]);
      }
    } finally {
      vi.useRealTimers();
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('filters cached dashboard alerts by first-class kind', async () => {
    const { controller, database } = createController({
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    seedAlert(database, sampleAlert({ id: 1, uuid: 'dashboard-kind-waf', kind: 'waf' }));
    seedAlert(database, sampleAlert({
      id: 2,
      uuid: 'dashboard-kind-crowdsec',
      kind: 'crowdsec',
      source: { ip: '5.6.7.8', value: '5.6.7.8' },
      decisions: (sampleAlert().decisions || []).map((decision) => ({
        ...decision,
        id: 20,
        value: '5.6.7.8',
      })),
    }));

    try {
      const params = new URLSearchParams({ q: 'kind=waf', decision_q: 'kind=waf' });
      const response = await controller.fetch(new Request(
        `http://localhost/crowdsec/api/dashboard/stats?${params}`,
      ));
      expect(response.status).toBe(200);
      expect((await response.json() as DashboardStatsResponse).filteredTotals).toEqual(expect.objectContaining({
        alerts: 1,
        decisions: 1,
      }));
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('serializes changing dashboard ranges and only warms the newest pending response', async () => {
    const createdAt = new Date().toISOString();
    const dateKey = dashboardDateKey(createdAt, 0);
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    seedAlert(database, sampleAlert({
      id: 99,
      uuid: 'dashboard-serialized-range-alert',
      created_at: createdAt,
    }));
    const queryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const analyticsQueryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const realAll = analyticsQueryWorker.all.bind(analyticsQueryWorker);
    let releaseFirstTotals!: () => void;
    const firstTotalsGate = new Promise<void>((resolve) => {
      releaseFirstTotals = resolve;
    });
    let firstTotalsStarted!: () => void;
    const firstTotalsStart = new Promise<void>((resolve) => {
      firstTotalsStarted = resolve;
    });
    let totalsCalls = 0;
    let activeTotalsCalls = 0;
    let maximumActiveTotalsCalls = 0;
    vi.spyOn(analyticsQueryWorker, 'all').mockImplementation(async (sql, params, options) => {
      if (options?.label === 'dashboard alert totals') {
        totalsCalls += 1;
        activeTotalsCalls += 1;
        maximumActiveTotalsCalls = Math.max(maximumActiveTotalsCalls, activeTotalsCalls);
        try {
          if (totalsCalls === 1) {
            firstTotalsStarted();
            await Promise.race([
              firstTotalsGate,
              new Promise<void>((_resolve, reject) => {
                options.signal?.addEventListener('abort', () => {
                  const error = new Error('Database query aborted');
                  error.name = 'AbortError';
                  reject(error);
                }, { once: true });
              }),
            ]);
          }
          return await realAll(sql, params, options);
        } finally {
          activeTotalsCalls -= 1;
        }
      }
      return realAll(sql, params, options);
    });
    const { controller } = createController({
      database,
      queryWorker,
      analyticsQueryWorker,
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: createdAt,
      },
    });

    try {
      const firstRequest = controller.fetch(new Request(
        `http://localhost/crowdsec/api/dashboard/stats?dateStart=${dateKey}&dateEnd=${dateKey}`,
      ));
      await firstTotalsStart;

      const pendingResponse = await controller.fetch(new Request(
        `http://localhost/crowdsec/api/dashboard/stats?granularity=hour&dateStart=${dateKey}&dateEnd=${dateKey}`,
      ));
      expect(await pendingResponse.json()).toEqual(expect.objectContaining({ pending: true }));

      releaseFirstTotals();
      expect((await firstRequest).status).toBe(200);
      await vi.waitFor(() => expect(totalsCalls).toBe(2));
      await vi.waitFor(() => expect(activeTotalsCalls).toBe(0));
      expect(maximumActiveTotalsCalls).toBe(1);
    } finally {
      releaseFirstTotals();
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  describe('with several dashboards open', () => {
    // Every statistics build takes this long unless it is cancelled, longer than the browser's retry delay below.
    const BUILD_MS = 300;
    const RETRY_MS = 100;

    function createSlowDashboard() {
      const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
      seedAlert(database, sampleAlert());
      const analyticsQueryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
      const realAll = analyticsQueryWorker.all.bind(analyticsQueryWorker);
      const builds = { started: 0, cancelled: 0, active: 0, maximumActive: 0 };
      const builtCountries: string[] = [];
      /** Tests can replace `ready` to hold the index that every build needs first. */
      const index = { queries: 0, ready: Promise.resolve() };
      vi.spyOn(analyticsQueryWorker, 'all').mockImplementation(async (sql, params, options) => {
        if (options?.label !== 'dashboard alert totals') {
          index.queries += 1;
          await index.ready;
          return realAll(sql, params, options);
        }
        builds.started += 1;
        builtCountries.push(...(params as unknown[]).map(String).filter((param) => /^[A-Z]{2}$/.test(param)));
        builds.active += 1;
        builds.maximumActive = Math.max(builds.maximumActive, builds.active);
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, BUILD_MS);
            options.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              builds.cancelled += 1;
              reject(Object.assign(new Error('Database query aborted'), { name: 'AbortError' }));
            }, { once: true });
          });
          return await realAll(sql, params, options);
        } finally {
          builds.active -= 1;
        }
      });
      const { controller } = createController({
        database,
        queryWorker: new DatabaseQueryWorker({ dbPath: database.cachePath }),
        analyticsQueryWorker,
        initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
      });
      const load = async (client: string, query: string) => {
        const response = await controller.fetch(new Request(`http://localhost/crowdsec/api/dashboard/stats?${query}`, {
          headers: { 'X-Dashboard-Client': client },
        }));
        return await response.json() as DashboardStatsResponse;
      };
      /** Retries like the browser does while statistics are pending. */
      const loadUntilReady = async (client: string, query: string) => {
        for (let attempt = 0; attempt < 30; attempt += 1) {
          const stats = await load(client, query);
          if (!stats.pending) return stats;
          await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
        }
        throw new Error(`Dashboard ${client} never loaded`);
      };
      const close = () => {
        controller.stopBackgroundTasks();
        database.close();
        destroyTempDir();
      };
      return { builds, builtCountries, index, load, loadUntilReady, close };
    }

    test('loads dashboards with different filters without cancelling each other', async () => {
      const { builds, loadUntilReady, close } = createSlowDashboard();
      try {
        const [german, french] = await Promise.all([
          loadUntilReady('tab-a', 'country=DE'),
          new Promise((resolve) => setTimeout(resolve, 50)).then(() => loadUntilReady('tab-b', 'country=FR')),
        ]);
        expect(german.filteredTotals.alerts).toBe(1);
        expect(french.filteredTotals.alerts).toBe(0);
        expect(builds).toMatchObject({ started: 2, cancelled: 0, maximumActive: 1 });
      } finally {
        close();
      }
    });

    test('still cancels the previous build of a dashboard that changes its filters', async () => {
      const { builds, load, loadUntilReady, close } = createSlowDashboard();
      try {
        const obsolete = load('tab-a', 'country=DE');
        await vi.waitFor(() => expect(builds.active).toBe(1));
        expect((await loadUntilReady('tab-a', 'country=FR')).filteredTotals.alerts).toBe(0);
        expect((await obsolete).pending).toBe(true);
        expect(builds).toMatchObject({ started: 2, cancelled: 1, maximumActive: 1 });
      } finally {
        close();
      }
    });

    test('does not build filters that a dashboard left behind when it changed instance', async () => {
      const { builds, builtCountries, index, load, loadUntilReady, close } = createSlowDashboard();
      try {
        let finishIndex!: () => void;
        index.ready = new Promise((resolve) => { finishIndex = resolve; });
        const first = load('tab-a', 'country=DE');
        await vi.waitFor(() => expect(index.queries).toBeGreaterThan(0));
        // The first of these is taken from the queue at once and waits for the index.
        for (const country of ['FR', 'IT', 'ES']) expect((await load('tab-a', `country=${country}`)).pending).toBe(true);
        const next = loadUntilReady('tab-a', 'instance=default&country=PT');
        await new Promise((resolve) => setTimeout(resolve, 50));
        finishIndex();
        await Promise.all([first, next]);
        // Queued builds follow each other without a pause.
        await vi.waitFor(async () => {
          expect(builds.active).toBe(0);
          await new Promise((resolve) => setTimeout(resolve, 50));
          expect(builds.active).toBe(0);
        }, { timeout: 5_000 });
        expect(builtCountries).toContain('PT');
        expect(builtCountries).not.toContain('IT');
        expect(builtCountries).not.toContain('ES');
      } finally {
        close();
      }
    });
  });

  test('handles an analytics timeout immediately while dashboard enrichment is still pending', async () => {
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    seedAlert(database, sampleAlert());
    const queryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const realAll = queryWorker.all.bind(queryWorker);
    vi.spyOn(queryWorker, 'all').mockImplementation((sql, params, options) => {
      if (sql.includes('SELECT simulated, COUNT(*) AS count')) {
        return Promise.reject(new QueryWorkerTimeoutError(30_000, {
          label: 'dashboard totals regression query',
        }));
      }
      return realAll(sql, params, options);
    });
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);
    const { controller } = createController({
      database,
      queryWorker,
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date().toISOString(),
      },
      attackLocationResolver: {
        resolve: (locations) => new Promise((resolve) => {
          setTimeout(() => resolve(locations), 25);
        }),
      },
    });

    try {
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      expect(response.status).toBe(504);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('returns up to 50 entries per top list, highest count first', async () => {
    const { controller, database } = createController({
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    try {
      for (let index = 0; index < 56; index += 1) {
        // The last source is seen twice and has to lead the list.
        const ip = `1.2.3.${Math.min(index, 54) + 1}`;
        seedAlert(database, sampleAlert({
          id: 1_000 + index,
          uuid: `top-list-${index}`,
          created_at: new Date().toISOString(),
          scenario: `crowdsecurity/scenario-${index}`,
          source: { ip, value: ip, cn: 'DE', as_name: `AS ${index}` },
          events: [{ meta: [{ key: 'service', value: `target-${index}` }] }],
          decisions: [],
        }));
      }
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      const stats = await response.json() as DashboardStatsResponse;
      expect(stats.topIPs).toHaveLength(50);
      expect(stats.topIPs[0]).toMatchObject({ label: '1.2.3.55', count: 2 });
      expect(stats.topScenarios).toHaveLength(50);
      expect(stats.topAS).toHaveLength(50);
      expect(stats.topTargets).toHaveLength(50);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
    }
  });

  test('aggregates dashboard stats with mutual filters, simulation mode, and timezone date ranges', async () => {
    const createdAt = new Date().toISOString();
    const stopAt = new Date(Date.now() + 60 * 60 * 1_000).toISOString();
    const timezoneOffset = -120;
    const dateKey = dashboardDateKey(createdAt, timezoneOffset);
    const dashboardAlerts = [
      sampleAlert({
        id: 101,
        uuid: 'dashboard-alert-101',
        created_at: createdAt,
        scenario: 'crowdsecurity/ssh-bf',
        source: { ip: '1.2.3.4', value: '1.2.3.4', cn: 'DE', as_name: 'Hetzner', latitude: 52.52, longitude: 13.405 },
        target: 'ssh',
        decisions: [
          { id: 1010, value: '1.2.3.4', stop_at: stopAt, type: 'ban', origin: 'manual', simulated: false },
          {
            id: 1099,
            value: '1.2.3.4',
            stop_at: new Date(Date.now() - 60_000).toISOString(),
            type: 'ban',
            origin: 'manual',
            simulated: false,
          },
        ],
        simulated: false,
      }),
      sampleAlert({
        id: 102,
        uuid: 'dashboard-alert-102',
        created_at: createdAt,
        scenario: 'crowdsecurity/http-probing',
        source: { ip: '9.9.9.9', value: '9.9.9.9', cn: 'DE', as_name: 'OVH', latitude: 52.51, longitude: 13.41 },
        target: 'http',
        decisions: [{ id: 1020, value: '9.9.9.9', stop_at: stopAt, type: 'ban', origin: 'manual', simulated: false }],
        simulated: false,
      }),
      sampleAlert({
        id: 103,
        uuid: 'dashboard-alert-103',
        created_at: createdAt,
        scenario: 'crowdsecurity/nginx-bf',
        source: { ip: '5.6.7.8', value: '5.6.7.8', cn: 'US', as_name: 'AWS', latitude: 37.7749, longitude: -122.4194 },
        target: 'nginx',
        decisions: [{ id: 1030, value: '5.6.7.8', stop_at: stopAt, type: 'ban', origin: 'crowdsec', simulated: true }],
        simulated: true,
      }),
    ];
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url) => {
        if (url.includes('/v1/alerts?')) {
          return Response.json(dashboardAlerts);
        }
        return undefined;
      },
    });

    for (const alert of dashboardAlerts) {
      seedAlert(database, alert);
    }
    await lapiClient.login();

    const countryResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats?country=DE'));
    expect(countryResponse.status).toBe(200);
    expect((await countryResponse.json()) as {
      filteredTotals: { alerts: number; decisions: number; simulatedAlerts: number; simulatedDecisions: number };
      topCountries: Array<{ countryCode?: string; count: number }>;
      allCountries: Array<{ countryCode: string; liveDecisionCount?: number; activeLiveDecisionCount?: number }>;
      attackLocations: Array<{ latitude: number; longitude: number; count: number }>;
      series: { decisionsHistory: Array<{ count: number }>; activeDecisionsHistory: Array<{ count: number }> };
    }).toEqual(expect.objectContaining({
      filteredTotals: { alerts: 2, decisions: 2, simulatedAlerts: 0, simulatedDecisions: 0 },
      topCountries: [expect.objectContaining({ countryCode: 'DE', count: 2 })],
      allCountries: [expect.objectContaining({ countryCode: 'DE', liveDecisionCount: 3, activeLiveDecisionCount: 2 })],
      attackLocations: [expect.objectContaining({ latitude: 52.515, longitude: 13.4075, count: 2 })],
      series: expect.objectContaining({
        decisionsHistory: expect.arrayContaining([expect.objectContaining({ count: 3 })]),
        activeDecisionsHistory: expect.arrayContaining([expect.objectContaining({ count: 2 })]),
      }),
    }));

    const combinedResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats?country=DE&scenario=crowdsecurity/ssh-bf&target=ssh'));
    expect((await combinedResponse.json()) as {
      filteredTotals: { alerts: number; decisions: number };
      topScenarios: Array<{ label: string; count: number }>;
      topIPs: Array<{ label: string; count: number; sourceCountryCode?: string }>;
    }).toEqual(expect.objectContaining({
      filteredTotals: expect.objectContaining({ alerts: 1, decisions: 1 }),
      topScenarios: [expect.objectContaining({ label: 'crowdsecurity/ssh-bf', count: 1 })],
      topIPs: [expect.objectContaining({ label: '1.2.3.4', count: 1, sourceCountryCode: 'DE' })],
    }));

    const sharedFilterParams = new URLSearchParams({
      q: 'country:(DE OR US) AND -scenario:http-probing',
    });
    const sharedFilterResponse = await controller.fetch(new Request(
      `http://localhost/crowdsec/api/dashboard/stats?${sharedFilterParams.toString()}`,
    ));
    expect((await sharedFilterResponse.json()) as {
      filteredTotals: { alerts: number; decisions: number; simulatedAlerts: number; simulatedDecisions: number };
      topScenarios: Array<{ label: string; count: number }>;
    }).toEqual(expect.objectContaining({
      filteredTotals: { alerts: 2, decisions: 1, simulatedAlerts: 1, simulatedDecisions: 1 },
      topScenarios: expect.arrayContaining([
        expect.objectContaining({ label: 'crowdsecurity/ssh-bf', count: 1 }),
        expect.objectContaining({ label: 'crowdsecurity/nginx-bf', count: 1 }),
      ]),
    }));

    const simulatedResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats?simulation=simulated'));
    expect((await simulatedResponse.json()) as {
      filteredTotals: { alerts: number; decisions: number; simulatedAlerts: number; simulatedDecisions: number };
    }).toEqual(expect.objectContaining({
      filteredTotals: { alerts: 1, decisions: 0, simulatedAlerts: 1, simulatedDecisions: 1 },
    }));

    const timelineResponse = await controller.fetch(new Request(
      `http://localhost/crowdsec/api/dashboard/stats?tz_offset=${timezoneOffset}`,
    ));
    const timelinePayload = await timelineResponse.json() as DashboardStatsResponse;
    const dateResponse = await controller.fetch(new Request(`http://localhost/crowdsec/api/dashboard/stats?dateStart=${dateKey}&dateEnd=${dateKey}&tz_offset=${timezoneOffset}`));
    const datePayload = await dateResponse.json() as DashboardStatsResponse;
    expect(datePayload).toEqual(expect.objectContaining({
      filteredTotals: { alerts: 3, decisions: 2, simulatedAlerts: 1, simulatedDecisions: 1 },
    }));
    expect(datePayload.series.unfilteredAlertsHistory.map((bucket) => bucket.date)).toEqual(
      timelinePayload.series.unfilteredAlertsHistory.map((bucket) => bucket.date),
    );
    expect(datePayload.series.unfilteredDecisionsHistory.map((bucket) => bucket.date)).toEqual(
      timelinePayload.series.unfilteredDecisionsHistory.map((bucket) => bucket.date),
    );

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('ranks attacked machines by resolved name and narrows them with an exact machine filter', async () => {
    const machineAlert = (id: number, ip: string, machine: Pick<AlertRecord, 'machine_id' | 'machine_alias'>) => sampleAlert({
      id,
      uuid: `dashboard-machine-${id}`,
      ...machine,
      source: { ip, value: ip, cn: 'DE' },
      decisions: (sampleAlert().decisions || []).map((decision) => ({ ...decision, id: id * 10, value: ip })),
    });
    const { controller, database } = createController({
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    seedAlert(database, machineAlert(801, '192.0.2.1', { machine_id: 'web-01-id', machine_alias: 'web-01' }));
    seedAlert(database, machineAlert(802, '192.0.2.2', { machine_id: 'web-01-id', machine_alias: 'web-01' }));
    seedAlert(database, machineAlert(803, '192.0.2.3', { machine_id: 'mail-gw' }));
    seedAlert(database, machineAlert(804, '192.0.2.4', { machine_id: 'N/A' }));

    try {
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      const payload = await response.json() as DashboardStatsResponse;
      expect(payload.topMachines).toEqual([
        { label: 'web-01', value: 'web-01-id', count: 2 },
        { label: 'mail-gw', value: 'mail-gw', count: 1 },
      ]);
      expect(payload.series.alertsHistory.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(4);
      expect(payload.series.unfilteredAlertsHistory.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(4);

      // Card rows must use the same value as the Quick Filter machine facet,
      // otherwise a stored selection and its row cannot be matched.
      const facetResponse = await controller.fetch(new Request(
        'http://localhost/crowdsec/api/alerts/facets?field=machine',
      ));
      const facetValues = (await facetResponse.json() as { values: Array<{ value: string }> }).values
        .map((facet) => facet.value);
      expect(facetValues).toEqual(expect.arrayContaining(payload.topMachines.map((item) => item.value)));

      for (const machine of ['web-01-id', 'web-01']) {
        const params = new URLSearchParams({ q: `machine=${machine}`, decision_q: `machine=${machine}` });
        const filteredResponse = await controller.fetch(new Request(
          `http://localhost/crowdsec/api/dashboard/stats?${params.toString()}`,
        ));
        const filteredPayload = await filteredResponse.json() as DashboardStatsResponse;
        expect(filteredPayload.filteredTotals.alerts).toBe(2);
        expect(filteredPayload.topMachines).toEqual([{ label: 'web-01', value: 'web-01-id', count: 2 }]);
        expect(filteredPayload.series.alertsHistory.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(2);
        expect(filteredPayload.series.unfilteredAlertsHistory.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(2);
      }
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('keeps an exact target selection consistent between dashboard stats and alert drilldown', async () => {
    const alerts = [
      sampleAlert({
        id: 701,
        uuid: 'dashboard-target-root',
        source: { ip: '192.0.2.1', value: '192.0.2.1', cn: 'DE' },
        target: 'tausend.me',
        events: [{ meta: [{ key: 'target_host', value: 'tausend.me' }] }],
      }),
      sampleAlert({
        id: 702,
        uuid: 'dashboard-target-subdomain',
        source: { ip: '192.0.2.2', value: '192.0.2.2', cn: 'DE' },
        target: 'bw.tausend.me',
        events: [{ meta: [{ key: 'target_host', value: 'bw.tausend.me' }] }],
      }),
    ];
    const { controller, database } = createController({
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    alerts.forEach((alert) => seedAlert(database, alert));

    try {
      const exactParams = new URLSearchParams({ q: 'target=tausend.me' });
      const dashboardResponse = await controller.fetch(new Request(
        `http://localhost/crowdsec/api/dashboard/stats?${exactParams.toString()}`,
      ));
      expect((await dashboardResponse.json()) as DashboardStatsResponse).toEqual(expect.objectContaining({
        filteredTotals: expect.objectContaining({ alerts: 1 }),
        topTargets: [expect.objectContaining({ label: 'tausend.me', count: 1 })],
      }));

      exactParams.set('page', '1');
      exactParams.set('page_size', '10');
      const exactAlertsResponse = await controller.fetch(new Request(
        `http://localhost/crowdsec/api/alerts?${exactParams.toString()}`,
      ));
      const exactAlerts = (await exactAlertsResponse.json()) as PaginatedResponse<SlimAlert>;
      expect(exactAlerts.pagination.total).toBe(1);
      expect(exactAlerts.data.map((alert) => alert.target)).toEqual(['tausend.me']);

      const broadParams = new URLSearchParams({ q: 'target:tausend.me', page: '1', page_size: '10' });
      const broadAlertsResponse = await controller.fetch(new Request(
        `http://localhost/crowdsec/api/alerts?${broadParams.toString()}`,
      ));
      expect(((await broadAlertsResponse.json()) as PaginatedResponse<SlimAlert>).pagination.total).toBe(2);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('keeps blocklist placeholder sources out of top IPs and IP facets', async () => {
    const { controller, database } = createController({
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    seedAlert(database, sampleAlert({ id: 901, uuid: 'dashboard-attacker' }));
    for (const [index, value] of ['192.0.2.10', '192.0.2.11'].entries()) {
      seedAlert(database, sampleAlert({
        id: 910 + index,
        uuid: `dashboard-blocklist-${index}`,
        scenario: 'lists:firehol_level1',
        source: { ip: '0.0.0.0', value: '0.0.0.0', scope: 'ip' },
        decisions: [{ id: 9100 + index, type: 'ban', value, origin: 'lists', stop_at: new Date(Date.now() + 3_600_000).toISOString(), simulated: false }],
      }));
    }

    try {
      const dashboard = await (await controller.fetch(new Request(
        'http://localhost/crowdsec/api/dashboard/stats',
      ))).json() as DashboardStatsResponse;
      expect(dashboard.filteredTotals.alerts).toBe(3);
      expect(dashboard.topIPs.map((item) => item.label)).toEqual(['1.2.3.4']);

      const facets = await (await controller.fetch(new Request(
        'http://localhost/crowdsec/api/alerts/facets?field=ip',
      ))).json() as { values: Array<{ value: string; count: number }> };
      expect(facets.values).toEqual(expect.arrayContaining([
        expect.objectContaining({ value: '1.2.3.4', count: 1 }),
        expect.objectContaining({ value: '', count: 2 }),
      ]));
      expect(facets.values.some((item) => item.value === '0.0.0.0')).toBe(false);

      const listTotal = async (query: string) => ((await (await controller.fetch(new Request(
        `http://localhost/crowdsec/api/alerts?${new URLSearchParams({ q: query, page: '1', page_size: '10' })}`,
      ))).json()) as PaginatedResponse<SlimAlert>).pagination.total;
      expect(await listTotal('ip:""')).toBe(2);
      expect(await listTotal('ip:0.0.0.0')).toBe(2);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('matches filtered list totals and promotes a matching duplicate decision', async () => {
    const createdAt = new Date().toISOString();
    const source = { ip: '192.0.2.80', value: '192.0.2.80', cn: 'DE', as_name: 'Example AS' };
    const matchingAlert = sampleAlert({
      id: 801,
      uuid: 'dashboard-filter-matching-alert',
      created_at: createdAt,
      scenario: 'crowdsecurity/http-probing',
      source,
      target: 'bw.tausend.me',
      events: [{ meta: [{ key: 'target_host', value: 'bw.tausend.me' }] }],
      decisions: [{
        id: 8010,
        value: source.ip,
        type: 'ban',
        scenario: 'crowdsecurity/http-probing',
        stop_at: new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
        simulated: false,
      }],
    });
    const globallyPreferredAlert = sampleAlert({
      id: 802,
      uuid: 'dashboard-filter-global-duplicate',
      created_at: createdAt,
      scenario: 'crowdsecurity/ssh-bf',
      source,
      target: 'ssh',
      decisions: [{
        id: 8020,
        value: source.ip,
        type: 'ban',
        scenario: 'crowdsecurity/ssh-bf',
        stop_at: new Date(Date.now() + 4 * 60 * 60_000).toISOString(),
        simulated: false,
      }],
    });
    const { controller, database } = createController({
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    seedAlert(database, matchingAlert);
    seedAlert(database, globallyPreferredAlert);
    database.refreshDecisionDuplicateFlags(new Date().toISOString(), true);

    try {
      expect(database.db.prepare('SELECT is_duplicate FROM decisions WHERE upstream_id = ?').get('8010')).toEqual({
        is_duplicate: 1,
      });

      const query = 'scenario=crowdsecurity/http-probing AND country=DE AND target=bw.tausend.me';
      const dashboardParams = new URLSearchParams({ q: query, decision_q: query });
      const listParams = new URLSearchParams({ q: query, page: '1', page_size: '10' });
      const [dashboardResponse, alertsResponse, decisionsResponse] = await Promise.all([
        controller.fetch(new Request(`http://localhost/crowdsec/api/dashboard/stats?${dashboardParams}`)),
        controller.fetch(new Request(`http://localhost/crowdsec/api/alerts?${listParams}`)),
        controller.fetch(new Request(`http://localhost/crowdsec/api/decisions?${listParams}`)),
      ]);
      const dashboard = (await dashboardResponse.json()) as DashboardStatsResponse;
      const alerts = (await alertsResponse.json()) as PaginatedResponse<SlimAlert>;
      const decisions = (await decisionsResponse.json()) as PaginatedResponse<{
        id: string | number;
        is_duplicate: boolean;
      }>;

      expect(alerts.pagination.total).toBe(1);
      expect(decisions.pagination.total).toBe(1);
      expect(decisions.data).toEqual([
        expect.objectContaining({ id: 8010, is_duplicate: false }),
      ]);
      expect(dashboard.filteredTotals.alerts).toBe(alerts.pagination.total);
      expect(
        dashboard.filteredTotals.decisions + dashboard.filteredTotals.simulatedDecisions,
      ).toBe(decisions.pagination.total);
      expect(dashboard.series.activeDecisionsHistory.some((bucket) => bucket.count === 1)).toBe(true);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('filters rankings and history by local timestamps before grouping by day or hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T23:00:00Z'));
    const { controller, database } = createController({
      env: { CROWDSEC_LOOKBACK_PERIOD: '2d' },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    try {
      const times = ['00:00:00.000', '21:29:59.999', '21:30:00.000', '22:00:00.000', '22:00:00.001'];
      for (const [index, time] of times.entries()) {
        const id = index + 1;
        const ip = `1.2.3.${id}`;
        const createdAt = `2026-12-21T${time}Z`;
        seedAlert(database, sampleAlert({
          id, uuid: `dashboard-range-${id}`, created_at: createdAt, machine_id: 'web-01',
          source: { ip, value: ip, cn: 'DE', as_name: 'Hetzner', latitude: 52.52, longitude: 13.405 },
          decisions: [{
            id, type: 'ban', value: ip, origin: 'manual',
            created_at: createdAt, stop_at: '2026-12-22T01:00:00Z',
          }],
        }));
      }
      const stats = async (granularity: string, start: string, end: string, zone: string) => {
        const params = new URLSearchParams({
          granularity, tz_offset: '0', instance: 'all', browser_tz: zone,
          dateStart: `2026-12-21T${start}`, dateEnd: `2026-12-21T${end}`,
        });
        const response = await controller.fetch(new Request(`http://localhost/crowdsec/api/dashboard/stats?${params}`));
        expect(response.status).toBe(200);
        return await response.json() as DashboardStatsResponse;
      };

      const daily = await stats('day', '00:00', '22:00', 'Europe/Lisbon');
      expect(daily.filteredTotals).toMatchObject({ alerts: 4, decisions: 4 });
      expect(daily.topScenarios).toMatchObject([{ label: 'crowdsecurity/ssh-bf', count: 4 }]);
      expect(daily.topTargets).toMatchObject([{ label: 'ssh', count: 4 }]);
      expect(daily.topMachines).toMatchObject([{ label: 'web-01', count: 4 }]);
      expect(daily.topCountries).toMatchObject([{ countryCode: 'DE', count: 4 }]);
      expect(daily.topAS).toMatchObject([{ label: 'Hetzner', count: 4 }]);
      expect(daily.topIPs.map(({ label }) => label).sort()).toEqual(['1.2.3.1', '1.2.3.2', '1.2.3.3', '1.2.3.4']);
      expect(daily.attackLocations).toMatchObject([{ count: 4 }]);
      expect(daily.allCountries).toMatchObject([{ countryCode: 'DE', count: 4, activeLiveDecisionCount: 4 }]);
      const bucket = { date: '2026-12-21', fullDate: '2026-12-21T00:00:00.000Z', count: 4 };
      expect(daily.series.alertsHistory).toEqual([bucket]);
      expect(daily.series.decisionsHistory).toEqual([bucket]);
      expect(daily.series.activeDecisionsHistory).toEqual([bucket]);
      expect(daily.series.unfilteredAlertsHistory.at(-1)?.count).toBe(5);
      expect(daily.series.unfilteredDecisionsHistory.at(-1)?.count).toBe(5);

      const hourly = await stats('hour', '22:30', '23:00', 'Europe/Berlin');
      expect(hourly.filteredTotals).toMatchObject({ alerts: 2, decisions: 2 });
      expect(hourly.topIPs.map(({ label }) => label).sort()).toEqual(['1.2.3.3', '1.2.3.4']);
      expect(hourly.series.alertsHistory).toMatchObject([
        { date: '2026-12-21T22', count: 1 },
        { date: '2026-12-21T23', count: 1 },
      ]);
      expect(hourly.series.activeDecisionsHistory).toEqual(hourly.series.alertsHistory);
    } finally {
      vi.useRealTimers();
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('ranks the selected hours and the full slider independently across a daylight saving gap', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-03-29T05:00:00Z'));
    const { controller, database } = createController({
      env: { TZ: 'Europe/Berlin', CROWDSEC_LOOKBACK_PERIOD: '1d' },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    try {
      // The first two live decisions tie on expiry. ID 10 wins the chart,
      // while the longest ban starts outside the chart and wins the slider.
      const ban = (id: number, hour: number, end: number, simulated = false) => ({
        id, type: 'ban', origin: 'manual', value: '1.2.3.4', simulated,
        created_at: `2026-03-29T0${hour}:15:00Z`,
        stop_at: `2026-03-29T0${end}:00:00Z`,
      });
      seedAlert(database, sampleAlert({
        created_at: '2026-03-29T00:15:00Z',
        decisions: [ban(9, 0, 7), ban(10, 1, 7), ban(8, 2, 8), ban(11, 0, 9, true)],
      }));
      database.refreshDecisionDuplicateFlags(new Date().toISOString(), true);

      for (const search of ['', '&q=origin:manual&decision_q=type:ban']) {
        const response = await controller.fetch(new Request(
          'http://localhost/crowdsec/api/dashboard/stats?granularity=hour&dateStart=2026-03-29T01&dateEnd=2026-03-29T03' + search,
        ));
        const { series } = await response.json() as DashboardStatsResponse;
        expect(series.activeDecisionsHistory).toEqual([
          { date: '2026-03-29T01', fullDate: '2026-03-29T00:00:00.000Z', count: 0 },
          { date: '2026-03-29T03', fullDate: '2026-03-29T01:00:00.000Z', count: 1 },
        ]);
        expect(series.activeSimulatedDecisionsHistory.map(({ count }) => count)).toEqual([1, 0]);
        expect(series.alertsHistory.map(({ count }) => count)).toEqual([1, 0]);
        expect(series.unfilteredDecisionsHistory.filter(({ count }) => count)).toEqual([
          { date: '2026-03-29T04', fullDate: '2026-03-29T02:00:00.000Z', count: 1 },
        ]);
      }
    } finally {
      vi.useRealTimers();
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('refreshes cached dashboard active totals when a decision expires without a database mutation', async () => {
    vi.useRealTimers();
    // The first request syncs and builds the dashboard index before the
    // decision may expire, which can take several seconds on loaded CI runners.
    const stopAt = new Date(Date.now() + 8_000).toISOString();
    const alert = sampleAlert({
      id: 104,
      uuid: 'dashboard-expiring-alert',
      created_at: new Date().toISOString(),
      decisions: [{ id: 1040, value: '1.2.3.4', stop_at: stopAt, type: 'ban', origin: 'crowdsec', simulated: false }],
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const queryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const queryAllSpy = vi.spyOn(queryWorker, 'all');
    seedAlert(database, alert);
    const { controller } = createController({
      database,
      queryWorker,
      env: { CROWDSEC_REFRESH_INTERVAL: '0', CROWDSEC_LOOKBACK_PERIOD: '1h' },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        return Response.json([alert]);
      },
    });

    try {
      const firstResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      expect((await firstResponse.json()) as { filteredTotals: { decisions: number } }).toEqual(
        expect.objectContaining({ filteredTotals: expect.objectContaining({ decisions: 1 }) }),
      );
      const initialDecisionIndexQueries = queryAllSpy.mock.calls.filter(([sql]) => (
        sql.includes('SELECT rowid')
        && sql.includes('FROM decisions')
        && sql.includes('ORDER BY rowid ASC')
      )).length;
      expect(initialDecisionIndexQueries).toBeGreaterThan(0);
      expect(queryAllSpy.mock.calls.some(([sql]) => (
        sql.includes('SELECT rowid')
        && sql.includes('FROM decisions NOT INDEXED')
        && sql.includes('ORDER BY rowid ASC')
      ))).toBe(true);
      // Index batches read forward by primary key instead of sorting the whole window each time.
      expect(queryAllSpy.mock.calls.some(([sql]) => (
        sql.includes('FROM alerts NOT INDEXED')
        && sql.includes('ORDER BY alerts.id ASC')
      ))).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, Math.max(0, Date.parse(stopAt) - Date.now()) + 100));
      let secondResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
      let secondDashboard = (await secondResponse.json()) as DashboardStatsResponse;
      if (secondDashboard.pending) {
        await vi.waitFor(async () => {
          secondResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
          secondDashboard = (await secondResponse.json()) as DashboardStatsResponse;
          expect(secondDashboard.pending).not.toBe(true);
        });
      }
      expect(secondDashboard as {
        totals: { decisions: number };
        filteredTotals: { decisions: number };
      }).toEqual(
        expect.objectContaining({
          totals: expect.objectContaining({ decisions: 0 }),
          filteredTotals: expect.objectContaining({ decisions: 0 }),
        }),
      );
      const refreshedDecisionIndexQueries = queryAllSpy.mock.calls.filter(([sql]) => (
        sql.includes('SELECT rowid')
        && sql.includes('FROM decisions')
        && sql.includes('ORDER BY rowid ASC')
      )).length;
      expect(refreshedDecisionIndexQueries).toBe(initialDecisionIndexQueries);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('serves finalized dashboard stats immediately after initial sync', async () => {
    const alert = sampleAlert({
      id: 301,
      uuid: 'dashboard-alert-301',
      created_at: new Date().toISOString(),
      source: { ip: '1.2.3.4', value: '1.2.3.4', cn: 'DE', as_name: 'Hetzner' },
      target: 'ssh',
    });
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url) => url.includes('/v1/alerts?') ? Response.json([alert]) : undefined,
    });

    seedAlert(database, alert);
    await lapiClient.login();

    const alertsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1&page_size=10'));
    expect(alertsResponse.status).toBe(200);

    const dashboardResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats?granularity=day'));
    expect(dashboardResponse.status).toBe(200);
    expect((await dashboardResponse.json()) as {
      totals: { alerts: number; decisions: number };
      topCountries: Array<{ countryCode?: string; count: number }>;
    }).toEqual(expect.objectContaining({
      totals: expect.objectContaining({ alerts: 1, decisions: 1 }),
      topCountries: [expect.objectContaining({ countryCode: 'DE', count: 1 })],
    }));

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('keeps initial history sync active until the requested dashboard is warmed', async () => {
    const alert = sampleAlert({
      id: 303,
      uuid: 'dashboard-alert-303',
      created_at: new Date().toISOString(),
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const analyticsQueryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const realAll = analyticsQueryWorker.all.bind(analyticsQueryWorker);
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    let releaseWarmup!: () => void;
    const warmupGate = new Promise<void>((resolve) => {
      releaseWarmup = resolve;
    });
    let warmupStarted!: () => void;
    const warmupStart = new Promise<void>((resolve) => {
      warmupStarted = resolve;
    });
    let historyReleased = false;
    let dateNowSpy: { mockRestore: () => void } | null = null;
    vi.spyOn(analyticsQueryWorker, 'all').mockImplementation(async (sql, params, options) => {
      if (historyReleased && options?.label === 'dashboard alert totals') {
        warmupStarted();
        await warmupGate;
      }
      return realAll(sql, params, options);
    });
    const { controller } = createController({
      database,
      analyticsQueryWorker,
      env: { CROWDSEC_REFRESH_INTERVAL: '5s' },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        return historyGate.then(() => Response.json([alert]));
      },
    });

    try {
      controller.startBackgroundTasks();
      await vi.waitFor(() => expect(controller.getSyncStatus().isSyncing).toBe(true));

      const initialDashboardResponse = await controller.fetch(new Request(
        'http://localhost/crowdsec/api/dashboard/stats?granularity=hour',
      ));
      expect(initialDashboardResponse.status).toBe(200);

      const requestTime = Date.now();
      dateNowSpy = vi.spyOn(Date, 'now').mockReturnValue(requestTime + 11_000);
      historyReleased = true;
      releaseHistory();
      await warmupStart;
      expect(controller.getSyncStatus()).toEqual(expect.objectContaining({
        isSyncing: true,
        progress: 99,
        message: 'Preparing dashboard data for faster loading...',
        completedAt: null,
      }));

      releaseWarmup();
      await vi.waitFor(() => expect(controller.getSyncStatus()).toEqual(expect.objectContaining({
        isSyncing: false,
        progress: 100,
        completedAt: expect.any(String),
      })));

      const readyResponse = await controller.fetch(new Request(
        'http://localhost/crowdsec/api/dashboard/stats?granularity=hour',
      ));
      const readyDashboard = await readyResponse.json() as DashboardStatsResponse;
      expect(readyDashboard.pending).toBeUndefined();
      expect(readyDashboard.totals.alerts).toBe(1);
    } finally {
      dateNowSpy?.mockRestore();
      releaseHistory();
      releaseWarmup();
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('serves a fresh dashboard snapshot on the first request after invalidation', async () => {
    const alert = sampleAlert({
      id: 302,
      uuid: 'dashboard-alert-302',
      created_at: new Date().toISOString(),
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const analyticsQueryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const analyticsAllSpy = vi.spyOn(analyticsQueryWorker, 'all');
    const { controller } = createController({
      database,
      analyticsQueryWorker,
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date().toISOString(),
      },
      alertDetailPayload: alert,
    });
    seedAlert(database, alert);

    const initialResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
    expect((await initialResponse.json() as DashboardStatsResponse).totals.alerts).toBe(1);
    analyticsAllSpy.mockClear();

    const deleteResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/302', {
      method: 'DELETE',
    }));
    expect(deleteResponse.status).toBe(200);

    vi.spyOn(database, 'countAlerts').mockReturnValue(100_001);
    const readyResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats'));
    const readyPayload = await readyResponse.json() as DashboardStatsResponse;
    expect(readyPayload.pending).toBeUndefined();
    expect(readyPayload).toEqual(expect.objectContaining({
      totals: expect.objectContaining({ alerts: 0 }),
    }));
    expect(analyticsAllSpy.mock.calls.some(([, , options]) => options?.label === 'dashboard alert delta')).toBe(true);
    expect(analyticsAllSpy.mock.calls.some(([, , options]) => (
      options?.label === 'dashboard alert index' || options?.label === 'dashboard decision index'
    ))).toBe(false);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('applies a dashboard delta of added and deleted alerts once across both decision modes', async () => {
    const now = Date.now();
    const alertAt = (id: number, ip: string, scenario: string) => sampleAlert({
      id,
      uuid: `dashboard-delta-${id}`,
      created_at: new Date(now - id).toISOString(),
      scenario,
      source: { ...sampleAlert().source, ip, value: ip },
      decisions: [],
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    const analyticsQueryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
    const analyticsAllSpy = vi.spyOn(analyticsQueryWorker, 'all');
    const { controller } = createController({
      database,
      analyticsQueryWorker,
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
      alertDetailPayload: alertAt(401, '1.1.1.1', 'crowdsecurity/ssh-bf'),
    });
    seedAlert(database, alertAt(401, '1.1.1.1', 'crowdsecurity/ssh-bf'));
    seedAlert(database, alertAt(402, '2.2.2.2', 'crowdsecurity/ssh-bf'));
    const builds = vi.spyOn(RecordTableBuilder.prototype, 'build');

    try {
      const stats = async (query = '') => await (await controller.fetch(
        new Request(`http://localhost/crowdsec/api/dashboard/stats${query}`),
      )).json() as DashboardStatsResponse;
      expect((await stats()).totals.alerts).toBe(2);
      expect((await stats('?country=DE')).filteredTotals.alerts).toBe(2);
      analyticsAllSpy.mockClear();
      builds.mockClear();

      seedAlert(database, alertAt(403, '3.3.3.3', 'crowdsecurity/http-probing'));
      const deleteResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/401', {
        method: 'DELETE',
      }));
      expect(deleteResponse.status).toBe(200);

      vi.spyOn(database, 'countAlerts').mockReturnValue(100_001);
      const [updated, filtered] = await Promise.all([stats(), stats('?country=DE')]);
      expect(filtered.topIPs).toEqual(updated.topIPs);
      expect(analyticsAllSpy.mock.calls.filter(([, , options]) => options?.label === 'dashboard alert delta')).toHaveLength(1);
      expect(builds.mock.results.filter(({ value }) => value.length === 2)).toHaveLength(1);
      expect(analyticsAllSpy.mock.calls.some(([, , options]) => options?.label === 'dashboard alert index')).toBe(false);
      expect(updated.totals.alerts).toBe(2);
      expect(updated.topScenarios.map((entry) => entry.label).sort()).toEqual([
        'crowdsecurity/http-probing',
        'crowdsecurity/ssh-bf',
      ]);
      expect(updated.topIPs.map((entry) => entry.label).sort()).toEqual(['2.2.2.2', '3.3.3.3']);
    } finally {
      builds.mockRestore();
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('shared dashboard tables return the same statistics as tables of their own', async () => {
    const now = Date.now();
    const hour = 60 * 60 * 1_000;
    // Several decisions for each address: active ones (all but one a duplicate) and expired ones.
    const alertAt = (id: number) => sampleAlert({
      id,
      uuid: `dashboard-shared-${id}`,
      created_at: new Date(now - id * 1_000).toISOString(),
      scenario: id % 2 ? 'crowdsecurity/ssh-bf' : 'crowdsecurity/nginx-probing',
      source: { ...sampleAlert().source, ip: `1.1.1.${id % 4}`, value: `1.1.1.${id % 4}`, cn: ['DE', 'US', 'FR', 'NL'][id % 4] },
      decisions: [1, 2].map((part) => ({
        id: id * 10 + part,
        type: 'ban',
        value: `1.1.1.${id % 4}`,
        duration: '1h',
        created_at: new Date(now - id * 1_000).toISOString(),
        stop_at: new Date(now + (part === 1 ? hour + id * 1_000 : -500)).toISOString(),
        origin: 'crowdsec',
        scenario: id % 2 ? 'crowdsecurity/ssh-bf' : 'crowdsecurity/nginx-probing',
        simulated: id % 5 === 0,
      })),
    });
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    // Several controllers use this database, but the change journal is kept for only one.
    vi.spyOn(database, 'pruneDashboardRecordChanges').mockImplementation(() => undefined);
    vi.spyOn(database, 'resetDashboardRecordChanges').mockImplementation(() => undefined);
    const controllers: Array<ReturnType<typeof createController>['controller']> = [];
    const open = () => {
      const analyticsQueryWorker = new DatabaseQueryWorker({ dbPath: database.cachePath });
      const queries = vi.spyOn(analyticsQueryWorker, 'all');
      const { controller } = createController({
        database,
        analyticsQueryWorker,
        env: { CROWDSEC_LOOKBACK_PERIOD: '1h' },
        initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date(now).toISOString() },
        alertDetailPayload: alertAt(23),
      });
      controllers.push(controller);
      const remove = async (id: number) => {
        const response = await controller.fetch(new Request(`http://localhost/crowdsec/api/alerts/${id}`, { method: 'DELETE' }));
        expect(response.status).toBe(200);
      };
      const stats = async (query: string) => {
        const response = await controller.fetch(new Request(`http://localhost/crowdsec/api/dashboard/stats${query}`));
        expect(response.status, query).toBe(200);
        const body = await response.json() as DashboardStatsResponse;
        // The client looks countries up by code, so their order carries no meaning.
        body.allCountries.sort((left, right) => (left.countryCode ?? '').localeCompare(right.countryCode ?? ''));
        return body;
      };
      return { stats, remove, queries };
    };
    const labels = (queries: ReturnType<typeof open>['queries']) => queries.mock.calls.map(([, , options]) => options?.label);
    const requests = ['', '?scenario=crowdsecurity%2Fssh-bf', '?q=nginx', '?decision_q=ssh', '?country=DE', '?simulation=simulated', '?ip=1.1.1.1'];

    try {
      for (let id = 1; id <= 24; id += 1) seedAlert(database, alertAt(id));
      // As of a second ago, so that duplicates which have expired since keep their flag.
      const refreshedAt = new Date(now - 1_000).toISOString();
      database.refreshDecisionDuplicateFlags(refreshedAt, true);
      const duplicates = database.db.prepare(`
        SELECT stop_at > ? AS active, COUNT(*) AS count FROM decisions WHERE is_duplicate = 1 GROUP BY active ORDER BY active
      `).all(new Date(now).toISOString()) as Array<{ active: number; count: number }>;
      expect(duplicates.map(({ active }) => active)).toEqual([0, 1]);

      // One starts with the unfiltered dashboard and adds the duplicates later;
      // the other loads everything first and serves the unfiltered one from it.
      const primariesFirst = open();
      const completeFirst = open();
      const expectSame = async () => {
        const fromPrimaries: DashboardStatsResponse[] = [];
        for (const query of requests) fromPrimaries.push(await primariesFirst.stats(query));
        const fromComplete: DashboardStatsResponse[] = [];
        for (const query of [...requests].reverse()) fromComplete.unshift(await completeFirst.stats(query));
        const separate: DashboardStatsResponse[] = [];
        // A controller for each request, so that nothing can be shared.
        for (const query of requests) separate.push(await open().stats(query));
        requests.forEach((query, index) => {
          expect(fromPrimaries[index], `primaries first: ${query}`).toEqual(separate[index]);
          expect(fromComplete[index], `complete first: ${query}`).toEqual(separate[index]);
        });
        return separate;
      };

      const [before] = await expectSame();
      expect(before.totals.alerts).toBe(24);
      expect(labels(completeFirst.queries).filter((label) => label === 'dashboard decision index')).toHaveLength(1);
      expect(labels(completeFirst.queries).filter((label) => label === 'dashboard alert index')).toHaveLength(1);
      expect(labels(primariesFirst.queries).filter((label) => label === 'dashboard alert index')).toHaveLength(1);

      // Changes reach shared tables as well: new alerts, a promoted duplicate and an expired primary.
      primariesFirst.queries.mockClear();
      completeFirst.queries.mockClear();
      for (let id = 25; id <= 30; id += 1) seedAlert(database, alertAt(id));
      database.db.prepare('DELETE FROM decisions WHERE is_duplicate = 0 AND value = ?').run('1.1.1.1');
      database.db.prepare('UPDATE decisions SET stop_at = ? WHERE is_duplicate = 0 AND value = ?')
        .run(new Date(now - 1).toISOString(), '1.1.1.2');
      // Deleting an alert also tells each controller that its data has changed.
      await primariesFirst.remove(23);
      await completeFirst.remove(24);
      database.refreshDecisionDuplicateFlags(refreshedAt, true);
      const [after] = await expectSame();
      expect(after.totals.alerts).toBe(28);
      expect(after.totals.decisions).not.toBe(before.totals.decisions);
      for (const { queries } of [primariesFirst, completeFirst]) {
        expect(labels(queries).filter((label) => label === 'dashboard decision delta')).toHaveLength(1);
        expect(labels(queries).filter((label) => label === 'dashboard alert delta')).toHaveLength(1);
        expect(labels(queries)).not.toContain('dashboard decision index');
      }
    } finally {
      for (const controller of controllers) controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  }, 30_000);

  test('dashboard scenario filters only include exact scenario matches', async () => {
    const envAccessAlert = sampleAlert({
      id: 201,
      uuid: 'dashboard-vpatch-env-access',
      scenario: 'crowdsecurity/vpatch-env-access',
      decisions: [
        {
          id: 2010,
          type: 'ban',
          value: '1.2.3.4',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'crowdsec',
          scenario: 'crowdsecurity/vpatch-env-access',
          simulated: false,
        },
      ],
    });
    const gitConfigAlert = sampleAlert({
      id: 202,
      uuid: 'dashboard-vpatch-git-config',
      scenario: 'crowdsecurity/vpatch-git-config',
      source: {
        ip: '5.6.7.8',
        value: '5.6.7.8',
        cn: 'US',
        as_name: 'AWS',
      },
      decisions: [
        {
          id: 2020,
          type: 'ban',
          value: '5.6.7.8',
          duration: '30m',
          stop_at: new Date(Date.now() + 30 * 60 * 1_000).toISOString(),
          origin: 'crowdsec',
          scenario: 'crowdsecurity/vpatch-git-config',
          simulated: false,
        },
      ],
    });
    const dashboardAlerts = [envAccessAlert, gitConfigAlert];
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url) => {
        if (url.includes('/v1/alerts?')) {
          return Response.json(dashboardAlerts);
        }
        return undefined;
      },
    });

    for (const alert of dashboardAlerts) {
      seedAlert(database, alert);
    }
    await lapiClient.login();

    const filteredResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats?granularity=day&scenario=crowdsecurity/vpatch-env-access'));
    expect(filteredResponse.status).toBe(200);
    const filteredStats = await filteredResponse.json() as {
      filteredTotals: { alerts: number; decisions: number };
      topScenarios: Array<{ label: string; count: number }>;
    };
    expect(filteredStats.filteredTotals).toEqual(expect.objectContaining({ alerts: 1, decisions: 1 }));
    expect(filteredStats.topScenarios).toEqual([
      expect.objectContaining({ label: 'crowdsecurity/vpatch-env-access', count: 1 }),
    ]);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('uses configured TZ for dashboard buckets and date filters', async () => {
    const createdAt = new Date().toISOString();
    const berlinParts = new Intl.DateTimeFormat('en', {
      timeZone: 'Europe/Berlin',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(createdAt));
    const berlinPart = (type: Intl.DateTimeFormatPartTypes) => berlinParts.find((part) => part.type === type)?.value;
    const berlinHour = `${berlinPart('year')}-${berlinPart('month')}-${berlinPart('day')}T${berlinPart('hour')}`;
    const alert = sampleAlert({
      id: 1801,
      uuid: 'configured-timezone-alert',
      created_at: createdAt,
      decisions: [],
    });
    const { controller, database, lapiClient } = createController({
      env: {
        TZ: 'Europe/Berlin',
        TIME_FORMAT: '24h',
        DATE_FORMAT: 'dd/mm/yyyy',
      },
      fetchResolver: (url) => url.includes('/v1/alerts?') ? Response.json([alert]) : undefined,
    });
    seedAlert(database, alert);
    await lapiClient.login();

    const configResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    expect(await configResponse.json()).toEqual(expect.objectContaining({
      time_zone: 'Europe/Berlin',
      time_format: '24h',
      date_format: 'dd/mm/yyyy',
    }));

    const hourOne = await controller.fetch(new Request(
      `http://localhost/crowdsec/api/dashboard/stats?granularity=hour&dateStart=${berlinHour}&dateEnd=${berlinHour}&tz_offset=720&browser_tz=America%2FLos_Angeles`,
    ));
    expect(await hourOne.json()).toEqual(expect.objectContaining({
      filteredTotals: expect.objectContaining({ alerts: 1 }),
      series: expect.objectContaining({
        alertsHistory: [expect.objectContaining({ date: berlinHour, count: 1 })],
      }),
    }));

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('keeps dashboard and alert counts aligned at a browser timezone day boundary', async () => {
    const browserTimeZone = 'America/Los_Angeles';
    const localDateParts = new Intl.DateTimeFormat('en', {
      timeZone: browserTimeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(Date.now() - 24 * 60 * 60 * 1_000));
    const localDatePart = (type: Intl.DateTimeFormatPartTypes) => (
      localDateParts.find((part) => part.type === type)?.value
    );
    const localDate = `${localDatePart('year')}-${localDatePart('month')}-${localDatePart('day')}`;
    const dayStart = parseDashboardBucketKey(localDate, 0, browserTimeZone).getTime();
    const insideDay = new Date(dayStart + 60 * 60 * 1_000).toISOString();
    const outsideDay = new Date(dayStart - 60 * 60 * 1_000).toISOString();
    const alerts = [
      sampleAlert({
        id: 1901,
        uuid: 'browser-timezone-inside-day',
        created_at: insideDay,
        decisions: [],
      }),
      sampleAlert({
        id: 1902,
        uuid: 'browser-timezone-outside-day',
        created_at: outsideDay,
        decisions: [],
      }),
    ];
    const { controller, database } = createController({
      env: {
        CROWDSEC_LOOKBACK_PERIOD: '168h',
      },
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date().toISOString(),
      },
    });
    alerts.forEach((alert) => seedAlert(database, alert));
    const filters = new URLSearchParams({
      dateStart: localDate,
      dateEnd: localDate,
      tz_offset: '0',
      browser_tz: browserTimeZone,
    });

    const dashboardResponse = await controller.fetch(new Request(
      `http://localhost/crowdsec/api/dashboard/stats?${filters.toString()}`,
    ));
    const dashboard = await dashboardResponse.json() as DashboardStatsResponse;
    filters.set('page', '1');
    filters.set('page_size', '10');
    const alertsResponse = await controller.fetch(new Request(
      `http://localhost/crowdsec/api/alerts?${filters.toString()}`,
    ));
    const alertPage = await alertsResponse.json() as PaginatedResponse<SlimAlert>;

    expect(dashboard.filteredTotals.alerts).toBe(1);
    expect(alertPage.pagination.total).toBe(dashboard.filteredTotals.alerts);
    expect(alertPage.data.map((alert) => alert.id)).toEqual([1901]);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('includes machine in decision payloads', async () => {
    const firstAlert = sampleAlert({
      id: 101,
      uuid: 'alert-101',
      machine_id: 'machine-1',
      machine_alias: 'host-a',
      decisions: [
        {
          id: 1010,
          type: 'ban',
          value: '1.2.3.4',
          duration: '30m',
          origin: 'manual',
          simulated: false,
        },
      ],
    });
    const secondAlert = sampleAlert({
      id: 102,
      uuid: 'alert-102',
      source: {
        ip: '5.6.7.8',
        value: '5.6.7.8',
        cn: 'US',
        as_name: 'AWS',
      },
      machine_id: 'machine-2',
      decisions: [
        {
          id: 1020,
          type: 'ban',
          value: '5.6.7.8',
          duration: '30m',
          origin: 'manual',
          simulated: false,
        },
      ],
    });

    const { controller } = createController({
      fetchResolver: (url) => {
        if (url.includes('/v1/alerts?') && url.includes('scope=ip')) {
          return Response.json([firstAlert, secondAlert]);
        }
        if (url.includes('/v1/alerts?') && url.includes('scope=range')) {
          return Response.json([]);
        }
        return undefined;
      },
    });

    const alertsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
    expect(alertsResponse.status).toBe(200);

    const decisionsResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions'));
    expect(decisionsResponse.status).toBe(200);
    expect((await decisionsResponse.json()) as Array<{ id: number; machine?: string }>).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 1010, machine: 'host-a' }),
        expect.objectContaining({ id: 1020, machine: 'machine-2' }),
      ]),
    );
  });

  test('counts every row when the dashboard tables end exactly on a batch boundary', async () => {
    const { controller, database } = createController({
      env: { CROWDSEC_LOOKBACK_PERIOD: '1h' },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    // Two full batches of 2,000 alerts, and a third, partial batch of decisions.
    const createdAt = new Date(Date.now() - 60_000).toISOString();
    const stopAt = new Date(Date.now() + 60 * 60_000).toISOString();
    database.db.transaction(() => {
      for (let id = 1; id <= 4_000; id += 1) {
        database.insertAlert({
          $id: id, $uuid: `batch-${id}`, $created_at: createdAt, $scenario: 'ssh', $source_ip: '192.0.2.1', $message: '',
          $raw_data: JSON.stringify({ id, created_at: createdAt, scenario: 'ssh', source: { ip: '192.0.2.1', cn: 'DE' } }),
        });
      }
      for (let id = 1; id <= 4_001; id += 1) {
        const value = `198.51.${id >> 8}.${id & 255}`;
        database.insertDecision({
          $id: String(id), $uuid: `batch-${id}`, $alert_id: 1, $created_at: createdAt, $stop_at: stopAt, $value: value,
          $type: 'ban', $origin: 'crowdsec', $scenario: 'ssh', $raw_data: JSON.stringify({ id, value, country: 'DE' }),
        });
      }
    })();

    try {
      // The country filter reads every decision candidate and counts them from the table.
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/dashboard/stats?country=DE'));
      expect(response.status).toBe(200);
      const stats = await response.json() as DashboardStatsResponse;
      expect(stats.totals).toMatchObject({ alerts: 4_000, decisions: 4_001 });
      expect(stats.topCountries[0]?.count).toBe(4_000);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });
});
