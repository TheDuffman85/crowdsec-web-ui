import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { RefreshProvider } from '../RefreshContext';
import { useRefresh } from '../useRefresh';
import { useSyncStatus } from '../useSyncStatus';
import { fetchConfig } from '../../lib/api';

class MockWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: MockWebSocket[] = [];
  static autoOpen = true;

  readonly url: string;
  readyState = MockWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (!MockWebSocket.autoOpen || this.readyState !== MockWebSocket.CONNECTING) return;
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    });
  }

  close(): void {
    if (this.readyState >= MockWebSocket.CLOSING) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.();
  }

  emit(message: unknown): void {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

vi.mock('../../lib/api', () => ({
  clearGetCaches: vi.fn(),
  fetchConfig: vi.fn(async () => ({
    lookback_period: '1h',
    lookback_hours: 1,
    lookback_days: 1,
    refresh_interval: 5000,
    current_interval_name: '5s',
    lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
    sync_status: {
      isSyncing: false,
      progress: 100,
      message: 'done',
      startedAt: null,
      completedAt: null,
    },
    simulations_enabled: true,
    machine_features_enabled: false,
    origin_features_enabled: false,
  })),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
  MockWebSocket.instances = [];
  MockWebSocket.autoOpen = true;
  vi.stubGlobal('WebSocket', MockWebSocket);
});

function Consumer() {
  const { intervalMs, lastUpdated, nextRefreshAt, refreshSignal, setIntervalMs } = useRefresh();
  const syncStatus = useSyncStatus();

  return (
    <div>
      <span data-testid="interval">{intervalMs}</span>
      <span data-testid="refresh">{refreshSignal}</span>
      <span data-testid="last-updated">{lastUpdated?.toISOString() || 'never'}</span>
      <span data-testid="next-refresh">{nextRefreshAt?.toISOString() || 'never'}</span>
      <span data-testid="sync">{syncStatus?.message}</span>
      <button type="button" onClick={() => void setIntervalMs(30000).catch(() => undefined)}>
        update
      </button>
    </div>
  );
}

function IntervalConsumer({ value }: { value: number }) {
  const { setIntervalMs } = useRefresh();

  return (
    <button type="button" onClick={() => void setIntervalMs(value)}>
      set-{value}
    </button>
  );
}

function ManualRefreshConsumer({ onError }: { onError?: (error: unknown) => void }) {
  const { refreshNow } = useRefresh();
  const syncStatus = useSyncStatus();
  const reportError = onError ?? (() => undefined);

  return (
    <div>
      <span data-testid="manual-sync">{syncStatus?.message}</span>
      <span data-testid="manual-instances">
        {syncStatus?.instances?.map((instance) => `${instance.instance_id}:${instance.state}:${instance.progress}`).join('|')}
      </span>
      <button type="button" onClick={() => void refreshNow?.('full').catch(reportError)}>full-refresh</button>
      <button type="button" onClick={() => void refreshNow?.('delta').catch(reportError)}>delta-refresh</button>
    </div>
  );
}

function makeConfig(
  overrides: Partial<NonNullable<Awaited<ReturnType<typeof fetchConfig>>>> = {},
): Awaited<ReturnType<typeof fetchConfig>> {
  return {
    lookback_period: '1h',
    lookback_hours: 1,
    lookback_days: 1,
    refresh_interval: 5000,
    current_interval_name: '5s',
    lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
    sync_status: {
      isSyncing: false,
      progress: 100,
      message: 'done',
      startedAt: null,
      completedAt: null,
    },
    simulations_enabled: true,
    machine_features_enabled: false,
    origin_features_enabled: false,
    ...overrides,
  };
}

describe('RefreshContext', () => {
  test('publishes the current LAPI status on config refresh', async () => {
    function ConnectionProbe() {
      const { lapiConnections } = useRefresh();
      return <span>{JSON.stringify(lapiConnections)}</span>;
    }
    const config = makeConfig()!;
    vi.mocked(fetchConfig).mockResolvedValueOnce(config).mockResolvedValueOnce({
      ...config,
      instances: ['primary', 'secondary'].map((id, index) => ({
        id, name: id, prometheus: [], sync_status: config.sync_status,
        lapi_status: { ...config.lapi_status, isConnected: index === 0 },
      })),
    });
    render(<RefreshProvider><ConnectionProbe /></RefreshProvider>);
    expect(await screen.findByText('{"default":true}')).toBeVisible();
    window.dispatchEvent(new Event('manual-refresh-setting-changed'));
    expect(await screen.findByText('{"primary":true,"secondary":false}')).toBeVisible();
  });

  test('publishes refused alert deletions and clears them once they are done', async () => {
    function BlockedProbe() {
      const { blockedAlertDeletions } = useRefresh();
      return <span data-testid="blocked">{JSON.stringify(blockedAlertDeletions)}</span>;
    }
    const config = makeConfig()!;
    const withInstances = (queued: number) => ({
      ...config,
      instances: ['primary', 'secondary'].map((id, index) => ({
        id, name: id.toUpperCase(), prometheus: [], sync_status: config.sync_status, lapi_status: config.lapi_status,
        ...(index === 1 && queued > 0 ? { blocked_alert_deletions: { queued, reason: 'forbidden', last_requested_at: '2026-12-29T10:00:00.000Z' } } : {}),
      })),
    });
    vi.mocked(fetchConfig).mockResolvedValueOnce(withInstances(3)).mockResolvedValueOnce(withInstances(0));
    render(<RefreshProvider><BlockedProbe /></RefreshProvider>);
    await waitFor(() => expect(screen.getByTestId('blocked')).toHaveTextContent(
      '[{"instanceId":"secondary","instanceName":"SECONDARY","queued":3,"reason":"forbidden","lastRequestedAt":"2026-12-29T10:00:00.000Z"}]',
    ));
    window.dispatchEvent(new Event('manual-refresh-setting-changed'));
    await waitFor(() => expect(screen.getByTestId('blocked')).toHaveTextContent('[]'));
  });

  test('reloads the config on a pushed change and after a reconnect while automatic refresh is off', async () => {
    vi.useFakeTimers();
    function BlockedProbe() {
      const { blockedAlertDeletions = [], refreshSignal } = useRefresh();
      return <span data-testid="blocked">{`${refreshSignal}:${blockedAlertDeletions.map(({ queued }) => queued).join()}`}</span>;
    }
    const config = makeConfig()!;
    const withQueued = (queued: number) => ({
      ...config,
      refresh_interval: 0,
      instances: [{
        id: 'secondary', name: 'Secondary', prometheus: [], sync_status: config.sync_status, lapi_status: config.lapi_status,
        ...(queued > 0 ? { blocked_alert_deletions: { queued, reason: 'forbidden', last_requested_at: '2026-12-29T10:00:00.000Z' } } : {}),
      }],
    });
    vi.mocked(fetchConfig).mockResolvedValue(withQueued(0));
    // The notice follows the selected instance, but the change must be known when another one is selected.
    window.history.replaceState({}, '', '/alerts?instance=primary');
    try {
      render(<RefreshProvider><BlockedProbe /></RefreshProvider>);
      await act(async () => vi.advanceTimersByTimeAsync(0));
      const push = async (queued: number) => {
        vi.mocked(fetchConfig).mockResolvedValue(withQueued(queued));
        await act(async () => vi.advanceTimersByTimeAsync(60_000));
        await act(async () => MockWebSocket.instances.at(-1)!.emit({ type: 'config-changed', instance_ids: ['secondary'] }));
      };
      await push(3);
      // Only the config is reloaded, not the data of the page.
      expect(screen.getByTestId('blocked')).toHaveTextContent('0:3');
      await push(0);
      expect(screen.getByTestId('blocked')).toHaveTextContent(/^0:$/);

      // A change is missed while the connection is down.
      vi.mocked(fetchConfig).mockResolvedValue(withQueued(5));
      act(() => MockWebSocket.instances.at(-1)!.close());
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expect(MockWebSocket.instances).toHaveLength(2);
      expect(screen.getByTestId('blocked')).toHaveTextContent('0:5');
    } finally {
      window.history.replaceState({}, '', '/');
      vi.useRealTimers();
    }
  });

  test('shows historical sync status immediately while a full refresh runs', async () => {
    let releaseRefresh: ((response: Response) => void) | null = null;
    const fetchSpy = vi.fn(async () => new Promise<Response>((resolve) => {
      releaseRefresh = resolve;
    }));
    vi.stubGlobal('fetch', fetchSpy);
    const completedConfig = makeConfig({
      sync_status: {
        isSyncing: false,
        progress: 100,
        message: 'done',
        startedAt: null,
        completedAt: '2026-07-19T12:00:00.000Z',
        state: 'complete',
        instances: [
          {
            instance_id: 'primary',
            instance_name: 'Primary',
            isSyncing: false,
            progress: 100,
            message: 'done',
            startedAt: null,
            completedAt: '2026-07-19T12:00:00.000Z',
            state: 'complete',
          },
          {
            instance_id: 'secondary',
            instance_name: 'Secondary',
            isSyncing: false,
            progress: 100,
            message: 'done',
            startedAt: null,
            completedAt: '2026-07-19T12:00:00.000Z',
            state: 'complete',
          },
        ],
      },
    });
    vi.mocked(fetchConfig).mockResolvedValue(completedConfig);

    render(
      <RefreshProvider>
        <ManualRefreshConsumer />
      </RefreshProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('manual-sync')).toHaveTextContent('done'));
    // Hold polls while the refresh runs, so a slow run cannot have one replace the status set by the click.
    vi.mocked(fetchConfig).mockImplementation(() => new Promise(() => undefined));
    await userEvent.click(screen.getByRole('button', { name: 'full-refresh' }));
    expect(screen.getByTestId('manual-sync')).toHaveTextContent('Starting historical data sync...');
    expect(screen.getByTestId('manual-instances')).toHaveTextContent('primary:syncing:0|secondary:idle:0');
    expect(fetchSpy).toHaveBeenCalledWith('/api/cache/refresh', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ mode: 'full' }),
    }));

    const release = releaseRefresh as unknown;
    if (typeof release !== 'function') throw new Error('Refresh request was not held');
    vi.mocked(fetchConfig).mockResolvedValue(completedConfig);
    release(Response.json({ success: true }));
    await waitFor(() => expect(screen.getByTestId('manual-sync')).toHaveTextContent('done'));
  });

  test('uses the backend cache revision for the last refresh time', async () => {
    vi.mocked(fetchConfig).mockResolvedValueOnce({
      ...await vi.mocked(fetchConfig)(),
      cache_last_update: '2026-07-17T07:59:00.000Z',
    });

    render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('last-updated')).toHaveTextContent('2026-07-17T07:59:00.000Z'));
  });

  test('normalizes invalid, null, and valid backend refresh timestamps', async () => {
    vi.mocked(fetchConfig)
      .mockResolvedValueOnce(makeConfig({
        refresh_interval: 0,
        cache_last_update: 'invalid-cache-date',
        next_refresh_at: 'invalid-next-date',
      }))
      .mockResolvedValueOnce(makeConfig({
        refresh_interval: 0,
        cache_last_update: '2026-07-17T07:59:00.000Z',
        next_refresh_at: null,
      }))
      .mockResolvedValueOnce(makeConfig({
        refresh_interval: 0,
        next_refresh_at: '2026-07-17T08:05:00.000Z',
      }));

    const invalidDates = render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );
    await waitFor(() => expect(fetchConfig).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('last-updated')).toHaveTextContent('never');
    expect(screen.getByTestId('next-refresh')).toHaveTextContent('never');
    invalidDates.unmount();

    const nullNextRefresh = render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('last-updated')).toHaveTextContent('2026-07-17T07:59:00.000Z'));
    expect(screen.getByTestId('next-refresh')).toHaveTextContent('never');
    nullNextRefresh.unmount();

    render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('next-refresh')).toHaveTextContent('2026-07-17T08:05:00.000Z'));
  });

  test('refreshes immediately when the backend publishes a completed cache update', async () => {
    render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );

    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    expect(MockWebSocket.instances[0].url).toBe('ws://localhost:3000/api/cache-updates');
    act(() => MockWebSocket.instances[0].emit({ type: 'ready', updated_at: '2026-07-17T08:00:00.000Z' }));
    expect(screen.getByTestId('refresh')).toHaveTextContent('0');
    expect(screen.getByTestId('last-updated')).toHaveTextContent('2026-07-17T08:00:00.000Z');

    act(() => MockWebSocket.instances[0].emit({ type: 'cache-updated', updated_at: '2026-07-17T08:01:00.000Z' }));
    await waitFor(() => expect(screen.getByTestId('refresh')).toHaveTextContent('1'));
    expect(screen.getByTestId('last-updated')).toHaveTextContent('2026-07-17T08:01:00.000Z');
  });

  test('keeps the interval fallback active while the WebSocket is open', async () => {
    vi.useFakeTimers();
    render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );

    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(MockWebSocket.instances[0].readyState).toBe(MockWebSocket.OPEN);
    expect(screen.getByTestId('interval')).toHaveTextContent('5000');

    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    expect(screen.getByTestId('refresh')).toHaveTextContent('1');
    vi.useRealTimers();
  });

  test('times out stalled sockets and retries with bounded backoff', async () => {
    vi.useFakeTimers();
    MockWebSocket.autoOpen = false;

    render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );

    expect(MockWebSocket.instances).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(10_000));
    expect(MockWebSocket.instances[0].readyState).toBe(MockWebSocket.CLOSED);
    await act(async () => vi.advanceTimersByTimeAsync(1_000));
    expect(MockWebSocket.instances).toHaveLength(2);
    vi.useRealTimers();
  });

  test('loads config and updates interval via API', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          new_interval_ms: 30000,
        }),
      ),
    );

    render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('interval')).toHaveTextContent('5000'));
    expect(screen.getByTestId('sync')).toHaveTextContent('done');

    await userEvent.click(screen.getByRole('button', { name: 'update' }));
    await waitFor(() => expect(screen.getByTestId('interval')).toHaveTextContent('30000'));
  });

  test('normalizes scheduler timestamps returned by interval updates', async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(Response.json({ new_interval_ms: 30000, next_refresh_at: null }))
      .mockResolvedValueOnce(Response.json({ new_interval_ms: 30000, next_refresh_at: 'invalid-date' }))
      .mockResolvedValueOnce(Response.json({
        new_interval_ms: 30000,
        next_refresh_at: '2026-07-17T08:10:00.000Z',
      }));
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('sync')).toHaveTextContent('done'));

    await userEvent.click(screen.getByRole('button', { name: 'update' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId('next-refresh')).toHaveTextContent('never');

    await userEvent.click(screen.getByRole('button', { name: 'update' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('next-refresh')).toHaveTextContent('never');

    await userEvent.click(screen.getByRole('button', { name: 'update' }));
    await waitFor(() => expect(screen.getByTestId('next-refresh')).toHaveTextContent('2026-07-17T08:10:00.000Z'));
  });

  test('surfaces delta refresh errors and falls back when the response is not JSON', async () => {
    const fetchSpy = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: 'Backend refresh failed' }, { status: 500 }))
      .mockResolvedValueOnce(new Response('not-json', { status: 500 }));
    const errorSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <RefreshProvider>
        <ManualRefreshConsumer onError={errorSpy} />
      </RefreshProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('manual-sync')).toHaveTextContent('done'));

    await userEvent.click(screen.getByRole('button', { name: 'delta-refresh' }));
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Backend refresh failed',
    })));

    await userEvent.click(screen.getByRole('button', { name: 'delta-refresh' }));
    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith(expect.objectContaining({
      message: 'Refresh failed',
    })));
  });

  test('ignores unsupported push messages and handles socket errors', async () => {
    const view = render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );

    await waitFor(() => expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.OPEN));
    const socket = MockWebSocket.instances[0];

    act(() => {
      socket.emit({ type: 'extension-message' });
      socket.emit({ type: 'ready' });
      socket.emit({ type: 'ready', updated_at: 'invalid-date' });
      socket.emit({ type: 'ready', updated_at: '2026-07-17T08:15:00.000Z' });
      socket.onmessage?.({ data: 'not-json' });
    });

    expect(screen.getByTestId('refresh')).toHaveTextContent('1');
    expect(screen.getByTestId('last-updated')).toHaveTextContent('2026-07-17T08:15:00.000Z');

    act(() => socket.onerror?.());
    expect(socket.readyState).toBe(MockWebSocket.CLOSED);
    act(() => socket.onerror?.());
    view.unmount();
  });

  test('works without WebSocket support', async () => {
    vi.stubGlobal('WebSocket', undefined);

    render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );

    await waitFor(() => expect(fetchConfig).toHaveBeenCalled());
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  test('closes an idle push connection', async () => {
    vi.useFakeTimers();
    vi.mocked(fetchConfig).mockResolvedValueOnce(makeConfig({ refresh_interval: 0 }));

    const view = render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );

    await act(async () => vi.advanceTimersByTimeAsync(0));
    expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.OPEN);
    await act(async () => vi.advanceTimersByTimeAsync(70_000));
    expect(MockWebSocket.instances[0]?.readyState).toBe(MockWebSocket.CLOSED);
    view.unmount();
    vi.useRealTimers();
  });

  test('polls while syncing and logs update failures without crashing', async () => {
    vi.mocked(fetchConfig).mockResolvedValueOnce({
      refresh_interval: 1000,
      sync_status: {
        isSyncing: true,
        progress: 50,
        message: 'syncing',
        startedAt: null,
        completedAt: null,
      },
      lookback_period: '1h',
      lookback_hours: 1,
      lookback_days: 1,
      current_interval_name: '5s',
      lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
      simulations_enabled: true,
      machine_features_enabled: false,
      origin_features_enabled: false,
    }).mockResolvedValueOnce({
      refresh_interval: 1000,
      sync_status: {
        isSyncing: false,
        progress: 100,
        message: 'done',
        startedAt: null,
        completedAt: null,
      },
      lookback_period: '1h',
      lookback_hours: 1,
      lookback_days: 1,
      current_interval_name: '5s',
      lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
      simulations_enabled: true,
      machine_features_enabled: false,
      origin_features_enabled: false,
    });

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 500 })));

    render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );

    await waitFor(() => expect(screen.getByTestId('sync')).toHaveTextContent('syncing'));
    await new Promise((resolve) => setTimeout(resolve, 1100));
    await waitFor(() => expect(Number(screen.getByTestId('refresh').textContent)).toBeGreaterThan(0));

    await userEvent.click(screen.getByRole('button', { name: 'update' }));
    await waitFor(() => expect(errorSpy).toHaveBeenCalled());
  });

  test('keeps sync progress polls from re-rendering refresh consumers', async () => {
    vi.useFakeTimers({ now: new Date('2026-11-19T10:00:00.000Z') });
    try {
      let message = 'step 1';
      // Every poll returns new objects, as a real fetch does.
      vi.mocked(fetchConfig).mockImplementation(async () => makeConfig({
        refresh_interval: 0,
        cache_last_update: '2026-11-19T09:59:00.000Z',
        next_refresh_at: '2026-11-19T10:05:00.000Z',
        sync_status: { isSyncing: true, progress: 40, message, startedAt: null, completedAt: null },
      }));

      const refreshRender = vi.fn();
      const syncRender = vi.fn();
      function RefreshProbe() {
        const { isSyncing } = useRefresh();
        refreshRender();
        return <span data-testid="probe-syncing">{String(isSyncing)}</span>;
      }
      function SyncProbe() {
        const syncStatus = useSyncStatus();
        syncRender();
        return <span data-testid="probe-sync">{syncStatus?.message}</span>;
      }

      render(
        <RefreshProvider>
          <RefreshProbe />
          <SyncProbe />
        </RefreshProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByTestId('probe-syncing')).toHaveTextContent('true');
      expect(screen.getByTestId('probe-sync')).toHaveTextContent('step 1');
      const refreshRenders = refreshRender.mock.calls.length;
      const syncRenders = syncRender.mock.calls.length;

      // Unchanged poll: nothing re-renders.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(fetchConfig).toHaveBeenCalledTimes(2);
      expect(refreshRender).toHaveBeenCalledTimes(refreshRenders);
      expect(syncRender).toHaveBeenCalledTimes(syncRenders);

      // Changed progress: only the sync status subscriber re-renders.
      message = 'step 2';
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
      });
      expect(fetchConfig).toHaveBeenCalledTimes(3);
      expect(screen.getByTestId('probe-sync')).toHaveTextContent('step 2');
      expect(syncRender).toHaveBeenCalledTimes(syncRenders + 1);
      expect(refreshRender).toHaveBeenCalledTimes(refreshRenders);
    } finally {
      vi.useRealTimers();
    }
  });

  test('logs config load failures and supports 5m interval updates', async () => {
    vi.mocked(fetchConfig).mockRejectedValueOnce(new Error('boom'));

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetchSpy = vi.fn(async (_input, init) => {
      expect(init?.body).toBe(JSON.stringify({ interval: '5m' }));
      return Response.json({ new_interval_ms: 300000 });
    });
    vi.stubGlobal('fetch', fetchSpy);

    render(
      <RefreshProvider>
        <IntervalConsumer value={300000} />
      </RefreshProvider>,
    );

    await waitFor(() => expect(errorSpy).toHaveBeenCalledWith('Failed to load config', expect.any(Error)));
    await userEvent.click(screen.getByRole('button', { name: 'set-300000' }));
    await waitFor(() => expect(fetchSpy).toHaveBeenCalled());
  });

  test('handles missing config fields and all interval names', async () => {
    vi.mocked(fetchConfig)
      .mockResolvedValueOnce(null as unknown as Awaited<ReturnType<typeof fetchConfig>>)
      .mockResolvedValueOnce({
        lookback_period: '1h',
        lookback_hours: 1,
        lookback_days: 1,
        current_interval_name: 'off',
        lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
        simulations_enabled: true,
        machine_features_enabled: false,
        origin_features_enabled: false,
      } as unknown as Awaited<ReturnType<typeof fetchConfig>>);

    const fetchSpy = vi.fn(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { interval: string };
      return Response.json({ new_interval_ms: body.interval === '0' ? 0 : 1234 });
    });
    vi.stubGlobal('fetch', fetchSpy);

    const firstRender = render(
      <RefreshProvider>
        <Consumer />
      </RefreshProvider>,
    );
    await waitFor(() => expect(fetchConfig).toHaveBeenCalledTimes(1));
    firstRender.unmount();

    render(
      <RefreshProvider>
        <IntervalConsumer value={5000} />
        <IntervalConsumer value={60000} />
        <IntervalConsumer value={0} />
      </RefreshProvider>,
    );

    await waitFor(() => expect(fetchConfig).toHaveBeenCalledTimes(2));
    await userEvent.click(screen.getByRole('button', { name: 'set-5000' }));
    await userEvent.click(screen.getByRole('button', { name: 'set-60000' }));
    await userEvent.click(screen.getByRole('button', { name: 'set-0' }));

    expect(fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { interval: '5s' },
      { interval: '1m' },
      { interval: '0' },
    ]);
  });

  test('throws when used outside the provider', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => render(<Consumer />)).toThrow('useRefresh must be used within RefreshProvider');
    spy.mockRestore();
  });
});

describe('IP Inspector availability', () => {
  function Availability() {
    return <span data-testid="inspector">{String(useRefresh().ipInspectorEnabled)}</span>;
  }

  test.each([
    ['is off when the config disables it', { ip_inspector_enabled: false }, 'false'],
    ['is on when the config enables it', { ip_inspector_enabled: true }, 'true'],
    ['stays reachable when the first config request fails', null, 'true'],
  ])('is unknown at first and %s', async (_case, setting, expected) => {
    const config = await fetchConfig();
    let settle = () => {};
    vi.mocked(fetchConfig).mockImplementationOnce(() => new Promise((resolve, reject) => {
      settle = () => setting ? resolve({ ...config, ...setting }) : reject(new Error('offline'));
    }));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(fetchConfig).mockClear();
    render(<RefreshProvider><Availability /></RefreshProvider>);
    await waitFor(() => expect(fetchConfig).toHaveBeenCalled());
    expect(screen.getByTestId('inspector')).toHaveTextContent('undefined');
    await act(async () => settle());
    expect(screen.getByTestId('inspector')).toHaveTextContent(expected);
  });
});
