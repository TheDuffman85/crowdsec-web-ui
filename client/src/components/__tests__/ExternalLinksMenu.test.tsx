import { describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ExternalLinksMenu, ExternalLinkValue } from '../ExternalLinksMenu';

const grafana = { id: 'grafana', name: 'Grafana', description: 'Logs around the alert', url: 'https://grafana.example.com/?ip=192.0.2.1' };
const abuse = { id: 'abuse', name: 'AbuseIPDB', description: null, url: 'https://www.abuseipdb.com/check/192.0.2.1' };

describe('ExternalLinksMenu', () => {
    test('renders nothing without links', () => {
        const { container } = render(<ExternalLinksMenu links={[]} />);
        expect(container).toBeEmptyDOMElement();
    });

    test('opens a single link directly in a new tab, without opening the row', async () => {
        const openRow = vi.fn();
        render(<div onClick={openRow}><ExternalLinksMenu links={[grafana]} subject="alert 1" /></div>);
        const link = screen.getByRole('link', { name: 'Open alert 1 in Grafana' });
        expect(link).toHaveAttribute('href', grafana.url);
        expect(link).toHaveAttribute('target', '_blank');
        expect(link).toHaveAttribute('rel', 'noopener noreferrer');
        link.addEventListener('click', (event) => event.preventDefault());
        await userEvent.click(link);
        expect(openRow).not.toHaveBeenCalled();
    });

    test('names a single link on the button variant', () => {
        render(<ExternalLinksMenu links={[grafana]} variant="button" />);
        expect(screen.getByRole('link', { name: 'Open in Grafana' })).toHaveTextContent('Grafana');
    });

    test('lists several links in a menu that closes with Escape', async () => {
        const openRow = vi.fn();
        const user = userEvent.setup();
        render(<div onClick={openRow}><ExternalLinksMenu links={[grafana, abuse]} subject="alert 1" /></div>);

        const trigger = screen.getByRole('button', { name: 'External links for alert 1' });
        await user.click(trigger);
        expect(openRow).not.toHaveBeenCalled();
        const menu = screen.getByRole('menu', { name: 'External links for alert 1' });
        const items = screen.getAllByRole('menuitem');
        expect(items.map((item) => item.getAttribute('href'))).toEqual([grafana.url, abuse.url]);
        expect(menu).toHaveTextContent('Logs around the alert');
        expect(items[0]).toHaveFocus();

        await user.keyboard('{ArrowDown}');
        expect(items[1]).toHaveFocus();
        await user.keyboard('{ArrowDown}');
        expect(items[0]).toHaveFocus();

        await user.keyboard('{Escape}');
        expect(screen.queryByRole('menu')).toBeNull();
        expect(trigger).toHaveFocus();
    });

    test('closes the menu on a press outside', async () => {
        const user = userEvent.setup();
        render(<><button type="button">Elsewhere</button><ExternalLinksMenu links={[grafana, abuse]} /></>);
        await user.click(screen.getByRole('button', { name: 'External links' }));
        expect(screen.getByRole('menu')).toBeInTheDocument();
        await user.click(screen.getByRole('button', { name: 'Elsewhere' }));
        expect(screen.queryByRole('menu')).toBeNull();
    });
});

describe('ExternalLinkValue', () => {
    test('is plain text without links', () => {
        render(<ExternalLinkValue links={[]} label="192.0.2.1">192.0.2.1</ExternalLinkValue>);
        expect(screen.getByText('192.0.2.1')).toHaveAttribute('title', '192.0.2.1');
        expect(screen.queryByRole('link')).toBeNull();
    });

    test('is itself the link with one link', () => {
        render(<ExternalLinkValue links={[abuse]} label="192.0.2.1">192.0.2.1</ExternalLinkValue>);
        const link = screen.getByRole('link', { name: '192.0.2.1' });
        expect(link).toHaveAttribute('href', abuse.url);
        expect(link).toHaveAttribute('title', '192.0.2.1 · Open in AbuseIPDB');
    });

    test('opens a menu with several links', async () => {
        render(<ExternalLinkValue links={[grafana, abuse]} label="192.0.2.1">192.0.2.1</ExternalLinkValue>);
        await userEvent.click(screen.getByRole('button', { name: 'External links for 192.0.2.1' }));
        expect(screen.getAllByRole('menuitem').map((item) => item.getAttribute('href'))).toEqual([grafana.url, abuse.url]);
    });
});
