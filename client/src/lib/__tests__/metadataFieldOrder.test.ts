import { act, renderHook } from '@testing-library/react';
import { describe, expect, test } from 'vitest';
import { collectMetadataFieldKeys, orderDisplayMetadata } from '../alertMetadata';
import {
    loadMetadataFieldOrder,
    MAX_METADATA_FIELD_ORDER_LENGTH,
    normalizeMetadataFieldOrder,
    resetMetadataFieldOrderCache,
    saveMetadataFieldOrder,
    useMetadataFieldRanks,
} from '../metadataFieldOrder';

const STORAGE_KEY = 'crowdsec-web-ui:metadata-field-order';

function ranksOf(order: string[]): Map<string, number> {
    return new Map(order.map((key, index) => [key, index]));
}

const keysOf = (entries: Array<{ key: string }>) => entries.map((entry) => entry.key);

describe('orderDisplayMetadata', () => {
    const entries = [
        { key: 'datasource_type' },
        { key: 'httpMethod' },
        { key: 'httpUriPath' },
        { key: 'log_type' },
        { key: 'matched_parameter' },
    ];

    test('returns the same array when no order is saved', () => {
        expect(orderDisplayMetadata(entries, null)).toBe(entries);
    });

    test('sorts by the saved positions and keeps unplaced fields after them in their incoming order', () => {
        const ordered = orderDisplayMetadata(entries, ranksOf(['matched_parameter', 'httpUriPath', 'httpMethod', 'not_present']));
        expect(keysOf(ordered)).toEqual(['matched_parameter', 'httpUriPath', 'httpMethod', 'datasource_type', 'log_type']);
        expect(keysOf(entries)).toEqual(['datasource_type', 'httpMethod', 'httpUriPath', 'log_type', 'matched_parameter']);
    });

    test('keeps repeated keys together in their incoming order', () => {
        const repeated = [
            { key: 'host', value: 'a' },
            { key: 'service', value: 'b' },
            { key: 'host', value: 'c' },
        ];
        const ordered = orderDisplayMetadata(repeated, ranksOf(['service', 'host']));
        expect(ordered.map((entry) => entry.value)).toEqual(['b', 'a', 'c']);
    });
});

describe('collectMetadataFieldKeys', () => {
    test('collects the distinct keys with a value from every list in code unit order', () => {
        expect(collectMetadataFieldKeys([
            [{ key: 'event_name', value: 'Web Request' }, { key: 'empty', value: '  ' }],
            undefined,
            [{ key: 'eventLevel', value: 'Log' }, { key: 'event_name', value: 'Other' }, { key: ' ', value: 'x' }],
        ])).toEqual(['eventLevel', 'event_name']);
    });
});

describe('metadata field order store', () => {
    test('normalizes stored values', () => {
        expect(normalizeMetadataFieldOrder('nope')).toEqual([]);
        expect(normalizeMetadataFieldOrder(['a', 1, '', ' ', 'a', 'b'])).toEqual(['a', 'b']);
        const tooMany = Array.from({ length: MAX_METADATA_FIELD_ORDER_LENGTH + 10 }, (_, index) => `field_${index}`);
        expect(normalizeMetadataFieldOrder(tooMany)).toHaveLength(MAX_METADATA_FIELD_ORDER_LENGTH);
    });

    test('ignores broken storage', () => {
        window.localStorage.setItem(STORAGE_KEY, '{broken');
        expect(loadMetadataFieldOrder()).toEqual([]);
    });

    test('saves the order and clears it with an empty list', () => {
        saveMetadataFieldOrder(['b', 'a']);
        expect(JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '[]')).toEqual(['b', 'a']);
        resetMetadataFieldOrderCache();
        expect(loadMetadataFieldOrder()).toEqual(['b', 'a']);

        saveMetadataFieldOrder([]);
        expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
        expect(loadMetadataFieldOrder()).toEqual([]);
    });

    test('gives hooks stable ranks that only change when the order is saved', () => {
        const { result, rerender } = renderHook(() => useMetadataFieldRanks());
        expect(result.current).toBeNull();

        act(() => saveMetadataFieldOrder(['b', 'a']));
        const ranks = result.current;
        expect(ranks?.get('b')).toBe(0);
        expect(ranks?.get('a')).toBe(1);

        rerender();
        expect(result.current).toBe(ranks);
    });

    test('picks up an order another tab saved while nothing was subscribed', () => {
        act(() => saveMetadataFieldOrder(['a']));
        const first = renderHook(() => useMetadataFieldRanks());
        expect(first.result.current?.get('a')).toBe(0);
        first.unmount();

        // No listener is attached now, so this change arrives without a storage event.
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(['b', 'a']));
        window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));

        const second = renderHook(() => useMetadataFieldRanks());
        expect(second.result.current?.get('b')).toBe(0);
        expect(second.result.current?.get('a')).toBe(1);
        expect(loadMetadataFieldOrder()).toEqual(['b', 'a']);
    });

    test('keeps the same ranks when a subscriber reconnects to an unchanged order', () => {
        act(() => saveMetadataFieldOrder(['a', 'b']));
        const first = renderHook(() => useMetadataFieldRanks());
        const ranks = first.result.current;
        first.unmount();

        const second = renderHook(() => useMetadataFieldRanks());
        expect(second.result.current).toBe(ranks);
    });

    test('picks up an order saved in another tab', () => {
        const { result } = renderHook(() => useMetadataFieldRanks());
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(['x']));
        act(() => {
            window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEY }));
        });
        expect(result.current?.get('x')).toBe(0);
    });
});
