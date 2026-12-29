import type { ReactNode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { Statistics } from '../Statistics';
import { StatisticsSettings } from '../../components/StatisticsSettings';
import { I18nContext, type I18nContextValue } from '../../lib/i18n';
import { addDecision, addDecisions, checkAllowlist, dismissFinding, fetchConfig, fetchDismissedFindings, lookupManualDecisions, restoreFinding } from '../../lib/api';
import { sessionFetch } from '../../lib/sessionFetch';
import en from '../../locales/en.json';
import { createDateTimeContextValue, DateTimeContext, DEFAULT_DATE_TIME_SETTINGS } from '../../lib/dateTime';
import { loadStoredQuickFilters, saveStoredQuickFilters } from '../../lib/quickFilters';
import type { ConfigResponse } from '../../types';
import { DEFAULT_STATISTICS_SETTINGS, type DismissedFinding, type StatisticsConfiguration, type StatisticsResponse, type StatisticsScenario } from '../../../../shared/statistics';

vi.mock('../../lib/api', () => ({ fetchConfig: vi.fn(), addDecision: vi.fn(), addDecisions: vi.fn(), checkAllowlist: vi.fn(), lookupManualDecisions: vi.fn(), fetchDismissedFindings: vi.fn(), dismissFinding: vi.fn(), restoreFinding: vi.fn() }));
vi.mock('../../lib/sessionFetch', () => ({ sessionFetch: vi.fn() }));
// Offers the default links without loading them, so the requests counted here are the page's own.
vi.mock('../../lib/externalLinks', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../lib/externalLinks')>();
  const { DEFAULT_EXTERNAL_LINKS } = await import('../../../../shared/external-links');
  const common = { description: null, time_padding_minutes: 15, instance_ids: null, enabled: true, created_at: '', updated_at: '' };
  const links = [
    ...DEFAULT_EXTERNAL_LINKS.map((link) => ({ ...common, ...link })),
    // Only offered on the instance that its own test configures.
    { ...common, id: 'runbook', name: 'Runbook', url: 'https://example.com/{{instance}}/{{instance_name}}/{{scenario}}', places: ['scenario' as const], instance_ids: ['alpha'] },
  ];
  const useResolvedExternalLinks: typeof original.useResolvedExternalLinks = (place, record) => (
    record ? original.resolveExternalLinks(links, place, record) : []
  );
  return { ...original, useRefreshExternalLinks: () => undefined, useResolvedExternalLinks };
});
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  LineChart: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  BarChart: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  CartesianGrid: () => null, XAxis: () => null, YAxis: () => null, Tooltip: () => null, Legend: () => null, Line: () => null, Bar: () => null,
}));
const i18n: I18nContextValue = { language: 'en', preference: 'en', browserLanguage: 'en', setLanguagePreference: () => {}, t: (key, values = {}) => Object.entries(values).reduce((message, [name, value]) => message.replaceAll(`{${name}}`, String(value)), (en as Record<string, string>)[key] || key) };
const configuration: StatisticsConfiguration = { settings: { ...DEFAULT_STATISTICS_SETTINGS, enabled: true }, managed: {}, status: { running: false, lastSuccess: '2026-11-07T12:00:00Z', backlog: 0, backfillPending: false, error: null, revision: 1 }, timeZone: 'UTC' };
function payload(): StatisticsResponse {
  return {
    filters: { from: '2026-10-09', to: '2026-11-07', instance: 'all', simulation: 'live', limit: 10 }, revision: 1, configuration,
    coverage: { from: '2026-11-01T00:00:00Z', through: '2026-11-07T12:00:00Z', partial: true, comparisonPartial: true },
    totals: { alerts: 12, events: 48, uniqueIPs: 1, remediations: 2, decisions: 3, repeatAttackers: 1, remediatedIPs: 1, returnedAfterRemediation: 0, newIPs: null },
    previousTotals: null, targets: [{ label: 'web.example.com', count: 9, uniqueIPs: 1 }], endpoints: [{ label: '/wp-login.php', count: 7, uniqueIPs: 1 }],
    attackers: [{ value: '192.0.2.7', label: '192.0.2.7', alerts: 12, events: 48, uniqueIPs: 1, remediations: 2, remediationTypes: [{ label: 'ban', count: 1 }, { label: 'captcha', count: 1 }], machines: 1, activeDays: 3, firstActivity: '2026-11-01T10:00:00Z', lastActivity: '2026-11-07T11:00:00Z', country: 'DE', asn: '42', network: 'Example', scenarios: [{ label: 'ssh', count: 12 }], targetedMachines: [{ value: '["default","m-1"]', label: 'Server one', count: 12 }] }],
    machines: [{ value: '["default","m-1"]', label: 'Server one', instance: 'default', machineId: 'm-1', alerts: 12, events: 48, uniqueIPs: 1, remediations: 2, remediationTypes: [{ label: 'ban', count: 2 }], machines: 1, activeDays: 3, firstActivity: null, lastActivity: null, country: 'DE', asn: '42', network: 'Example', scenarios: [], targetedMachines: [] }],
    series: [{ date: '2026-10-09', alerts: null, decisions: null }], granularity: 'day', scenarios: [{ label: 'ssh', count: 12, uniqueIPs: 1, machines: 1, remediations: 2, remediatedIPs: 1, remediatedIPsAnyScenario: 1, remediationTypes: [{ label: 'ban', count: 2 }], activeDays: 3, firstActivity: '2026-11-05T08:00:00Z', lastActivity: '2026-11-07T09:30:00Z', previous: null }], countries: [], networks: [], remediationTypes: [{ label: 'ban', count: 2 }, { label: 'captcha', count: 1 }, { label: 'throttle', count: 1 }], decisionTypes: [], decisionOrigins: [], increases: [], decreases: [], quietMachines: [], botDetection: null,
  };
}
function dismissed(entry: Partial<DismissedFinding> & Pick<DismissedFinding, 'type'>): DismissedFinding {
  return { instance: 'all', subject: '', dismissedAt: '2026-11-07T00:00:00Z', expiresAt: null, ...entry };
}
function Location() { const location = useLocation(); return <output data-testid="location">{location.pathname}{location.search}</output>; }
function mount(content = <Statistics />, url = '/statistics?from=2026-10-09&to=2026-11-07') {
  return render(<I18nContext.Provider value={i18n}><MemoryRouter initialEntries={[url]}>{content}<Location /></MemoryRouter></I18nContext.Provider>);
}
beforeEach(() => {
  vi.mocked(fetchConfig).mockResolvedValue({ statistics: configuration, lookback_days: 7, instances: [{ id: 'default', name: 'Production' }] } as ConfigResponse);
  vi.mocked(sessionFetch).mockImplementation(async () => Response.json(payload()));
  vi.mocked(lookupManualDecisions).mockResolvedValue({ decisions: [] });
  vi.mocked(fetchDismissedFindings).mockResolvedValue([]);
  vi.mocked(dismissFinding).mockImplementation(async ({ instance, type, subject, days }) => dismissed({ instance, type, subject, expiresAt: days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString() }));
  vi.mocked(restoreFinding).mockResolvedValue();
});
afterEach(() => { vi.clearAllMocks(); localStorage.clear(); });

describe('Statistics page', () => {
  test('shows rankings and missing coverage but hides machine changes for a single machine', async () => {
    mount();
    expect(await screen.findByText('Top IPs')).toBeInTheDocument();
    const topTargets = screen.getByRole('heading', { name: 'Top Targets' }).closest('.rounded-xl')!;
    expect(within(topTargets as HTMLElement).getByText('web.example.com')).toBeInTheDocument();
    expect(within(topTargets as HTMLElement).getByText('9')).toBeInTheDocument();
    expect(within(topTargets as HTMLElement).getByText('75.0%')).toBeInTheDocument();
    expect(within(topTargets as HTMLElement).getByText('1 IPs')).toBeInTheDocument();
    expect(screen.getByRole('row', { name: '192.0.2.7' })).toBeInTheDocument();
    // Remediations cover every decision type and name them on their tile.
    expect(screen.getByText('Ban 2 · Captcha 1 · throttle 1')).toBeInTheDocument();
    // Like on the Alerts page, the ban action has its own column.
    const topIps = screen.getByRole('row', { name: '192.0.2.7' }).closest('table')!;
    // Remediation columns show one pill per decision type.
    const attacker = within(screen.getByRole('row', { name: '192.0.2.7' }));
    expect(attacker.getByText('Ban 1')).toBeInTheDocument();
    expect(attacker.getByText('Captcha 1')).toBeInTheDocument();
    expect(within(screen.getByRole('row', { name: 'ssh' })).getByText('Ban 2')).toBeInTheDocument();
    expect(within(topIps).getByRole('columnheader', { name: 'Actions' })).toBeInTheDocument();
    expect(within(topIps).getByRole('button', { name: 'Ban' }).closest('td')).toBe(within(topIps).getAllByRole('cell').at(-1));
    // Activity names its first and last timestamps, in Top IPs and Top Scenarios alike.
    expect(within(topIps).getByRole('columnheader', { name: 'Activity' })).toBeInTheDocument();
    expect(within(topIps).getAllByRole('cell').at(-2)).toHaveTextContent('3 days activeFirst seen11/1/2026, 10:00:00 AMLast seen11/7/2026, 11:00:00 AM');
    const topScenarios = screen.getByRole('row', { name: 'ssh' }).closest('table')!;
    expect(within(topScenarios).getAllByRole('columnheader').at(-1)).toHaveTextContent('Activity');
    expect(within(topScenarios).getAllByRole('cell').at(-1)).toHaveTextContent('3 days activeFirst seen11/5/2026, 8:00:00 AMLast seen11/7/2026, 9:30:00 AM');
    // With one instance, Top Machines does not name it, like the rest of the app.
    expect(screen.queryByText('Production')).not.toBeInTheDocument();
    expect(screen.getByText(/Counts reflect observed data/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Machine Changes' })).not.toBeInTheDocument();
    expect(sessionFetch).toHaveBeenCalledWith(expect.stringContaining('/api/statistics?'), expect.anything());
  });

  test('names the only instance in the links of scenarios', async () => {
    vi.mocked(fetchConfig).mockResolvedValue({ statistics: configuration, lookback_days: 7, instances: [{ id: 'alpha', name: 'Production' }] } as ConfigResponse);
    mount();
    const row = await screen.findByRole('row', { name: 'ssh' });
    expect(await within(row).findByRole('link', { name: 'Open in Runbook' })).toHaveAttribute('href', 'https://example.com/alpha/Production/ssh');
  });

  test('resizes the columns of a table, keeps the widths per table and resets them', async () => {
    mount();
    const topIps = (await screen.findByRole('row', { name: '192.0.2.7' })).closest('table')!;
    const topScenarios = screen.getByRole('row', { name: 'ssh' }).closest('table')!;
    // Like on the Alerts page, the table scrolls sideways with fading edges, and the Actions column keeps its size.
    expect(topIps.closest('[data-horizontal-scroller]')).not.toBeNull();
    expect(within(topIps).queryByRole('separator', { name: 'Resize Actions column' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reset widths' })).not.toBeInTheDocument();

    fireEvent.keyDown(within(topIps).getByRole('separator', { name: 'Resize IP column' }), { key: 'ArrowRight' });

    expect(topIps).toHaveAttribute('data-column-widths', 'fixed');
    expect(topScenarios).not.toHaveAttribute('data-column-widths');
    const stored = JSON.parse(localStorage.getItem('crowdsec-web-ui:statistics-attackers:table-column-widths')!) as Record<string, number>;
    expect(stored.ip).toBe(stored.alerts + 16);
    expect(Array.from(topIps.querySelectorAll('col'), (col) => col.style.width).at(-1)).toBe('128px');

    fireEvent.click(screen.getByRole('button', { name: 'Reset widths' }));
    expect(topIps).not.toHaveAttribute('data-column-widths');
    expect(localStorage.getItem('crowdsec-web-ui:statistics-attackers:table-column-widths')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset widths' })).not.toBeInTheDocument();
  });

  test('keeps ranking limits and attacker filters in the URL and builds UTC investigation links', async () => {
    mount(<DateTimeContext.Provider value={createDateTimeContextValue({ ...DEFAULT_DATE_TIME_SETTINGS, timeZone: 'Europe/Berlin' })}><Statistics /></DateTimeContext.Provider>);
    const attacker = await screen.findByRole('row', { name: '192.0.2.7' });
    fireEvent.click(within(attacker).getAllByRole('cell')[1]);
    await screen.findByRole('link', { name: 'View Alerts' });
    expect(screen.getByTestId('location').textContent).toContain('ip=192.0.2.7');
    fireEvent.change(screen.getByRole('combobox', { name: 'Rankings' }), { target: { value: '50' } });
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('limit=50'));
    await screen.findByRole('row', { name: '192.0.2.7' });
    const link = screen.getByRole('link', { name: 'View Alerts' });
    const target = new URL(link.getAttribute('href')!, 'http://localhost');
    expect(target.pathname).toBe('/alerts');
    // The UTC days are expressed in the display time zone (CEST, then CET), as the quick filters use it.
    expect(target.searchParams.get('q')).toContain('date>=2026-10-09T02 AND date<=2026-11-08T00');
    expect(target.searchParams.get('q')).toContain('ip=192.0.2.7');
    expect(target.searchParams.get('q')).toContain('sim=live');
    expect(target.searchParams.has('simulation')).toBe(false);
    const decisions = new URL(screen.getByRole('link', { name: 'View Decisions' }).getAttribute('href')!, 'http://localhost');
    expect(decisions.pathname).toBe('/decisions');
    expect(decisions.searchParams.get('q')).toBe(target.searchParams.get('q'));
    expect(decisions.searchParams.get('include_expired')).toBe('true');
    // Following a link replaces the saved quick filters with the Statistics selection.
    saveStoredQuickFilters({ selections: { country: { included: ['FR'], excluded: [] } }, dateRange: { start: '', end: '' }, simulation: 'all' });
    fireEvent.click(link);
    expect(loadStoredQuickFilters()).toEqual({
      selections: { ip: { included: ['192.0.2.7'], excluded: [] } },
      dateRange: { start: '2026-10-09T02', end: '2026-11-08T00' },
      simulation: 'live',
    });
    expect(screen.getByTestId('location').textContent).toBe(`/alerts${target.search}`);
  });

  test('uses the days and timestamps of the statistics time zone', async () => {
    vi.mocked(fetchConfig).mockResolvedValue({ statistics: { ...configuration, timeZone: 'Europe/Berlin' }, lookback_days: 7, instances: [{ id: 'default', name: 'Production' }] } as ConfigResponse);
    mount(<DateTimeContext.Provider value={createDateTimeContextValue({ ...DEFAULT_DATE_TIME_SETTINGS, timeZone: 'Europe/Berlin' })}><Statistics /></DateTimeContext.Provider>);
    const attacker = await screen.findByRole('row', { name: '192.0.2.7' });
    expect(screen.getByText(/Statistics use calendar days in Europe\/Berlin\. Dashboard totals/)).toBeInTheDocument();
    expect(within(attacker).getAllByRole('cell').at(-2)).toHaveTextContent('First seen11/1/2026, 11:00:00 AMLast seen11/7/2026, 12:00:00 PM');
    // The statistics request waits for the zone, so it is sent once.
    expect(sessionFetch).toHaveBeenCalledTimes(1);
    // Statistics days and the quick filters share the zone, so the range maps to whole local days.
    fireEvent.click(within(attacker).getAllByRole('cell')[1]);
    const link = new URL((await screen.findByRole('link', { name: 'View Alerts' })).getAttribute('href')!, 'http://localhost');
    expect(link.searchParams.get('q')).toContain('date>=2026-10-09T00 AND date<=2026-11-07T23');
  });

  test.each(['Enter', ' '])('opens ranking rows with the %j key', async (key) => {
    mount();
    const attacker = await screen.findByRole('row', { name: '192.0.2.7' });
    expect(attacker).toHaveAttribute('tabindex', '0');
    fireEvent.keyDown(attacker, { key });
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('ip=192.0.2.7'));
    const scenario = await screen.findByRole('row', { name: 'ssh' });
    fireEvent.keyDown(scenario, { key });
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('scenario=ssh'));
  });

  test.each([
    ['ip', '192.0.2.7', '192.0.2.7'],
    ['machine', 'Server one', '["default","m-1"]'],
    ['scenario', 'ssh', 'ssh'],
  ])('toggles and highlights the %s row like the breakdown cards', async (field, label, value) => {
    vi.mocked(sessionFetch).mockImplementation(async () => {
      const data = payload();
      return Response.json({ ...data, machines: [...data.machines, { ...data.machines[0], value: '["default","m-2"]', label: 'Server two' }] } satisfies StatisticsResponse);
    });
    mount();
    let row = await screen.findByRole('row', { name: label });
    expect(row).toHaveAttribute('aria-selected', 'false');
    fireEvent.click(within(row).getAllByRole('cell')[1]);
    await waitFor(() => expect(new URLSearchParams(screen.getByTestId('location').textContent!.split('?')[1]).get(field)).toBe(value));
    row = await screen.findByRole('row', { name: label });
    expect(row).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(row, { key: ' ' });
    await waitFor(() => expect(new URLSearchParams(screen.getByTestId('location').textContent!.split('?')[1]).has(field)).toBe(false));
    expect(await screen.findByRole('row', { name: label })).toHaveAttribute('aria-selected', 'false');
  });

  test.each([
    ['Top Targets', 'web.example.com', 'target', 'web.example.com', 'Clear Target'],
    ['Top Countries', 'Germany', 'country', 'DE', 'Clear Country'],
    ['Top AS', 'Example Cloud', 'network', 'Example Cloud', 'Clear AS'],
  ])('filters Statistics from %s and clears or toggles the selection', async (title, label, field, value, clearLabel) => {
    vi.mocked(sessionFetch).mockImplementation(async () => Response.json({ ...payload(), countries: [{ label: 'DE', count: 12, uniqueIPs: 1 }], networks: [{ label: 'Example Cloud', count: 12, uniqueIPs: 1 }] } satisfies StatisticsResponse));
    mount();
    const card = (await screen.findByRole('heading', { name: title })).closest('.rounded-xl') as HTMLElement;
    fireEvent.click(within(card).getByRole('button', { name: new RegExp(label) }));
    await waitFor(() => expect(new URLSearchParams(screen.getByTestId('location').textContent!.split('?')[1]).get(field)).toBe(value));
    await screen.findByRole('link', { name: 'View Alerts' });
    expect(new URLSearchParams(String(vi.mocked(sessionFetch).mock.calls.at(-1)?.[0]).split('?')[1]).get(field)).toBe(value);
    const alerts = new URL(screen.getByRole('link', { name: 'View Alerts' }).getAttribute('href')!, 'http://localhost');
    expect(alerts.searchParams.get('q')).toContain(`${field === 'network' ? 'as' : field}=${value.includes(' ') ? JSON.stringify(value) : value}`);
    fireEvent.click(screen.getByRole('button', { name: clearLabel }));
    await waitFor(() => expect(new URLSearchParams(screen.getByTestId('location').textContent!.split('?')[1]).has(field)).toBe(false));
    const currentRow = async () => within((await screen.findByRole('heading', { name: title })).closest('.rounded-xl') as HTMLElement).getByRole('button', { name: new RegExp(label) });
    let row = await currentRow();
    fireEvent.keyDown(row, { key: 'Enter' });
    await waitFor(() => expect(new URLSearchParams(screen.getByTestId('location').textContent!.split('?')[1]).get(field)).toBe(value));
    row = await currentRow();
    fireEvent.keyDown(row, { key: ' ' });
    await waitFor(() => expect(new URLSearchParams(screen.getByTestId('location').textContent!.split('?')[1]).has(field)).toBe(false));
  });

  test('filters Statistics by a top endpoint and finds its alerts by the path', async () => {
    mount();
    const card = async () => (await screen.findByRole('heading', { name: 'Top Endpoints' })).closest('.rounded-xl') as HTMLElement;
    fireEvent.click(within(await card()).getByRole('button', { name: /wp-login/ }));
    const alerts = new URL((await screen.findByRole('link', { name: 'View Alerts' })).getAttribute('href')!, 'http://localhost');
    await waitFor(() => expect(new URLSearchParams(String(vi.mocked(sessionFetch).mock.calls.at(-1)?.[0]).split('?')[1]).get('endpoint')).toBe('/wp-login.php'));
    expect(alerts.searchParams.get('q')).toContain('"/wp-login.php" AND ');
    // Decisions do not record paths.
    expect(screen.queryByRole('link', { name: 'View Decisions' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear Endpoint' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).not.toContain('endpoint='));
  });

  test('shows the endpoints card only with endpoints to rank or to clear', async () => {
    vi.mocked(sessionFetch).mockImplementation(async () => Response.json({ ...payload(), endpoints: [] } satisfies StatisticsResponse));
    const { unmount } = mount();
    await screen.findByRole('heading', { name: 'Top Targets' });
    expect(screen.queryByRole('heading', { name: 'Top Endpoints' })).not.toBeInTheDocument();
    unmount();
    mount(<Statistics />, '/statistics?endpoint=%2Fgone');
    expect(await screen.findByRole('heading', { name: 'Top Endpoints' })).toBeInTheDocument();
  });

  test('keeps machine counts without machine links and the ban action independent of the attacker row', async () => {
    mount();
    const attacker = await screen.findByRole('row', { name: '192.0.2.7' });
    expect(within(attacker).getAllByRole('cell')[3]).toHaveTextContent(/^1$/);
    expect(within(attacker).queryByText('Server one')).not.toBeInTheDocument();
    fireEvent.click(within(attacker).getByRole('button', { name: 'Ban' }));
    expect(await screen.findByLabelText('IP / Range')).toHaveValue('192.0.2.7');
    expect(screen.getByTestId('location').textContent).not.toContain('ip=');
  });

  test('marks a ban as added only after a successful attempt', async () => {
    const instance = { instance_id: 'default', instance_name: 'Production' };
    vi.mocked(addDecision)
      .mockResolvedValueOnce({ results: [{ ...instance, success: false, error: 'Unavailable' }] })
      .mockResolvedValueOnce({ results: [{ ...instance, success: true }] });
    mount();
    const row = await screen.findByRole('row', { name: '192.0.2.7' });
    fireEvent.click(within(row).getByRole('button', { name: 'Ban' }));
    const dialog = screen.getByRole('dialog', { name: 'Add Manual Decision' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add Decision' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Failed: Production');
    expect(within(row).queryByText('Decision added')).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry failed instances' }));
    expect(await within(row).findByText('Decision added')).toBeInTheDocument();
  });

  test('keeps a decision badge on the instances that confirmed the ban', async () => {
    vi.mocked(fetchConfig).mockResolvedValue({
      statistics: configuration, instances: [{ id: 'default', name: 'Production' }, { id: 'edge', name: 'Edge' }],
    } as ConfigResponse);
    vi.mocked(addDecision).mockResolvedValue({ results: [{ instance_id: 'default', instance_name: 'Production', success: true }] });
    const path = '/statistics?from=2026-10-09&to=2026-11-07';
    mount(<><Statistics /><Link to={path + '&instance=edge'}>Switch to Edge</Link><Link to={path + '&instance=all'}>Show all instances</Link>
      <Link to={path + '&instance=default'}>Switch to Production</Link></>, path + '&instance=default');
    const row = () => screen.findByRole('row', { name: '192.0.2.7' });
    fireEvent.click(within(await row()).getByRole('button', { name: 'Ban' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add Decision' }));
    expect(await within(await row()).findByText('Decision added')).toBeInTheDocument();
    expect(addDecision).toHaveBeenCalledWith(expect.objectContaining({ scope: 'instance', instance_id: 'default' }));

    for (const link of ['Switch to Edge', 'Show all instances']) {
      fireEvent.click(screen.getByRole('link', { name: link }));
      expect(within(await row()).getByRole('button', { name: 'Ban' })).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole('link', { name: 'Switch to Production' }));
    expect(within(await row()).getByText('Decision added')).toBeInTheDocument();
  });

  test('shows active manual decisions from the server after a reload, per instance', async () => {
    vi.mocked(fetchConfig).mockResolvedValue({
      statistics: configuration, instances: [{ id: 'default', name: 'Production' }, { id: 'edge', name: 'Edge' }],
    } as ConfigResponse);
    vi.mocked(lookupManualDecisions).mockResolvedValue({ decisions: [{ value: '192.0.2.7', instance_id: 'default', stop_at: '2026-11-20T00:00:00Z' }] });
    const path = '/statistics?from=2026-10-09&to=2026-11-07';
    mount(<><Statistics /><Link to={path + '&instance=all'}>Show all instances</Link></>, path + '&instance=default');
    const row = () => screen.findByRole('row', { name: '192.0.2.7' });
    expect(await within(await row()).findByText('Decision added')).toBeInTheDocument();
    expect(lookupManualDecisions).toHaveBeenCalledWith(['192.0.2.7']);

    // The decision covers only one of the shown instances.
    fireEvent.click(screen.getByRole('link', { name: 'Show all instances' }));
    expect(within(await row()).getByRole('button', { name: 'Ban' })).toBeInTheDocument();
  });

  test('starts bans with the default duration and never escalates below it', async () => {
    const data = payload();
    const attacker = (value: string, returnedAfterRemediation: boolean) => ({ ...data.attackers[0], value, label: value, returnedAfterRemediation });
    vi.mocked(sessionFetch).mockImplementation(async () => Response.json({
      ...data, attackers: [attacker('192.0.2.7', false), attacker('192.0.2.8', true)],
    } satisfies StatisticsResponse));
    const banDuration = async (defaultDuration: string, ip: string) => {
      vi.mocked(fetchConfig).mockResolvedValue({ statistics: configuration, lookback_days: 7, instances: [{ id: 'default', name: 'Production' }], manual_decision_default_duration: defaultDuration } as ConfigResponse);
      const view = mount();
      fireEvent.click(within(await screen.findByRole('row', { name: ip })).getByRole('button', { name: 'Ban' }));
      const value = (await screen.findByLabelText('Duration') as HTMLInputElement).value;
      view.unmount();
      return value;
    };

    expect(await banDuration('12h', '192.0.2.7')).toBe('12h');
    expect(await banDuration('12h', '192.0.2.8')).toBe('7d');
    expect(await banDuration('14d', '192.0.2.8')).toBe('14d');
  });

  test('bans every top IP without a decision at once', async () => {
    const data = payload();
    const attacker = (value: string, returnedAfterRemediation: boolean) => ({ ...data.attackers[0], value, label: value, returnedAfterRemediation });
    vi.mocked(sessionFetch).mockImplementation(async () => Response.json({
      ...data, attackers: [attacker('192.0.2.7', false), attacker('192.0.2.8', true), attacker('192.0.2.9', true)],
    } satisfies StatisticsResponse));
    vi.mocked(lookupManualDecisions).mockResolvedValue({ decisions: [{ value: '192.0.2.7', instance_id: 'default', stop_at: '2026-11-20T00:00:00Z' }] });
    vi.mocked(addDecisions).mockResolvedValue({ added: ['192.0.2.8', '192.0.2.9'], allowlisted: [], results: [{ instance_id: 'default', instance_name: 'Production', success: true }], succeeded: 1, failed: 0 });
    mount();
    const card = (await screen.findByRole('heading', { name: 'Top IPs' })).closest('.rounded-xl') as HTMLElement;
    // The IP with an active decision is left out, and returned IPs get the longer duration.
    fireEvent.click(await within(card).findByRole('button', { name: 'Ban all (2)' }));
    expect(await screen.findByText('Values (2)')).toBeInTheDocument();
    expect(screen.getByLabelText('Duration')).toHaveValue('7d');
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 Decisions' }));
    await waitFor(() => expect(within(card).getAllByText('Decision added')).toHaveLength(3));
    expect(addDecisions).toHaveBeenCalledWith(expect.objectContaining({ values: ['192.0.2.8', '192.0.2.9'], duration: '7d', reason: 'Returned after remediation' }));
    expect(within(card).queryByRole('button', { name: /Ban all/ })).not.toBeInTheDocument();
  });

  test('shows active manual decisions for the rows of a finding', async () => {
    const data = payload();
    const ip = (value: string) => ({ ip: value, alerts: 7, remediations: 1, remediationTypes: [{ label: 'ban', count: 1 }], machines: 1, firstRemediation: '2026-11-02' });
    vi.mocked(lookupManualDecisions).mockImplementation(async (values) => ({
      decisions: values.filter((value) => value === '203.0.113.9').map((value) => ({ value, instance_id: 'default', stop_at: '2026-11-20T00:00:00Z' })),
    }));
    vi.mocked(sessionFetch).mockImplementation(async (url) => String(url).includes('/api/statistics/details')
      ? Response.json({ kind: 'returned', ips: [ip('203.0.113.9'), ip('203.0.113.10')], total: 2 })
      : Response.json({ ...data, totals: { ...data.totals, returnedAfterRemediation: 2 } }));
    mount();
    const summary = await screen.findByRole('button', { name: /2 IPs attacked again/ });
    fireEvent.click(summary);
    const finding = summary.closest('li')!;
    expect(await within(finding).findByText('Decision added')).toBeInTheDocument();
    expect(lookupManualDecisions).toHaveBeenCalledWith(['203.0.113.9', '203.0.113.10']);
    expect(within(within(finding).getByRole('row', { name: '203.0.113.10' })).getByRole('button', { name: 'Ban' })).toBeInTheDocument();
    // A single pending value does not need a bulk action.
    expect(within(finding).queryByRole('button', { name: /Ban all/ })).not.toBeInTheDocument();
  });

  test('reports only the share of a scenario that CrowdSec detected, not alerts of manual decisions', async () => {
    const data = payload();
    const scenario = (label: string, remediations: number, detected?: StatisticsScenario['detected']) => ({ label, count: 80, uniqueIPs: 60, machines: 2, remediations, remediatedIPs: remediations ? 14 : 0, remediatedIPsAnyScenario: remediations ? 14 : 0, remediationTypes: [], activeDays: 1, firstActivity: null, lastActivity: null, previous: 10, ...(detected ? { detected } : {}) });
    vi.mocked(sessionFetch).mockImplementation(async (url) => String(url).includes('/api/statistics/details')
      ? Response.json({ kind: 'ips', ips: [], total: 0, ranges: [], rangeTotal: 0 })
      : Response.json({
        ...data,
        coverage: { ...data.coverage, partial: false, comparisonPartial: false },
        scenarios: [
          // Manual decisions only, on every instance that raised them.
          scenario('manual/web-ui', 80, { count: 0, uniqueIPs: 0, remediations: 0, remediatedIPsAnyScenario: 0, previous: 0 }),
          // Manual decisions on one instance, and real detections without a remediation on another.
          scenario('custom/edge', 25, { count: 55, uniqueIPs: 46, remediations: 0, remediatedIPsAnyScenario: 0, previous: 0 }),
          // Every IP is remediated only counting the manual decisions; one detected IP is not.
          { ...scenario('crowdsecurity/vpatch-env-access', 0, { count: 20, uniqueIPs: 2, remediations: 0, remediatedIPsAnyScenario: 1, previous: 10 }), remediatedIPsAnyScenario: 60 },
        ],
      } satisfies StatisticsResponse));
    mount();
    const findings = (await screen.findByRole('heading', { name: 'Findings' })).closest('.rounded-xl') as HTMLElement;
    expect(within(findings).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      expect.stringMatching(/custom\/edge raised 55 alerts from 46 IPs without a single remediation/),
      expect.stringMatching(/crowdsecurity\/vpatch-env-access.*20 .*2 IPs.*1 /),
      expect.stringMatching(/New attack type: custom\/edge raised 55 alerts from 46 IPs/),
    ]);
    // Their details list the detected IPs only.
    fireEvent.click(within(findings).getByRole('button', { name: /^custom\/edge raised 55 alerts/ }));
    await waitFor(() => expect(String(vi.mocked(sessionFetch).mock.calls.at(-1)?.[0])).toMatch(/details\?.*scenario=custom%2Fedge.*detected=1/));
  });

  test('turns the statistics into findings and compares tiles only with a complete preceding period', async () => {
    const data = payload();
    const web = '["default","m-2"]';
    vi.mocked(sessionFetch).mockImplementation(async () => Response.json({
      ...data,
      coverage: { ...data.coverage, partial: false, comparisonPartial: false },
      totals: { ...data.totals, alerts: 200, uniqueIPs: 40, remediatedIPs: 30, returnedAfterRemediation: 4, newIPs: 25 },
      previousTotals: { alerts: 100, remediations: 2, decisions: 3, uniqueIPs: 40, remediatedIPs: 20, repeatAttackers: 1 },
      scenarios: [
        { label: 'crowdsecurity/http-probing', count: 150, uniqueIPs: 30, machines: 2, remediations: 0, remediatedIPs: 0, remediatedIPsAnyScenario: 0, remediationTypes: [], activeDays: 1, firstActivity: null, lastActivity: null, previous: 0 },
        { label: 'crowdsecurity/ssh-bf', count: 50, uniqueIPs: 10, machines: 1, remediations: 30, remediatedIPs: 10, remediatedIPsAnyScenario: 10, remediationTypes: [{ label: 'ban', count: 30 }], activeDays: 1, firstActivity: null, lastActivity: null, previous: 50 },
      ],
      networks: [{ label: 'Example Cloud', count: 120, uniqueIPs: 25 }],
      quietMachines: [{ value: web, label: 'Web', previous: 80 }],
      increases: [{ value: '["default","m-1"]', label: 'Server one', current: 60, previous: 10, change: 50 }],
    } satisfies StatisticsResponse));
    mount();
    const findings = (await screen.findByRole('heading', { name: 'Findings' })).closest('.rounded-xl') as HTMLElement;
    const showMore = within(findings).getByRole('button', { name: 'Show 1 more' });
    expect(within(findings).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      expect.stringMatching(/Web raised no alerts in this period, after 80/),
      expect.stringMatching(/crowdsecurity\/http-probing raised 150 alerts from 30 IPs without a single remediation/),
      expect.stringMatching(/4 IPs attacked again on a later day after a remediation/),
      expect.stringMatching(/Server one received 60 alerts, up from 10/),
      expect.stringMatching(/New attack type: crowdsecurity\/http-probing/),
    ]);
    expect(within(findings).getAllByRole('button').at(-1)).toBe(showMore);
    fireEvent.click(showMore);
    expect(within(findings).getAllByRole('listitem')).toHaveLength(6);
    expect(screen.getByText(/Example Cloud accounts for 60% of all alerts, from 25 IPs/)).toBeInTheDocument();
    const showFewer = within(findings).getByRole('button', { name: 'Show fewer' });
    expect(within(findings).getAllByRole('button').at(-1)).toBe(showFewer);
    fireEvent.click(showFewer);
    expect(within(findings).getAllByRole('listitem')).toHaveLength(5);
    // Alerts doubled; remediation coverage rose from 50% to 75%.
    expect(screen.getByText('+100%')).toBeInTheDocument();
    expect(screen.getByText('75%')).toBeInTheDocument();
    expect(screen.getByText('+25 pp')).toBeInTheDocument();
    expect(screen.getByText('25 not seen before')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Web:/ })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Show scenario' })).not.toBeInTheDocument();
    const scenario = screen.getByRole('row', { name: 'crowdsecurity/http-probing' });
    fireEvent.click(within(scenario).getByRole('link'));
    expect(screen.getByTestId('location').textContent).not.toContain('scenario=');
    fireEvent.click(within(scenario).getAllByRole('cell')[1]);
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('scenario=crowdsecurity%2Fhttp-probing'));
    const link = await screen.findByRole('link', { name: 'View Alerts' });
    expect(new URL(link.getAttribute('href')!, 'http://localhost').searchParams.get('q')).toContain('scenario=crowdsecurity/http-probing');
    expect(String(vi.mocked(sessionFetch).mock.calls.at(-1)?.[0])).toContain('scenario=crowdsecurity%2Fhttp-probing');
  });

  test('expands findings into loaded details and bans from them with the decision dialog', async () => {
    const data = payload();
    const detailUrls: string[] = [];
    vi.mocked(checkAllowlist).mockResolvedValue({ results: [] } as never);
    vi.mocked(addDecision).mockResolvedValue({ results: [{ instance_id: 'default', instance_name: 'Production', success: true }] } as never);
    vi.mocked(sessionFetch).mockImplementation(async (url) => {
      if (String(url).includes('/api/statistics/details')) {
        detailUrls.push(String(url));
        const query = new URLSearchParams(String(url).split('?')[1]);
        if (query.get('kind') === 'returned') return Response.json({ kind: 'returned', ips: [{ ip: '203.0.113.9', alerts: 7, remediations: 1, remediationTypes: [{ label: 'ban', count: 1 }], machines: 1, activeDays: 3, country: 'DE', asn: '42', network: 'Example', lastActivity: '2026-11-06T10:00:00Z', firstRemediation: '2026-11-02', remediatedBefore: false }], total: 1 });
        return Response.json({ kind: 'ips', ranges: [{ range: '198.51.100.0/24', ips: 6, alerts: 40 }], rangeTotal: 1, ips: [], total: 0 });
      }
      return Response.json({
        ...data,
        totals: { ...data.totals, alerts: 200, returnedAfterRemediation: 1 },
        scenarios: [{ label: 'crowdsecurity/vpatch-env-access', count: 709, uniqueIPs: 93, machines: 1, remediations: 0, remediatedIPs: 0, remediatedIPsAnyScenario: 0, remediationTypes: [], activeDays: 1, firstActivity: null, lastActivity: null, previous: null }],
        networks: [{ label: 'Example Cloud', count: 120, uniqueIPs: 25 }],
      } satisfies StatisticsResponse);
    });
    mount();
    // AppSec blocks in-band, so it is not reported as a missing remediation.
    expect(await screen.findByText(/crowdsecurity\/vpatch-env-access \(AppSec\) blocked 709 requests from 93 IPs/)).toBeInTheDocument();
    expect(screen.queryByText(/without a single remediation/)).not.toBeInTheDocument();

    const returned = screen.getByText(/1 IPs attacked again/).closest('li')!;
    const summary = within(returned).getByRole('button', { name: /IPs attacked again/ });
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    expect(detailUrls).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Show details' })).not.toBeInTheDocument();
    fireEvent.click(summary);
    expect(summary).toHaveAttribute('aria-expanded', 'true');
    expect(await within(returned).findByText('203.0.113.9')).toBeInTheDocument();
    expect(document.getElementById(summary.getAttribute('aria-controls')!)).toContainElement(within(returned).getByText('203.0.113.9'));
    fireEvent.click(summary);
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    expect(within(returned).queryByText('203.0.113.9')).not.toBeInTheDocument();
    fireEvent.click(summary);
    await within(returned).findByText('203.0.113.9');
    expect(within(returned).getByRole('link', { name: 'Learn more' })).toHaveAttribute('href', expect.stringContaining('#duration_expr'));
    // The preceding period is incomplete, so earlier remediations are not searched.
    expect(new URLSearchParams(detailUrls[0].split('?')[1]).get('history')).toBeNull();
    fireEvent.click(within(returned).getByRole('button', { name: 'Ban' }));
    expect(await screen.findByLabelText('Duration')).toHaveValue('7d');
    expect(screen.getByLabelText('IP / Range')).toHaveValue('203.0.113.9');
    fireEvent.click(screen.getByRole('button', { name: 'Add Decision' }));
    expect(await within(returned).findByText('Decision added')).toBeInTheDocument();
    expect(addDecision).toHaveBeenCalledWith(expect.objectContaining({ ip: '203.0.113.9', duration: '7d', reason: 'Returned after remediation' }));

    const network = screen.getByText(/Example Cloud accounts for 60%/).closest('li')!;
    fireEvent.click(within(network).getByRole('button', { name: /Example Cloud accounts for/ }));
    fireEvent.click(await within(network).findByRole('button', { name: 'Block range' }));
    expect(await screen.findByLabelText('IP / Range')).toHaveValue('198.51.100.0/24');
    expect(screen.getByLabelText('Duration')).toHaveValue('24h');
    expect(new URLSearchParams(detailUrls.at(-1)!.split('?')[1]).get('network')).toBe('Example Cloud');
  });

  test('reports AppSec rules by the IPs no scenario remediated, not as a profile gap', async () => {
    const data = payload();
    const row = (label: string, remediatedIPsAnyScenario: number) => ({ label, count: 120, uniqueIPs: 10, machines: 1, remediations: 0, remediatedIPs: 0, remediatedIPsAnyScenario,
      remediationTypes: [], activeDays: 1, firstActivity: null, lastActivity: null, previous: null });
    vi.mocked(sessionFetch).mockImplementation(async () => Response.json({ ...data, scenarios: [
      row('anomaly score block: lfi: 5, anomaly: 5', 4),
      row('crowdsecurity/vpatch-CVE-2025-29927', 10),
      row('crowdsecurity/crs-942100', 0),
      // The scenario that should ban AppSec offenders is a profile gap when it does not.
      row('crowdsecurity/appsec-native', 0),
    ] } satisfies StatisticsResponse));
    mount();
    const findings = (await screen.findByRole('heading', { name: 'Findings' })).closest('.rounded-xl') as HTMLElement;
    expect(within(findings).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      expect.stringMatching(/crowdsecurity\/appsec-native raised 120 alerts from 10 IPs without a single remediation/),
      expect.stringMatching(/anomaly score block: lfi: 5, anomaly: 5 \(AppSec\) blocked 120 requests from 10 IPs in-band; another scenario remediated 4 of these IPs/),
      expect.stringMatching(/crowdsecurity\/crs-942100 \(AppSec\) blocked 120 requests from 10 IPs in-band; no scenario remediated any of these IPs/),
    ]);
    // Every IP of the virtual patch was banned by another scenario.
    expect(within(findings).queryByText(/vpatch-CVE-2025-29927/)).not.toBeInTheDocument();
    // The scenario table shows that share below the rule's own coverage, without the warning colour.
    const rule = screen.getByRole('row', { name: 'anomaly score block: lfi: 5, anomaly: 5' });
    expect(within(rule).getByText('40% by any scenario').closest('td')).not.toHaveClass('text-red-600');
    expect(within(screen.getByRole('row', { name: 'crowdsecurity/appsec-native' })).getByText('0%')).toHaveClass('text-red-600');
  });

  test('treats bot-detection alerts as remediated by the too-many scenarios', async () => {
    const data = payload();
    const row = (label: string, remediatedIPsAnyScenario: number) => ({ label, count: 120, uniqueIPs: 10, machines: 1, remediations: 0, remediatedIPs: 0, remediatedIPsAnyScenario,
      remediationTypes: [], activeDays: 1, firstActivity: null, lastActivity: null, previous: null });
    vi.mocked(sessionFetch).mockImplementation(async (url) => String(url).includes('/api/statistics/details')
      ? Response.json({ kind: 'ips', ips: [], total: 0, ranges: [], rangeTotal: 0 })
      : Response.json({ ...data, scenarios: [
      row('crowdsecurity/rejected-browser-submission', 4),
      row('crowdsecurity/suspicious-browser-submission', 2),
      // The scenarios that should ban bot-detection offenders are a profile gap when they do not.
      row('crowdsecurity/appsec-bot-challenge-too-many-submissions', 0),
    ], botDetection: {
      rejected: { alerts: 120, uniqueIPs: 10, remediatedIPsAnyScenario: 4, previous: null },
      flagged: { alerts: 120, uniqueIPs: 10, remediatedIPsAnyScenario: 2, previous: null },
      bans: { remediations: 3, remediatedIPs: 3, previous: null },
    } } satisfies StatisticsResponse));
    mount();
    const findings = (await screen.findByRole('heading', { name: 'Findings' })).closest('.rounded-xl') as HTMLElement;
    expect(within(findings).getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      expect.stringMatching(/crowdsecurity\/appsec-bot-challenge-too-many-submissions raised 120 alerts from 10 IPs without a single remediation/),
      expect.stringMatching(/Bot detection rejected 120 challenge submissions from 10 IPs; another scenario remediated 4 of these IPs/),
    ]);
    // Its help names the bot-detection scenarios, not appsec-native or appsec-vpatch.
    fireEvent.click(within(findings).getByRole('button', { name: /Bot detection rejected/ }));
    expect(await within(findings).findByText(/Repeat offenders are banned by crowdsecurity\/appsec-bot-challenge-too-many-requests/)).toBeInTheDocument();
    // A flagged submission blocks nothing, but its IPs are not a profile gap either.
    const flagged = screen.getByRole('row', { name: 'crowdsecurity/suspicious-browser-submission' });
    expect(within(flagged).getByText('20% by any scenario').closest('td')).not.toHaveClass('text-red-600');
    // Neither bot-detection alert is a hub item, so neither links to the hub.
    expect(within(flagged).queryByRole('link')).not.toBeInTheDocument();
    expect(within(screen.getByRole('row', { name: 'crowdsecurity/rejected-browser-submission' })).queryByRole('link')).not.toBeInTheDocument();
    expect(within(screen.getByRole('row', { name: 'crowdsecurity/appsec-bot-challenge-too-many-submissions' })).getByRole('link'))
      .toHaveAttribute('href', 'https://app.crowdsec.net/hub/author/crowdsecurity/scenarios/appsec-bot-challenge-too-many-submissions');
  });

  test('summarizes bot detection in its own card, even when its scenarios are not listed', async () => {
    const data = payload();
    vi.mocked(sessionFetch).mockImplementation(async (url) => String(url).includes('/api/statistics/details')
      ? Response.json({ kind: 'ips', ips: [], total: 0, ranges: [], rangeTotal: 0 })
      : Response.json({ ...data, botDetection: {
        rejected: { alerts: 1837, uniqueIPs: 1416, remediatedIPsAnyScenario: 0, previous: null },
        flagged: { alerts: 731, uniqueIPs: 602, remediatedIPsAnyScenario: 376, previous: null },
        bans: { remediations: 0, remediatedIPs: 0, previous: null },
      } } satisfies StatisticsResponse));
    mount();
    const card = (await screen.findByRole('heading', { name: 'Bot detection' })).closest('.rounded-xl') as HTMLElement;
    const rejected = within(card).getByRole('button', { name: /Rejected submissions/ });
    expect(rejected).toHaveTextContent('1,837');
    expect(rejected).toHaveTextContent('1,416 IPs · 0% remediated');
    expect(within(card).getByRole('button', { name: /Flagged submissions/ })).toHaveTextContent('602 IPs · 62% remediated');
    // Bans come from two scenarios, so they do not filter.
    expect(within(card).queryByRole('button', { name: /Bot bans/ })).not.toBeInTheDocument();
    expect(within(card).getByText('Bot bans')).toBeInTheDocument();
    // No too-many ban at all, while rejected IPs stayed unremediated: a warning.
    const findings = (await screen.findByRole('heading', { name: 'Findings' })).closest('.rounded-xl') as HTMLElement;
    expect(within(findings).getByText(/Bot detection rejected 1,837 challenge submissions from 1,416 IPs, but the appsec-bot-challenge-too-many scenarios banned no IP/))
      .toBeInTheDocument();
    // A figure filters the page to its scenario.
    fireEvent.click(rejected);
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('scenario=crowdsecurity%2Frejected-browser-submission'));
  });

  test.each([
    ['scenario', 'crowdsecurity/rejected-browser-submission'],
    ['machine', '["default","m-1"]'],
    ['target', 'web.example.com'],
    ['endpoint', '/wp-login.php'],
  ] as const)('does not report missing bot bans while a %s filter excludes them', async (key, value) => {
    const data = payload();
    vi.mocked(sessionFetch).mockImplementation(async (url) => String(url).includes('/api/statistics/details')
      ? Response.json({ kind: 'ips', ips: [], total: 0, ranges: [], rangeTotal: 0 })
      : Response.json({ ...data, filters: { ...data.filters, [key]: value }, botDetection: {
        rejected: { alerts: 20, uniqueIPs: 2, remediatedIPsAnyScenario: 1, previous: null },
        flagged: { alerts: 0, uniqueIPs: 0, remediatedIPsAnyScenario: 0, previous: null },
        // The too-many ban was raised outside the filter, so it is not counted.
        bans: { remediations: 0, remediatedIPs: 0, previous: null },
      } } satisfies StatisticsResponse));
    mount(<Statistics />, `/statistics?from=2026-10-09&to=2026-11-07&${new URLSearchParams({ [key]: value })}`);
    const findings = (await screen.findByRole('heading', { name: 'Findings' })).closest('.rounded-xl') as HTMLElement;
    expect(await within(findings).findByText(/Bot detection rejected 20 challenge submissions from 2 IPs; another scenario remediated 1 of these IPs/))
      .toBeInTheDocument();
    expect(within(findings).queryByText(/banned no IP/)).not.toBeInTheDocument();
  });

  test('shows no bot-detection card without bot-detection activity', async () => {
    vi.mocked(sessionFetch).mockImplementation(async () => Response.json(payload()));
    mount();
    await screen.findByRole('heading', { name: 'Findings' });
    expect(screen.queryByRole('heading', { name: 'Bot detection' })).not.toBeInTheDocument();
  });

  test('places the scenario button beside bulk actions in an expanded finding', async () => {
    const data = payload();
    vi.mocked(sessionFetch).mockImplementation(async (url) => {
      if (String(url).includes('/api/statistics/details')) return Response.json({
        kind: 'ips', ranges: [], rangeTotal: 0, total: 2,
        ips: ['203.0.113.9', '203.0.113.10'].map((ip) => ({ ip, alerts: 7, remediations: 0, remediationTypes: [], machines: 1, activeDays: 1, country: 'DE', asn: '42', network: 'Example', lastActivity: '2026-11-06T10:00:00Z' })),
      });
      return Response.json({ ...data, scenarios: [{ label: 'crowdsecurity/vpatch-env-access', count: 14, uniqueIPs: 2, machines: 1, remediations: 0, remediatedIPs: 0, remediatedIPsAnyScenario: 0, remediationTypes: [], activeDays: 1, firstActivity: null, lastActivity: null, previous: null }] } satisfies StatisticsResponse);
    });
    mount();
    const summary = await screen.findByRole('button', { name: /AppSec.*blocked/ });
    expect(summary).toHaveClass('cursor-pointer');
    fireEvent.click(summary);
    const finding = summary.closest('li')!;
    const bulk = await within(finding).findByRole('button', { name: 'Ban all (2)' });
    const scenario = within(finding).getByRole('button', { name: 'Show scenario' });
    expect(scenario.parentElement).toBe(bulk.parentElement);
    expect(scenario).toHaveClass('border', 'rounded-md');
    expect(within(finding).queryByRole('link', { name: 'Show scenario' })).not.toBeInTheDocument();
    fireEvent.click(scenario);
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('scenario=crowdsecurity%2Fvpatch-env-access'));
  });

  test('bans every listed IP of a finding at once and offers to bypass the allowlist for skipped ones', async () => {
    const data = payload();
    const ip = (value: string) => ({ ip: value, alerts: 7, remediations: 1, remediationTypes: [{ label: 'ban', count: 1 }], machines: 1, activeDays: 3, country: 'DE', asn: '42', network: 'Example', lastActivity: '2026-11-06T10:00:00Z', firstRemediation: '2026-11-02', remediatedBefore: false });
    const results = [{ instance_id: 'default', instance_name: 'Production', success: true }];
    vi.mocked(addDecisions)
      .mockResolvedValueOnce({ added: ['203.0.113.9', '203.0.113.11'], allowlisted: [{ value: '203.0.113.10', allowlisted: [{ instance_id: 'default', instance_name: 'Production', reason: 'office' }] }], results, succeeded: 1, failed: 0 })
      .mockResolvedValueOnce({ added: ['203.0.113.10'], allowlisted: [], results, succeeded: 1, failed: 0 });
    vi.mocked(sessionFetch).mockImplementation(async (url) => {
      if (String(url).includes('/api/statistics/details')) {
        // 30 matches: the first request lists 25, "Show more" asks for the rest.
        const size = Number(new URLSearchParams(String(url).split('?')[1]).get('size'));
        if (size !== 25) return Response.json({ kind: 'returned', ips: Array.from({ length: 30 }, (_, index) => ip(`203.0.113.${index + 9}`)), total: 30 });
        return Response.json({ kind: 'returned', ips: [ip('203.0.113.9'), ip('203.0.113.10'), ip('203.0.113.11')], total: 30 });
      }
      return Response.json({ ...data, totals: { ...data.totals, returnedAfterRemediation: 3 } } satisfies StatisticsResponse);
    });
    mount();
    const returned = (await screen.findByText(/3 IPs attacked again/)).closest('li')!;
    fireEvent.click(within(returned).getByRole('button', { name: /IPs attacked again/ }));
    expect(await within(returned).findByText('Showing 3 of 30')).toBeInTheDocument();
    fireEvent.click(await within(returned).findByRole('button', { name: 'Ban all (3)' }));
    expect(await screen.findByText('Values (3)')).toBeInTheDocument();
    expect(screen.getByLabelText('Duration')).toHaveValue('7d');
    fireEvent.click(screen.getByRole('button', { name: 'Add 3 Decisions' }));

    expect(await screen.findByText('1 allowlisted values were skipped')).toBeInTheDocument();
    expect(addDecisions).toHaveBeenCalledWith(expect.objectContaining({ values: ['203.0.113.9', '203.0.113.10', '203.0.113.11'], duration: '7d', reason: 'Returned after remediation' }));
    expect(screen.getByText('Added decisions for 2 values.')).toBeInTheDocument();
    expect(within(returned).getAllByText('Decision added')).toHaveLength(2);
    const submit = screen.getByRole('button', { name: 'Add 1 Decisions' });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Bypass allowlist'));
    fireEvent.click(submit);
    await waitFor(() => expect(screen.queryByText('Values (1)')).not.toBeInTheDocument());
    expect(addDecisions).toHaveBeenLastCalledWith(expect.objectContaining({ values: ['203.0.113.10'], bypass_allowlist: true }));
    expect(within(returned).getAllByText('Decision added')).toHaveLength(3);
    expect(within(returned).queryByRole('button', { name: /Ban all/ })).not.toBeInTheDocument();

    fireEvent.click(within(returned).getByRole('button', { name: 'Show 25 more' }));
    expect(await within(returned).findByRole('button', { name: 'Ban all (27)' })).toBeInTheDocument();
    expect(within(returned).queryByText(/^Showing/)).not.toBeInTheDocument();
  });

  test('keeps newly allowlisted bulk retry values pending on the failed instance', async () => {
    const data = payload();
    const values = ['203.0.113.9', '203.0.113.10'];
    const production = { instance_id: 'default', instance_name: 'Production', success: true };
    const edge = { instance_id: 'edge', instance_name: 'Edge' };
    vi.mocked(fetchConfig).mockResolvedValue({
      statistics: configuration, instances: [{ id: 'default', name: 'Production' }, { id: 'edge', name: 'Edge' }],
    } as ConfigResponse);
    vi.mocked(addDecisions)
      .mockResolvedValueOnce({ added: values, allowlisted: [], results: [production, { ...edge, success: false }], succeeded: 1, failed: 1 })
      .mockResolvedValueOnce({ added: [], allowlisted: values.map((value) => ({ value, allowlisted: [{ ...edge, reason: 'office' }] })), results: [], succeeded: 0, failed: 0 })
      .mockResolvedValueOnce({ added: values, allowlisted: [], results: [{ ...edge, success: true }], succeeded: 1, failed: 0 });
    vi.mocked(sessionFetch).mockImplementation(async (url) => String(url).includes('/api/statistics/details')
      ? Response.json({ kind: 'returned', ips: values.map((ip) => ({ ip, alerts: 7, remediations: 1, remediationTypes: [{ label: 'ban', count: 1 }], machines: 1, firstRemediation: '2026-11-02' })), total: 2 })
      : Response.json({ ...data, totals: { ...data.totals, returnedAfterRemediation: 2 } }));
    mount();
    const summary = await screen.findByRole('button', { name: /2 IPs attacked again/ });
    fireEvent.click(summary);
    const finding = summary.closest('li')!;
    fireEvent.click(await within(finding).findByRole('button', { name: 'Ban all (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 2 Decisions' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry failed instances' }));

    expect(await screen.findByText('2 allowlisted values were skipped')).toBeInTheDocument();
    expect(within(finding).queryByText('Decision added')).not.toBeInTheDocument();
    const submit = screen.getByRole('button', { name: 'Add 2 Decisions' });
    expect(submit).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Bypass allowlist'));
    fireEvent.click(submit);
    expect(await within(finding).findAllByText('Decision added')).toHaveLength(2);
    expect(addDecisions).toHaveBeenLastCalledWith(expect.objectContaining({
      scope: 'instance', instance_id: 'edge', values, bypass_allowlist: true,
    }));
  });

  test('compares machine activity with the preceding period', async () => {
    const data = payload();
    vi.mocked(fetchConfig).mockResolvedValue({ statistics: configuration, lookback_days: 7, instances: [{ id: 'default', name: 'Production' }, { id: 'edge', name: 'Edge' }] } as ConfigResponse);
    vi.mocked(sessionFetch).mockImplementation(async () => Response.json({
      ...data,
      coverage: { ...data.coverage, comparisonPartial: false },
      previousTotals: { alerts: 600, remediations: 2, decisions: 3, uniqueIPs: 1, remediatedIPs: 1, repeatAttackers: 1 },
      increases: [{ value: '["edge","proxy-02"]', label: 'proxy-02', current: 1896, previous: 366, change: 1530 }],
      decreases: [{ value: '["default","web-01"]', label: 'web-01', current: 50, previous: 200, change: -150 }],
      quietMachines: [{ value: '["default","dev-bastion"]', label: 'dev-bastion', previous: 120 }],
    } satisfies StatisticsResponse));
    mount();
    expect(await screen.findByText(/Machines with unchanged counts are not listed/)).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'More alerts' })).toHaveTextContent('proxy-02');
    const falling = screen.getByRole('region', { name: 'Fewer alerts' });
    expect(within(falling).getByText('−75%')).toBeInTheDocument();
    expect(within(falling).getByText('200 → 50')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'No alerts' })).toHaveTextContent('dev-bastion');
    const increase = await screen.findByRole('button', { name: /^proxy-02: 366 alerts in the preceding period, 1\D?896 in the selected period$/ });
    expect(within(increase).getByText('+418%')).toBeInTheDocument();
    expect(within(increase).getByText('Edge')).toBeInTheDocument();
    expect(within(increase).getByText(/^366 → 1\D?896$/)).toBeInTheDocument();
    fireEvent.click(increase);
    const selectedIncrease = await screen.findByRole('button', { name: /^proxy-02: 366 alerts in the preceding period/ });
    expect(selectedIncrease).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(selectedIncrease);
    await waitFor(() => expect(screen.getByTestId('location').textContent).not.toContain('machine='));
    const quiet = screen.getByRole('button', { name: 'dev-bastion: 120 alerts in the preceding period, 0 in the selected period' });
    expect(quiet).toBeDisabled();
    expect(within(quiet).getByText('−100%')).toBeInTheDocument();
    expect(within(quiet).getByText('120 → 0')).toBeInTheDocument();
  });

  test('does not compare or report period changes without a complete preceding period', async () => {
    mount();
    expect(await screen.findByText('No notable findings for this period.')).toBeInTheDocument();
    expect(screen.queryByText(/vs. preceding period/)).not.toBeInTheDocument();
  });

  test('shows disabled collection and API failures without inventing empty statistics', async () => {
    vi.mocked(fetchConfig).mockResolvedValue({ statistics: { ...configuration, settings: { ...configuration.settings, enabled: false } } } as ConfigResponse);
    vi.mocked(sessionFetch).mockResolvedValue(Response.json({ error: 'Unavailable' }, { status: 503 }));
    mount();
    expect(await screen.findByText(/Collection is disabled/)).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Statistics are unavailable');
    expect(screen.queryByText('Top IPs')).not.toBeInTheDocument();
  });
});

describe('Statistics polling', () => {
  test('recovers when the first archive becomes available', async () => {
    vi.mocked(fetchConfig).mockResolvedValueOnce({ statistics: { ...configuration, status: { ...configuration.status, revision: 0 } } } as ConfigResponse);
    vi.mocked(sessionFetch).mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
    mount();
    expect(await screen.findByRole('alert')).toHaveTextContent('Statistics are unavailable');

    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByRole('heading', { name: 'Top IPs' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  test('uses polled collection status even when the archive revision stays the same', async () => {
    mount();
    await screen.findByRole('heading', { name: 'Top IPs' });
    vi.mocked(fetchConfig).mockResolvedValueOnce({ statistics: { ...configuration, settings: { ...configuration.settings, enabled: false } } } as ConfigResponse);

    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByText(/Collection is disabled/)).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Top IPs' })).toBeInTheDocument();
    expect(sessionFetch).toHaveBeenCalledTimes(1);
  });

  test('warns when the background job failed and explains why in a tooltip', async () => {
    mount();
    await screen.findByRole('heading', { name: 'Top IPs' });
    expect(screen.queryByText('Statistics job failed')).not.toBeInTheDocument();
    vi.mocked(fetchConfig).mockResolvedValueOnce({ statistics: { ...configuration, status: { ...configuration.status, backlog: 55715, error: 'Statistics worker exceeded its 30-second timeout' } } } as ConfigResponse);

    fireEvent(document, new Event('visibilitychange'));
    const warning = await screen.findByText('Statistics job failed');
    const tooltip = screen.getByRole('tooltip');
    expect(warning.closest('[tabindex="0"]')).toHaveAttribute('aria-describedby', tooltip.id);
    expect(tooltip).toHaveTextContent('Pending observations are kept and processed again at the next scheduled run. Error: Statistics worker exceeded its 30-second timeout');
  });

  test('refreshes details in an open finding when the archive changes', async () => {
    let revision = 1;
    vi.mocked(sessionFetch).mockImplementation(async (url) => {
      if (String(url).includes('/api/statistics/details')) {
        const ips = [{ ip: '203.0.113.9', alerts: 7, remediations: 1, remediationTypes: [{ label: 'ban', count: 1 }], machines: 1, firstRemediation: '2026-11-02' }];
        if (revision === 2) ips.push({ ...ips[0], ip: '203.0.113.10' });
        return Response.json({ kind: 'returned', ips, total: ips.length });
      }
      const data = payload();
      return Response.json({ ...data, revision, totals: { ...data.totals, returnedAfterRemediation: revision } });
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /1 IPs attacked again/ }));
    expect(await screen.findByRole('row', { name: '203.0.113.9' })).toBeInTheDocument();

    revision = 2;
    vi.mocked(fetchConfig).mockResolvedValueOnce({ statistics: { ...configuration, status: { ...configuration.status, revision } } } as ConfigResponse);
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByRole('button', { name: /2 IPs attacked again/ })).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByRole('row', { name: '203.0.113.10' })).toBeInTheDocument();
  });

  test('refreshes totals and open findings after retention changes without a new archive revision', async () => {
    let settings = { ...configuration.settings, enabled: false };
    vi.mocked(fetchConfig).mockImplementation(async () => ({ statistics: { ...configuration, settings } } as ConfigResponse));
    vi.mocked(sessionFetch).mockImplementation(async (url) => {
      const restricted = settings.retentionDays === 1;
      if (String(url).includes('/api/statistics/details')) {
        const ips = (restricted ? ['203.0.113.10'] : ['203.0.113.9', '203.0.113.10'])
          .map((ip) => ({ ip, alerts: 7, remediations: 1, remediationTypes: [{ label: 'ban', count: 1 }], machines: 1, firstRemediation: '2026-11-02' }));
        return Response.json({ kind: 'returned', ips, total: ips.length });
      }
      const data = payload();
      return Response.json({
        ...data, configuration: { ...configuration, settings }, attackers: restricted ? [] : data.attackers,
        totals: { ...data.totals, returnedAfterRemediation: restricted ? 1 : 2 },
      });
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: /2 IPs attacked again/ }));
    expect(await screen.findByRole('row', { name: '203.0.113.9' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: '192.0.2.7' })).toBeInTheDocument();

    settings = { ...settings, retentionDays: 1 };
    fireEvent(document, new Event('visibilitychange'));
    expect(await screen.findByRole('button', { name: /1 IPs attacked again/ })).toHaveAttribute('aria-expanded', 'true');
    expect(await screen.findByRole('row', { name: '203.0.113.10' })).toBeInTheDocument();
    expect(screen.queryByRole('row', { name: '203.0.113.9' })).not.toBeInTheDocument();
    expect(screen.queryByRole('row', { name: '192.0.2.7' })).not.toBeInTheDocument();
  });
});

describe('Statistics selection', () => {
  const lastQuery = () => new URLSearchParams(String(vi.mocked(sessionFetch).mock.calls.at(-1)?.[0]).split('?')[1]);

  test('remembers a preset by name, mode and ranking limit across visits', async () => {
    const first = mount(<Statistics />, '/statistics');
    fireEvent.click(await screen.findByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toContain('range=7'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Mode' }), { target: { value: 'all' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Rankings' }), { target: { value: '20' } });
    await waitFor(() => expect(JSON.parse(localStorage.getItem('statistics_selection')!)).toEqual({ preset: '7', simulation: 'all', limit: '20' }));
    first.unmount();

    vi.mocked(sessionFetch).mockClear();
    mount(<Statistics />, '/statistics');
    expect(await screen.findByRole('button', { name: 'Last 7 days' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(sessionFetch).toHaveBeenCalled());
    const today = new Date().toISOString().slice(0, 10);
    expect(lastQuery().get('to')).toBe(today);
    expect(lastQuery().get('from')).toBe(new Date(Date.parse(today) - 6 * 86_400_000).toISOString().slice(0, 10));
    expect(lastQuery().get('simulation')).toBe('all');
    expect(lastQuery().get('limit')).toBe('20');
  });

  test('offers only presets that fit the retention', async () => {
    mount(<Statistics />, '/statistics');
    expect(await screen.findByRole('button', { name: 'Last 90 days' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Last 365 days' })).not.toBeInTheDocument();
  });

  test('restores a custom date range and lets the URL override it', async () => {
    localStorage.setItem('statistics_selection', JSON.stringify({ from: '2026-09-01', to: '2026-09-15', simulation: 'simulated', limit: '50' }));
    const first = mount(<Statistics />, '/statistics');
    await waitFor(() => expect(sessionFetch).toHaveBeenCalled());
    expect(lastQuery().get('from')).toBe('2026-09-01');
    expect(lastQuery().get('to')).toBe('2026-09-15');
    expect(lastQuery().get('simulation')).toBe('simulated');
    expect(screen.getByRole('button', { name: 'Last 30 days' })).toHaveAttribute('aria-pressed', 'false');
    first.unmount();

    vi.mocked(sessionFetch).mockClear();
    mount(<Statistics />, '/statistics?from=2026-10-01&to=2026-10-02');
    await waitFor(() => expect(sessionFetch).toHaveBeenCalled());
    expect(lastQuery().get('from')).toBe('2026-10-01');
    expect(lastQuery().get('limit')).toBe('50');
    await waitFor(() => expect(JSON.parse(localStorage.getItem('statistics_selection')!)).toMatchObject({ from: '2026-10-01', to: '2026-10-02' }));
  });

  test('ignores invalid stored values', async () => {
    localStorage.setItem('statistics_selection', JSON.stringify({ preset: 'forever', from: 'yesterday', simulation: 'maybe', limit: '7' }));
    mount(<Statistics />, '/statistics');
    expect(await screen.findByRole('button', { name: 'Last 30 days' })).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(sessionFetch).toHaveBeenCalled());
    expect(lastQuery().get('simulation')).toBe('live');
    expect(lastQuery().get('limit')).toBe('10');
  });

  test('retries a failed request from the error message', async () => {
    vi.mocked(sessionFetch).mockResolvedValueOnce(Response.json({ error: 'Unavailable' }, { status: 503 }));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('row', { name: '192.0.2.7' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('Statistics settings', () => {
  test('locks managed controls and saves editable settings through the API', async () => {
    const managed = { ...configuration, managed: { retentionDays: { path: 'statistics.retentionDays', env: 'CONFIG_STATISTICS_RETENTION_DAYS' } } };
    vi.mocked(sessionFetch).mockResolvedValue(Response.json({ success: true, statistics: managed }));
    const showToast = vi.fn();
    mount(<StatisticsSettings initial={managed} inputClass="" labelClass="" showToast={showToast} renderManagedLock={(source) => source ? <span>{source.env}</span> : null} />);
    const retention = await screen.findByRole('spinbutton', { name: /Retention/ });
    expect(retention).toBeDisabled();
    expect(screen.getByText(/CONFIG_STATISTICS_RETENTION_DAYS/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: /Job interval/ }), { target: { value: '30m' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Settings saved.', 'success'));
    expect(sessionFetch).toHaveBeenCalledWith('/api/config/statistics', expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled: true, jobInterval: '30m', jobTimeBudget: '30s' }) }));
  });
});

describe('dismissing findings', () => {
  const web = '["default","m-2"]';
  const scenarioRow = (label: string, count = 80): StatisticsScenario => ({ label, count, uniqueIPs: 60, machines: 2, remediations: 0, remediatedIPs: 0, remediatedIPsAnyScenario: 0, remediationTypes: [], activeDays: 1, firstActivity: null, lastActivity: null, previous: 10 });
  /** In order: a quiet machine, an unremediated scenario, returning IPs, and two in-band scenarios. */
  const respond = (probing = 80) => {
    const data = payload();
    vi.mocked(sessionFetch).mockImplementation(async () => Response.json({
      ...data, totals: { ...data.totals, returnedAfterRemediation: 4 },
      scenarios: [scenarioRow('crowdsecurity/http-technology-probing', probing), scenarioRow('crowdsecurity/vpatch-a'), scenarioRow('crowdsecurity/vpatch-b')],
      quietMachines: [{ value: web, label: 'Web', previous: 80 }],
    } satisfies StatisticsResponse));
  };
  const card = async () => (await screen.findByRole('heading', { name: 'Findings' })).closest('.rounded-xl') as HTMLElement;
  const item = async (text: RegExp) => (await within(await card()).findByText(text)).closest('li')!;
  const openMenu = async (text: RegExp) => {
    fireEvent.click(within(await item(text)).getByRole('button', { name: 'Dismiss finding' }));
    return within(screen.getByRole('menu')).getAllByRole('menuitem').map((entry) => entry.textContent);
  };
  const choose = (name: string) => fireEvent.click(screen.getByRole('menuitem', { name }));
  const findingCount = async () => within(await card()).getAllByRole('button', { name: 'Dismiss finding' }).length;

  test('hides a finding for good, whatever its counts are, and restores it', async () => {
    respond();
    const { unmount } = mount();
    expect(await openMenu(/http-technology-probing raised 80 alerts/)).toEqual(['Dismiss', 'Hide for 30 days']);
    choose('Dismiss');
    await waitFor(() => expect(screen.queryByText(/http-technology-probing raised/)).not.toBeInTheDocument());
    expect(dismissFinding).toHaveBeenCalledExactlyOnceWith({ instance: 'all', type: 'unremediated-scenario', subject: 'crowdsecurity/http-technology-probing', days: null });
    expect((await card()).contains(document.activeElement)).toBe(true);
    unmount();

    respond(95);
    vi.mocked(fetchDismissedFindings).mockResolvedValue([dismissed({ type: 'unremediated-scenario', subject: 'crowdsecurity/http-technology-probing' })]);
    mount();
    await item(/Web raised no alerts/);
    expect(screen.queryByText(/http-technology-probing raised/)).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: '1 dismissed' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    const hidden = await item(/http-technology-probing raised 95 alerts/);
    expect(within(hidden).queryByText(/Hidden until/)).not.toBeInTheDocument();
    fireEvent.click(within(hidden).getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /dismissed$/ })).not.toBeInTheDocument());
    expect(restoreFinding).toHaveBeenCalledTimes(1);
    expect(await findingCount()).toBe(5);
  });

  test('only offers to snooze findings that could mask something new, and shows until when', async () => {
    respond();
    mount();
    expect(await openMenu(/4 IPs attacked again/)).toEqual(['Hide for 30 days']);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(await openMenu(/Web raised no alerts/)).toEqual(['Hide for 30 days']);
    choose('Hide for 30 days');
    fireEvent.click(await screen.findByRole('button', { name: '1 dismissed' }));
    expect(within(await item(/Web raised no alerts/)).getByText(/^Hidden until /)).toBeInTheDocument();
    expect(dismissFinding).toHaveBeenCalledExactlyOnceWith({ instance: 'all', type: 'quiet-machine', subject: web, days: 30 });
  });

  test('dismisses and restores all in-band findings at once', async () => {
    respond();
    mount();
    expect(await openMenu(/vpatch-a/)).toEqual(['Dismiss', 'Hide for 30 days', 'Dismiss all in-band findings']);
    choose('Dismiss all in-band findings');
    fireEvent.click(await screen.findByRole('button', { name: '2 dismissed' }));
    expect(dismissFinding).toHaveBeenCalledExactlyOnceWith({ instance: 'all', type: 'in-band-scenario', subject: '*', days: null });
    fireEvent.click(within(await item(/vpatch-b/)).getByRole('button', { name: 'Restore all in-band findings' }));
    await waitFor(async () => expect(await findingCount()).toBe(5));
    expect(restoreFinding).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ instance: 'all', type: 'in-band-scenario', subject: '*' }));
  });

  test('restoring all in-band findings includes ones dismissed individually', async () => {
    respond();
    vi.mocked(fetchDismissedFindings).mockResolvedValue([
      dismissed({ type: 'in-band-scenario', subject: 'crowdsecurity/vpatch-a' }),
      dismissed({ type: 'unremediated-scenario', subject: 'crowdsecurity/http-technology-probing' }),
    ]);
    mount();
    await openMenu(/vpatch-b/);
    choose('Dismiss all in-band findings');
    fireEvent.click(await screen.findByRole('button', { name: '3 dismissed' }));
    fireEvent.click(within(await item(/vpatch-b/)).getByRole('button', { name: 'Restore all in-band findings' }));
    // Other types stay dismissed.
    expect(await screen.findByRole('button', { name: '1 dismissed' })).toBeInTheDocument();
    expect(await findingCount()).toBe(4);
    expect(vi.mocked(restoreFinding).mock.calls.map(([entry]) => entry.subject).sort()).toEqual(['*', 'crowdsecurity/vpatch-a']);
  });

  test.each(['', '&instance=default'])('keeps dismissals of the only instance that is still visible (%s)', async (selection) => {
    respond();
    vi.mocked(fetchDismissedFindings).mockResolvedValue([dismissed({ instance: 'default', type: 'in-band-scenario', subject: 'crowdsecurity/vpatch-a' })]);
    mount(<Statistics />, `/statistics?from=2026-10-09&to=2026-11-07${selection}`);
    fireEvent.click(await screen.findByRole('button', { name: '1 dismissed' }));
    expect(within(await item(/vpatch-a/)).getByRole('button', { name: 'Restore' })).toBeInTheDocument();
    // New ones apply everywhere, as there is no other instance to tell apart.
    await openMenu(/vpatch-b/);
    choose('Dismiss');
    await screen.findByRole('button', { name: '2 dismissed' });
    expect(dismissFinding).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ instance: 'all' }));
  });

  test('applies a dismissal to the instance it was made on, but machines to every view', async () => {
    vi.mocked(fetchConfig).mockResolvedValue({ statistics: configuration, lookback_days: 7, instances: [{ id: 'default', name: 'Production' }, { id: 'lab', name: 'Lab' }] } as ConfigResponse);
    respond();
    vi.mocked(fetchDismissedFindings).mockResolvedValue([
      dismissed({ instance: 'lab', type: 'in-band-scenario', subject: 'crowdsecurity/vpatch-a' }),
      dismissed({ type: 'in-band-scenario', subject: 'crowdsecurity/vpatch-b' }),
      dismissed({ type: 'returned-ips', expiresAt: '2026-01-01T00:00:00Z' }),
    ]);
    const { unmount } = mount();
    await item(/vpatch-a/);
    // The expired entry no longer hides anything.
    await item(/4 IPs attacked again/);
    expect(screen.getByRole('button', { name: '1 dismissed' })).toBeInTheDocument();
    unmount();

    mount(<Statistics />, '/statistics?from=2026-10-09&to=2026-11-07&instance=lab');
    expect(await screen.findByRole('button', { name: '2 dismissed' })).toBeInTheDocument();
    await openMenu(/http-technology-probing/);
    choose('Dismiss');
    await screen.findByRole('button', { name: '3 dismissed' });
    expect(dismissFinding).toHaveBeenLastCalledWith(expect.objectContaining({ instance: 'lab', type: 'unremediated-scenario' }));
    await openMenu(/Web raised no alerts/);
    choose('Hide for 30 days');
    await screen.findByRole('button', { name: '4 dismissed' });
    expect(dismissFinding).toHaveBeenLastCalledWith(expect.objectContaining({ instance: 'all', type: 'quiet-machine' }));
  });

  test('waits for the dismissed findings, shows all when they cannot load, and keeps a finding that cannot be saved', async () => {
    respond();
    let fail = (_error: Error) => {};
    vi.mocked(fetchDismissedFindings).mockReturnValue(new Promise((_resolve, reject) => { fail = reject; }));
    vi.mocked(dismissFinding).mockRejectedValue(new Error('offline'));
    mount();
    expect(within(await card()).getByRole('status')).toHaveTextContent('Loading...');
    expect(screen.queryByText(/Web raised no alerts/)).not.toBeInTheDocument();
    fail(new Error('offline'));
    await item(/Web raised no alerts/);
    expect(await findingCount()).toBe(5);
    await openMenu(/vpatch-a/);
    choose('Dismiss');
    expect(await within(await card()).findByRole('alert')).toHaveTextContent('Could not save the change. Try again.');
    expect(await findingCount()).toBe(5);
  });
});
