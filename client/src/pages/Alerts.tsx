import { Fragment, useEffect, useLayoutEffect, useState, useRef, useCallback, useMemo, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { useSearchParams, useLocation, Link, type SetURLSearchParams } from "react-router-dom";
import { ApiError, fetchAlertsPaginated, fetchAlertSessionsPaginated, fetchAlert, deleteAlert, bulkDeleteAlerts, cleanupByIp, fetchConfig, fetchDecisionsPaginated, checkAllowlist } from "../lib/api";
import { isSimulatedAlert, isSimulatedDecision, parseSimulationFilter } from "../lib/simulation";
import { InspectorLink } from "../components/InspectorLink";
import { useRefresh } from "../contexts/useRefresh";
import { getAlertInstance, setAlertInstance } from "../lib/alertLocation";
import { useHistoryBackedOverlay } from "../lib/historyOverlay";
import { Badge } from "../components/ui/Badge";
import { Modal, type ModalNavigation } from "../components/ui/Modal";
import { AddDecisionModal } from "../components/AddDecisionModal";
import { HighlightedSearchInput } from "../components/HighlightedSearchInput";
import { CompactTableToggle } from "../components/CompactTableToggle";
import { CompactRow, type CompactRowDetail } from "../components/CompactRow";
import { useCompactTable } from "../lib/useCompactTable";
import { FilterContextAction } from "../components/FilterBar";
import { CollapsibleSearchControls } from "../components/CollapsibleSearchControls";
import { SavedFiltersMenu } from "../components/SavedFiltersMenu";
import { useRecentFilter } from "../lib/savedFilters";
import { SearchSyntaxModal } from "../components/SearchSyntaxModal";
import { ListExport } from "../components/ListExport";
import { TableColumnsModal } from "../components/TableColumnsModal";
import { MetadataFieldOrderModal } from "../components/MetadataFieldOrderModal";
import { QuickFilterDisabledNotice, QuickFilters, type QuickFilterDefinition, type QuickFilterSectionId } from "../components/QuickFilters";
import { CountryFlag } from "../components/CountryFlag";
import { ScenarioName } from "../components/ScenarioName";
import { AlertSessionScenarioGroup } from "../components/AlertSessionScenarioGroup";
import { TimeDisplay } from "../components/TimeDisplay";
import { TargetDisplay } from "../components/TargetDisplay";
import { EventCard } from "../components/EventCard";
import { ExternalLinksMenu } from "../components/ExternalLinksMenu";
import { alertExternalLinkRecord, resolveExternalLinks, useExternalLinks } from "../lib/externalLinks";
import { ContextSummary } from "../components/ContextSummary";
import { Collapsible } from "../components/ui/Collapsible";
import { HorizontalScrollArea } from "../components/ui/HorizontalScrollArea";
import { ResizableColumnHeader, TableColumnGroup } from "../components/ui/ResizableColumnHeader";
import { useTableColumnWidths, type TableLayoutColumn } from "../lib/useTableColumnWidths";
import { getDisplayMetadata, isAppSecEvent, orderDisplayMetadata } from "../lib/alertMetadata";
import { useMetadataFieldRanks } from "../lib/metadataFieldOrder";
import { getCountryCodesMatchingName, getCountryName } from "../lib/utils";
import { getDecisionExpirationState } from "../lib/decisionExpiration";
import {
    loadStoredTableColumnOrders,
    loadStoredTableColumnPreferences,
    saveStoredTableColumnPreferences,
    RESULT_TABLE_CLASS_NAME,
    STICKY_ACTIONS_CELL_CLASS_NAME,
    STICKY_ACTIONS_HEADER_CLASS_NAME,
    STICKY_ACTIONS_NESTED_CELL_CLASS_NAME,
} from "../lib/tableColumns";
import {
    ALERT_QUICK_FILTER_FIELDS,
    emptyStoredQuickFilters,
    getQuickFilterSimulation,
    getStoredQuickFilterSelection,
    loadStoredQuickFilters,
    mergeStoredQuickFiltersIntoQuery,
    quickFilterSimulationSelection,
    saveStoredQuickFilters,
    setStoredQuickFilterSelection,
    storedQuickFiltersEqual,
    syncStoredQuickFiltersFromSearch,
    type QuickFilterSimulationValue,
    type StoredQuickFilters,
} from "../lib/quickFilters";
import { getQuickFilterCompatibility } from "../lib/quickFilterCompatibility";
import { formatAlertSessionDuration, loadStoredAlertGrouping, saveStoredAlertGrouping } from "../lib/alertGrouping";
import { alertKey, buildAlertNavigationSlots, findAlertNeighbors, type AlertNavigationSlot } from "../lib/alertNavigation";
import { DEFAULT_MANUAL_DECISION_DURATION, TABLE_COLUMN_DEFINITIONS, formatAlertMessage } from "../../../shared/contracts";
import { resolveMachineName } from "../../../shared/machine";
import { collectDistinctOrigins, getOriginDisplayValue, getOriginTitle } from "../../../shared/origin";
import { isUnspecifiedSourceAddress } from "../../../shared/source";
import {
    compileAlertSearch,
    getSearchDateRange,
    getSearchHelpDefinition,
    replaceSearchDateRange,
    replaceSearchFacetSelection,
    serializeSearchNode,
    type SearchFacetSelection,
    type SearchDateRange,
    type SearchParseError,
} from "../../../shared/search";
import { Info, ExternalLink, Shield, ShieldBan, Gavel, Trash2, X, AlertCircle, ChevronRight, Columns3, Layers, ListOrdered, Loader2 } from "lucide-react";
import type { AlertRecord, AlertSession, AlertSource, ApiPermissionError, BulkDeleteResult, DecisionListItem, FacetField, InstanceEntityRef, InstanceOperationResult, InstanceSummary, SimulationFilter, SlimAlert, TableColumnId, TableColumnPreferences } from '../types';
import { useI18n, type I18nContextValue } from "../lib/i18n";
import { getBrowserTimeZone, useDateTime } from "../lib/dateTime";

type AlertListItem = SlimAlert;
type AlertSelection = AlertListItem | AlertRecord;
type AlertDeleteAction =
    | { kind: "single"; ref: InstanceEntityRef }
    | { kind: "selected"; refs: InstanceEntityRef[]; sessions?: AlertSession[] }
    | { kind: "session"; session: AlertSession }
    | { kind: "ip"; ip: string };

interface ExpandedAlertSession {
    // What the rows were read for, so a refresh only reads the sessions that changed.
    signature: string;
    alerts: AlertListItem[];
    page: number;
    total: number;
    loading: boolean;
    failed: boolean;
}

const SESSION_STARTED_TIME_MARKER = '\u0000';
const ALERT_DETAIL_CARD_CLASS_NAME ="min-w-0 overflow-hidden p-4 bg-gray-50 dark:bg-gray-900/50 rounded-lg border border-gray-100 dark:border-gray-700/50";
const ALERT_DETAIL_LABEL_CLASS_NAME = "text-xs font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wider mb-2";
const ALERT_DETAIL_PRIMARY_CLASS_NAME = "min-w-0 text-lg font-medium text-gray-900 dark:text-gray-100";
const ALERT_DETAIL_SECONDARY_CLASS_NAME = "min-w-0 text-sm text-gray-500 dark:text-gray-400";

function alertRef(alert: Pick<AlertListItem, 'id' | 'instance_id'>): InstanceEntityRef {
    return { instance_id: alert.instance_id || 'default', id: String(alert.id) };
}

interface ErrorInfo {
    message: string;
    helpLink?: string;
    helpText?: string;
}

function ErrorBanner({ errorInfo, onDismiss }: { errorInfo: ErrorInfo; onDismiss?: () => void }) {
    const { t } = useI18n();

    return (
        <div role="alert" className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-md p-4 flex items-center justify-between">
            <div className="flex items-center gap-2 text-red-700 dark:text-red-300">
                <AlertCircle size={16} className="flex-shrink-0" />
                <span className="text-sm">
                    {errorInfo.message}
                    {errorInfo.helpLink && (
                        <>
                            {' '}{t('common.seeReadme')}{' '}
                            <a
                                href={errorInfo.helpLink}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="underline hover:text-red-900 dark:hover:text-red-100"
                            >
                                {errorInfo.helpText || t('common.learnMore')}
                            </a>
                        </>
                    )}
                </span>
            </div>
            {onDismiss && (
                <button
                    onClick={onDismiss}
                    className="text-red-500 hover:text-red-700 dark:text-red-400 dark:hover:text-red-200"
                    aria-label={t('common.dismissError')}
                >
                    <X size={16} />
                </button>
            )}
        </div>
    );
}

function TableLoadingRow({ colSpan, label }: { colSpan: number; label: string }) {
    return (
        <tr>
            <td colSpan={colSpan} className="bg-primary-50/60 dark:bg-primary-900/10 px-6 py-4 text-center">
                <span className="inline-flex items-center justify-center gap-2 text-sm font-medium text-primary-700 dark:text-primary-300" aria-live="polite">
                    <Loader2 size={16} className="animate-spin" aria-hidden="true" />
                    {label}
                </span>
            </td>
        </tr>
    );
}

function toErrorInfo(error: unknown, fallbackMessage: string): ErrorInfo {
    const apiError = error as Partial<ApiPermissionError> | undefined;

    return {
        message: typeof apiError?.message === 'string' ? apiError.message : fallbackMessage,
        helpLink: typeof apiError?.helpLink === 'string' ? apiError.helpLink : undefined,
        helpText: typeof apiError?.helpText === 'string' ? apiError.helpText : undefined,
    };
}

function hasAlertEvents(alert: AlertSelection): alert is AlertRecord {
    return 'events' in alert;
}

function getAlertDecisionIp(alert: AlertSelection): string | null {
    const ip = alert.source?.ip?.trim();
    return ip && !isUnspecifiedSourceAddress(ip) ? ip : null;
}

function getAlertSourceValue(source: AlertSource | null | undefined): string | undefined {
    const values = [source?.ip, source?.value, source?.range];
    return values.find((value): value is string => typeof value === 'string' && value.length > 0 && !isUnspecifiedSourceAddress(value));
}

function hasPlaceholderAlertSource(source: AlertSource | null | undefined): boolean {
    return isUnspecifiedSourceAddress(source?.ip) || isUnspecifiedSourceAddress(source?.value) || isUnspecifiedSourceAddress(source?.range);
}

function getAlertTotalDecisionCount(alert: AlertSelection): number {
    const summary = hasAlertEvents(alert) ? undefined : alert.decision_summary;
    return summary ? summary.active_count + summary.expired_count : alert.decisions?.length ?? 0;
}

/**
 * Number of decisions an alert carries when it has no single source, as with
 * blocklist imports (shown by cscli as `Ip (54 IPs)`), or null for a normal alert.
 */
function getAggregateSourceCount(alert: AlertSelection): number | null {
    if (getAlertSourceValue(alert.source)) return null;
    const count = getAlertTotalDecisionCount(alert);
    if (count === 0) return null;
    return hasPlaceholderAlertSource(alert.source) || count > 1 ? count : null;
}

function getAlertOrigins(alert: AlertListItem): string[] {
    return alert.decision_summary?.origins ?? collectDistinctOrigins(alert.decisions);
}

function getAlertDecisionCounts(
    alert: AlertListItem,
    simulationsEnabled: boolean,
    simulationFilter: SimulationFilter,
): { active: number; expired: number } {
    const summary = alert.decision_summary;
    if (summary) {
        if (simulationsEnabled && simulationFilter === 'simulated') {
            return {
                active: summary.simulated_active_count,
                expired: summary.simulated_expired_count,
            };
        }
        if (simulationsEnabled && simulationFilter === 'live') {
            return {
                active: summary.active_count - summary.simulated_active_count,
                expired: summary.expired_count - summary.simulated_expired_count,
            };
        }
        return { active: summary.active_count, expired: summary.expired_count };
    }

    const visibleDecisions = simulationsEnabled && simulationFilter !== 'all'
        ? alert.decisions.filter((decision) => simulationFilter === 'simulated'
            ? isSimulatedDecision(decision)
            : !isSimulatedDecision(decision))
        : alert.decisions;
    return {
        active: visibleDecisions.filter((decision) => decision.expired !== true).length,
        expired: visibleDecisions.filter((decision) => decision.expired === true).length,
    };
}

function buildDecisionListHref(
    alertId: string | number | string[],
    options: { includeExpired?: boolean; simulation?: SimulationFilter; instanceId?: string; listInstance?: string | null } = {},
) {
    const params = new URLSearchParams({ alert_id: Array.isArray(alertId) ? alertId.join(',') : String(alertId) });

    if (options.instanceId) setAlertInstance(params, options.instanceId, options.listInstance);

    if (options.includeExpired) {
        params.set("include_expired", "true");
    }

    if (options.simulation && options.simulation !== "all") {
        params.set("simulation", options.simulation);
    }

    return `/decisions?${params.toString()}`;
}

function getAlertSessionSignature(session: AlertSession, filters: Record<string, string>): string {
    return JSON.stringify([filters.q, filters.instance, session.alert_count, session.latest.decision_summary]);
}

function summarizeDeleteResult(result: BulkDeleteResult, t: I18nContextValue['t']): string | null {
    if (result.failed.length === 0) {
        return null;
    }

    const deletedParts: string[] = [];
    if (result.deleted_alerts > 0) {
        deletedParts.push(t('pages.alerts.deletedAlerts', { count: result.deleted_alerts }));
    }
    if (result.deleted_decisions > 0) {
        deletedParts.push(t('pages.alerts.deletedDecisions', { count: result.deleted_decisions }));
    }

    const deletedText = deletedParts.length > 0 ? t('pages.alerts.deletedSummaryPrefix', { items: deletedParts.join(` ${t('common.and')} `) }) : "";
    return `${deletedText}${t('pages.alerts.itemsFailedToDelete', { count: result.failed.length })}`;
}

function combineDeleteResults(results: BulkDeleteResult[]): BulkDeleteResult {
    return results.reduce<BulkDeleteResult>((combined, result) => ({
        requested_alerts: combined.requested_alerts + result.requested_alerts,
        requested_decisions: combined.requested_decisions + result.requested_decisions,
        deleted_alerts: combined.deleted_alerts + result.deleted_alerts,
        deleted_decisions: combined.deleted_decisions + result.deleted_decisions,
        failed: [...combined.failed, ...result.failed],
        instance_results: [...(combined.instance_results || []), ...(result.instance_results || [])],
        ip: combined.ip || result.ip,
    }), { requested_alerts: 0, requested_decisions: 0, deleted_alerts: 0, deleted_decisions: 0, failed: [] });
}

// Each request blocks the server while it writes, so a large delete takes turns with other
// requests. This also stays well below the API body limit, even for instance refs.
const BULK_DELETE_CHUNK_SIZE = 2000;

async function bulkDeleteAlertsInChunks(refs: InstanceEntityRef[], useInstanceRefs: boolean): Promise<BulkDeleteResult> {
    const results: BulkDeleteResult[] = [];
    for (let offset = 0; offset < refs.length; offset += BULK_DELETE_CHUNK_SIZE) {
        const chunk = refs.slice(offset, offset + BULK_DELETE_CHUNK_SIZE);
        try {
            results.push(await bulkDeleteAlerts(useInstanceRefs ? chunk : chunk.map((ref) => ref.id)));
        } catch (error) {
            // Nothing has changed yet, so the dialog can report it and stay open.
            if (offset === 0) throw error;
            // Earlier chunks are already queued. Report the rest as failed, as for a partial result.
            const notSent = refs.slice(offset);
            const message = error instanceof Error ? error.message : 'Delete failed';
            results.push({
                requested_alerts: notSent.length,
                requested_decisions: 0,
                deleted_alerts: 0,
                deleted_decisions: 0,
                failed: notSent.map((ref) => ({ kind: 'alert', id: `${ref.instance_id}:${ref.id}`, error: message })),
            });
            break;
        }
    }
    return results.length === 1 ? results[0] : combineDeleteResults(results);
}

export function Alerts() {
    const { language, t } = useI18n();
    const { formatDateTime, timeZone } = useDateTime();
    const { refreshSignal } = useRefresh();
    const [facetRefreshKey, setFacetRefreshKey] = useState(refreshSignal);
    const [searchParams, setRouterSearchParams] = useSearchParams();
    const location = useLocation();
    // Query edits must retain overlay ownership and the list scope behind the modal.
    const setSearchParams = useCallback<SetURLSearchParams>((params, options) => {
        setRouterSearchParams(params, { state: location.state, replace: searchParams.has('id'), ...options });
    }, [location.state, searchParams, setRouterSearchParams]);
    const [quickFiltersOpen, setQuickFiltersOpen] = useState(false);
    const [persistedQuickFilters, setPersistedQuickFilters] = useState<StoredQuickFilters>(
        () => loadStoredQuickFilters(),
    );
    const persistedQuickFiltersRef = useRef(persistedQuickFilters);
    const [initialQueryParam] = useState(() => mergeStoredQuickFiltersIntoQuery(
        'alerts',
        searchParams.get("q") ?? "",
        persistedQuickFilters,
    ));
    const [alerts, setAlerts] = useState<AlertListItem[]>([]);
    const [alertSessions, setAlertSessions] = useState<AlertSession[]>([]);
    const [expandedAlertSessions, setExpandedAlertSessions] = useState<ReadonlyMap<string, ExpandedAlertSession>>(() => new Map());
    const [groupingPreference, setGroupingPreference] = useState(() => loadStoredAlertGrouping());
    const [lookbackHours, setLookbackHours] = useState(168);
    const [simulationsEnabled, setSimulationsEnabled] = useState(false);
    const [canManageEnforcement, setCanManageEnforcement] = useState(false);
    const [multipleInstances, setMultipleInstances] = useState(false);
    const [instanceNames, setInstanceNames] = useState<Record<string, string>>({});
    const [instances, setInstances] = useState<InstanceSummary[]>([]);
    const [defaultDecisionDuration, setDefaultDecisionDuration] = useState(DEFAULT_MANUAL_DECISION_DURATION);
    const [tableColumnPreferences, setTableColumnPreferences] = useState<TableColumnPreferences>(() => loadStoredTableColumnPreferences());
    const { phone, compact, setCompact } = useCompactTable('alerts');
    const [showColumnsModal, setShowColumnsModal] = useState(false);
    const [searchDraft, setSearchDraft] = useState(initialQueryParam);
    const [debouncedSearchDraft, setDebouncedSearchDraft] = useState(initialQueryParam);
    const [nowMs, setNowMs] = useState(() => Date.now());
    const [showSearchSyntaxModal, setShowSearchSyntaxModal] = useState(false);
    const [initialLoading, setInitialLoading] = useState(true);
    const [hasLoadedAlerts, setHasLoadedAlerts] = useState(false);
    const [backgroundLoading, setBackgroundLoading] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [alertDetailError, setAlertDetailError] = useState<'unavailable' | 'failed' | 'instance' | null>(null);
    const [alertDetailRetry, setAlertDetailRetry] = useState(0);
    const [selectedAlert, setSelectedAlert] = useState<AlertSelection | null>(null);
    const [alertNavigationLoading, setAlertNavigationLoading] = useState(false);
    const [pendingDecisionAlert, setPendingDecisionAlert] = useState<AlertSelection | null>(null);
    const [modalDecisions, setModalDecisions] = useState<DecisionListItem[]>([]);
    const [modalDecisionsLoading, setModalDecisionsLoading] = useState(false);
    const [modalDecisionsLoadingMore, setModalDecisionsLoadingMore] = useState(false);
    const [modalDecisionsPage, setModalDecisionsPage] = useState(1);
    const [modalDecisionsTotalPages, setModalDecisionsTotalPages] = useState(1);
    const [modalDecisionsTotal, setModalDecisionsTotal] = useState(0);
    const [modalDecisionsRefreshToken, setModalDecisionsRefreshToken] = useState(0);
    const [currentPage, setCurrentPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [totalAlerts, setTotalAlerts] = useState(0);
    const [totalUnfilteredAlerts, setTotalUnfilteredAlerts] = useState(0);
    const [selectableAlertIds, setSelectableAlertIds] = useState<string[]>([]);
    const [pendingDeleteAction, setPendingDeleteAction] = useState<AlertDeleteAction | null>(null);
    const [selectedAlertIds, setSelectedAlertIds] = useState<string[]>([]);
    const [deleteInProgress, setDeleteInProgress] = useState(false);
    const [errorInfo, setErrorInfo] = useState<ErrorInfo | null>(null);
    const [pendingDeleteErrorInfo, setPendingDeleteErrorInfo] = useState<ErrorInfo | null>(null);
    const [retryCleanupInstances, setRetryCleanupInstances] = useState<InstanceOperationResult[]>([]);
    const [showAllEvents, setShowAllEvents] = useState(false);
    const [showFieldOrderModal, setShowFieldOrderModal] = useState(false);
    const metadataFieldRanks = useMetadataFieldRanks();
    const currentSimulationFilter = simulationsEnabled ? parseSimulationFilter(searchParams.get("simulation")) : 'all';
    const alertIdParam = searchParams.get("id");
    const alertInstanceParam = getAlertInstance(searchParams);
    const listInstanceParam = searchParams.get('instance');
    const listParams = new URLSearchParams(searchParams);
    listParams.delete('id');
    listParams.delete('alert_instance');
    const listSearch = listParams.toString();
    const groupParam = searchParams.get("group");
    const groupedView = groupParam === "ip" || (groupParam !== "none" && groupingPreference);
    const queryParam = searchParams.get("q");
    useRecentFilter(queryParam ?? '', 'alerts', quickFiltersOpen);
    const dateStartParam = searchParams.get("dateStart") ?? "";
    const dateEndParam = searchParams.get("dateEnd") ?? "";

    // Ref to track selected alert ID for auto-refresh (avoids stale closure issues)
    const selectedAlertIdRef = useRef<string | number | null>(null);
    const selectedAlertInstanceIdRef = useRef<string | undefined>(undefined);

    // Details and the decision form opened from a row are backed by history
    // entries, so the browser Back button closes them instead of leaving the page.
    const alertDetailsHistory = useHistoryBackedOverlay("alertDetailsOpen", () => {
        // Losing a history flag alone does not close an alert still addressed by the URL.
        if (!alertIdParam) setSelectedAlert(null);
    });
    const alertDecisionHistory = useHistoryBackedOverlay("alertDecisionOpen", () => setPendingDecisionAlert(null));
    const closeAlertDetailsHistory = alertDetailsHistory.close;
    const closeAlertDecisionHistory = alertDecisionHistory.close;

    const closeAlertDetails = useCallback(() => {
        setSelectedAlert(null);
        const newParams = new URLSearchParams(listSearch);
        if (!closeAlertDetailsHistory({ pathname: '/alerts', search: newParams.toString() }) && searchParams.has("id")) {
            setSearchParams(newParams, { replace: true });
        }
    }, [closeAlertDetailsHistory, listSearch, searchParams, setSearchParams]);

    const closeAlertDecision = useCallback(() => {
        setPendingDecisionAlert(null);
        closeAlertDecisionHistory();
    }, [closeAlertDecisionHistory]);

    const PAGE_SIZE = 50;
    const MAX_ALERT_REFRESH_SIZE = 200;
    const MAX_MODAL_DECISION_REFRESH_SIZE = 200;
    const hasMoreAlerts = currentPage < totalPages;
    const observer = useRef<IntersectionObserver | null>(null);
    const decisionContainerRef = useRef<HTMLDivElement | null>(null);
    const modalDecisionObserverRef = useRef<IntersectionObserver | null>(null);
    const selectAllAlertsRef = useRef<HTMLInputElement | null>(null);
    const previousSelectedAlertIdRef = useRef<string | null>(null);
    const modalSelectedAlertIdRef = useRef<string | null>(null);
    const alertsRef = useRef<AlertListItem[]>([]);
    const alertSessionsRef = useRef<AlertSession[]>([]);
    const previousGroupedViewRef = useRef(groupedView);
    const expandedAlertSessionsRef = useRef(expandedAlertSessions);
    const expandedAlertSessionLoadsRef = useRef(new Map<string, number>());
    const expandedAlertSessionLoadSequenceRef = useRef(0);
    const refreshExpandedAlertSessionsRef = useRef<(sessions: AlertSession[]) => Promise<void>>(async () => {});
    const currentPageRef = useRef(1);
    // A caller that asks for a load already running waits for that load instead of returning at once.
    const inFlightLoadKeysRef = useRef(new Map<string, { requestId: number; promise: Promise<void> }>());
    const totalPagesRef = useRef(1);
    const loadRequestSequenceRef = useRef(0);
    const lastCompletedLoadRef = useRef<{ key: string; completedAt: number } | null>(null);
    const modalDecisionsLoadRef = useRef<{ alertId: string | null; page: number | null }>({ alertId: null, page: null });
    // Bumped whenever the alert whose decisions are shown changes, so a late response for the old alert is dropped.
    const modalDecisionsGenerationRef = useRef(0);
    const modalDecisionsPageRef = useRef(1);
    const loadAlertsRef = useRef<(options?: {
        isBackground?: boolean;
        page?: number;
        append?: boolean;
        preserveLoadedPages?: boolean;
        refreshConfig?: boolean;
        forceRefresh?: boolean;
    }) => Promise<void>>(async () => {});
    const lastRefreshSignalRef = useRef(refreshSignal);
    const configRef = useRef<{
        lookbackHours: number;
        simulationsEnabled: boolean;
        canManageEnforcement: boolean;
        multipleInstances: boolean;
        instanceNames: Record<string, string>;
        instances: InstanceSummary[];
        defaultDecisionDuration: string;
    } | null>(null);
    const hasLoadedAlertsRef = useRef(false);
    const searchInputRef = useRef<HTMLInputElement | null>(null);
    const searchDraftRef = useRef(searchDraft);
    const searchSelectionRef = useRef({ start: 0, end: 0 });
    const pendingSearchFocusRef = useRef<number | null>(null);
    const skipSearchParamSyncRef = useRef<string | null>(null);
    const searchDebounceTimeoutRef = useRef<number | null>(null);
    const initialQueryHydratedRef = useRef(false);
    const searchValidationFeatures = useMemo(() => ({ machineEnabled: true, originEnabled: true }), []);
    const searchDateOptions = useMemo(() => ({
        timezoneOffsetMinutes: new Date().getTimezoneOffset(),
        timeZone: timeZone || getBrowserTimeZone(),
    }), [timeZone]);
    const compiledSearch = useMemo(
        () => compileAlertSearch(debouncedSearchDraft, searchValidationFeatures, searchDateOptions),
        [debouncedSearchDraft, searchDateOptions, searchValidationFeatures],
    );
    const appliedQuery = compiledSearch.ok
        ? debouncedSearchDraft.trim()
        : queryParam?.trim() ?? "";
    const queryError: SearchParseError | null = compiledSearch.ok ? null : compiledSearch.error;
    const quickFilterCompatibility = compiledSearch.ok
        ? getQuickFilterCompatibility(compiledSearch.ast, ALERT_QUICK_FILTER_FIELDS)
        : { compatible: false as const, reason: 'syntax-error' as const };
    const quickFilterDisabledReason = quickFilterCompatibility.compatible
        ? undefined
        : t(`components.quickFilters.disabled.${quickFilterCompatibility.reason}`);
    const updatePersistedQuickFilters = useCallback((
        update: (current: StoredQuickFilters) => StoredQuickFilters,
    ) => {
        const current = persistedQuickFiltersRef.current;
        const next = update(current);
        if (storedQuickFiltersEqual(current, next)) return;
        persistedQuickFiltersRef.current = next;
        saveStoredQuickFilters(next);
        setPersistedQuickFilters(next);
    }, []);

    useLayoutEffect(() => {
        if (initialQueryHydratedRef.current) return;
        initialQueryHydratedRef.current = true;
        const currentQuery = searchParams.get('q') ?? '';
        if (currentQuery === initialQueryParam) return;

        const nextParams = new URLSearchParams(searchParams);
        if (initialQueryParam) nextParams.set('q', initialQueryParam);
        else nextParams.delete('q');
        skipSearchParamSyncRef.current = initialQueryParam;
        setSearchParams(nextParams);
    }, [initialQueryParam, searchParams, setSearchParams]);
    const searchHelp = useMemo(
        () => getSearchHelpDefinition('alerts', searchValidationFeatures, { alerts }),
        [alerts, searchValidationFeatures],
    );
    const combinedScope = (listInstanceParam || 'all') === 'all' && multipleInstances;
    const visibleAlertColumns = useMemo(() => {
        const configured = tableColumnPreferences.alerts;
        return combinedScope && !configured.includes('instance')
            ? ['instance' as TableColumnId, ...configured]
            : configured;
    }, [combinedScope, tableColumnPreferences.alerts]);
    const alertColumnDefinitionById = useMemo(
        () => new Map<TableColumnId, (typeof TABLE_COLUMN_DEFINITIONS.alerts)[number]>(
            TABLE_COLUMN_DEFINITIONS.alerts.map((column) => [column.id, column]),
        ),
        [],
    );
    const visibleAlertColumnCount = visibleAlertColumns.length;
    const externalLinks = useExternalLinks('alert');
    const hasExternalLinks = externalLinks.length > 0;
    // External links are offered to every role, so the actions column also shows for viewers when there are any.
    const showAlertActions = !compact && (canManageEnforcement || hasExternalLinks);
    const alertTableColSpan = compact
        ? 1 + Number(canManageEnforcement)
        : visibleAlertColumnCount + Number(canManageEnforcement) + Number(showAlertActions) + (groupedView ? 1 : 0);
    const alertTableRef = useRef<HTMLTableElement>(null);
    // Include horizontal cell padding in the select and actions widths.
    const alertColumnWidths = useTableColumnWidths('alerts', alertTableRef, [
        ...(canManageEnforcement ? [{ id: 'select', fixedWidth: 40 }] : []),
        ...(groupedView ? [{ id: 'session', defaultWidth: 240 }] : []),
        ...visibleAlertColumns.map((id): TableLayoutColumn => ({ id })),
        ...(showAlertActions ? [{ id: 'actions', fixedWidth: (canManageEnforcement ? 136 : 48) + (hasExternalLinks ? 40 : 0) }] : []),
    ]);
    const isAlertColumnVisible = useCallback((columnId: TableColumnId) => (
        visibleAlertColumns.includes(columnId)
    ), [visibleAlertColumns]);
    const cancelSearchDebounce = useCallback(() => {
        if (searchDebounceTimeoutRef.current !== null) {
            window.clearTimeout(searchDebounceTimeoutRef.current);
            searchDebounceTimeoutRef.current = null;
        }
    }, []);

    const buildServerFilters = useCallback((simulationFilter = currentSimulationFilter): Record<string, string> => {
        const filters: Record<string, string> = {
            tz_offset: String(new Date().getTimezoneOffset()),
        };
        const browserTimeZone = getBrowserTimeZone();
        if (browserTimeZone) filters.browser_tz = browserTimeZone;
        filters.instance = listInstanceParam || 'all';
        if (appliedQuery) filters.q = appliedQuery;
        if (dateStartParam) filters.dateStart = dateStartParam;
        if (dateEndParam) filters.dateEnd = dateEndParam;
        if (simulationFilter !== 'all') {
            filters.simulation = simulationFilter;
        }
        return filters;
    }, [listInstanceParam, appliedQuery, currentSimulationFilter, dateEndParam, dateStartParam]);
    const facetFilters = useMemo(
        () => buildServerFilters(currentSimulationFilter),
        [buildServerFilters, currentSimulationFilter],
    );
    const quickFilterConfig = useMemo<{
        fields: QuickFilterDefinition[];
        sectionOrder: QuickFilterSectionId[];
        hiddenSectionOrder: QuickFilterSectionId[];
        unavailableSectionOrder: QuickFilterSectionId[];
    }>(() => {
        const fieldByColumn: Partial<Record<TableColumnId, FacetField>> = {
            id: 'id',
            instance: 'instance',
            scenario: 'scenario',
            kind: 'kind',
            country: 'country',
            region: 'region',
            city: 'city',
            as: 'as',
            source: 'ip',
            target: 'target',
            machine: 'machine',
            origin: 'origin',
            decisions: 'decision',
        };
        const fields: QuickFilterDefinition[] = [];
        const sectionOrder: QuickFilterSectionId[] = [];
        const hiddenSectionOrder: QuickFilterSectionId[] = [];
        const unavailableSectionOrder: QuickFilterSectionId[] = [];
        const visibleColumnIds = new Set(visibleAlertColumns);
        const addColumn = (column: TableColumnId, order: QuickFilterSectionId[]) => {
            if (column === 'time') {
                order.push('date');
                return;
            }
            const field = fieldByColumn[column];
            if (!field) return;
            fields.push({ field, label: t(`tableColumns.${column}`) });
            order.push(field);
        };
        for (const column of visibleAlertColumns) {
            addColumn(column, sectionOrder);
        }
        for (const column of loadStoredTableColumnOrders('alerts', tableColumnPreferences.alerts)) {
            if (!visibleColumnIds.has(column)) addColumn(column, hiddenSectionOrder);
        }
        const alertFields = new Set(fields.map(({ field }) => field));
        const decisionFieldByColumn: Partial<Record<TableColumnId, FacetField>> = {
            id: 'id',
            instance: 'instance',
            scenario: 'scenario',
            country: 'country',
            region: 'region',
            city: 'city',
            as: 'as',
            source: 'ip',
            action: 'action',
            expiration: 'status',
            target: 'target',
            machine: 'machine',
            origin: 'origin',
            alert: 'alert',
        };
        const orderedDecisionColumns = loadStoredTableColumnOrders(
            'decisions',
            tableColumnPreferences.decisions,
        );
        for (const column of orderedDecisionColumns) {
            const field = decisionFieldByColumn[column];
            if (!field || alertFields.has(field)) continue;
            fields.push({
                field,
                label: t(`tableColumns.${column}`),
                applicable: false,
            });
            unavailableSectionOrder.push(field);
            alertFields.add(field);
        }
        return { fields, sectionOrder, hiddenSectionOrder, unavailableSectionOrder };
    }, [t, tableColumnPreferences.alerts, tableColumnPreferences.decisions, visibleAlertColumns]);
    const quickFilterDateRange = useMemo(() => {
        const range = compiledSearch.ok ? getSearchDateRange(compiledSearch.ast) : { start: '', end: '' };
        return {
            start: range.start || dateStartParam,
            end: range.end || dateEndParam,
        };
    }, [compiledSearch, dateEndParam, dateStartParam]);
    const applicableQuickFilterFields = useMemo(
        () => new Set<FacetField>(ALERT_QUICK_FILTER_FIELDS),
        [],
    );
    const getFacetSelection = useCallback((
        field: FacetField,
        selection: SearchFacetSelection,
    ): SearchFacetSelection => (
        applicableQuickFilterFields.has(field)
            ? selection
            : getStoredQuickFilterSelection(persistedQuickFilters, field)
    ), [applicableQuickFilterFields, persistedQuickFilters]);
    const quickFilterSimulation = getQuickFilterSimulation(
        compiledSearch.ok ? compiledSearch.ast : null,
        currentSimulationFilter,
    );

    useEffect(() => {
        if (!compiledSearch.ok || !quickFilterCompatibility.compatible) return;
        const current = persistedQuickFiltersRef.current;
        const next = syncStoredQuickFiltersFromSearch(
            current,
            'alerts',
            compiledSearch.ast,
            quickFilterDateRange,
        );
        if (storedQuickFiltersEqual(current, next)) return;
        persistedQuickFiltersRef.current = next;
        saveStoredQuickFilters(next);
    }, [compiledSearch, quickFilterCompatibility.compatible, quickFilterDateRange]);

    const applyFacetSelection = useCallback((field: FacetField, selection: SearchFacetSelection) => {
        updatePersistedQuickFilters((current) => setStoredQuickFilterSelection(
            current,
            field,
            selection,
        ));
        if (!applicableQuickFilterFields.has(field)) return;
        const currentQuery = searchParams.get('q') ?? '';
        const currentSearch = compileAlertSearch(currentQuery, searchValidationFeatures, searchDateOptions);
        if (!currentSearch.ok) return;

        const nextQuery = serializeSearchNode(replaceSearchFacetSelection(
            currentSearch.ast,
            field,
            selection,
        ));
        const nextParams = new URLSearchParams(searchParams);
        if (nextQuery) nextParams.set('q', nextQuery);
        else nextParams.delete('q');

        cancelSearchDebounce();
        searchDraftRef.current = nextQuery;
        searchSelectionRef.current = { start: nextQuery.length, end: nextQuery.length };
        skipSearchParamSyncRef.current = nextQuery;
        setSearchDraft(nextQuery);
        setDebouncedSearchDraft(nextQuery);
        setSearchParams(nextParams);
    }, [
        cancelSearchDebounce,
        applicableQuickFilterFields,
        searchDateOptions,
        searchParams,
        searchValidationFeatures,
        setSearchParams,
        updatePersistedQuickFilters,
    ]);
    const applySimulationSelection = useCallback((simulation: QuickFilterSimulationValue) => {
        const currentQuery = searchParams.get('q') ?? '';
        const currentSearch = compileAlertSearch(currentQuery, searchValidationFeatures, searchDateOptions);
        if (!currentSearch.ok) return;

        const nextQuery = serializeSearchNode(replaceSearchFacetSelection(
            currentSearch.ast,
            'sim',
            quickFilterSimulationSelection(simulation),
        ));
        const nextParams = new URLSearchParams(searchParams);
        nextParams.delete('simulation');
        if (nextQuery) nextParams.set('q', nextQuery);
        else nextParams.delete('q');

        cancelSearchDebounce();
        searchDraftRef.current = nextQuery;
        searchSelectionRef.current = { start: nextQuery.length, end: nextQuery.length };
        skipSearchParamSyncRef.current = nextQuery;
        setSearchDraft(nextQuery);
        setDebouncedSearchDraft(nextQuery);
        setSearchParams(nextParams);
        updatePersistedQuickFilters((current) => ({ ...current, simulation }));
    }, [
        cancelSearchDebounce,
        searchDateOptions,
        searchParams,
        searchValidationFeatures,
        setSearchParams,
        updatePersistedQuickFilters,
    ]);
    const applyDateRange = useCallback((range: SearchDateRange) => {
        updatePersistedQuickFilters((current) => ({ ...current, dateRange: range }));
        const currentQuery = searchParams.get('q') ?? '';
        const currentSearch = compileAlertSearch(currentQuery, searchValidationFeatures, searchDateOptions);
        if (!currentSearch.ok) return;

        const nextQuery = serializeSearchNode(replaceSearchDateRange(currentSearch.ast, range));
        const nextParams = new URLSearchParams(searchParams);
        nextParams.delete('dateStart');
        nextParams.delete('dateEnd');
        if (nextQuery) nextParams.set('q', nextQuery);
        else nextParams.delete('q');

        cancelSearchDebounce();
        searchDraftRef.current = nextQuery;
        searchSelectionRef.current = { start: nextQuery.length, end: nextQuery.length };
        skipSearchParamSyncRef.current = nextQuery;
        setSearchDraft(nextQuery);
        setDebouncedSearchDraft(nextQuery);
        setSearchParams(nextParams);
    }, [
        cancelSearchDebounce,
        searchDateOptions,
        searchParams,
        searchValidationFeatures,
        setSearchParams,
        updatePersistedQuickFilters,
    ]);
    const clearQuickFilters = useCallback(() => {
        const currentQuery = searchParams.get('q') ?? '';
        const currentSearch = compileAlertSearch(currentQuery, searchValidationFeatures, searchDateOptions);
        if (!currentSearch.ok) return;

        let nextSearchAst = currentSearch.ast;
        for (const field of ALERT_QUICK_FILTER_FIELDS) {
            nextSearchAst = replaceSearchFacetSelection(nextSearchAst, field, {
                included: [],
                excluded: [],
            });
        }
        nextSearchAst = replaceSearchFacetSelection(nextSearchAst, 'sim', {
            included: [],
            excluded: [],
        });
        nextSearchAst = replaceSearchDateRange(nextSearchAst, { start: '', end: '' });
        const nextQuery = serializeSearchNode(nextSearchAst);
        const nextParams = new URLSearchParams(searchParams);
        nextParams.delete('dateStart');
        nextParams.delete('dateEnd');
        nextParams.delete('simulation');
        if (nextQuery) nextParams.set('q', nextQuery);
        else nextParams.delete('q');

        cancelSearchDebounce();
        searchDraftRef.current = nextQuery;
        searchSelectionRef.current = { start: nextQuery.length, end: nextQuery.length };
        skipSearchParamSyncRef.current = nextQuery;
        setSearchDraft(nextQuery);
        setDebouncedSearchDraft(nextQuery);
        setSearchParams(nextParams);
        updatePersistedQuickFilters(() => emptyStoredQuickFilters());
    }, [
        cancelSearchDebounce,
        searchDateOptions,
        searchParams,
        searchValidationFeatures,
        setSearchParams,
        updatePersistedQuickFilters,
    ]);
    const formatFacetValue = useCallback((field: FacetField, value: string) => {
        if (field === 'country') return getCountryName(value, language) || value;
        if (field === 'instance') return instanceNames[value] || value;
        if (field === 'decision') {
            return value === 'active' ? t('common.active') : t('common.inactive');
        }
        return value;
    }, [instanceNames, language, t]);
    const getFacetSearchValues = useCallback((field: FacetField, search: string) => {
        if (field === 'country') return getCountryCodesMatchingName(search, language);
        if (field !== 'instance') return [];
        const normalizedSearch = search.trim().toLocaleLowerCase(language);
        return Object.entries(instanceNames)
            .filter(([, name]) => name.toLocaleLowerCase(language).includes(normalizedSearch))
            .map(([id]) => id);
    }, [instanceNames, language]);

    const loadConfig = useCallback(async (refresh = false) => {
        if (!refresh && configRef.current) {
            return configRef.current;
        }

        const configData = await fetchConfig();
        const nextConfig = {
            lookbackHours: configData.lookback_hours,
            simulationsEnabled: configData.simulations_enabled === true,
            canManageEnforcement: configData.permissions?.can_manage_enforcement !== false,
            multipleInstances: (configData.instances?.length || 0) > 1,
            instanceNames: Object.fromEntries(
                (configData.instances || []).map((instance) => [instance.id, instance.name]),
            ),
            instances: configData.instances || [],
            defaultDecisionDuration: configData.manual_decision_default_duration || DEFAULT_MANUAL_DECISION_DURATION,
        };

        configRef.current = nextConfig;
        setLookbackHours(nextConfig.lookbackHours);
        setSimulationsEnabled(nextConfig.simulationsEnabled);
        setCanManageEnforcement(nextConfig.canManageEnforcement);
        setMultipleInstances(nextConfig.multipleInstances);
        setInstanceNames(nextConfig.instanceNames);
        setInstances(nextConfig.instances);
        setDefaultDecisionDuration(nextConfig.defaultDecisionDuration);

        return nextConfig;
    }, []);

    // Detail selection follows the URL, independently of list filters and pagination.
    useEffect(() => {
        let cancelled = false;
        void (async () => {
            // Let URL navigation commit before updating the asynchronous detail state.
            await Promise.resolve();
            if (cancelled) return;
            setAlertDetailError(null);
            if (!alertIdParam) {
                setSelectedAlert(null);
                return;
            }
            setSelectedAlert((current) => current && String(current.id) === alertIdParam
                && (!alertInstanceParam || current.instance_id === alertInstanceParam) ? current : null);
            try {
                if (!/^\d+$/.test(alertIdParam)) {
                    if (!cancelled) setAlertDetailError('unavailable');
                    return;
                }
                const config = await loadConfig();
                if (cancelled) return;
                const explicitInstance = alertInstanceParam || undefined;
                if (!explicitInstance && config.multipleInstances) {
                    setSelectedAlert(null);
                    setAlertDetailError('instance');
                    return;
                }
                const instanceId = explicitInstance || config.instances[0]?.id;
                const alert = await fetchAlert(alertIdParam, instanceId);
                if (cancelled) return;
                setSelectedAlert({ ...alert, instance_id: instanceId || alert.instance_id });
                setModalDecisionsRefreshToken((current) => current + 1);
            } catch (error) {
                if (cancelled) return;
                setSelectedAlert(null);
                setAlertDetailError(error instanceof ApiError && [400, 403, 404].includes(error.status) ? 'unavailable' : 'failed');
            }
        })();
        return () => { cancelled = true; };
    }, [alertIdParam, alertInstanceParam, alertDetailRetry, loadConfig, refreshSignal]);

    const saveAlertColumns = useCallback((visiblePreferences: TableColumnId[]) => {
        setTableColumnPreferences((currentPreferences) => {
            const nextPreferences = {
                ...currentPreferences,
                alerts: visiblePreferences,
            };
            saveStoredTableColumnPreferences(nextPreferences);
            return nextPreferences;
        });
        setShowColumnsModal(false);
    }, []);

    const loadAlerts = useCallback(async ({
        isBackground = false,
        page = 1,
        append = false,
        preserveLoadedPages = false,
        refreshConfig = false,
        forceRefresh = false,
    }: {
        isBackground?: boolean;
        page?: number;
        append?: boolean;
        preserveLoadedPages?: boolean;
        refreshConfig?: boolean;
        forceRefresh?: boolean;
    } = {}) => {
        const loadKey = JSON.stringify({
            page,
            append,
            preserveLoadedPages,
            loadedPage: preserveLoadedPages ? currentPageRef.current : undefined,
            filter: appliedQuery,
            search: listSearch,
            groupedView,
            refreshConfig,
        });
        const inFlightLoad = inFlightLoadKeysRef.current.get(loadKey);
        if (inFlightLoad) return inFlightLoad.promise;
        const lastCompletedLoad = lastCompletedLoadRef.current;
        if (!forceRefresh && lastCompletedLoad?.key === loadKey && Date.now() - lastCompletedLoad.completedAt < 250) {
            return;
        }

        const requestId = ++loadRequestSequenceRef.current;
        const isCurrentRequest = () => requestId === loadRequestSequenceRef.current;
        let settleLoad = () => {};
        const promise = new Promise<void>((resolve) => { settleLoad = resolve; });
        inFlightLoadKeysRef.current.set(loadKey, { requestId, promise });
        if (!append) setLoadingMore(false);
        let completedSuccessfully = false;
        const shouldBlockWithInitialLoading = !append && !isBackground && !hasLoadedAlertsRef.current;

        try {
            if (append) {
                setLoadingMore(true);
            } else if (shouldBlockWithInitialLoading) {
                setInitialLoading(true);
            } else {
                setBackgroundLoading(true);
            }
            const configData = await loadConfig(refreshConfig || !configRef.current);
            if (!isCurrentRequest()) return;
            const requestedSimulationFilter = configData.simulationsEnabled === true
                ? parseSimulationFilter(new URLSearchParams(listSearch).get("simulation"))
                : 'all';
            const filters = buildServerFilters(requestedSimulationFilter);
            const loadedPageCount = Math.max(1, currentPageRef.current);
            const requestedPageSize = !append && preserveLoadedPages
                ? Math.min(MAX_ALERT_REFRESH_SIZE, loadedPageCount * PAGE_SIZE)
                : PAGE_SIZE;
            let alertsData: AlertListItem[];
            if (groupedView) {
                const sessionsResult = await fetchAlertSessionsPaginated(page, requestedPageSize, filters);
                if (!isCurrentRequest()) return;
                const { has_more: hasMore, total_alerts: totalAlertCount, unfiltered_total_alerts: unfilteredAlertCount } = sessionsResult.pagination;
                let sessionData = sessionsResult.data;
                let nextPage = sessionsResult.pagination.page;

                if (!append && preserveLoadedPages) {
                    const refreshedKeys = new Set(sessionData.map((session) => session.key));
                    const olderLoadedSessions = hasMore
                        ? alertSessionsRef.current.filter((session) => !refreshedKeys.has(session.key))
                        : [];
                    sessionData = [...sessionData, ...olderLoadedSessions].slice(0, loadedPageCount * PAGE_SIZE);
                    nextPage = hasMore ? loadedPageCount : Math.max(1, Math.ceil(sessionData.length / PAGE_SIZE));
                } else if (append) {
                    const loadedKeys = new Set(alertSessionsRef.current.map((session) => session.key));
                    sessionData = [...alertSessionsRef.current, ...sessionData.filter((session) => !loadedKeys.has(session.key))];
                }

                alertSessionsRef.current = sessionData;
                setAlertSessions(sessionData);
                if (!append) void refreshExpandedAlertSessionsRef.current(sessionData);
                alertsData = sessionData.map((session) => session.latest);
                const nextSelectableIds = sessionData.map((session) => session.key);
                setSelectableAlertIds(nextSelectableIds);
                if (!append) {
                    setSelectedAlertIds((current) => current.filter((id) => nextSelectableIds.includes(id)));
                }
                currentPageRef.current = nextPage;
                setCurrentPage(nextPage);
                totalPagesRef.current = hasMore ? nextPage + 1 : nextPage;
                setTotalPages(totalPagesRef.current);
                setTotalAlerts(totalAlertCount);
                setTotalUnfilteredAlerts(unfilteredAlertCount);
            } else {
                const alertsResult = await fetchAlertsPaginated(page, requestedPageSize, filters);
                if (!isCurrentRequest()) return;
                alertsData = alertsResult.data;
                let nextPage = alertsResult.pagination.page;
                const totalPagesAtDefaultSize = Math.ceil(alertsResult.pagination.total / PAGE_SIZE);

                if (!append && preserveLoadedPages) {
                    nextPage = Math.max(1, Math.min(loadedPageCount, totalPagesAtDefaultSize || 1));
                    const refreshedAlertKeys = new Set(alertsData.map(alertKey));
                    const visibleAlertCount = Math.min(
                        alertsResult.pagination.total,
                        nextPage * PAGE_SIZE,
                    );
                    alertsData = [
                        ...alertsData,
                        ...alertsRef.current.filter((alert) => !refreshedAlertKeys.has(alertKey(alert))),
                    ].slice(0, visibleAlertCount);
                } else if (append) {
                    // Alerts that arrive between page loads shift the next page onto rows already loaded.
                    const loadedAlertKeys = new Set(alertsRef.current.map(alertKey));
                    alertsData = [...alertsRef.current, ...alertsData.filter((alert) => !loadedAlertKeys.has(alertKey(alert)))];
                }

                alertsRef.current = alertsData;
                setAlerts(alertsData);
                currentPageRef.current = append ? alertsResult.pagination.page : nextPage;
                setCurrentPage(currentPageRef.current);
                totalPagesRef.current = totalPagesAtDefaultSize;
                setTotalPages(totalPagesAtDefaultSize);
                setTotalAlerts(alertsResult.pagination.total);
                setTotalUnfilteredAlerts(alertsResult.pagination.unfiltered_total);
                const nextSelectableIds = alertsData.map(alertKey);
                setSelectableAlertIds(nextSelectableIds);
                if (!append) {
                    setSelectedAlertIds((current) => current.filter((id) => nextSelectableIds.includes(id)));
                }
            }
            hasLoadedAlertsRef.current = true;
            setHasLoadedAlerts(true);

            completedSuccessfully = true;

        } catch (err) {
            console.error(err);
        } finally {
            if (inFlightLoadKeysRef.current.get(loadKey)?.requestId === requestId) inFlightLoadKeysRef.current.delete(loadKey);
            settleLoad();
            if (isCurrentRequest()) {
                if (completedSuccessfully) {
                    lastCompletedLoadRef.current = { key: loadKey, completedAt: Date.now() };
                }
                if (append) setLoadingMore(false);
                // A superseded request may have raised either flag and will not clear it itself.
                setInitialLoading(false);
                setBackgroundLoading(false);
            }
        }
    }, [appliedQuery, buildServerFilters, groupedView, listSearch, loadConfig]);

    useLayoutEffect(() => () => {
        loadRequestSequenceRef.current += 1;
        inFlightLoadKeysRef.current.clear();
        lastCompletedLoadRef.current = null;
    }, [loadAlerts]);

    useEffect(() => {
        loadAlertsRef.current = loadAlerts;
    }, [loadAlerts]);

    // Rows from the other view must not stay on screen while this view loads.
    useLayoutEffect(() => {
        if (previousGroupedViewRef.current === groupedView) return;
        previousGroupedViewRef.current = groupedView;
        alertsRef.current = [];
        alertSessionsRef.current = [];
        currentPageRef.current = 1;
        hasLoadedAlertsRef.current = false;
        setAlerts([]);
        setAlertSessions([]);
        setSelectableAlertIds([]);
        setSelectedAlertIds([]);
        setCurrentPage(1);
        totalPagesRef.current = 1;
        setTotalPages(1);
        setInitialLoading(true);
        expandedAlertSessionLoadsRef.current.clear();
        expandedAlertSessionsRef.current = new Map();
        setExpandedAlertSessions(expandedAlertSessionsRef.current);
    }, [groupedView]);

    useEffect(() => {
        const intervalId = window.setInterval(() => setNowMs(Date.now()), 1_000);
        return () => window.clearInterval(intervalId);
    }, []);

    const lastAlertElementRef = useCallback((node: HTMLTableRowElement | null) => {
        if (initialLoading || backgroundLoading || loadingMore || !hasMoreAlerts) return;
        if (observer.current) observer.current.disconnect();
        observer.current = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting) {
                void loadAlerts({ isBackground: true, page: currentPage + 1, append: true });
            }
        });
        if (node) observer.current.observe(node);
    }, [backgroundLoading, currentPage, hasMoreAlerts, initialLoading, loadAlerts, loadingMore]);

    useEffect(() => {
        const timeoutId = window.setTimeout(() => {
            void loadAlerts({ refreshConfig: true });
        }, 0);

        return () => window.clearTimeout(timeoutId);
    }, [loadAlerts]);


    useEffect(() => {
        if (refreshSignal <= lastRefreshSignalRef.current) {
            return;
        }

        lastRefreshSignalRef.current = refreshSignal;
        void loadAlertsRef.current({
            isBackground: true,
            page: 1,
            preserveLoadedPages: true,
            refreshConfig: true,
        }).finally(() => setFacetRefreshKey(refreshSignal));
    }, [refreshSignal]);

    useEffect(() => {
        const nextQuery = queryParam ?? "";
        if (skipSearchParamSyncRef.current !== null) {
            if (skipSearchParamSyncRef.current === nextQuery) {
                skipSearchParamSyncRef.current = null;
            }
            return;
        }
        cancelSearchDebounce();
        searchDraftRef.current = nextQuery;
        setSearchDraft((current) => current === nextQuery ? current : nextQuery);
        setDebouncedSearchDraft((current) => current === nextQuery ? current : nextQuery);
        searchSelectionRef.current = { start: nextQuery.length, end: nextQuery.length };
    }, [cancelSearchDebounce, queryParam]);

    useEffect(() => {
        searchDraftRef.current = searchDraft;
    }, [searchDraft]);

    useLayoutEffect(() => {
        if (showSearchSyntaxModal) {
            return;
        }

        const caretPosition = pendingSearchFocusRef.current;
        if (caretPosition === null) {
            return;
        }

        const input = searchInputRef.current;
        if (!input) {
            return;
        }

        input.focus();
        input.setSelectionRange(caretPosition, caretPosition);
        searchSelectionRef.current = { start: caretPosition, end: caretPosition };
        pendingSearchFocusRef.current = null;
    }, [searchDraft, showSearchSyntaxModal]);

    const updateSearchSelection = useCallback((start: number | null, end: number | null, fallbackLength: number) => {
        const nextStart = Math.min(start ?? fallbackLength, fallbackLength);
        const nextEnd = Math.min(end ?? nextStart, fallbackLength);
        searchSelectionRef.current = { start: nextStart, end: nextEnd };
    }, []);

    const updateSearchSelectionFromInput = useCallback((input: HTMLInputElement) => {
        updateSearchSelection(input.selectionStart, input.selectionEnd, input.value.length);
    }, [updateSearchSelection]);

    const getSearchInsertionRange = useCallback((currentValue: string) => {
        const input = searchInputRef.current;
        if (input && document.activeElement === input && input.selectionStart !== null && input.selectionEnd !== null) {
            updateSearchSelection(input.selectionStart, input.selectionEnd, currentValue.length);
        }

        const { start, end } = searchSelectionRef.current;
        return {
            start: Math.min(start, currentValue.length),
            end: Math.min(end, currentValue.length),
        };
    }, [updateSearchSelection]);

    useEffect(() => {
        if (searchDraft === debouncedSearchDraft) {
            cancelSearchDebounce();
            return;
        }

        const timeoutId = window.setTimeout(() => {
            searchDebounceTimeoutRef.current = null;
            setDebouncedSearchDraft(searchDraft);
        }, 300);
        searchDebounceTimeoutRef.current = timeoutId;

        return () => {
            if (searchDebounceTimeoutRef.current === timeoutId) {
                window.clearTimeout(timeoutId);
                searchDebounceTimeoutRef.current = null;
            }
        };
    }, [cancelSearchDebounce, debouncedSearchDraft, searchDraft]);

    useEffect(() => {
        // URL navigation can hydrate a newer draft earlier in this effect flush.
        // Do not write a stale debounced query back over that navigation.
        if (!compiledSearch.ok || debouncedSearchDraft !== searchDraftRef.current) {
            return;
        }

        const nextQuery = debouncedSearchDraft.trim();
        if (skipSearchParamSyncRef.current === nextQuery) {
            return;
        }
        if (queryParam === nextQuery) {
            return;
        }

        const nextParams = new URLSearchParams(searchParams);
        if (nextQuery) {
            nextParams.set("q", nextQuery);
        } else {
            nextParams.delete("q");
        }
        if (nextParams.toString() !== searchParams.toString()) {
            skipSearchParamSyncRef.current = nextQuery;
            setSearchParams(nextParams);
        }
    }, [compiledSearch, debouncedSearchDraft, queryParam, searchParams, setSearchParams]);

    // Keep ref in sync with selectedAlert for auto-refresh
    useEffect(() => {
        const nextSelectedAlertId = selectedAlert ? String(selectedAlert.id) : null;
        selectedAlertIdRef.current = selectedAlert?.id || null;
        selectedAlertInstanceIdRef.current = selectedAlert?.instance_id;
        if (previousSelectedAlertIdRef.current !== nextSelectedAlertId) {
            setShowAllEvents(false);
        }
        previousSelectedAlertIdRef.current = nextSelectedAlertId;
    }, [selectedAlert]);

    // Alerts from allowlisted sources are dropped by LAPI, so a match means the
    // value was allowlisted after the alert was created.
    const selectedAlertAllowlistValue = selectedAlert?.source?.ip?.trim() || selectedAlert?.source?.range?.trim() || null;
    const selectedAlertAllowlistScope = selectedAlert?.instance_id || 'all';
    const selectedAlertAllowlistKey = selectedAlertAllowlistValue ? `${selectedAlertAllowlistScope}\u0000${selectedAlertAllowlistValue}` : null;
    const [selectedAlertAllowlist, setSelectedAlertAllowlist] = useState<{ key: string; reasons: string[] } | null>(null);
    useEffect(() => {
        if (!selectedAlertAllowlistKey || !selectedAlertAllowlistValue) return;
        let cancelled = false;
        void (async () => {
            try {
                const response = await checkAllowlist(selectedAlertAllowlistValue, selectedAlertAllowlistScope);
                if (cancelled || !Array.isArray(response?.results)) return;
                setSelectedAlertAllowlist({
                    key: selectedAlertAllowlistKey,
                    reasons: response.results.filter((result) => result.allowlisted).map((result) => result.reason || ''),
                });
            } catch {
                // The badge is informational; LAPIs without allowlists simply show none.
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [selectedAlertAllowlistKey, selectedAlertAllowlistScope, selectedAlertAllowlistValue]);
    const selectedAlertAllowlistReasons = selectedAlertAllowlist && selectedAlertAllowlist.key === selectedAlertAllowlistKey
        ? selectedAlertAllowlist.reasons
        : [];

    const selectedAlertId = selectedAlert ? String(selectedAlert.id) : null;
    // Alerts of different instances can share an id, so decisions follow the instance as well.
    const selectedAlertDecisionsKey = selectedAlert ? alertKey(selectedAlert) : null;
    const selectedAlertLinks = useMemo(
        () => (selectedAlert ? resolveExternalLinks(externalLinks, alertExternalLinkRecord(selectedAlert)) : []),
        [externalLinks, selectedAlert],
    );
    const hasMoreModalDecisions = modalDecisionsPage < modalDecisionsTotalPages;

    const loadModalDecisions = useCallback(async (
        alertId: string,
        page = 1,
        {
            append = false,
            preserveLoadedPages = false,
            forceRefresh = false,
        }: {
            append?: boolean;
            preserveLoadedPages?: boolean;
            forceRefresh?: boolean;
        } = {},
    ) => {
        const previousLoad = modalDecisionsLoadRef.current;
        if (!forceRefresh && previousLoad.alertId === alertId && previousLoad.page === page) {
            return;
        }

        modalDecisionsLoadRef.current = { alertId, page };
        const generation = modalDecisionsGenerationRef.current;
        const requestedAlertKey = alertKey({ id: alertId, instance_id: selectedAlertInstanceIdRef.current });
        const isCurrentRequest = () => generation === modalDecisionsGenerationRef.current
            && selectedAlertIdRef.current !== null
            && alertKey({ id: selectedAlertIdRef.current, instance_id: selectedAlertInstanceIdRef.current }) === requestedAlertKey;

        if (append) {
            setModalDecisionsLoadingMore(true);
        } else {
            setModalDecisionsLoading(true);
        }

        try {
            const requestedPageSize = !append && preserveLoadedPages
                ? Math.min(MAX_MODAL_DECISION_REFRESH_SIZE, Math.max(PAGE_SIZE, modalDecisionsPageRef.current * PAGE_SIZE))
                : PAGE_SIZE;
            const result = await fetchDecisionsPaginated(page, requestedPageSize, {
                alert_id: alertId,
                instance: selectedAlertInstanceIdRef.current || getAlertInstance(searchParams) || 'all',
                include_expired: "true",
                tz_offset: String(new Date().getTimezoneOffset()),
            });
            if (!isCurrentRequest()) return;

            let nextPage = result.pagination.page;
            const modalTotalPages = Math.ceil(result.pagination.total / PAGE_SIZE);

            if (!append && preserveLoadedPages) {
                const loadedPageCount = Math.max(1, modalDecisionsPageRef.current);
                nextPage = Math.max(1, Math.min(loadedPageCount, modalTotalPages || 1));
            }

            setModalDecisions((current) => {
                if (append) {
                    const existingIds = new Set(current.map((decision) => String(decision.id)));
                    return [
                        ...current,
                        ...result.data.filter((decision) => !existingIds.has(String(decision.id))),
                    ];
                }

                if (preserveLoadedPages) {
                    // Refresh as much of the visible range as one bounded request permits, then
                    // retain the older tail. Re-fetching every loaded page creates a request burst
                    // that grows every time the user scrolls farther into a large blocklist.
                    const refreshedIds = new Set(result.data.map((decision) => String(decision.id)));
                    const refreshed = [
                        ...result.data,
                        ...current.filter((decision) => !refreshedIds.has(String(decision.id))),
                    ];
                    const loadedDecisionCount = Math.max(current.length, nextPage * PAGE_SIZE);
                    return refreshed.slice(0, Math.min(result.pagination.total, loadedDecisionCount));
                }

                return result.data;
            });
            modalDecisionsPageRef.current = nextPage;
            setModalDecisionsPage(nextPage);
            setModalDecisionsTotalPages(modalTotalPages);
            setModalDecisionsTotal(result.pagination.total);
        } catch (error) {
            if (isCurrentRequest()) console.error("Failed to load alert decisions", error);
        } finally {
            // A change of alert resets both flags, and the new alert's load may have raised them again.
            if (isCurrentRequest()) {
                if (append) {
                    setModalDecisionsLoadingMore(false);
                } else {
                    setModalDecisionsLoading(false);
                }
            }
        }
    }, [searchParams]);

    useEffect(() => {
        const timeoutId = window.setTimeout(() => {
            const resetModalDecisions = () => {
                modalDecisionsGenerationRef.current += 1;
                modalDecisionsLoadRef.current = { alertId: null, page: null };
                setModalDecisions([]);
                modalDecisionsPageRef.current = 1;
                setModalDecisionsPage(1);
                setModalDecisionsTotalPages(1);
                setModalDecisionsTotal(0);
                setModalDecisionsLoading(false);
                setModalDecisionsLoadingMore(false);
            };

            if (!selectedAlertId || !selectedAlertDecisionsKey) {
                resetModalDecisions();
                modalSelectedAlertIdRef.current = null;
                return;
            }

            const selectedAlertChanged = modalSelectedAlertIdRef.current !== selectedAlertDecisionsKey;
            modalSelectedAlertIdRef.current = selectedAlertDecisionsKey;
            if (selectedAlertChanged) {
                resetModalDecisions();
                void loadModalDecisions(selectedAlertId, 1, { forceRefresh: true });
                return;
            }

            void loadModalDecisions(selectedAlertId, 1, {
                preserveLoadedPages: true,
                forceRefresh: true,
            });
        }, 0);

        return () => window.clearTimeout(timeoutId);
    }, [loadModalDecisions, modalDecisionsRefreshToken, selectedAlertDecisionsKey, selectedAlertId]);

    const lastModalDecisionElementRef = useCallback((node: HTMLTableRowElement | null) => {
        if (!selectedAlertId || modalDecisionsLoading || modalDecisionsLoadingMore || !hasMoreModalDecisions) return;
        if (modalDecisionObserverRef.current) modalDecisionObserverRef.current.disconnect();
        modalDecisionObserverRef.current = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting) {
                void loadModalDecisions(selectedAlertId, modalDecisionsPage + 1, { append: true });
            }
        }, {
            root: decisionContainerRef.current,
        });
        if (node) modalDecisionObserverRef.current.observe(node);
    }, [hasMoreModalDecisions, loadModalDecisions, modalDecisionsLoading, modalDecisionsLoadingMore, modalDecisionsPage, selectedAlertId]);

    // Shows the list data right away and returns the URL search that addresses the alert.
    const selectAlertSearch = (alert: AlertListItem) => {
        const instanceId = alert.instance_id || configRef.current?.instances[0]?.id || 'default';
        setSelectedAlert({ ...alert, instance_id: instanceId });
        const params = new URLSearchParams(searchParams);
        params.set('id', String(alert.id));
        setAlertInstance(params, instanceId, listInstanceParam);
        return params.toString();
    };

    const handleAlertClick = (alert: AlertListItem) => {
        // Keep the list at its committed query while its alert is open. Cancelling
        // only the timer would let the draft schedule another update on navigation.
        const committedQuery = queryParam ?? '';
        cancelSearchDebounce();
        searchDraftRef.current = committedQuery;
        setSearchDraft(committedQuery);
        setDebouncedSearchDraft(committedQuery);
        skipSearchParamSyncRef.current = null;
        pendingSearchFocusRef.current = null;
        searchSelectionRef.current = { start: committedQuery.length, end: committedQuery.length };

        alertDetailsHistory.open({ pathname: '/alerts', search: selectAlertSearch(alert) });
    };

    const toggleGroupedView = () => {
        const nextGrouped = !groupedView;
        saveStoredAlertGrouping(nextGrouped);
        setGroupingPreference(nextGrouped);
        const nextParams = new URLSearchParams(searchParams);
        nextParams.set("group", nextGrouped ? "ip" : "none");
        setSearchParams(nextParams);
    };

    const buildAlertSessionQuery = (session: AlertSession): string | null => {
        const currentSearch = compileAlertSearch(appliedQuery, searchValidationFeatures, searchDateOptions);
        if (!currentSearch.ok) return null;

        let nextSearchAst = currentSearch.ast;
        const sourceValue = getAlertSourceValue(session.latest.source);
        if (sourceValue) {
            nextSearchAst = replaceSearchFacetSelection(nextSearchAst, 'ip', { included: [sourceValue], excluded: [] });
        }
        if (multipleInstances && session.latest.instance_id) {
            nextSearchAst = replaceSearchFacetSelection(nextSearchAst, 'instance', { included: [session.latest.instance_id], excluded: [] });
        }
        if (simulationsEnabled) {
            nextSearchAst = replaceSearchFacetSelection(
                nextSearchAst,
                'sim',
                quickFilterSimulationSelection(isSimulatedAlert(session.latest) ? 'simulated' : 'live'),
            );
        }
        nextSearchAst = replaceSearchDateRange(nextSearchAst, { start: session.first_seen, end: session.last_seen });

        return serializeSearchNode(nextSearchAst);
    };

    const buildAlertSessionFilters = (session: AlertSession): Record<string, string> | null => {
        const query = buildAlertSessionQuery(session);
        if (query === null) return null;
        const { dateStart: _dateStart, dateEnd: _dateEnd, ...filters } = buildServerFilters('all');
        return { ...filters, q: query };
    };

    const updateExpandedAlertSessions = (update: (sessions: Map<string, ExpandedAlertSession>) => void) => {
        const next = new Map(expandedAlertSessionsRef.current);
        update(next);
        expandedAlertSessionsRef.current = next;
        setExpandedAlertSessions(next);
    };

    const loadExpandedAlertSession = async (session: AlertSession, mode: 'first' | 'more' | 'refresh') => {
        const entry = expandedAlertSessionsRef.current.get(session.key);
        const filters = buildAlertSessionFilters(session);
        if (!entry || !filters) return;

        const loadId = ++expandedAlertSessionLoadSequenceRef.current;
        expandedAlertSessionLoadsRef.current.set(session.key, loadId);
        const isCurrentLoad = () => expandedAlertSessionLoadsRef.current.get(session.key) === loadId;
        if (mode !== 'refresh') {
            updateExpandedAlertSessions((sessions) => {
                sessions.set(session.key, { ...entry, loading: true, failed: false });
            });
        }

        try {
            const page = mode === 'more' ? entry.page + 1 : 1;
            const pageSize = mode === 'refresh' ? Math.min(MAX_ALERT_REFRESH_SIZE, entry.page * PAGE_SIZE) : PAGE_SIZE;
            const result = await fetchAlertsPaginated(page, pageSize, filters);
            if (!isCurrentLoad()) return;

            updateExpandedAlertSessions((sessions) => {
                const current = sessions.get(session.key);
                if (!current) return;
                const fetchedKeys = new Set(result.data.map(alertKey));
                const olderAlerts = current.alerts.filter((alert) => !fetchedKeys.has(alertKey(alert)));
                sessions.set(session.key, {
                    // A "more" load keeps the signature, so a pending change is still read by the next refresh.
                    signature: mode === 'more' ? current.signature : getAlertSessionSignature(session, filters),
                    alerts: mode === 'more'
                        ? [...olderAlerts, ...result.data]
                        : [...result.data, ...olderAlerts].slice(0, Math.min(result.pagination.total, current.page * PAGE_SIZE)),
                    page: mode === 'more' ? page : current.page,
                    total: result.pagination.total,
                    loading: false,
                    failed: false,
                });
            });
        } catch (error) {
            console.error("Failed to load session alerts", error);
            if (!isCurrentLoad()) return;
            updateExpandedAlertSessions((sessions) => {
                const current = sessions.get(session.key);
                if (!current) return;
                // A failed refresh keeps the rows on screen and tries again on the next one.
                sessions.set(session.key, { ...current, loading: false, failed: mode === 'refresh' ? current.failed : true });
            });
        }
    };

    // Reads only the sessions that changed, one at a time, so that a refresh with many
    // sessions open costs no requests while they are idle and never sends a burst.
    const refreshExpandedAlertSessions = async (sessions: AlertSession[]) => {
        if (expandedAlertSessionsRef.current.size === 0) return;

        const sessionsByKey = new Map(sessions.map((session) => [session.key, session]));
        updateExpandedAlertSessions((expanded) => {
            for (const key of expanded.keys()) {
                const session = sessionsByKey.get(key);
                if (session && session.alert_count > 1) continue;
                expanded.delete(key);
                expandedAlertSessionLoadsRef.current.delete(key);
            }
        });

        for (const key of expandedAlertSessionsRef.current.keys()) {
            const session = sessionsByKey.get(key);
            const entry = expandedAlertSessionsRef.current.get(key);
            if (!session || !entry || entry.loading) continue;
            const filters = buildAlertSessionFilters(session);
            if (!filters || entry.signature === getAlertSessionSignature(session, filters)) continue;
            await loadExpandedAlertSession(session, 'refresh');
        }
    };

    useEffect(() => {
        refreshExpandedAlertSessionsRef.current = refreshExpandedAlertSessions;
    });

    const toggleAlertSession = (session: AlertSession) => {
        if (session.alert_count === 1) {
            void handleAlertClick(session.latest);
            return;
        }

        if (expandedAlertSessionsRef.current.has(session.key)) {
            expandedAlertSessionLoadsRef.current.delete(session.key);
            updateExpandedAlertSessions((sessions) => {
                sessions.delete(session.key);
            });
            return;
        }

        updateExpandedAlertSessions((sessions) => {
            sessions.set(session.key, { signature: '', alerts: [], page: 1, total: session.alert_count, loading: false, failed: false });
        });
        void loadExpandedAlertSession(session, 'first');
    };

    const applySavedFilter = useCallback((query: string) => {
        cancelSearchDebounce();
        searchDraftRef.current = query;
        setSearchDraft(query);
        setDebouncedSearchDraft(query);
        searchSelectionRef.current = { start: query.length, end: query.length };
        const currentQuery = searchParams.get('q') ?? '';
        skipSearchParamSyncRef.current = currentQuery === query ? null : query;
        if (currentQuery !== query) {
            const nextParams = new URLSearchParams(searchParams);
            if (query) nextParams.set('q', query);
            else nextParams.delete('q');
            setSearchParams(nextParams);
        }
    }, [cancelSearchDebounce, searchParams, setSearchParams]);

    const applySearchExample = useCallback((query: string) => {
        cancelSearchDebounce();
        searchDraftRef.current = query;
        setSearchDraft(query);
        setDebouncedSearchDraft(query);
        pendingSearchFocusRef.current = query.length;
        setShowSearchSyntaxModal(false);
    }, [cancelSearchDebounce]);

    const insertSearchSnippet = useCallback((snippet: string) => {
        const currentValue = searchInputRef.current?.value ?? searchDraftRef.current;
        const { start, end } = getSearchInsertionRange(currentValue);
        const nextCaretPosition = start + snippet.length;
        const nextQuery = `${currentValue.slice(0, start)}${snippet}${currentValue.slice(end)}`;

        cancelSearchDebounce();
        searchDraftRef.current = nextQuery;
        searchSelectionRef.current = { start: nextCaretPosition, end: nextCaretPosition };
        setSearchDraft(nextQuery);
        setDebouncedSearchDraft(nextQuery);
        pendingSearchFocusRef.current = nextCaretPosition;
        setShowSearchSyntaxModal(false);
    }, [cancelSearchDebounce, getSearchInsertionRange]);

    const clearAllFilters = useCallback(() => {
        cancelSearchDebounce();
        searchDraftRef.current = "";
        setSearchDraft("");
        setDebouncedSearchDraft("");
        pendingSearchFocusRef.current = null;
        searchSelectionRef.current = { start: 0, end: 0 };
        skipSearchParamSyncRef.current = "";
        const instance = listInstanceParam;
        setSearchParams(instance ? { instance } : {});
    }, [cancelSearchDebounce, listInstanceParam, setSearchParams]);

    const openAlertDecision = (alert: AlertSelection) => {
        setPendingDecisionAlert(alert);
        alertDecisionHistory.open();
    };

    const refreshAfterDecision = async () => {
        await loadAlerts({ page: 1, refreshConfig: true, forceRefresh: true });
        if (selectedAlertIdRef.current) {
            setAlertDetailRetry((current) => current + 1);
        }
    };

    // Delete handlers
    const requestDelete = (alert: AlertListItem, event: ReactMouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        setPendingDeleteErrorInfo(null);
        setPendingDeleteAction({ kind: "single", ref: alertRef(alert) });
    };

    const requestSessionDelete = (session: AlertSession, event: ReactMouseEvent<HTMLButtonElement>) => {
        event.stopPropagation();
        setPendingDeleteErrorInfo(null);
        setPendingDeleteAction({ kind: "session", session });
    };

    // The session list only carries each session's newest alert, so the rest are read
    // with the same search that expanding the session uses.
    const resolveAlertSessionRefs = async (sessions: AlertSession[]): Promise<InstanceEntityRef[]> => {
        const refs: InstanceEntityRef[] = [];
        for (const session of sessions) {
            if (session.alert_count === 1) {
                refs.push(alertRef(session.latest));
                continue;
            }

            const filters = buildAlertSessionFilters(session);
            if (filters === null) throw new Error('Invalid search');
            let page = 1;
            let totalPages: number;
            do {
                const result = await fetchAlertsPaginated(page, MAX_ALERT_REFRESH_SIZE, filters);
                refs.push(...result.data.map(alertRef));
                totalPages = result.pagination.total_pages;
                page += 1;
            } while (page <= totalPages);
        }
        return refs;
    };

    const confirmDelete = async () => {
        if (!pendingDeleteAction) return;
        setDeleteInProgress(true);
        setErrorInfo(null);
        setPendingDeleteErrorInfo(null);
        try {
            let resultMessage: string | null = null;

            if (pendingDeleteAction.kind === "single") {
                const instanceScope = listInstanceParam;
                const result = await deleteAlert(
                    pendingDeleteAction.ref.id,
                    multipleInstances || (instanceScope && instanceScope !== 'all')
                        ? pendingDeleteAction.ref.instance_id
                        : undefined,
                );
                resultMessage = result ? summarizeDeleteResult(result, t) : null;
                if (selectedAlert && alertKey(selectedAlert) === `${pendingDeleteAction.ref.instance_id}\u0000${pendingDeleteAction.ref.id}`) {
                    closeAlertDetails();
                }
                setSelectedAlertIds((prev) => prev.filter((id) => id !== `${pendingDeleteAction.ref.instance_id}\u0000${pendingDeleteAction.ref.id}`));
            } else if (pendingDeleteAction.kind === "selected" || pendingDeleteAction.kind === "session") {
                const sessions = pendingDeleteAction.kind === "session" ? [pendingDeleteAction.session] : pendingDeleteAction.sessions;
                const refs = sessions
                    ? await resolveAlertSessionRefs(sessions)
                    : pendingDeleteAction.kind === "selected" ? pendingDeleteAction.refs : [];
                // A session can be gone by now, for example deleted in another tab, which
                // needs no request: the refresh below removes its row.
                if (refs.length > 0) {
                    resultMessage = summarizeDeleteResult(await bulkDeleteAlertsInChunks(refs, multipleInstances), t);
                }
                if (selectedAlert && refs.some((ref) => `${ref.instance_id}\u0000${ref.id}` === alertKey(selectedAlert))) {
                    closeAlertDetails();
                }
                // Deleting one row leaves the checkboxes ticked on the other rows.
                setSelectedAlertIds((prev) => (pendingDeleteAction.kind === "session"
                    ? prev.filter((id) => id !== pendingDeleteAction.session.key)
                    : []));
            } else {
                const instanceScope = listInstanceParam;
                const result = retryCleanupInstances.length > 0
                    ? combineDeleteResults(await Promise.all(retryCleanupInstances.map((instance) => cleanupByIp({
                        ip: pendingDeleteAction.ip,
                        scope: 'instance',
                        instance_id: instance.instance_id,
                    }))))
                    : await cleanupByIp(!instanceScope && !multipleInstances
                        ? pendingDeleteAction.ip
                        : instanceScope === 'all' || !instanceScope
                        ? { ip: pendingDeleteAction.ip, scope: 'all' }
                        : { ip: pendingDeleteAction.ip, scope: 'instance', instance_id: instanceScope });
                resultMessage = summarizeDeleteResult(result, t);
                if (selectedAlert && getAlertSourceValue(selectedAlert.source) === pendingDeleteAction.ip) {
                    closeAlertDetails();
                }
                setSelectedAlertIds([]);
                if (result.deleted_alerts === 0 && result.deleted_decisions === 0 && result.failed.length === 0) {
                    resultMessage = t('pages.alerts.noAlertsOrDecisionsForIp', { ip: pendingDeleteAction.ip });
                }
                const failedInstances = result.instance_results?.filter((instance) => !instance.success) || [];
                if (failedInstances.length > 0) {
                    const succeededNames = result.instance_results?.filter((instance) => instance.success).map((instance) => instance.instance_name) || [];
                    setRetryCleanupInstances(failedInstances);
                    setPendingDeleteErrorInfo({
                        message: `${succeededNames.length > 0 ? `Succeeded: ${succeededNames.join(', ')}. ` : ''}Failed: ${failedInstances.map((instance) => instance.instance_name).join(', ')}.`,
                    });
                    await loadAlerts({ page: 1, refreshConfig: true });
                    return;
                }
                setRetryCleanupInstances([]);
            }

            setPendingDeleteAction(null);
            setPendingDeleteErrorInfo(null);
            await loadAlerts({ page: 1, refreshConfig: true });
            if (resultMessage) {
                setErrorInfo({ message: resultMessage });
            }
        } catch (error) {
            const fallbackMessage = pendingDeleteAction.kind === "single"
                ? t('pages.alerts.deleteFailed')
                : pendingDeleteAction.kind === "selected"
                    ? t('pages.alerts.deleteSelectedFailed')
                    : pendingDeleteAction.kind === "session"
                        ? t('pages.alerts.deleteSessionFailed')
                        : t('pages.alerts.deleteIpFailed');
            console.error("Failed to delete alert entries", error);
            setPendingDeleteErrorInfo(toErrorInfo(error, fallbackMessage));
        } finally {
            setDeleteInProgress(false);
        }
    };

    const cancelPendingDelete = () => {
        setPendingDeleteAction(null);
        setPendingDeleteErrorInfo(null);
        setRetryCleanupInstances([]);
    };

    const toggleAlertSelection = (alertId: string) => {
        setSelectedAlertIds((prev) => (
            prev.includes(alertId)
                ? prev.filter((id) => id !== alertId)
                : [...prev, alertId]
        ));
    };

    const filteredAlerts = alerts;
    const selectedFilteredAlertIds = selectableAlertIds.filter((id) => selectedAlertIds.includes(id));
    const selectedFilteredAlertRefs = filteredAlerts
        .filter((alert) => selectedFilteredAlertIds.includes(alertKey(alert)))
        .map(alertRef);
    const selectedAlertSessions = alertSessions.filter((session) => selectedFilteredAlertIds.includes(session.key));
    const allFilteredAlertsSelected = selectableAlertIds.length > 0 && selectedFilteredAlertIds.length === selectableAlertIds.length;
    const someFilteredAlertsSelected = selectedFilteredAlertIds.length > 0 && !allFilteredAlertsSelected;

    useEffect(() => {
        if (selectAllAlertsRef.current) {
            selectAllAlertsRef.current.indeterminate = someFilteredAlertsSelected;
        }
    }, [someFilteredAlertsSelected]);

    const toggleAllFilteredAlerts = () => {
        setSelectedAlertIds((prev) => {
            if (allFilteredAlertsSelected) {
                return prev.filter((id) => !selectableAlertIds.includes(id));
            }

            return Array.from(new Set([...prev, ...selectableAlertIds]));
        });
    };

    const visibleAlerts = filteredAlerts;
    const alertNavigationSlots = useMemo(() => buildAlertNavigationSlots({
        groupedView,
        alerts: visibleAlerts,
        sessions: alertSessions,
        expandedSessions: expandedAlertSessions,
        hasMoreAlerts,
    }), [alertSessions, expandedAlertSessions, groupedView, hasMoreAlerts, visibleAlerts]);
    const selectedAlertKey = selectedAlert ? alertKey(selectedAlert) : null;
    const selectedAlertNeighbors = selectedAlertKey ? findAlertNeighbors(alertNavigationSlots, selectedAlertKey) : null;

    const moveToAlert = (alert: AlertListItem) => {
        alertDetailsHistory.replace({ pathname: '/alerts', search: selectAlertSearch(alert) });
    };

    const showNextAlert = async () => {
        const next = selectedAlertNeighbors?.next;
        if (!next || !selectedAlertKey || alertNavigationLoading) return;
        if (next.type === 'alert') {
            moveToAlert(next.alert);
            return;
        }

        const isStillSelected = () => selectedAlertIdRef.current !== null
            && alertKey({ id: selectedAlertIdRef.current, instance_id: selectedAlertInstanceIdRef.current }) === selectedAlertKey;
        // Reads the refs, not render state, so that a page loaded during this call is already seen.
        const currentNext = () => findAlertNeighbors(buildAlertNavigationSlots({
            groupedView,
            alerts: alertsRef.current,
            sessions: alertSessionsRef.current,
            expandedSessions: expandedAlertSessionsRef.current,
            hasMoreAlerts: currentPageRef.current < totalPagesRef.current,
        }), selectedAlertKey)?.next ?? null;

        setAlertNavigationLoading(true);
        try {
            // A refresh that starts during the load drops its page, so the load is tried once more.
            let pending: AlertNavigationSlot | null = next;
            for (let attempt = 0; attempt < 2 && pending?.type === 'more'; attempt += 1) {
                if (pending.sessionKey === null) {
                    await loadAlerts({ isBackground: true, page: currentPageRef.current + 1, append: true });
                } else {
                    const sessionKey = pending.sessionKey;
                    const session = alertSessionsRef.current.find((candidate) => candidate.key === sessionKey);
                    if (!session) return;
                    await loadExpandedAlertSession(session, 'more');
                }
                if (!isStillSelected()) return;
                pending = currentNext();
            }
            if (pending?.type === 'alert') moveToAlert(pending.alert);
        } finally {
            setAlertNavigationLoading(false);
        }
    };

    const previousAlert = selectedAlertNeighbors?.previous;
    const alertDetailsNavigation: ModalNavigation | undefined = selectedAlertKey && selectedAlertNeighbors ? {
        key: selectedAlertKey,
        previousLabel: t('pages.alerts.previousAlert'),
        nextLabel: t('pages.alerts.nextAlert'),
        onPrevious: previousAlert ? () => moveToAlert(previousAlert) : undefined,
        onNext: selectedAlertNeighbors.next ? () => void showNextAlert() : undefined,
        nextBusy: alertNavigationLoading,
    } : undefined;

    const selectedAlertEvents = selectedAlert && hasAlertEvents(selectedAlert) ? selectedAlert.events ?? [] : [];
    const selectedAlertMeta = selectedAlert && 'meta' in selectedAlert ? selectedAlert.meta : undefined;
    const selectedAlertContext = useMemo(
        () => orderDisplayMetadata(getDisplayMetadata(selectedAlertMeta), metadataFieldRanks),
        [selectedAlertMeta, metadataFieldRanks],
    );
    const selectedAlertHasMetadata = selectedAlertContext.length > 0
        || selectedAlertEvents.some((event) => (event.meta?.length ?? 0) > 0);
    const fieldOrderButton = (
        <button
            type="button"
            onClick={() => setShowFieldOrderModal(true)}
            className="shrink-0 rounded-md p-1.5 text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-700 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-200"
            aria-label={t('components.metadataFieldOrder.open')}
            title={t('components.metadataFieldOrder.open')}
        >
            <ListOrdered size={18} aria-hidden="true" />
        </button>
    );
    const selectedAlertKind = typeof selectedAlert?.kind === 'string'
        ? selectedAlert.kind.trim().toLowerCase()
        : '';
    const selectedAlertIsAppSec = selectedAlertKind === 'waf'
        || selectedAlertKind === 'bot-detection'
        || selectedAlertEvents.some(isAppSecEvent);
    const selectedAlertIsSimulated = selectedAlert ? isSimulatedAlert(selectedAlert) : false;
    const selectedAlertSourceValue = getAlertSourceValue(selectedAlert?.source);
    const selectedAlertAggregateSourceCount = selectedAlert ? getAggregateSourceCount(selectedAlert) : null;
    const alertSummaryGridColumns = multipleInstances
        ? (isAlertColumnVisible('machine') ? 'md:grid-cols-3 xl:grid-cols-6' : 'md:grid-cols-3 xl:grid-cols-5')
        : (isAlertColumnVisible('machine') ? 'md:grid-cols-3 xl:grid-cols-5' : 'md:grid-cols-2 xl:grid-cols-4');
    const deleteActionTitle = pendingDeleteAction?.kind === "single"
        ? t('pages.alerts.deleteAlertTitle')
        : pendingDeleteAction?.kind === "selected"
            ? t('pages.alerts.deleteSelectedTitle')
            : pendingDeleteAction?.kind === "session"
                ? t('pages.alerts.deleteSessionTitle')
                : pendingDeleteAction?.kind === "ip"
                    ? t('pages.alerts.deleteAllIpTitle')
                    : t('common.delete');
    const selectedAlertCount = groupedView
        ? selectedAlertSessions.reduce((total, session) => total + session.alert_count, 0)
        : selectedFilteredAlertIds.length;
    const pendingSingleAlertId = pendingDeleteAction?.kind === "single" ? pendingDeleteAction.ref.id : null;
    const pendingIp = pendingDeleteAction?.kind === "ip" ? pendingDeleteAction.ip : null;
    const pendingSession = pendingDeleteAction?.kind === "session" ? pendingDeleteAction.session : null;
    const alertSessionCountLabel = hasMoreAlerts ? `${alertSessions.length}+` : String(alertSessions.length);
    const summaryText = initialLoading && !hasLoadedAlerts
        ? t('pages.alerts.loading')
        : groupedView
            ? totalAlerts !== totalUnfilteredAlerts
                ? t('pages.alerts.sessionSummaryFiltered', { count: alertSessionCountLabel, total: totalAlerts, unfiltered: totalUnfilteredAlerts })
                : t('pages.alerts.sessionSummary', { count: alertSessionCountLabel, total: totalAlerts })
        : totalAlerts !== totalUnfilteredAlerts
            ? t('pages.alerts.summaryFiltered', { count: visibleAlerts.length, total: totalAlerts, unfiltered: totalUnfilteredAlerts })
            : t('pages.alerts.summary', { count: visibleAlerts.length, total: totalAlerts });
    const tableBusy = initialLoading || backgroundLoading || loadingMore;

    const quickFilterProps = {
        page: 'alerts' as const,
        fields: quickFilterConfig.fields,
        sectionOrder: quickFilterConfig.sectionOrder,
        hiddenSectionOrder: quickFilterConfig.hiddenSectionOrder,
        unavailableSectionOrder: quickFilterConfig.unavailableSectionOrder,
        filters: facetFilters,
        searchAst: compiledSearch.ok ? compiledSearch.ast : null,
        onSelectionChange: applyFacetSelection,
        dateRange: quickFilterDateRange,
        onDateRangeChange: applyDateRange,
        onClearAll: clearQuickFilters,
        onResetQuery: appliedQuery ? clearAllFilters : undefined,
        lookbackHours,
        simulation: simulationsEnabled
            ? { value: quickFilterSimulation, onChange: applySimulationSelection }
            : undefined,
        getSelection: getFacetSelection,
        formatValue: formatFacetValue,
        getSearchValues: getFacetSearchValues,
        busy: tableBusy,
        refreshKey: facetRefreshKey,
        disabledReason: quickFilterDisabledReason,
    };

    const renderDecisionLinks = (
        counts: { active: number; expired: number },
        activeHref: string,
        expiredHref: string,
        partialSuffix = '',
    ) => {
        if (counts.active === 0 && counts.expired === 0) return null;
        return (
            <div className="flex flex-wrap gap-2">
                {counts.active > 0 && (
                    <Link
                        to={activeHref}
                        className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300 hover:bg-primary-100 dark:hover:bg-primary-900/30 transition-colors border border-primary-200 dark:border-primary-800"
                        title={t('pages.alerts.viewActiveDecisions', { count: counts.active })}
                    >
                        <Shield size={14} className="fill-current" />
                        <span className="text-xs font-semibold">{t('common.active')}: {counts.active}{partialSuffix}</span>
                        <ExternalLink size={12} className="ml-0.5" />
                    </Link>
                )}
                {counts.expired > 0 && (
                    <Link
                        to={expiredHref}
                        className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400 border border-gray-200 dark:border-gray-700 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
                        title={t('pages.alerts.viewExpiredDecisions', { count: counts.expired })}
                    >
                        <Shield size={14} className="opacity-50" />
                        <span className="text-xs font-medium">{t('common.inactive')}: {counts.expired}{partialSuffix}</span>
                    </Link>
                )}
            </div>
        );
    };

    const getDecisionLinkFilter = () => (simulationsEnabled && currentSimulationFilter !== 'all' ? currentSimulationFilter : undefined);

    const renderAlertDecisionLinks = (alert: AlertListItem) => {
        const simulation = getDecisionLinkFilter();
        return renderDecisionLinks(
            getAlertDecisionCounts(alert, simulationsEnabled, currentSimulationFilter),
            buildDecisionListHref(alert.id, { simulation, instanceId: alert.instance_id, listInstance: listInstanceParam }),
            buildDecisionListHref(alert.id, { includeExpired: true, simulation, instanceId: alert.instance_id, listInstance: listInstanceParam }),
        );
    };

    const renderSessionDecisionLinks = (session: AlertSession) => {
        const simulation = getDecisionLinkFilter();
        return renderDecisionLinks(
            getAlertDecisionCounts(session.latest, simulationsEnabled, currentSimulationFilter),
            buildDecisionListHref(session.decision_alert_ids, { simulation, instanceId: session.latest.instance_id, listInstance: listInstanceParam }),
            buildDecisionListHref(session.decision_alert_ids, { includeExpired: true, simulation, instanceId: session.latest.instance_id, listInstance: listInstanceParam }),
            session.decision_summary_partial ? '+' : '',
        );
    };

    const renderAlertCell = (alert: AlertListItem, columnId: TableColumnId) => {
        const sourceValue = getAlertSourceValue(alert.source);
        const alertOrigins = getAlertOrigins(alert);
        const alertOriginDisplay = getOriginDisplayValue(alertOrigins);
        const alertOriginTitle = getOriginTitle(alertOrigins);

        switch (columnId) {
            case 'instance':
                return (
                    <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-gray-100">
                        <Badge variant="secondary">{alert.instance_name || alert.instance_id || 'default'}</Badge>
                    </td>
                );
            case 'id':
                return (
                    <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm font-mono text-gray-900 dark:text-gray-100">
                        #{alert.id}
                    </td>
                );
            case 'time':
                return (
                    <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-gray-100">
                        <TimeDisplay timestamp={alert.created_at} />
                    </td>
                );
            case 'scenario':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[200px]" title={alert.scenario}>
                        <ScenarioName
                            name={alert.scenario}
                            reason={alert.reason}
                            showLink={true}
                            simulated={simulationsEnabled && isSimulatedAlert(alert)}
                        />
                    </td>
                );
            case 'message': {
                const message = formatAlertMessage(alert.message);
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[260px] truncate" title={message}>
                        {message || "-"}
                    </td>
                );
            }
            case 'kind':
                return (
                    <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-gray-100">
                        {alert.kind || "-"}
                    </td>
                );
            case 'target':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[180px]">
                        <TargetDisplay target={alert.target} targetCount={alert.target_count} />
                    </td>
                );
            case 'country':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 align-middle">
                        {alert.source?.cn && alert.source?.cn !== "Unknown" ? (
                            <div className="flex items-center gap-2" title={alert.source.cn}>
                                <CountryFlag code={alert.source.cn} />
                                <span className="truncate max-w-[150px]">{getCountryName(alert.source.cn, language)}</span>
                            </div>
                        ) : (
                            "-"
                        )}
                    </td>
                );
            case 'city':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[160px] truncate" title={alert.source?.city}>
                        {alert.source?.city || "-"}
                    </td>
                );
            case 'region':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[180px] truncate" title={alert.source?.region}>
                        {alert.source?.region || "-"}
                    </td>
                );
            case 'as':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[150px] truncate" title={alert.source?.as_name}>
                        {alert.source?.as_name || "-"}
                    </td>
                );
            case 'source': {
                const aggregateCount = sourceValue ? null : getAggregateSourceCount(alert);
                if (aggregateCount !== null) {
                    return (
                        <td key={columnId} className="px-6 py-4 text-sm text-gray-500 dark:text-gray-400 max-w-[200px] truncate" title={t('pages.alerts.aggregateSourceTitle', { count: aggregateCount })}>
                            {t('pages.alerts.aggregateSource', { count: aggregateCount })}
                        </td>
                    );
                }
                return (
                    <td key={columnId} className="px-6 py-4 text-sm font-mono text-gray-900 dark:text-gray-100 max-w-[200px] truncate" title={sourceValue}>
                        {sourceValue ? <InspectorLink value={sourceValue} instance={searchParams.get('instance')} /> : "-"}
                    </td>
                );
            }
            case 'machine':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-500 dark:text-gray-400 max-w-[120px] truncate" title={resolveMachineName(alert)}>
                        {resolveMachineName(alert) || "-"}
                    </td>
                );
            case 'origin':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-500 dark:text-gray-400 max-w-[140px] truncate" title={alertOriginTitle}>
                        {alertOriginDisplay}
                    </td>
                );
            case 'decisions':
                return (
                    <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm" onClick={(e) => e.stopPropagation()}>
                        {renderAlertDecisionLinks(alert) ?? <span className="text-gray-400">-</span>}
                    </td>
                );
            default:
                return null;
        }
    };

    const renderAlertActionsCell = (alert: AlertListItem, session?: AlertSession, cellClassName = STICKY_ACTIONS_CELL_CLASS_NAME) => {
        const sourceValue = getAlertSourceValue(alert.source);
        const deleteLabel = session ? t('pages.alerts.deleteSession') : t('pages.alerts.deleteAlert');
        const rowLinks = hasExternalLinks ? resolveExternalLinks(externalLinks, alertExternalLinkRecord(alert, session)) : [];

        return (
            <td className={`px-6 py-4 whitespace-nowrap text-right text-sm font-medium ${cellClassName}`}>
                <div className="flex items-center justify-end gap-2">
                    <ExternalLinksMenu
                        links={rowLinks}
                        subject={session
                            ? t('components.externalLinks.subjectSession', { source: sourceValue ?? alert.id })
                            : t('components.externalLinks.subjectAlert', { id: alert.id })}
                    />
                    {canManageEnforcement && getAlertDecisionIp(alert) && (
                        <button
                            onClick={(event) => {
                                event.stopPropagation();
                                openAlertDecision(alert);
                            }}
                            className="text-primary-600 hover:text-primary-900 dark:text-primary-400 dark:hover:text-primary-300 hover:bg-primary-50 dark:hover:bg-primary-900/20 transition-colors p-2 rounded-md relative z-10 cursor-pointer"
                            title={t('pages.decisions.addDecision')}
                            aria-label={t('pages.decisions.addDecision')}
                        >
                            <Gavel size={16} aria-hidden="true" />
                        </button>
                    )}
                    {canManageEnforcement && sourceValue && (
                        <button
                            onClick={(e) => {
                                e.stopPropagation();
                                setPendingDeleteErrorInfo(null);
                                setPendingDeleteAction({ kind: "ip", ip: sourceValue });
                            }}
                            className="text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors p-2 rounded-md relative z-10 cursor-pointer"
                            title={t('common.deleteAllForIp', { value: sourceValue })}
                            aria-label={t('common.deleteAllForIp', { value: sourceValue })}
                        >
                            <ShieldBan size={16} aria-hidden="true" />
                        </button>
                    )}
                    {canManageEnforcement && (
                        <button
                            onClick={(e) => (session ? requestSessionDelete(session, e) : requestDelete(alert, e))}
                            className="text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors p-2 rounded-md relative z-10 cursor-pointer"
                            title={deleteLabel}
                            aria-label={deleteLabel}
                        >
                            <Trash2 size={16} />
                        </button>
                    )}
                </div>
            </td>
        );
    };

    const renderAlertSessionCell = (session: AlertSession, columnId: TableColumnId) => {
        if (session.alert_count === 1) return renderAlertCell(session.latest, columnId);

        switch (columnId) {
            case 'id':
                return (
                    <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm text-gray-400">-</td>
                );
            case 'time':
                return (
                    <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-gray-100">
                        <TimeDisplay timestamp={session.last_seen} />
                    </td>
                );
            case 'scenario':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[320px]">
                        <div className="space-y-2">
                            {session.scenario_groups.map((group) => (
                                <AlertSessionScenarioGroup
                                    key={group.kind ?? ''}
                                    group={group}
                                    simulated={simulationsEnabled && isSimulatedAlert(session.latest)}
                                />
                            ))}
                        </div>
                    </td>
                );
            case 'kind':
                return (
                    <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-gray-100">
                        {session.scenario_groups.map((group) => group.kind).filter(Boolean).join(', ') || "-"}
                    </td>
                );
            case 'target':
                return (
                    <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[180px]">
                        <TargetDisplay target={session.targets[0]?.value} targetCount={session.target_count} />
                    </td>
                );
            case 'decisions':
                return (
                    <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm" onClick={(e) => e.stopPropagation()}>
                        {renderSessionDecisionLinks(session) ?? <span className="text-gray-400">-</span>}
                    </td>
                );
            default:
                return renderAlertCell(session.latest, columnId);
        }
    };

    // The compact view fills its two lines from the selected columns and lists the rest below them.
    const compactAlertSlots = {
        start: (['scenario', 'source'] as TableColumnId[]).filter((columnId) => visibleAlertColumns.includes(columnId)),
        end: (['time'] as TableColumnId[]).filter((columnId) => visibleAlertColumns.includes(columnId)),
    };
    const compactAlertHeader = [compactAlertSlots.start[0], compactAlertSlots.end[0]]
        .map((columnId) => (columnId ? t(`tableColumns.${columnId}`) : ''));

    /** Renders an alert, or a session of several alerts when `session` is given, in one cell. */
    const renderCompactAlert = (alert: AlertListItem, session?: AlertSession) => {
        const groupedSession = session && session.alert_count > 1 ? session : undefined;
        const country = alert.source?.cn && alert.source.cn !== 'Unknown' ? alert.source.cn : undefined;
        const showSource = compactAlertSlots.start.includes('source');
        const sourceValue = getAlertSourceValue(alert.source);
        const renderSlot = (columnId: TableColumnId | undefined) => {
            switch (columnId) {
                case 'scenario': {
                    const scenarios = groupedSession
                        ? groupedSession.scenario_groups.flatMap((group) => group.scenarios.map((entry) => entry.scenario))
                        : [alert.scenario ?? ''];
                    const names = scenarios.map((scenario) => scenario.split('/').pop()).filter(Boolean).join(', ');
                    return (
                        <span className="truncate text-sm font-semibold" title={scenarios.join(', ')}>
                            {names || alert.reason || `#${alert.id}`}
                        </span>
                    );
                }
                case 'source': {
                    const aggregateCount = sourceValue ? null : getAggregateSourceCount(alert);
                    return (
                        <>
                            {country && visibleAlertColumns.includes('country') && (
                                <span title={getCountryName(country, language) || country}><CountryFlag code={country} /></span>
                            )}
                            <span className="truncate font-mono">
                                {sourceValue ? <InspectorLink value={sourceValue} instance={searchParams.get('instance')} /> : (aggregateCount !== null ? t('pages.alerts.aggregateSource', { count: aggregateCount }) : '—')}
                            </span>
                        </>
                    );
                }
                case 'time':
                    return <TimeDisplay timestamp={groupedSession ? groupedSession.last_seen : alert.created_at} className="!items-end" />;
                default:
                    return undefined;
            }
        };

        const details: CompactRowDetail[] = [];
        let sessionToggle: ReactNode;
        let decisionLinks: ReactNode;
        if (groupedSession) {
            const expanded = expandedAlertSessions.has(groupedSession.key);
            const sessionSource = sourceValue ?? alert.id;
            sessionToggle = (
                <button
                    type="button"
                    onClick={(event) => {
                        event.stopPropagation();
                        toggleAlertSession(groupedSession);
                    }}
                    aria-expanded={expanded}
                    aria-label={t(expanded ? 'pages.alerts.collapseSession' : 'pages.alerts.expandSession', { ip: sessionSource })}
                    className="inline-flex items-center gap-0.5 font-medium text-gray-900 dark:text-gray-100"
                >
                    <ChevronRight size={14} aria-hidden="true" className={`transition-transform ${expanded ? 'rotate-90' : 'rtl:rotate-180'}`} />
                    {t('pages.alerts.sessionAlertCount', {
                        count: groupedSession.alert_count,
                        duration: formatAlertSessionDuration(groupedSession.first_seen, groupedSession.last_seen),
                    })}
                </button>
            );
        }
        for (const columnId of visibleAlertColumns) {
            const label = t(`tableColumns.${columnId}`);
            switch (columnId) {
                case 'id':
                    if (!groupedSession) details.push({ id: columnId, srLabel: label, content: <span className="font-mono">#{alert.id}</span> });
                    break;
                case 'instance':
                    details.push({ id: columnId, srLabel: label, content: <Badge variant="secondary">{alert.instance_name || alert.instance_id || 'default'}</Badge> });
                    break;
                case 'message': {
                    const message = formatAlertMessage(alert.message);
                    if (message) details.push({ id: columnId, label, content: <span title={message}>{message}</span> });
                    break;
                }
                case 'kind': {
                    const kind = groupedSession
                        ? groupedSession.scenario_groups.map((group) => group.kind).filter(Boolean).join(', ')
                        : alert.kind;
                    if (kind) details.push({ id: columnId, label, content: kind });
                    break;
                }
                case 'country':
                    if (country && !showSource) {
                        details.push({
                            id: columnId,
                            srLabel: label,
                            content: <><CountryFlag code={country} className="me-1 inline-block align-middle" />{getCountryName(country, language)}</>,
                        });
                    }
                    break;
                case 'region':
                    if (alert.source?.region) details.push({ id: columnId, label, content: alert.source.region });
                    break;
                case 'city':
                    if (alert.source?.city) details.push({ id: columnId, label, content: alert.source.city });
                    break;
                case 'as':
                    if (alert.source?.as_name) details.push({ id: columnId, label, content: <span title={alert.source.as_name}>{alert.source.as_name}</span> });
                    break;
                case 'target': {
                    const target = groupedSession ? groupedSession.targets[0]?.value : alert.target;
                    if (target) {
                        details.push({
                            id: columnId,
                            label,
                            content: <TargetDisplay target={target} targetCount={groupedSession ? groupedSession.target_count : alert.target_count} />,
                        });
                    }
                    break;
                }
                case 'machine': {
                    const machine = resolveMachineName(alert);
                    if (machine) details.push({ id: columnId, label, content: machine });
                    break;
                }
                case 'origin': {
                    const origins = getAlertOrigins(alert);
                    if (origins.length > 0) {
                        details.push({ id: columnId, label, content: <span title={getOriginTitle(origins)}>{getOriginDisplayValue(origins)}</span> });
                    }
                    break;
                }
                case 'decisions': {
                    const links = groupedSession ? renderSessionDecisionLinks(groupedSession) : renderAlertDecisionLinks(alert);
                    if (links) {
                        decisionLinks = (
                            <div aria-label={label} role="group" onClick={(event) => event.stopPropagation()}>{links}</div>
                        );
                    }
                    break;
                }
                default:
                    break;
            }
        }
        if (simulationsEnabled && isSimulatedAlert(alert)) {
            details.push({ id: 'simulation', content: <Badge variant="warning">{t('pages.dashboard.simulation')}</Badge> });
        }
        const compactLinks = hasExternalLinks ? resolveExternalLinks(externalLinks, alertExternalLinkRecord(alert, groupedSession)) : [];
        const compactLinksSubject = groupedSession
            ? t('components.externalLinks.subjectSession', { source: sourceValue ?? alert.id })
            : t('components.externalLinks.subjectAlert', { id: alert.id });

        return (
            <CompactRow
                lead={renderSlot(compactAlertSlots.start[0])}
                leadEnd={renderSlot(compactAlertSlots.end[0])}
                sub={renderSlot(compactAlertSlots.start[1])}
                details={details}
                footerStart={sessionToggle}
                actions={compactLinks.length > 0 ? (
                    <>
                        {decisionLinks}
                        <ExternalLinksMenu links={compactLinks} subject={compactLinksSubject} />
                    </>
                ) : decisionLinks}
                onOpen={groupedSession ? undefined : () => void handleAlertClick(alert)}
                openLabel={t('pages.alerts.alertDetailsId', { id: alert.id })}
            />
        );
    };

    const renderExpandedAlertRow = (alert: AlertListItem) => (
        <tr
            key={alertKey(alert)}
            onClick={() => handleAlertClick(alert)}
            className="group bg-gray-50 dark:bg-gray-900/20 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors cursor-pointer"
        >
            {canManageEnforcement && <td className="border-s-2 border-primary-300 dark:border-primary-700" />}
            {compact ? (
                <td className={canManageEnforcement ? undefined : "border-s-2 border-primary-300 dark:border-primary-700"}>
                    {renderCompactAlert(alert)}
                </td>
            ) : (
                <>
                    <td className={canManageEnforcement ? undefined : "border-s-2 border-primary-300 dark:border-primary-700"} />
                    {visibleAlertColumns.map((columnId) => renderAlertCell(alert, columnId))}
                    {showAlertActions && renderAlertActionsCell(alert, undefined, STICKY_ACTIONS_NESTED_CELL_CLASS_NAME)}
                </>
            )}
        </tr>
    );

    const renderExpandedAlertSessionFooter = (session: AlertSession, expanded: ExpandedAlertSession) => {
        if (expanded.loading) {
            return <TableLoadingRow colSpan={alertTableColSpan} label={t('pages.alerts.loadingMore')} />;
        }
        if (expanded.failed) {
            return (
                <tr>
                    <td colSpan={alertTableColSpan} className="bg-gray-50 dark:bg-gray-900/20 py-3 text-start text-sm text-red-600 dark:text-red-400">
                        <span role="alert">{t('pages.alerts.sessionAlertsFailed')}</span>
                        {' '}
                        <button
                            type="button"
                            onClick={() => void loadExpandedAlertSession(session, expanded.alerts.length > 0 ? 'more' : 'first')}
                            className="font-medium underline hover:text-red-800 dark:hover:text-red-200"
                        >
                            {t('pages.alerts.sessionAlertsRetry')}
                        </button>
                    </td>
                </tr>
            );
        }
        if (expanded.alerts.length >= expanded.total) return null;
        return (
            <tr>
                <td colSpan={alertTableColSpan} className="bg-gray-50 dark:bg-gray-900/20 py-3 text-start text-sm">
                    <button
                        type="button"
                        onClick={() => void loadExpandedAlertSession(session, 'more')}
                        className="font-medium text-primary-600 hover:text-primary-900 dark:text-primary-400 dark:hover:text-primary-300"
                    >
                        {t('pages.alerts.sessionShowMore', { count: expanded.total - expanded.alerts.length })}
                    </button>
                </td>
            </tr>
        );
    };

    const [startedBefore, startedAfter = ''] = t('pages.alerts.sessionStarted', { time: SESSION_STARTED_TIME_MARKER }).split(SESSION_STARTED_TIME_MARKER);

    const renderAlertSessionRow = (session: AlertSession, index: number) => {
        const expanded = expandedAlertSessions.get(session.key);
        const sessionSource = getAlertSourceValue(session.latest.source) ?? session.latest.id;

        return (
            <Fragment key={session.key}>
                <tr
                    ref={index === alertSessions.length - 1 ? lastAlertElementRef : null}
                    onClick={() => toggleAlertSession(session)}
                    className="group hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors cursor-pointer"
                >
                    {canManageEnforcement && (
                        <td className="px-6 py-4 whitespace-nowrap text-sm" onClick={(e) => e.stopPropagation()}>
                            <input
                                type="checkbox"
                                aria-label={t('pages.alerts.selectSession', { ip: sessionSource })}
                                checked={selectedAlertIds.includes(session.key)}
                                onChange={() => toggleAlertSelection(session.key)}
                                className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                            />
                        </td>
                    )}
                    {compact ? (
                        <td>{renderCompactAlert(session.latest, session)}</td>
                    ) : (
                        <>
                        <td className="w-px px-6 py-4 text-sm text-gray-900 dark:text-gray-100">
                            {session.alert_count > 1 && (
                                <div className="flex items-start gap-1">
                                    <button
                                        type="button"
                                        onClick={(e) => {
                                            e.stopPropagation();
                                            toggleAlertSession(session);
                                        }}
                                        aria-expanded={Boolean(expanded)}
                                        aria-label={t(expanded ? 'pages.alerts.collapseSession' : 'pages.alerts.expandSession', { ip: sessionSource })}
                                        className="flex-shrink-0 rounded p-0.5 text-gray-500 transition-colors hover:bg-gray-200 hover:text-gray-900 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-100"
                                    >
                                        <ChevronRight size={16} aria-hidden="true" className={`transition-transform ${expanded ? 'rotate-90' : 'rtl:rotate-180'}`} />
                                    </button>
                                    <div className="min-w-24">
                                        <div className="font-medium text-balance">
                                            {t('pages.alerts.sessionAlertCount', {
                                                count: session.alert_count,
                                                duration: formatAlertSessionDuration(session.first_seen, session.last_seen),
                                            })}
                                        </div>
                                        {/* Translate around a marker so the time renders like the Time column. */}
                                        <div className="mt-1 whitespace-nowrap text-xs text-gray-500 dark:text-gray-400">
                                            {startedBefore}
                                            <TimeDisplay timestamp={session.first_seen} className="text-sm" />
                                            {startedAfter}
                                        </div>
                                    </div>
                                </div>
                            )}
                        </td>
                        {visibleAlertColumns.map((columnId) => renderAlertSessionCell(session, columnId))}
                        {showAlertActions && renderAlertActionsCell(session.latest, session.alert_count > 1 ? session : undefined)}
                        </>
                    )}
                </tr>
                {expanded?.alerts.map(renderExpandedAlertRow)}
                {expanded && renderExpandedAlertSessionFooter(session, expanded)}
            </Fragment>
        );
    };

    const alertTableRowCount = groupedView ? alertSessions.length : visibleAlerts.length;

    return (
        <div className="space-y-4">
            {/* Error Message */}
            {errorInfo && (
                <ErrorBanner errorInfo={errorInfo} onDismiss={() => setErrorInfo(null)} />
            )}

            <div className="flex flex-wrap items-start gap-x-1.5 gap-y-2 min-[380px]:gap-x-2 sm:flex-nowrap max-[380px]:[&_button.min-h-11]:min-w-9 max-[380px]:[&_button.min-h-11]:px-2">
                <button
                    type="button"
                    onClick={() => {
                        setShowColumnsModal(true);
                    }}
                    className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md border border-gray-300 dark:border-gray-700 bg-white dark:bg-gray-800 px-3 text-gray-600 dark:text-gray-300 transition-colors hover:bg-gray-50 dark:hover:bg-gray-700"
                    aria-label={t('components.tableColumns.chooseAlertColumns')}
                    title={t('components.tableColumns.chooseColumns')}
                >
                    <Columns3 size={18} />
                </button>
                <button
                    type="button"
                    onClick={toggleGroupedView}
                    aria-label={t('pages.alerts.groupByIp')}
                    aria-pressed={groupedView}
                    title={t('pages.alerts.groupByIpDescription')}
                    className={`mr-auto inline-flex min-h-11 flex-shrink-0 items-center justify-center gap-2 rounded-md border px-3 text-sm font-medium transition-colors ${groupedView
                        ? 'border-primary-300 bg-primary-50 text-primary-700 hover:bg-primary-100 dark:border-primary-700 dark:bg-primary-900/30 dark:text-primary-300 dark:hover:bg-primary-900/40'
                        : 'border-gray-300 bg-white text-gray-600 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'}`}
                >
                    <Layers size={18} aria-hidden="true" />
                    <span className="hidden sm:inline">{t('pages.alerts.groupByIp')}</span>
                </button>
                <div className="contents sm:ml-auto sm:flex sm:min-w-0 sm:flex-1 sm:items-start sm:justify-end sm:gap-2 lg:ml-2">
                    <CollapsibleSearchControls
                        inputRef={searchInputRef}
                        onHelp={() => setShowSearchSyntaxModal(true)}
                        query={searchDraft}
                        onClear={() => applySavedFilter('')}
                        footer={(queryError || quickFilterDisabledReason) ? (
                            <div className="space-y-1">
                                {queryError && (
                                    <p id="alerts-search-error" className="text-xs text-red-600 dark:text-red-400">
                                        {t('common.searchSyntaxError', { position: queryError.position + 1, message: queryError.message })}
                                    </p>
                                )}
                                {quickFilterDisabledReason && (
                                    <QuickFilterDisabledNotice reason={quickFilterDisabledReason} />
                                )}
                            </div>
                        ) : undefined}
                    >
                        <HighlightedSearchInput
                            ref={searchInputRef}
                            searchPage="alerts"
                            showSearchIcon={false}
                            containerClassName="rounded-r-none"
                            className="rounded-r-none"
                            searchFeatures={searchValidationFeatures}
                            placeholder={t('pages.alerts.filterPlaceholder')}
                            value={searchDraft}
                            error={queryError}
                            onChange={(e) => {
                                searchDraftRef.current = e.target.value;
                                setSearchDraft(e.target.value);
                                updateSearchSelectionFromInput(e.target);
                            }}
                            onClick={(e) => updateSearchSelectionFromInput(e.currentTarget)}
                            onKeyUp={(e) => updateSearchSelectionFromInput(e.currentTarget)}
                            onSelect={(e) => updateSearchSelectionFromInput(e.currentTarget)}
                            aria-invalid={queryError ? 'true' : 'false'}
                            aria-describedby={queryError ? 'alerts-search-error' : undefined}
                        />
                    </CollapsibleSearchControls>
                    <SavedFiltersMenu page="alerts" query={searchDraft} onApply={applySavedFilter} />
                    <QuickFilters {...quickFilterProps} onOpenChange={setQuickFiltersOpen} />
                </div>
            </div>

            <div
                className="bg-white dark:bg-gray-800 rounded-xl overflow-clip border border-gray-200 dark:border-gray-700"
                aria-busy={tableBusy}
            >
                <div
                    data-testid="alerts-summary"
                    className="relative flex min-h-[1.5rem] flex-wrap items-center gap-x-2 gap-y-3 px-3 py-3 sm:gap-y-1 text-xs text-gray-600 sm:px-4 sm:py-3 sm:text-sm dark:text-gray-300"
                >
                    {/* On phones the result count gets its own row below the buttons */}
                    <div className="order-last flex basis-full flex-wrap items-center gap-x-2 gap-y-1 sm:contents">
                        <span className="mr-auto">{summaryText}</span>
                        {currentSimulationFilter !== 'all' && (
                            <FilterContextAction label={t(currentSimulationFilter === 'live' ? 'common.live' : 'pages.dashboard.simulation')} onClear={() => {
                                const next = new URLSearchParams(searchParams);
                                next.delete('simulation');
                                setSearchParams(next);
                            }} />
                        )}
                    </div>
                    {phone && <CompactTableToggle compact={compact} onChange={setCompact} />}
                    <span
                        className={`inline-flex items-center gap-2 text-xs transition-opacity ${backgroundLoading ? 'opacity-100' : 'opacity-0 max-sm:hidden'}`}
                        aria-live="polite"
                    >
                        <span className="h-2 w-2 rounded-full bg-primary-500 animate-pulse" aria-hidden="true" />
                        {t('common.refreshing')}
                    </span>
                    <ListExport
                        page="alerts"
                        filters={facetFilters}
                        visibleColumns={visibleAlertColumns}
                        instanceNames={instances}
                        disabled={queryError !== null || !hasLoadedAlerts}
                        groupedView={groupedView}
                    />
                    {canManageEnforcement && (
                        <button
                            aria-label={t('pages.alerts.deleteSelected')}
                            title={t('pages.alerts.deleteSelected')}
                            onClick={() => {
                                setPendingDeleteErrorInfo(null);
                                setPendingDeleteAction({
                                    kind: "selected",
                                    refs: selectedFilteredAlertRefs,
                                    sessions: groupedView ? selectedAlertSessions : undefined,
                                });
                            }}
                            disabled={selectedAlertCount === 0}
                            className="inline-flex shrink-0 items-center max-sm:size-9 max-sm:justify-center gap-1.5 rounded-md border border-red-300 px-2 py-2 text-xs sm:px-3 sm:text-sm font-medium text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-transparent disabled:text-gray-500 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/30 dark:disabled:border-gray-700 dark:disabled:text-gray-400"
                        >
                            <Trash2 size={15} className="max-sm:size-[18px]" aria-hidden="true" />
                            <span className="max-sm:hidden">{t('pages.alerts.deleteSelected')}</span>
                        </button>
                    )}
                </div>
                <HorizontalScrollArea>
                    {/* Grouped sessions can span several lines. Align their cells to the top. */}
                    <table
                        ref={alertTableRef}
                        {...(compact ? {} : alertColumnWidths.tableProps)}
                        className={`${compact ? 'w-full table-fixed' : ''} ${RESULT_TABLE_CLASS_NAME} transition-opacity duration-200 ${groupedView ? '[&_td]:align-top' : ''}`}
                    >
                        {!compact && <TableColumnGroup columnWidths={alertColumnWidths} />}
                        <thead className="bg-gray-50 dark:bg-gray-900/50">
                            <tr>
                                {canManageEnforcement && (
                                    <th className="w-10 px-3 py-3 text-left">
                                        <input
                                            ref={selectAllAlertsRef}
                                            type="checkbox"
                                            aria-label={t('pages.alerts.selectAllFiltered')}
                                            checked={allFilteredAlertsSelected}
                                            disabled={selectableAlertIds.length === 0}
                                            onChange={toggleAllFilteredAlerts}
                                            className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                                        />
                                    </th>
                                )}
                                {groupedView && !compact && (
                                    <ResizableColumnHeader
                                        columnId="session"
                                        label={t('pages.alerts.session')}
                                        columnWidths={alertColumnWidths}
                                        className="w-px whitespace-nowrap px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider"
                                    />
                                )}
                                {compact ? (
                                    <th className="py-2 text-left text-xs text-gray-600 dark:text-gray-300">
                                        <div className="flex justify-between gap-2">
                                            <span className="truncate">{compactAlertHeader[0]}</span>
                                            <span className="truncate">{compactAlertHeader[1]}</span>
                                        </div>
                                    </th>
                                ) : visibleAlertColumns.map((columnId) => {
                                    const column = alertColumnDefinitionById.get(columnId);
                                    if (!column) {
                                        return null;
                                    }

                                    return (
                                        <ResizableColumnHeader
                                            key={columnId}
                                            columnId={columnId}
                                            label={t(`tableColumns.${column.id}`, { defaultValue: column.label })}
                                            columnWidths={alertColumnWidths}
                                            className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider"
                                        />
                                    );
                                })}
                                {showAlertActions && (
                                    <th className={`px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider ${STICKY_ACTIONS_HEADER_CLASS_NAME}`}>{t('tableColumns.actions')}</th>
                                )}
                            </tr>
                        </thead>
                        <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
                            {initialLoading && alertTableRowCount === 0 ? (
                                <tr><td colSpan={alertTableColSpan} className="px-6 py-4 text-center text-sm text-gray-500">{t('pages.alerts.loading')}</td></tr>
                            ) : alertTableRowCount === 0 ? (
                                <tr><td colSpan={alertTableColSpan} className="px-6 py-4 text-center text-sm text-gray-500">{t('pages.alerts.noAlerts')}</td></tr>
                            ) : groupedView ? (
                                alertSessions.map(renderAlertSessionRow)
                            ) : (
                                visibleAlerts.map((alert, index) => {
                                    const isLastElement = index === visibleAlerts.length - 1;
                                    const rowKey = alertKey(alert);
                                    const isSelected = selectedAlertIds.includes(rowKey);
                                    return (
                                        <tr
                                            key={rowKey}
                                            ref={isLastElement ? lastAlertElementRef : null}
                                            onClick={() => handleAlertClick(alert)}
                                            aria-selected={isSelected}
                                            className="group hover:bg-gray-50 aria-selected:bg-primary-50 dark:hover:bg-gray-700/50 dark:aria-selected:bg-primary-900/40 transition-colors cursor-pointer"
                                        >
                                            {canManageEnforcement && (
                                                <td className="px-6 py-4 whitespace-nowrap text-sm" onClick={(e) => e.stopPropagation()}>
                                                    <input
                                                        type="checkbox"
                                                        aria-label={t('pages.alerts.selectAlert', { id: alert.id })}
                                                        checked={isSelected}
                                                        onChange={() => toggleAlertSelection(rowKey)}
                                                        className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                                                    />
                                                </td>
                                            )}
                                            {compact ? (
                                                <td>{renderCompactAlert(alert)}</td>
                                            ) : (
                                                <>
                                                    {visibleAlertColumns.map((columnId) => renderAlertCell(alert, columnId))}
                                                    {showAlertActions && renderAlertActionsCell(alert)}
                                                </>
                                            )}
                                        </tr>
                                    );
                                })
                            )}
                            {loadingMore && alertTableRowCount > 0 && (
                                <TableLoadingRow colSpan={alertTableColSpan} label={t('pages.alerts.loadingMore')} />
                            )}
                        </tbody>
                    </table>
                </HorizontalScrollArea>
            </div>

            {/* Alert Details Modal */}
            <Modal
                isOpen={(!!alertIdParam || !!selectedAlert) && !pendingDecisionAlert}
                onClose={closeAlertDetails}
                title={alertIdParam ? t('pages.alerts.alertDetailsId', { id: alertIdParam }) : t('pages.alerts.alertDetails')}
                maxWidth="max-w-6xl"
                navigation={alertDetailsNavigation}
            >
                {alertDetailError ? (
                    <div className="space-y-4" role="alert">
                        <p>{t(`pages.alerts.deepLink.${alertDetailError}`)}</p>
                        {alertDetailError === 'instance' ? (
                            <label className="block">
                                {t('tableColumns.instance')}
                                <select
                                    className="ml-2 rounded border p-2 dark:bg-gray-800"
                                    defaultValue=""
                                    onChange={(event) => {
                                        const params = new URLSearchParams(searchParams);
                                        setAlertInstance(params, event.target.value, listInstanceParam || 'all');
                                        setSearchParams(params, { replace: true, state: location.state });
                                    }}
                                >
                                    <option value="" disabled>{t('pages.alerts.deepLink.selectInstance')}</option>
                                    {instances.map((instance) => <option key={instance.id} value={instance.id}>{instance.name}</option>)}
                                </select>
                            </label>
                        ) : alertDetailError === 'failed' && (
                            <button className="rounded bg-primary-600 px-4 py-2 text-white" onClick={() => setAlertDetailRetry((value) => value + 1)}>
                                {t('pages.alerts.deepLink.retry')}
                            </button>
                        )}
                    </div>
                ) : !selectedAlert && <p role="status">{t('app.loading')}</p>}
                {selectedAlert && (
                    <div className="space-y-6">
                        <p className="text-sm text-gray-500 dark:text-gray-400 -mt-2 mb-4">
                            {t('pages.alerts.capturedAt', { time: formatDateTime(selectedAlert.created_at) })}
                        </p>
                        {((canManageEnforcement && getAlertDecisionIp(selectedAlert)) || selectedAlertLinks.length > 0) && (
                            <div className="flex flex-wrap items-center gap-2">
                                {canManageEnforcement && getAlertDecisionIp(selectedAlert) && (
                                    <button
                                        onClick={() => openAlertDecision(selectedAlert)}
                                        className="inline-flex items-center gap-2 rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700"
                                    >
                                        <Gavel size={16} aria-hidden="true" />
                                        {t('pages.decisions.addDecision')}
                                    </button>
                                )}
                                <ExternalLinksMenu links={selectedAlertLinks} variant="button" />
                            </div>
                        )}

                        {/* Summary Cards */}
                        <div className={`grid grid-cols-1 ${alertSummaryGridColumns} gap-4`}>
                            {multipleInstances && (
                                <div className={ALERT_DETAIL_CARD_CLASS_NAME}>
                                    <h4 className={ALERT_DETAIL_LABEL_CLASS_NAME}>
                                        {t('tableColumns.instance', { defaultValue: 'Instance' })}
                                    </h4>
                                    <div
                                        className={`${ALERT_DETAIL_PRIMARY_CLASS_NAME} truncate`}
                                        title={selectedAlert.instance_name || selectedAlert.instance_id || '-'}
                                    >
                                        {selectedAlert.instance_name || selectedAlert.instance_id || '-'}
                                    </div>
                                </div>
                            )}
                            {isAlertColumnVisible('machine') && (
                                <div className={ALERT_DETAIL_CARD_CLASS_NAME}>
                                    <h4 className={ALERT_DETAIL_LABEL_CLASS_NAME}>{t('tableColumns.machine')}</h4>
                                    <div
                                        className={`${ALERT_DETAIL_PRIMARY_CLASS_NAME} truncate`}
                                        title={resolveMachineName(selectedAlert) || '-'}
                                    >
                                        {resolveMachineName(selectedAlert) || "-"}
                                    </div>
                                </div>
                            )}
                            <div className={ALERT_DETAIL_CARD_CLASS_NAME}>
                                <h4 className={ALERT_DETAIL_LABEL_CLASS_NAME}>{t('tableColumns.scenario')}</h4>
                                <div className="min-w-0 overflow-hidden">
                                    <ScenarioName
                                        name={selectedAlert.scenario}
                                        reason={selectedAlert.reason}
                                        showLink={true}
                                        showReason={true}
                                        simulated={simulationsEnabled && selectedAlertIsSimulated}
                                        size="lg"
                                    />
                                </div>
                            </div>
                            <div className={ALERT_DETAIL_CARD_CLASS_NAME}>
                                <h4 className={ALERT_DETAIL_LABEL_CLASS_NAME}>{t('pages.alerts.location')}</h4>
                                <div className={`${ALERT_DETAIL_PRIMARY_CLASS_NAME} flex items-center gap-2`}>
                                    {selectedAlert.source?.cn && (
                                        <CountryFlag code={selectedAlert.source.cn} />
                                    )}
                                    <span
                                        className="truncate"
                                        title={getCountryName(selectedAlert.source?.cn, language) || '-'}
                                    >
                                        {getCountryName(selectedAlert.source?.cn, language) || "-"}
                                    </span>
                                </div>
                                {selectedAlert.source?.latitude && selectedAlert.source?.longitude && (
                                    <div className={`${ALERT_DETAIL_SECONDARY_CLASS_NAME} font-mono mt-1 overflow-hidden`}>
                                        <a
                                            href={`https://www.google.com/maps?q=${encodeURIComponent(String(selectedAlert.source.latitude))},${encodeURIComponent(String(selectedAlert.source.longitude))}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="flex min-w-0 max-w-full items-center gap-1 hover:text-primary-600 dark:hover:text-primary-400 transition-colors"
                                            title={t('pages.alerts.viewOnGoogleMaps')}
                                        >
                                            <span className="truncate">
                                                {t('pages.alerts.coordinates', { latitude: selectedAlert.source.latitude, longitude: selectedAlert.source.longitude })}
                                            </span>
                                            <ExternalLink size={10} className="shrink-0" />
                                        </a>
                                    </div>
                                )}
                            </div>
                            <div className={ALERT_DETAIL_CARD_CLASS_NAME}>
                                <h4 className={ALERT_DETAIL_LABEL_CLASS_NAME}>{t('tableColumns.source')}</h4>
                                <div className="flex min-w-0 items-center gap-2">
                                    {selectedAlertSourceValue ? (
                                        <a
                                            href={`https://app.crowdsec.net/cti/${encodeURIComponent(String(selectedAlertSourceValue))}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className={`${ALERT_DETAIL_PRIMARY_CLASS_NAME} flex max-w-full items-center gap-1 overflow-hidden font-mono hover:text-primary-600 dark:hover:text-primary-400 transition-colors`}
                                            title={t('pages.alerts.viewOnCti')}
                                        >
                                            <span className="truncate" title={String(selectedAlertSourceValue)}>
                                                {selectedAlertSourceValue}
                                            </span>
                                            <ExternalLink size={14} className="shrink-0" />
                                        </a>
                                    ) : selectedAlertAggregateSourceCount !== null ? (
                                        <span
                                            className={`${ALERT_DETAIL_PRIMARY_CLASS_NAME} truncate`}
                                            title={t('pages.alerts.aggregateSourceTitle', { count: selectedAlertAggregateSourceCount })}
                                        >
                                            {t('pages.alerts.aggregateSource', { count: selectedAlertAggregateSourceCount })}
                                        </span>
                                    ) : (
                                        <span className={`${ALERT_DETAIL_PRIMARY_CLASS_NAME} font-mono`}>-</span>
                                    )}
                                </div>
                                {selectedAlert.source?.range && selectedAlert.source.range !== selectedAlertSourceValue && !isUnspecifiedSourceAddress(selectedAlert.source.range) && (
                                    <div
                                        className={`${ALERT_DETAIL_SECONDARY_CLASS_NAME} font-mono mt-1 truncate`}
                                        title={t('pages.alerts.range', { range: selectedAlert.source.range })}
                                    >
                                        {t('pages.alerts.range', { range: selectedAlert.source.range })}
                                    </div>
                                )}
                                <div className={`${ALERT_DETAIL_SECONDARY_CLASS_NAME} mt-1 overflow-hidden`}>
                                    {selectedAlert.source?.as_number && (
                                        <a
                                            href={`https://bgp.he.net/AS${encodeURIComponent(selectedAlert.source.as_number)}`}
                                            target="_blank"
                                            rel="noopener noreferrer"
                                            className="flex min-w-0 max-w-full items-center gap-1 hover:text-primary-600 dark:hover:text-primary-400 transition-colors"
                                            title={t('pages.alerts.viewAsInfo')}
                                        >
                                            <span
                                                className="truncate"
                                                title={`${selectedAlert.source?.as_name || ''} (AS${selectedAlert.source.as_number})`.trim()}
                                            >
                                                {selectedAlert.source?.as_name} (AS{selectedAlert.source.as_number})
                                            </span>
                                            <ExternalLink size={12} className="shrink-0" />
                                        </a>
                                    )}
                                    {!selectedAlert.source?.as_number && selectedAlert.source?.as_name && (
                                        <span className="block truncate" title={selectedAlert.source.as_name}>
                                            {selectedAlert.source.as_name}
                                        </span>
                                    )}
                                </div>
                                {selectedAlertAllowlistReasons.length > 0 && (
                                    <div className="mt-2 flex min-w-0 flex-col items-start gap-1">
                                        <Badge variant="info">{t('pages.alerts.allowlisted')}</Badge>
                                        {selectedAlertAllowlistReasons.filter(Boolean).map((reason) => (
                                            <span key={reason} className={`${ALERT_DETAIL_SECONDARY_CLASS_NAME} block max-w-full truncate`} title={reason}>
                                                {reason}
                                            </span>
                                        ))}
                                    </div>
                                )}
                            </div>
                            <div className={ALERT_DETAIL_CARD_CLASS_NAME}>
                                <h4 className={ALERT_DETAIL_LABEL_CLASS_NAME}>{t('tableColumns.target')}</h4>
                                <TargetDisplay
                                    target={selectedAlert.target}
                                    targetCount={selectedAlert.target_count}
                                    className={ALERT_DETAIL_PRIMARY_CLASS_NAME}
                                />
                            </div>
                        </div>

                        {/* Message */}
                        {(selectedAlert.message || selectedAlertIsAppSec) && (
                            <div className={`rounded-lg border p-4 ${selectedAlertIsAppSec
                                ? 'border-red-200 bg-red-50 dark:border-red-900/50 dark:bg-red-900/10'
                                : 'border-blue-100 bg-blue-50 dark:border-blue-900/30 dark:bg-blue-900/10'
                            }`}>
                                <div className="flex items-start gap-2">
                                    {selectedAlertIsAppSec ? (
                                        <Badge variant="danger" className="mt-0.5 shrink-0 gap-1">
                                            <Shield size={12} />
                                            AppSec / WAF
                                        </Badge>
                                    ) : (
                                        <Info size={18} className="text-blue-600 dark:text-blue-400 flex-shrink-0 mt-0.5" />
                                    )}
                                    {selectedAlert.message && (
                                        <div className="text-sm text-gray-900 dark:text-gray-100">
                                            {selectedAlert.message}
                                        </div>
                                    )}
                                </div>
                            </div>
                        )}

                        {/* Decisions */}
                        {(modalDecisionsLoading || modalDecisionsTotal > 0) && (
                            <div>
                                <div className="flex items-center justify-between gap-3 mb-3">
                                    <h4 className="text-lg font-semibold text-gray-900 dark:text-white">{t('pages.alerts.decisionsTaken')}</h4>
                                    {(modalDecisionsLoading || modalDecisions.length < modalDecisionsTotal) && (
                                        <span className="text-xs text-gray-500 dark:text-gray-400">
                                            {t('common.showingOf', { count: modalDecisions.length, total: modalDecisionsTotal })}
                                        </span>
                                    )}
                                </div>
                                <div
                                    ref={decisionContainerRef}
                                    className="max-h-[45vh] overflow-auto rounded-lg border border-gray-200 dark:border-gray-700"
                                >
                                    <table className="min-w-full divide-y divide-gray-200 dark:divide-gray-700">
                                        <thead className="bg-gray-50 dark:bg-gray-900">
                                            <tr>
                                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">{t('tableColumns.id')}</th>
                                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">{t('tableColumns.type')}</th>
                                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">{t('tableColumns.value')}</th>
                                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">{t('tableColumns.expiration')}</th>
                                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">{t('tableColumns.origin')}</th>
                                                <th className="px-4 py-2 text-left text-xs font-medium text-gray-500 uppercase">{t('tableColumns.view')}</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-gray-200 dark:divide-gray-700 bg-white dark:bg-gray-800">
                                            {modalDecisionsLoading && modalDecisions.length === 0 ? (
                                                <tr>
                                                    <td colSpan={6} className="px-4 py-4 text-sm text-center text-gray-500">
                                                        {t('pages.decisions.loading')}
                                                    </td>
                                                </tr>
                                            ) : modalDecisions.map((decision, idx) => {
                                                const expirationState = getDecisionExpirationState(decision, nowMs);
                                                const isActive = !expirationState.isExpired;
                                                return (
                                                    <tr
                                                        key={`${decision.instance_id || selectedAlert.instance_id || 'default'}-${decision.id}-${decision.detail.duration ?? idx}`}
                                                        ref={idx === modalDecisions.length - 1 ? lastModalDecisionElementRef : null}
                                                    >
                                                        <td className="px-4 py-2 text-sm text-gray-500 dark:text-gray-400">#{decision.id}</td>
                                                        <td className="px-4 py-2 text-sm"><Badge variant="danger">{decision.detail.type || decision.detail.action || "ban"}</Badge></td>
                                                        <td className="px-4 py-2 text-sm font-mono">{decision.value}</td>
                                                        <td className="px-4 py-2 text-sm">
                                                            {expirationState.label}
                                                            {!isActive && <span className="ml-2 text-xs text-red-500 dark:text-red-400">{t('pages.decisions.expired')}</span>}
                                                        </td>
                                                        <td className="px-4 py-2 text-sm">{decision.detail.origin || "-"}</td>
                                                        <td className="px-4 py-2 text-sm">
                                                            {isActive ? (
                                                                <Link
                                                                    replace={alertDetailsHistory.isActive || undefined}
                                                                    to={buildDecisionListHref(selectedAlert.id, {
                                                                        instanceId: selectedAlert.instance_id,
                                                                        listInstance: listInstanceParam,
                                                                        simulation: simulationsEnabled
                                                                            ? (isSimulatedDecision(decision) ? 'simulated' : 'live')
                                                                            : undefined,
                                                                    })}
                                                                    className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300 hover:bg-primary-100 dark:hover:bg-primary-900/30 transition-colors border border-primary-200 dark:border-primary-800"
                                                                    title={t('pages.alerts.viewActiveDecision')}
                                                                >
                                                                    <Shield size={14} className="fill-current" />
                                                                    <span className="text-xs font-semibold">{t('common.active')}</span>
                                                                    <ExternalLink size={12} className="ml-0.5" />
                                                                </Link>
                                                            ) : (
                                                                <Link
                                                                    replace={alertDetailsHistory.isActive || undefined}
                                                                    to={buildDecisionListHref(selectedAlert.id, {
                                                                        instanceId: selectedAlert.instance_id,
                                                                        listInstance: listInstanceParam,
                                                                        includeExpired: true,
                                                                        simulation: simulationsEnabled
                                                                            ? (isSimulatedDecision(decision) ? 'simulated' : 'live')
                                                                            : undefined,
                                                                    })}
                                                                    className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-gray-100 dark:bg-gray-800 text-gray-500 dark:text-gray-400 border border-gray-200 dark:border-gray-700 hover:bg-gray-200 dark:hover:bg-gray-700 transition-colors"
                                                                    title={t('pages.alerts.viewExpiredDecision')}
                                                                >
                                                                    <Shield size={14} className="opacity-50" />
                                                                    <span className="text-xs font-medium">{t('common.inactive')}</span>
                                                                </Link>
                                                            )}
                                                        </td>
                                                    </tr>
                                                );
                                            })}
                                            {modalDecisionsLoadingMore && (
                                                <TableLoadingRow colSpan={6} label={t('pages.decisions.loadingMore')} />
                                            )}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                        )}

                        {/* Alert Context */}
                        {selectedAlertContext.length > 0 && (
                            <div>
                                <div className="mb-3 flex items-center justify-between gap-3">
                                    <h4 className="text-lg font-semibold text-gray-900 dark:text-white">
                                        {t('pages.alerts.contextSummary')}
                                    </h4>
                                    {fieldOrderButton}
                                </div>
                                <ContextSummary key={alertKey(selectedAlert)} entries={selectedAlertContext} />
                            </div>
                        )}

                        {/* Events Breakdown */}
                        <div className="relative">
                            <Collapsible
                                trigger={
                                    <h4 className="text-lg font-semibold text-gray-900 dark:text-white">
                                        {t('pages.alerts.eventsTitle', { count: selectedAlertEvents.length })}
                                    </h4>
                                }
                                defaultOpen={false}
                                mountOnOpen
                                triggerClassName={selectedAlertHasMetadata ? "pe-10" : undefined}
                            >
                                <div className="mt-3">
                                    <div className="space-y-2">
                                        {(showAllEvents
                                            ? selectedAlertEvents
                                            : selectedAlertEvents.slice(0, 10)
                                        )?.map((event, idx) => (
                                            <EventCard
                                                key={idx}
                                                event={event}
                                                index={idx}
                                                fieldRanks={metadataFieldRanks}
                                            />
                                        ))}
                                    </div>
                                    {!showAllEvents && selectedAlertEvents.length > 10 && (
                                        <button
                                            onClick={() => setShowAllEvents(true)}
                                            className="mt-3 w-full py-2 text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 bg-gray-50 dark:bg-gray-900/30 rounded border border-gray-200 dark:border-gray-700 hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors cursor-pointer"
                                        >
                                            {t('pages.alerts.showAllEvents', { total: selectedAlertEvents.length, remaining: selectedAlertEvents.length - 10 })}
                                        </button>
                                    )}
                                </div>
                            </Collapsible>
                            {selectedAlertHasMetadata && (
                                <div className="absolute end-0 top-0">{fieldOrderButton}</div>
                            )}
                        </div>

                    </div>
                )}
            </Modal>

            {pendingDecisionAlert && (
                <AddDecisionModal
                    initialDecision={{
                        ip: getAlertDecisionIp(pendingDecisionAlert) || '',
                        duration: defaultDecisionDuration,
                        reason: pendingDecisionAlert.scenario?.trim() || 'manual',
                    }}
                    defaultDuration={defaultDecisionDuration}
                    instances={instances}
                    multipleInstances={multipleInstances}
                    currentInstanceId={pendingDecisionAlert.instance_id}
                    currentInstanceName={pendingDecisionAlert.instance_name || instanceNames[pendingDecisionAlert.instance_id || '']}
                    defaultAllInstances={false}
                    onClose={closeAlertDecision}
                    onDecisionAdded={refreshAfterDecision}
                />
            )}

            {/* Delete Confirmation Modal */}
            <Modal
                isOpen={!!pendingDeleteAction}
                onClose={() => {
                    if (!deleteInProgress) {
                        cancelPendingDelete();
                    }
                }}
                title={deleteActionTitle}
                maxWidth="max-w-sm"
                showCloseButton={false}
            >
                <p className="text-gray-600 dark:text-gray-300 mb-6">
                    {pendingSingleAlertId ? (
                        <>
                            {t('pages.alerts.deleteAlertConfirmPrefix')} <span className="font-mono text-sm font-bold">#{pendingSingleAlertId}</span>? {t('pages.alerts.deleteAlertConfirmSuffix')}
                        </>
                    ) : pendingIp ? (
                        <>
                            {t('common.deleteIpConfirmPrefix')} <span className="font-mono text-sm font-bold">{pendingIp}</span>? {t('common.actionCannotBeUndone')}
                        </>
                    ) : pendingSession ? (
                        <>{t('pages.alerts.deleteSessionConfirm', {
                            count: pendingSession.alert_count,
                            ip: getAlertSourceValue(pendingSession.latest.source) ?? pendingSession.latest.id,
                        })}</>
                    ) : (
                        <>{t('pages.alerts.deleteSelectedConfirm', { count: selectedAlertCount })}</>
                    )}
                </p>
                {pendingDeleteErrorInfo && (
                    <div className="mb-6">
                        <ErrorBanner errorInfo={pendingDeleteErrorInfo} />
                    </div>
                )}
                <div className="flex justify-end gap-3">
                    <button
                        onClick={cancelPendingDelete}
                        disabled={deleteInProgress}
                        className="px-4 py-2 text-sm font-medium text-gray-700 bg-white dark:bg-gray-700 dark:text-gray-200 border border-gray-300 dark:border-gray-600 rounded-md hover:bg-gray-50 dark:hover:bg-gray-600 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        onClick={confirmDelete}
                        disabled={deleteInProgress}
                        className="px-4 py-2 text-sm font-medium text-white bg-red-600 border border-transparent rounded-md hover:bg-red-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-red-500 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                        {deleteInProgress
                            ? t('common.deleting')
                            : retryCleanupInstances.length > 0
                                ? 'Retry failed instances'
                                : t('common.delete')}
                    </button>
                </div>
            </Modal>
            <SearchSyntaxModal
                help={searchHelp}
                searchFeatures={searchValidationFeatures}
                isOpen={showSearchSyntaxModal}
                onClose={() => setShowSearchSyntaxModal(false)}
                onSelectExample={applySearchExample}
                onInsertSnippet={insertSearchSnippet}
            />
            <TableColumnsModal
                isOpen={showColumnsModal}
                table="alerts"
                columnPreferences={tableColumnPreferences.alerts}
                onClose={() => setShowColumnsModal(false)}
                hasCustomWidths={alertColumnWidths.hasCustomWidths}
                onResetWidths={alertColumnWidths.resetWidths}
                onSave={saveAlertColumns}
            />
            <MetadataFieldOrderModal
                isOpen={showFieldOrderModal && !!selectedAlert}
                metaLists={() => [selectedAlertMeta, ...selectedAlertEvents.map((event) => event.meta)]}
                onClose={() => setShowFieldOrderModal(false)}
            />
        </div >
    );
}
