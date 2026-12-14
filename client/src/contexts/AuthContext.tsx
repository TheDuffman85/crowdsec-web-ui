import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { apiUrl } from '../lib/basePath';
import { setOidcAutoLoginRetried, setOidcAutoLoginSuppressed } from '../lib/oidcAutoLogin';
import { AUTH_SESSION_INVALIDATED_EVENT } from '../lib/sessionFetch';
import { resetExternalLinksCache } from '../lib/externalLinks';

export type AuthRole = 'admin' | 'operator' | 'read-only';

export interface AuthUser {
  userId: number;
  username: string;
  role: AuthRole;
}

export interface AuthStatus {
  authEnabled: boolean;
  setupRequired: boolean;
  authenticated: boolean;
  user: AuthUser | null;
  authMethod: 'password' | 'passkey' | 'oidc' | null;
  oidcEnabled: boolean;
  oidcAutoLogin: boolean;
  passwordLoginDisabled: boolean;
  passkeysEnabled: boolean;
  hasPassword: boolean;
  totpEnabled: boolean;
  /** The password an administrator set must be replaced before anything else can be used. */
  passwordChangeRequired?: boolean;
  /** The account is limited to CrowdSec instances that are no longer configured. */
  noInstanceAccess?: boolean;
  /** Display preferences the signed-in user saved; unset ones keep this browser's choice. */
  preferences?: { language?: string; font?: string; theme?: string } | null;
}

interface AuthContextValue extends AuthStatus {
  loading: boolean;
  refresh: () => Promise<void>;
  login: (username: string, password: string, totpCode?: string) => Promise<void>;
  setup: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
}

const DEFAULT_STATUS: AuthStatus = {
  authEnabled: true,
  setupRequired: false,
  authenticated: false,
  user: null,
  authMethod: null,
  oidcEnabled: false,
  oidcAutoLogin: false,
  passwordLoginDisabled: false,
  passkeysEnabled: false,
  hasPassword: false,
  totpEnabled: false,
  passwordChangeRequired: false,
};

const fallbackAuthContext: AuthContextValue = {
  ...DEFAULT_STATUS,
  authEnabled: false,
  authenticated: true,
  loading: false,
  refresh: async () => undefined,
  login: async () => undefined,
  setup: async () => undefined,
  logout: async () => undefined,
};

const AuthContext = createContext<AuthContextValue>(fallbackAuthContext);

async function readJson<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(apiUrl(path), init);
  if (!response.ok) {
    let message = 'Request failed';
    try {
      const payload = await response.json() as { error?: string };
      message = payload.error || message;
    } catch {
      // Use the default message.
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>(DEFAULT_STATUS);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const invalidateSession = () => {
      setStatus((current) => ({
        ...current,
        authenticated: false,
        user: null,
        authMethod: null,
      }));
      setLoading(false);
    };

    window.addEventListener(AUTH_SESSION_INVALIDATED_EVENT, invalidateSession);
    return () => window.removeEventListener(AUTH_SESSION_INVALIDATED_EVENT, invalidateSession);
  }, []);

  // The account the cached external links belong to. They are forgotten whenever it changes, such as
  // when the session expires or another user signs in, since accounts may see different instances.
  const account = status.authenticated ? (status.user ? `user:${status.user.userId}` : 'anonymous') : null;
  const linksAccount = useRef<string | null>(null);
  useEffect(() => {
    if (linksAccount.current !== null && linksAccount.current !== account) resetExternalLinksCache();
    linksAccount.current = account;
  }, [account]);

  useEffect(() => {
    if (status.authEnabled && status.authenticated) {
      setOidcAutoLoginSuppressed(false);
      setOidcAutoLoginRetried(false);
    }
  }, [status.authEnabled, status.authenticated]);

  const refresh = useCallback(async () => {
    const nextStatus = await readJson<AuthStatus>('/api/auth/status', { cache: 'no-store' });
    setStatus(nextStatus);
    setLoading(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void readJson<AuthStatus>('/api/auth/status', { cache: 'no-store' })
      .then((nextStatus) => {
        if (!cancelled) {
          setStatus(nextStatus);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setStatus(DEFAULT_STATUS);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, []);

  const login = useCallback(async (username: string, password: string, totpCode?: string) => {
    const response = await fetch(apiUrl('/api/auth/login'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, totpCode }),
    });
    if (!response.ok) {
      let message = 'Login failed';
      let requiresTotp = false;
      try {
        const payload = await response.json() as { error?: string; requiresTotp?: boolean };
        message = payload.error || message;
        requiresTotp = payload.requiresTotp === true;
      } catch {
        // Use the default message.
      }
      throw Object.assign(new Error(message), { requiresTotp });
    }
    await refresh();
  }, [refresh]);

  const setup = useCallback(async (username: string, password: string) => {
    await readJson('/api/auth/setup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    await refresh();
  }, [refresh]);

  const logout = useCallback(async () => {
    const payload = await readJson<{ redirectUrl?: string }>('/api/auth/logout', { method: 'POST' });
    setOidcAutoLoginSuppressed(true);
    // The next user may see other instances, so they must not see this user's links meanwhile.
    resetExternalLinksCache();
    // SSO sessions are also ended at the identity provider, which then
    // redirects back to the login page.
    if (payload?.redirectUrl && /^https?:\/\//i.test(payload.redirectUrl)) {
      window.location.assign(payload.redirectUrl);
      return;
    }
    await refresh();
  }, [refresh]);

  const value = useMemo<AuthContextValue>(
    () => ({ ...status, loading, refresh, login, setup, logout }),
    [loading, login, logout, refresh, setup, status],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  return useContext(AuthContext);
}
