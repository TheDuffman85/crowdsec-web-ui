import { createDeferred, installControlledIntersectionObserver, setRefreshSignalMock, toPaginatedAlerts, toPaginatedDecisions } from './harness';
import { describe, expect, test, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import * as api from '../../../lib/api';
import { Alerts } from '../../Alerts';
import type { AlertRecord, AlertSession, AlertSessionsResponse, DecisionListItem, PaginatedResponse, SlimAlert } from '../../../types';

function LocationProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <>
      <output data-testid="location-search">{location.search}</output>
      <button type="button" onClick={() => navigate(-1)}>Browser back</button>
    </>
  );
}

function renderAlerts(initialEntry = '/alerts') {
  const ui = (
    <MemoryRouter initialEntries={[initialEntry]}>
      <Alerts />
      <LocationProbe />
    </MemoryRouter>
  );
  const view = render(ui);
  return { ...view, rerenderSame: () => view.rerender(ui) };
}

function listAlert(id: number, ip = `10.0.0.${id}`): SlimAlert {
  return {
    id,
    created_at: '2026-11-01T13:41:53.000Z',
    scenario: 'crowdsecurity/ssh-bf',
    source: { ip, value: ip },
    target: 'ssh',
    meta_search: '',
    decisions: [],
  };
}

function fullAlert(id: string | number): AlertRecord {
  return { ...listAlert(Number(id)), id, decisions: [], message: '', events: [] };
}

function session(ip: string, latest: SlimAlert, alertCount: number): AlertSession {
  return {
    key: `default\u00000\u0000${ip}\u00002026-11-01T13:41:00.000Z`,
    alert_count: alertCount,
    first_seen: '2026-11-01T13:41:00.000Z',
    last_seen: '2026-11-01T13:41:53.000Z',
    scenario_groups: [],
    scenario_count: 1,
    targets: [],
    target_count: 0,
    decision_summary_partial: false,
    decision_alert_ids: [],
    latest: { ...latest, source: { ip, value: ip } },
  };
}

function sessionsResponse(data: AlertSession[]): AlertSessionsResponse {
  return {
    data,
    pagination: { page: 1, page_size: 50, has_more: false, total_alerts: 39, unfiltered_total_alerts: 39 },
  };
}

function sessionAlerts(alerts: SlimAlert[], page: number, total: number) {
  return {
    data: alerts,
    pagination: { page, page_size: 50, total, total_pages: Math.ceil(total / 50), unfiltered_total: total },
    selectable_ids: [],
  };
}

const details = (id: string | number) => screen.findByRole('dialog', { name: `Alert Details #${id}` });
const locationParams = () => new URLSearchParams(screen.getByTestId('location-search').textContent || '');

async function openRow(text: string) {
  await userEvent.click((await screen.findByText(text)).closest('tr')!);
}

describe('Alerts page details navigation', () => {
  test('moves through the list with the arrow keys and the side buttons', async () => {
    renderAlerts();
    await openRow('1.2.3.4');
    await details(1);

    await userEvent.keyboard('{ArrowRight}');
    await details(2);
    expect(locationParams().get('id')).toBe('2');
    expect(api.fetchAlert).toHaveBeenLastCalledWith('2', 'default');

    await userEvent.click(screen.getByRole('button', { name: 'Next alert' }));
    await details(14302);
    expect(screen.getByRole('button', { name: 'Next alert' })).toBeDisabled();

    await userEvent.keyboard('{ArrowLeft}');
    await details(2);
  });

  test('starts with previous disabled on the first alert', async () => {
    renderAlerts();
    await openRow('1.2.3.4');
    await details(1);

    expect(screen.getByRole('button', { name: 'Previous alert' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next alert' })).toBeEnabled();
  });

  test('does not move with Alt and an arrow key', async () => {
    renderAlerts();
    await openRow('1.2.3.4');
    await details(1);

    await userEvent.keyboard('{Alt>}{ArrowRight}{/Alt}');

    expect(screen.getByRole('dialog', { name: 'Alert Details #1' })).toBeInTheDocument();
  });

  test('closes with a single Back after moving', async () => {
    renderAlerts();
    await openRow('1.2.3.4');
    await details(1);
    await userEvent.keyboard('{ArrowRight}');
    await details(2);
    await userEvent.keyboard('{ArrowRight}');
    await details(14302);

    await userEvent.click(screen.getByRole('button', { name: 'Browser back' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(screen.getByTestId('location-search')).toHaveTextContent('');
  });

  test('keeps the latest alert when an earlier details request finishes last', async () => {
    const firstDetails = createDeferred<AlertRecord>();
    vi.mocked(api.fetchAlert).mockImplementationOnce(() => firstDetails.promise);
    renderAlerts();
    await openRow('1.2.3.4');
    await details(1);

    await userEvent.keyboard('{ArrowRight}');
    await details(2);
    await act(async () => {
      firstDetails.resolve(fullAlert(1));
      await firstDetails.promise;
    });

    expect(screen.getByRole('dialog', { name: 'Alert Details #2' })).toBeInTheDocument();
  });

  test('loads the next page when moving past the last loaded alert', async () => {
    const alerts = Array.from({ length: 51 }, (_, index) => listAlert(index + 1));
    vi.mocked(api.fetchAlertsPaginated).mockImplementation(async (page, pageSize) => toPaginatedAlerts(alerts, page, pageSize));
    vi.mocked(api.fetchAlert).mockImplementation(async (id) => fullAlert(id));
    renderAlerts();
    await openRow('10.0.0.50');
    await details(50);

    await userEvent.keyboard('{ArrowRight}');

    await details(51);
    expect(vi.mocked(api.fetchAlertsPaginated).mock.lastCall?.slice(0, 2)).toEqual([2, 50]);
  });

  test('moves past an alert that the next page repeats', async () => {
    // A new alert shifted the second page, so it starts with the last alert of the first.
    const firstPage = Array.from({ length: 50 }, (_, index) => listAlert(index + 1));
    vi.mocked(api.fetchAlertsPaginated).mockImplementation(async (page) => (page === 1
      ? { ...toPaginatedAlerts([...firstPage, listAlert(51)], 1, 50) }
      : { ...toPaginatedAlerts([...firstPage, listAlert(51)], 2, 50), data: [listAlert(50), listAlert(51)] }));
    vi.mocked(api.fetchAlert).mockImplementation(async (id) => fullAlert(id));
    renderAlerts();
    await openRow('10.0.0.50');
    await details(50);

    await userEvent.keyboard('{ArrowRight}');

    await details(51);
    await userEvent.keyboard('{ArrowLeft}');
    await details(50);
    await userEvent.keyboard('{ArrowLeft}');
    await details(49);
  });

  test('waits for a next page that scrolling already started loading', async () => {
    const triggerIntersection = installControlledIntersectionObserver();
    const alerts = Array.from({ length: 51 }, (_, index) => listAlert(index + 1));
    const secondPage = createDeferred<ReturnType<typeof toPaginatedAlerts>>();
    vi.mocked(api.fetchAlertsPaginated).mockImplementation(async (page, pageSize) => (page === 1
      ? toPaginatedAlerts(alerts, page, pageSize)
      : secondPage.promise));
    vi.mocked(api.fetchAlert).mockImplementation(async (id) => fullAlert(id));
    renderAlerts();
    await screen.findByText('10.0.0.50');
    act(() => triggerIntersection());
    await waitFor(() => expect(vi.mocked(api.fetchAlertsPaginated).mock.lastCall?.[0]).toBe(2));
    await openRow('10.0.0.50');
    await details(50);

    await userEvent.keyboard('{ArrowRight}');
    expect(screen.getByRole('button', { name: 'Next alert' })).toHaveAttribute('aria-busy', 'true');
    await act(async () => {
      secondPage.resolve(toPaginatedAlerts(alerts, 2, 50));
      await secondPage.promise;
    });

    await details(51);
  });

  test('walks an expanded session and continues with the next session', async () => {
    vi.mocked(api.fetchAlertSessionsPaginated).mockResolvedValue(sessionsResponse([
      session('45.138.12.51', listAlert(900), 38),
      session('198.51.100.7', listAlert(800), 1),
    ]));
    vi.mocked(api.fetchAlertsPaginated).mockResolvedValueOnce(sessionAlerts([listAlert(3), listAlert(2)], 1, 2));
    vi.mocked(api.fetchAlert).mockImplementation(async (id) => fullAlert(id));
    renderAlerts('/alerts?group=ip');
    await userEvent.click(await screen.findByText('38 alert(s) over <1m'));
    await openRow('10.0.0.3');
    await details(3);

    await userEvent.keyboard('{ArrowRight}');
    await details(2);
    await userEvent.keyboard('{ArrowRight}');
    await details(800);
  });

  test('loads more alerts of an expanded session before moving on', async () => {
    vi.mocked(api.fetchAlertSessionsPaginated).mockResolvedValue(sessionsResponse([session('45.138.12.51', listAlert(900), 38)]));
    vi.mocked(api.fetchAlertsPaginated)
      .mockResolvedValueOnce(sessionAlerts([listAlert(3), listAlert(2)], 1, 3))
      .mockResolvedValueOnce(sessionAlerts([listAlert(1)], 2, 3));
    vi.mocked(api.fetchAlert).mockImplementation(async (id) => fullAlert(id));
    renderAlerts('/alerts?group=ip');
    await userEvent.click(await screen.findByText('38 alert(s) over <1m'));
    await openRow('10.0.0.2');
    await details(2);

    await userEvent.keyboard('{ArrowRight}');

    await details(1);
    expect(vi.mocked(api.fetchAlertsPaginated).mock.lastCall?.[0]).toBe(2);
  });

  test('keeps the decisions of the alert moved to when the previous alert answers last', async () => {
    const decision = (id: number, alertId: number, value: string): DecisionListItem => ({
      id,
      created_at: '2026-11-01T13:41:53.000Z',
      value,
      expired: false,
      is_duplicate: false,
      simulated: false,
      detail: { origin: 'crowdsec', type: 'ban', reason: 'crowdsecurity/ssh-bf', action: 'ban', duration: '4h', expiration: '2030-01-01T00:00:00.000Z', alert_id: alertId },
    });
    const firstAlertDecisions = createDeferred<PaginatedResponse<DecisionListItem>>();
    vi.mocked(api.fetchDecisionsPaginated).mockImplementation(async (_page, pageSize, filters) => (filters?.alert_id === '1'
      ? firstAlertDecisions.promise
      : toPaginatedDecisions([decision(9002, 2, '198.51.100.2')], 1, pageSize)));
    vi.mocked(api.fetchAlertsPaginated).mockImplementation(async (page, pageSize) => toPaginatedAlerts([listAlert(1), listAlert(2)], page, pageSize));
    vi.mocked(api.fetchAlert).mockImplementation(async (id) => fullAlert(id));
    renderAlerts();
    await openRow('10.0.0.1');
    await details(1);
    await waitFor(() => expect(vi.mocked(api.fetchDecisionsPaginated).mock.lastCall?.[2]?.alert_id).toBe('1'));

    await userEvent.keyboard('{ArrowRight}');
    const dialog = await details(2);
    expect(await within(dialog).findByText('198.51.100.2')).toBeInTheDocument();
    await act(async () => {
      firstAlertDecisions.resolve(toPaginatedDecisions([decision(9001, 1, '203.0.113.1'), decision(9003, 1, '203.0.113.3')]));
      await firstAlertDecisions.promise;
    });

    expect(within(dialog).getByText('198.51.100.2')).toBeInTheDocument();
    expect(within(dialog).queryByText('203.0.113.1')).not.toBeInTheDocument();
  });

  test('moves a linked alert to the new id so a refresh stays on it', async () => {
    vi.mocked(api.fetchAlert).mockImplementation(async (id) => fullAlert(id));
    const view = renderAlerts('/alerts?id=1');
    await details(1);
    expect(await screen.findByRole('button', { name: 'Next alert' })).toBeEnabled();

    await userEvent.keyboard('{ArrowRight}');

    await details(2);
    expect(locationParams().get('id')).toBe('2');
    const detailLoads = vi.mocked(api.fetchAlert).mock.calls.length;
    setRefreshSignalMock(1);
    view.rerenderSame();
    await waitFor(() => expect(vi.mocked(api.fetchAlert).mock.calls.length).toBeGreaterThan(detailLoads));
    expect(vi.mocked(api.fetchAlert).mock.lastCall?.[0]).toBe('2');
    expect(await details(2)).toBeInTheDocument();
  });

  test('hides the arrows for an alert that is not in the list', async () => {
    vi.mocked(api.fetchAlert).mockImplementation(async (id) => fullAlert(id));
    renderAlerts('/alerts?id=999');
    const dialog = await details(999);
    expect((await within(dialog).findAllByText('10.0.0.999')).length).toBeGreaterThan(0);

    expect(screen.queryByRole('button', { name: 'Next alert' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Previous alert' })).not.toBeInTheDocument();
  });
});
