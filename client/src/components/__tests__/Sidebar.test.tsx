import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { Sidebar } from '../Sidebar';
import { useNotificationUnreadCount } from '../../contexts/useNotificationUnreadCount';
import { I18nContext } from '../../lib/i18n';
import { BrandingContext } from '../../contexts/branding-context';
import { DEFAULT_BRANDING } from '../../lib/branding';
import { updateAllowlistsSidebarPreference, updateStatisticsSidebarPreference } from '../../lib/api';

let ipInspectorEnabled: boolean | undefined = true;

vi.mock('../../contexts/useRefresh', () => ({
  useRefresh: () => ({
    intervalMs: 0,
    nextRefreshAt: null,
    setIntervalMs: vi.fn(),
    lastUpdated: null,
    refreshSignal: 0,
    isSyncing: false,
    ipInspectorEnabled,
  }),
}));

vi.mock('../../contexts/useNotificationUnreadCount', () => ({
  useNotificationUnreadCount: vi.fn(),
}));

function renderSidebar(
  translations?: Record<string, string>,
  initialEntries: string[] = ['/'],
  appName?: string,
) {
  const router = (
    <MemoryRouter initialEntries={initialEntries}>
      <Sidebar
        isOpen
        onClose={vi.fn()}
        onToggle={vi.fn()}
      />
    </MemoryRouter>
  );
  const sidebar = appName ? (
    <BrandingContext.Provider value={{ ...DEFAULT_BRANDING, appName, setBranding: vi.fn(), refreshBranding: vi.fn() }}>
      {router}
    </BrandingContext.Provider>
  ) : router;

  return render(
    translations ? (
      <I18nContext.Provider value={{
        language: 'de',
        preference: 'de',
        browserLanguage: 'en',
        setLanguagePreference: vi.fn(),
        t: (key) => translations[key] ?? key,
      }}>
        {sidebar}
      </I18nContext.Provider>
    ) : sidebar,
  );
}

describe('Sidebar', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubEnv('VITE_VERSION', '2026.5.2');
    vi.stubEnv('VITE_BRANCH', 'main');
    vi.stubEnv('VITE_COMMIT_HASH', 'abc123');
    fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/config')) {
        return Response.json({ metrics_enabled: false, metrics_sidebar_visible: true, manual_refresh_enabled: true });
      }
      return Response.json({ update_available: false });
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    ipInspectorEnabled = true;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  test.each([true, false, undefined])('shows the IP Inspector link only once it is known to be enabled (%s)', async (enabled) => {
    ipInspectorEnabled = enabled;
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    renderSidebar();
    expect(screen.queryAllByRole('link', { name: 'IP Inspector' }).length > 0).toBe(enabled === true);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  test('leaves room for the default application name at full size', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    renderSidebar();

    const title = screen.getByRole('heading', { level: 1, name: 'CrowdSec Web UI' });
    expect(title.closest('aside')).toHaveClass('w-60', 'max-w-full');
    expect(title).toHaveClass('text-[15px]');
    expect(title).not.toHaveClass('truncate');
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  });

  test('wraps longer custom application names instead of cutting them off', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    const { unmount } = renderSidebar(undefined, ['/'], 'CrowdSec Dashboard');

    let title = screen.getByRole('heading', { level: 1, name: 'CrowdSec Dashboard' });
    expect(title).toHaveClass('min-w-0', 'break-words', 'text-[15px]');
    expect(title).not.toHaveClass('whitespace-nowrap', 'truncate');
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    unmount();

    const longName = 'Acme Corporation Security Operations Center Production West';
    renderSidebar(undefined, ['/'], longName);
    title = screen.getByRole('heading', { level: 1, name: longName });
    expect(title).toHaveClass('break-words', 'text-sm');
    expect(title).not.toHaveClass('text-[15px]');
  });

  test('shows unread notification badges when unread notifications exist', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 3,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });

    renderSidebar();

    expect(await screen.findAllByLabelText('3 unread notifications')).toHaveLength(2);
  });

  test('hides unread notification badges when all notifications are read', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });

    renderSidebar();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/config'), undefined));

    expect(screen.queryByLabelText('0 unread notifications')).not.toBeInTheDocument();
  });

  test('passes frontend build metadata and suppresses stale matching update responses', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/config')) {
        return Response.json({ metrics_enabled: false, metrics_sidebar_visible: true });
      }
      return Response.json({
        update_available: true,
        local_version: '2026.5.1',
        remote_version: '2026.5.2',
        release_url: 'https://example.com/release',
        tag: 'latest',
      });
    });

    renderSidebar();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/update-check?version=2026.5.2&branch=main&commit_hash=abc123'), expect.anything()));
    expect(screen.queryByText('Update Available')).not.toBeInTheDocument();
  });

  test('shows notifications below metrics when sidebar preference is visible', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/config')) {
        return Response.json({ metrics_enabled: false, metrics_sidebar_visible: true });
      }
      return Response.json({ update_available: false });
    });

    renderSidebar();

    const metricsLink = (await screen.findAllByRole('link', { name: 'Metrics' }))[0];
    const notificationsLink = screen.getAllByRole('link', { name: 'Notifications' })[0];
    const settingsLink = screen.getAllByRole('link', { name: 'Settings' })[0];

    expect(notificationsLink.compareDocumentPosition(metricsLink) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(notificationsLink.compareDocumentPosition(settingsLink) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test('updates allowlists visibility when its preference is saved', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0, setUnreadCount: vi.fn(), refreshUnreadCount: vi.fn(),
    });
    let visible: boolean | undefined;
    fetchMock.mockImplementation(async (input: string | URL | Request) => (
      String(input).includes('/api/config')
        ? Response.json({ allowlists_sidebar_visible: visible })
        : Response.json({ update_available: false })
    ));
    renderSidebar();
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/config'), undefined));
    expect(screen.getAllByRole('link', { name: 'Allowlists' })).toHaveLength(2);
    expect(screen.getAllByRole('link', { name: 'Allowlists' })[0]).toHaveAttribute('href', '/allowlists');

    visible = false;
    await act(async () => {
      await updateAllowlistsSidebarPreference({ visible: false });
      window.dispatchEvent(new Event('allowlists-sidebar-preference-changed'));
    });
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Allowlists' })).not.toBeInTheDocument());

    visible = true;
    await act(async () => {
      await updateAllowlistsSidebarPreference({ visible: true });
      window.dispatchEvent(new Event('allowlists-sidebar-preference-changed'));
    });
    expect(await screen.findAllByRole('link', { name: 'Allowlists' })).toHaveLength(2);
  });

  test('places statistics above metrics and hides it when its preference is disabled', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0, setUnreadCount: vi.fn(), refreshUnreadCount: vi.fn(),
    });
    const sidebarConfig: { statistics_sidebar_visible?: boolean; metrics_sidebar_visible: boolean } = { metrics_sidebar_visible: true };
    fetchMock.mockImplementation(async (input: string | URL | Request) => (
      String(input).includes('/api/config')
        ? Response.json(sidebarConfig)
        : Response.json({ update_available: false })
    ));
    renderSidebar();
    const metricsLink = (await screen.findAllByRole('link', { name: 'Metrics' }))[0];
    const statisticsLink = screen.getAllByRole('link', { name: 'Statistics' })[0];
    expect(statisticsLink).toHaveAttribute('href', '/statistics');
    expect(metricsLink.compareDocumentPosition(statisticsLink) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();

    sidebarConfig.statistics_sidebar_visible = false;
    await act(async () => {
      await updateStatisticsSidebarPreference({ visible: false });
      window.dispatchEvent(new Event('statistics-sidebar-preference-changed'));
    });
    await waitFor(() => expect(screen.queryAllByRole('link', { name: 'Statistics' })).toHaveLength(0));
  });

  test('hides metrics when sidebar preference is disabled', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/config')) {
        return Response.json({ metrics_enabled: true, metrics_sidebar_visible: false });
      }
      return Response.json({ update_available: false });
    });

    renderSidebar();

    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(expect.stringContaining('/api/config'), undefined));
    expect(screen.queryByRole('link', { name: 'Metrics' })).not.toBeInTheDocument();
  });

  test('translates the multi-instance selector label and all-instances option', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/config')) {
        return Response.json({
          metrics_enabled: false,
          metrics_sidebar_visible: true,
          instances: [
            { id: 'primary', name: 'Primary' },
            { id: 'secondary', name: 'Secondary' },
          ],
        });
      }
      return Response.json({ update_available: false });
    });

    renderSidebar({
      'components.sidebar.instance': 'Instanz',
      'components.sidebar.allInstances': 'Alle Instanzen',
    });

    const selector = await screen.findByRole('combobox', { name: 'Instanz' });
    expect(selector).toHaveTextContent('Alle Instanzen');
    expect(selector.querySelector('.lucide-boxes')).toBeInTheDocument();

    await userEvent.click(selector);
    const allInstances = screen.getByRole('option', { name: 'Alle Instanzen' });
    expect(allInstances.querySelector('.lucide-boxes')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Primary' }).querySelector('.instance-color-icon')).toHaveClass('bg-blue-500');
    expect(screen.getByRole('option', { name: 'Secondary' }).querySelector('.instance-color-icon')).toHaveClass('bg-green-500');
  });

  test('identifies load-test mode instead of showing regular build metadata', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/api/config')) {
        return Response.json({
          metrics_enabled: false,
          metrics_sidebar_visible: true,
          deployment_mode: 'load-test',
          load_test_profile: 'blocklists-mixed',
        });
      }
      return Response.json({ update_available: false });
    });

    renderSidebar();

    expect(await screen.findByText('blocklists-mixed')).toBeInTheDocument();
    expect(screen.getByText(/Load test:/)).toBeInTheDocument();
    expect(screen.queryByText('v2026.5.2')).not.toBeInTheDocument();
  });

  test('keeps the rest of the address when adding the selected instance', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    fetchMock.mockImplementation(async (input: string | URL | Request) => Response.json(String(input).includes('/api/config')
      ? { instances: [{ id: 'primary', name: 'Primary' }, { id: 'edge', name: 'Edge' }] }
      : {}));
    let address = '';
    function AddressProbe() {
      const { pathname, search, hash } = useLocation();
      address = pathname + search + hash;
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/settings?tab=integrations#cti']}>
        <AddressProbe />
        <Sidebar isOpen onClose={vi.fn()} onToggle={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(address).toBe('/settings?tab=integrations&instance=all#cti'));
  });

  test('replaces the mobile drawer history entry when navigating from it', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });
    vi.stubGlobal('innerWidth', 500);
    const onClose = vi.fn();
    const history: { navigate?: NavigateFunction; pathname?: string } = {};
    function HistoryProbe() {
      history.navigate = useNavigate();
      history.pathname = useLocation().pathname;
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/', { pathname: '/alerts', state: { menuOpen: true } }]} initialIndex={1}>
        <HistoryProbe />
        <Sidebar isOpen replaceOnNavigate onClose={onClose} onToggle={vi.fn()} />
      </MemoryRouter>,
    );

    await userEvent.click(screen.getAllByRole('link', { name: 'Decisions' })[0]);
    expect(history.pathname).toBe('/decisions');
    expect(onClose).not.toHaveBeenCalled();

    act(() => {
      void history.navigate!(-1);
    });
    expect(history.pathname).toBe('/');
  });

  test('links to settings and keeps controls out of the sidebar', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });

    renderSidebar();

    expect(screen.getAllByRole('link', { name: 'Settings' }).map((link) => link.getAttribute('href'))).toContain('/settings');
    expect(screen.queryByLabelText('Language')).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  test.each([
    ['/alerts?q=country%3DDE&instance=primary', 'Alerts'],
    ['/decisions?q=action%3Dban&include_expired=true&instance=primary', 'Decisions'],
  ])('preserves filters when linking to the current page from %s', async (entry, label) => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });

    renderSidebar(undefined, [entry]);

    const currentPageLinks = screen.getAllByRole('link', { name: label });
    expect(currentPageLinks).toHaveLength(2);
    expect(currentPageLinks.map((link) => link.getAttribute('href'))).toEqual([entry, entry]);
  });

  test.each([
    ['/alerts?q=target%3Aabc', 'Decisions', '/decisions?q=target%3Aabc'],
    ['/decisions?q=target%3Aabc', 'Alerts', '/alerts?q=target%3Aabc'],
    ['/alerts?q=target%3Aabc', 'Dashboard', '/?q=target%3Aabc'],
    ['/?q=target%3Aabc', 'Alerts', '/alerts?q=target%3Aabc'],
    ['/?q=target%3Aabc', 'Decisions', '/decisions?q=target%3Aabc'],
  ])('preserves a compatible advanced search when switching from %s', async (entry, label, expectedHref) => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });

    renderSidebar(undefined, [entry]);

    const destinationLinks = screen.getAllByRole('link', { name: label });
    expect(destinationLinks.map((link) => link.getAttribute('href'))).toEqual([expectedHref, expectedHref]);
  });

  test('does not carry a page-specific advanced search to an incompatible page', async () => {
    vi.mocked(useNotificationUnreadCount).mockReturnValue({
      unreadCount: 0,
      setUnreadCount: vi.fn(),
      refreshUnreadCount: vi.fn(),
    });

    renderSidebar(undefined, ['/decisions?q=action%3Aban']);

    const alertsLinks = screen.getAllByRole('link', { name: 'Alerts' });
    expect(alertsLinks.map((link) => link.getAttribute('href'))).toEqual(['/alerts', '/alerts']);
  });
});
