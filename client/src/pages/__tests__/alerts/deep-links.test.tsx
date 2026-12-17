import { createDefaultConfigResponse, createDeferred, flushAlertSearchDebounce, installControlledIntersectionObserver, toPaginatedAlerts } from './harness';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, parsePath, useLocation, useNavigate, type NavigateFunction } from 'react-router-dom';
import { describe, expect, test, vi } from 'vitest';
import * as api from '../../../lib/api';
import { Alerts } from '../../Alerts';
import { Sidebar } from '../../../components/Sidebar';
import { NotificationUnreadContext } from '../../../contexts/notification-unread-context';

function renderAlerts(url = '/alerts', withSidebar = false, state?: Record<string, unknown>) {
    const history: { path: string; state?: unknown; navigate?: NavigateFunction } = { path: '' };
    function Probe() {
        const location = useLocation();
        history.path = location.pathname + location.search;
        history.state = location.state;
        history.navigate = useNavigate();
        return null;
    }
    render(
        <MemoryRouter initialEntries={['/', { ...parsePath(url), state }]} initialIndex={1}>
            <Probe />
            {withSidebar && (
                <NotificationUnreadContext.Provider value={{ unreadCount: 0, setUnreadCount: vi.fn(), refreshUnreadCount: vi.fn() }}>
                    <Sidebar isOpen onClose={vi.fn()} onToggle={vi.fn()} />
                </NotificationUnreadContext.Provider>
            )}
            <div data-testid="list-scroll-container" style={{ overflow: 'auto', height: 600 }}><Alerts /></div>
        </MemoryRouter>,
    );
    return history;
}

function sidebar() {
    return within(screen.getByRole('heading', { name: 'CrowdSec Web UI', level: 1 }).closest('aside')!);
}

function multiInstanceConfig() {
    const config = createDefaultConfigResponse();
    return { ...config, instances: ['east', 'west'].map((id) => ({ id, name: id.toUpperCase(), lapi_status: config.lapi_status, sync_status: config.sync_status, prometheus: [] })) };
}

describe('alert deep links', () => {
    test('opens the addressed instance without waiting for a filtered list', async () => {
        vi.mocked(api.fetchConfig).mockResolvedValue(multiInstanceConfig());
        const list = createDeferred<Awaited<ReturnType<typeof api.fetchAlertsPaginated>>>();
        vi.mocked(api.fetchAlertsPaginated).mockReturnValueOnce(list.promise);
        renderAlerts('/alerts?id=70&instance=west&q=id%3A999');
        await screen.findByText(/^Captured at /);
        expect(api.fetchAlert).toHaveBeenCalledWith('70', 'west');
        await act(async () => list.resolve(toPaginatedAlerts([])));
    });

    test('cancels a pending search before opening an alert and preserves its history state', async () => {
        vi.mocked(api.fetchConfig).mockResolvedValue(multiInstanceConfig());
        vi.mocked(api.fetchAlertsPaginated).mockResolvedValueOnce(toPaginatedAlerts([
            { id: 70, instance_id: 'west', meta_search: '', scenario: 'crowdsecurity/ssh-bf', created_at: '2026-03-23T10:00:00Z', source: { ip: '203.0.113.70' }, decisions: [] },
        ]));
        const history = renderAlerts('/alerts?instance=all&q=id%3A70');
        const row = (await screen.findByText('203.0.113.70')).closest('tr')!;
        await userEvent.click(screen.getByRole('button', { name: 'Expand search' }));
        const input = screen.getByPlaceholderText('Filter alerts...');
        const fetchCount = vi.mocked(api.fetchAlertsPaginated).mock.calls.length;
        // Both events finish before the debounce can fire, even on a busy test worker.
        fireEvent.change(input, { target: { value: 'id:999' } });
        fireEvent.click(row);
        await screen.findByText(/^Captured at /);
        await flushAlertSearchDebounce();
        const dialog = screen.getByRole('dialog', { name: 'Alert Details #70' });
        expect(within(dialog).getByText(/^Captured at /)).toBeInTheDocument();
        expect(within(dialog).queryByText('Loading...')).not.toBeInTheDocument();
        expect(history.state).toMatchObject({ alertDetailsOpen: true });
        expect(new URLSearchParams(history.path.split('?')[1]).get('instance')).toBe('all');
        expect(new URLSearchParams(history.path.split('?')[1]).get('q')).toBe('id:70');
        expect(input).toHaveValue('id:70');
        expect(api.fetchAlertsPaginated).toHaveBeenCalledTimes(fetchCount);
        act(() => { void history.navigate!(-1); });
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(history.path).toBe('/alerts?instance=all&q=id%3A70');
        act(() => { void history.navigate!(1); });
        await screen.findByText(/^Captured at /);
        expect(history.state).toMatchObject({ alertDetailsOpen: true });
        expect(new URLSearchParams(history.path.split('?')[1]).get('instance')).toBe('all');
    });

    test('preserves overlay ownership and one Back step when a search update reaches an open modal', async () => {
        vi.mocked(api.fetchConfig).mockResolvedValue(multiInstanceConfig());
        vi.mocked(api.fetchAlertsPaginated).mockResolvedValueOnce(toPaginatedAlerts([
            { id: 70, instance_id: 'west', meta_search: '', scenario: 'crowdsecurity/ssh-bf', created_at: '2026-03-23T10:00:00Z', source: { ip: '203.0.113.70' }, decisions: [] },
        ]));
        const history = renderAlerts('/alerts?instance=all&q=id%3A70');
        const row = (await screen.findByText('203.0.113.70')).closest('tr')!;
        await userEvent.click(screen.getByRole('button', { name: 'Expand search' }));
        const input = screen.getByPlaceholderText('Filter alerts...');
        fireEvent.click(row);
        await screen.findByText(/^Captured at /);
        // A late change event must not discard the modal's history metadata.
        fireEvent.change(input, { target: { value: 'id:999' } });
        await flushAlertSearchDebounce();
        expect(new URLSearchParams(history.path.split('?')[1]).get('q')).toBe('id:999');
        expect(history.state).toMatchObject({ alertDetailsOpen: true });
        expect(new URLSearchParams(history.path.split('?')[1]).get('instance')).toBe('all');
        expect(within(screen.getByRole('dialog')).getByText(/^Captured at /)).toBeInTheDocument();
        act(() => { void history.navigate!(-1); });
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(history.path).toBe('/alerts?instance=all&q=id%3A70');
        act(() => { void history.navigate!(1); });
        await screen.findByText(/^Captured at /);
        expect(new URLSearchParams(history.path.split('?')[1]).get('q')).toBe('id:999');
        expect(history.state).toMatchObject({ alertDetailsOpen: true });
        expect(new URLSearchParams(history.path.split('?')[1]).get('instance')).toBe('all');
    });

    test('retains a restored list scope on a trailing-slash alert route', async () => {
        vi.mocked(api.fetchConfig).mockResolvedValue(multiInstanceConfig());
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ update_available: false })));
        const history = renderAlerts('/alerts/?id=70&instance=all&alert_instance=west', true, { alertDetailsOpen: true });
        await screen.findByText(/^Captured at /);
        expect(sidebar().getByRole('combobox', { name: 'Instance' })).toHaveTextContent('All instances');
        await waitFor(() => expect(api.fetchAlertsPaginated).toHaveBeenCalledWith(1, 50, expect.objectContaining({ instance: 'all' })));
        await userEvent.click(screen.getByRole('dialog').parentElement!);
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(new URLSearchParams(history.path.split('?')[1]).get('instance')).toBe('all');
    });

    test('row links use the selected instance and Back/Forward restore the modal and list scope', async () => {
        vi.mocked(api.fetchConfig).mockResolvedValue(multiInstanceConfig());
        vi.mocked(api.fetchAlertsPaginated).mockResolvedValue(toPaginatedAlerts([
            { id: 70, instance_id: 'west', meta_search: '', scenario: 'crowdsecurity/ssh-bf', created_at: '2026-03-23T10:00:00Z', source: { ip: '203.0.113.70' }, decisions: [] },
        ]));
        const history = renderAlerts('/alerts?instance=all&q=id%3A70');
        await userEvent.click((await screen.findByText('203.0.113.70')).closest('tr')!);
        await screen.findByText(/^Captured at /);
        expect(history.path).toBe('/alerts?instance=all&q=id%3A70&id=70&alert_instance=west');
        act(() => { void history.navigate!(-1); });
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(history.path).toBe('/alerts?instance=all&q=id%3A70');
        act(() => { void history.navigate!(1); });
        await screen.findByText(/^Captured at /);
        expect(screen.getByRole('dialog', { name: 'Alert Details #70' })).toBeInTheDocument();
        await userEvent.click(screen.getByRole('dialog').parentElement!);
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(history.path).toBe('/alerts?instance=all&q=id%3A70');
    });

    test.each([
        ['all', '/decisions?alert_id=70&instance=all&alert_instance=west'],
        ['west', '/decisions?alert_id=70&instance=west'],
    ])('decision links keep the %s list scope and target the alert\'s instance', async (scope, expectedHref) => {
        const decision = { id: 700, type: 'ban', value: '203.0.113.70', duration: '4h', origin: 'crowdsec', expired: false, simulated: false };
        vi.mocked(api.fetchConfig).mockResolvedValue(multiInstanceConfig());
        vi.mocked(api.fetchAlertsPaginated).mockResolvedValue(toPaginatedAlerts([
            { id: 70, instance_id: 'west', meta_search: '', scenario: 'crowdsecurity/ssh-bf', created_at: '2026-03-23T10:00:00Z', source: { ip: '203.0.113.70' }, decisions: [decision] },
        ]));
        renderAlerts(`/alerts?instance=${scope}`);
        const row = (await screen.findByText('203.0.113.70')).closest('tr')!;
        const hrefs = within(row).getAllByRole('link').map((link) => link.getAttribute('href')).filter((href) => href?.startsWith('/decisions'));
        expect(hrefs).toContain(expectedHref);
    });

    test('closing a direct link removes only its alert ID', async () => {
        const history = renderAlerts('/alerts?id=70&instance=west&q=id%3A999');
        const dialog = await screen.findByRole('dialog');
        await userEvent.click(dialog.parentElement!);
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(history.path).toBe('/alerts?instance=west&q=id%3A999');
        act(() => { void history.navigate!(-1); });
        expect(history.path).toBe('/');
    });

    test('closing a restored overlay entry removes its ID instead of reopening it', async () => {
        function Probe() { const location = useLocation(); return <output>{location.search}</output>; }
        render(<MemoryRouter initialEntries={[{ pathname: '/alerts', search: '?id=70&instance=west', state: { alertDetailsOpen: true } }]}><Probe /><Alerts /></MemoryRouter>);
        await screen.findByText(/^Captured at /);
        const dialog = screen.getByRole('dialog');
        await userEvent.click(dialog.parentElement!);
        await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
        expect(screen.getByText('?instance=west')).toBeInTheDocument();
    });

    test.each(['/alerts', '/alerts/', '/ALERTS/'])('keeps an ambiguous legacy link on %s unscoped even when the sidebar has a saved instance', async (pathname) => {
        vi.mocked(api.fetchConfig).mockResolvedValue(multiInstanceConfig());
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ update_available: false })));
        window.localStorage.setItem('crowdsec-web-ui:instance-scope', 'east');
        const history = renderAlerts(`${pathname}?id=70`, true);
        const dialog = await screen.findByRole('dialog');
        const picker = await within(dialog).findByRole('combobox', { name: 'Instance' });
        // The sidebar must have completed its own config load before checking for restoration.
        expect(await sidebar().findByRole('combobox', { name: 'Instance' })).toHaveTextContent('All instances');
        expect(history.path).toBe(`${pathname}?id=70`);
        expect(api.fetchAlert).not.toHaveBeenCalled();
        await userEvent.selectOptions(picker, 'west');
        await screen.findByText(/^Captured at /);
        expect(api.fetchAlert).toHaveBeenCalledTimes(1);
        expect(api.fetchAlert).toHaveBeenCalledWith('70', 'west');
        expect(sidebar().getByRole('combobox', { name: 'Instance' })).toHaveTextContent('All instances');
        expect(window.localStorage.getItem('crowdsec-web-ui:instance-scope')).toBe('east');
    });

    test.each(['dismiss', 'back'])('preserves loaded pages, selection, and list scope when closing with %s', async (closeMethod) => {
        vi.mocked(api.fetchConfig).mockResolvedValue(multiInstanceConfig());
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ update_available: false })));
        const triggerIntersection = installControlledIntersectionObserver();
        const alerts = Array.from({ length: 120 }, (_, index) => ({
            id: index + 1,
            instance_id: index % 2 === 0 ? 'east' : 'west',
            scenario: 'crowdsecurity/ssh-bf', created_at: '2026-03-23T10:00:00Z', meta_search: '',
            source: { ip: `10.2.0.${index + 1}` }, decisions: [],
        }));
        const fetchAlerts = vi.mocked(api.fetchAlertsPaginated);
        const originalImplementation = fetchAlerts.getMockImplementation();
        fetchAlerts.mockImplementation(async (page, pageSize, filters) => toPaginatedAlerts(
            alerts.filter((alert) => filters?.instance === 'all' || alert.instance_id === filters?.instance), page, pageSize,
        ));
        try {
            const history = renderAlerts('/alerts?instance=all', true);
            await screen.findByText('Showing 50 of 120 alerts');
            await act(async () => triggerIntersection());
            await screen.findByText('Showing 100 of 120 alerts');
            await userEvent.click(screen.getByRole('checkbox', { name: 'Select alert 1' }));
            await userEvent.click(screen.getByRole('checkbox', { name: 'Select alert 100' }));
            const lastRow = screen.getByText('10.2.0.100').closest('tr')!;
            const scrollContainer = screen.getByTestId('list-scroll-container');
            scrollContainer.scrollTop = 480;
            const listFetchCount = fetchAlerts.mock.calls.length;
            const expectPreservedList = () => {
                expect(screen.getByText('Showing 100 of 120 alerts')).toBeInTheDocument();
                expect(screen.getByRole('checkbox', { name: 'Select alert 1' })).toBeChecked();
                expect(screen.getByRole('checkbox', { name: 'Select alert 100' })).toBeChecked();
                expect(screen.getByText('10.2.0.100').closest('tr')).toBe(lastRow);
                expect(screen.getByTestId('list-scroll-container')).toBe(scrollContainer);
                expect(scrollContainer.scrollTop).toBe(480);
                expect(screen.getByRole('columnheader', { name: 'Instance' })).toBeInTheDocument();
                expect(sidebar().getByRole('combobox', { name: 'Instance' })).toHaveTextContent('All instances');
                expect(fetchAlerts).toHaveBeenCalledTimes(listFetchCount);
            };
            await userEvent.click(lastRow);
            await screen.findByText(/^Captured at /);
            expect(api.fetchAlert).toHaveBeenCalledWith('100', 'west');
            expect(history.path).toBe('/alerts?instance=all&id=100&alert_instance=west');
            expectPreservedList();
            if (closeMethod === 'back') act(() => { void history.navigate!(-1); });
            else await userEvent.click(screen.getByRole('dialog').parentElement!);
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            expect(history.path).toBe('/alerts?instance=all');
            expectPreservedList();
            // Forward and a second close must retain the saved scope as well.
            act(() => { void history.navigate!(1); });
            await screen.findByText(/^Captured at /);
            expectPreservedList();
            await userEvent.click(screen.getByRole('dialog').parentElement!);
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            expect(history.path).toBe('/alerts?instance=all');
            expectPreservedList();
        } finally {
            fetchAlerts.mockImplementation(originalImplementation!);
        }
    });

    test('opening an alert without an instance parameter keeps the loaded pages and selection', async () => {
        const triggerIntersection = installControlledIntersectionObserver();
        const alerts = Array.from({ length: 120 }, (_, index) => ({
            id: index + 1, instance_id: 'default',
            scenario: 'crowdsecurity/ssh-bf', created_at: '2026-03-23T10:00:00Z', meta_search: '',
            source: { ip: `10.2.0.${index + 1}` }, decisions: [],
        }));
        const fetchAlerts = vi.mocked(api.fetchAlertsPaginated);
        const originalImplementation = fetchAlerts.getMockImplementation();
        fetchAlerts.mockImplementation(async (page, pageSize) => toPaginatedAlerts(alerts, page, pageSize));
        try {
            const history = renderAlerts('/alerts');
            await screen.findByText('Showing 50 of 120 alerts');
            await act(async () => triggerIntersection());
            await screen.findByText('Showing 100 of 120 alerts');
            await userEvent.click(screen.getByRole('checkbox', { name: 'Select alert 100' }));
            const listFetchCount = fetchAlerts.mock.calls.length;
            const expectPreservedList = () => {
                expect(screen.getByText('Showing 100 of 120 alerts')).toBeInTheDocument();
                expect(screen.getByRole('checkbox', { name: 'Select alert 100' })).toBeChecked();
                expect(fetchAlerts).toHaveBeenCalledTimes(listFetchCount);
            };
            await userEvent.click(screen.getByText('10.2.0.100').closest('tr')!);
            await screen.findByText(/^Captured at /);
            await flushAlertSearchDebounce();
            expect(api.fetchAlert).toHaveBeenCalledWith('100', 'default');
            expect(history.path).toBe('/alerts?id=100&alert_instance=default');
            expectPreservedList();
            await userEvent.click(screen.getByRole('dialog').parentElement!);
            await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
            await flushAlertSearchDebounce();
            expect(history.path).toBe('/alerts');
            expectPreservedList();
        } finally {
            fetchAlerts.mockImplementation(originalImplementation!);
        }
    });

    test('shows unavailable errors and retries temporary failures', async () => {
        vi.mocked(api.fetchAlert).mockRejectedValueOnce(new Error('Offline'));
        renderAlerts('/alerts?id=70&instance=west');
        await userEvent.click(await screen.findByRole('button', { name: 'Retry' }));
        await screen.findByText(/^Captured at /);
        expect(api.fetchAlert).toHaveBeenCalledTimes(2);
    });

    test('shows an unavailable message for deleted or inaccessible alerts', async () => {
        vi.mocked(api.fetchAlert).mockRejectedValueOnce(new api.ApiError('Gone', 404));
        renderAlerts('/alerts?id=70&instance=west');
        expect(await screen.findByRole('alert')).toHaveTextContent('This alert is unavailable.');
        expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    });

    test('does not reopen the modal when a request finishes after closing', async () => {
        const detail = createDeferred<Awaited<ReturnType<typeof api.fetchAlert>>>();
        vi.mocked(api.fetchAlert).mockReturnValueOnce(detail.promise);
        renderAlerts('/alerts?id=70&instance=west');
        await waitFor(() => expect(api.fetchAlert).toHaveBeenCalled());
        const dialog = screen.getByRole('dialog');
        await userEvent.click(dialog.parentElement!);
        await act(async () => detail.resolve({ id: 70, scenario: 'crowdsecurity/ssh-bf', created_at: '2026-03-23T10:00:00Z', source: { ip: '203.0.113.70' }, decisions: [], events: [] }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });
});
