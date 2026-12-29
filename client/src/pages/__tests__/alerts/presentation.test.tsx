import { chineseI18nValue, createDefaultConfigResponse, getVisibleColumnHeaderNames, installDefaultExternalLinks, toPaginatedAlerts } from './harness';
import { describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import * as api from '../../../lib/api';
import { Alerts } from '../../Alerts';
import { I18nContext } from '../../../lib/i18n';
import { type SlimAlert } from '../../../types';

describe('Alerts page presentation and columns', () => {
  test('keeps selection and access to the full table in the compact phone view', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(width < 40rem)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    render(<MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>);

    const row = (await screen.findByText('1.2.3.4')).closest('tr')!;
    expect(within(row).getByText('ssh-bf')).toBeVisible();
    expect(within(row).getByText('Hetzner')).toBeVisible();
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
      alerts: ['scenario', 'source', 'city'],
      decisions: ['source'],
    }));
    render(<MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>);

    const row = (await screen.findByText('1.2.3.4')).closest('tr')!;
    expect(within(row).getByText('ssh-bf')).toBeVisible();
    expect(within(row).getByText('Berlin')).toBeVisible();
    expect(within(row).queryByText('Hetzner')).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Scenario' })).toBeVisible();
  });

  test('remembers the compact phone view of the alerts page', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(width < 40rem)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    const { unmount } = render(<MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>);
    await screen.findByText('1.2.3.4');
    await userEvent.click(screen.getByRole('button', { name: 'Compact view' }));
    expect(window.localStorage.getItem('crowdsec-web-ui:alerts:compact-table')).toBe('false');
    expect(window.localStorage.getItem('crowdsec-web-ui:decisions:compact-table')).toBeNull();
    unmount();

    render(<MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>);
    await screen.findByText('1.2.3.4');
    expect(screen.getByRole('button', { name: 'Compact view' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeVisible();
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
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('button', { name: 'Delete selected' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete Alert' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Decision' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose alert table columns' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Delete selected' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete Alert' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add Decision' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose alert table columns' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Delete all alerts and decisions for/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Actions' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Select all loaded alerts')).not.toBeInTheDocument();
    await userEvent.click(screen.getByText('1.2.3.4').closest('tr')!);
    const details = await screen.findByRole('dialog', { name: 'Alert Details #1' });
    expect(within(details).queryByRole('button', { name: 'Add Decision' })).not.toBeInTheDocument();
  });

  test('localizes country names in the alert table and alert details', async () => {
    render(
      <I18nContext.Provider value={chineseI18nValue}>
        <MemoryRouter initialEntries={['/alerts?id=2']}>
          <Alerts />
        </MemoryRouter>
      </I18nContext.Provider>,
    );

    await screen.findByText(/^Captured at /);
    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    expect(screen.getByText('德国')).toBeInTheDocument();
    expect(screen.getAllByText('美国')).toHaveLength(2);
    expect(screen.queryByText('Germany')).not.toBeInTheDocument();
    expect(screen.queryByText('United States')).not.toBeInTheDocument();
  });

  test('shows simulated alerts with an inline scenario badge and standard decision actions', async () => {
    render(
      <MemoryRouter initialEntries={['/alerts?simulation=simulated']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Active: 1')).toBeInTheDocument());
    expect(within(screen.getByRole('table')).getByText('Simulation')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear Simulation' })).toBeVisible();
    expect(screen.queryByText('Simulation Mode')).not.toBeInTheDocument();
  });

  test('keeps optional columns hidden by default', async () => {
    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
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

  test('saves alert table columns from the modal', async () => {
    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    await userEvent.click(screen.getByLabelText('ID'));
    await userEvent.click(screen.getByLabelText('Region'));
    await userEvent.click(screen.getByLabelText('City'));
    await userEvent.click(screen.getByLabelText('Machine'));
    await userEvent.click(screen.getByLabelText('Origin'));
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
  });

  test('uses saved alert column order', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      alerts: ['source', 'time', 'decisions', 'scenario'],
    }));

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    expect(getVisibleColumnHeaderNames()).toEqual(['IP / Range', 'Time', 'Decisions', 'Scenario', 'Actions']);
  });

  test('keeps unsaved column edits local to the modal until save', async () => {
    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    await userEvent.click(screen.getByLabelText('ID'));
    expect(screen.getByLabelText('ID')).toBeChecked();

    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('columnheader', { name: 'ID' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    expect(screen.getByLabelText('ID')).not.toBeChecked();
  });

  test('resets alert column visibility and order to defaults', async () => {
    window.localStorage.setItem(
      'crowdsec-web-ui:alerts:table-column-order',
      JSON.stringify(['source', 'id', 'machine', 'origin', 'time', 'scenario', 'country', 'as', 'decisions']),
    );

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    await userEvent.click(screen.getByLabelText('ID'));
    await userEvent.click(screen.getByLabelText('Machine'));
    await userEvent.click(screen.getByLabelText('Origin'));
    expect(screen.getByLabelText('ID')).toBeChecked();
    expect(screen.getByLabelText('Machine')).toBeChecked();
    expect(screen.getByLabelText('Origin')).toBeChecked();

    await userEvent.click(screen.getByRole('button', { name: 'Reset defaults' }));

    expect(screen.getByLabelText('ID')).not.toBeChecked();
    expect(screen.getByLabelText('Machine')).not.toBeChecked();
    expect(screen.getByLabelText('Origin')).not.toBeChecked();

    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(getVisibleColumnHeaderNames()).toEqual(['Time', 'Scenario', 'Country', 'AS', 'IP / Range', 'Target', 'Decisions', 'Actions']));
    expect(JSON.parse(window.localStorage.getItem('crowdsec-web-ui:alerts:table-column-order') || '[]'))
      .toEqual(['id', 'instance', 'time', 'scenario', 'message', 'kind', 'country', 'region', 'city', 'as', 'source', 'target', 'machine', 'origin', 'decisions']);
  });

  test('resets custom column widths from the columns modal when saved', async () => {
    const storageKey = 'crowdsec-web-ui:alerts:table-column-widths';
    const storedWidths = JSON.stringify({ time: 150, scenario: 300 });
    window.localStorage.setItem(storageKey, storedWidths);

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    const table = screen.getAllByRole('table')[0] as HTMLTableElement;
    expect(table).toHaveAttribute('data-column-widths', 'fixed');

    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    await userEvent.click(screen.getByRole('button', { name: 'Reset widths' }));
    expect(screen.getByRole('button', { name: 'Reset widths' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(window.localStorage.getItem(storageKey)).toBe(storedWidths);

    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    await userEvent.click(screen.getByRole('button', { name: 'Reset widths' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(window.localStorage.getItem(storageKey)).toBeNull());
    expect(table).not.toHaveAttribute('data-column-widths');

    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    expect(screen.queryByRole('button', { name: 'Reset widths' })).not.toBeInTheDocument();
  });

  test('reset defaults in the columns modal also resets custom column widths', async () => {
    const storageKey = 'crowdsec-web-ui:alerts:table-column-widths';
    window.localStorage.setItem(storageKey, JSON.stringify({ scenario: 300 }));

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    await userEvent.click(screen.getByRole('button', { name: 'Reset defaults' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(window.localStorage.getItem(storageKey)).toBeNull());
  });

  test('shows the alert message when the message column is enabled', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      alerts: ['time', 'scenario', 'message', 'source', 'decisions'],
    }));
    vi.mocked(api.fetchAlertsPaginated).mockImplementationOnce(async (page, pageSize) => toPaginatedAlerts([
      {
        id: 401,
        created_at: '2026-11-10T15:52:18.000Z',
        scenario: 'manual/web-ui',
        message: 'Manual decision from Web UI: noisy scanner',
        source: { ip: '198.51.100.40', value: '198.51.100.40', scope: 'Ip' },
        meta_search: '',
        decisions: [],
      },
      {
        id: 402,
        created_at: '2026-11-10T15:50:00.000Z',
        scenario: 'crowdsecurity/ssh-bf',
        message: "Ip 198.51.100.41 performed 'crowdsecurity/ssh-bf' (6 events over 2s)",
        source: { ip: '198.51.100.41', value: '198.51.100.41', scope: 'Ip' },
        meta_search: '',
        decisions: [],
      },
    ], page, pageSize));

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('noisy scanner')).toBeInTheDocument());
    expect(screen.getByText('noisy scanner')).toHaveAttribute('title', 'noisy scanner');
    expect(screen.queryByText(/Manual decision from Web UI/)).not.toBeInTheDocument();
    expect(screen.getByText("Ip 198.51.100.41 performed 'crowdsecurity/ssh-bf' (6 events over 2s)")).toBeInTheDocument();
    const headers = getVisibleColumnHeaderNames();
    expect(headers.indexOf('Message')).toBe(headers.indexOf('Scenario') + 1);
  });

  test('shows blocklist alerts with a placeholder source as an aggregate without IP actions', async () => {
    vi.mocked(api.fetchAlertsPaginated).mockImplementationOnce(async (page, pageSize) => toPaginatedAlerts([{
      id: 323,
      created_at: '2026-11-10T15:52:18.000Z',
      scenario: 'external/blocklist (AbuseIPDB)',
      source: { ip: '0.0.0.0', value: '0.0.0.0', scope: 'Ip' },
      target: 'blocklist (AbuseIPDB)',
      meta_search: '',
      decisions: [],
      decision_summary: { origins: ['cscli'], active_count: 54, expired_count: 0, simulated_active_count: 0, simulated_expired_count: 0 },
    }], page, pageSize));
    vi.mocked(api.fetchAlert).mockResolvedValueOnce({
      id: 323,
      created_at: '2026-11-10T15:52:18.000Z',
      scenario: 'external/blocklist (AbuseIPDB)',
      source: { ip: '0.0.0.0', value: '0.0.0.0', scope: 'Ip' },
      target: 'blocklist (AbuseIPDB)',
      decisions: [
        { id: 1, value: '198.51.100.1', type: 'ban' },
        { id: 2, value: '198.51.100.2', type: 'ban' },
      ],
      events: [],
    });

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    const cell = await screen.findByText('Aggregate (54)');
    expect(screen.queryByText('0.0.0.0')).not.toBeInTheDocument();
    const row = cell.closest('tr')!;
    expect(within(row).queryByRole('button', { name: 'Add Decision' })).not.toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /Delete all alerts and decisions for/i })).not.toBeInTheDocument();

    await userEvent.click(cell);
    const details = await screen.findByRole('dialog', { name: 'Alert Details #323' });
    expect(within(details).getByText('Aggregate (2)')).toBeInTheDocument();
    expect(within(details).queryByRole('link', { name: '0.0.0.0' })).not.toBeInTheDocument();
  });

  test('shows the primary target, distinct target count, and target detail card', async () => {
    installDefaultExternalLinks();
    vi.mocked(api.fetchAlertsPaginated).mockImplementationOnce(async (page, pageSize) => toPaginatedAlerts([{
      id: 91,
      created_at: '2026-03-23T10:00:00.000Z',
      scenario: 'crowdsecurity/http-probing',
      source: { ip: '203.0.113.91', cn: 'DE' },
      target: 'api.example.test',
      target_count: 3,
      meta_search: '',
      decisions: [],
    }], page, pageSize));
    vi.mocked(api.fetchAlert).mockResolvedValueOnce({
      id: 91,
      created_at: '2026-03-23T10:00:00.000Z',
      scenario: 'crowdsecurity/http-probing',
      source: { ip: '203.0.113.91', cn: 'DE' },
      target: 'api.example.test',
      target_count: 3,
      decisions: [],
      events: [],
    });

    render(
      <MemoryRouter initialEntries={['/alerts?instance=default']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTitle('api.example.test · 3 distinct targets')).toBeInTheDocument());
    await userEvent.click(screen.getByText('203.0.113.91'));
    await screen.findByText(/^Captured at /);
    expect(screen.getAllByTitle('api.example.test · 3 distinct targets')).toHaveLength(2);
    expect(screen.getAllByText('3')).toHaveLength(2);
    const detailsDialog = screen.getByRole('dialog', { name: 'Alert Details #91' });
    const sourceHeading = within(detailsDialog).getByText('IP / Range');
    const targetHeading = within(detailsDialog).getByText('Target');
    expect(sourceHeading.compareDocumentPosition(targetHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const sourceCard = sourceHeading.parentElement;
    const sourceLink = within(detailsDialog).getByRole('link', { name: '203.0.113.91' });
    const targetDisplay = within(detailsDialog).getByTitle('api.example.test · 3 distinct targets');
    expect(sourceCard).toHaveClass('min-w-0', 'overflow-hidden');
    expect(sourceLink).toHaveClass('min-w-0', 'max-w-full', 'overflow-hidden');
    expect(sourceLink.querySelector('span')).toHaveClass('truncate');
    expect(targetHeading.parentElement).toHaveClass('min-w-0', 'overflow-hidden');
    expect(targetDisplay.querySelector('span')).toHaveClass('truncate');
  });

  test('keeps saved order for hidden alert columns when they are enabled later', async () => {
    window.localStorage.setItem(
      'crowdsec-web-ui:alerts:table-column-order',
      JSON.stringify(['time', 'scenario', 'country', 'as', 'source', 'id', 'decisions', 'machine', 'origin']),
    );

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());

    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    await userEvent.click(screen.getByLabelText('ID'));
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'ID' })).toBeInTheDocument());
    const headers = getVisibleColumnHeaderNames();
    expect(headers.indexOf('IP / Range')).toBeLessThan(headers.indexOf('ID'));
    expect(headers.indexOf('ID')).toBeLessThan(headers.indexOf('Decisions'));
  });

  test('migrates legacy split alert column preferences to one layout', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      alerts: {
        desktop: ['id', 'source'],
        mobile: ['id', 'source'],
      },
      decisions: {
        mobile: ['source', 'alert'],
      },
    }));

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    expect(screen.getByRole('columnheader', { name: 'ID' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: 'IP / Range' })).toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Scenario' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Choose alert table columns' }));
    expect(screen.getByText('Column choices are saved in this browser.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'mobile' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'desktop' })).not.toBeInTheDocument();
  });

  test('shows machine column and detail card when the column is enabled', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      alerts: ['time', 'scenario', 'country', 'as', 'source', 'machine', 'decisions'],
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
      origin_features_enabled: false,
    });
    vi.mocked(api.fetchAlert).mockResolvedValueOnce({
      id: 1,
      created_at: '2026-03-23T10:00:00.000Z',
      scenario: 'crowdsecurity/ssh-bf',
      machine_id: 'machine-1',
      machine_alias: 'host-a',
      source: { ip: '1.2.3.4', value: '1.2.3.4', cn: 'DE', as_name: 'Hetzner' },
      target: 'ssh',
      message: 'Alert with machine alias',
      simulated: false,
      decisions: [{ id: 10, value: '1.2.3.4', type: 'ban', simulated: false, expired: false }],
      events: [],
    });

    render(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    await screen.findByText(/^Captured at /);
    await waitFor(() => expect(screen.getAllByText('host-a').length).toBeGreaterThan(1));
    expect(screen.getAllByText('Machine').length).toBeGreaterThan(1);
  });

  test('shows the instance in alert details only when multiple instances are configured', async () => {
    installDefaultExternalLinks();
    const config = createDefaultConfigResponse();
    vi.mocked(api.fetchConfig).mockResolvedValue({
      ...config,
      instances: [
        { id: 'primary', name: 'Primary', lapi_status: config.lapi_status, sync_status: config.sync_status, prometheus: [] },
        { id: 'branch', name: 'Branch Office', lapi_status: config.lapi_status, sync_status: config.sync_status, prometheus: [] },
      ],
    });
    vi.mocked(api.fetchAlert).mockResolvedValueOnce({
      id: 1,
      instance_id: 'branch',
      instance_name: 'Branch Office',
      created_at: '2026-03-23T10:00:00.000Z',
      scenario: 'crowdsecurity/ssh-bf',
      source: { ip: '1.2.3.4', value: '1.2.3.4', cn: 'DE', as_name: 'Hetzner' },
      target: 'ssh',
      simulated: false,
      decisions: [],
      events: [],
    });

    render(
      <MemoryRouter initialEntries={['/alerts?id=1&instance=branch']}>
        <Alerts />
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Alert Details #1' });
    await within(dialog).findByText(/^Captured at /);
    expect(within(dialog).getByText('Instance')).toHaveClass('text-xs', 'text-gray-500', 'dark:text-gray-400');
    expect(within(dialog).getByText('Branch Office')).toHaveClass('text-lg', 'font-medium', 'text-gray-900', 'dark:text-gray-100');
    expect(within(dialog).getByText('ssh-bf')).toHaveClass('text-lg', 'font-medium', 'text-gray-900', 'dark:text-gray-100');
    expect(within(dialog).getByRole('link', { name: '1.2.3.4' })).toHaveClass('text-lg', 'font-medium', 'text-gray-900', 'dark:text-gray-100');
  });

  test('omits the instance from alert details for a single configured instance', async () => {
    const config = createDefaultConfigResponse();
    vi.mocked(api.fetchConfig).mockResolvedValue({
      ...config,
      instances: [
        { id: 'primary', name: 'Primary', lapi_status: config.lapi_status, sync_status: config.sync_status, prometheus: [] },
      ],
    });
    vi.mocked(api.fetchAlert).mockResolvedValueOnce({
      id: 1,
      instance_id: 'primary',
      instance_name: 'Primary',
      created_at: '2026-03-23T10:00:00.000Z',
      scenario: 'crowdsecurity/ssh-bf',
      source: { ip: '1.2.3.4', value: '1.2.3.4', cn: 'DE', as_name: 'Hetzner' },
      target: 'ssh',
      simulated: false,
      decisions: [],
      events: [],
    });

    render(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Alert Details #1' });
    expect(within(dialog).queryByText('Instance')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Primary')).not.toBeInTheDocument();
  });

  test('shows origin column, renders mixed origins, and filters alerts by origin when enabled', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      alerts: ['time', 'scenario', 'country', 'as', 'source', 'origin', 'decisions'],
    }));
    const originAlerts: SlimAlert[] = [
      {
        id: 1,
        created_at: '2026-03-23T10:00:00.000Z',
        scenario: 'crowdsecurity/ssh-bf',
        source: { ip: '1.2.3.4', value: '1.2.3.4', cn: 'DE', as_name: 'Hetzner' },
        target: 'ssh',
        meta_search: 'ssh',
        decisions: [],
        decision_summary: {
          origins: ['CAPI', 'manual'],
          active_count: 2,
          expired_count: 0,
          simulated_active_count: 0,
          simulated_expired_count: 0,
        },
      },
      {
        id: 2,
        created_at: '2026-03-23T11:00:00.000Z',
        scenario: 'crowdsecurity/nginx-bf',
        source: { ip: '5.6.7.8', value: '5.6.7.8', cn: 'US', as_name: 'AWS' },
        target: 'nginx',
        meta_search: 'nginx',
        decisions: [],
        decision_summary: {
          origins: ['crowdsec'],
          active_count: 1,
          expired_count: 0,
          simulated_active_count: 0,
          simulated_expired_count: 0,
        },
      },
    ];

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
    vi.mocked(api.fetchAlertsPaginated).mockImplementation(async (page, pageSize, filters) => {
      const query = (filters?.q || '').toLowerCase();
      const filteredAlerts = query
        ? originAlerts.filter((alert) => alert.decision_summary?.origins.some((origin) => origin.toLowerCase().includes(query)))
        : originAlerts;
      return toPaginatedAlerts(filteredAlerts, page, pageSize, originAlerts.length);
    });

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole('columnheader', { name: 'Origin' })).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('Mixed')).toBeInTheDocument());
    expect(screen.getByText('crowdsec')).toBeInTheDocument();
    expect(screen.getByText('Active: 2')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Expand search' }));
    await userEvent.type(screen.getByPlaceholderText('Filter alerts...'), 'capi');

    await waitFor(() => expect(screen.getByText('Mixed')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('crowdsec')).not.toBeInTheDocument());
  });

});
