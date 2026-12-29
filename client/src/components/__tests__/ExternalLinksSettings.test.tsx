import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ExternalLinksSettings } from '../ExternalLinksSettings';
import { refreshExternalLinks, resetExternalLinksCache } from '../../lib/externalLinks';
import { DEFAULT_EXTERNAL_LINKS, type ExternalLink } from '../../../../shared/external-links';

afterEach(() => {
    // Unmounts first, so forgetting the shared links does not update a rendered tab.
    cleanup();
    vi.unstubAllGlobals();
    resetExternalLinksCache();
});

const instances = [{ id: 'alpha', name: 'Customer A' }, { id: 'beta', name: 'Customer B' }];

function storedLink(overrides: Partial<ExternalLink> = {}): ExternalLink {
    return {
        id: 'grafana',
        name: 'Grafana',
        url: 'https://grafana.example.com/?ip={{ip}}',
        description: 'Logs around the alert',
        places: ['alerts', 'decisions'],
        time_padding_minutes: 15,
        instance_ids: null,
        enabled: true,
        created_at: '',
        updated_at: '',
        ...overrides,
    };
}

function installApi(initial: ExternalLink[]) {
    let links = [...initial];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : null;
        if (method === 'GET') return Response.json({ links });
        if (method === 'POST') {
            const link = storedLink({ ...(body as Partial<ExternalLink>), id: 'new' });
            links.push(link);
            return Response.json(link, { status: 201 });
        }
        if (method === 'PUT' && path.endsWith('/order')) {
            const ids = body?.ids as string[];
            links = ids.map((id) => links.find((link) => link.id === id)!);
            return Response.json({ links });
        }
        if (method === 'PUT') {
            const id = path.split('/external-links/')[1].split('/')[0];
            links = links.map((link) => (link.id === id ? { ...link, ...(body as Partial<ExternalLink>) } : link));
            return Response.json(links.find((link) => link.id === id));
        }
        if (method === 'DELETE') {
            links = links.filter((link) => !path.endsWith(`/${link.id}`));
            return Response.json({ success: true });
        }
        throw new Error(`${method} ${path}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
}

async function renderSettings(showToast = vi.fn()) {
    render(
        <ExternalLinksSettings
            canManage
            instances={instances}
            inputClass="input"
            labelClass="label"
            showToast={showToast}
        />,
    );
    // Rendering starts loading the links; waiting for that same request keeps its update inside act.
    await act(() => refreshExternalLinks());
    return showToast;
}

const requests = (fetchMock: ReturnType<typeof installApi>, method: string) => fetchMock.mock.calls
    .filter(([, init]) => (init?.method ?? 'GET') === method)
    .map(([input, init]) => ({ path: String(input), body: init?.body ? JSON.parse(String(init.body)) as unknown : undefined }));

describe('ExternalLinksSettings', () => {
    test('lists the configured links', async () => {
        installApi([storedLink(), storedLink({ id: 'abuse', name: 'AbuseIPDB', description: null, places: ['decisions', 'ip_inspector', 'source'], instance_ids: ['beta'], time_padding_minutes: 0 })]);
        await renderSettings();
        const list = await screen.findByTestId('external-links-list');
        expect(within(list).getByText('Grafana')).toBeInTheDocument();
        expect(within(list).getByText('Logs around the alert')).toBeInTheDocument();
        expect(within(list).getByText('Alerts, Decisions · Time padding: 15 min · All instances')).toBeInTheDocument();
        expect(within(list).getByText('Decisions, IP Inspector, IP / Range · Time padding: 0 min · Instances: Customer B')).toBeInTheDocument();
    });

    test('adds a link built with the placeholder buttons', async () => {
        const api = installApi([]);
        const showToast = await renderSettings();
        const user = userEvent.setup();
        expect(await screen.findByText(/No external links yet/)).toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'Add link' }));
        const dialog = screen.getByRole('dialog', { name: 'Add link' });
        await user.type(within(dialog).getByLabelText('Name'), 'AbuseIPDB');
        await user.type(within(dialog).getByLabelText('URL template'), 'https://www.abuseipdb.com/check/');
        await user.click(within(dialog).getByRole('button', { name: 'Insert {{ip}}: Source IP address' }));
        expect(within(dialog).getByLabelText('URL template')).toHaveValue('https://www.abuseipdb.com/check/{{ip}}');
        expect(within(dialog).getByTestId('external-link-preview')).toHaveTextContent('https://www.abuseipdb.com/check/192.0.2.10');

        expect(within(dialog).getByRole('checkbox', { name: 'Alerts' })).toBeChecked();
        expect(within(dialog).getByRole('checkbox', { name: 'Decisions' })).toBeChecked();
        await user.click(within(dialog).getByRole('checkbox', { name: 'Alerts' }));
        await user.click(within(dialog).getByRole('checkbox', { name: 'Scenario' }));
        await user.click(within(dialog).getByLabelText('All instances'));
        await user.click(within(dialog).getByLabelText('Customer A'));
        await user.click(within(dialog).getByRole('button', { name: 'Save' }));

        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(requests(api, 'POST')).toEqual([{
            path: expect.stringContaining('/api/external-links'),
            body: {
                name: 'AbuseIPDB',
                url: 'https://www.abuseipdb.com/check/{{ip}}',
                description: null,
                places: ['decisions', 'scenario'],
                time_padding_minutes: 15,
                instance_ids: ['beta'],
            },
        }]);
        expect(showToast).toHaveBeenCalledWith('External link "AbuseIPDB" added', 'success');
        expect(await screen.findByText('Decisions, Scenario · Time padding: 15 min · Instances: Customer B')).toBeInTheDocument();
    });

    test('cannot save a link without a place', async () => {
        const api = installApi([storedLink({ places: ['alerts'] })]);
        await renderSettings();
        const user = userEvent.setup();
        await user.click(await screen.findByRole('button', { name: 'Edit Grafana' }));
        const dialog = screen.getByRole('dialog', { name: 'Edit link' });
        expect(within(dialog).getByRole('checkbox', { name: 'Alerts' })).toBeChecked();
        expect(within(dialog).getByRole('checkbox', { name: 'Decisions' })).not.toBeChecked();

        await user.click(within(dialog).getByRole('checkbox', { name: 'Alerts' }));
        expect(within(dialog).getByRole('alert')).toHaveTextContent('Choose at least one place where the link is offered.');
        expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled();

        await user.click(within(dialog).getByRole('checkbox', { name: 'Decisions' }));
        expect(within(dialog).queryByRole('alert')).toBeNull();
        await user.click(within(dialog).getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(requests(api, 'PUT')).toEqual([{ path: expect.stringContaining('/grafana'), body: expect.objectContaining({ places: ['decisions'] }) }]);
    });

    test('explains a link that cannot be saved without sending it', async () => {
        const api = installApi([]);
        await renderSettings();
        const user = userEvent.setup();
        await user.click(await screen.findByRole('button', { name: 'Add link' }));
        const dialog = screen.getByRole('dialog', { name: 'Add link' });
        await user.type(within(dialog).getByLabelText('Name'), 'Script');
        fireEvent.change(within(dialog).getByLabelText('URL template'), { target: { value: 'javascript:alert({{ip}})' } });
        await user.click(within(dialog).getByRole('button', { name: 'Save' }));
        expect(within(dialog).getByRole('alert')).toHaveTextContent('javascript: links are not allowed.');

        fireEvent.change(within(dialog).getByLabelText('URL template'), { target: { value: 'https://example.com/{{hostname}}' } });
        await user.click(within(dialog).getByRole('button', { name: 'Save' }));
        expect(within(dialog).getByRole('alert')).toHaveTextContent('Unknown placeholder {{hostname}}.');
        expect(requests(api, 'POST')).toEqual([]);
    });

    test('edits, reorders with the keyboard, and deletes links', async () => {
        const api = installApi([storedLink(), storedLink({ id: 'abuse', name: 'AbuseIPDB' })]);
        const showToast = await renderSettings();
        const user = userEvent.setup();

        await user.click(await screen.findByRole('button', { name: 'Edit Grafana' }));
        const dialog = screen.getByRole('dialog', { name: 'Edit link' });
        const padding = within(dialog).getByLabelText('Time padding (minutes)');
        await user.clear(padding);
        await user.type(padding, '60');
        await user.click(within(dialog).getByRole('button', { name: 'Save' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        expect(requests(api, 'PUT')[0]).toMatchObject({ path: expect.stringMatching(/\/api\/external-links\/grafana$/), body: { time_padding_minutes: 60 } });
        expect(showToast).toHaveBeenCalledWith('External link "Grafana" saved', 'success');

        screen.getByRole('button', { name: 'Reorder Grafana; use the arrow keys to move it' }).focus();
        await user.keyboard('{ArrowDown}');
        await waitFor(() => expect(requests(api, 'PUT').at(-1)).toMatchObject({ body: { ids: ['abuse', 'grafana'] } }));

        await user.click(screen.getByRole('button', { name: 'Delete AbuseIPDB' }));
        const confirm = screen.getByRole('dialog', { name: 'Delete link' });
        expect(confirm).toHaveTextContent('Delete the external link "AbuseIPDB"?');
        await user.click(within(confirm).getByRole('button', { name: 'Delete' }));
        await waitFor(() => expect(screen.queryByText('AbuseIPDB')).toBeNull());
        expect(requests(api, 'DELETE')).toEqual([{ path: expect.stringMatching(/\/api\/external-links\/abuse$/), body: undefined }]);
    });

    test('turns links off and on', async () => {
        const api = installApi([storedLink()]);
        await renderSettings();
        const user = userEvent.setup();
        const toggle = screen.getByRole('switch', { name: 'Grafana' });
        expect(toggle).toBeChecked();
        await user.click(toggle);
        await waitFor(() => expect(toggle).not.toBeChecked());
        await user.click(toggle);
        await waitFor(() => expect(toggle).toBeChecked());
        expect(requests(api, 'PUT')).toEqual([false, true].map((enabled) => (
            { path: expect.stringMatching(/\/external-links\/grafana\/enabled$/), body: { enabled } }
        )));
    });

    test('keeps later changes when earlier ones are answered slowly', async () => {
        const api = installApi([storedLink(), storedLink({ id: 'abuse', name: 'AbuseIPDB' }), storedLink({ id: 'other', name: 'Other' })]);
        await renderSettings();
        const user = userEvent.setup();
        const answer = api.getMockImplementation()!;
        const release: (() => void)[] = [];
        api.mockImplementation(async (input, init) => {
            if (String(input).endsWith('/order')) await new Promise<void>((resolve) => { release.push(resolve); });
            return answer(input, init);
        });
        const names = () => screen.getAllByRole('button', { name: /^Reorder / })
            .map((handle) => handle.getAttribute('aria-label')!.replace(/^Reorder (.+);.*$/, '$1'));

        screen.getByRole('button', { name: 'Reorder Grafana; use the arrow keys to move it' }).focus();
        await user.keyboard('{ArrowDown}');
        await user.keyboard('{ArrowDown}');
        await user.click(screen.getByRole('switch', { name: 'Grafana' }));
        expect(names()).toEqual(['AbuseIPDB', 'Other', 'Grafana']);
        await waitFor(() => expect(release).toHaveLength(1));

        // The first order is confirmed; the second one stays shown while it is sent.
        await act(async () => release[0]());
        await waitFor(() => expect(release).toHaveLength(2));
        expect(names()).toEqual(['AbuseIPDB', 'Other', 'Grafana']);

        await act(async () => release[1]());
        await waitFor(() => expect(screen.getByRole('switch', { name: 'Grafana' })).not.toBeChecked());
        expect(names()).toEqual(['AbuseIPDB', 'Other', 'Grafana']);
        expect(requests(api, 'PUT').map(({ path }) => path.split('/').at(-1))).toEqual(['order', 'order', 'enabled']);
    });

    test('resets edited default links instead of deleting them', async () => {
        const [cti, map] = DEFAULT_EXTERNAL_LINKS.map((link) => storedLink({ ...link, description: null }));
        const api = installApi([{ ...cti, name: 'Edited', url: 'https://example.com' }, map, storedLink()]);
        await renderSettings();
        const user = userEvent.setup();
        expect(screen.queryByRole('button', { name: 'Delete Edited' })).toBeNull();
        expect(screen.getByRole('button', { name: 'Delete Grafana' })).toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Reset Grafana to default' })).toBeNull();
        // Nothing to reset on a link that was not edited.
        expect(screen.getByRole('button', { name: `Reset ${map.name} to default` })).toBeDisabled();

        await user.click(screen.getByRole('button', { name: 'Reset Edited to default' }));
        const confirm = screen.getByRole('dialog', { name: 'Reset to default' });
        await user.click(within(confirm).getByRole('button', { name: 'Reset' }));
        expect(await screen.findByText(cti.name)).toBeInTheDocument();
        expect(requests(api, 'PUT')).toEqual([{
            path: expect.stringMatching(new RegExp(`/external-links/${cti.id}$`)),
            body: { name: cti.name, url: cti.url, description: null, places: cti.places, time_padding_minutes: 15, instance_ids: null },
        }]);
    });
});
