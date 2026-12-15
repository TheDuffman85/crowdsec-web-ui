import { useState, useEffect, useId, useRef } from "react";
import { ChevronDown, Clock, RefreshCw } from "lucide-react";
import { useRefresh } from "../contexts/useRefresh";
import { useI18n } from "../lib/i18n";
import { apiUrl } from "../lib/basePath";
import { sessionFetch } from "../lib/sessionFetch";
import { useDateTime } from "../lib/dateTime";
import { useOptionalToast } from "../contexts/useToast";
import { Modal } from "./ui/Modal";
import type { ManualRefreshMode } from "../types";

function useLastRefreshTime(withSeconds = true) {
    const { lastUpdated } = useRefresh();
    const { t } = useI18n();
    const { formatTime } = useDateTime();
    return lastUpdated
        ? formatTime(lastUpdated, { hour: '2-digit', minute: '2-digit', ...(withSeconds && { second: '2-digit' }) })
        : t('components.sidebar.lastRefreshNever');
}

export function LastRefresh({ className, compactOnMobile }: { className: string; compactOnMobile?: boolean }) {
    const { t } = useI18n();
    const time = useLastRefreshTime();
    return (
        <span className={className}>
            {compactOnMobile && <Clock size={12} className="shrink-0 md:hidden" aria-hidden="true" />}
            <span className={compactOnMobile ? 'max-md:sr-only' : undefined}>{t('components.sidebar.lastRefresh')}</span>
            <span className={compactOnMobile ? 'md:font-mono' : 'font-mono'}>{time}</span>
        </span>
    );
}

export function RefreshControls() {
    const { isSyncing, refreshNow, manualRefreshEnabled = false } = useRefresh();
    const { t } = useI18n();
    const lastRefreshTime = useLastRefreshTime();
    const shortLastRefreshTime = useLastRefreshTime(false);
    const lastRefreshId = useId();
    const [refreshMenuOpen, setRefreshMenuOpen] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [confirmFullRefresh, setConfirmFullRefresh] = useState(false);
    const refreshMenuRef = useRef<HTMLDivElement>(null);
    const toast = useOptionalToast();

    useEffect(() => {
        if (!refreshMenuOpen) return;

        const closeMenu = (event: MouseEvent) => {
            if (!refreshMenuRef.current?.contains(event.target as Node)) setRefreshMenuOpen(false);
        };
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key === 'Escape') setRefreshMenuOpen(false);
        };
        document.addEventListener('mousedown', closeMenu);
        document.addEventListener('keydown', closeOnEscape);
        return () => {
            document.removeEventListener('mousedown', closeMenu);
            document.removeEventListener('keydown', closeOnEscape);
        };
    }, [refreshMenuOpen]);

    const runRefresh = async (mode: ManualRefreshMode) => {
        setRefreshMenuOpen(false);
        setRefreshing(true);
        try {
            if (refreshNow) {
                await refreshNow(mode);
            } else {
                const response = await sessionFetch(apiUrl('/api/cache/refresh'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ mode }),
                });
                const data = await response.json().catch(() => ({})) as { error?: string };
                if (!response.ok) throw new Error(data.error || t('components.sidebar.refresh.failed'));
            }
            toast?.addToast(t('components.sidebar.refresh.completed'), 'success');
        } catch (error) {
            toast?.addToast(error instanceof Error ? error.message : t('components.sidebar.refresh.failed'), 'danger');
        } finally {
            setRefreshing(false);
        }
    };

    if (!manualRefreshEnabled) return null;

    const refreshBusy = refreshing || isSyncing;

    return (
        <>
            <div ref={refreshMenuRef} className="relative flex items-center rounded-lg border border-gray-300 bg-white dark:border-gray-600 dark:bg-gray-800">
                <button
                    type="button"
                    onClick={() => void runRefresh('delta')}
                    disabled={refreshBusy}
                    className="flex h-9 min-w-9 items-center justify-center gap-1.5 rounded-l-md px-2 text-sm font-medium sm:gap-2 sm:px-3 text-gray-600 transition-colors hover:bg-gray-200 hover:text-gray-900 disabled:cursor-wait disabled:opacity-60 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-white"
                    aria-label={t('components.sidebar.refresh.deltaNow')}
                    aria-describedby={lastRefreshId}
                    title={`${t('components.sidebar.refresh.deltaNow')} · ${t('components.sidebar.lastRefresh')} ${lastRefreshTime}`}
                >
                    <RefreshCw size={16} className={`shrink-0 ${refreshing && !isSyncing ? 'motion-safe:animate-spin' : ''}`} />
                    <span className="hidden sm:inline">{t('components.sidebar.refresh')}</span>
                    <span id={lastRefreshId} className="text-xs font-normal text-gray-500 sm:font-mono dark:text-gray-400">
                        <span className="sr-only">{t('components.sidebar.lastRefresh')} </span>
                        <span className="max-sm:sr-only">{lastRefreshTime}</span>
                        {/* Leaves room for the page title on phones */}
                        <span className="sm:hidden" aria-hidden="true">{shortLastRefreshTime}</span>
                    </span>
                </button>
                <button
                    type="button"
                    onClick={() => setRefreshMenuOpen((open) => !open)}
                    disabled={refreshBusy}
                    className="flex h-9 w-6 items-center sm:w-7 justify-center rounded-r-md border-l border-gray-200 text-gray-600 transition-colors hover:bg-gray-200 hover:text-gray-900 disabled:cursor-wait disabled:opacity-60 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-white"
                    aria-label={t('components.sidebar.refresh.chooseType')}
                    aria-haspopup="menu"
                    aria-expanded={refreshMenuOpen}
                >
                    <ChevronDown size={15} />
                </button>
                {refreshMenuOpen && (
                    <div
                        role="menu"
                        className="absolute top-full right-0 z-20 mt-2 w-52 overflow-hidden rounded-lg border border-gray-200 bg-white p-1 shadow-xl dark:border-gray-700 dark:bg-gray-800"
                    >
                        <button
                            type="button"
                            role="menuitem"
                            onClick={() => void runRefresh('latest')}
                            className="flex min-h-11 w-full items-center rounded-md px-3 text-left text-sm font-medium text-gray-700 hover:bg-gray-100 dark:text-gray-200 dark:hover:bg-gray-700"
                        >
                            {t('components.sidebar.refresh.latestNow')}
                        </button>
                        <button
                            type="button"
                            role="menuitem"
                            onClick={() => {
                                setRefreshMenuOpen(false);
                                setConfirmFullRefresh(true);
                            }}
                            className="flex min-h-11 w-full items-center rounded-md px-3 text-left text-sm font-medium text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/30"
                        >
                            {t('components.sidebar.refresh.fullNow')}
                        </button>
                    </div>
                )}
            </div>
            <Modal
                isOpen={confirmFullRefresh}
                onClose={() => setConfirmFullRefresh(false)}
                title={t('components.sidebar.refresh.fullConfirmTitle')}
            >
                <p className="text-sm leading-6 text-gray-600 dark:text-gray-300">
                    {t('components.sidebar.refresh.fullConfirmDescription')}
                </p>
                <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                    <button
                        type="button"
                        onClick={() => setConfirmFullRefresh(false)}
                        className="min-h-11 rounded-lg border border-gray-300 px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        type="button"
                        onClick={() => {
                            setConfirmFullRefresh(false);
                            void runRefresh('full');
                        }}
                        className="min-h-11 rounded-lg bg-red-600 px-4 text-sm font-semibold text-white hover:bg-red-700"
                    >
                        {t('components.sidebar.refresh.confirmFull')}
                    </button>
                </div>
            </Modal>
        </>
    );
}
