import { chineseI18nValue, flushDecisionSearchDebounce, getVisibleColumnHeaderNames, toPaginatedDecisions } from './harness';
import { describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import * as api from '../../../lib/api';
import { Decisions } from '../../Decisions';
import { I18nContext } from '../../../lib/i18n';

describe('Decisions page presentation and columns', () => {
  test('keeps selection and access to row actions when switching phone views', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(width < 40rem)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);

    const row = (await screen.findByText('1.2.3.4')).closest('tr')!;
    expect(within(row).getByText('ban')).toBeVisible();
    expect(screen.queryByRole('columnheader', { name: 'Actions' })).toBeNull();
    await userEvent.click(within(row).getByRole('checkbox'));
    await userEvent.click(screen.getByRole('button', { name: 'Compact view' }));
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Delete selected' })).toBeEnabled();
  });

  test('shows only the selected columns in the compact phone view', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(width < 40rem)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      alerts: ['scenario'],
      decisions: ['source', 'expiration', 'as'],
    }));
    render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);

    const row = (await screen.findByText('1.2.3.4')).closest('tr')!;
    expect(within(row).getByText('Hetzner')).toBeVisible();
    expect(within(row).queryByText('ban')).toBeNull();
    expect(within(row).queryByText('ssh-bf')).toBeNull();
  });

  test('remembers the compact phone view of the decisions page', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(width < 40rem)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    window.localStorage.setItem('crowdsec-web-ui:decisions:compact-table', 'false');
    render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);

    await screen.findByText('1.2.3.4');
    expect(screen.getByRole('button', { name: 'Compact view' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeVisible();
  });

  test('ignores the compact view outside phones', async () => {
    window.localStorage.setItem('crowdsec-web-ui:decisions:compact-table', 'true');
    render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);

    await screen.findByText('1.2.3.4');
    expect(screen.queryByRole('button', { name: 'Compact view' })).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeVisible();
  });


  test('pins the actions column', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    const row = (await screen.findByText('1.2.3.4')).closest('tr')!;
    expect(row).toHaveClass('group');
    expect(row.lastElementChild).toHaveClass('lg:sticky', 'lg:end-0');
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toHaveClass('lg:sticky', 'lg:end-0');
  });

  test('hides enforcement actions in read-only mode', async () => {
    vi.mocked(api.fetchConfig).mockResolvedValue({
      lookback_period: '1h',
      lookback_hours: 1,
      lookback_days: 1,
      refresh_interval: 30000,
      current_interval_name: '30s',
      lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
      sync_status: { isSyncing: false, progress: 100, message: 'done', startedAt: null, completedAt: null },
      simulations_enabled: true,
      machine_features_enabled: false,
      origin_features_enabled: false,
      permissions: {
        mode: 'read-only',
        can_manage_enforcement: false,
      },
    });

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('button', { name: 'Add Decision' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete selected' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose decision table columns' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Add Decision' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete selected' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose decision table columns' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete Decision' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete all alerts and decisions for/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Actions' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Select all loaded decisions')).not.toBeInTheDocument();
  });

  const operatorConfig = {
    lookback_period: '1h',
    lookback_hours: 1,
    lookback_days: 1,
    refresh_interval: 30000,
    current_interval_name: '30s',
    lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
    sync_status: { isSyncing: false, progress: 100, message: 'done', startedAt: null, completedAt: null },
    simulations_enabled: true,
    machine_features_enabled: false,
    origin_features_enabled: false,
    permissions: {
      mode: 'operator' as const,
      can_manage_enforcement: false,
      can_delete_decision: true,
      can_manage_settings: false,
    },
  };

  test('lets operators delete single decisions without the other enforcement actions', async () => {
    vi.mocked(api.fetchConfig).mockResolvedValue(operatorConfig);
    vi.mocked(api.deleteDecision).mockResolvedValue({ message: 'Deleted' });

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Add Decision' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete selected' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Select all loaded decisions')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete all alerts and decisions for/i })).not.toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeInTheDocument();

    await userEvent.click(screen.getAllByRole('button', { name: 'Delete Decision' })[0]);
    const deleteDialog = screen.getByRole('dialog', { name: 'Delete Decision?' });
    await userEvent.click(within(deleteDialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.deleteDecision).toHaveBeenCalledTimes(1));
  });

  test('deletes through the decision instance for operators limited to one of several instances', async () => {
    // A limited account sees only its own instance, so the page looks like a single-instance setup.
    vi.mocked(api.fetchConfig).mockResolvedValue({ ...operatorConfig, instances: [{ id: 'edge', name: 'Edge' }] } as never);
    const listDecisions = vi.mocked(api.fetchDecisionsPaginated).getMockImplementation()!;
    vi.mocked(api.fetchDecisionsPaginated).mockImplementation(async (...args) => {
      const result = await listDecisions(...args);
      return { ...result, data: result.data.map((decision) => ({ ...decision, instance_id: 'edge', instance_name: 'Edge' })) };
    });
    vi.mocked(api.deleteDecision).mockResolvedValue({ message: 'Deleted' });

    render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);

    const row = (await screen.findByText('1.2.3.4')).closest('tr')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Delete Decision' }));
    const deleteDialog = screen.getByRole('dialog', { name: 'Delete Decision?' });
    await userEvent.click(within(deleteDialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(api.deleteDecision).toHaveBeenCalledWith('10', 'edge'));
  });

  test('offers operators the single decision delete in the compact phone view', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(width < 40rem)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    vi.mocked(api.fetchConfig).mockResolvedValue(operatorConfig);

    render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);

    const row = (await screen.findByText('1.2.3.4')).closest('tr')!;
    expect(screen.getByRole('button', { name: 'Compact view' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(row).queryByRole('checkbox')).toBeNull();
    expect(within(row).getByRole('button', { name: 'Delete Decision' })).toBeInTheDocument();
  });

  test('localizes country names in the decisions table', async () => {
    render(
      <I18nContext.Provider value={chineseI18nValue}>
        <MemoryRouter initialEntries={['/decisions']}>
          <Decisions />
        </MemoryRouter>
      </I18nContext.Provider>,
    );

    await waitFor(() => expect(screen.getByText('德国')).toBeInTheDocument());
    expect(screen.getByText('美国')).toBeInTheDocument();
    expect(screen.queryByText('Germany')).not.toBeInTheDocument();
    expect(screen.queryByText('United States')).not.toBeInTheDocument();
  });

  test('filters to simulated decisions and shows the simulation badge inline in the scenario column', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions?simulation=simulated']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('5.6.7.8')).toBeInTheDocument());
    expect(screen.queryByText('1.2.3.4')).not.toBeInTheDocument();
    expect(within(screen.getByRole('table')).getByText('Simulation')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear Simulation' })).toBeVisible();
    expect(screen.queryByText('Mode')).not.toBeInTheDocument();
  });

  test('keeps optional columns hidden by default', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    expect(screen.queryByRole('columnheader', { name: 'ID' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Machine' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Origin' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Kind' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Region' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'City' })).not.toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Target' })).toBeInTheDocument();
    expect(screen.queryByText('Berlin')).not.toBeInTheDocument();
    expect(screen.queryByText('State of Berlin')).not.toBeInTheDocument();
  });

  test('shows the linked alert message when the message column is enabled', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      decisions: ['time', 'scenario', 'message', 'source', 'action', 'expiration', 'alert'],
    }));
    vi.mocked(api.fetchDecisionsPaginated).mockImplementation(async (page, pageSize) =>
      toPaginatedDecisions([
        {
          id: 92,
          created_at: '2026-03-23T10:00:00.000Z',
          value: '203.0.113.92',
          message: 'Manual decision from Web UI: noisy scanner',
          expired: false,
          is_duplicate: false,
          detail: { origin: 'cscli', reason: 'manual/web-ui' },
        },
        {
          id: 93,
          created_at: '2026-03-23T09:00:00.000Z',
          value: '203.0.113.93',
          expired: false,
          is_duplicate: false,
          detail: { origin: 'CAPI', reason: 'crowdsecurity/http-probing' },
        },
      ], page, pageSize),
    );

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Message' })).toBeInTheDocument());
    const messageCell = await screen.findByText('noisy scanner');
    expect(messageCell).toHaveAttribute('title', 'noisy scanner');
    expect(screen.queryByText(/Manual decision from Web UI/)).not.toBeInTheDocument();
    const headers = getVisibleColumnHeaderNames();
    expect(headers.indexOf('Message')).toBe(headers.indexOf('Scenario') + 1);
  });

  test('shows the primary target and distinct target count', async () => {
    vi.mocked(api.fetchDecisionsPaginated).mockImplementationOnce(async (page, pageSize) =>
      toPaginatedDecisions([{
        id: 91,
        created_at: '2026-03-23T10:00:00.000Z',
        value: '203.0.113.91',
        expired: false,
        is_duplicate: false,
        detail: {
          origin: 'crowdsec',
          reason: 'crowdsecurity/http-probing',
          target: 'api.example.test',
          target_count: 3,
        },
      }], page, pageSize),
    );

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTitle('api.example.test · 3 distinct targets')).toBeInTheDocument());
    expect(screen.getByText('3')).toBeInTheDocument();
    const headers = getVisibleColumnHeaderNames();
    expect(headers.indexOf('Target')).toBe(headers.indexOf('Expiration') + 1);
  });

  test('counts decision expiration down live from the absolute stop time', async () => {
    const expiresAt = new Date(Date.now() + 2_500).toISOString();
    vi.mocked(api.fetchDecisionsPaginated).mockImplementationOnce(async (page, pageSize) =>
      toPaginatedDecisions([
        {
          id: 10,
          created_at: new Date(Date.now() - 60_000).toISOString(),
          value: '1.2.3.4',
          expired: false,
          is_duplicate: false,
          simulated: false,
          detail: {
            origin: 'manual',
            reason: 'crowdsecurity/ssh-bf',
            country: 'DE',
            as: 'Hetzner',
            action: 'ban',
            duration: '4m10s',
            expiration: expiresAt,
            alert_id: 1,
          },
        },
      ], page, pageSize),
    );

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText(/^[123]s$/)).toBeInTheDocument());
    expect(screen.queryByText('4m10s')).not.toBeInTheDocument();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 2_600));
    });
    await waitFor(() => expect(screen.getByText('0s')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText(/Expired/)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Select decision 10' })).toBeDisabled());
  });

  test('saves decision table columns from the modal', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Choose decision table columns' }));
    await userEvent.click(screen.getByLabelText('ID'));
    await userEvent.click(screen.getByLabelText('Region'));
    await userEvent.click(screen.getByLabelText('City'));
    await userEvent.click(screen.getByLabelText('Machine'));
    await userEvent.click(screen.getByLabelText('Origin'));
    await userEvent.click(screen.getByLabelText('Kind'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'ID' })).toBeInTheDocument());
    expect(getVisibleColumnHeaderNames()[0]).toBe('ID');
    const headers = getVisibleColumnHeaderNames();
    expect(headers.indexOf('Country')).toBeLessThan(headers.indexOf('Region'));
    expect(headers.indexOf('Region')).toBeLessThan(headers.indexOf('City'));
    expect(screen.getByText('State of Berlin')).toBeInTheDocument();
    expect(screen.getByText('Berlin')).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Machine' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Origin' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'Kind' })).toBeInTheDocument();
    expect(screen.getByText('crowdsec')).toBeInTheDocument();
  });

  test('uses saved decision column order', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      decisions: ['source', 'action', 'time', 'alert'],
    }));

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    expect(getVisibleColumnHeaderNames()).toEqual(['IP / Range', 'Action', 'Time', 'Alert', 'Actions']);
  });

  test('shows machine column and allows filtering by machine when enabled', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      decisions: ['time', 'scenario', 'country', 'as', 'source', 'action', 'expiration', 'machine', 'origin', 'alert'],
    }));
    vi.mocked(api.fetchConfig).mockResolvedValue({
      lookback_period: '1h',
      lookback_hours: 1,
      lookback_days: 1,
      refresh_interval: 30000,
      current_interval_name: '30s',
      lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
      sync_status: { isSyncing: false, progress: 100, message: 'done', startedAt: null, completedAt: null },
      simulations_enabled: true,
      machine_features_enabled: true,
      origin_features_enabled: true,
    });

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Machine' })).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('host-a')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Expand search' }));
    fireEvent.change(screen.getByPlaceholderText('Filter decisions...'), { target: { value: 'host-a' } });
    await flushDecisionSearchDebounce();
    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('5.6.7.8')).not.toBeInTheDocument());
  });

  test('shows origin column and allows filtering by origin when enabled', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      decisions: ['time', 'scenario', 'country', 'as', 'source', 'action', 'expiration', 'origin', 'alert'],
    }));
    vi.mocked(api.fetchConfig).mockResolvedValue({
      lookback_period: '1h',
      lookback_hours: 1,
      lookback_days: 1,
      refresh_interval: 30000,
      current_interval_name: '30s',
      lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
      sync_status: { isSyncing: false, progress: 100, message: 'done', startedAt: null, completedAt: null },
      simulations_enabled: true,
      machine_features_enabled: false,
      origin_features_enabled: true,
    });

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Origin' })).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('manual')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('CAPI')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Expand search' }));
    fireEvent.change(screen.getByPlaceholderText('Filter decisions...'), { target: { value: 'manual' } });
    await flushDecisionSearchDebounce();
    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('5.6.7.8')).not.toBeInTheDocument());
  });

});
