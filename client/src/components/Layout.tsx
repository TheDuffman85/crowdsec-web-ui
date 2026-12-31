import { Outlet, useLocation } from "react-router-dom";
import { Menu } from "lucide-react";
import { BlockedAlertDeletionsNotice } from "./BlockedAlertDeletionsNotice";
import { LapiStatus } from "./LapiStatus";
import { LastRefresh, RefreshControls } from "./RefreshControls";
import { Sidebar } from "./Sidebar";
import { SyncIncompleteNotice } from "./SyncIncompleteNotice";
import { useState, useEffect, useRef } from "react";
import { Toast } from "./Toast";
import { BackToTop } from "./BackToTop";
import { useToast } from "../contexts/useToast";
import { useRefresh } from "../contexts/useRefresh";
import { useI18n } from "../lib/i18n";
import { useHistoryBackedOverlay } from "../lib/historyOverlay";

export function Layout() {
    const { t } = useI18n();
    const { toasts, removeToast } = useToast();
    const { manualRefreshEnabled = false, syncWarningVisible = false } = useRefresh();
    const pageTopRef = useRef<HTMLDivElement | null>(null);
    const [isMenuOpen, setIsMenuOpen] = useState(() => {
        if (typeof window !== 'undefined') {
            // The saved value is the desktop preference; the mobile drawer always starts closed
            if (window.innerWidth < 1024) {
                return false;
            }
            return localStorage.getItem("menuOpen") !== "false";
        }
        return true;
    });

    useEffect(() => {
        if (window.innerWidth >= 1024) {
            localStorage.setItem("menuOpen", String(isMenuOpen));
        }
    }, [isMenuOpen]);

    // On mobile the sidebar is a drawer backed by a history entry, so the
    // browser Back button closes it instead of leaving the page.
    const menuHistory = useHistoryBackedOverlay("menuOpen", () => setIsMenuOpen(false));

    // A reload or restored tab brings the drawer's history entry back without the drawer.
    const hasStaleMenuEntry = menuHistory.isActive && !isMenuOpen;
    const closeMenuHistory = menuHistory.close;
    useEffect(() => {
        if (hasStaleMenuEntry) {
            closeMenuHistory();
        }
    }, [hasStaleMenuEntry, closeMenuHistory]);

    const closeMenu = () => {
        setIsMenuOpen(false);
        menuHistory.close();
    };

    const toggleMenu = () => {
        if (isMenuOpen) {
            closeMenu();
            return;
        }
        setIsMenuOpen(true);
        if (window.innerWidth < 1024) {
            menuHistory.open();
        }
    };

    const location = useLocation();
    const isDashboard = location.pathname === '/';
    const showsSyncWarning = syncWarningVisible
        && (isDashboard || location.pathname === '/alerts' || location.pathname === '/decisions');

    const getPageTitle = (): string => {
        switch (location.pathname) {
            case '/':
                return t('pages.dashboard.title');
            case '/statistics':
                return t('pages.statistics.title');
            case '/alerts':
                return t('pages.alerts.title');
            case '/decisions':
                return t('pages.decisions.title');
            case '/ip-inspector':
                return t('pages.ipInspector.title');
            case '/allowlists':
                return t('pages.allowlists.title');
            case '/metrics':
                return t('pages.metrics.title');
            case '/notifications':
                return t('pages.notifications.title');
            case '/settings':
                return t('pages.settings.title');
            default:
                return t('pages.dashboard.title');
        }
    };

    return (
        <div className="flex h-[100dvh] bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-gray-100 font-sans">
            {/* Mobile Sidebar Overlay */}
            <div
                className={`fixed inset-0 bg-black/50 z-40 lg:hidden transition-opacity duration-300 ease-in-out ${isMenuOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'}`}
                onClick={closeMenu}
            />

            <Sidebar
                isOpen={isMenuOpen}
                onClose={closeMenu}
                onToggle={toggleMenu}
                replaceOnNavigate={menuHistory.isActive}
            />

            <main
                data-scroll-container
                className={`${isDashboard ? 'flex flex-col' : ''} flex-1 relative w-full z-0 isolate overflow-auto transition-[padding] duration-300 ease-in-out ${isMenuOpen ? 'lg:pl-60' : 'lg:pl-16'} ${isMenuOpen ? 'lg:overflow-auto overflow-hidden touch-none lg:touch-auto' : ''}`}
            >
                <div ref={pageTopRef} className="pointer-events-none absolute left-0 top-80 h-px w-px" aria-hidden="true" />
                <header className="sticky top-0 z-30 flex shrink-0 min-h-14 items-center gap-x-3 border-b border-gray-200 bg-white px-4 py-2 max-sm:gap-x-1.5 max-[380px]:px-2 sm:min-h-[67px] lg:px-7 dark:border-gray-700 dark:bg-gray-800">
                    <button
                        onClick={toggleMenu}
                        className="-ml-2 rounded-lg p-2 hover:bg-gray-100 lg:hidden dark:hover:bg-gray-700"
                        aria-label={t('components.layout.openMenu')}
                        aria-expanded={isMenuOpen}
                    >
                        <Menu size={20} />
                    </button>
                    <h1 className="min-w-0 flex-1 truncate text-xl font-semibold tracking-tight max-[400px]:text-lg sm:text-2xl">
                        {getPageTitle()}
                    </h1>
                    <div className="flex shrink-0 items-center gap-3 max-sm:gap-1.5">
                        <LapiStatus />
                        {manualRefreshEnabled
                            ? <RefreshControls />
                            : <LastRefresh compactOnMobile className="flex items-center gap-1 text-xs text-gray-600 md:gap-2 dark:text-gray-300" />}
                    </div>
                </header>
                <div className={`${isDashboard ? 'flex flex-1 flex-col' : ''} p-4 lg:p-7 lg:[@media(max-height:850px)]:py-3`}>
                    {(isDashboard || location.pathname === '/alerts') && <BlockedAlertDeletionsNotice />}
                    {showsSyncWarning && <SyncIncompleteNotice />}
                    <Outlet />
                </div>
                <BackToTop visibilityTargetRef={pageTopRef} />
            </main>
            <div className="fixed bottom-4 right-4 z-50 flex w-[calc(100vw-2rem)] max-w-sm flex-col gap-2">
                {toasts.map((toast) => (
                    <Toast
                        key={toast.id}
                        message={toast.message}
                        type={toast.type}
                        onClose={() => removeToast(toast.id)}
                    />
                ))}
            </div>
        </div>
    );
}
