import { createDefaultConfigResponse } from './harness';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import * as api from '../../../lib/api';
import { Decisions } from '../../Decisions';
import { resetExternalLinksCache } from '../../../lib/externalLinks';

const link = (id: string, name: string, url: string, places = ['alerts', 'decisions']) => ({
    id,
    name,
    url,
    description: id === 'decision' ? 'Look the decision up' : null,
    places,
    time_padding_minutes: 15,
    instance_ids: null,
    enabled: true,
    created_at: '',
    updated_at: '',
});

function installLinks(links: unknown[]) {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => (
        String(input).includes('/api/external-links')
            ? Response.json({ links })
            : Response.json({ error: 'not found' }, { status: 404 })
    )));
}

afterEach(() => {
    cleanup();
    resetExternalLinksCache();
});

describe('Decisions page external links', () => {
    test('offers a link as a row action to read-only users', async () => {
        vi.mocked(api.fetchConfig).mockResolvedValue({
            ...createDefaultConfigResponse(),
            permissions: { mode: 'read-only', can_manage_enforcement: false, can_delete_decision: false },
        });
        installLinks([
            link('decision', 'Lookup', 'https://example.com/decision/{{decision_id}}?ip={{ip}}&alert={{alert_id}}'),
            link('alerts', 'Alert logs', 'https://example.com/logs?ip={{ip}}', ['alerts']),
        ]);
        render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);

        expect(await screen.findByRole('link', { name: 'Open decision 10 in Lookup' }))
            .toHaveAttribute('href', 'https://example.com/decision/10?ip=1.2.3.4&alert=1');
        // A link offered only on alerts stays off the decisions.
        expect(screen.queryByRole('link', { name: /Alert logs/ })).toBeNull();
        expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeVisible();
        expect(screen.queryByRole('button', { name: /Delete decision/i })).not.toBeInTheDocument();
    });

    test('lists several links in a menu next to the delete action', async () => {
        installLinks([
            link('decision', 'Lookup', 'https://example.com/decision/{{decision_id}}'),
            link('abuse', 'AbuseIPDB', 'https://www.abuseipdb.com/check/{{ip}}'),
        ]);
        render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);

        await userEvent.click(await screen.findByRole('button', { name: 'External links for decision 20' }));
        const menu = screen.getByRole('menu', { name: 'External links for decision 20' });
        expect(within(menu).getAllByRole('menuitem').map((item) => item.getAttribute('href'))).toEqual([
            'https://example.com/decision/20',
            'https://www.abuseipdb.com/check/5.6.7.8',
        ]);
        expect(menu).toHaveTextContent('Look the decision up');
    });

    test('links the scenario in the compact phone view', async () => {
        vi.stubGlobal('matchMedia', (query: string) => ({
            matches: query === '(width < 40rem)',
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        }));
        installLinks([link('hub', 'Hub', 'https://example.com/{{scenario_name}}?decision={{decision_id}}', ['scenario'])]);
        render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);

        const row = (await screen.findByText('1.2.3.4')).closest('tr')!;
        const scenarioLink = await within(row).findByRole('link', { name: 'Open in Hub' });
        expect(scenarioLink.getAttribute('href')).toMatch(/^https:\/\/example\.com\/[\w-]+\?decision=10$/);
        expect(scenarioLink).toHaveClass('relative');
    });
});
