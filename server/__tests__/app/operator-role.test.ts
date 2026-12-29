import { afterEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import {
  createAuthSessionCookie,
  createController,
  destroyTempDir,
  sampleAlert,
  sampleSimulatedAlert,
  seedAlert,
} from './harness';

type Role = 'admin' | 'operator' | 'read-only';
type Started = ReturnType<typeof createController>;

const API = 'http://localhost/crowdsec/api';
let started: Started | null = null;

afterEach(() => {
  started?.controller.stopBackgroundTasks();
  started?.database.close();
  started = null;
  destroyTempDir();
  vi.restoreAllMocks();
});

function start(env: Record<string, string> = {}, fetchResolver?: NonNullable<Parameters<typeof createController>[0]>['fetchResolver']) {
  started = createController({
    fetchResolver,
    env: { AUTH_ENABLED: 'true', ...env },
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
  });
  const { database } = started;
  // Alert 1 owns decision 10, alert 2 owns decision 20.
  seedAlert(database, sampleAlert());
  seedAlert(database, sampleSimulatedAlert());
  const cookies = {} as Record<Role, string>;
  for (const role of ['admin', 'operator', 'read-only'] as const) {
    const userId = database.createAuthUser({ username: role, passwordHash: 'hash', role, authProvider: 'password' });
    cookies[role] = createAuthSessionCookie(database, { userId, username: role, role, authMethod: 'password' });
  }
  return { ...started, cookies };
}

function request(path: string, cookie: string, method = 'GET', body?: unknown): Request {
  return new Request(`${API}${path}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function auditEntries(logSpy: MockInstance): Array<Record<string, unknown>> {
  return logSpy.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith('[audit] '))
    .map((line) => JSON.parse(line.slice('[audit] '.length)) as Record<string, unknown>);
}

describe('operator role', () => {
  test('reports refused alert deletions only to users who can delete alerts', async () => {
    const reason = 'access forbidden from this IP (172.20.0.5)';
    const { controller, lapiClient, cookies } = start({}, (url, init) => (
      /\/v1\/alerts\/\d+$/.test(url) && init?.method === 'DELETE' ? Response.json({ message: reason }, { status: 403 }) : undefined
    ));
    await lapiClient.login();
    const blocked = async (role: Role) => {
      const config = await (await controller.fetch(request('/config', cookies[role]))).json() as any;
      return config.instances[0].blocked_alert_deletions;
    };
    expect(await blocked('admin')).toBeUndefined();
    const changed: string[][] = [];
    const unsubscribe = controller.subscribeConfigChanges((instanceIds) => changed.push(instanceIds));

    expect((await controller.fetch(request('/alerts/1', cookies.admin, 'DELETE'))).status).toBe(200);

    await vi.waitFor(async () => expect(await blocked('admin')).toEqual({ queued: 1, reason, last_requested_at: expect.any(String) }));
    // Open pages learn of it without automatic refresh.
    expect(changed).toEqual([[controller.config.instances[0].id]]);
    unsubscribe();
    expect(await blocked('operator')).toBeUndefined();
    expect(await blocked('read-only')).toBeUndefined();
  });

  test('reports the permissions of each role', async () => {
    const { controller, cookies } = start();

    const permissions = async (role: Role) => (
      await (await controller.fetch(request('/config', cookies[role]))).json() as { permissions: unknown }
    ).permissions;

    expect(await permissions('admin')).toEqual({
      mode: 'admin', can_manage_enforcement: true, can_delete_decision: true, can_manage_settings: true,
    });
    expect(await permissions('operator')).toEqual({
      mode: 'operator', can_manage_enforcement: false, can_delete_decision: true, can_manage_settings: false,
    });
    expect(await permissions('read-only')).toEqual({
      mode: 'read-only', can_manage_enforcement: false, can_delete_decision: false, can_manage_settings: false,
    });
  });

  test('operators delete one decision and leave the others in place, with an audit entry', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient, cookies } = start();
    await lapiClient.login();

    const response = await controller.fetch(request('/decisions/10', cookies.operator, 'DELETE'));
    expect(response.status).toBe(200);
    expect(database.getDecisionById('10')).toBeNull();
    expect(database.getDecisionById('20')).not.toBeNull();

    expect(auditEntries(logSpy)).toContainEqual(expect.objectContaining({
      user: 'operator',
      role: 'operator',
      action: 'decision.delete',
      decision_ids: ['10'],
      instance_id: 'default',
      outcome: 'success',
    }));
  });

  test('operators delete a decision by instance', async () => {
    const { controller, database, lapiClient, cookies } = start();
    await lapiClient.login();

    const response = await controller.fetch(request('/instances/default/decisions/20', cookies.operator, 'DELETE'));
    expect(response.status).toBe(200);
    expect(database.getDecisionById('20')).toBeNull();
    expect(database.getDecisionById('10')).not.toBeNull();
  });

  test('read-only users cannot delete decisions', async () => {
    const { controller, database, cookies } = start();

    for (const path of ['/decisions/10', '/instances/default/decisions/10']) {
      const response = await controller.fetch(request(path, cookies['read-only'], 'DELETE'));
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ code: 'READ_ONLY' });
    }
    expect(database.getDecisionById('10')).not.toBeNull();
  });

  test('read-only mode also blocks operators', async () => {
    const { controller, database, cookies } = start({ PERMISSION_READ_ONLY: 'true' });

    const config = await (await controller.fetch(request('/config', cookies.operator))).json() as { permissions: unknown };
    expect(config.permissions).toMatchObject({ mode: 'read-only', can_delete_decision: false });

    const response = await controller.fetch(request('/decisions/10', cookies.operator, 'DELETE'));
    expect(response.status).toBe(403);
    expect(database.getDecisionById('10')).not.toBeNull();
  });

  test('operators cannot use the other enforcement and management actions', async () => {
    const { controller, database, cookies } = start();
    const forbidden: Array<[string, string, unknown?]> = [
      ['POST', '/decisions', { ip: '5.6.7.8', duration: '4h', type: 'ban', reason: 'manual' }],
      ['POST', '/decisions/bulk-add', { values: ['5.6.7.8'], duration: '4h', type: 'ban', reason: 'manual' }],
      ['POST', '/decisions/bulk-delete', { ids: [10, 20] }],
      ['DELETE', '/alerts/1'],
      ['DELETE', '/instances/default/alerts/1'],
      ['POST', '/alerts/bulk-delete', { ids: [1] }],
      ['POST', '/cleanup/by-ip', { ip: '1.2.3.4' }],
      ['POST', '/cache/clear'],
      ['PUT', '/config/refresh-interval', { interval: '1m' }],
      ['POST', '/notification-rules', { name: 'rule' }],
    ];

    for (const [method, path, body] of forbidden) {
      const response = await controller.fetch(request(path, cookies.operator, method, body));
      expect(response.status, `${method} ${path}`).toBe(403);
    }

    for (const [method, path, body] of [
      ['GET', '/auth/users'],
      ['POST', '/auth/users', { username: 'new', password: 'Initial123', role: 'admin' }],
      ['PUT', '/auth/settings', { oidcAdminGroups: 'operators' }],
    ] as Array<[string, string, unknown?]>) {
      const response = await controller.fetch(request(path, cookies.operator, method, body));
      expect(response.status, `${method} ${path}`).toBe(403);
    }

    expect(database.getDecisionById('10')).not.toBeNull();
    expect(database.getDecisionById('20')).not.toBeNull();
    expect(database.countAlerts()).toBe(2);
  });
});

describe('operator role management', () => {
  test('administrators create operators and change roles to and from operator', async () => {
    const { controller, database, cookies } = start();

    const created = await controller.fetch(request('/auth/users', cookies.admin, 'POST', {
      username: 'oncall',
      password: 'Initial123',
      role: 'operator',
    }));
    expect(created.status).toBe(201);
    const { user } = await created.json() as { user: { id: number; role: string } };
    expect(user.role).toBe('operator');

    const promoted = await controller.fetch(request(`/auth/users/${user.id}`, cookies.admin, 'PATCH', { role: 'admin' }));
    expect(promoted.status).toBe(200);
    expect(database.getAuthUserById(user.id)?.role).toBe('admin');

    const demoted = await controller.fetch(request(`/auth/users/${user.id}`, cookies.admin, 'PATCH', { role: 'operator' }));
    expect(demoted.status).toBe(200);
    expect(database.getAuthUserById(user.id)?.role).toBe('operator');
  });

  test('a role change takes effect on the next request', async () => {
    const { controller, database, cookies } = start();
    const operatorId = database.getAuthUserByUsername('operator')!.id;

    expect((await (await controller.fetch(request('/config', cookies.operator))).json() as { permissions: { mode: string } }).permissions.mode).toBe('operator');
    database.updateAuthUserRole(operatorId, 'read-only');
    expect((await controller.fetch(request('/decisions/10', cookies.operator, 'DELETE'))).status).toBe(403);
  });

  test('two administrators demoting each other to operator keep one administrator', async () => {
    const { controller, database, cookies } = start();
    const adminId = database.getAuthUserByUsername('admin')!.id;
    const otherId = database.createAuthUser({ username: 'other-admin', passwordHash: 'hash', role: 'admin', authProvider: 'password' });
    const other = createAuthSessionCookie(database, { userId: otherId, username: 'other-admin', role: 'admin', authMethod: 'password' });

    const [first, second] = await Promise.all([
      controller.fetch(request(`/auth/users/${otherId}`, cookies.admin, 'PATCH', { role: 'operator' })),
      controller.fetch(request(`/auth/users/${adminId}`, other, 'PATCH', { role: 'operator' })),
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 400]);
    expect(database.countActiveAdmins()).toBe(1);
  });

  test('demoting the only administrator who can still sign in to operator is refused', async () => {
    const { controller, database, cookies } = start();
    const keeperId = database.createAuthUser({ username: 'keeper', passwordHash: 'hash', role: 'admin', authProvider: 'password' });
    database.createWebAuthnCredential({
      userId: keeperId, credentialId: 'keeper-key', publicKey: 'public-key', signCount: 0, transports: null, name: null,
    });
    database.setMeta('auth_disable_password_login', 'true');

    // The acting administrator has no passkey, so "keeper" is the only administrator who can still sign in.
    const response = await controller.fetch(request(`/auth/users/${keeperId}`, cookies.admin, 'PATCH', { role: 'operator' }));
    expect(response.status).toBe(400);
    expect(database.getAuthUserById(keeperId)?.role).toBe('admin');
  });

  test('rejects unknown roles', async () => {
    const { controller, cookies } = start();
    const response = await controller.fetch(request('/auth/users', cookies.admin, 'POST', {
      username: 'someone',
      password: 'Initial123',
      role: 'superuser',
    }));
    expect(response.status).toBe(400);
  });
});
