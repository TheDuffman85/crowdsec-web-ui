import { afterEach, describe, expect, test, vi } from 'vitest';
import { createAuthSessionCookie, createController, destroyTempDir } from '../app/harness';

const KEY = 'cti-test-key';
const REPORT = {
  ip: '8.8.8.8', reputation: 'malicious', background_noise_score: 8, reverse_dns: 'host.example.com',
  behaviors: [{ name: 'ssh:bruteforce', label: 'SSH Bruteforce', description: 'Brute force' }, { name: 'http:scan' }, null],
  classifications: { false_positives: [], classifications: [{ name: 'proxy:vpn', label: 'VPN', description: '' }] },
  history: { first_seen: '2022-05-28T16:00:00+00:00', last_seen: 'never' },
  scores: { overall: { total: 4 } }, cves: ['CVE-2024-1234', 7],
};
let started: ReturnType<typeof createController>;

afterEach(() => {
  vi.useRealTimers();
  started.controller.stopBackgroundTasks();
  started.database.close();
  destroyTempDir();
  vi.restoreAllMocks();
});

function start(env: Record<string, string> = {}) {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const cti = vi.fn(async (url: string, _init?: RequestInit): Promise<Response> =>
    Response.json(url.endsWith('/info') ? { plan: 'COMMUNITY' } : REPORT));
  const options = { env, notificationFetchResolver: cti, initialCacheState: {
    isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString(),
  } };
  started = createController(options);
  const { database } = started;
  function restart() {
    started.controller.stopBackgroundTasks();
    started = createController({ ...options, database });
  }
  async function api(path: string, method = 'GET', body?: unknown, cookie = '') {
    const response = await started.controller.fetch(new Request(`http://localhost/crowdsec/api/${path}`, {
      method, headers: { cookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() as Record<string, any> };
  }
  const save = (body: unknown) => api('cti/settings', 'PUT', body);
  const lookup = async (ip: string) => (await api(`cti?ip=${encodeURIComponent(ip)}`)).body;
  const lookups = () => cti.mock.calls.map(([url]) => url).filter((url) => url.includes('/smoke/'));
  return { api, save, lookup, lookups, cti, database, restart };
}

describe('CrowdSec CTI key', () => {
  test('is verified, stored encrypted, kept across restarts and never returned', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { save, api, cti, database, lookup, restart } = start();
    expect(await lookup('8.8.8.8')).toEqual({ status: 'off' });
    const saved = await save({ apiKey: ` ${KEY} ` });
    expect(saved).toEqual({ status: 200, body: { settings: { enabled: true, cacheMinutes: 60 }, keyConfigured: true, plan: 'COMMUNITY', managed: {} } });
    expect(cti).toHaveBeenCalledWith('https://cti.api.crowdsec.net/v2/info', expect.objectContaining({
      redirect: 'error', headers: expect.objectContaining({ 'x-api-key': KEY }),
    }));
    expect(database.getMeta('cti_settings')?.value).toMatch(/^enc:v1:/);
    expect(JSON.stringify(log.mock.calls)).toContain('cti.settings-update');
    expect(JSON.stringify(log.mock.calls)).not.toContain(KEY);
    restart();
    expect((await api('cti/settings')).body).toMatchObject({ keyConfigured: true, plan: 'COMMUNITY' });
    expect((await save({ enabled: false })).body.settings.enabled).toBe(false);
    expect(await lookup('8.8.8.8')).toEqual({ status: 'off' });
    expect((await save({ apiKey: '' })).body).toMatchObject({ keyConfigured: false, plan: null });
  });

  test('replaces the stored key only when CrowdSec accepts the new one', async () => {
    const { save, api, cti, lookup } = start();
    await save({ apiKey: KEY });
    for (const body of [null, [], { enabled: 'yes' }, { apiKey: 1 }, { apiKey: 'two words' }]) expect((await save(body)).status).toBe(400);
    expect(cti).toHaveBeenCalledTimes(1);
    cti.mockResolvedValueOnce(Response.json({ message: 'Forbidden' }, { status: 403 }));
    expect(await save({ apiKey: 'other' })).toEqual({ status: 400, body: { error: 'CrowdSec rejected the CTI API key' } });
    cti.mockRejectedValueOnce(new Error(`failed with other`));
    expect((await save({ apiKey: 'other' })).status).toBe(502);
    expect((await api('cti/settings')).body.plan).toBe('COMMUNITY');
    await lookup('8.8.8.8');
    expect(cti.mock.calls.at(-1)?.[1]?.headers).toMatchObject({ 'x-api-key': KEY });
    // A key over its quota is accepted.
    cti.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await save({ apiKey: 'other' })).body).toMatchObject({ keyConfigured: true, plan: null });
  });

  test('is locked when the configuration sets it, while the switch still works', async () => {
    const { api, save, database, lookup } = start({ CONFIG_CTI_API_KEY: KEY });
    const settings = await api('cti/settings');
    expect(settings.body).toMatchObject({ keyConfigured: true, managed: { apiKey: { path: 'cti.apiKey' } } });
    expect(JSON.stringify(settings)).not.toContain(KEY);
    expect((await save({ apiKey: 'other' })).status).toBe(409);
    expect((await lookup('8.8.8.8')).status).toBe('found');
    expect((await save({ enabled: false })).body.settings.enabled).toBe(false);
    expect(database.getMeta('cti_settings')?.value).not.toContain(KEY);
  });
});

describe('CrowdSec CTI lookup', () => {
  test('returns what the page shows and asks once an hour per address', async () => {
    const { save, lookup, lookups } = start();
    await save({ apiKey: KEY });
    const [first, second] = await Promise.all([lookup('8.8.8.8'), lookup('8.8.8.8')]);
    expect(first).toEqual({ status: 'found', fetched_at: expect.any(String), report: {
      reputation: 'malicious', score: 4, background_noise: 8, reverse_dns: 'host.example.com',
      behaviors: [{ label: 'SSH Bruteforce', description: 'Brute force' }, { label: 'http:scan', description: '' }],
      classifications: [{ label: 'VPN', description: '' }], false_positives: [], cves: ['CVE-2024-1234'],
      first_seen: '2022-05-28T16:00:00.000Z', last_seen: null,
    } });
    expect(second).toEqual(first);
    expect(lookups()).toEqual(['https://cti.api.crowdsec.net/v2/smoke/8.8.8.8']);
    await lookup('2001:4860:4860::8888');
    await lookup('2001:4860:4860:0:0:0:0:8888');
    expect(lookups()).toHaveLength(2);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 59 * 60_000 });
    await lookup('8.8.8.8');
    expect(lookups()).toHaveLength(2);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    await lookup('8.8.8.8');
    expect(lookups()).toHaveLength(3);
  });

  test('reuses results for the time in the settings, including those already there', async () => {
    const { save, lookup, lookups, api, restart } = start();
    await save({ apiKey: KEY });
    await lookup('8.8.8.8');
    for (const cacheMinutes of [0, -5, 1.5, 10_081, '60', null]) expect((await save({ cacheMinutes })).status, String(cacheMinutes)).toBe(400);
    expect((await save({ cacheMinutes: 1440 })).body).toMatchObject({ settings: { enabled: true, cacheMinutes: 1440 }, keyConfigured: true });
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 23 * 60 * 60_000 });
    await lookup('8.8.8.8');
    expect(lookups()).toHaveLength(1);
    await save({ cacheMinutes: 5 });
    await lookup('8.8.8.8');
    expect(lookups()).toHaveLength(2);
    restart();
    expect((await api('cti/settings')).body.settings.cacheMinutes).toBe(5);
  });

  test('never sends private or invalid addresses', async () => {
    const { save, lookup, lookups, api } = start();
    await save({ apiKey: KEY });
    for (const ip of ['10.0.0.1', '192.168.1.1', '127.0.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1',
      '192.0.2.1', '198.51.100.7', '203.0.113.42', '192.0.0.8', '::ffff:192.0.2.1', '2001:db8::1', '3fff::1', '100::1', 'fec0::1', '2001::1']) {
      expect(await lookup(ip), ip).toEqual({ status: 'not_public' });
    }
    for (const ip of ['', '8.8.8.0/24', 'example.com', 'fe80::1%eth0']) {
      expect((await api(`cti?ip=${encodeURIComponent(ip)}`)).status, ip).toBe(400);
    }
    expect(lookups()).toEqual([]);
  });

  test('remembers unknown addresses, but not failures', async () => {
    const { save, lookup, lookups, cti } = start();
    await save({ apiKey: KEY });
    cti.mockResolvedValueOnce(new Response(null, { status: 404 }));
    expect((await lookup('9.9.9.9')).status).toBe('not_found');
    expect((await lookup('9.9.9.9')).status).toBe('not_found');
    expect(lookups()).toHaveLength(1);
    cti.mockResolvedValueOnce(new Response(null, { status: 500 }));
    expect(await lookup('8.8.8.8')).toEqual({ status: 'failed' });
    cti.mockResolvedValueOnce(Response.json({ message: 'odd' }));
    expect(await lookup('8.8.8.8')).toEqual({ status: 'failed' });
    cti.mockRejectedValueOnce(new Error('offline'));
    expect(await lookup('8.8.8.8')).toEqual({ status: 'failed' });
    expect((await lookup('8.8.8.8')).status).toBe('found');
  });

  test('pauses after a limit and stops after a rejected key', async () => {
    const { save, lookup, lookups, cti } = start();
    await save({ apiKey: KEY });
    await lookup('8.8.8.8');
    cti.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect(await lookup('9.9.9.9')).toEqual({ status: 'limited' });
    expect(await lookup('1.1.1.1')).toEqual({ status: 'limited' });
    expect((await lookup('8.8.8.8')).status).toBe('found');
    expect(lookups()).toHaveLength(2);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 });
    cti.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect(await lookup('9.9.9.9')).toEqual({ status: 'rejected' });
    expect(await lookup('1.1.1.1')).toEqual({ status: 'rejected' });
    expect(lookups()).toHaveLength(3);
    await save({ apiKey: 'other' });
    expect((await lookup('9.9.9.9')).status).toBe('found');
  });

  test('keeps the pause when checking the key hits the limit, and when the switch is used', async () => {
    const { save, lookup, lookups, cti } = start();
    cti.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await save({ apiKey: KEY })).body.keyConfigured).toBe(true);
    expect(await lookup('8.8.8.8')).toEqual({ status: 'limited' });
    await save({ enabled: false });
    await save({ enabled: true });
    expect(await lookup('8.8.8.8')).toEqual({ status: 'limited' });
    expect(lookups()).toEqual([]);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 6 * 60_000 });
    expect((await lookup('8.8.8.8')).status).toBe('found');
  });

  test('is not available while the IP Inspector is disabled', async () => {
    const { api, cti } = start({ CONFIG_CTI_API_KEY: KEY, CONFIG_UI_IP_INSPECTOR_ENABLED: 'false' });
    expect(await api('cti?ip=8.8.8.8')).toMatchObject({ status: 403, body: { code: 'IP_INSPECTOR_DISABLED' } });
    expect(cti).not.toHaveBeenCalled();
  });
});

describe('CrowdSec CTI access and hint', () => {
  test('lets every role look up, but only administrators see the hint and the settings', async () => {
    const { api, database, save } = start({ AUTH_ENABLED: 'true' });
    for (const path of ['cti?ip=8.8.8.8', 'cti/hint', 'cti/settings']) expect((await api(path)).status).toBe(401);
    const cookieFor = (username: string, role: 'admin' | 'operator' | 'read-only') => {
      const userId = database.createAuthUser({ username, passwordHash: 'hash', role, authProvider: 'password' });
      return createAuthSessionCookie(database, { userId, username, role, authMethod: 'password' });
    };
    const [ann, bob] = [cookieFor('ann', 'admin'), cookieFor('bob', 'admin')];
    const others = [cookieFor('op', 'operator'), cookieFor('ro', 'read-only')];
    for (const cookie of others) {
      expect((await api('cti?ip=8.8.8.8', 'GET', undefined, cookie)).body).toEqual({ status: 'off' });
      expect((await api('cti/hint', 'GET', undefined, cookie)).body).toEqual({ visible: false });
      expect((await api('cti/hint', 'DELETE', undefined, cookie)).status).toBe(403);
      expect((await api('cti/settings', 'GET', undefined, cookie)).status).toBe(403);
      expect((await api('cti/settings', 'PUT', { apiKey: KEY }, cookie)).status).toBe(403);
    }
    expect((await save({ apiKey: KEY })).status).toBe(401);
    expect((await api('cti/hint', 'GET', undefined, ann)).body).toEqual({ visible: true });
    expect((await api('cti/hint', 'DELETE', undefined, ann)).body).toEqual({ visible: false });
    expect((await api('cti/hint', 'GET', undefined, ann)).body).toEqual({ visible: false });
    expect((await api('cti/hint', 'GET', undefined, bob)).body).toEqual({ visible: true });
  });

  test('hides the hint once there is a key, and for good after it was dismissed without sign-in', async () => {
    const { api, save, restart } = start();
    const visible = async () => (await api('cti/hint')).body.visible;
    expect(await visible()).toBe(true);
    await save({ apiKey: KEY });
    expect(await visible()).toBe(false);
    await save({ apiKey: '' });
    expect(await visible()).toBe(true);
    await api('cti/hint', 'DELETE');
    restart();
    expect(await visible()).toBe(false);
  });
});
