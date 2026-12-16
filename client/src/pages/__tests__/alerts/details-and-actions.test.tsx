import { installControlledIntersectionObserver, largeDecisionList, setRefreshSignalMock, toPaginatedAlerts, toPaginatedDecisions } from './harness';
import { describe, expect, test, vi } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import * as api from '../../../lib/api';
import { Alerts } from '../../Alerts';
import { type DecisionListItem, type SlimAlert } from '../../../types';

describe('Alerts page details and actions', () => {
  test('recognizes eventless AppSec alerts from their first-class kind', async () => {
    vi.mocked(api.fetchAlert).mockResolvedValueOnce({
      id: 1,
      created_at: '2026-03-23T11:00:00.000Z',
      scenario: 'crowdsecurity/appsec-native',
      kind: 'waf',
      source: { ip: '1.2.3.4' },
      message: '',
      decisions: [],
      events: [],
    });

    render(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    expect(await screen.findByText('AppSec / WAF')).toBeInTheDocument();
  });

  test('marks the source of an alert as allowlisted on the alert instance', async () => {
    vi.mocked(api.fetchAlert).mockResolvedValueOnce({
      id: 1,
      instance_id: 'east',
      created_at: '2026-03-23T11:00:00.000Z',
      scenario: 'crowdsecurity/ssh-bf',
      source: { ip: '10.1.2.3', value: '10.1.2.3' },
      message: '',
      decisions: [],
      events: [],
    });
    vi.mocked(api.checkAllowlist).mockImplementationOnce(async (value) => ({
      value,
      allowlisted: true,
      results: [{ instance_id: 'east', instance_name: 'EAST', status: 'available', allowlisted: true, reason: '10.0.0.0/8 from office' }],
    }));

    render(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Allowlisted')).toBeInTheDocument();
    expect(within(dialog).getByText('10.0.0.0/8 from office')).toBeInTheDocument();
    expect(api.checkAllowlist).toHaveBeenCalledWith('10.1.2.3', 'east');
  });

  test('shows alert contexts as an expanded metadata section', async () => {
    vi.mocked(api.fetchAlert).mockResolvedValueOnce({
      id: 1,
      created_at: '2026-03-23T11:00:00.000Z',
      scenario: 'crowdsecurity/vpatch-git-config',
      source: { ip: '1.2.3.4' },
      message: 'WAF block: crowdsecurity/vpatch-git-config from 1.2.3.4',
      decisions: [],
      events: [{
        timestamp: '2026-03-23T11:00:00.000Z',
        meta: [
          { key: 'service', value: 'http' },
          { key: 'rule_name', value: 'crowdsecurity/vpatch-git-config' },
          { key: 'matched_zones', value: 'REQUEST_FILENAME' },
        ],
      }],
      meta: [
        { key: 'host', value: 'example.test' },
        { key: 'host', value: 'alternate.test' },
        { key: 'details', value: { protected: true } },
        { key: 'enabled', value: false },
        { key: 'target_uri', value: '["/one","/two","/three","/four","/five","/six","/seven"]' },
        { key: 'empty', value: '   ' },
      ],
    });

    render(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Context')).toBeInTheDocument());
    const wafBadge = screen.getByText('AppSec / WAF');
    expect(wafBadge).toHaveClass('bg-red-100', 'text-red-800');
    expect(wafBadge.closest('div.rounded-lg')).toHaveClass('border-red-200', 'bg-red-50');
    expect(screen.getAllByText('host')).toHaveLength(2);
    expect(screen.getByText('example.test')).toBeInTheDocument();
    expect(screen.getByText('alternate.test')).toBeInTheDocument();
    expect(screen.getByText('{"protected":true}')).toBeInTheDocument();
    expect(screen.getByText('false')).toBeInTheDocument();
    expect(screen.getByText('/one')).toBeInTheDocument();
    expect(screen.getByText('/five')).toBeInTheDocument();
    expect(screen.queryByText('/six')).not.toBeInTheDocument();
    expect(screen.queryByText('/seven')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Show all 7 values (2 more)' }));
    expect(screen.getByText('/six')).toBeInTheDocument();
    expect(screen.getByText('/seven')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'Show first 5 values' }));
    expect(screen.queryByText('/six')).not.toBeInTheDocument();

    const eventsToggle = screen.getByRole('button', { name: 'Events (1)' });
    expect(eventsToggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(eventsToggle);
    expect(eventsToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getAllByText('AppSec / WAF')).toHaveLength(1);
    const eventToggle = screen.getByRole('button', { name: '#1' });
    expect(eventToggle).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(eventToggle);
    expect(eventToggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('service')).toBeInTheDocument();
    expect(screen.getByText('rule_name')).toBeInTheDocument();
    expect(screen.getByText('matched_zones')).toBeInTheDocument();

    const contextHeading = screen.getByText('Context');
    const decisionsHeading = screen.getByText('Decisions Taken');
    expect(decisionsHeading.compareDocumentPosition(contextHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByText('empty')).not.toBeInTheDocument();
    vi.mocked(api.fetchDecisionsPaginated).mockClear();
  });

  test('orders context and event fields as saved in the field order dialog', async () => {
    vi.mocked(api.fetchAlert).mockResolvedValueOnce({
      id: 1,
      created_at: '2026-03-23T11:00:00.000Z',
      scenario: 'crowdsecurity/http-probing',
      source: { ip: '1.2.3.4' },
      message: '',
      decisions: [],
      events: [{
        timestamp: '2026-03-23T11:00:00.000Z',
        meta: [
          { key: 'http_verb', value: 'GET' },
          { key: 'service', value: 'http' },
          { key: 'target_uri', value: '/admin' },
        ],
      }],
      meta: [
        { key: 'service', value: 'http' },
        { key: 'target_uri', value: '/admin' },
      ],
    });

    render(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    const details = await screen.findByRole('dialog');
    await within(details).findByText('Context');
    const termsIn = (element: Element) => Array.from(element.querySelectorAll('dt')).map((term) => term.textContent);
    expect(termsIn(details)).toEqual(['service', 'target_uri']);

    const [openFieldOrder] = within(details).getAllByRole('button', { name: 'Customize field order' });
    await userEvent.click(openFieldOrder);
    const fieldOrder = screen.getByRole('dialog', { name: 'Field order' });
    within(fieldOrder).getByRole('button', { name: 'Drag to reorder target_uri' }).focus();
    await userEvent.keyboard('{ArrowUp}{ArrowUp}');
    await userEvent.click(within(fieldOrder).getByRole('button', { name: 'Save' }));
    expect(screen.queryByRole('dialog', { name: 'Field order' })).not.toBeInTheDocument();

    expect(termsIn(details)).toEqual(['target_uri', 'service']);
    await userEvent.click(within(details).getByRole('button', { name: 'Events (1)' }));
    await userEvent.click(within(details).getByRole('button', { name: '#1' }));
    expect(termsIn(details)).toEqual(['target_uri', 'service', 'Timestamp', 'target_uri', 'http_verb', 'service']);
  });

  test('streams large decision lists inside alert details', async () => {
    const triggerIntersection = installControlledIntersectionObserver();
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
    });
    vi.mocked(api.fetchAlertsPaginated).mockImplementation(async (page, pageSize) =>
      toPaginatedAlerts([
        {
          id: 1,
          created_at: '2026-03-23T11:00:00.000Z',
          scenario: 'crowdsecurity/community-blocklist',
          source: { value: 'community-blocklist' },
          target: 'blocklist',
          meta_search: 'community-blocklist',
          decisions: [],
        },
      ], page, pageSize, 1),
    );
    const fetchAlertMock = vi.mocked(api.fetchAlert);
    fetchAlertMock.mockResolvedValueOnce({
      id: 1,
      created_at: '2026-03-23T11:00:00.000Z',
      scenario: 'crowdsecurity/community-blocklist',
      source: { value: 'community-blocklist' },
      decisions: [],
      events: [],
    });
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated).mockImplementation(async (page, pageSize, filters) => {
      expect(filters).toEqual(expect.objectContaining({
        alert_id: '1',
        include_expired: 'true',
      }));

      const decisions: DecisionListItem[] = largeDecisionList.map((decision) => ({
        id: decision.id,
        created_at: '2026-03-23T11:00:00.000Z',
        value: decision.value,
        expired: false,
        is_duplicate: false,
        simulated: false,
        detail: {
          origin: decision.origin || 'CAPI',
          type: decision.type,
          reason: 'crowdsecurity/community-blocklist',
          action: decision.type,
          duration: decision.duration,
          expiration: '2030-01-01T00:00:00.000Z',
          alert_id: 1,
        },
      }));

      return toPaginatedDecisions(decisions, page, pageSize);
    });

    render(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Alert Details #1')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('Showing 50 of 75')).toBeInTheDocument());
    expect(fetchDecisionsPaginatedMock.mock.calls.map(([page]) => page)).toEqual([1]);
    expect(screen.getByText('#1000')).toBeInTheDocument();
    expect(screen.queryByText('#1074')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Load 50 more decisions/i })).not.toBeInTheDocument();

    await act(async () => {
      triggerIntersection();
    });

    await waitFor(() => expect(screen.getByText('#1074')).toBeInTheDocument());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchDecisionsPaginatedMock.mock.calls.map(([page]) => page)).toEqual([1, 2]);
  });

  test('refreshes alert detail decisions for the same open alert during data refresh', async () => {
    const fetchAlertMock = vi.mocked(api.fetchAlert);
    fetchAlertMock
      .mockResolvedValueOnce({
        id: 1,
        created_at: '2026-03-23T11:00:00.000Z',
        scenario: 'crowdsecurity/ssh-bf',
        source: { ip: '1.2.3.4', value: '1.2.3.4', cn: 'DE', as_name: 'Hetzner' },
        target: 'ssh',
        message: 'Initial alert',
        simulated: false,
        decisions: [{ id: 10, value: '1.2.3.4', type: 'ban', simulated: false, expired: false }],
        events: [],
      })
      .mockResolvedValueOnce({
        id: 1,
        created_at: '2026-03-23T11:00:00.000Z',
        scenario: 'crowdsecurity/ssh-bf',
        source: { ip: '1.2.3.4', value: '1.2.3.4', cn: 'DE', as_name: 'Hetzner' },
        target: 'ssh',
        message: 'Refreshed alert',
        simulated: false,
        decisions: [
          { id: 10, value: '1.2.3.4', type: 'ban', simulated: false, expired: false },
          { id: 11, value: '1.2.3.4', type: 'ban', simulated: false, expired: false },
        ],
        events: [],
      });

    let decisionIds = [10];
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated).mockImplementation(async (_page, pageSize, filters) => {
      const decisions: DecisionListItem[] = decisionIds.map((id) => ({
        id,
        created_at: '2026-03-23T11:00:00.000Z',
        machine: 'host-a',
        value: '1.2.3.4',
        expired: false,
        is_duplicate: false,
        simulated: false,
        detail: {
          origin: 'manual',
          type: 'ban',
          reason: 'crowdsecurity/ssh-bf',
          action: 'ban',
          country: 'DE',
          as: 'Hetzner',
          duration: '4h',
          expiration: '2030-01-01T00:00:00.000Z',
          alert_id: Number(filters?.alert_id || 1),
        },
      }));

      return toPaginatedDecisions(decisions, 1, pageSize);
    });

    const { rerender } = render(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Alert Details #1')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText('#10')).toBeInTheDocument());
    expect(screen.queryByText('#11')).not.toBeInTheDocument();

    decisionIds = [10, 11];
    setRefreshSignalMock(1);

    rerender(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('#11')).toBeInTheDocument());
    expect(fetchDecisionsPaginatedMock.mock.calls.length).toBeGreaterThan(1);
    expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[2]).toEqual(expect.objectContaining({
      alert_id: '1',
      include_expired: 'true',
    }));
  });

  test('preserves loaded decision pages during same-alert detail refresh', async () => {
    const triggerIntersection = installControlledIntersectionObserver();
    vi.mocked(api.fetchAlert).mockResolvedValue({
      id: 1,
      created_at: '2026-03-23T11:00:00.000Z',
      scenario: 'crowdsecurity/community-blocklist',
      source: { value: 'community-blocklist' },
      decisions: [],
      events: [],
    });

    let refreshedDecisionList = largeDecisionList;
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated).mockImplementation(async (page, pageSize, filters) => {
      expect(filters).toEqual(expect.objectContaining({
        alert_id: '1',
        include_expired: 'true',
      }));

      const decisions: DecisionListItem[] = refreshedDecisionList.map((decision) => ({
        id: decision.id,
        created_at: '2026-03-23T11:00:00.000Z',
        value: decision.value,
        expired: false,
        is_duplicate: false,
        simulated: false,
        detail: {
          origin: decision.origin || 'CAPI',
          type: decision.type,
          reason: 'crowdsecurity/community-blocklist',
          action: decision.type,
          duration: decision.duration,
          expiration: '2030-01-01T00:00:00.000Z',
          alert_id: 1,
        },
      }));

      return toPaginatedDecisions(decisions, page, pageSize);
    });

    const { rerender } = render(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Showing 50 of 75')).toBeInTheDocument());

    await act(async () => {
      triggerIntersection();
    });

    await waitFor(() => expect(screen.getByText('#1074')).toBeInTheDocument());

    const callCountBeforeRefresh = fetchDecisionsPaginatedMock.mock.calls.length;
    refreshedDecisionList = [{
      id: 2000,
      value: '198.51.100.200',
      type: 'ban',
      duration: '24h',
      simulated: false,
      expired: false,
      origin: 'CAPI',
    }, ...largeDecisionList];
    setRefreshSignalMock(1);

    rerender(
      <MemoryRouter initialEntries={['/alerts?id=1']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fetchDecisionsPaginatedMock.mock.calls.length).toBe(callCountBeforeRefresh + 1));
    expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[0]).toBe(1);
    expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[1]).toBe(100);
    expect(screen.getByText('#2000')).toBeInTheDocument();
    expect(screen.getByText('#1074')).toBeInTheDocument();
  });

  test('bulk delete selects loaded alerts without requiring all filtered ids', async () => {
    const bulkAlerts = Array.from({ length: 55 }, (_, index) => ({
      id: index + 1,
      created_at: `2026-03-24T${String(index % 24).padStart(2, '0')}:00:00.000Z`,
      scenario: 'bulk/scenario',
      source: { ip: `10.0.0.${index + 1}`, value: `10.0.0.${index + 1}`, cn: 'DE', as_name: 'Hetzner' },
      target: 'ssh',
      meta_search: 'bulk',
      decisions: [],
    }));
    vi.mocked(api.fetchAlertsPaginated).mockImplementation(async (page, pageSize) =>
      toPaginatedAlerts(bulkAlerts, page, pageSize, bulkAlerts.length),
    );
    const bulkDeleteAlertsMock = vi.mocked(api.bulkDeleteAlerts).mockResolvedValue({
      requested_alerts: 55,
      requested_decisions: 0,
      deleted_alerts: 55,
      deleted_decisions: 0,
      failed: [],
    });

    render(
      <MemoryRouter initialEntries={['/alerts?scenario=bulk/scenario']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('10.0.0.1')).toBeInTheDocument());
    expect(screen.queryByText('10.0.0.55')).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('checkbox', { name: 'Select all loaded alerts' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete selected' }));
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(bulkDeleteAlertsMock).toHaveBeenCalledWith(
      Array.from({ length: 50 }, (_, index) => String(index + 1)),
    ));
  });

  test('shows delete permission guidance inside the confirmation modal', async () => {
    const alerts: SlimAlert[] = [{
      id: 1,
      created_at: '2026-03-23T10:00:00.000Z',
      scenario: 'crowdsecurity/ssh-bf',
      machine_id: 'machine-1',
      machine_alias: 'host-a',
      source: { ip: '1.2.3.4', value: '1.2.3.4', cn: 'DE', as_name: 'Hetzner' },
      target: 'ssh',
      meta_search: 'ssh',
      decisions: [{ id: 10, value: '1.2.3.4', type: 'ban', origin: 'manual', simulated: false, expired: false }],
    }];
    const permissionError = Object.assign(new Error('Permission denied.'), {
      helpLink: 'https://github.com/TheDuffman85/crowdsec-web-ui#trusted-ips-for-delete-operations-optional',
      helpText: 'Trusted IPs for Delete Operations',
    });
    vi.mocked(api.fetchAlertsPaginated).mockImplementation(async (page, pageSize) =>
      toPaginatedAlerts(alerts, page, pageSize),
    );
    vi.mocked(api.deleteAlert).mockRejectedValueOnce(permissionError);

    render(
      <MemoryRouter initialEntries={['/alerts']}>
        <Alerts />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());

    await userEvent.click(screen.getAllByTitle('Delete Alert')[0]);
    let deleteDialog = screen.getByRole('dialog', { name: 'Delete Alert?' });
    await userEvent.click(within(deleteDialog).getByRole('button', { name: 'Delete' }));

    deleteDialog = screen.getByRole('dialog', { name: 'Delete Alert?' });
    const modalAlert = await within(deleteDialog).findByRole('alert');
    expect(modalAlert).toHaveTextContent('Permission denied.');
    expect(within(modalAlert).getByRole('link', { name: 'Trusted IPs for Delete Operations' })).toHaveAttribute(
      'href',
      'https://github.com/TheDuffman85/crowdsec-web-ui#trusted-ips-for-delete-operations-optional',
    );
  });
});

describe('Alerts page details history', () => {
  function renderWithHistory() {
    const history: { navigate?: NavigateFunction; pathname?: string } = {};
    function HistoryProbe() {
      history.navigate = useNavigate();
      history.pathname = useLocation().pathname;
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/', '/alerts?instance=default']} initialIndex={1}>
        <HistoryProbe />
        <Routes>
          <Route path="/" element={<p>Home page</p>} />
          <Route path="/alerts" element={<Alerts />} />
        </Routes>
      </MemoryRouter>,
    );

    return history;
  }

  test('closes the details opened from a row on Back without leaving the page', async () => {
    const history = renderWithHistory();
    await userEvent.click((await screen.findByText('1.2.3.4')).closest('tr')!);
    expect(await screen.findByRole('dialog', { name: 'Alert Details #1' })).toBeInTheDocument();
    const fetchCount = vi.mocked(api.fetchAlertsPaginated).mock.calls.length;

    act(() => {
      void history.navigate!(-1);
    });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Alert Details #1' })).not.toBeInTheDocument());
    expect(history.pathname).toBe('/alerts');
    expect(screen.getByText('1.2.3.4')).toBeInTheDocument();
    expect(vi.mocked(api.fetchAlertsPaginated).mock.calls.length).toBe(fetchCount);
  });

  test('pops the details history entry when the modal is dismissed', async () => {
    const history = renderWithHistory();
    await userEvent.click((await screen.findByText('1.2.3.4')).closest('tr')!);
    const details = await screen.findByRole('dialog', { name: 'Alert Details #1' });

    await userEvent.click(details.parentElement!);
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Alert Details #1' })).not.toBeInTheDocument());

    act(() => {
      void history.navigate!(-1);
    });
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });
});

describe('Alerts page decision form history', () => {
  test('closes the decision form opened from the details on Back and keeps the details open', async () => {
    vi.mocked(api.fetchAlert).mockResolvedValue({
      id: 1,
      created_at: '2026-03-23T11:00:00.000Z',
      scenario: 'crowdsecurity/ssh-bf',
      source: { ip: '1.2.3.4', value: '1.2.3.4' },
      message: '',
      decisions: [],
      events: [],
    });
    const history: { navigate?: NavigateFunction; pathname?: string } = {};
    function HistoryProbe() {
      history.navigate = useNavigate();
      history.pathname = useLocation().pathname;
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/', '/alerts?instance=default']} initialIndex={1}>
        <HistoryProbe />
        <Routes>
          <Route path="/" element={<p>Home page</p>} />
          <Route path="/alerts" element={<Alerts />} />
        </Routes>
      </MemoryRouter>,
    );

    await userEvent.click((await screen.findByText('1.2.3.4')).closest('tr')!);
    const details = await screen.findByRole('dialog', { name: 'Alert Details #1' });
    await userEvent.click(within(details).getByRole('button', { name: 'Add Decision' }));
    expect(await screen.findByRole('dialog', { name: 'Add Manual Decision' })).toBeInTheDocument();

    act(() => {
      void history.navigate!(-1);
    });

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add Manual Decision' })).not.toBeInTheDocument());
    expect(await screen.findByRole('dialog', { name: 'Alert Details #1' })).toBeInTheDocument();

    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Alert Details #1' })).not.toBeInTheDocument());
    expect(history.pathname).toBe('/alerts');

    act(() => {
      void history.navigate!(-1);
    });
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });
});
