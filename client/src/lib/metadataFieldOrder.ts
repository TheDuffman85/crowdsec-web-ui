import { useSyncExternalStore } from 'react';

const METADATA_FIELD_ORDER_STORAGE_KEY = 'crowdsec-web-ui:metadata-field-order';

/** Keeps the stored list small; fields past the limit fall back to the order CrowdSec sends. */
export const MAX_METADATA_FIELD_ORDER_LENGTH = 500;

/** Position of each ordered field name. Fields without a position go after all ordered fields. */
export type MetadataFieldRanks = ReadonlyMap<string, number>;

interface MetadataFieldOrderSnapshot {
    order: readonly string[];
    /** Null when no order is saved, so callers can skip sorting entirely. */
    ranks: MetadataFieldRanks | null;
}

const EMPTY_SNAPSHOT: MetadataFieldOrderSnapshot = { order: [], ranks: null };

let snapshot: MetadataFieldOrderSnapshot | null = null;
const listeners = new Set<() => void>();

export function normalizeMetadataFieldOrder(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return [];
    }

    const seen = new Set<string>();
    const order: string[] = [];
    for (const item of value) {
        if (typeof item !== 'string' || !item.trim() || seen.has(item)) {
            continue;
        }
        seen.add(item);
        order.push(item);
        if (order.length >= MAX_METADATA_FIELD_ORDER_LENGTH) {
            break;
        }
    }
    return order;
}

function createSnapshot(order: string[]): MetadataFieldOrderSnapshot {
    if (order.length === 0) {
        return EMPTY_SNAPSHOT;
    }
    return {
        order,
        ranks: new Map(order.map((key, index) => [key, index])),
    };
}

function readStoredOrder(): string[] {
    if (typeof window === 'undefined') {
        return [];
    }

    try {
        const rawValue = window.localStorage.getItem(METADATA_FIELD_ORDER_STORAGE_KEY);
        return rawValue ? normalizeMetadataFieldOrder(JSON.parse(rawValue)) : [];
    } catch {
        return [];
    }
}

function getSnapshot(): MetadataFieldOrderSnapshot {
    if (!snapshot) {
        snapshot = createSnapshot(readStoredOrder());
    }
    return snapshot;
}

function notifyListeners(): void {
    for (const listener of listeners) {
        listener();
    }
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((key, index) => key === b[index]);
}

/**
 * Reads the stored order again and reports whether it differs from the cached one. An
 * unchanged order keeps the cached snapshot, so subscribers see the same ranks object.
 */
function refreshFromStorage(): boolean {
    const storedOrder = readStoredOrder();
    if (snapshot && sameOrder(snapshot.order, storedOrder)) {
        return false;
    }
    snapshot = createSnapshot(storedOrder);
    return true;
}

function handleStorage(event: StorageEvent): void {
    if (event.key !== null && event.key !== METADATA_FIELD_ORDER_STORAGE_KEY) {
        return;
    }
    if (refreshFromStorage()) {
        notifyListeners();
    }
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    if (listeners.size === 1 && typeof window !== 'undefined') {
        window.addEventListener('storage', handleStorage);
        // Storage events were not heard while nothing was subscribed, so another tab may
        // have changed the order since the snapshot was cached.
        if (refreshFromStorage()) {
            listener();
        }
    }

    return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && typeof window !== 'undefined') {
            window.removeEventListener('storage', handleStorage);
        }
    };
}

export function loadMetadataFieldOrder(): readonly string[] {
    return getSnapshot().order;
}

/** Saves the field order for this browser. An empty list restores the order CrowdSec sends. */
export function saveMetadataFieldOrder(order: readonly string[]): void {
    const normalizedOrder = normalizeMetadataFieldOrder(order);
    snapshot = createSnapshot(normalizedOrder);

    if (typeof window !== 'undefined') {
        try {
            if (normalizedOrder.length === 0) {
                window.localStorage.removeItem(METADATA_FIELD_ORDER_STORAGE_KEY);
            } else {
                window.localStorage.setItem(METADATA_FIELD_ORDER_STORAGE_KEY, JSON.stringify(normalizedOrder));
            }
        } catch {
            // The field order is browser-local convenience state; ignore storage failures.
        }
    }

    notifyListeners();
}

/**
 * Returns the saved field positions, or null when none are saved. The value only changes
 * when the order is saved, so it can be passed to memoized children as is.
 */
export function useMetadataFieldRanks(): MetadataFieldRanks | null {
    return useSyncExternalStore(subscribe, () => getSnapshot().ranks, () => null);
}

/** Forgets the cached order, so the next read comes from storage again. For tests. */
export function resetMetadataFieldOrderCache(): void {
    snapshot = null;
}
