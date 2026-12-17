import { render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import App from '../App';
import { updateLanguagePreference } from '../lib/api';

vi.mock('../contexts/RefreshContext', () => ({
  RefreshProvider: ({ children }: { children: ReactNode }) => children,
}));

vi.mock('../contexts/useRefresh', () => ({
  useRefresh: () => ({
    isSyncing: false,
  }),
}));

vi.mock('../pages/Dashboard', () => ({
  Dashboard: () => <div>Dashboard Page</div>,
}));

const alertsOpened = vi.hoisted(() => vi.fn());
vi.mock('../pages/Alerts', async () => {
  const { useEffect } = await import('react');
  return {
    Alerts: () => {
      useEffect(() => { alertsOpened(); }, []);
      return <div>Alerts Page</div>;
    },
  };
});

vi.mock('../pages/Decisions', () => ({
  Decisions: () => <div>Decisions Page</div>,
}));

vi.mock('../pages/Notifications', () => ({
  Notifications: () => <div>Notifications Page</div>,
}));

vi.mock('../pages/Settings', () => ({
  Settings: () => <div>Settings Page</div>,
}));

vi.mock('../pages/Login', () => ({
  Login: () => <div>Login Page</div>,
}));

describe('App lazy routes', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn().mockImplementation(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ update_available: false })));
    window.history.pushState({}, '', '/');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('renders the lazy dashboard route', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getByText('Dashboard Page')).toBeInTheDocument());
  });

  test('renders the lazy alerts route', async () => {
    window.history.pushState({}, '', '/alerts');
    render(<App />);
    await waitFor(() => expect(screen.getByText('Alerts Page')).toBeInTheDocument());
  });

  test('renders the lazy notifications route', async () => {
    window.history.pushState({}, '', '/notifications');
    render(<App />);
    await waitFor(() => expect(screen.getByText('Notifications Page')).toBeInTheDocument());
  });

  test('renders the lazy settings route', async () => {
    window.history.pushState({}, '', '/settings');
    render(<App />);
    await waitFor(() => expect(screen.getByText('Settings Page')).toBeInTheDocument());
  });

  test('preserves a protected deep link through the login redirect under a base path', async () => {
    window.__BASE_PATH__ = '/crowdsec';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ authEnabled: true, authenticated: false, setupRequired: false })));
    window.history.replaceState({}, '', '/crowdsec/alerts?id=70&instance=west#events');
    try {
      render(<App />);
      await screen.findByText('Login Page');
      expect(window.location.pathname).toBe('/crowdsec/login');
      expect(new URLSearchParams(window.location.search).get('returnTo')).toBe('/alerts?id=70&instance=west#events');
    } finally {
      delete window.__BASE_PATH__;
    }
  });

  test.each(['/alerts?id=70&instance=west', '//evil.example/alerts', '/login'])('handles a login return destination %s after authentication', async (returnTo) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ authEnabled: true, authenticated: true, setupRequired: false, user: { userId: 1, username: 'admin', role: 'admin' } })));
    window.history.replaceState({}, '', `/login?${new URLSearchParams({ returnTo })}`);
    render(<App />);
    const valid = returnTo.startsWith('/alerts');
    await screen.findByText(valid ? 'Alerts Page' : 'Dashboard Page');
    expect(window.location.pathname + window.location.search).toBe(valid ? returnTo : '/');
  });

  test.each([
    [false, 'Login Page', true],
    [true, 'Dashboard Page', false],
  ])('uses the system theme only while signed out (authenticated: %s)', async (authenticated, page, dark) => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      authEnabled: true, authenticated, setupRequired: false, user: authenticated ? { userId: 1, username: 'admin', role: 'admin' } : null,
    })));
    localStorage.setItem('theme', 'light');
    try {
      render(<App />);
      await screen.findByText(page);
      await waitFor(() => expect(document.documentElement.classList.contains('dark')).toBe(dark));
      expect(localStorage.getItem('theme')).toBe('light');
    } finally {
      localStorage.removeItem('theme');
      document.documentElement.classList.remove('dark');
    }
  });

  test('redirects authenticated users away from setup', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/api/auth/status')) {
          return Response.json({
            authEnabled: true,
            setupRequired: false,
            authenticated: true,
            user: { userId: 1, username: 'admin', role: 'admin' },
            oidcEnabled: false,
            passkeysEnabled: false,
          });
        }
        return Response.json({ update_available: false });
      }),
    );
    window.history.pushState({}, '', '/setup');

    render(<App />);

    await waitFor(() => expect(screen.getByText('Dashboard Page')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/');
  });

  test('loads the open page again when the role changes, and stays on it', async () => {
    let role = 'admin';
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => (String(input).includes('/api/auth/status')
      ? Response.json({ authEnabled: true, setupRequired: false, authenticated: true, user: { userId: 1, username: 'user', role } })
      : Response.json({ update_available: false }, { headers: { 'X-Session-Role': role } }))));
    window.history.pushState({}, '', '/alerts?q=ssh');
    render(<App />);
    await screen.findByText('Alerts Page');
    alertsOpened.mockClear();

    await updateLanguagePreference('en');
    expect(alertsOpened).not.toHaveBeenCalled();

    role = 'read-only';
    await updateLanguagePreference('en');
    await waitFor(() => expect(alertsOpened).toHaveBeenCalledTimes(1));
    expect(window.location.pathname + window.location.search).toBe('/alerts?q=ssh');
  });

  test('redirects to login when an authenticated API request returns 401', async () => {
    let sessionInvalidated = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/api/auth/status')) {
          return Response.json({
            authEnabled: true,
            setupRequired: false,
            authenticated: true,
            user: { userId: 1, username: 'admin', role: 'admin' },
            authMethod: 'password',
            oidcEnabled: false,
            passwordLoginDisabled: false,
            passkeysEnabled: false,
            hasPassword: true,
            totpEnabled: false,
          });
        }
        if (sessionInvalidated) {
          return Response.json({ error: 'Unauthorized' }, { status: 401 });
        }
        return Response.json({ update_available: false });
      }),
    );

    render(<App />);
    await waitFor(() => expect(screen.getByText('Dashboard Page')).toBeInTheDocument());

    sessionInvalidated = true;
    await expect(updateLanguagePreference('en')).rejects.toThrow('Unauthorized');

    await waitFor(() => expect(screen.getByText('Login Page')).toBeInTheDocument());
    expect(window.location.pathname).toBe('/login');
  });
});
