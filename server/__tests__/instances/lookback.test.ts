import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../../app';
import { createLookbackCondition } from '../../app/lookback';
import { createRuntimeConfig } from '../../config';
import { CrowdsecDatabase } from '../../database';
import { createDisabledIpGeolocator } from '../../ip-geolocation';
import { collectDashboardData } from '../../mqtt/dashboard-data';
import { DEFAULT_MQTT_PUBLISHING } from '../../../shared/mqtt';
import { sampleAlert, seedAlert } from '../app/harness';

let close: Array<() => void> = [];
beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => undefined); });
afterEach(() => {
  for (const operation of close.splice(0).reverse()) operation();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const inOneDay = () => ago(-1);

/**
 * "own" keeps its history for 30 days and "global" uses the global 7 days. Both have an alert from
 * yesterday, and two from ten days ago, of which one still has an active decision.
 */
function setup(order: ['own', 'global'] | ['global', 'own']) {
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-lookback-test-'));
  const config = createRuntimeConfig({
    DB_DIR: dir,
    CROWDSEC_USER: 'watcher',
    CROWDSEC_PASSWORD: 'secret',
    CROWDSEC_LOOKBACK_PERIOD: '7d',
    CROWDSEC_REFRESH_INTERVAL: '1h',
    CROWDSEC_MANUAL_REFRESH_ENABLED: 'true',
    AUTH_ENABLED: 'false',
  }, { defaultConfigFile: path.join(dir, 'config.yaml') });
  const base = config.instances[0];
  config.instances = order.map((id) => ({
    ...base, id, name: id, lapiUrl: `http://${id}:8080`, sync: id === 'own' ? { lookbackPeriod: '30d' } : {},
  }));
  const database = new CrowdsecDatabase({ dataDir: dir });
  const client = {
    hasAuthConfig: () => true, hasToken: () => true, login: async () => true, updateStatus: () => {},
    getStatus: () => ({ isConnected: true, lastCheck: null, lastError: null, offline_since: null }),
    heartbeat: async () => {}, sendUsageMetrics: async () => {}, fetchAllowlists: async () => [],
    fetchAlerts: async () => [],
  };
  const controller = createApp({
    config,
    database,
    ipGeolocator: createDisabledIpGeolocator(),
    lapiClients: new Map(order.map((id) => [id, client as never])),
    startBackgroundTasks: false,
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
  });
  close.push(() => rmSync(dir, { recursive: true, force: true }), () => database.close(), () => controller.stopBackgroundTasks());
  for (const [index, id] of (['own', 'global'] as const).entries()) {
    for (const [offset, name, createdAt, stopAt] of [
      [1, 'recent', ago(1), inOneDay()], [2, 'old', ago(10), ago(9)], [3, 'retained', ago(10), inOneDay()],
    ] as const) {
      const alertId = index * 10 + offset;
      const ip = `10.0.${index}.${offset}`;
      seedAlert(database, sampleAlert({
        id: alertId, uuid: `${id}-${name}`, scenario: `${id}/${name}`, created_at: createdAt, start_at: createdAt, stop_at: createdAt,
        source: { ip, value: ip, cn: 'DE' },
        decisions: [{ id: alertId * 10, type: 'ban', value: ip, origin: 'cscli', scenario: `${id}/${name}`, duration: '4h', created_at: createdAt, stop_at: stopAt }],
      } as never), id);
    }
  }
  const request = async <T>(url: string, body?: unknown): Promise<T> => {
    const response = await controller.fetch(new Request(`http://localhost${url}`, body === undefined ? undefined : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }));
    expect(response.status).toBe(200);
    return await response.json() as T;
  };
  /** Statistics that are not being computed any more. */
  const dashboard = async (query: string) => {
    let stats!: DashboardStats;
    await vi.waitFor(async () => {
      stats = await request<DashboardStats>(`/api/dashboard/stats?${query}`);
      expect(stats.pending ?? false).toBe(false);
    }, { timeout: 5_000 });
    return stats;
  };
  return { config, database, request, dashboard };
}

type DashboardStats = { pending?: boolean; totals: { alerts: number }; filteredTotals: { decisions: number }; allCountries: unknown[]; series: { alertsHistory: unknown[] } };

const scenarios = (rows: Array<{ scenario?: string }>) => rows.map((row) => row.scenario).sort();
const OWN_ALERTS = ['own/old', 'own/recent', 'own/retained'];
// The alert of the active decision stays in the cache, but is no longer part of the history.
const GLOBAL_ALERTS = ['global/recent'];
const OWN_DECISIONS = ['own/old', 'own/recent', 'own/retained'];
const GLOBAL_DECISIONS = ['global/recent', 'global/retained'];

describe.each([[['own', 'global']], [['global', 'own']]] as const)('instances %s with different lookbacks', (order) => {
  test.each([
    ['all', [...GLOBAL_ALERTS, ...OWN_ALERTS], [...GLOBAL_DECISIONS, ...OWN_DECISIONS]],
    ['own', OWN_ALERTS, OWN_DECISIONS],
    ['global', GLOBAL_ALERTS, GLOBAL_DECISIONS],
  ])('show the history of each one in the scope %s', async (scope, alerts, decisions) => {
    const { request, dashboard } = setup([...order] as never);
    type Page = { data: Array<{ scenario: string }>; pagination: { total: number; unfiltered_total: number } };
    const page = await request<Page>(`/api/alerts?page=1&instance=${scope}`);
    expect(scenarios(page.data)).toEqual(alerts);
    expect(page.pagination).toMatchObject({ total: alerts.length, unfiltered_total: alerts.length });
    expect(scenarios(await request(`/api/alerts?instance=${scope}`))).toEqual(alerts);
    const facet = await request<{ values: Array<{ value: string }> }>(`/api/alerts/facets?field=scenario&instance=${scope}`);
    expect(facet.values.map(({ value }) => value).sort()).toEqual(alerts);

    const decisionPage = await request<Page>(`/api/decisions?page=1&include_expired=true&instance=${scope}`);
    expect(scenarios(decisionPage.data)).toEqual(decisions);
    expect((await request<unknown[]>(`/api/decisions?include_expired=true&instance=${scope}`))).toHaveLength(decisions.length);

    const stats = await dashboard(`instance=${scope}`);
    expect(stats.totals.alerts).toBe(alerts.length);
    expect(stats.series.alertsHistory).toHaveLength(scope === 'global' ? 7 : 30);
  });

  test('show them in the combined statistics, over MQTT and in the configuration', async () => {
    const { config, database, request } = setup([...order] as never);
    expect(scenarios(await request('/api/stats/alerts'))).toEqual([...GLOBAL_ALERTS, ...OWN_ALERTS]);
    expect(scenarios(await request('/api/stats/decisions'))).toEqual([...GLOBAL_DECISIONS, ...OWN_DECISIONS]);
    const instanceIds = config.instances.map(({ id }) => id);
    const data = await collectDashboardData({
      queryWorker: { all: async (sql: string, params: unknown[] = []) => database.db.prepare(sql).all(...params) } as never,
      publishing: DEFAULT_MQTT_PUBLISHING,
      instanceIds,
      createLookback: (now) => createLookbackCondition(config, instanceIds, now),
      simulationsEnabled: false,
    });
    expect(data.alerts?.count).toBe(4);
    const response = await request<{ lookback_period: string; lookback_days: number; instances: Array<{ id: string; lookback_hours: number }> }>('/api/config');
    expect(response).toMatchObject({ lookback_period: '30d', lookback_days: 30 });
    expect(Object.fromEntries(response.instances.map(({ id, lookback_hours: hours }) => [id, hours]))).toEqual({ own: 720, global: 168 });
  });

  test('find active decisions by the kind of an alert that is older than the lookback of its instance only', async () => {
    const { database, dashboard } = setup([...order] as never);
    const createdAt = ago(10);
    for (const [index, id] of order.entries()) {
      seedAlert(database, sampleAlert({
        id: 100 + index, uuid: `${id}-kind`, kind: 'waf', scenario: `${id}/kind`, created_at: createdAt, start_at: createdAt, stop_at: createdAt,
        decisions: [{ id: 1000 + index, type: 'ban', value: `10.1.0.${index}`, origin: 'cscli', scenario: `${id}/kind`, duration: '4h', created_at: createdAt, stop_at: inOneDay() }],
      } as never), id);
    }
    const query = `decision_q=${encodeURIComponent('kind:waf')}`;
    for (const [scope, count] of [['all', 2], ['own', 1], ['global', 1]] as const) {
      const stats = await dashboard(`instance=${scope}&${query}`);
      expect(stats.filteredTotals.decisions).toBe(count);
      expect(stats.allCountries).toEqual([expect.objectContaining({ countryCode: 'DE', activeLiveDecisionCount: count })]);
    }
  });

  test('leave counts that are cached already once they are older than the lookback of their instance', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { database, request, dashboard } = setup([...order] as never);
    const createdAt = ago(6.99);
    for (const [index, id] of order.entries()) {
      seedAlert(database, sampleAlert({
        id: 100 + index, uuid: `${id}-leaving`, scenario: `${id}/leaving`, created_at: createdAt, start_at: createdAt, stop_at: createdAt,
        decisions: [{ id: 1000 + index, type: 'ban', value: `10.1.0.${index}`, origin: 'cscli', scenario: `${id}/leaving`, duration: '24h', created_at: createdAt, stop_at: inOneDay() }],
      } as never), id);
    }
    const counts = async () => {
      const totals: Record<string, unknown> = {};
      for (const scope of ['all', 'own', 'global']) {
        type Page = { pagination: { total: number; unfiltered_total: number } };
        const alerts = (await request<Page>(`/api/alerts?page=1&instance=${scope}`)).pagination;
        const decisions = (await request<Page>(`/api/decisions?page=1&include_expired=true&instance=${scope}`)).pagination;
        const stats = await dashboard(`instance=${scope}`);
        totals[scope] = [alerts.total, alerts.unfiltered_total, decisions.total, stats.totals.alerts];
      }
      return totals;
    };
    expect(await counts()).toEqual({ all: [6, 6, 7, 6], own: [4, 4, 4, 4], global: [2, 2, 3, 2] });
    // Nothing is written meanwhile. The active decision stays when its alert leaves.
    // Half an hour, because the statistics are computed again after an hour in any case.
    vi.setSystemTime(Date.now() + 30 * 60_000);
    expect(await counts()).toEqual({ all: [5, 5, 7, 5], own: [4, 4, 4, 4], global: [1, 1, 3, 1] });
  });

  test('keep the history of each one for as long as it is configured', async () => {
    const { database, request } = setup([...order] as never);
    await request('/api/cache/refresh', { mode: 'delta' });
    const cached = (table: string) => scenarios(database.db.prepare(`SELECT scenario FROM ${table}`).all() as never);
    // LAPI has none of the recent alerts, so the refresh removes those.
    expect(cached('alerts')).toEqual(expect.arrayContaining(['global/retained', 'own/old', 'own/retained']));
    expect(cached('alerts')).not.toContain('global/old');
    expect(cached('decisions')).toContain('own/old');
    expect(cached('decisions')).not.toContain('global/old');
  });
});

test('a shorter lookback of one instance removes its old rows only', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-lookback-test-'));
  const database = new CrowdsecDatabase({ dataDir: dir });
  close.push(() => rmSync(dir, { recursive: true, force: true }), () => database.close());
  const seed = () => {
    for (const [index, id] of ['short', 'other', 'removed'].entries()) {
      seedAlert(database, sampleAlert({
        id: index + 1, uuid: id, scenario: id, created_at: ago(3), start_at: ago(3), stop_at: ago(3),
        decisions: [{ id: index + 1, type: 'ban', value: '10.0.0.1', origin: 'cscli', duration: '4h', scenario: id, created_at: ago(3), stop_at: ago(2) }],
      } as never), id);
    }
  };
  const left = (table: string) => (database.db.prepare(`SELECT instance_id FROM ${table} ORDER BY instance_id`).all() as Array<{ instance_id: string }>).map((row) => row.instance_id);
  seed();
  expect(database.deleteOldAlerts(ago(7), 100, undefined, { short: ago(1) })).toBe(1);
  expect(database.deleteOldDecisions(ago(7), 100, { short: ago(1) })).toBe(1);
  expect([left('alerts'), left('decisions')]).toEqual([['other', 'removed'], ['other', 'removed']]);
  expect(database.deleteOldDecisions(ago(1), undefined, { other: ago(7) })).toBe(1);
  expect(left('decisions')).toEqual(['other']);
});
