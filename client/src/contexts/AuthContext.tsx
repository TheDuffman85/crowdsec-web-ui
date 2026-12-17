import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { apiUrl } from '../lib/basePath';
import { setOidcAutoLoginRetried, setOidcAutoLoginSuppressed } from '../lib/oidcAutoLogin';
import { AUTH_SESSION_INVALIDATED_EVENT, AUTH_SESSION_ROLE_EVENT, startSessionGeneration } from '../lib/sessionFetch';
import { clearGetCaches } from '../lib/api';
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

/** Identifies what a session may see: its account and role, or null without a session. */
function getAccess(status: AuthStatus): string | null {
  if (!status.authenticated) return null;
  return status.user ? `${status.user.userId}:${status.user.role}` : 'anonymous';
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>(DEFAULT_STATUS);
  const [loading, setLoading] = useState(true);

  // Requests and cached responses belong to the account and role they were sent with. Both are left
  // behind before a change is rendered, so pages that open with the new access load their data again
  // and late answers to the previous session do not affect the new one.
  const currentAccess = useRef<string | null>(null);
  const updateAccess = useCallback((access: string | null) => {
    if (currentAccess.current === access) return;
    if (currentAccess.current !== null) {
      resetExternalLinksCache();
      clearGetCaches();
    }
    currentAccess.current = access;
    startSessionGeneration();
  }, []);

  const applyStatus = useCallback((nextStatus: AuthStatus) => {
    updateAccess(getAccess(nextStatus));
    setStatus(nextStatus);
    setLoading(false);
  }, [updateAccess]);

  // Status requests are numbered in the order they start: the latest one started, the latest one
  // applied, and the latest one that had started when the session was last reported as ended.
  const statusRequests = useRef({ started: 0, applied: 0, invalidated: 0 });

  useEffect(() => {
    const invalidateSession = () => {
      statusRequests.current.invalidated = statusRequests.current.started;
      updateAccess(null);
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
  }, [updateAccess]);

  useEffect(() => {
    if (status.authEnabled && status.authenticated) {
      setOidcAutoLoginSuppressed(false);
      setOidcAutoLoginRetried(false);
    }
  }, [status.authEnabled, status.authenticated]);

  const refresh = useCallback(async () => {
    const requests = statusRequests.current;
    for (;;) {
      requests.started += 1;
      const request = requests.started;
      const nextStatus = await readJson<AuthStatus>('/api/auth/status', { cache: 'no-store' });
      // A request that started later has already answered.
      if (request < requests.applied) return;
      // The session was reported as ended meanwhile. This answer may be older than that, so it must
      // not sign the browser in again, but a new sign-in must not be lost either: ask once more.
      if (nextStatus.authenticated && request <= requests.invalidated) continue;
      requests.applied = request;
      applyStatus(nextStatus);
      return;
    }
  }, [applyStatus]);

  // The role can change while the session stays valid, for example through an SSO sign-in on another
  // device or by an administrator. Without this check, pages would keep controls of the old role.
  const role = status.authenticated ? status.user?.role : undefined;
  useEffect(() => {
    if (!role) return;
    let checking = false;
    const checkRole = (event: Event) => {
      if (checking || (event as CustomEvent<string>).detail === role) return;
      checking = true;
      // After a failed check, the next response that states another role tries again.
      void refresh().catch(() => undefined).finally(() => {
        checking = false;
      });
    };

    window.addEventListener(AUTH_SESSION_ROLE_EVENT, checkRole);
    return () => window.removeEventListener(AUTH_SESSION_ROLE_EVENT, checkRole);
  }, [refresh, role]);

  useEffect(() => {
    let cancelled = false;
    void refresh().catch(() => {
      if (!cancelled) applyStatus(DEFAULT_STATUS);
    });

    return () => {
      cancelled = true;
    };
  }, [applyStatus, refresh]);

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
