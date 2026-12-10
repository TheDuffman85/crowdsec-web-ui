import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import type { AlertMeta } from '../../types';
import { loadMetadataFieldOrder, saveMetadataFieldOrder } from '../../lib/metadataFieldOrder';
import { MetadataFieldOrderModal } from '../MetadataFieldOrderModal';

const alertMeta: AlertMeta[][] = [
    [{ key: 'target_uri', value: '/login' }],
    [{ key: 'httpMethod', value: 'POST' }, { key: 'log_type', value: 'appsec' }],
];

function renderModal(onClose = vi.fn()) {
    render(<MetadataFieldOrderModal isOpen metaLists={() => alertMeta} onClose={onClose} />);
    const dialog = screen.getByRole('dialog', { name: 'Field order' });
    const rowKeys = () => Array.from(dialog.querySelectorAll<HTMLElement>('[data-field-key]'))
        .map((row) => row.dataset.fieldKey);
    return { dialog, rowKeys, onClose };
}

describe('MetadataFieldOrderModal', () => {
    test('lists saved fields first, then the other fields of the alert', () => {
        saveMetadataFieldOrder(['log_type', 'user_agent']);
        const { dialog, rowKeys } = renderModal();

        expect(rowKeys()).toEqual(['log_type', 'user_agent', 'httpMethod', 'target_uri']);
        expect(within(dialog).getAllByText('Not in this alert')).toHaveLength(1);
    });

    test('moves fields with the keyboard and saves the whole order', async () => {
        const { dialog, rowKeys, onClose } = renderModal();

        const handle = within(dialog).getByRole('button', { name: 'Drag to reorder target_uri' });
        handle.focus();
        await userEvent.keyboard('{ArrowUp}{ArrowUp}');
        expect(rowKeys()).toEqual(['target_uri', 'httpMethod', 'log_type']);
        expect(within(dialog).getByRole('button', { name: 'Drag to reorder target_uri' })).toHaveFocus();

        await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
        expect(loadMetadataFieldOrder()).toEqual(['target_uri', 'httpMethod', 'log_type']);
        expect(onClose).toHaveBeenCalled();
    });

    test('removes saved fields the alert does not have', async () => {
        saveMetadataFieldOrder(['user_agent', 'httpMethod']);
        const { dialog, rowKeys } = renderModal();

        await userEvent.click(within(dialog).getByRole('button', { name: 'Remove user_agent' }));
        expect(rowKeys()).toEqual(['httpMethod', 'log_type', 'target_uri']);

        await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
        expect(loadMetadataFieldOrder()).toEqual(['httpMethod', 'log_type', 'target_uri']);
    });

    test('reset clears the saved order', async () => {
        saveMetadataFieldOrder(['target_uri', 'user_agent']);
        const { dialog, rowKeys } = renderModal();

        await userEvent.click(within(dialog).getByRole('button', { name: 'Reset order' }));
        expect(rowKeys()).toEqual(['httpMethod', 'log_type', 'target_uri']);

        await userEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
        expect(loadMetadataFieldOrder()).toEqual([]);
    });

    test('cancel keeps the saved order', async () => {
        saveMetadataFieldOrder(['log_type']);
        const { dialog, onClose } = renderModal();

        within(dialog).getByRole('button', { name: 'Drag to reorder target_uri' }).focus();
        await userEvent.keyboard('{ArrowUp}');
        await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

        expect(loadMetadataFieldOrder()).toEqual(['log_type']);
        expect(onClose).toHaveBeenCalled();
    });
});
