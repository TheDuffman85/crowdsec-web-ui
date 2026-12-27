import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createApp } from '../../app';
import { FILTERED_EXPORT_BATCH_SIZE } from '../../app/filtered-export-routes';
import { createRuntimeConfig } from '../../config';
import { CrowdsecDatabase } from '../../database';
import { createDisabledIpGeolocator } from '../../ip-geolocation';
import { DatabaseQueryWorker } from '../../query-worker-client';
import type { DashboardStatsResponse } from '../../../shared/contracts';
import { createAuthSessionCookie, sampleAlert, seedAlert } from './harness';

type Role = 'admin' | 'operator' | 'read-only';

const API = 'http://localhost/api';
const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
});

function fakeClient(name: string) {
  const status = { isConnected: true, lastCheck: null, lastError: null, offline_since: null };
  return {
    hasAuthConfig: () => true,
    hasToken: () => true,
    login: vi.fn(async () => true),
    updateStatus: vi.fn(),
    getStatus: () => ({ ...status }),
    heartbeat: vi.fn(async () => {}),
    sendUsageMetrics: vi.fn(async () => {}),
    fetchAlerts: vi.fn(async (): Promise<unknown[]> => []),
    getAlertById: vi.fn(async (id: string) => ({ id: Number(id), created_at: new Date().toISOString(), decisions: [] })),
    fetchAllowlists: vi.fn(async (): Promise<unknown[]> => []),
    checkAllowlist: vi.fn(async () => ({ allowlisted: false })),
    deleteAlert: vi.fn(async () => ({ message: `${name} alert deleted` })),
    deleteDecision: vi.fn(async () => ({ message: `${name} decision deleted` })),
    deleteDecisionsByValue: vi.fn(async (): Promise<number> => 0),
  };
}

/**
 * Two instances, "Customer A" (alpha) and "Customer B" (beta), each with one alert and one
 * decision, and one account per role. The operator and the read-only account see alpha only.
 */
function start(env: Record<string, string> = {}, extraInstanceIds: string[] = []) {
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-scope-test-'));
  const config = createRuntimeConfig({
    DB_DIR: dir,
    CROWDSEC_USER: 'watcher',
    CROWDSEC_PASSWORD: 'secret',
    CROWDSEC_REFRESH_INTERVAL: '1h',
    CROWDSEC_BOUNCER_PROPAGATION_DELAY: '0',
    AUTH_ENABLED: 'true',
    ...env,
  }, { defaultConfigFile: path.join(dir, 'config.yaml') });
  const base = config.instances[0];
  config.instances = [
    { ...base, id: 'alpha', name: 'Customer A', lapiUrl: 'http://alpha:8080' },
    { ...base, id: 'beta', name: 'Customer B', lapiUrl: 'http://beta:8080' },
    ...extraInstanceIds.map((id) => ({ ...base, id, name: `Customer ${id}`, lapiUrl: `http://${id}:8080` })),
  ];
  const database = new CrowdsecDatabase({ dataDir: dir });
  const clients = { alpha: fakeClient('alpha'), beta: fakeClient('beta') };
  const controller = createApp({
    config,
    ipGeolocator: createDisabledIpGeolocator(),
    database,
    lapiClients: new Map([...Object.entries(clients), ...extraInstanceIds.map((id) => [id, fakeClient(id)] as const)].map(([id, client]) => [id, client as never])),
    startBackgroundTasks: false,
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    updateChecker: async () => ({ update_available: false, current_version: 'test', remote_version: 'test', tag: 'test', release_url: '', checked_at: new Date().toISOString() }),
  });
  cleanups.push(() => {
    controller.stopBackgroundTasks();
    database.close();
    rmSync(dir, { recursive: true, force: true });
  });

  seedAlert(database, sampleAlert({ id: 1, uuid: 'alpha-1', scenario: 'alpha/scan' }), 'alpha');
  seedAlert(database, sampleAlert({
    id: 2,
    uuid: 'beta-2',
    scenario: 'beta/scan',
    source: { ip: '5.6.7.8', value: '5.6.7.8', cn: 'FR', as_name: 'OVH' },
    decisions: [{ id: 20, type: 'ban', value: '5.6.7.8', duration: '30m', origin: 'cscli', scenario: 'beta/scan' }],
  }), 'beta');

  const users = {} as Record<Role, number>;
  const cookies = {} as Record<Role, string>;
  for (const role of ['admin', 'operator', 'read-only'] as const) {
    users[role] = database.createAuthUser({
      username: role,
      passwordHash: 'hash',
      role,
      authProvider: 'password',
      instanceScope: role === 'admin' ? null : ['alpha'],
    });
    cookies[role] = createAuthSessionCookie(database, { userId: users[role], username: role, role, authMethod: 'password' });
  }
  return { controller, database, clients, users, cookies };
}

function request(urlPath: string, cookie: string, method = 'GET', body?: unknown): Request {
  return new Request(`${API}${urlPath}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/** Makes the next alert take the freed internal ID, which the database prevents: exports must not depend on that. */
function allowAlertIdReuse(database: CrowdsecDatabase) {
  database.db.prepare("DELETE FROM meta WHERE key = 'alert_id_floor'").run();
}

function insertNotification(database: CrowdsecDatabase, id: string, metadata: Record<string, unknown>) {
  const now = new Date().toISOString();
  database.insertNotification({
    $id: id,
    $created_at: now,
    $updated_at: now,
    $rule_id: 'rule',
    $rule_name: 'Rule',
    $rule_type: 'alert-threshold',
    $severity: 'warning',
    $title: id,
    $message: id,
    $read_at: null,
    $metadata_json: JSON.stringify(metadata),
    $deliveries_json: '[]',
    $dedupe_key: id,
  });
}

describe('instance scope', () => {
  test('inspects only authorized instances, including the live allowlist check', async () => {
    const { controller, clients, cookies } = start();
    const inspect = (scope: string) => controller.fetch(request('/ip-inspector?ip=1.2.3.4&instance=' + scope, cookies['read-only']));
    expect((await inspect('beta')).status).toBe(404);
    const response = await inspect('all');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toContain('no-store');
    expect(await response.json()).toMatchObject({
      ip: '1.2.3.4',
      instances: [{
        instance_id: 'alpha', incomplete: false, synced_through: expect.any(String),
        allowlist: { status: 'available', allowlisted: false },
        decisions: [{ id: '10', alert_id: '1', scenario: 'alpha/scan', simulated: false }],
      }],
    });
    expect(clients.alpha.checkAllowlist).toHaveBeenCalledWith('1.2.3.4');
    expect(clients.beta.checkAllowlist).not.toHaveBeenCalled();
  });

  test('inspects overlapping active ranges and exact IPs separately from simulations', async () => {
    const { controller, database, clients, cookies } = start({ CROWDSEC_SIMULATIONS_ENABLED: 'true' });
    seedAlert(database, sampleAlert({ id: 3, uuid: 'beta-3', decisions: [
      { id: 10, value: '1.2.3.0/24', type: 'ban', origin: 'CAPI' },
      { id: 11, value: '1.2.3.4', type: 'captcha', origin: 'crowdsec', simulated: true },
      { id: 12, value: '1.2.3.45', type: 'ban' },
      { id: 13, value: '1.2.3.4', type: 'ban', stop_at: '2000-01-01T00:00:00Z' },
      { id: 14, value: '1.2.3.8/29', type: 'ban' },
    ] }), 'beta');
    clients.alpha.checkAllowlist.mockResolvedValue({ allowlisted: true });
    clients.beta.checkAllowlist.mockRejectedValue(new Error('offline'));
    const response = await controller.fetch(request('/ip-inspector?ip=1.2.3.4&instance=all', cookies.admin));
    expect(await response.json()).toMatchObject({
      instances: [
        { instance_id: 'alpha', decisions: [{ id: '10', alert_id: '1' }], allowlist: { allowlisted: true } },
        { instance_id: 'beta', incomplete: true, synced_through: null, decisions: [
          { id: '10', alert_id: '3', value: '1.2.3.0/24', origin: 'CAPI', simulated: false },
          { id: '11', type: 'captcha', simulated: true },
        ], allowlist: { status: 'unavailable' } },
      ],
    });
  });

  test('matches equivalent IPv6 spellings and excludes disabled simulations and invalid inputs', async () => {
    const { controller, database, clients, cookies } = start();
    seedAlert(database, sampleAlert({ id: 3, uuid: 'ipv6', decisions: [
      { id: 30, value: '2001:0DB8:0:0:0:0:0:1', type: 'ban' },
      { id: 31, value: '2001:db8::/64', type: 'ban' },
      { id: 32, value: '2001:db8::1', type: 'ban', simulated: true },
      { id: 33, value: '2001:db8::/129', type: 'ban' },
      { id: 34, value: '::ffff:192.0.2.1', type: 'ban' },
    ] }), 'alpha');
    const inspect = (ip: string) => controller.fetch(request('/ip-inspector?instance=alpha&ip=' + encodeURIComponent(ip), cookies.admin));
    for (const invalid of ['', 'example.com', '192.0.2.0/24', '1.2.3.456', 'fe80::1%lo']) {
      expect((await inspect(invalid)).status).toBe(400);
    }
    expect(clients.alpha.checkAllowlist).not.toHaveBeenCalled();
    const result = await (await inspect('2001:db8::1')).json();
    expect(result).toMatchObject({
      instances: [{ decisions: expect.arrayContaining([expect.objectContaining({ id: '30' }), expect.objectContaining({ id: '31' })]) }],
    });
    expect(result.instances[0].decisions).toHaveLength(2);
    expect(await (await inspect('::ffff:c000:201')).json()).toMatchObject({ instances: [{ decisions: [{ id: '34' }] }] });
    expect(await (await inspect('2001:db9::1')).json()).toMatchObject({ instances: [{ decisions: [] }] });
  });

  test('reuses full Combined rows without mixing instances or restricted Combined totals', async () => {
    const { controller, database, cookies } = start();
    // Same upstream IDs and value as alpha. Only the two live bans in beta
    // are duplicates of each other.
    seedAlert(database, sampleAlert({
      id: 1, uuid: 'beta-1', scenario: 'beta/scan',
      decisions: [10, 11].map((id) => ({ id, type: 'ban', value: '1.2.3.4' })),
    }), 'beta');
    database.refreshDecisionDuplicateFlags(new Date().toISOString(), true);
    const stats = async (query: string, role: Role = 'admin') => {
      const response = await controller.fetch(request('/dashboard/stats?' + query, cookies[role]));
      expect(response.status).toBe(200);
      return await response.json() as DashboardStatsResponse;
    };
    const combined = await stats('decision_q=type:ban');
    expect(combined.filteredTotals).toMatchObject({ alerts: 3, decisions: 3 });
    const reads = vi.spyOn(DatabaseQueryWorker.prototype, 'all');
    const alpha = await stats('instance=alpha&decision_q=type:ban', 'read-only');
    expect(alpha.filteredTotals).toMatchObject({ alerts: 1, decisions: 1 });
    expect(alpha.topScenarios).toEqual([{ label: 'alpha/scan', count: 1 }]);
    expect(alpha.allCountries.map(({ countryCode }) => countryCode)).toEqual(['DE']);
    const beta = await stats('instance=beta');
    expect(beta.filteredTotals).toMatchObject({ alerts: 2, decisions: 2 });
    expect(beta.topScenarios).toEqual([{ label: 'beta/scan', count: 2 }]);
    expect(beta.series.activeDecisionsHistory.reduce((total, bucket) => total + bucket.count, 0)).toBe(2);
    expect(reads.mock.calls.some(([, , options]) => options?.label?.endsWith(' index'))).toBe(false);
    const restricted = await stats('decision_q=type:ban', 'read-only');
    expect(restricted).toEqual(alpha);
  });

  test('exports only the instances a limited user may see', async () => {
    const { controller, cookies } = start();
    for (const page of ['alerts', 'decisions']) {
      const exported = async (role: Role) => (
        await (await controller.fetch(request(`/${page}/export?format=json`, cookies[role]))).json() as Record<string, Array<{ instance: string }>>
      )[page].map((row) => row.instance).sort();
      expect(await exported('admin')).toEqual(['Customer A', 'Customer B']);
      expect(await exported('operator')).toEqual(['Customer A']);
      expect(await exported('read-only')).toEqual(['Customer A']);
      expect((await controller.fetch(request(`/${page}/export?instance=beta`, cookies['read-only']))).status).toBe(404);
    }
  });

  test('never exports the alert of another instance that took over a freed internal ID', async () => {
    const { controller, database } = start({}, ['gamma']);
    const userId = database.createAuthUser({ username: 'beta-viewer', passwordHash: 'hash', role: 'read-only', authProvider: 'password', instanceScope: ['beta'] });
    const cookie = createAuthSessionCookie(database, { userId, username: 'beta-viewer', role: 'read-only', authMethod: 'password' });
    const betaAlert = (id: number, minutesAgo: number) => seedAlert(database, sampleAlert({
      id, uuid: `beta-${id}`, scenario: 'beta/scan', created_at: new Date(Date.now() - minutesAgo * 60_000).toISOString(), decisions: [],
    }), 'beta');
    for (let index = 0; index < FILTERED_EXPORT_BATCH_SIZE; index += 1) betaAlert(1_000 + index, 1);
    // Alerts of secondary instances get the next lower ID, so the last one inserted holds the ID a
    // reuse would take. They are also the oldest, which puts them into the second batch.
    betaAlert(5_000, 11);
    betaAlert(5_001, 10);
    const freedId = database.getAlertInternalId('beta', 5_001);

    const response = await controller.fetch(request('/alerts/export?format=csv&fields=id,instance,scenario', cookie));
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    text += decoder.decode((await reader.read()).value);
    expect(text).not.toContain('5000');

    database.deleteAlertByInstanceId('beta', 5_001);
    allowAlertIdReuse(database);
    seedAlert(database, sampleAlert({ id: 77, uuid: 'gamma-77', scenario: 'gamma/private', decisions: [] }), 'gamma');
    expect(database.getAlertInternalId('gamma', 77)).toBe(freedId);
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value);

    expect(text).toContain('5000,Customer B,beta/scan');
    expect(text).not.toContain('5001');
    expect(text).not.toContain('gamma');
  });

  test('never exports decision totals of another instance when an ID changes hands within a batch', async () => {
    const { controller, database } = start({}, ['gamma']);
    const userId = database.createAuthUser({ username: 'beta-viewer', passwordHash: 'hash', role: 'read-only', authProvider: 'password', instanceScope: ['beta'] });
    const cookie = createAuthSessionCookie(database, { userId, username: 'beta-viewer', role: 'read-only', authMethod: 'password' });
    const freedId = database.getAlertInternalId('beta', 2);
    const readAll = DatabaseQueryWorker.prototype.all;
    let swapped = false;
    vi.spyOn(DatabaseQueryWorker.prototype, 'all').mockImplementation(async function (this: DatabaseQueryWorker, ...args: Parameters<typeof readAll>) {
      const rows = await readAll.apply(this, args);
      if (args[2]?.label === 'alert export rows' && !swapped) {
        swapped = true;
        database.deleteAlertByInstanceId('beta', 2);
        allowAlertIdReuse(database);
        seedAlert(database, sampleAlert({
          id: 77, uuid: 'gamma-77', decisions: [70, 71].map((id) => ({ id, type: 'ban', value: '9.9.9.9', origin: 'gamma-private' })),
        }), 'gamma');
      }
      return rows;
    } as typeof readAll);

    const data = await (await controller.fetch(request('/alerts/export?format=json&fields=id,instance,origins,active_decisions', cookie))).json();
    expect(swapped).toBe(true);
    expect(database.getAlertInternalId('gamma', 77)).toBe(freedId);
    expect(data.alerts).toEqual([{ id: 2, instance: 'Customer B', origins: [], active_decisions: 0 }]);
  });

  test.each(['/alerts?page=1&page_size=10', '/alerts/sessions?page=1&page_size=10'])('keeps a cached list of %s free of alerts another instance adds after a deletion', async (url) => {
    const { controller, database } = start({}, ['gamma']);
    const userId = database.createAuthUser({ username: 'beta-viewer', passwordHash: 'hash', role: 'read-only', authProvider: 'password', instanceScope: ['beta'] });
    const cookie = createAuthSessionCookie(database, { userId, username: 'beta-viewer', role: 'read-only', authMethod: 'password' });
    const read = async () => (await controller.fetch(request(url, cookie))).text();
    expect(await read()).toContain('beta/scan');
    // A history sync writes like this: the lists keep their cached IDs until it is done.
    database.deleteAlertByInstanceId('beta', 2);
    seedAlert(database, sampleAlert({ id: 77, uuid: 'gamma-77', scenario: 'gamma/private' }), 'gamma');
    expect(await read()).not.toContain('gamma');
  });

  test('lists only the instances a limited user may see, and never the names of the others', async () => {
    const { controller, cookies } = start();

    const config = await (await controller.fetch(request('/config', cookies['read-only']))).json() as {
      instances: Array<{ id: string }>;
      aggregate_lapi_status: { total: number };
    };
    expect(config.instances.map((instance) => instance.id)).toEqual(['alpha']);
    expect(JSON.stringify(config)).not.toContain('Customer B');
    expect(JSON.stringify(config)).not.toContain('"beta"');

    const instances = await (await controller.fetch(request('/instances', cookies['read-only']))).json() as { data: Array<{ id: string }> };
    expect(instances.data.map((instance) => instance.id)).toEqual(['alpha']);

    const adminConfig = await (await controller.fetch(request('/config', cookies.admin))).json() as { instances: Array<{ id: string }> };
    expect(adminConfig.instances.map((instance) => instance.id)).toEqual(['alpha', 'beta']);
  });

  test('scopes alert and decision lists, facets, statistics and the dashboard', async () => {
    const { controller, cookies } = start();
    const json = async (urlPath: string, role: Role = 'read-only') => {
      const response = await controller.fetch(request(urlPath, cookies[role]));
      expect(response.status).toBe(200);
      return response.json() as Promise<any>;
    };

    const alerts = await json('/alerts?page=1&page_size=50');
    expect(alerts.data.map((alert: { instance_id: string }) => alert.instance_id)).toEqual(['alpha']);
    expect(alerts.pagination.unfiltered_total).toBe(1);
    expect((await json('/alerts?page=1&page_size=50', 'admin')).data).toHaveLength(2);

    const legacyAlerts = await json('/alerts');
    expect(legacyAlerts.map((alert: { instance_id: string }) => alert.instance_id)).toEqual(['alpha']);

    const decisions = await json('/decisions?page=1&page_size=50');
    expect(decisions.data.map((decision: { value: string }) => decision.value)).toEqual(['1.2.3.4']);
    const legacyDecisions = await json('/decisions');
    expect(legacyDecisions.map((decision: { value: string }) => decision.value)).toEqual(['1.2.3.4']);

    // A search for the other customer's address finds nothing.
    expect((await json('/decisions?page=1&page_size=50&q=5.6.7.8')).data).toEqual([]);

    const scenarioFacet = await json('/alerts/facets?field=scenario');
    expect(JSON.stringify(scenarioFacet)).not.toContain('beta/scan');
    expect(JSON.stringify(scenarioFacet)).toContain('alpha/scan');
    const decisionFacet = await json('/decisions/facets?field=ip');
    expect(JSON.stringify(decisionFacet)).not.toContain('5.6.7.8');
    expect(JSON.stringify(decisionFacet)).toContain('1.2.3.4');
    for (const facetPath of ['/alerts/facets?field=instance', '/decisions/facets?field=instance']) {
      const instanceFacet = JSON.stringify(await json(facetPath));
      expect(instanceFacet, facetPath).not.toContain('beta');
      expect(instanceFacet, facetPath).not.toContain('Customer B');
    }

    expect(await json('/stats/alerts')).toHaveLength(1);
    expect(await json('/stats/decisions')).toHaveLength(1);
    expect(await json('/stats/alerts', 'admin')).toHaveLength(2);

    await vi.waitFor(async () => {
      const dashboard = await json('/dashboard/stats');
      expect(dashboard.pending).not.toBe(true);
      expect(dashboard.totals.alerts).toBe(1);
    });
    await vi.waitFor(async () => {
      const dashboard = await json('/dashboard/stats', 'admin');
      expect(dashboard.pending).not.toBe(true);
      expect(dashboard.totals.alerts).toBe(2);
    });
  });

  test('hides dismissed findings about instances the user may not see', async () => {
    const { controller, database, users, cookies } = start();
    const path = '/statistics/dismissed-findings';
    const dismiss = (body: unknown) => controller.fetch(request(path, cookies.operator, 'PUT', body));
    const inBand = { type: 'in-band-scenario', subject: '*' };
    expect((await dismiss({ ...inBand, instance: 'alpha' })).status).toBe(200);
    const hidden = await dismiss({ ...inBand, instance: 'beta' });
    expect(hidden.status).toBe(400);
    expect(await hidden.json()).toEqual(await (await dismiss({ ...inBand, instance: 'gamma' })).json());
    expect((await dismiss({ type: 'machine-spike', subject: '["beta","m-1"]' })).status).toBe(400);

    // Left over from when the account could still see it.
    const insert = database.db.prepare('INSERT INTO dismissed_findings VALUES (?, ?, ?, ?, 1, NULL)');
    insert.run(users.operator, 'beta', 'network', 'Example');
    insert.run(users.operator, 'all', 'machine-spike', '["beta","m-1"]');
    expect((await (await controller.fetch(request(path, cookies.operator))).json()).dismissed).toMatchObject([{ instance: 'alpha', ...inBand }]);
  });

  test('answers a hidden instance exactly like an unknown one', async () => {
    const { controller, clients, cookies } = start();
    const fetchAs = (urlPath: string, role: Role) => controller.fetch(request(urlPath, cookies[role]));

    // Each of these works for an administrator, so a 404 for the limited user comes from the scope.
    const hiddenPaths = [
      '/alerts?page=1&page_size=50&instance=beta',
      '/alerts/sessions?instance=beta',
      '/decisions?page=1&page_size=50&instance=beta',
      '/alerts?instance=beta',
      '/decisions?instance=beta',
      '/dashboard/stats?instance=beta',
      '/dashboard/map-layers?instance=beta',
      '/instances/beta/alerts/2',
      '/allowlists?instance=beta',
      '/allowlists/check?value=1.2.3.4&instance=beta',
    ];
    for (const urlPath of hiddenPaths) {
      expect((await fetchAs(urlPath, 'admin')).status, urlPath).toBe(200);
      const hidden = await fetchAs(urlPath, 'read-only');
      const unknown = await fetchAs(urlPath.replace(/beta/g, 'gamma'), 'read-only');
      expect(hidden.status, urlPath).toBe(404);
      expect(unknown.status, urlPath).toBe(404);
      const body = JSON.stringify(await hidden.json());
      expect(body, urlPath).not.toContain('Customer B');
      expect(body.replace(/beta/g, 'gamma'), urlPath).toBe(JSON.stringify(await unknown.json()));
    }
    expect(clients.beta.getAlertById).toHaveBeenCalledTimes(1);

    const statistics = '/statistics?from=2026-01-01&to=2026-01-02&instance=beta';
    expect(await (await fetchAs(statistics, 'read-only')).json()).toEqual(
      await (await fetchAs(statistics.replace('beta', 'gamma'), 'read-only')).json(),
    );

    expect((await fetchAs('/alerts?page=1&page_size=50&instance=alpha', 'read-only')).status).toBe(200);
  });

  test('unpaginated alert and decision lists return only the requested instance', async () => {
    const { controller, cookies } = start();
    const json = async (urlPath: string) => (await controller.fetch(request(urlPath, cookies.admin))).json() as Promise<Array<{ instance_id: string }>>;

    expect((await json('/alerts?instance=beta')).map((alert) => alert.instance_id)).toEqual(['beta']);
    expect((await json('/decisions?instance=beta')).map((decision) => decision.instance_id)).toEqual(['beta']);
    expect((await json('/decisions?instance=all')).map((decision) => decision.instance_id).sort()).toEqual(['alpha', 'beta']);
    // An unlimited user naming an unknown instance gets no rows, as from the paginated lists.
    expect(await json('/decisions?instance=gamma')).toEqual([]);
  });

  test('unpaginated lists keep decisions and alert details with their instance when alert IDs collide', async () => {
    const { controller, database, cookies } = start();
    // Both instances report an alert with upstream ID 7, each with its own decision.
    seedAlert(database, sampleAlert({
      id: 7,
      uuid: 'alpha-7',
      kind: 'crowdsec',
      source: { ip: '9.9.9.1', value: '9.9.9.1' },
      decisions: [{ id: 70, type: 'ban', value: '9.9.9.1', duration: '30m', origin: 'cscli' }],
    } as never), 'alpha');
    seedAlert(database, sampleAlert({
      id: 7,
      uuid: 'beta-7',
      kind: 'appsec',
      source: { ip: '9.9.9.2', value: '9.9.9.2' },
      decisions: [{ id: 71, type: 'ban', value: '9.9.9.2', duration: '30m', origin: 'cscli' }],
    } as never), 'beta');
    const json = async (urlPath: string, role: Role = 'admin') => (await controller.fetch(request(urlPath, cookies[role]))).json() as Promise<any[]>;

    const alerts = await json('/alerts');
    const alertDecisions = (instanceId: string) => alerts
      .find((alert) => alert.id === 7 && alert.instance_id === instanceId)?.decisions.map((decision: { value: string }) => decision.value);
    expect(alertDecisions('alpha')).toEqual(['9.9.9.1']);
    expect(alertDecisions('beta')).toEqual(['9.9.9.2']);

    // A user limited to alpha sees only alpha's decision on its alert 7.
    const limited = (await json('/alerts', 'read-only')).find((alert) => alert.id === 7);
    expect(limited.instance_id).toBe('alpha');
    expect(limited.decisions.map((decision: { value: string }) => decision.value)).toEqual(['9.9.9.1']);

    const decisions = await json('/decisions');
    const kindOf = (value: string) => decisions.find((decision) => decision.value === value)?.kind;
    expect(kindOf('9.9.9.1')).toBe('crowdsec');
    expect(kindOf('9.9.9.2')).toBe('appsec');
  });

  test('instance decision deletion handles LAPI errors like the single-instance route', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { controller, database, clients, cookies } = start();
    const lapiError = (status: number) => Object.assign(new Error(`status ${status}`), { response: { status, data: {} } });
    const remove = () => controller.fetch(request('/instances/alpha/decisions/10', cookies.operator, 'DELETE'));

    // LAPI refuses: the status reaches the client, which explains it, and the cache keeps the decision.
    clients.alpha.deleteDecision.mockRejectedValueOnce(lapiError(403));
    expect((await remove()).status).toBe(403);
    expect(database.getDecisionInternalId('alpha', 10)).not.toBeNull();

    // An expired LAPI session signs the instance's own client in again and retries.
    clients.alpha.deleteDecision.mockRejectedValueOnce(lapiError(401));
    expect((await remove()).status).toBe(200);
    expect(clients.alpha.login).toHaveBeenCalled();
    expect(clients.beta.login).not.toHaveBeenCalled();
    expect(database.getDecisionInternalId('alpha', 10)).toBeNull();

    // A decision already gone from LAPI is still removed from the cache.
    seedAlert(database, sampleAlert({
      id: 3,
      uuid: 'alpha-3',
      decisions: [{ id: 30, type: 'ban', value: '9.9.9.3', duration: '30m', origin: 'cscli' }],
    } as never), 'alpha');
    clients.alpha.deleteDecision.mockRejectedValueOnce(lapiError(404));
    expect((await controller.fetch(request('/instances/alpha/decisions/30', cookies.operator, 'DELETE'))).status).toBe(200);
    expect(database.getDecisionInternalId('alpha', 30)).toBeNull();
  });

  test('rejects a non-numeric decision ID before contacting the instance', async () => {
    const { controller, clients, cookies } = start();
    const response = await controller.fetch(request('/instances/alpha/decisions/10%20OR%201', cookies.operator, 'DELETE'));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'Invalid decision ID' });
    expect(clients.alpha.deleteDecision).not.toHaveBeenCalled();
  });

  test('keeps a stored scope a limit even when it names every configured instance', async () => {
    // As after the instances outside it were removed from the configuration.
    const { controller, database, users, cookies } = start();
    database.updateAuthUserInstanceScope(users['read-only'], ['alpha', 'beta']);
    insertNotification(database, 'n-global', {});

    const settings = await (await controller.fetch(request('/notifications/settings', cookies['read-only']))).json();
    expect(settings).toEqual({ channels: [], turned_off_types: [], rules: [] });
    const list = await (await controller.fetch(request('/notifications?page=1&page_size=50', cookies['read-only']))).json() as { data: unknown[] };
    expect(list.data).toEqual([]);
    const config = await (await controller.fetch(request('/config', cookies['read-only']))).json() as { instances: Array<{ id: string }> };
    expect(config.instances.map((instance) => instance.id)).toEqual(['alpha', 'beta']);
  });

  test('denies every instance to an account whose stored scope is malformed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { controller, database, users, cookies } = start();
    for (const stored of ['not json', '{"alpha":true}', '"alpha"', '[1]', '']) {
      database.db.prepare('UPDATE auth_users SET instance_scope_json = ? WHERE id = ?').run(stored, users['read-only']);
      const response = await controller.fetch(request('/config', cookies['read-only']));
      expect(response.status, stored).toBe(403);
      expect(((await response.json()) as { code: string }).code, stored).toBe('NO_INSTANCE_ACCESS');
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('User "read-only" has an invalid stored instance scope'));

    // Administrators see the account as limited to nothing, so they can set its access again.
    const listed = await (await controller.fetch(request('/auth/users', cookies.admin))).json() as { users: Array<{ id: number; instanceScope: unknown }> };
    expect(listed.users.find((user) => user.id === users['read-only'])?.instanceScope).toEqual([]);
  });

  test('operators delete decisions only on the instances they may see', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, clients, cookies } = start();

    const hidden = await controller.fetch(request('/instances/beta/decisions/20', cookies.operator, 'DELETE'));
    expect(hidden.status).toBe(404);
    expect(clients.beta.deleteDecision).not.toHaveBeenCalled();
    expect(database.getDecisionInternalId('beta', 20)).not.toBeNull();

    const visible = await controller.fetch(request('/instances/alpha/decisions/10', cookies.operator, 'DELETE'));
    expect(visible.status).toBe(200);
    expect(clients.alpha.deleteDecision).toHaveBeenCalledWith('10');
  });

  test('shows and marks read only the notifications about visible instances', async () => {
    const { controller, database, cookies } = start();
    insertNotification(database, 'n-alpha', { instance_id: 'alpha', instance_name: 'Customer A' });
    insertNotification(database, 'n-beta', { instance_id: 'beta', instance_name: 'Customer B' });
    insertNotification(database, 'n-both', { instance_ids: ['alpha', 'beta'] });
    insertNotification(database, 'n-alpha-list', { instance_ids: ['alpha'] });
    insertNotification(database, 'n-global', {});

    const list = await (await controller.fetch(request('/notifications?page=1&page_size=50', cookies['read-only']))).json() as {
      data: Array<{ id: string }>;
      selectable_ids: string[];
      unread_count: number;
      pagination: { total: number };
    };
    expect(list.data.map((notification) => notification.id).sort()).toEqual(['n-alpha', 'n-alpha-list']);
    expect([...list.selectable_ids].sort()).toEqual(['n-alpha', 'n-alpha-list']);
    expect(list.unread_count).toBe(2);
    expect(list.pagination.total).toBe(2);

    const adminList = await (await controller.fetch(request('/notifications?page=1&page_size=50', cookies.admin))).json() as { data: unknown[] };
    expect(adminList.data).toHaveLength(5);

    expect((await controller.fetch(request('/notifications/n-beta/read', cookies['read-only'], 'POST'))).status).toBe(404);
    const bulk = await controller.fetch(request('/notifications/bulk-read', cookies['read-only'], 'POST', { ids: ['n-alpha', 'n-beta', 'n-both'] }));
    expect(await bulk.json()).toEqual({ updated: 1 });
    const unread = await (await controller.fetch(request('/notifications?page=1&page_size=50', cookies.admin))).json() as { unread_count: number };
    expect(unread.unread_count).toBe(4);

    const settings = await (await controller.fetch(request('/notifications/settings', cookies['read-only']))).json();
    expect(settings).toEqual({ channels: [], turned_off_types: [], rules: [] });
  });

  test('refuses accounts left without any configured instance', async () => {
    const { controller, database, users, cookies } = start();
    database.updateAuthUserInstanceScope(users['read-only'], ['removed']);

    const response = await controller.fetch(request('/config', cookies['read-only']));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'No CrowdSec instance is assigned to this account', code: 'NO_INSTANCE_ACCESS' });

    // The status the client reads before anything else says why, so it can explain instead of failing.
    const status = await (await controller.fetch(request('/auth/status', cookies['read-only']))).json() as { authenticated: boolean; noInstanceAccess: boolean };
    expect(status).toMatchObject({ authenticated: true, noInstanceAccess: true });
    const operatorStatus = await (await controller.fetch(request('/auth/status', cookies.operator))).json() as { noInstanceAccess: boolean };
    expect(operatorStatus.noInstanceAccess).toBe(false);
  });

  test('administrators set, validate and clear instance scopes, effective on the next request', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, users, cookies } = start();
    const patch = (body: unknown) => controller.fetch(request(`/auth/users/${users['read-only']}`, cookies.admin, 'PATCH', body));

    expect((await patch({ instanceScope: ['gamma'] })).status).toBe(400);
    expect((await patch({ instanceScope: [] })).status).toBe(400);
    expect((await patch({ instanceScope: 'alpha' })).status).toBe(400);

    expect((await patch({ instanceScope: ['beta'] })).status).toBe(200);
    let config = await (await controller.fetch(request('/config', cookies['read-only']))).json() as { instances: Array<{ id: string }> };
    expect(config.instances.map((instance) => instance.id)).toEqual(['beta']);

    // Naming every instance stays a limit, kept in configuration order; only null removes it.
    expect((await patch({ instanceScope: ['beta', 'alpha'] })).status).toBe(200);
    const scopeOf = async () => ((await (await controller.fetch(request('/auth/users', cookies.admin))).json()) as { users: Array<{ id: number; instanceScope: unknown }> })
      .users.find((user) => user.id === users['read-only'])?.instanceScope;
    expect(await scopeOf()).toEqual(['alpha', 'beta']);
    config = await (await controller.fetch(request('/config', cookies['read-only']))).json() as { instances: Array<{ id: string }> };
    expect(config.instances.map((instance) => instance.id)).toEqual(['alpha', 'beta']);
    expect(await (await controller.fetch(request('/notifications/settings', cookies['read-only']))).json()).toEqual({ channels: [], turned_off_types: [], rules: [] });

    expect((await patch({ instanceScope: null })).status).toBe(200);
    expect(await scopeOf()).toBeNull();

    const created = await controller.fetch(request('/auth/users', cookies.admin, 'POST', {
      username: 'customer-b', password: 'Initial123', role: 'read-only', instanceScope: ['beta'],
    }));
    expect(created.status).toBe(201);
    expect(((await created.json()) as { user: { instanceScope: unknown } }).user.instanceScope).toEqual(['beta']);
  });

  test('administrators see every instance whatever scope is stored for them', async () => {
    const { controller, database, users, cookies } = start();
    database.updateAuthUserInstanceScope(users.admin, ['alpha']);

    const config = await (await controller.fetch(request('/config', cookies.admin))).json() as { instances: Array<{ id: string }> };
    expect(config.instances.map((instance) => instance.id)).toEqual(['alpha', 'beta']);
  });

  test('users limited to some instances may not change other accounts', async () => {
    const { controller, users, cookies } = start();
    const response = await controller.fetch(request(`/auth/users/${users.admin}`, cookies.operator, 'PATCH', { instanceScope: ['alpha'] }));
    expect(response.status).toBe(403);
  });

  test('a manual refresh syncs and reports only the instances the account can see', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { controller, database, clients, cookies } = start({ CROWDSEC_MANUAL_REFRESH_ENABLED: 'true' });
    const betaUser = database.createAuthUser({
      username: 'beta-reader', passwordHash: 'hash', role: 'read-only', authProvider: 'password', instanceScope: ['beta'],
    });
    const betaCookie = createAuthSessionCookie(database, { userId: betaUser, username: 'beta-reader', role: 'read-only', authMethod: 'password' });
    const refresh = (cookie: string, mode: string) => controller.fetch(request('/cache/refresh', cookie, 'POST', { mode }));
    clients.alpha.fetchAlerts.mockRejectedValue(new Error('alpha LAPI secret failure'));

    for (const mode of ['delta', 'latest']) {
      clients.alpha.fetchAlerts.mockClear();
      clients.beta.fetchAlerts.mockClear();
      const response = await refresh(betaCookie, mode);
      expect(response.status).toBe(200);
      expect(clients.beta.fetchAlerts).toHaveBeenCalled();
      expect(clients.alpha.fetchAlerts).not.toHaveBeenCalled();
    }

    // The failure of a visible instance is reported with its name; the hidden one is not contacted.
    clients.beta.fetchAlerts.mockRejectedValue(new Error('beta LAPI offline'));
    const failed = await refresh(betaCookie, 'delta');
    expect(failed.status).toBe(502);
    const { error } = await failed.json() as { error: string };
    expect(error).toContain('Customer B: ');
    expect(error).toContain('beta LAPI offline');
    expect(error).not.toContain('alpha');

    // An account that sees every instance refreshes and is told about each of them.
    clients.alpha.fetchAlerts.mockClear();
    clients.beta.fetchAlerts.mockClear();
    const admin = await refresh(cookies.admin, 'delta');
    expect(admin.status).toBe(502);
    expect(clients.alpha.fetchAlerts).toHaveBeenCalled();
    expect(clients.beta.fetchAlerts).toHaveBeenCalled();
    const adminError = (await admin.json() as { error: string }).error;
    expect(adminError).toContain('Customer A: ');
    expect(adminError).toContain('Customer B: ');
  });

  describe('a manual refresh of another instance than the primary', () => {
    function startBetaOnly() {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const app = start({ CROWDSEC_MANUAL_REFRESH_ENABLED: 'true' });
      const userId = app.database.createAuthUser({
        username: 'beta-only',
        passwordHash: 'hash',
        role: 'operator',
        authProvider: 'password',
        instanceScope: ['beta'],
      });
      const cookie = createAuthSessionCookie(app.database, { userId, username: 'beta-only', role: 'operator', authMethod: 'password' });
      return { ...app, cookie };
    }

    test.each(['delta', 'latest'])('publishes completion in %s mode even without new data', async (mode) => {
      const { controller, clients, cookie } = startBetaOnly();
      // The first refresh drops the seeded alert LAPI no longer returns; the second finds no changes.
      expect((await controller.fetch(request('/cache/refresh', cookie, 'POST', { mode }))).status).toBe(200);
      const published: Array<{ updatedAt: string; instanceIds: string[] }> = [];
      controller.subscribeCacheUpdates((updatedAt, instanceIds) => published.push({ updatedAt, instanceIds }));

      const response = await controller.fetch(request('/cache/refresh', cookie, 'POST', { mode }));
      expect(response.status).toBe(200);
      const body = await response.json() as { completed_at: string };
      expect(clients.alpha.fetchAlerts).not.toHaveBeenCalled();
      expect(clients.beta.fetchAlerts).toHaveBeenCalled();
      // The response names the revision that was published for this refresh.
      expect(published).toContainEqual({ updatedAt: body.completed_at, instanceIds: ['beta'] });
    });

    test('evaluates notification rules once the instance is refreshed', async () => {
      const { controller, database, clients, cookies, cookie } = startBetaOnly();
      const createRule = await controller.fetch(request('/notification-rules', cookies.admin, 'POST', {
        name: 'Threshold',
        type: 'alert-threshold',
        enabled: true,
        severity: 'warning',
        channel_ids: [],
        config: { window_minutes: 60, alert_threshold: 4, filters: {} },
      }));
      expect(createRule.status).toBe(201);
      const notificationCount = () => (database.db.prepare('SELECT COUNT(*) AS count FROM notifications').get() as { count: number }).count;
      expect(notificationCount()).toBe(0);

      // Beta's existing alert and two new ones, with alpha's alert four in the rule's window.
      // Each is distinct and created before the refresh starts, as LAPI would return them.
      clients.beta.fetchAlerts.mockResolvedValue([2, 3, 4].map((id) => sampleAlert({
        id,
        uuid: `beta-${id}`,
        scenario: 'beta/scan',
        created_at: new Date(Date.now() - id * 60_000).toISOString(),
        source: { ip: `5.6.7.${id}`, value: `5.6.7.${id}`, cn: 'FR', as_name: 'OVH' },
        decisions: [],
      })));
      const response = await controller.fetch(request('/cache/refresh', cookie, 'POST', { mode: 'delta' }));
      expect(response.status).toBe(200);
      expect(notificationCount()).toBe(1);
    });

    test('rejects a second refresh while the first is still running', async () => {
      const { controller, clients, cookie } = startBetaOnly();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      clients.beta.fetchAlerts.mockImplementation(async () => {
        await gate;
        return [];
      });

      const first = controller.fetch(request('/cache/refresh', cookie, 'POST', { mode: 'delta' }));
      await vi.waitFor(() => expect(clients.beta.fetchAlerts).toHaveBeenCalled());
      const second = await controller.fetch(request('/cache/refresh', cookie, 'POST', { mode: 'latest' }));
      expect(second.status).toBe(409);
      expect(await second.json()).toEqual(expect.objectContaining({ code: 'REFRESH_IN_PROGRESS' }));

      release();
      expect((await first).status).toBe(200);
      const third = await controller.fetch(request('/cache/refresh', cookie, 'POST', { mode: 'delta' }));
      expect(third.status).toBe(200);
    });
  });

  test('a failed full refresh does not show a limited account the upstream error', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { controller, clients, cookies } = start({ CROWDSEC_MANUAL_REFRESH_ENABLED: 'true' });
    clients.alpha.fetchAlerts.mockRejectedValue(new Error('alpha LAPI secret failure'));
    clients.beta.fetchAlerts.mockRejectedValue(new Error('beta LAPI secret failure'));

    const response = await controller.fetch(request('/cache/refresh', cookies['read-only'], 'POST', { mode: 'full' }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Cache refresh failed' });

    const admin = await controller.fetch(request('/cache/refresh', cookies.admin, 'POST', { mode: 'full' }));
    expect(admin.status).toBe(502);
    expect((await admin.json() as { error: string }).error).toContain('secret failure');
  });
});
