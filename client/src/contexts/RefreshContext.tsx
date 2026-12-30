import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { clearGetCaches, fetchConfig } from '../lib/api';
import { apiUrl } from '../lib/basePath';
import { sessionFetch } from '../lib/sessionFetch';
import type { BlockedAlertDeletionInstance, ManualRefreshMode, RefreshContextValue, SyncStatus, WithChildren } from '../types';
import { RefreshContext } from './refresh-context';
import { SyncStatusContext } from './sync-status-context';

function sameTime(a: Date | null, b: Date | null): boolean {
    return a === b || (a !== null && b !== null && a.getTime() === b.getTime());
}

// Polls return a fresh object every time; keep the previous one when nothing
// changed so an unchanged poll does not re-render the app.
function sameSyncStatus(a: SyncStatus | null, b: SyncStatus | null): boolean {
    return a === b || (a !== null && b !== null && JSON.stringify(a) === JSON.stringify(b));
}

export function RefreshProvider({ children }: WithChildren) {
    const [lapiConnections, setLapiConnections] = useState<Record<string, boolean> | null>(null);
    const [manualRefreshEnabled, setManualRefreshEnabled] = useState(false);
    const [ipInspectorEnabled, setIpInspectorEnabled] = useState<boolean>();
    const [syncWarningVisible, setSyncWarningVisible] = useState(false);
    const [blockedAlertDeletions, setBlockedAlertDeletions] = useState<BlockedAlertDeletionInstance[]>([]);
    const [intervalMs, setIntervalMsState] = useState(0);
    /** The refresh interval of each instance that has its own; null for one that uses `intervalMs`. */
    const [instanceIntervals, setInstanceIntervals] = useState<Array<number | null>>([null]);
    const refreshIntervals = instanceIntervals.map(interval => interval ?? intervalMs).filter(interval => interval > 0);
    const pollIntervalMs = refreshIntervals.length > 0 ? Math.min(...refreshIntervals) : 0;
    const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
    const [nextRefreshAt, setNextRefreshAt] = useState<Date | null>(null);
    const [refreshSignal, setRefreshSignal] = useState(0);
    const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);

    // Track previous sync status to detect when sync completes
    const prevIsSyncing = useRef<boolean | null>(null);
    const lastPushRevisionRef = useRef<string | null>(null);
    const startedConfigReads = useRef(0);
    const appliedConfigRead = useRef(0);

    // Function to fetch current config including sync status
    const loadConfig = useCallback(async (fresh: boolean) => {
        const read = ++startedConfigReads.current;
        // A read that started earlier can finish later, and must not bring back an older state.
        const isOutdated = () => {
            if (read < appliedConfigRead.current) return true;
            appliedConfigRead.current = read;
            return false;
        };
        try {
            const config = await fetchConfig({ fresh });
            if (isOutdated()) return;
            if (config) {
                const connections = config.instances?.length
                    ? Object.fromEntries(config.instances.map(instance => [instance.id, instance.lapi_status?.isConnected ?? false]))
                    : { default: config.lapi_status?.isConnected ?? false };
                setLapiConnections(current => current && JSON.stringify(current) === JSON.stringify(connections) ? current : connections);
                setManualRefreshEnabled(config.manual_refresh_enabled === true);
                setIpInspectorEnabled(config.ip_inspector_enabled !== false);
                setSyncWarningVisible(config.sync_warning_visible === true);
                const blocked = (config.instances ?? []).flatMap(({ id, name, blocked_alert_deletions: deletions }) => (
                    deletions ? [{
                        instanceId: id,
                        instanceName: name,
                        queued: deletions.queued,
                        reason: deletions.reason,
                        lastRequestedAt: deletions.last_requested_at,
                    }] : []
                ));
                setBlockedAlertDeletions(current => JSON.stringify(current) === JSON.stringify(blocked) ? current : blocked);
                if (config.refresh_interval !== undefined) {
                    setIntervalMsState(config.refresh_interval);
                }
                const ownIntervals = config.instances?.length
                    ? config.instances.map(({ sync_overrides: own }) => typeof own?.refreshIntervalMs === 'number' ? own.refreshIntervalMs : null)
                    : [null];
                setInstanceIntervals(current => JSON.stringify(current) === JSON.stringify(ownIntervals) ? current : ownIntervals);
                if (config.sync_status !== undefined) {
                    const nextSyncStatus = config.sync_status;
                    setSyncStatus((current) => sameSyncStatus(current, nextSyncStatus) ? current : nextSyncStatus);
                }
                if (config.cache_last_update) {
                    const cacheUpdatedAt = new Date(config.cache_last_update);
                    if (Number.isFinite(cacheUpdatedAt.getTime())) {
                        setLastUpdated((current) => sameTime(current, cacheUpdatedAt) ? current : cacheUpdatedAt);
                    }
                }
                if (config.next_refresh_at !== undefined) {
                    const parsed = config.next_refresh_at ? new Date(config.next_refresh_at) : null;
                    const nextRefresh = parsed && Number.isFinite(parsed.getTime()) ? parsed : null;
                    setNextRefreshAt((current) => sameTime(current, nextRefresh) ? current : nextRefresh);
                }
            }
        } catch (err) {
            if (isOutdated()) return;
            setLapiConnections(null);
            // The server still rejects lookups when disabled, so a failed first load must not block the page.
            setIpInspectorEnabled(current => current ?? true);
            console.error("Failed to load config", err);
        }
    }, []);
    const updateConfig = useCallback(() => loadConfig(false), [loadConfig]);

    // Fetch initial config from backend
    useEffect(() => {
        const timeoutId = window.setTimeout(() => {
            void updateConfig();
        }, 0);

        window.addEventListener('manual-refresh-setting-changed', updateConfig);
        window.addEventListener('ip-inspector-setting-changed', updateConfig);
        return () => {
            window.clearTimeout(timeoutId);
            window.removeEventListener('manual-refresh-setting-changed', updateConfig);
            window.removeEventListener('ip-inspector-setting-changed', updateConfig);
        };
    }, [updateConfig]);

    // Poll more frequently while syncing
    useEffect(() => {
        if (syncStatus?.isSyncing) {
            const pollInterval = setInterval(() => {
                updateConfig();
            }, 1000); // Poll every second during sync

            return () => clearInterval(pollInterval);
        }
    }, [syncStatus?.isSyncing, updateConfig]);

    // Trigger refresh when sync completes (transitions from true to false)
    useEffect(() => {
        const currentIsSyncing = syncStatus?.isSyncing ?? null;

        // If we were syncing and now we're not, trigger a refresh
        if (prevIsSyncing.current === true && currentIsSyncing === false) {
            console.log('Historical sync completed - triggering data refresh');
            setRefreshSignal(prev => prev + 1);
        }

        // Update the ref for next comparison
        prevIsSyncing.current = currentIsSyncing;
    }, [syncStatus?.isSyncing]);

    // Function to update interval via API
    const setIntervalMs = useCallback(async (newIntervalMs: number): Promise<void> => {
        // Convert milliseconds back to interval name
        let intervalName = '0';
        if (newIntervalMs === 5000) intervalName = '5s';
        else if (newIntervalMs === 30000) intervalName = '30s';
        else if (newIntervalMs === 60000) intervalName = '1m';
        else if (newIntervalMs === 300000) intervalName = '5m';

        try {
            const response = await sessionFetch(apiUrl('/api/config/refresh-interval'), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ interval: intervalName })
            });

            if (!response.ok) {
                throw new Error('Failed to update refresh interval');
            }

            const data = await response.json() as { new_interval_ms: number; next_refresh_at?: string | null };
            console.log('Refresh interval updated:', data);

            // Update local state to reflect backend change
            setIntervalMsState(data.new_interval_ms);
            if (data.next_refresh_at !== undefined) {
                const nextRefresh = data.next_refresh_at ? new Date(data.next_refresh_at) : null;
                setNextRefreshAt(nextRefresh && Number.isFinite(nextRefresh.getTime()) ? nextRefresh : null);
            }
        } catch (error) {
            console.error('Error updating refresh interval:', error);
            throw error;
        }
    }, []);

    const refreshNow = useCallback(async (mode: ManualRefreshMode): Promise<void> => {
        if (mode === 'full') {
            const startedAt = new Date().toISOString();
            setSyncStatus((current) => ({
                isSyncing: true,
                progress: 0,
                message: 'Starting historical data sync...',
                startedAt,
                completedAt: null,
                state: 'syncing',
                errors: [],
                instances: current?.instances?.map((instance, index) => ({
                    ...instance,
                    isSyncing: index === 0,
                    progress: 0,
                    message: index === 0 ? 'Starting historical data sync...' : '',
                    startedAt: index === 0 ? startedAt : null,
                    completedAt: null,
                    state: index === 0 ? 'syncing' : 'idle',
                    errors: [],
                })),
            }));
        }

        try {
            const response = await sessionFetch(apiUrl('/api/cache/refresh'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mode }),
            });
            const data = await response.json().catch(() => ({})) as { error?: string };
            if (!response.ok) {
                throw new Error(data.error || 'Refresh failed');
            }
        } finally {
            await updateConfig();
        }
    }, [updateConfig]);

    // Keep a bounded polling fallback even while push is connected. A WebSocket
    // can remain open while an intermediary silently drops individual messages;
    // treating an open socket as delivery confirmation can leave every page
    // stale indefinitely after one missed cache update.
    useEffect(() => {
        if (pollIntervalMs <= 0) return;

        const id = setInterval(() => {
            setRefreshSignal(prev => prev + 1);
            void updateConfig();
        }, pollIntervalMs);

        return () => clearInterval(id);
    }, [pollIntervalMs, updateConfig]);

    // Refresh the scheduler timestamp shortly after it becomes due. While a
    // refresh is still running, retry until the backend publishes its next run.
    useEffect(() => {
        if (pollIntervalMs <= 0) return;
        const delayMs = nextRefreshAt
            ? Math.max(500, nextRefreshAt.getTime() - Date.now() + 500)
            : 1000;
        const timeoutId = window.setTimeout(() => void updateConfig(), delayMs);
        return () => window.clearTimeout(timeoutId);
    }, [pollIntervalMs, nextRefreshAt, updateConfig]);

    // The backend refresh and browser polling clocks are independent. Listen
    // for the read-visible cache revision so pages refresh after the database
    // commit instead of potentially just before it.
    useEffect(() => {
        if (typeof window.WebSocket !== 'function') return;

        let stopped = false;
        let socket: WebSocket | null = null;
        let reconnectTimeout: number | null = null;
        let connectionTimeout: number | null = null;
        let idleTimeout: number | null = null;
        let reconnectAttempt = 0;
        let wasConnected = false;

        const clearConnectionTimeout = () => {
            if (connectionTimeout !== null) {
                window.clearTimeout(connectionTimeout);
                connectionTimeout = null;
            }
        };

        const resetIdleTimeout = () => {
            if (idleTimeout !== null) window.clearTimeout(idleTimeout);
            idleTimeout = window.setTimeout(() => {
                if (socket?.readyState === WebSocket.OPEN) socket.close();
            }, 70_000);
        };

        const scheduleReconnect = () => {
            if (stopped || reconnectTimeout !== null) return;
            const delayMs = Math.min(30_000, 1_000 * 2 ** Math.min(reconnectAttempt, 5));
            reconnectAttempt += 1;
            reconnectTimeout = window.setTimeout(() => {
                reconnectTimeout = null;
                connect();
            }, delayMs);
        };

        const connect = () => {
            if (stopped) return;
            const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
            socket = new window.WebSocket(`${protocol}//${window.location.host}${apiUrl('/api/cache-updates')}`);
            connectionTimeout = window.setTimeout(() => {
                if (socket?.readyState === WebSocket.CONNECTING) socket.close();
            }, 10_000);

            socket.onopen = () => {
                clearConnectionTimeout();
                reconnectAttempt = 0;
                resetIdleTimeout();
                // A config change may have been missed, and nothing else loads it while automatic refresh is off.
                if (wasConnected) void loadConfig(true);
                wasConnected = true;
            };
            socket.onmessage = (event) => {
                resetIdleTimeout();
                try {
                    const message = JSON.parse(String(event.data)) as { type?: string; updated_at?: string | null; instance_ids?: string[] };
                    // For every instance, because the selected one can change without a reload.
                    if (message.type === 'config-changed') {
                        void loadConfig(true);
                        return;
                    }
                    if (message.type !== 'ready' && message.type !== 'cache-updated') return;
                    const selectedInstance = new URLSearchParams(window.location.search).get('instance');
                    if (
                        message.type === 'cache-updated' &&
                        selectedInstance &&
                        selectedInstance !== 'all' &&
                        Array.isArray(message.instance_ids) &&
                        !message.instance_ids.includes(selectedInstance)
                    ) {
                        return;
                    }
                    const revision = message.updated_at || null;
                    const previousRevision = lastPushRevisionRef.current;
                    lastPushRevisionRef.current = revision;
                    if (revision) {
                        const cacheUpdatedAt = new Date(revision);
                        if (Number.isFinite(cacheUpdatedAt.getTime())) setLastUpdated(cacheUpdatedAt);
                    }
                    if (message.type === 'cache-updated' || (previousRevision !== null && revision !== previousRevision)) {
                        // Updates of several instances can follow each other closely. The answer to the
                        // previous one is outdated already, however recent it is.
                        clearGetCaches();
                        setRefreshSignal(prev => prev + 1);
                    }
                } catch {
                    // Ignore malformed extension or proxy messages.
                }
            };
            socket.onerror = () => {
                if (socket && socket.readyState < WebSocket.CLOSING) socket.close();
            };
            socket.onclose = () => {
                clearConnectionTimeout();
                if (idleTimeout !== null) {
                    window.clearTimeout(idleTimeout);
                    idleTimeout = null;
                }
                scheduleReconnect();
            };
        };

        connect();
        return () => {
            stopped = true;
            clearConnectionTimeout();
            if (idleTimeout !== null) window.clearTimeout(idleTimeout);
            if (reconnectTimeout !== null) window.clearTimeout(reconnectTimeout);
            if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, 'Page closed');
        };
    }, [loadConfig]);

    const isSyncing = Boolean(syncStatus?.isSyncing);
    const value = useMemo<RefreshContextValue>(() => ({
        lastUpdated,
        setLastUpdated,
        intervalMs,
        nextRefreshAt,
        setIntervalMs,
        refreshSignal,
        isSyncing,
        refreshNow,
        manualRefreshEnabled,
        ipInspectorEnabled,
        lapiConnections,
        syncWarningVisible,
        blockedAlertDeletions,
    }), [lapiConnections, syncWarningVisible, blockedAlertDeletions, manualRefreshEnabled, ipInspectorEnabled, lastUpdated, intervalMs, nextRefreshAt, setIntervalMs, refreshSignal, isSyncing, refreshNow]);

    return (
        <RefreshContext.Provider value={value}>
            <SyncStatusContext.Provider value={syncStatus}>
                {children}
            </SyncStatusContext.Provider>
        </RefreshContext.Provider>
    );
}
