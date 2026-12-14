import { createDefaultConfigResponse } from './harness';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import * as api from '../../../lib/api';
import { Alerts } from '../../Alerts';
import { resetExternalLinksCache } from '../../../lib/externalLinks';

const links = [
    {
        id: 'grafana',
        name: 'Grafana',
        url: 'https://grafana.example.com/d/crowdsec?var-ip={{ip}}&from={{from_ms}}&to={{to_ms}}',
        description: null,
        time_padding_minutes: 15,
        instance_ids: null,
        created_at: '',
        updated_at: '',
    },
    {
        id: 'range',
        name: 'Range lookup',
        url: 'https://example.com/range/{{range}}',
        description: null,
        time_padding_minutes: 0,
        instance_ids: null,
        created_at: '',
        updated_at: '',
    },
    {
        id: 'decisions',
        name: 'Decision lookup',
        url: 'https://example.com/ip/{{ip}}',
        description: null,
        applies_to: 'decisions',
        time_padding_minutes: 0,
        instance_ids: null,
        created_at: '',
        updated_at: '',
    },
];

function installLinks() {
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
});
