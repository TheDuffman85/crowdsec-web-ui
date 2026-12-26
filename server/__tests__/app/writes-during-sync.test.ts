import { expect, test, vi } from 'vitest';
import { createController, destroyTempDir, sampleAlert } from './harness';

const API = 'http://localhost/crowdsec/api';

test('users can sign in and save settings while a refresh waits for LAPI', async () => {
  // The refresh only covers the current hour, so a fixed time keeps the alert out of the previous one.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-03-28T12:30:00.000Z'));
  const alert = sampleAlert({ id: 700, uuid: 'alert-700', created_at: '2026-03-28T12:29:59.000Z' });
  let holdLapi = false;
  let releaseLapi!: () => void;
  const lapiReleased = new Promise<void>((resolve) => { releaseLapi = resolve; });
  let refreshReachedLapi!: () => void;
  const refreshAtLapi = new Promise<void>((resolve) => { refreshReachedLapi = resolve; });
  const { controller, database } = createController({
    env: { AUTH_ENABLED: 'true' },
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    fetchResolver: (url) => {
      if (!url.includes('/v1/alerts?') || !holdLapi) return undefined;
      refreshReachedLapi();
      return lapiReleased.then(() => Response.json([alert]));
    },
  });
  let cookie = '';
  const send = async (method: string, path: string, body: unknown) => controller.fetch(new Request(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', cookie },
    body: JSON.stringify(body),
  }));

  try {
    const setup = await send('POST', '/auth/setup', { username: 'admin', password: 'Secret123' });
    cookie = (setup.headers.get('set-cookie') || '').split(';')[0];

    holdLapi = true;
    const refresh = send('POST', '/cache/refresh', { mode: 'latest' });
    await refreshAtLapi;

    const requests: Array<[string, string, unknown]> = [
      ['POST', '/auth/login', { username: 'admin', password: 'Secret123' }],
      ['PUT', '/config/theme', { theme: 'dark' }],
      ['POST', '/notification-channels', { name: 'ntfy', type: 'ntfy', enabled: true, config: { topic: 'test' } }],
      ['PUT', '/branding', { appName: 'My CrowdSec' }],
      ['PUT', '/telegram/settings', { enabled: false }],
      ['DELETE', '/mqtt/settings', undefined],
    ];
    const outcomes: string[] = [];
    for (const [method, path, body] of requests) {
      const outcome = await Promise.race([
        send(method, path, body).then((response) => (response.ok ? 'saved' : `failed with ${response.status}`)),
        new Promise<string>((resolve) => { setTimeout(() => resolve('still waiting'), 1_500); }),
      ]);
      outcomes.push(`${path}: ${outcome}`);
    }
    expect(outcomes).toEqual(requests.map(([, path]) => `${path}: saved`));

    releaseLapi();
    expect((await refresh).status).toBe(200);
    const alerts = await controller.fetch(new Request(`${API}/alerts?page=1`, { headers: { cookie } }));
    expect((await alerts.json() as { data: Array<{ id: number }> }).data.map((item) => item.id)).toEqual([700]);
  } finally {
    vi.useRealTimers();
    releaseLapi();
    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  }
});
