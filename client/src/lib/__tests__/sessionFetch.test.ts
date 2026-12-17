import { afterEach, describe, expect, test, vi } from 'vitest';
import { SESSION_ROLE_HEADER } from '../../../../shared/session-role';
import { AUTH_SESSION_INVALIDATED_EVENT, AUTH_SESSION_ROLE_EVENT, sessionFetch } from '../sessionFetch';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('sessionFetch', () => {
  test('announces an unauthorized protected request', async () => {
    const listener = vi.fn();
    window.addEventListener(AUTH_SESSION_INVALIDATED_EVENT, listener);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Unauthorized' }, { status: 401 })));

    await sessionFetch('/api/config');

    expect(listener).toHaveBeenCalledOnce();
    window.removeEventListener(AUTH_SESSION_INVALIDATED_EVENT, listener);
  });

  test('announces the session role of successful and denied responses', async () => {
    const roles: string[] = [];
    const listener = (event: Event) => roles.push((event as CustomEvent<string>).detail);
    window.addEventListener(AUTH_SESSION_ROLE_EVENT, listener);
    const respond = (status: number, role?: string) => vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, {
      status,
      headers: role ? { [SESSION_ROLE_HEADER]: role } : {},
    })));

    respond(200, 'admin');
    await sessionFetch('/api/config');
    respond(403, 'read-only');
    await sessionFetch('/api/auth/users');
    respond(200);
    await sessionFetch('/api/config');

    expect(roles).toEqual(['admin', 'read-only']);
    window.removeEventListener(AUTH_SESSION_ROLE_EVENT, listener);
  });

  test('does not invalidate the session for an expected credential error', async () => {
    const listener = vi.fn();
    window.addEventListener(AUTH_SESSION_INVALIDATED_EVENT, listener);
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(
      { error: 'Current password is incorrect' },
      { status: 401 },
    )));

    await sessionFetch('/api/auth/change-password', { method: 'POST' }, {
      ignoredUnauthorizedErrors: ['Current password is incorrect'],
    });

    expect(listener).not.toHaveBeenCalled();
    window.removeEventListener(AUTH_SESSION_INVALIDATED_EVENT, listener);
  });
});
