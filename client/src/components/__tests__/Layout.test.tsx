import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Layout } from '../Layout';
import { PageActions } from '../PageActions';

vi.mock('../Sidebar', () => ({
  Sidebar: ({ isOpen, onToggle }: { isOpen: boolean; onToggle: () => void }) => (
    <button onClick={onToggle}>{isOpen ? 'Sidebar open' : 'Sidebar closed'}</button>
  ),
}));

let connections: Record<string, boolean> = {};
let manualRefreshEnabled = true;
let syncWarningVisible = false;
const lastUpdated = new Date(2026, 0, 1, 15, 4, 5);
vi.mock('../../contexts/useRefresh', () => ({
  useRefresh: () => ({ lapiConnections: connections, manualRefreshEnabled, syncWarningVisible, lastUpdated }),
}));

vi.mock('../../contexts/useSyncStatus', () => ({
  useSyncStatus: () => ({ isSyncing: false, progress: 100, message: '', startedAt: null, completedAt: null, state: 'partial' }),
}));

vi.mock('../BackToTop', () => ({ BackToTop: () => null }));

vi.mock('../../contexts/useToast', () => ({
  useToast: () => ({ toasts: [], removeToast: vi.fn() }),
  useOptionalToast: () => null,
}));

function LocationState() {
  return <p data-testid="location-state">{JSON.stringify(useLocation().state)}</p>;
}

function renderLayout(initialEntries: Parameters<typeof MemoryRouter>[0]['initialEntries'] = ['/']) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <Routes>
        <Route element={<Layout />}>
          <Route path="/" element={<LocationState />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

describe('Layout sidebar state', () => {
  beforeEach(() => {
    connections = {};
    manualRefreshEnabled = true;
    syncWarningVisible = false;
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  test.each([
    { primary: true, secondary: true, status: 'All online', count: '2 of 2 online' },
    { primary: true, secondary: false, status: 'Partial', count: '1 of 2 online' },
    { primary: false, secondary: false, status: 'Offline', count: '0 of 2 online' },
  ])('shows aggregate LAPI status $status in the shared header', ({ primary, secondary, status, count }) => {
    connections = { primary, secondary };
    renderLayout(['/?instance=all']);
    expect(screen.getByText('LAPI').closest('header')).toBeInTheDocument();
    expect(screen.getByText(status)).toBeInTheDocument();
    expect(screen.getByText(count)).toBeInTheDocument();
  });

  test.each([
    { enabled: false, shown: false },
    { enabled: true, shown: true },
  ])('shows the incomplete sync warning only when enabled ($enabled)', ({ enabled, shown }) => {
    syncWarningVisible = enabled;
    renderLayout();
    const warning = screen.queryByText(/The last sync did not complete/);
    if (shown) expect(warning).toBeInTheDocument();
    else expect(warning).not.toBeInTheDocument();
  });

  test('shows only the selected instance LAPI status', () => {
    connections = { primary: true, secondary: false };
    renderLayout(['/?instance=secondary']);
    expect(screen.getByText('Offline')).toBeVisible();
    expect(screen.queryByText(/of 2 online/)).not.toBeInTheDocument();
  });

  test('places route actions in the header and clears them on navigation', async () => {
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<PageActions><Link to="/alerts">View alerts</Link></PageActions>} />
            <Route path="/alerts" element={<p>Alert list</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const link = screen.getByRole('link', { name: 'View alerts' });
    expect(link.closest('header')).toBeInTheDocument();
    await userEvent.click(link);
    expect(screen.getByText('Alert list')).toBeVisible();
    expect(link).not.toBeInTheDocument();
  });

  test('shows LAPI status and refresh controls only on the dashboard', async () => {
    connections = { primary: true };
    render(
      <MemoryRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<Link to="/alerts">View alerts</Link>} />
            <Route path="/alerts" element={<p>Alert list</p>} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText('LAPI').closest('header')).toBeInTheDocument();
    expect(screen.getByText('Last refresh').closest('header')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delta Refresh' }).closest('header')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('link', { name: 'View alerts' }));
    expect(screen.getByText('Alert list')).toBeVisible();
    expect(screen.queryByText('LAPI')).not.toBeInTheDocument();
    expect(screen.queryByText('Last refresh')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delta Refresh' })).not.toBeInTheDocument();
  });

  describe('on mobile', () => {
    beforeEach(() => {
      vi.stubGlobal('innerWidth', 500);
    });

    test('keeps the refresh time in the dashboard header without manual refresh', () => {
      manualRefreshEnabled = false;
      renderLayout();

      const time = lastUpdated.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      expect(screen.getByText(time).closest('header')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Delta Refresh' })).not.toBeInTheDocument();
    });

    test('starts closed when no preference is saved', () => {
      renderLayout();

      expect(screen.getByRole('button', { name: 'Sidebar closed' })).toBeInTheDocument();
    });

    test('starts closed even if an open sidebar was saved', () => {
      localStorage.setItem('menuOpen', 'true');

      renderLayout();

      expect(screen.getByRole('button', { name: 'Sidebar closed' })).toBeInTheDocument();
    });

    test('does not remember an opened drawer for the next visit', async () => {
      const user = userEvent.setup();
      const { unmount } = renderLayout();

      await user.click(screen.getByRole('button', { name: 'Open menu' }));
      expect(screen.getByRole('button', { name: 'Sidebar open' })).toBeInTheDocument();
      expect(localStorage.getItem('menuOpen')).toBeNull();
      unmount();

      renderLayout();
      expect(screen.getByRole('button', { name: 'Sidebar closed' })).toBeInTheDocument();
    });

    test('drops a drawer history entry restored with the page', async () => {
      renderLayout([{ pathname: '/', state: { menuOpen: true, other: true } }]);

      expect(screen.getByRole('button', { name: 'Sidebar closed' })).toBeInTheDocument();
      await waitFor(() => expect(screen.getByTestId('location-state')).toHaveTextContent('{"other":true}'));
    });
  });

  describe('on desktop', () => {
    beforeEach(() => {
      vi.stubGlobal('innerWidth', 1440);
    });

    test('starts open when no preference is saved', () => {
      renderLayout();

      expect(screen.getByRole('button', { name: 'Sidebar open' })).toBeInTheDocument();
    });

    test('restores and remembers the collapsed preference', async () => {
      const user = userEvent.setup();
      localStorage.setItem('menuOpen', 'false');
      const { unmount } = renderLayout();

      await user.click(screen.getByRole('button', { name: 'Sidebar closed' }));
      expect(localStorage.getItem('menuOpen')).toBe('true');

      await user.click(screen.getByRole('button', { name: 'Sidebar open' }));
      expect(localStorage.getItem('menuOpen')).toBe('false');
      unmount();

      renderLayout();
      expect(screen.getByRole('button', { name: 'Sidebar closed' })).toBeInTheDocument();
    });
  });
});
