import { buildDashboardStatsResponse, chartSpy, createDeferred, fetchConfigMock, fetchDashboardStatsMock, mapSpy, setLastUpdatedMock, setRefreshSignalMock } from './harness';
import { StrictMode } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { Dashboard } from '../../Dashboard';
import { describe, expect, test } from 'vitest';
import { createDateTimeContextValue, DateTimeContext } from '../../../lib/dateTime';

async function openSimulationQuickFilter() {
  await userEvent.click(screen.getByRole('button', { name: 'Filters' }));
  await userEvent.click(screen.getByRole('button', { name: 'Mode' }));
}

describe('Dashboard loading and refresh', () => {
  test('restores the saved activity chart scale mode and defaults to linear', async () => {
    localStorage.setItem('dashboard_scale_mode', 'symlog');

    const { unmount } = render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(chartSpy).toHaveBeenCalled());

    const savedScaleProps = chartSpy.mock.calls.at(-1)?.[0] as {
      scaleMode?: 'linear' | 'symlog';
    };
    expect(savedScaleProps.scaleMode).toBe('symlog');

    unmount();
    chartSpy.mockClear();
    localStorage.removeItem('dashboard_scale_mode');

    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(chartSpy).toHaveBeenCalled());

    const defaultScaleProps = chartSpy.mock.calls.at(-1)?.[0] as {
      scaleMode?: 'linear' | 'symlog';
    };
    expect(defaultScaleProps.scaleMode).toBe('linear');
  });

  test('hides the activity chart trend by default and remembers when it is enabled', async () => {
    localStorage.removeItem('dashboard_show_trend');
    const latestProps = () => chartSpy.mock.calls.at(-1)?.[0] as {
      showTrend: boolean;
      setShowTrend: (value: boolean) => void;
    };
    const dashboard = <MemoryRouter><Dashboard /></MemoryRouter>;

    const { unmount } = render(dashboard);
    await waitFor(() => expect(chartSpy).toHaveBeenCalled());
    expect(latestProps().showTrend).toBe(false);

    act(() => latestProps().setShowTrend(true));
    await waitFor(() => expect(latestProps().showTrend).toBe(true));
    unmount();
    chartSpy.mockClear();

    render(dashboard);
    await waitFor(() => expect(chartSpy).toHaveBeenCalled());
    expect(latestProps().showTrend).toBe(true);
    localStorage.removeItem('dashboard_show_trend');
  });

  test('keeps dashboard cards and visualizations mounted while filter refresh is in flight', async () => {
    const deferred = createDeferred<ReturnType<typeof buildDashboardStatsResponse>>();
    fetchDashboardStatsMock.mockImplementation((filters?: Record<string, string>) => {
      if (filters?.simulation === 'live') {
        return deferred.promise;
      }

      return Promise.resolve(buildDashboardStatsResponse(filters));
    });

    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Total Alerts')).toBeInTheDocument());
    expect(screen.getByText('Chart')).toBeInTheDocument();
    expect(screen.getByText('Map')).toBeInTheDocument();

    await openSimulationQuickFilter();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Toggle Simulation in Mode' }));

    expect(screen.getByText('Chart')).toBeInTheDocument();
    expect(screen.getByText('Map')).toBeInTheDocument();
    expect(screen.queryByText('Loading statistics...')).not.toBeInTheDocument();
    expect(screen.getByText('Refreshing dashboard...')).toBeInTheDocument();

    const chartControls = screen.getByText('Chart').closest('[aria-disabled="true"]');
    const statisticControls = screen.getByText('Top Countries').closest('[aria-disabled="true"]');
    expect(chartControls).not.toBeNull();
    expect(chartControls).not.toHaveClass('opacity-70');
    expect(chartControls).not.toHaveClass('transition-opacity');
    expect(statisticControls).not.toBeNull();
    expect(statisticControls).not.toHaveClass('opacity-70');
    expect(statisticControls).not.toHaveClass('transition-opacity');
    expect(screen.getByRole('checkbox', { name: 'Toggle Live in Mode' })).toBeDisabled();

    deferred.resolve(buildDashboardStatsResponse({ simulation: 'live' }));

    await waitFor(() => {
      const alertsCard = screen.getByText('Total Alerts').closest('a');
      expect(alertsCard).not.toBeNull();
      expect(within(alertsCard as HTMLElement).getByRole('heading', { level: 3 })).toHaveTextContent('1');
    });
  });

  test('prevents another filter change until the current filter request settles', async () => {
    const pendingLiveStats = createDeferred<ReturnType<typeof buildDashboardStatsResponse>>();
    fetchDashboardStatsMock.mockImplementation((filters?: Record<string, string>) => {
      if (filters?.simulation === 'live') {
        return pendingLiveStats.promise;
      }

      return Promise.resolve(buildDashboardStatsResponse(filters));
    });

    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Total Alerts')).toBeInTheDocument());
    fetchDashboardStatsMock.mockClear();

    await openSimulationQuickFilter();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Toggle Simulation in Mode' }));
    await waitFor(() => expect(fetchDashboardStatsMock).toHaveBeenCalledWith(
      expect.objectContaining({ simulation: 'live' }),
      expect.any(Object),
    ));

    expect(screen.queryByRole('checkbox', { name: /All/ })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Toggle Live in Mode' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: 'Toggle Simulation in Mode' })).toBeDisabled();

    await userEvent.click(screen.getByRole('checkbox', { name: 'Toggle Live in Mode' }));
    expect(fetchDashboardStatsMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ simulation: 'simulated' }),
      expect.any(Object),
    );

    pendingLiveStats.resolve(buildDashboardStatsResponse({ simulation: 'live' }));

    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Toggle Live in Mode' })).toBeEnabled());
    await userEvent.click(screen.getByRole('checkbox', { name: 'Toggle Simulation in Mode' }));
    await waitFor(() => expect(fetchDashboardStatsMock).toHaveBeenCalledWith(
      expect.not.objectContaining({ simulation: 'live' }),
      expect.any(Object),
    ));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Toggle Live in Mode' }));

    await waitFor(() => expect(fetchDashboardStatsMock).toHaveBeenCalledWith(
      expect.objectContaining({ simulation: 'simulated' }),
      expect.any(Object),
    ));
  });

  test('releases filter controls while matching dashboard statistics continue warming', async () => {
    fetchDashboardStatsMock.mockImplementation(async (filters?: Record<string, string>) => {
      if (filters?.simulation === 'live') {
        return {
          ...buildDashboardStatsResponse(),
          pending: true,
          retryAfterMs: 10_000,
        };
      }

      return buildDashboardStatsResponse(filters);
    });

    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Total Alerts')).toBeInTheDocument());
    fetchDashboardStatsMock.mockClear();

    await openSimulationQuickFilter();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Toggle Simulation in Mode' }));
    await waitFor(() => expect(fetchDashboardStatsMock).toHaveBeenCalledWith(
      expect.objectContaining({ simulation: 'live' }),
      expect.any(Object),
    ));

    await waitFor(() => expect(
      screen.getByRole('checkbox', { name: 'Toggle Live in Mode' }),
    ).toBeEnabled());
    expect(screen.getByText('Refreshing dashboard...')).toHaveClass('opacity-100');
    expect(screen.getByText('Chart').closest('[aria-disabled="true"]')).toBeNull();
    expect(screen.getByText('Top Countries').closest('[aria-disabled="true"]')).toBeNull();

    await userEvent.click(screen.getByRole('checkbox', { name: 'Toggle Simulation in Mode' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Toggle Live in Mode' }));
    await waitFor(() => expect(fetchDashboardStatsMock).toHaveBeenCalledWith(
      expect.objectContaining({ simulation: 'simulated' }),
      expect.any(Object),
    ));
  });

  test('retries the initial dashboard load after a strict mode abort cleanup', async () => {
    const pendingRequests: Array<{ resolve: (value: ReturnType<typeof buildDashboardStatsResponse>) => void }> = [];
    fetchDashboardStatsMock.mockImplementation((_filters?: Record<string, string>, init?: RequestInit) => (
      new Promise((resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          if (signal.aborted) {
            reject(new Error('aborted'));
            return;
          }
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }

        pendingRequests.push({
          resolve: (value) => resolve(value),
        });
      })
    ));

    render(
      <StrictMode>
        <MemoryRouter>
          <Dashboard />
        </MemoryRouter>
      </StrictMode>,
    );

    await waitFor(() => expect(fetchDashboardStatsMock).toHaveBeenCalledTimes(2));

    const latestRequest = pendingRequests.at(-1);
    expect(latestRequest).toBeDefined();
    latestRequest?.resolve(buildDashboardStatsResponse());

    await waitFor(() => expect(screen.getByText('Total Alerts')).toBeInTheDocument());
  });

  test('retries pending dashboard statistics without remounting the page', async () => {
    const readyStats = createDeferred<ReturnType<typeof buildDashboardStatsResponse>>();
    fetchDashboardStatsMock
      .mockResolvedValueOnce({
        ...buildDashboardStatsResponse(),
        pending: true,
        retryAfterMs: 1,
        totals: {
          alerts: 0,
          decisions: 0,
          simulatedAlerts: 0,
          simulatedDecisions: 0,
        },
        filteredTotals: {
          alerts: 0,
          decisions: 0,
          simulatedAlerts: 0,
          simulatedDecisions: 0,
        },
        topCountries: [],
        topScenarios: [],
        topAS: [],
        topIPs: [],
        topTargets: [],
      })
      .mockReturnValueOnce(readyStats.promise);

    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fetchDashboardStatsMock).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Loading dashboard...')).toBeInTheDocument();
    expect(screen.queryByText('Total Alerts')).not.toBeInTheDocument();
    readyStats.resolve(buildDashboardStatsResponse());
    const alertsCard = await screen.findByText('Total Alerts');
    expect(within(alertsCard.closest('a') as HTMLElement).getByRole('heading', { level: 3 })).toHaveTextContent('2');
    expect(setLastUpdatedMock).not.toHaveBeenCalled();
  });

  test('renders stale dashboard statistics immediately while a remounted page waits for refresh', async () => {
    fetchDashboardStatsMock.mockResolvedValueOnce({
      ...buildDashboardStatsResponse(),
      pending: true,
      stale: true,
      retryAfterMs: 10_000,
    });

    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    const alertsLabel = await screen.findByText('Total Alerts');
    expect(screen.queryByText('Loading dashboard...')).not.toBeInTheDocument();
    expect(within(alertsLabel.closest('a') as HTMLElement)
      .getByRole('heading', { level: 3 })).toHaveTextContent('2');
  });

  test('reloads dashboard totals for a cache refresh even inside the duplicate-request window', async () => {
    const { rerender } = render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    const alertsLabel = await screen.findByText('Total Alerts');
    expect(within(alertsLabel.closest('a') as HTMLElement).getByRole('heading', { level: 3 })).toHaveTextContent('2');

    fetchDashboardStatsMock.mockResolvedValue({
      ...buildDashboardStatsResponse(),
      totals: {
        alerts: 5,
        decisions: 3,
        simulatedAlerts: 2,
        simulatedDecisions: 2,
      },
    });
    setRefreshSignalMock(1);
    rerender(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(within(screen.getByText('Total Alerts').closest('a') as HTMLElement)
        .getByRole('heading', { level: 3 })).toHaveTextContent('5');
    });
    expect(fetchDashboardStatsMock).toHaveBeenCalledTimes(2);
  });

  test('does not rerender visualizations while a background refresh is still pending', async () => {
    const initialStats = buildDashboardStatsResponse();
    fetchDashboardStatsMock
      .mockResolvedValueOnce(initialStats)
      .mockResolvedValueOnce({
        ...initialStats,
        pending: true,
        retryAfterMs: 10_000,
      });
    const stableConfig = await fetchConfigMock();
    fetchConfigMock.mockClear();
    fetchConfigMock.mockImplementation(async () => structuredClone(stableConfig));
    const dateTime = createDateTimeContextValue({ timeZone: null, timeFormat: 'browser', dateFormat: 'browser' });

    const { rerender } = render(
      <DateTimeContext.Provider value={dateTime}>
        <MemoryRouter>
          <Dashboard />
        </MemoryRouter>
      </DateTimeContext.Provider>,
    );
    await waitFor(() => expect(chartSpy).toHaveBeenCalled());
    await waitFor(() => expect(mapSpy).toHaveBeenCalled());
    const chartRenderCount = chartSpy.mock.calls.length;
    const mapRenderCount = mapSpy.mock.calls.length;

    setRefreshSignalMock(1);
    rerender(
      <DateTimeContext.Provider value={dateTime}>
        <MemoryRouter>
          <Dashboard />
        </MemoryRouter>
      </DateTimeContext.Provider>,
    );

    await waitFor(() => expect(fetchDashboardStatsMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByText('Refreshing dashboard...')).toHaveClass('opacity-100'));
    expect(chartSpy).toHaveBeenCalledTimes(chartRenderCount);
    expect(mapSpy).toHaveBeenCalledTimes(mapRenderCount);
  });

  test('does not trigger a duplicate dashboard load when filters change after a refresh signal', async () => {
    setRefreshSignalMock(1);
    const completedLiveLoads: Array<Record<string, string> | undefined> = [];
    fetchDashboardStatsMock.mockImplementation((filters?: Record<string, string>, init?: RequestInit) => (
      new Promise((resolve, reject) => {
        const signal = init?.signal;
        const finishRequest = () => {
          if (signal?.aborted) {
            reject(new Error('aborted'));
            return;
          }

          completedLiveLoads.push(filters);
          resolve(buildDashboardStatsResponse(filters));
        };

        if (signal) {
          if (signal.aborted) {
            reject(new Error('aborted'));
            return;
          }
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }

        queueMicrotask(finishRequest);
      })
    ));

    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Total Alerts')).toBeInTheDocument());
    fetchDashboardStatsMock.mockClear();
    completedLiveLoads.length = 0;
    await openSimulationQuickFilter();
    await userEvent.click(screen.getByRole('checkbox', { name: 'Toggle Simulation in Mode' }));

    await waitFor(() => {
      const alertsCard = screen.getByText('Total Alerts').closest('a');
      expect(alertsCard).not.toBeNull();
      expect(within(alertsCard as HTMLElement).getByRole('heading', { level: 3 })).toHaveTextContent('1');
    });

    expect(completedLiveLoads).toHaveLength(1);
    expect(completedLiveLoads[0]).toMatchObject({ simulation: 'live' });
  });
});
