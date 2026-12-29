import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { hasOidcAutoLoginRetried, isOidcAutoLoginSuppressed, setOidcAutoLoginRetried, setOidcAutoLoginSuppressed } from '../../lib/oidcAutoLogin';
import { refreshExternalLinks, resetExternalLinksCache, useExternalLinks } from '../../lib/externalLinks';
import { SESSION_ROLE_HEADER } from '../../../../shared/session-role';
import { AUTH_SESSION_INVALIDATED_EVENT, AUTH_SESSION_ROLE_EVENT, sessionFetch } from '../../lib/sessionFetch';
import { AuthProvider, useAuth } from '../AuthContext';

function LogoutButton() {
  const { logout } = useAuth();
  return <button type="button" onClick={() => void logout()}>Log out</button>;
}

function mockAuthApi(logoutPayload: Record<string, unknown>) {
  const fetchMock = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes('/api/auth/logout')) return Response.json(logoutPayload);
    return Response.json({ authEnabled: true, authenticated: true, user: { userId: 1, username: 'admin', role: 'admin' } });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('AuthProvider logout', () => {
  const assign = vi.fn();

  beforeEach(() => {
    assign.mockReset();
    vi.stubGlobal('location', { ...window.location, assign });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  test('redirects to the identity provider when logout returns a redirect URL', async () => {
    const fetchMock = mockAuthApi({ status: 'ok', redirectUrl: 'https://idp.example.com/end-session?client_id=crowdsec' });
    render(<AuthProvider><LogoutButton /></AuthProvider>);

    await userEvent.click(screen.getByRole('button', { name: 'Log out' }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith('https://idp.example.com/end-session?client_id=crowdsec'));
    expect(fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/auth/status'))).toHaveLength(1);
    expect(isOidcAutoLoginSuppressed()).toBe(true);
  });

  test('re-enables auto-login once the user is signed in again', async () => {
    setOidcAutoLoginSuppressed(true);
    setOidcAutoLoginRetried(true);
    mockAuthApi({ status: 'ok' });
    render(<AuthProvider><LogoutButton /></AuthProvider>);

    await waitFor(() => expect(isOidcAutoLoginSuppressed()).toBe(false));
    expect(hasOidcAutoLoginRetried()).toBe(false);
  });

  test('ignores non-http redirect URLs and refreshes the local session state', async () => {
    const fetchMock = mockAuthApi({ status: 'ok', redirectUrl: 'javascript:alert(1)' });
    render(<AuthProvider><LogoutButton /></AuthProvider>);

    await userEvent.click(screen.getByRole('button', { name: 'Log out' }));

    await waitFor(() => expect(
      fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/auth/status')),
    ).toHaveLength(2));
    expect(assign).not.toHaveBeenCalled();
  });
});

describe('AuthProvider external links', () => {
  const link = {
    id: 'previous-account',
    name: 'Lookup',
    url: 'https://example.com/{{ip}}',
    description: null,
    places: ['alerts'],
    time_padding_minutes: 0,
    instance_ids: null,
    enabled: true,
    created_at: '',
    updated_at: '',
  };

  function RefreshButton() {
    const { refresh } = useAuth();
    return <button type="button" onClick={() => void refresh()}>Refresh</button>;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
    resetExternalLinksCache();
  });

  function cachedLinkIds(): string[] {
    // Pages load the links again when they open; keep that load pending to see what is cached.
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
    const { result, unmount } = renderHook(() => useExternalLinks('alerts'));
    const ids = result.current.map((candidate) => candidate.id);
    unmount();
    return ids;
  }

  async function signInWithCachedLinks(userId: number) {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => (String(input).includes('/api/external-links')
      ? Response.json({ links: [link] })
      : Response.json({ authEnabled: true, authenticated: true, user: { userId, username: `user${userId}`, role: 'admin' } }))));
    const view = render(<AuthProvider><RefreshButton /></AuthProvider>);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy());
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(() => refreshExternalLinks());
    expect(cachedLinkIds()).toEqual(['previous-account']);
    return view;
  }

  test('forgets the links when the session expires', async () => {
    await signInWithCachedLinks(1);

    act(() => { window.dispatchEvent(new Event(AUTH_SESSION_INVALIDATED_EVENT)); });

    expect(cachedLinkIds()).toEqual([]);
  });

  test('forgets the links when the role changes', async () => {
    await signInWithCachedLinks(1);
    const status = vi.fn(async () => Response.json({ authEnabled: true, authenticated: true, user: { userId: 1, username: 'user1', role: 'read-only' } }));
    vi.stubGlobal('fetch', status);

    act(() => { window.dispatchEvent(new CustomEvent(AUTH_SESSION_ROLE_EVENT, { detail: 'read-only' })); });
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(cachedLinkIds()).toEqual([]);
  });

  test('forgets the links when another account signs in', async () => {
    await signInWithCachedLinks(1);
    const status = vi.fn(async () => Response.json({ authEnabled: true, authenticated: true, user: { userId: 2, username: 'other', role: 'admin' } }));
    vi.stubGlobal('fetch', status);

    await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(cachedLinkIds()).toEqual([]);
  });
});

describe('AuthProvider session role', () => {
  /**
   * Shows the role from an effect. React can run effects some time after the DOM shows a change, so
   * a role that was rendered directly could be found before AuthProvider listens for session events.
   */
  function Role() {
    const { user } = useAuth();
    const role = user?.role ?? 'none';
    const element = useRef<HTMLDivElement>(null);
    useEffect(() => {
      if (element.current) element.current.textContent = `Role: ${role}`;
    }, [role]);
    return <div ref={element} />;
  }

  function stubStatus(respond: () => Response | Promise<Response>) {
    const fetchMock = vi.fn(async () => respond());
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  const signedInAs = (role: string) => Response.json({ authEnabled: true, authenticated: true, user: { userId: 1, username: 'user', role } });
  const announceRole = (role: string) => act(async () => {
    window.dispatchEvent(new CustomEvent(AUTH_SESSION_ROLE_EVENT, { detail: role }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('loads the sign-in again only when a response states another role', async () => {
    let role = 'admin';
    const fetchMock = stubStatus(() => signedInAs(role));
    render(<AuthProvider><Role /></AuthProvider>);
    await screen.findByText('Role: admin');

    await announceRole('admin');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    role = 'read-only';
    await announceRole('read-only');
    expect(screen.getByText('Role: read-only')).toBeInTheDocument();
    await announceRole('read-only');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('checks once for several responses and tries again after a failed check', async () => {
    let fail = false;
    const fetchMock = stubStatus(() => {
      if (fail) throw new TypeError('offline');
      return signedInAs('admin');
    });
    render(<AuthProvider><Role /></AuthProvider>);
    await screen.findByText('Role: admin');

    fail = true;
    await act(async () => {
      for (let i = 0; i < 3; i += 1) window.dispatchEvent(new CustomEvent(AUTH_SESSION_ROLE_EVENT, { detail: 'operator' }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Role: admin')).toBeInTheDocument();

    await announceRole('operator');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  describe('answers that arrive late', () => {
    const signedOut = () => Response.json({ authEnabled: true, authenticated: false, user: null });
    const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const invalidate = () => act(() => { window.dispatchEvent(new Event(AUTH_SESSION_INVALIDATED_EVENT)); });

    function Controls() {
      const { refresh } = useAuth();
      return <button type="button" onClick={() => void refresh()}>Refresh</button>;
    }

    /** Signs in as an administrator; later status checks wait for an answer in `answers`. */
    async function signInThenDelay() {
      const answers: Array<(response: Response) => void> = [];
      let first = true;
      const fetchMock = vi.fn(() => {
        if (first) {
          first = false;
          return Promise.resolve(signedInAs('admin'));
        }
        return new Promise<Response>((resolve) => { answers.push(resolve); });
      });
      vi.stubGlobal('fetch', fetchMock);
      render(<AuthProvider><Role /><Controls /></AuthProvider>);
      await screen.findByText('Role: admin');
      return { answers, fetchMock };
    }

    test('a role check does not sign an ended session in again', async () => {
      const { answers } = await signInThenDelay();
      await announceRole('read-only');
      invalidate();
      expect(screen.getByText('Role: none')).toBeInTheDocument();

      answers[0](signedInAs('read-only'));
      await flush();
      expect(screen.getByText('Role: none')).toBeInTheDocument();

      // It asks again instead, since the answer may be older than the end of the session.
      answers[1](signedOut());
      await flush();
      expect(screen.getByText('Role: none')).toBeInTheDocument();
      expect(answers).toHaveLength(2);
    });

    test('a late 401 of the previous session does not undo a new sign-in', async () => {
      const { answers } = await signInThenDelay();
      invalidate();
      await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
      invalidate();

      answers[0](signedInAs('operator'));
      await flush();
      answers[1](signedInAs('operator'));
      await flush();
      expect(screen.getByText('Role: operator')).toBeInTheDocument();
    });

    describe('from requests of a previous session', () => {
      const unauthorized = () => Response.json({ error: 'Unauthorized' }, { status: 401 });

      /** Signs in, sends two API requests, ends the session with the first one and signs in again. */
      async function signInAgainWithRequestPending() {
        let role = 'admin';
        const answers: Array<(response: Response) => void> = [];
        const fetchMock = vi.fn((input: string | URL | Request) => (String(input).includes('/api/auth/status')
          ? Promise.resolve(signedInAs(role))
          : new Promise<Response>((resolve) => { answers.push(resolve); })));
        vi.stubGlobal('fetch', fetchMock);
        render(<AuthProvider><Role /><Controls /></AuthProvider>);
        await screen.findByText('Role: admin');

        void sessionFetch('/api/config');
        void sessionFetch('/api/alerts');
        answers[0](unauthorized());
        await flush();
        expect(screen.getByText('Role: none')).toBeInTheDocument();

        role = 'operator';
        await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));
        await screen.findByText('Role: operator');
        return { answers, fetchMock };
      }

      test('a 401 does not end the new session', async () => {
        const { answers } = await signInAgainWithRequestPending();
        answers[1](unauthorized());
        await flush();
        expect(screen.getByText('Role: operator')).toBeInTheDocument();
      });

      test('an outdated role does not cause another check', async () => {
        const { answers, fetchMock } = await signInAgainWithRequestPending();
        const calls = fetchMock.mock.calls.length;
        answers[1](Response.json({}, { headers: { [SESSION_ROLE_HEADER]: 'admin' } }));
        await flush();
        expect(fetchMock).toHaveBeenCalledTimes(calls);
      });

      test('a 401 to a request of the new session still ends it', async () => {
        const { answers } = await signInAgainWithRequestPending();
        void sessionFetch('/api/config');
        answers[2](unauthorized());
        await flush();
        expect(screen.getByText('Role: none')).toBeInTheDocument();
      });
    });

    test('an earlier check does not replace the answer of a later one', async () => {
      const { answers } = await signInThenDelay();
      await announceRole('read-only');
      await userEvent.click(screen.getByRole('button', { name: 'Refresh' }));

      answers[1](signedOut());
      await flush();
      answers[0](signedInAs('read-only'));
      await flush();
      expect(screen.getByText('Role: none')).toBeInTheDocument();
      expect(answers).toHaveLength(2);
    });
  });
});
