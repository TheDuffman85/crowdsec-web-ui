import { useCallback, useEffect, useState } from 'react';
import type { TableColumnPreferenceTable } from '../types';

const PHONE_QUERY = '(width < 40rem)';

function getCompactStorageKey(table: TableColumnPreferenceTable): string {
    return `crowdsec-web-ui:${table}:compact-table`;
}

function loadStoredCompact(table: TableColumnPreferenceTable): boolean {
    try {
        return window.localStorage.getItem(getCompactStorageKey(table)) !== 'false';
    } catch {
        return true;
    }
}

/** Stores the compact view of a table per page. It only applies on phones. */
export function useCompactTable(table: TableColumnPreferenceTable) {
    const [phone, setPhone] = useState(() => Boolean(window.matchMedia?.(PHONE_QUERY).matches));
    const [compact, setCompactState] = useState(() => loadStoredCompact(table));
    useEffect(() => {
        const media = window.matchMedia?.(PHONE_QUERY);
        if (!media) return;
        const onChange = () => setPhone(media.matches);
        media.addEventListener('change', onChange);
        return () => media.removeEventListener('change', onChange);
    }, []);
    const setCompact = useCallback((value: boolean) => {
        setCompactState(value);
        try {
            window.localStorage.setItem(getCompactStorageKey(table), String(value));
        } catch {
            // The compact view is browser-local convenience state; ignore storage failures.
        }
    }, [table]);
    return { phone, compact: phone && compact, setCompact };
}
