import { useCallback, useEffect, useRef } from "react";
import { useLocation, useNavigate, type To } from "react-router-dom";

function isStateObject(state: unknown): state is Record<string, unknown> {
    return typeof state === "object" && state !== null;
}

function hasHistoryFlag(state: unknown, key: string): boolean {
    return isStateObject(state) && state[key] === true;
}

function withoutHistoryFlag(state: unknown, key: string): unknown {
    if (!isStateObject(state)) return state;
    const rest = { ...state };
    delete rest[key];
    return Object.keys(rest).length > 0 ? rest : null;
}

export interface HistoryBackedOverlay {
    /** True while the overlay's history entry is the current one. */
    isActive: boolean;
    /** Pushes a history entry flagged with the overlay key, optionally at a new URL. */
    open: (to?: To) => void;
    /** Removes the overlay's history entry again; returns false when there is none. */
    close: (fallback?: To) => boolean;
    /** Moves the overlay to another URL in place, so one Back or `close` still removes it. */
    replace: (to: To) => void;
}

/**
 * Backs an overlay (modal, drawer) with a history entry flagged in its location
 * state, so the browser Back button closes it instead of leaving the page.
 * An optional URL makes the overlay shareable without pushing a second entry.
 *
 * Overlays opened on top of each other stack, because `open` keeps the flags
 * already in the state. `onBack` runs when navigation leaves the entry. While
 * `isActive`, navigations away from the overlay should use `replace` so the
 * entry does not linger in the history.
 */
export function useHistoryBackedOverlay(key: string, onBack: () => void): HistoryBackedOverlay {
    const location = useLocation();
    const navigate = useNavigate();
    const isActive = hasHistoryFlag(location.state, key);
    const activeRef = useRef(isActive);
    const pushPendingRef = useRef(false);
    const pushedEntryKeyRef = useRef<string | null>(null);
    // Recognize our entries when Forward returns to them; a reload starts with an empty set.
    const ownedEntryKeysRef = useRef(new Set<string>());
    const onBackRef = useRef(onBack);

    useEffect(() => {
        onBackRef.current = onBack;
    });

    useEffect(() => {
        // An earlier navigation, such as the close before a quick reopen, can land while the
        // push is still on its way. That is not the user leaving this overlay.
        if (pushPendingRef.current && activeRef.current && !isActive) return;
        const wasActive = activeRef.current;
        activeRef.current = isActive;
        if (isActive && pushPendingRef.current) {
            pushPendingRef.current = false;
            pushedEntryKeyRef.current = location.key;
            ownedEntryKeysRef.current.add(location.key);
        } else if (isActive && ownedEntryKeysRef.current.has(location.key)) {
            pushedEntryKeyRef.current = location.key;
        } else if (wasActive && !isActive) {
            pushedEntryKeyRef.current = null;
            onBackRef.current();
        }
    }, [isActive, location.key]);

    const open = useCallback((to?: To) => {
        if (activeRef.current) return;
        activeRef.current = true;
        pushPendingRef.current = true;
        navigate(
            to ?? { pathname: location.pathname, search: location.search, hash: location.hash },
            { state: { ...(isStateObject(location.state) ? location.state : {}), [key]: true } },
        );
    }, [key, location, navigate]);

    const close = useCallback((fallback?: To) => {
        if (!activeRef.current) return false;
        activeRef.current = false;
        if (pushedEntryKeyRef.current === location.key) {
            navigate(-1);
        } else {
            // The entry was not pushed here (e.g. restored after a reload) or its
            // URL was replaced since, so popping it would change the page.
            navigate(
                fallback ?? { pathname: location.pathname, search: location.search, hash: location.hash },
                { replace: true, state: withoutHistoryFlag(location.state, key) },
            );
        }
        pushedEntryKeyRef.current = null;
        return true;
    }, [key, location, navigate]);

    const replace = useCallback((to: To) => {
        // Replacing gives the entry a new key; keep it ours when we pushed it.
        if (activeRef.current && pushedEntryKeyRef.current === location.key) pushPendingRef.current = true;
        navigate(to, { replace: true, state: location.state });
    }, [location, navigate]);

    return { isActive, open, close, replace };
}
