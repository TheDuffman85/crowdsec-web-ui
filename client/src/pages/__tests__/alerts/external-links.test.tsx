import { createDefaultConfigResponse, installDefaultExternalLinks } from './harness';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import * as api from '../../../lib/api';
import { Alerts } from '../../Alerts';
import { resetExternalLinksCache } from '../../../lib/externalLinks';
import { DEFAULT_EXTERNAL_LINKS } from '../../../../../shared/external-links';

const links = [
    {
        id: 'grafana',
        name: 'Grafana',
        url: 'https://grafana.example.com/d/crowdsec?var-ip={{ip}}&from={{from_ms}}&to={{to_ms}}',
        description: null,
        places: ['alerts', 'decisions'],
        time_padding_minutes: 15,
        instance_ids: null,
        enabled: true,
        created_at: '',
        updated_at: '',
    },
    {
        id: 'range',
        name: 'Range lookup',
        url: 'https://example.com/range/{{range}}',
        description: null,
        places: ['alerts', 'decisions'],
        time_padding_minutes: 0,
        instance_ids: null,
        enabled: true,
        created_at: '',
        updated_at: '',
    },
    {
        id: 'decisions',
        name: 'Decision lookup',
        url: 'https://example.com/ip/{{ip}}',
        description: null,
        places: ['decisions'],
        time_padding_minutes: 0,
        instance_ids: null,
        enabled: true,
        created_at: '',
        updated_at: '',
    },
];

function installLinks(installed: unknown[] = links) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
        String(input).includes('/api/external-links')
            ? Response.json({ links: installed })
            : Response.json({ error: 'not found' }, { status: 404 })
    )));
}

function stubPhoneWidth() {
    vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(width < 40rem)',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
    }));
}

afterEach(() => {
    cleanup();
    resetExternalLinksCache();
});

describe('Alerts page external links', () => {
    test('offers the links that fit each alert to read-only users', async () => {
        vi.mocked(api.fetchConfig).mockResolvedValue({
            ...createDefaultConfigResponse(),
            permissions: { mode: 'read-only', can_manage_enforcement: false },
        });
        installLinks();
        render(<MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>);

        const link = await screen.findByRole('link', { name: 'Open alert 1 in Grafana' });
        const from = Date.parse('2026-03-23T09:45:00.000Z');
        const to = Date.parse('2026-03-23T10:15:00.000Z');
        expect(link).toHaveAttribute('href', `https://grafana.example.com/d/crowdsec?var-ip=1.2.3.4&from=${from}&to=${to}`);
        // A link offered only on decisions stays off the alerts.
        expect(screen.queryByRole('link', { name: /Decision lookup/ })).toBeNull();
        expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeVisible();
        expect(screen.queryByRole('button', { name: 'Delete Alert' })).not.toBeInTheDocument();

        // An alert about a range has no IP address, so only the link that needs the range fits it.
        const rangeRow = screen.getByText('192.168.5.0/24').closest('tr')!;
        expect(within(rangeRow).getByRole('link', { name: 'Open alert 14302 in Range lookup' }))
            .toHaveAttribute('href', 'https://example.com/range/192.168.5.0%2F24');
        expect(within(rangeRow).queryByRole('link', { name: /Grafana/ })).toBeNull();
    });

    test('offers the links in the alert details beside the enforcement actions', async () => {
        installLinks();
        render(<MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>);

        await screen.findByRole('link', { name: 'Open alert 1 in Grafana' });
        await userEvent.click(screen.getByText('5.6.7.8').closest('tr')!);
        const details = await screen.findByRole('dialog', { name: 'Alert Details #2' });
        expect(within(details).getByRole('button', { name: 'Add Decision' })).toBeInTheDocument();
        expect(within(details).getByRole('link', { name: 'Open in Grafana' }).getAttribute('href'))
            .toContain('var-ip=5.6.7.8');
    });

    test('attaches the default links to the values they belong to', async () => {
        vi.mocked(api.fetchAlert).mockResolvedValue({
            id: 2,
            created_at: '2026-03-23T10:00:00.000Z',
            scenario: 'crowdsecurity/ssh-bf',
            source: { ip: '5.6.7.8', value: '5.6.7.8', cn: 'US', as_name: 'AWS', as_number: '16509', latitude: 47.6, longitude: -122.3 },
            events: [],
            decisions: [],
        } as never);
        installLinks([
            ...DEFAULT_EXTERNAL_LINKS.map((link) => ({ ...links[0], ...link })),
            { ...links[0], id: 'as', name: 'AS lookup', url: 'https://example.com/{{as_number}}', places: ['as'] },
        ]);
        render(<MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>);

        await userEvent.click((await screen.findByText('5.6.7.8')).closest('tr')!);
        const details = await screen.findByRole('dialog', { name: 'Alert Details #2' });
        expect(await within(details).findByRole('link', { name: 'Lat: 47.6, Long: -122.3' })).toHaveAttribute('href', 'https://www.google.com/maps?q=47.6,-122.3');
        expect(within(details).getByRole('link', { name: '5.6.7.8' })).toHaveAttribute('href', 'https://app.crowdsec.net/cti/5.6.7.8');
        expect(within(details).getByRole('link', { name: 'Open in CrowdSec Hub' }))
            .toHaveAttribute('href', 'https://app.crowdsec.net/hub/author/crowdsecurity/scenarios/ssh-bf');
        // Two links on one value open a menu.
        await userEvent.click(within(details).getByRole('button', { name: 'External links for AWS (AS16509)' }));
        expect(screen.getAllByRole('menuitem').map((item) => item.getAttribute('href')))
            .toEqual(['https://bgp.he.net/AS16509', 'https://example.com/16509']);
        // None of them is an action on the alerts themselves.
        expect(screen.queryByRole('link', { name: /Open alert/ })).toBeNull();
    });

    test.each([
        [0, 0, null],
        [0, 6.6, 'https://www.google.com/maps?q=0,6.6'],
        [51.5, 0, 'https://www.google.com/maps?q=51.5,0'],
    ])('links the location at %d, %d only when it is known', async (latitude, longitude, href) => {
        vi.mocked(api.fetchAlert).mockResolvedValue({
            id: 2,
            created_at: '2026-03-23T10:00:00.000Z',
            scenario: 'crowdsecurity/ssh-bf',
            source: { ip: '5.6.7.8', value: '5.6.7.8', cn: 'US', latitude, longitude },
            events: [],
            decisions: [],
        } as never);
        installDefaultExternalLinks();
        render(<MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>);

        await userEvent.click((await screen.findByText('5.6.7.8')).closest('tr')!);
        const details = await screen.findByRole('dialog', { name: 'Alert Details #2' });
        await within(details).findByRole('link', { name: 'Open in CrowdSec Hub' });
        const maps = within(details).queryAllByRole('link').filter((link) => link.getAttribute('href')?.includes('/maps'));
        expect(maps.map((link) => link.getAttribute('href'))).toEqual(href ? [href] : []);
        if (href) expect(maps[0]).toHaveTextContent(`Lat: ${latitude}, Long: ${longitude}`);
        else expect(within(details).queryByText(/Lat:/)).toBeNull();
    });

    test('links the scenario in the compact phone view without opening the alert', async () => {
        stubPhoneWidth();
        installDefaultExternalLinks();
        render(<MemoryRouter initialEntries={['/alerts']}><Alerts /></MemoryRouter>);

        const row = (await screen.findByText('5.6.7.8')).closest('tr')!;
        const link = await within(row).findByRole('link', { name: 'Open in CrowdSec Hub' });
        expect(link.getAttribute('href')).toMatch(/^https:\/\/app\.crowdsec\.net\/hub\/author\/crowdsecurity\/scenarios\//);
        // Above the button that covers the row.
        expect(link).toHaveClass('relative');
        await userEvent.click(link);
        expect(screen.queryByRole('dialog')).toBeNull();
    });
});
