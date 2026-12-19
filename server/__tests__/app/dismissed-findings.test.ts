import { afterEach, describe, expect, test, vi } from 'vitest';
import type { DismissedFinding } from '../../../shared/statistics';
import { createAuthSessionCookie, createController } from './harness';

const root = 'http://localhost/crowdsec/api/statistics/dismissed-findings';
type Controller = ReturnType<typeof createController>['controller'];

const put = (controller: Controller, body: unknown, cookie = '') => controller.fetch(new Request(root, {
  method: 'PUT', headers: { 'Content-Type': 'application/json', ...(cookie ? { cookie } : {}) }, body: typeof body === 'string' ? body : JSON.stringify(body),
}));
const remove = (controller: Controller, values: Record<string, string>, cookie = '') => controller.fetch(new Request(`${root}?${new URLSearchParams(values)}`, { method: 'DELETE', headers: cookie ? { cookie } : {} }));
const list = async (controller: Controller, cookie = '') => {
  const response = await controller.fetch(new Request(root, { headers: cookie ? { cookie } : {} }));
  expect(response.status).toBe(200);
  return (await response.json() as { dismissed: DismissedFinding[] }).dismissed;
};
const scenario = { type: 'unremediated-scenario', subject: 'crowdsecurity/http-technology-probing' };

afterEach(() => { vi.useRealTimers(); });

describe('dismissed findings', () => {
  test('are kept per user and can be changed by read-only accounts', async () => {
    const { controller } = createController({ env: { AUTH_ENABLED: 'true' } });
    const account = (username: string, role: 'admin' | 'read-only') => {
      const userId = controller.database.createAuthUser({ username, passwordHash: 'hash', role, authProvider: 'password' });
      return createAuthSessionCookie(controller.database, { userId, username, role, authMethod: 'password' });
    };
    const admin = account('admin', 'admin');
    const viewer = account('viewer', 'read-only');

    expect((await controller.fetch(new Request(root))).status).toBe(401);
    expect((await put(controller, scenario)).status).toBe(401);
    expect((await remove(controller, scenario)).status).toBe(401);

    const saved = await put(controller, scenario, viewer);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({ instance: 'all', ...scenario, expiresAt: null });
    expect(await list(controller, viewer)).toMatchObject([{ instance: 'all', ...scenario, expiresAt: null }]);
    expect(await list(controller, admin)).toEqual([]);

    expect((await remove(controller, scenario, admin)).status).toBe(200);
    expect(await list(controller, viewer)).toHaveLength(1);
    expect((await remove(controller, scenario, viewer)).status).toBe(200);
    expect(await list(controller, viewer)).toEqual([]);
  });

  test('work without dashboard authentication, and a new choice replaces the previous one', async () => {
    const { controller } = createController();
    expect((await put(controller, scenario)).status).toBe(200);
    expect((await put(controller, { ...scenario, days: 30 })).status).toBe(200);
    const [entry, ...others] = await list(controller);
    expect(others).toEqual([]);
    expect(Date.parse(entry.expiresAt!) - Date.parse(entry.dismissedAt)).toBe(30 * 86_400_000);
  });

  test('come back when their time is over', async () => {
    const { controller } = createController();
    await put(controller, { type: 'returned-ips', days: 30 });
    expect(await list(controller)).toHaveLength(1);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 30 * 86_400_000 + 1000 });
    expect(await list(controller)).toEqual([]);
    // The next change removes what has expired.
    await put(controller, scenario);
    expect(controller.database.db.query('SELECT type FROM dismissed_findings').all()).toEqual([{ type: scenario.type }]);
  });

  test.each([
    ['malformed JSON', '{'],
    ['a body that is not an object', []],
    ['an unknown type', { type: 'other', subject: 'a' }],
    ['an unknown instance', { ...scenario, instance: 'missing' }],
    ['a missing subject', { type: 'unremediated-scenario' }],
    ['an overlong subject', { ...scenario, subject: 'a'.repeat(1025) }],
    ['a subject where none applies', { type: 'bot-rejected', subject: 'a' }],
    ['a group where none is offered', { ...scenario, subject: '*' }],
    ['a machine of an unknown instance', { type: 'machine-spike', subject: '["missing","m-1"]' }],
    ['a fraction of a day', { ...scenario, days: 1.5 }],
    ['too many days', { ...scenario, days: 366 }],
    ['hiding a quiet machine for good', { type: 'quiet-machine', subject: '["default","m-1"]' }],
  ])('rejects %s', async (_name, body) => {
    const { controller } = createController();
    expect((await put(controller, body)).status).toBe(400);
    expect(await list(controller)).toEqual([]);
  });

  test('accepts machine keys, the in-band group and no more than the limit', async () => {
    const { controller, database } = createController();
    expect((await put(controller, { type: 'quiet-machine', subject: '["default","m-1"]', days: 30 })).status).toBe(200);
    expect((await put(controller, { type: 'in-band-scenario', subject: '*' })).status).toBe(200);
    expect(await list(controller)).toHaveLength(2);
    expect((await remove(controller, { type: 'other' })).status).toBe(400);
    const insert = database.db.prepare("INSERT INTO dismissed_findings VALUES (0, 'all', 'network', ?, 1, NULL)");
    for (let index = 0; index < 498; index += 1) insert.run(`AS ${index}`);
    expect((await put(controller, scenario)).status).toBe(409);
    // Changing an existing entry still works.
    expect((await put(controller, { type: 'network', subject: 'AS 1', days: 30 })).status).toBe(200);
  });
});
