import { lazy, Suspense, useContext, useEffect, type ReactNode } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Layout } from "./components/Layout";
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { BrandingProvider } from './contexts/BrandingContext';
import { NotificationUnreadProvider } from "./contexts/NotificationUnreadContext";
import { RefreshProvider } from "./contexts/RefreshContext";
import { ToastProvider } from "./contexts/ToastContext";
import { useSyncStatus } from "./contexts/useSyncStatus";
import { SyncOverlay } from "./components/SyncOverlay";
import { readAuthReturnTo } from '../../shared/authReturnTo';
import { getBasePath } from "./lib/basePath";
import { normalizeLanguagePreference, useI18n } from "./lib/i18n";
import { isSignedOutPath, normalizeThemeMode, ThemeContext, useTheme } from "./lib/theme";

const Statistics = lazy(async () => ({ default: (await import('./pages/Statistics')).Statistics }));
const Dashboard = lazy(async () => ({ default: (await import('./pages/Dashboard')).Dashboard }));
const Alerts = lazy(async () => ({ default: (await import('./pages/Alerts')).Alerts }));
const Decisions = lazy(async () => ({ default: (await import('./pages/Decisions')).Decisions }));
const Allowlists = lazy(async () => ({ default: (await import('./pages/Allowlists')).Allowlists }));
const Metrics = lazy(async () => ({ default: (await import('./pages/Metrics')).Metrics }));
const Notifications = lazy(async () => ({ default: (await import('./pages/Notifications')).Notifications }));
const Nodes = lazy(async () => ({ default: (await import('./pages/Nodes')).Nodes }));
const Settings = lazy(async () => ({ default: (await import('./pages/Settings')).Settings }));
const Login = lazy(async () => ({ default: (await import('./pages/Login')).Login }));
const Setup = lazy(async () => ({ default: (await import('./pages/Setup')).Setup }));
const PasswordChange = lazy(async () => ({ default: (await import('./pages/PasswordChange')).PasswordChange }));
const NoInstanceAccess = lazy(async () => ({ default: (await import('./pages/NoInstanceAccess')).NoInstanceAccess }));

function LoginRedirect({ authenticated = false }: { authenticated?: boolean }) {
  const location = useLocation();
  const requested = `${location.pathname}${location.search}${location.hash}`;
  const returnTo = authenticated
    ? readAuthReturnTo(new URLSearchParams(location.search).get('returnTo'))
    : readAuthReturnTo(requested);
  return <Navigate to={authenticated ? (returnTo || '/') : `/login${returnTo ? `?${new URLSearchParams({ returnTo })}` : ''}`} replace />;
}

function RouteFallback() {
  const { t } = useI18n();

  return <div className="text-center p-8 text-gray-500">{t('app.loading')}</div>;
}

// Keep the browser choice for any display preference the user has not saved yet.
function useUserPreferenceSync() {
  const { authenticated, preferences, user } = useAuth();
  const { setLanguagePreference } = useI18n();
  const userId = user?.userId;
  const language = preferences?.language;
  const theme = preferences?.theme;
  const [, setTheme] = useContext(ThemeContext);

  useEffect(() => {
    if (authenticated && userId !== undefined && theme) setTheme(normalizeThemeMode(theme));
  }, [authenticated, setTheme, theme, userId]);

  useEffect(() => {
    if (!authenticated || userId === undefined) return;
    if (language) setLanguagePreference(normalizeLanguagePreference(language), { sync: false });
  }, [authenticated, language, setLanguagePreference, userId]);
}

function ProtectedProviders({ children }: { children: ReactNode }) {
  const { user } = useAuth();
  return (
    <ToastProvider>
      {/* Data, controls and live updates depend on the account and its role, so a change loads the page again. */}
      <RefreshProvider key={user ? `${user.userId}:${user.role}` : 'anonymous'}>
        <NotificationUnreadProvider>
          {children}
        </NotificationUnreadProvider>
      </RefreshProvider>
    </ToastProvider>
  );
}

// Subscribes on its own so sync progress updates re-render only the overlay,
// not the page behind it.
function SyncOverlayHost() {
  const syncStatus = useSyncStatus();
  return <SyncOverlay syncStatus={syncStatus} />;
}

function ProtectedAppShell() {
  return (
    <>
      <SyncOverlayHost />
      <Routes>
        <Route path="/" element={<Layout />}>
          <Route
            index
            element={(
              <Suspense fallback={<RouteFallback />}>
                <Dashboard />
              </Suspense>
            )}
          />
          <Route path="statistics" element={<Suspense fallback={<RouteFallback />}><Statistics /></Suspense>} />
          <Route
            path="alerts"
            element={(
              <Suspense fallback={<RouteFallback />}>
                <Alerts />
              </Suspense>
            )}
          />
          <Route
            path="decisions"
            element={(
              <Suspense fallback={<RouteFallback />}>
                <Decisions />
              </Suspense>
            )}
          />
          <Route
            path="allowlists"
            element={(
              <Suspense fallback={<RouteFallback />}>
                <Allowlists />
              </Suspense>
            )}
          />
          <Route
            path="metrics"
            element={(
              <Suspense fallback={<RouteFallback />}>
                <Metrics />
              </Suspense>
            )}
          />
          <Route
            path="notifications"
            element={(
              <Suspense fallback={<RouteFallback />}>
                <Notifications />
              </Suspense>
            )}
          />
          <Route
            path="nodes"
            element={(
              <Suspense fallback={<RouteFallback />}>
                <Nodes />
              </Suspense>
            )}
          />
          <Route
            path="settings"
            element={(
              <Suspense fallback={<RouteFallback />}>
                <Settings />
              </Suspense>
            )}
          />
        </Route>
        <Route path="/setup" element={<Navigate to="/" replace />} />
        <Route path="/login" element={<LoginRedirect authenticated />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </>
  );
}

function AuthenticatedRoutes() {
  const { authEnabled, authenticated, loading, noInstanceAccess, passwordChangeRequired, setupRequired } = useAuth();
  useUserPreferenceSync();

  if (loading) {
    return <RouteFallback />;
  }

  if (authEnabled && setupRequired) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/setup" element={<Setup />} />
          <Route path="*" element={<Navigate to="/setup" replace />} />
        </Routes>
      </Suspense>
    );
  }

  if (authEnabled && !authenticated) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="*" element={<LoginRedirect />} />
        </Routes>
      </Suspense>
    );
  }

  if (authEnabled && passwordChangeRequired) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <PasswordChange />
      </Suspense>
    );
  }

  if (authEnabled && noInstanceAccess) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <NoInstanceAccess />
      </Suspense>
    );
  }

  return (
    <ProtectedProviders>
      <ProtectedAppShell />
    </ProtectedProviders>
  );
}

function ThemeProvider({ children }: { children: ReactNode }) {
  const { authEnabled, authenticated, loading } = useAuth();
  const theme = useTheme(loading ? isSignedOutPath() : authEnabled && !authenticated);
  return <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>;
}

function App() {
  return (
    <BrandingProvider>
      <AuthProvider>
        <ThemeProvider>
          <BrowserRouter basename={getBasePath() || '/'}>
            <AuthenticatedRoutes />
          </BrowserRouter>
        </ThemeProvider>
      </AuthProvider>
    </BrandingProvider>
  );
}

export default App;
