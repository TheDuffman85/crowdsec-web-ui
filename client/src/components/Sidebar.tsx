import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { LayoutDashboard, ShieldAlert, Gavel, ListChecks, Bell, X, ArrowUpCircle, BarChart3, ChartLine, ChevronLeft, Settings as SettingsIcon, LogOut, Boxes } from "lucide-react";
import { Badge } from "./ui/Badge";
import { useAuth } from "../contexts/AuthContext";
import { useNotificationUnreadCount } from "../contexts/useNotificationUnreadCount";
import { useRefresh } from "../contexts/useRefresh";
import { useState, useEffect } from "react";
import { apiUrl } from "../lib/basePath";
import { fetchConfig } from "../lib/api";
import { sessionFetch } from "../lib/sessionFetch";
import type { InstanceSummary, UpdateCheckResponse } from '../types';
import { useI18n } from "../lib/i18n";
import { DropdownSelect } from "./ui/DropdownSelect";
import { InstanceIcon } from "./InstanceIcon";
import { AppLogo } from "./AppLogo";
import { useBranding } from "../contexts/useBranding";
import { compileAlertSearch, compileDecisionSearch } from "../../../shared/search";
import { LastRefresh } from "./RefreshControls";

const METRICS_SIDEBAR_PREFERENCE_EVENT = 'metrics-sidebar-preference-changed';
const ALLOWLISTS_SIDEBAR_PREFERENCE_EVENT = 'allowlists-sidebar-preference-changed';
const STATISTICS_SIDEBAR_PREFERENCE_EVENT = 'statistics-sidebar-preference-changed';
// Custom names wrap instead of being cut off; long ones use a smaller font.
const LONG_APP_NAME_LENGTH = 24;

interface SidebarProps {
    isOpen: boolean;
    onClose: () => void;
    onToggle: () => void;
    /** The open drawer is backed by a history entry that navigations should replace. */
    replaceOnNavigate?: boolean;
}

function normalizeUpdateStatus(status: UpdateCheckResponse): UpdateCheckResponse {
    if (!status.update_available || !status.remote_version) {
        return status;
    }

    const currentVersion = import.meta.env.VITE_VERSION?.replace(/^v/i, '').trim();
    const remoteVersion = status.remote_version.replace(/^v/i, '').trim();
    if (!currentVersion || compareReleaseVersions(remoteVersion, currentVersion) > 0) {
        return status;
    }

    return {
        ...status,
        update_available: false,
    };
}

function compareReleaseVersions(left: string, right: string): number {
    const leftParts = left.split('.').map((part) => Number(part));
    const rightParts = right.split('.').map((part) => Number(part));
    const canCompareNumerically = leftParts.every(Number.isFinite) && rightParts.every(Number.isFinite);

    if (!canCompareNumerically) {
        return left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
    }

    const maxLength = Math.max(leftParts.length, rightParts.length);
    for (let index = 0; index < maxLength; index += 1) {
        const leftPart = leftParts[index] || 0;
        const rightPart = rightParts[index] || 0;
        if (leftPart !== rightPart) {
            return leftPart > rightPart ? 1 : -1;
        }
    }

    return 0;
}

export function Sidebar({ isOpen, onClose, onToggle, replaceOnNavigate = false }: SidebarProps) {
    const { authEnabled, logout, user } = useAuth();
    const { refreshSignal } = useRefresh();
    const { unreadCount } = useNotificationUnreadCount();
    const { t } = useI18n();
    const { appName } = useBranding();
    const appNameSize = appName.length > LONG_APP_NAME_LENGTH ? "text-sm" : "text-[15px]";
    const [updateStatus, setUpdateStatus] = useState<UpdateCheckResponse | null>(null);
    const [showMetricsNav, setShowMetricsNav] = useState(false);
    const [showAllowlistsNav, setShowAllowlistsNav] = useState(true);
    const [showStatisticsNav, setShowStatisticsNav] = useState(true);
    const [loadTestProfile, setLoadTestProfile] = useState<string | null>(null);
    const location = useLocation();
    const navigate = useNavigate();
    const [instances, setInstances] = useState<InstanceSummary[]>([]);
    const requestedInstance = new URLSearchParams(location.search).get('instance');
    const currentInstance = requestedInstance
        || (instances.length > 1 ? 'all' : instances[0]?.id || 'all');

    const scopedLink = (path: string) => {
        if (location.pathname === path) {
            return `${location.pathname}${location.search}${location.hash}`;
        }
        if (!['/', '/alerts', '/decisions', '/allowlists', '/metrics', '/statistics'].includes(path)) return path;

        const params = new URLSearchParams();
        if (instances.length > 1) {
            params.set('instance', currentInstance);
        }

        const currentQuery = new URLSearchParams(location.search).get('q');
        const searchPages = ['/', '/alerts', '/decisions'];
        const switchingSearchPage = (
            searchPages.includes(location.pathname)
            && searchPages.includes(path)
        );
        const destinationSupportsQuery = currentQuery && (
            path === '/'
                ? (
                    compileAlertSearch(currentQuery, { machineEnabled: true, originEnabled: true }).ok
                    && compileDecisionSearch(currentQuery, { machineEnabled: true, originEnabled: true }).ok
                )
                : path === '/alerts'
                    ? compileAlertSearch(currentQuery, { machineEnabled: true, originEnabled: true }).ok
                    : compileDecisionSearch(currentQuery, { machineEnabled: true, originEnabled: true }).ok
        );
        if (
            currentQuery
            && switchingSearchPage
            && destinationSupportsQuery
        ) {
            params.set('q', currentQuery);
        }

        return params.size > 0 ? `${path}?${params.toString()}` : path;
    };

    const changeInstance = (instanceId: string) => {
        window.localStorage.setItem('crowdsec-web-ui:instance-scope', instanceId);
        const params = new URLSearchParams(location.search);
        params.set('instance', instanceId);
        // Keep the drawer's history entry so Back still closes it
        navigate(
            `${location.pathname}?${params.toString()}`,
            replaceOnNavigate ? { replace: true, state: location.state } : undefined,
        );
    };

    useEffect(() => {
        if (instances.length <= 1 || requestedInstance) return;
        const stored = window.localStorage.getItem('crowdsec-web-ui:instance-scope');
        const restored = stored && (stored === 'all' || instances.some((instance) => instance.id === stored)) ? stored : 'all';
        const params = new URLSearchParams(location.search);
        params.set('instance', restored);
        navigate(`${location.pathname}?${params.toString()}`, { replace: true });
    }, [instances, location.pathname, location.search, navigate, requestedInstance]);

    const links = [
        { to: "/", label: "components.sidebar.nav.dashboard", icon: LayoutDashboard },
        { to: "/alerts", label: "components.sidebar.nav.alerts", icon: ShieldAlert },
        { to: "/decisions", label: "components.sidebar.nav.decisions", icon: Gavel },
        ...(showAllowlistsNav ? [{ to: "/allowlists", label: "components.sidebar.nav.allowlists", icon: ListChecks }] : []),
        ...(showStatisticsNav ? [{ to: "/statistics", label: "pages.statistics.title", icon: ChartLine }] : []),
        ...(showMetricsNav ? [{ to: "/metrics", label: "components.sidebar.nav.metrics", icon: BarChart3 }] : []),
        { to: "/notifications", label: "components.sidebar.nav.notifications", icon: Bell },
        { to: "/settings", label: "components.sidebar.nav.settings", icon: SettingsIcon },
    ];

    useEffect(() => {
        let cancelled = false;

        const checkUpdates = async () => {
            try {
                const params = new URLSearchParams();
                if (import.meta.env.VITE_VERSION) params.set('version', import.meta.env.VITE_VERSION);
                if (import.meta.env.VITE_BRANCH) params.set('branch', import.meta.env.VITE_BRANCH);
                if (import.meta.env.VITE_COMMIT_HASH) params.set('commit_hash', import.meta.env.VITE_COMMIT_HASH);
                const response = await sessionFetch(apiUrl(`/api/update-check${params.size ? `?${params.toString()}` : ''}`), { cache: 'no-store' });
                if (!response.ok || cancelled) {
                    return;
                }

                const status: UpdateCheckResponse = await response.json();
                if (!cancelled) {
                    setUpdateStatus(normalizeUpdateStatus(status));
                }
            } catch (error) {
                if (!cancelled) {
                    console.error("Failed to check for updates", error);
                }
            }
        };

        void checkUpdates();
        // Check on mount and when refresh signal triggers
        return () => {
            cancelled = true;
        };
    }, [refreshSignal]);

    useEffect(() => {
        let cancelled = false;

        const loadSidebarConfig = async () => {
            try {
                const config = await fetchConfig();
                if (!cancelled) {
                    setShowMetricsNav(config.metrics_sidebar_visible !== false);
                    setShowAllowlistsNav(config.allowlists_sidebar_visible !== false);
                    setShowStatisticsNav(config.statistics_sidebar_visible !== false);
                    setLoadTestProfile(config.deployment_mode === 'load-test'
                        ? config.load_test_profile || 'default'
                        : null);
                    setInstances(config.instances || []);
                }
            } catch (error) {
                if (!cancelled) {
                    console.error("Failed to check metrics availability", error);
                }
            }
        };

        void loadSidebarConfig();
        window.addEventListener(METRICS_SIDEBAR_PREFERENCE_EVENT, loadSidebarConfig);
        window.addEventListener(ALLOWLISTS_SIDEBAR_PREFERENCE_EVENT, loadSidebarConfig);
        window.addEventListener(STATISTICS_SIDEBAR_PREFERENCE_EVENT, loadSidebarConfig);

        return () => {
            cancelled = true;
            window.removeEventListener(METRICS_SIDEBAR_PREFERENCE_EVENT, loadSidebarConfig);
            window.removeEventListener(ALLOWLISTS_SIDEBAR_PREFERENCE_EVENT, loadSidebarConfig);
            window.removeEventListener(STATISTICS_SIDEBAR_PREFERENCE_EVENT, loadSidebarConfig);
        };
    }, []);

    const toggleLabel = t(isOpen ? 'components.sidebar.aria.collapseMenu' : 'components.sidebar.aria.expandMenu');
    const logo = (
        <AppLogo
            alt={t('components.sidebar.logoAlt', { appName })}
            className="size-8"
        />
    );

    const renderUnreadBadge = (compact = false) => {
        if (unreadCount <= 0) {
            return null;
        }

        return (
            <Badge
                aria-label={t('components.sidebar.unreadNotifications', { count: unreadCount })}
                className={compact
                    ? "absolute right-1.5 top-1.5 min-h-5 min-w-5 justify-center rounded-full bg-primary-500 px-1.5 text-white dark:bg-primary-500 dark:text-white"
                    : "ml-auto min-w-5 justify-center rounded bg-primary-400/20 px-1.5 text-primary-200 dark:bg-primary-400/20 dark:text-primary-200"
                }
            >
                {unreadCount}
            </Badge>
        );
    };

    return (
        <>
            <button
                type="button"
                onClick={onToggle}
                aria-expanded={isOpen}
                aria-label={toggleLabel}
                title={toggleLabel}
                className={`group fixed top-[33px] z-[10000] hidden size-10 -translate-x-1/2 -translate-y-1/2 items-center justify-center transition-[left] duration-300 ease-in-out lg:flex ${isOpen ? 'left-60' : 'left-16'}`}
            >
                <span className="grid size-7 place-items-center rounded-full border border-gray-300 bg-white text-gray-600 shadow-sm group-hover:border-primary-400 group-hover:text-primary-600 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:group-hover:text-primary-300">
                    <ChevronLeft size={16} className={isOpen ? '' : 'rotate-180'} />
                </span>
            </button>
            {/* Full Sidebar */}
            <aside inert={!isOpen}
                className={`
                    fixed top-0 left-0 z-[9999]
                    w-60 max-w-full h-[100dvh] overflow-y-auto
                    bg-gray-900 dark:bg-gray-950 text-white flex flex-col
                    transition-transform duration-300 ease-in-out
                    ${isOpen ? "translate-x-0" : "-translate-x-full"}
                `}
            >
            <div className="flex min-h-[67px] shrink-0 items-center justify-between gap-1 border-b border-white/10 px-4 py-3">
                <div className="flex min-w-0 items-center gap-2">
                    {isOpen ? logo : null}
                    <h1
                        className={`min-w-0 break-words [overflow-wrap:anywhere] ${appNameSize} font-semibold tracking-tight text-white leading-tight`}
                        title={appName}
                    >
                        {appName}
                    </h1>
                </div>
                {/* Close button on mobile */}
                <button
                    onClick={onClose}
                    className="lg:hidden -mr-2 p-2 rounded-md text-gray-400 hover:bg-gray-800 hover:text-white flex-shrink-0"
                    aria-label={t('components.sidebar.aria.closeMenu')}
                >
                    <X size={20} />
                </button>
            </div>
            {instances.length > 1 && (
                <div className="px-3 pt-4">
                    <label className="sr-only" htmlFor="crowdsec-instance-selector">
                        {t('components.sidebar.instance')}
                    </label>
                    <DropdownSelect
                        id="crowdsec-instance-selector"
                        variant="sidebar"
                        label={t('components.sidebar.instance')}
                        value={currentInstance}
                        onChange={changeInstance}
                        options={[
                            {
                                value: 'all',
                                label: t('components.sidebar.allInstances'),
                                icon: <Boxes className="h-4 w-4 shrink-0 text-gray-400" aria-hidden="true" />,
                            },
                            ...instances.map((instance, index) => ({
                                value: instance.id,
                                label: instance.name,
                                icon: <InstanceIcon icon={instance.icon} colorIndex={index} />,
                            })),
                        ]}
                    />
                </div>
            )}
            <nav className="flex-1 p-3 pt-5 space-y-1">
                {links.map((link) => (
                    <NavLink
                        key={link.to}
                        to={scopedLink(link.to)}
                        // Replacing the drawer's history entry also closes the drawer
                        replace={replaceOnNavigate || undefined}
                        onClick={() => {
                            if (window.innerWidth < 1024 && !replaceOnNavigate) {
                                if (onClose) {
                                    onClose();
                                }
                            }
                        }}
                        className={({ isActive }) =>
                            `flex items-center gap-3 px-3 py-2.5 text-sm rounded-lg transition-colors ${isActive
                                ? "bg-primary-400/15 text-white [&_svg]:text-primary-300"
                                : "text-gray-300 hover:bg-gray-800 hover:text-white"
                            }`
                        }
                    >
                        <div className="flex min-w-0 items-center gap-3">
                            <link.icon className="size-5 shrink-0 stroke-[1.5]" />
                            <span className="min-w-0 break-words font-medium">{t(link.label)}</span>
                        </div>
                        {link.to === "/notifications" ? renderUnreadBadge() : null}
                    </NavLink>
                ))}
            </nav>
            <div className="flex flex-col gap-4 p-4">
                {location.pathname === '/' && (
                    <LastRefresh className="flex flex-wrap justify-between gap-1 text-xs text-gray-300 sm:hidden" />
                )}
                {/* Update Notification */}
                {updateStatus?.update_available && (
                    <div className="flex items-center gap-2 text-xs text-primary-200">
                        <ArrowUpCircle className="size-4 shrink-0" />
                        <div className="flex flex-wrap gap-x-2 min-w-0">
                            <p className="font-medium">
                                {t('components.sidebar.updateAvailable')}
                            </p>
                            <p className="text-primary-300">
                                {updateStatus.release_url ? (
                                    <a
                                        href={updateStatus.release_url}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="underline hover:text-white"
                                    >
                                        v{updateStatus.remote_version}
                                    </a>
                                ) : updateStatus.remote_version ? (
                                    <>{t('components.sidebar.newVersion')}: <span className="font-mono bg-gray-800 px-1 rounded">dev-{updateStatus.remote_version}</span></>
                                ) : (
                                    <>{t('components.sidebar.newVersionAvailableForTag')} <span className="font-mono bg-gray-800 px-1 rounded">{updateStatus.tag}</span></>
                                )}
                            </p>
                        </div>
                    </div>
                )}

                {authEnabled && user && (
                    <div className="flex items-center gap-2.5 border-t border-white/10 pt-4">
                        <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-full bg-gray-700 text-sm font-medium uppercase">
                            {user.username.slice(0, 1)}
                        </span>
                        <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold text-white">{user.username}</p>
                            <p className={`text-xs ${user.role === 'read-only' ? 'text-amber-400' : 'text-gray-400'}`}>
                                {t(user.role === 'read-only' ? 'pages.settings.userRoleReadOnly' : 'pages.settings.userRoleAdmin')}
                            </p>
                        </div>
                        <button
                            type="button"
                            onClick={() => void logout()}
                            className="shrink-0 rounded-md p-1.5 text-gray-400 transition-colors hover:bg-gray-800 hover:text-white"
                            aria-label={t('pages.passwordChange.signOut')}
                            title={t('pages.passwordChange.signOut')}
                        >
                            <LogOut size={18} />
                        </button>
                    </div>
                )}

                <p className="text-[11px] text-gray-400 flex flex-wrap justify-between items-center gap-1">
                    {loadTestProfile ? (
                        <span>
                            {t('components.sidebar.loadTest')}: <span className="font-mono">{loadTestProfile}</span>
                        </span>
                    ) : import.meta.env.VITE_VERSION ? (
                        <>
                            <a
                                href={
                                    import.meta.env.VITE_BRANCH === 'dev'
                                        ? `${import.meta.env.VITE_REPO_URL}/commit/${import.meta.env.VITE_COMMIT_HASH}`
                                        : `${import.meta.env.VITE_REPO_URL}/releases/tag/${import.meta.env.VITE_VERSION}`
                                }
                                target="_blank"
                                rel="noopener noreferrer"
                                className="hover:text-primary-300 transition-colors font-mono"
                            >
                                {import.meta.env.VITE_BRANCH === 'dev' ? 'dev-' : 'v'}{import.meta.env.VITE_VERSION}
                            </a>
                            <span>{import.meta.env.VITE_BUILD_DATE}</span>
                        </>
                    ) : (
                        <>
                            <span>{t('components.sidebar.development')}</span>
                            {import.meta.env.VITE_COMMIT_HASH && (
                                <a
                                    href={`${import.meta.env.VITE_REPO_URL}/commit/${import.meta.env.VITE_COMMIT_HASH}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="hover:text-primary-300 transition-colors font-mono"
                                >
                                    ({import.meta.env.VITE_COMMIT_HASH})
                                </a>
                            )}
                        </>
                    )}
                </p>
            </div>
        </aside>

        {/* Collapsed sidebar desktop and tablet */}
        <aside inert={isOpen}
            className={`
                hidden lg:flex
                fixed top-0 left-0 z-[9998]
                w-16 h-[100dvh]
                bg-gray-900 dark:bg-gray-950 overflow-y-auto flex-col
                transition-transform duration-300 ease-in-out
                ${isOpen ? "-translate-x-full" : "translate-x-0"}
            `}
        >
            <div className="mb-4 flex min-h-[67px] shrink-0 items-center justify-center border-b border-white/10">
                {!isOpen ? logo : null}
            </div>
            {/* Nav icons */}
            <nav className="flex-1 px-2 space-y-2">
                {links.map((link) => (
                    <NavLink
                        key={link.to}
                        to={scopedLink(link.to)}
                        className={({ isActive }) =>
                            `relative flex items-center justify-center p-3 rounded-lg transition-all duration-200 group ${isActive
                                ? "bg-primary-400/15 text-white [&_svg]:text-primary-300"
                                : "text-gray-300 hover:bg-gray-800 hover:text-white"
                            }`
                        }
                        title={t(link.label)}
                    >
                        <link.icon className="w-5 h-5" />
                        {link.to === "/notifications" ? renderUnreadBadge(true) : null}
                    </NavLink>
                ))}
            </nav>
        </aside>
    </>
    );
}
