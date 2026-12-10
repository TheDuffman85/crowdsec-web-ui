import type { AlertEvent, AlertMeta, AlertMetaValue } from '../types';
import type { MetadataFieldRanks } from './metadataFieldOrder';

export interface DisplayMetadataEntry extends AlertMeta {
    formattedValue: string;
}

export function formatMetaValue(value: AlertMetaValue | undefined): string | undefined {
    if (value == null) return undefined;

    if (typeof value === 'string') {
        return value.trim() ? value : undefined;
    }

    if (typeof value === 'object') {
        return JSON.stringify(value);
    }

    return String(value);
}

export function getDisplayMetadata(entries: AlertMeta[] | undefined): DisplayMetadataEntry[] {
    return (entries || []).flatMap((entry) => {
        const formattedValue = formatMetaValue(entry.value);
        return entry.key.trim() && formattedValue
            ? [{ ...entry, formattedValue }]
            : [];
    });
}

/**
 * Sorts entries by the saved field positions. Fields without a position follow the
 * ordered ones in the order CrowdSec sent them. Returns the input array itself when there
 * is nothing to sort, so the common case costs no allocation.
 */
export function orderDisplayMetadata<T extends Pick<AlertMeta, 'key'>>(
    entries: T[],
    ranks: MetadataFieldRanks | null,
): T[] {
    if (!ranks || entries.length < 2) {
        return entries;
    }

    const unranked = ranks.size;
    const decorated = entries.map((entry, index) => ({
        entry,
        index,
        rank: ranks.get(entry.key) ?? unranked,
    }));
    decorated.sort((a, b) => a.rank - b.rank || a.index - b.index);
    return decorated.map(({ entry }) => entry);
}

/** Field names that have a value in any of the lists, in code unit order like CrowdSec sends them. */
export function collectMetadataFieldKeys(lists: Iterable<AlertMeta[] | undefined>): string[] {
    const keys = new Set<string>();
    for (const list of lists) {
        for (const entry of list || []) {
            if (entry.key.trim() && formatMetaValue(entry.value) !== undefined) {
                keys.add(entry.key);
            }
        }
    }
    return Array.from(keys).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function isAppSecEvent(event: Pick<AlertEvent, 'meta'>): boolean {
    return event.meta?.some((meta) =>
        meta.key === 'matched_zones' || meta.key === 'rule_name' || meta.key === 'appsec_action'
    ) ?? false;
}

export function getMetaValueItems(value: AlertMetaValue): string[] | null {
    let items: unknown[] | null = Array.isArray(value) ? value : null;

    if (!items && typeof value === 'string') {
        const trimmed = value.trim();
        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            try {
                const parsed = JSON.parse(trimmed) as unknown;
                if (Array.isArray(parsed)) items = parsed;
            } catch {
                // Render malformed JSON-like strings as their original scalar value.
            }
        }
    }

    if (!items) return null;
    const formattedItems = items
        .map((item) => formatMetaValue(item as AlertMetaValue))
        .filter((item): item is string => item !== undefined);
    return formattedItems.length > 0 ? formattedItems : null;
}
