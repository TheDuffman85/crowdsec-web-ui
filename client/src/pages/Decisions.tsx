import { useEffect, useLayoutEffect, useState, useRef, useCallback, useMemo, type ReactNode } from "react";
import { useSearchParams } from "react-router-dom";
import { deleteDecision, bulkDeleteDecisions, cleanupByIp, fetchConfig, fetchDecisionsPaginated } from "../lib/api";
import { setAlertInstance } from "../lib/alertLocation";
import { isSimulatedDecision, parseSimulationFilter } from "../lib/simulation";
import { AlertLink } from "../components/AlertLink";
import { InspectorLink } from "../components/InspectorLink";
import { useRefresh } from "../contexts/useRefresh";
import { Badge } from "../components/ui/Badge";
import { Modal } from "../components/ui/Modal";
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
import { QuickFilterDisabledNotice, QuickFilters, type QuickFilterDefinition, type QuickFilterSectionId } from "../components/QuickFilters";
import { CountryFlag } from "../components/CountryFlag";
import { ScenarioName } from "../components/ScenarioName";
import { CompactScenarioLinks } from "../components/CompactScenarioLinks";
import { TimeDisplay } from "../components/TimeDisplay";
import { TargetDisplay } from "../components/TargetDisplay";
import { ExternalLinksMenu } from "../components/ExternalLinksMenu";
import { decisionExternalLinkRecord, resolveExternalLinks, useExternalLinks } from "../lib/externalLinks";
import { HorizontalScrollArea } from "../components/ui/HorizontalScrollArea";
import { ResizableColumnHeader, TableColumnGroup } from "../components/ui/ResizableColumnHeader";
import { TableErrorRow } from "../components/ui/TableErrorRow";
import { useTableColumnWidths, type TableLayoutColumn } from "../lib/useTableColumnWidths";
import { getCountryCodesMatchingName, getCountryName } from "../lib/utils";
import { getDecisionExpirationState } from "../lib/decisionExpiration";
import { DECISION_EXPIRY_WINDOWS, getDecisionExpiryWindow, type DecisionExpiryWindow } from "../../../shared/duration";
import { DEFAULT_MANUAL_DECISION_DURATION, TABLE_COLUMN_DEFINITIONS, formatAlertMessage } from "../../../shared/contracts";
import {
    loadStoredTableColumnOrders,
    loadStoredTableColumnPreferences,
    saveStoredTableColumnPreferences,
    RESULT_TABLE_CLASS_NAME,
    STICKY_ACTIONS_CELL_CLASS_NAME,
    STICKY_ACTIONS_EXPIRED_CELL_CLASS_NAME,
    STICKY_ACTIONS_HEADER_CLASS_NAME,
} from "../lib/tableColumns";
import {
    DECISION_QUICK_FILTER_FIELDS,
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
import {
    compileDecisionSearch,
    getSearchDateRange,
    getSearchHelpDefinition,
    getSearchFacetSelection,
    replaceSearchDateRange,
    replaceSearchFacetSelection,
    serializeSearchNode,
    type SearchFacetSelection,
    type SearchDateRange,
    type SearchParseError,
} from "../../../shared/search";
import { Trash2, Gavel, X, ShieldBan, AlertCircle, Clock, Columns3, Copy, History, Loader2 } from "lucide-react";
import type { ApiPermissionError, BulkDeleteResult, DecisionListItem, FacetField, InstanceEntityRef, InstanceOperationResult, InstanceSummary, TableColumnId, TableColumnPreferences } from '../types';
import { useI18n, type I18nContextValue } from "../lib/i18n";
import { getBrowserTimeZone, useDateTime } from "../lib/dateTime";
import { getLookbackHours } from "../lib/instanceScope";

type DecisionDeleteAction =
    // ownerInstanceId is the instance the decision reported itself, unset for responses without one.
    | { kind: "single"; ref: InstanceEntityRef; ownerInstanceId?: string }
    | { kind: "selected"; refs: InstanceEntityRef[] }
    | { kind: "ip"; ip: string };

const MAX_GAP_READS = 5;
const REFILL_INTERVAL_MS = 10_000;

function decisionKey(decision: Pick<DecisionListItem, 'id' | 'instance_id'>): string {
    return `${decision.instance_id || 'default'}\u0000${String(decision.id)}`;
}

function decisionRef(decision: Pick<DecisionListItem, 'id' | 'instance_id'>): InstanceEntityRef {
    return { instance_id: decision.instance_id || 'default', id: String(decision.id) };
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

function isDecisionExpired(decision: DecisionListItem, nowMs: number): boolean {
    return getDecisionExpirationState(decision, nowMs).isExpired;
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

export function Decisions() {
    const { language, t } = useI18n();
    const { formatDateTime, timeZone } = useDateTime();
    const { refreshSignal } = useRefresh();
    const [facetRefreshKey, setFacetRefreshKey] = useState(refreshSignal);
    const [searchParams, setSearchParams] = useSearchParams();
    const [quickFiltersOpen, setQuickFiltersOpen] = useState(false);
    const [persistedQuickFilters, setPersistedQuickFilters] = useState<StoredQuickFilters>(
        () => loadStoredQuickFilters(),
    );
    const persistedQuickFiltersRef = useRef(persistedQuickFilters);
    const [initialQueryParam] = useState(() => mergeStoredQuickFiltersIntoQuery(
        'decisions',
        searchParams.get("q") ?? "",
        persistedQuickFilters,
    ));
    const [decisions, setDecisions] = useState<DecisionListItem[]>([]);
    const [lookbackHours, setLookbackHours] = useState(168);
    const [simulationsEnabled, setSimulationsEnabled] = useState(false);
    const [canManageEnforcement, setCanManageEnforcement] = useState(false);
    // Operators may delete single decisions without the rest of the enforcement actions.
    const [canDeleteDecision, setCanDeleteDecision] = useState(false);
    const [multipleInstances, setMultipleInstances] = useState(false);
    const [instanceNames, setInstanceNames] = useState<Record<string, string>>({});
    const [instances, setInstances] = useState<InstanceSummary[]>([]);
    const [defaultDecisionDuration, setDefaultDecisionDuration] = useState(DEFAULT_MANUAL_DECISION_DURATION);
    const [tableColumnPreferences, setTableColumnPreferences] = useState<TableColumnPreferences>(() => loadStoredTableColumnPreferences());
    const { phone, compact, setCompact } = useCompactTable('decisions');
    const [showColumnsModal, setShowColumnsModal] = useState(false);
    const [searchDraft, setSearchDraft] = useState(initialQueryParam);
    const [debouncedSearchDraft, setDebouncedSearchDraft] = useState(initialQueryParam);
    const [nowMs, setNowMs] = useState(() => Date.now());
    const [showSearchSyntaxModal, setShowSearchSyntaxModal] = useState(false);
    const [initialLoading, setInitialLoading] = useState(true);
    const [hasLoadedDecisions, setHasLoadedDecisions] = useState(false);
    const [backgroundLoading, setBackgroundLoading] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    const [showAddModal, setShowAddModal] = useState(false);
    const [currentPage, setCurrentPage] = useState(1);
    const [totalPages, setTotalPages] = useState(1);
    const [totalDecisions, setTotalDecisions] = useState(0);
    const [totalUnfilteredDecisions, setTotalUnfilteredDecisions] = useState(0);
    const [selectableDecisionIds, setSelectableDecisionIds] = useState<string[]>([]);
    const [pendingDeleteAction, setPendingDeleteAction] = useState<DecisionDeleteAction | null>(null);
    const [selectedDecisionIds, setSelectedDecisionIds] = useState<string[]>([]);
    const [deleteInProgress, setDeleteInProgress] = useState(false);
    const [errorInfo, setErrorInfo] = useState<ErrorInfo | null>(null);
    const [pendingDeleteErrorInfo, setPendingDeleteErrorInfo] = useState<ErrorInfo | null>(null);
    const [retryCleanupInstances, setRetryCleanupInstances] = useState<InstanceOperationResult[]>([]);
    const alertIdFilter = searchParams.get("alert_id");
    // Limits an alert filter to the alert's own instance without changing the page's instance scope.
    const alertInstanceFilter = alertIdFilter ? searchParams.get("alert_instance") : null;
    const queryParam = searchParams.get("q");
    useRecentFilter(queryParam ?? '', 'decisions', quickFiltersOpen);
    const dateStartParam = searchParams.get("dateStart") ?? "";
    const dateEndParam = searchParams.get("dateEnd") ?? "";
    const expiresWithin = getDecisionExpiryWindow(searchParams.get('expires_within'));
    const includeExpiredParam = !expiresWithin && searchParams.get("include_expired") === "true";
    const simulationFilter = simulationsEnabled ? parseSimulationFilter(searchParams.get("simulation")) : 'all';
    // Default: hide duplicates unless explicitly set to false OR viewing a specific alert's decisions
    const showDuplicates = searchParams.get("hide_duplicates") === "false" || !!alertIdFilter;

    const PAGE_SIZE = 50;
    const hasMoreDecisions = currentPage < totalPages;
    // Intersection Observer for infinite scroll
    const observer = useRef<IntersectionObserver | null>(null);
    const selectAllDecisionsRef = useRef<HTMLInputElement | null>(null);
    const currentPageRef = useRef(1);
    const inFlightLoadKeysRef = useRef(new Map<string, number>());
    const loadRequestSequenceRef = useRef(0);
    const lastCompletedLoadRef = useRef<{ key: string; completedAt: number } | null>(null);
    const loadedDecisionsRef = useRef<DecisionListItem[]>([]);
    const lastRefillRef = useRef(0);
    const loadDecisionsRef = useRef<(options?: {
        isBackground?: boolean;
        page?: number;
        append?: boolean;
        preserveLoadedPages?: boolean;
        refreshConfig?: boolean;
        forceRefresh?: boolean;
        automatic?: boolean;
    }) => Promise<void>>(async () => {});
    const lastRefreshSignalRef = useRef(refreshSignal);
    const configRef = useRef<{
        lookbackHours: number;
        simulationsEnabled: boolean;
        canManageEnforcement: boolean;
        canDeleteDecision: boolean;
        multipleInstances: boolean;
        instanceNames: Record<string, string>;
        instances: InstanceSummary[];
        defaultDecisionDuration: string;
    } | null>(null);
    const hasLoadedDecisionsRef = useRef(false);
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
        () => compileDecisionSearch(debouncedSearchDraft, searchValidationFeatures, searchDateOptions),
        [debouncedSearchDraft, searchDateOptions, searchValidationFeatures],
    );
    const appliedQuery = compiledSearch.ok
        ? debouncedSearchDraft.trim()
        : queryParam?.trim() ?? "";
    const queryError: SearchParseError | null = compiledSearch.ok ? null : compiledSearch.error;
    const quickFilterCompatibility = compiledSearch.ok
        ? getQuickFilterCompatibility(compiledSearch.ast, DECISION_QUICK_FILTER_FIELDS)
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
        () => getSearchHelpDefinition('decisions', searchValidationFeatures, { decisions }),
        [decisions, searchValidationFeatures],
    );
    const combinedScope = (searchParams.get('instance') || 'all') === 'all' && multipleInstances;
    const visibleDecisionColumns = useMemo(() => {
        const configured = tableColumnPreferences.decisions;
        return combinedScope && !configured.includes('instance')
            ? ['instance' as TableColumnId, ...configured]
            : configured;
    }, [combinedScope, tableColumnPreferences.decisions]);
    const decisionColumnDefinitionById = useMemo(
        () => new Map<TableColumnId, (typeof TABLE_COLUMN_DEFINITIONS.decisions)[number]>(
            TABLE_COLUMN_DEFINITIONS.decisions.map((column) => [column.id, column]),
        ),
        [],
    );
    const visibleDecisionColumnCount = visibleDecisionColumns.length;
    const externalLinks = useExternalLinks('decisions');
    const hasExternalLinks = externalLinks.length > 0;
    // External links are offered to every role, so the actions column also shows for viewers when there are any.
    const showDecisionActions = !compact && (canDeleteDecision || hasExternalLinks);
    const decisionTableColSpan = compact
        ? 1 + Number(canManageEnforcement)
        : visibleDecisionColumnCount + Number(canManageEnforcement) + Number(showDecisionActions);
    const decisionLinksFor = (decision: DecisionListItem) => (
        hasExternalLinks ? resolveExternalLinks(externalLinks, 'decisions', decisionExternalLinkRecord(decision)) : []
    );
    // The compact view fills its two lines from the selected columns and lists the rest below them.
    const compactDecisionSlots = useMemo(() => {
        const visible = new Set(visibleDecisionColumns);
        return {
            start: (['source', 'scenario'] as TableColumnId[]).filter((columnId) => visible.has(columnId)),
            end: (['expiration', 'action'] as TableColumnId[]).filter((columnId) => visible.has(columnId)),
        };
    }, [visibleDecisionColumns]);
    const compactDecisionHeader = [compactDecisionSlots.start[0], compactDecisionSlots.end[0]]
        .map((columnId) => (columnId ? t(`tableColumns.${columnId}`) : ''));
    const buildAlertHref = (decision: DecisionListItem) => {
        const params = new URLSearchParams({ id: String(decision.detail.alert_id) });
        setAlertInstance(params, decision.instance_id || 'default', searchParams.get('instance'));
        return `/alerts?${params.toString()}`;
    };
    const renderAlertLink = (decision: DecisionListItem) => (
        <AlertLink to={buildAlertHref(decision)} alertId={String(decision.detail.alert_id)} />
    );
    const renderCompactDecision = (decision: DecisionListItem, isExpired: boolean, decisionDuration: string) => {
        const country = decision.detail.country && decision.detail.country !== 'Unknown' ? decision.detail.country : undefined;
        const showSource = compactDecisionSlots.start.includes('source');
        const renderSlot = (columnId: TableColumnId | undefined) => {
            switch (columnId) {
                case 'source':
                    return (
                        <>
                            {country && visibleDecisionColumns.includes('country') && (
                                <span title={getCountryName(country, language) || country}><CountryFlag code={country} /></span>
                            )}
                            <span className="wrap-anywhere font-mono font-semibold"><InspectorLink value={decision.value} instance={searchParams.get('instance')} /></span>
                        </>
                    );
                case 'scenario':
                    return (
                        <>
                            <span className="truncate" title={decision.detail.reason}>{decision.detail.reason?.split('/').pop() || '—'}</span>
                            <CompactScenarioLinks scenarios={[decision.detail.reason ?? '']} linkRecord={decisionExternalLinkRecord(decision)} />
                        </>
                    );
                case 'expiration':
                    return isExpired ? t('pages.decisions.expired') : decisionDuration;
                case 'action':
                    return <Badge variant="danger">{decision.detail.action || 'ban'}</Badge>;
                default:
                    return undefined;
            }
        };

        const details: CompactRowDetail[] = [];
        let alertLink: ReactNode;
        for (const columnId of visibleDecisionColumns) {
            const label = t(`tableColumns.${columnId}`);
            switch (columnId) {
                case 'instance':
                    details.push({ id: columnId, srLabel: label, content: <Badge variant="secondary">{decision.instance_name || decision.instance_id || 'default'}</Badge> });
                    break;
                case 'id':
                    details.push({ id: columnId, srLabel: label, content: <span className="font-mono">#{decision.id}</span> });
                    break;
                case 'time':
                    details.push({ id: columnId, srLabel: label, content: formatDateTime(decision.created_at) });
                    break;
                case 'message': {
                    const message = formatAlertMessage(decision.message);
                    if (message) details.push({ id: columnId, label, content: <span title={message}>{message}</span> });
                    break;
                }
                case 'kind':
                    if (decision.kind) details.push({ id: columnId, label, content: decision.kind });
                    break;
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
                    if (decision.detail.region) details.push({ id: columnId, label, content: decision.detail.region });
                    break;
                case 'city':
                    if (decision.detail.city) details.push({ id: columnId, label, content: decision.detail.city });
                    break;
                case 'as':
                    if (decision.detail.as && decision.detail.as !== 'Unknown') details.push({ id: columnId, label, content: <span title={decision.detail.as}>{decision.detail.as}</span> });
                    break;
                case 'target':
                    if (decision.detail.target) {
                        details.push({ id: columnId, label, content: <TargetDisplay target={decision.detail.target} targetCount={decision.detail.target_count} /> });
                    }
                    break;
                case 'machine':
                    if (decision.machine) details.push({ id: columnId, label, content: decision.machine });
                    break;
                case 'origin':
                    if (decision.detail.origin) details.push({ id: columnId, label, content: decision.detail.origin });
                    break;
                case 'alert':
                    if (decision.detail.alert_id) alertLink = renderAlertLink(decision);
                    break;
                default:
                    break;
            }
        }
        if (simulationsEnabled && isSimulatedDecision(decision)) {
            details.push({ id: 'simulation', content: <Badge variant="warning">{t('pages.dashboard.simulation')}</Badge> });
        }
        const compactLinks = decisionLinksFor(decision);
        const showCompactDelete = canDeleteDecision && !canManageEnforcement;

        return (
            <CompactRow
                lead={renderSlot(compactDecisionSlots.start[0])}
                leadEnd={renderSlot(compactDecisionSlots.end[0])}
                sub={renderSlot(compactDecisionSlots.start[1])}
                subEnd={renderSlot(compactDecisionSlots.end[1])}
                details={details}
                actions={showCompactDelete || compactLinks.length > 0 ? (
                    <>
                        {alertLink}
                        <ExternalLinksMenu
                            links={compactLinks}
                            subject={t('components.externalLinks.subjectDecision', { id: decision.id })}
                        />
                        {showCompactDelete && renderDeleteDecisionButton(decision, isExpired)}
                    </>
                ) : alertLink}
            />
        );
    };
    const decisionTableRef = useRef<HTMLTableElement>(null);
    const decisionColumnWidths = useTableColumnWidths('decisions', decisionTableRef, [
        ...(canManageEnforcement ? [{ id: 'select', fixedWidth: 40 }] : []),
        ...visibleDecisionColumns.map((id): TableLayoutColumn => ({ id })),
        ...(showDecisionActions ? [{ id: 'actions', fixedWidth: (canDeleteDecision ? 104 : 48) + (hasExternalLinks ? 40 : 0) }] : []),
    ]);
    const cancelSearchDebounce = useCallback(() => {
        if (searchDebounceTimeoutRef.current !== null) {
            window.clearTimeout(searchDebounceTimeoutRef.current);
            searchDebounceTimeoutRef.current = null;
        }
    }, []);

    const buildServerFilters = useCallback((requestedSimulationFilter = simulationFilter): Record<string, string> => {
        const filters: Record<string, string> = {
            tz_offset: String(new Date().getTimezoneOffset()),
        };
        const browserTimeZone = getBrowserTimeZone();
        if (browserTimeZone) filters.browser_tz = browserTimeZone;
        filters.instance = alertInstanceFilter || searchParams.get('instance') || 'all';
        if (appliedQuery) filters.q = appliedQuery;
        if (dateStartParam) filters.dateStart = dateStartParam;
        if (dateEndParam) filters.dateEnd = dateEndParam;
        if (alertIdFilter) filters.alert_id = alertIdFilter;
        if (includeExpiredParam) filters.include_expired = 'true';
        if (expiresWithin) filters.expires_within = expiresWithin;
        if (requestedSimulationFilter !== 'all') filters.simulation = requestedSimulationFilter;
        if (showDuplicates) filters.hide_duplicates = 'false';
        return filters;
    }, [alertIdFilter, alertInstanceFilter, appliedQuery, dateEndParam, dateStartParam, expiresWithin, includeExpiredParam, searchParams, showDuplicates, simulationFilter]);
    const facetFilters = useMemo(
        () => buildServerFilters(simulationFilter),
        [buildServerFilters, simulationFilter],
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
            action: 'action',
            expiration: 'status',
            target: 'target',
            machine: 'machine',
            origin: 'origin',
            alert: 'alert',
        };
        const fields: QuickFilterDefinition[] = [];
        const sectionOrder: QuickFilterSectionId[] = [];
        const hiddenSectionOrder: QuickFilterSectionId[] = [];
        const unavailableSectionOrder: QuickFilterSectionId[] = [];
        const visibleColumnIds = new Set(visibleDecisionColumns);
        const addColumn = (column: TableColumnId, order: QuickFilterSectionId[]) => {
            if (column === 'time') {
                order.push('date');
                return;
            }
            const field = fieldByColumn[column];
            if (!field) return;
            fields.push({
                field,
                label: t(`tableColumns.${column}`),
                ...(field === 'status'
                    ? { defaultSelection: { included: ['active'], excluded: [] } }
                    : {}),
            });
            order.push(field);
        };
        for (const column of visibleDecisionColumns) {
            addColumn(column, sectionOrder);
        }
        for (const column of loadStoredTableColumnOrders('decisions', tableColumnPreferences.decisions)) {
            if (!visibleColumnIds.has(column)) addColumn(column, hiddenSectionOrder);
        }
        const decisionFields = new Set(fields.map(({ field }) => field));
        const alertFieldByColumn: Partial<Record<TableColumnId, FacetField>> = {
            id: 'id',
            instance: 'instance',
            scenario: 'scenario',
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
        const orderedAlertColumns = loadStoredTableColumnOrders(
            'alerts',
            tableColumnPreferences.alerts,
        );
        for (const column of orderedAlertColumns) {
            const field = alertFieldByColumn[column];
            if (!field || decisionFields.has(field)) continue;
            fields.push({
                field,
                label: t(`tableColumns.${column}`),
                applicable: false,
            });
            unavailableSectionOrder.push(field);
            decisionFields.add(field);
        }
        return { fields, sectionOrder, hiddenSectionOrder, unavailableSectionOrder };
    }, [t, tableColumnPreferences.alerts, tableColumnPreferences.decisions, visibleDecisionColumns]);
    const quickFilterDateRange = useMemo(() => {
        const range = compiledSearch.ok ? getSearchDateRange(compiledSearch.ast) : { start: '', end: '' };
        return {
            start: range.start || dateStartParam,
            end: range.end || dateEndParam,
        };
    }, [compiledSearch, dateEndParam, dateStartParam]);
    const applicableQuickFilterFields = useMemo(
        () => new Set<FacetField>(DECISION_QUICK_FILTER_FIELDS),
        [],
    );

    useEffect(() => {
        if (!compiledSearch.ok || !quickFilterCompatibility.compatible) return;
        const current = persistedQuickFiltersRef.current;
        const next = syncStoredQuickFiltersFromSearch(
            current,
            'decisions',
            compiledSearch.ast,
            quickFilterDateRange,
        );
        if (storedQuickFiltersEqual(current, next)) return;
        persistedQuickFiltersRef.current = next;
        saveStoredQuickFilters(next);
    }, [compiledSearch, quickFilterCompatibility.compatible, quickFilterDateRange]);

    const getFacetSelection = useCallback((
        field: FacetField,
        selection: SearchFacetSelection,
    ): SearchFacetSelection => {
        if (!applicableQuickFilterFields.has(field)) {
            return getStoredQuickFilterSelection(persistedQuickFilters, field);
        }
        if (
            field === 'status'
            && !includeExpiredParam
            && selection.included.length === 0
            && selection.excluded.length === 0
        ) {
            return { included: ['active'], excluded: [] };
        }
        return selection;
    }, [applicableQuickFilterFields, includeExpiredParam, persistedQuickFilters]);
    const quickFilterSimulation = getQuickFilterSimulation(
        compiledSearch.ok ? compiledSearch.ast : null,
        simulationFilter,
    );
    const applyFacetSelection = useCallback((field: FacetField, requestedSelection: SearchFacetSelection, expiryWindow?: DecisionExpiryWindow) => {
        if (!applicableQuickFilterFields.has(field)) {
            updatePersistedQuickFilters((current) => setStoredQuickFilterSelection(
                current,
                field,
                requestedSelection,
            ));
            return;
        }
        const currentQuery = searchParams.get('q') ?? '';
        const currentSearch = compileDecisionSearch(currentQuery, searchValidationFeatures, searchDateOptions);
        if (!currentSearch.ok) return;

        const nextParams = new URLSearchParams(searchParams);
        let selection = requestedSelection;
        if (expiryWindow) nextParams.set('expires_within', expiryWindow);
        if (field === 'status') {
            const includesActive = selection.included.includes('active');
            const includesExpired = selection.included.includes('expired');
            const excludesActive = selection.excluded.includes('active');
            const excludesExpired = selection.excluded.includes('expired');
            if (includesActive && includesExpired) {
                selection = { included: [], excluded: [] };
                nextParams.set('include_expired', 'true');
            } else if (excludesExpired && !excludesActive && selection.included.length === 0) {
                selection = { included: [], excluded: [] };
                nextParams.delete('include_expired');
            } else if (includesExpired || excludesActive) {
                nextParams.set('include_expired', 'true');
            } else {
                nextParams.delete('include_expired');
            }
            // Expired decisions are never inside an expiry window.
            if (nextParams.has('include_expired')) nextParams.delete('expires_within');
        }
        updatePersistedQuickFilters((current) => setStoredQuickFilterSelection(
            current,
            field,
            selection,
        ));

        const nextQuery = serializeSearchNode(replaceSearchFacetSelection(
            currentSearch.ast,
            field,
            selection,
        ));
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
        const currentSearch = compileDecisionSearch(currentQuery, searchValidationFeatures, searchDateOptions);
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
        const currentSearch = compileDecisionSearch(currentQuery, searchValidationFeatures, searchDateOptions);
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
        const currentSearch = compileDecisionSearch(currentQuery, searchValidationFeatures, searchDateOptions);
        if (!currentSearch.ok) return;

        let nextSearchAst = currentSearch.ast;
        for (const field of DECISION_QUICK_FILTER_FIELDS) {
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
        nextParams.delete('include_expired');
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
        if (field === 'status') {
            return value === 'active' ? t('common.active') : t('pages.decisions.expired');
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
            canDeleteDecision: configData.permissions?.can_delete_decision ?? configData.permissions?.can_manage_enforcement !== false,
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
        setCanDeleteDecision(nextConfig.canDeleteDecision);
        setMultipleInstances(nextConfig.multipleInstances);
        setInstanceNames(nextConfig.instanceNames);
        setInstances(nextConfig.instances);
        setDefaultDecisionDuration(nextConfig.defaultDecisionDuration);

        return nextConfig;
    }, []);

    const saveDecisionColumns = useCallback((visiblePreferences: TableColumnId[]) => {
        setTableColumnPreferences((currentPreferences) => {
            const nextPreferences = {
                ...currentPreferences,
                decisions: visiblePreferences,
            };
            saveStoredTableColumnPreferences(nextPreferences);
            return nextPreferences;
        });
        setShowColumnsModal(false);
    }, []);

    const loadDecisions = useCallback(async ({
        isBackground = false,
        page = 1,
        append = false,
        preserveLoadedPages = false,
        refreshConfig = false,
        forceRefresh = false,
        automatic = false,
    }: {
        isBackground?: boolean;
        page?: number;
        append?: boolean;
        preserveLoadedPages?: boolean;
        refreshConfig?: boolean;
        forceRefresh?: boolean;
        /** Started by time passing, not by the user or a synchronization. */
        automatic?: boolean;
    } = {}) => {
        const loadKey = JSON.stringify({
            page,
            append,
            preserveLoadedPages,
            loadedPage: preserveLoadedPages ? currentPageRef.current : undefined,
            filter: appliedQuery,
            search: searchParams.toString(),
            refreshConfig,
        });
        const lastCompletedLoad = lastCompletedLoadRef.current;
        if (
            // The answer of a request that was overtaken is dropped, so it must not keep Retry from loading.
            inFlightLoadKeysRef.current.get(loadKey) === loadRequestSequenceRef.current ||
            (!forceRefresh && lastCompletedLoad?.key === loadKey && Date.now() - lastCompletedLoad.completedAt < 250)
        ) {
            return;
        }

        const requestId = ++loadRequestSequenceRef.current;
        const isCurrentRequest = () => requestId === loadRequestSequenceRef.current;
        inFlightLoadKeysRef.current.set(loadKey, requestId);
        if (!append) setLoadingMore(false);
        let completedSuccessfully = false;
        const shouldBlockWithInitialLoading = !append && !isBackground && !hasLoadedDecisionsRef.current;
        if (append) {
            setLoadingMore(true);
        } else if (shouldBlockWithInitialLoading) {
            setInitialLoading(true);
        } else {
            setBackgroundLoading(true);
        }
        try {
            const configData = await loadConfig(refreshConfig || !configRef.current);
            if (!isCurrentRequest()) return;
            const requestedSimulationFilter = configData.simulationsEnabled === true
                ? parseSimulationFilter(searchParams.get("simulation"))
                : 'all';
            const filters = buildServerFilters(requestedSimulationFilter);
            const fetchPage = (requestedPage: number) => automatic
                ? fetchDecisionsPaginated(requestedPage, PAGE_SIZE, filters, { background: true })
                : fetchDecisionsPaginated(requestedPage, PAGE_SIZE, filters);
            let decisionsResult = await fetchPage(page);
            if (!isCurrentRequest()) return;
            const loadedKeys = new Set(append ? loadedDecisionsRef.current.map(decisionKey) : []);
            // Decisions that arrive between page loads shift the next page onto rows already loaded.
            let decisionsData = decisionsResult.data.filter((decision) => !loadedKeys.has(decisionKey(decision)));
            // Loaded rows the new total no longer counts.
            let expiredKeys = new Set<string>();
            if (append && filters.expires_within) {
                const loaded = loadedDecisionsRef.current;
                // How many rows of this order are loaded. More than the list holds when a new one arrived unseen.
                let knownRows = loaded.length;
                // Rows can expire while a page is requested, and the browser's clock can be off. Compare
                // with the server's time, and read an earlier page when this one leaves a gap.
                for (let attempt = 0; ; attempt += 1) {
                    const { as_of: asOf, page: loadedPage, total_pages: pageCount } = decisionsResult.pagination;
                    const asOfMs = asOf ? Date.parse(asOf) : Date.now();
                    expiredKeys = new Set(loaded.filter((decision) => isDecisionExpired(decision, asOfMs)).map(decisionKey));
                    decisionsData = decisionsResult.data.filter((decision) => !loadedKeys.has(decisionKey(decision)));
                    if (decisionsData.length === 0) knownRows = Math.max(knownRows, loadedPage * PAGE_SIZE + expiredKeys.size);
                    const nextOffset = knownRows - expiredKeys.size;
                    let missingPage: number | null = null;
                    if ((loadedPage - 1) * PAGE_SIZE > nextOffset) missingPage = Math.floor(nextOffset / PAGE_SIZE) + 1;
                    else if (decisionsData.length === 0 && loadedPage < pageCount) missingPage = loadedPage + 1;
                    // The next refresh corrects a list that keeps changing.
                    if (missingPage === null || attempt === MAX_GAP_READS) break;
                    decisionsResult = await fetchPage(missingPage);
                    if (!isCurrentRequest()) return;
                }
            }
            let nextPage = decisionsResult.pagination.page;

            if (!append && preserveLoadedPages) {
                const loadedPageCount = Math.max(1, currentPageRef.current);
                const maxPageToRefresh = Math.max(1, Math.min(loadedPageCount, decisionsResult.pagination.total_pages || 1));
                if (maxPageToRefresh > 1) {
                    const remainingPages = await Promise.all(
                        Array.from({ length: maxPageToRefresh - 1 }, (_, index) =>
                            fetchPage(index + 2),
                        ),
                    );
                    // The pages are read one after the other, so a new decision can shift a row onto two of them.
                    decisionsData = [...new Map([decisionsResult, ...remainingPages]
                        .flatMap((result) => result.data)
                        .map((decision) => [decisionKey(decision), decision])).values()];
                }
                nextPage = maxPageToRefresh;
            }

            if (!isCurrentRequest()) return;
            setDecisions((current) => append
                ? [...current.filter((decision) => !expiredKeys.has(decisionKey(decision))), ...decisionsData]
                : decisionsData);
            currentPageRef.current = append ? decisionsResult.pagination.page : nextPage;
            setCurrentPage(currentPageRef.current);
            setTotalPages(decisionsResult.pagination.total_pages);
            setTotalDecisions(decisionsResult.pagination.total);
            setTotalUnfilteredDecisions(decisionsResult.pagination.unfiltered_total);
            const nextSelectableIds = decisionsData
                .filter((decision) => !isDecisionExpired(decision, Date.now()))
                .map(decisionKey);
            setSelectableDecisionIds((current) => append
                ? Array.from(new Set([...current.filter((id) => !expiredKeys.has(id)), ...nextSelectableIds]))
                : nextSelectableIds);
            if (!append) {
                setSelectedDecisionIds((current) => current.filter((id) => nextSelectableIds.includes(id)));
            }
            hasLoadedDecisionsRef.current = true;
            setHasLoadedDecisions(true);

            completedSuccessfully = true;
        } catch (error) {
            console.error(error);
        } finally {
            if (inFlightLoadKeysRef.current.get(loadKey) === requestId) inFlightLoadKeysRef.current.delete(loadKey);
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
    }, [appliedQuery, buildServerFilters, loadConfig, searchParams]);

    useLayoutEffect(() => () => {
        loadRequestSequenceRef.current += 1;
        inFlightLoadKeysRef.current.clear();
        lastCompletedLoadRef.current = null;
    }, [loadDecisions]);

    useEffect(() => {
        loadDecisionsRef.current = loadDecisions;
    }, [loadDecisions]);

    // The last row can intersect before passive effects run. Pagination must
    // see the rows from the same commit as the observed element.
    useLayoutEffect(() => {
        loadedDecisionsRef.current = decisions;
    }, [decisions]);

    useEffect(() => {
        const intervalId = window.setInterval(() => setNowMs(Date.now()), 1_000);
        return () => window.clearInterval(intervalId);
    }, []);

    // Time alone can bring new decisions into the window, even without a cache update.
    // These reads must not keep the server from idling or synchronize it in manual mode.
    useEffect(() => {
        if (!expiresWithin) return;
        const timer = window.setInterval(() => {
            if (document.hidden || inFlightLoadKeysRef.current.size) return;
            void loadDecisionsRef.current({ isBackground: true, preserveLoadedPages: true, automatic: true });
        }, 60_000);
        return () => window.clearInterval(timer);
    }, [expiresWithin]);

    const lastDecisionElementRef = useCallback((node: HTMLTableRowElement | null) => {
        if (initialLoading || backgroundLoading || loadingMore || !hasMoreDecisions) return;
        if (observer.current) observer.current.disconnect();
        observer.current = new IntersectionObserver((entries) => {
            if (entries[0].isIntersecting) {
                let page = currentPage + 1;
                if (expiresWithin) {
                    // Rows expire off the top of this order, which moves the next ones to an earlier page.
                    const nowMs = Date.now();
                    const active = loadedDecisionsRef.current.filter((decision) => !isDecisionExpired(decision, nowMs));
                    page = Math.min(page, Math.floor(active.length / PAGE_SIZE) + 1);
                }
                void loadDecisions({ isBackground: true, page, append: true });
            }
        });
        if (node) observer.current.observe(node);
    }, [backgroundLoading, currentPage, expiresWithin, hasMoreDecisions, initialLoading, loadDecisions, loadingMore]);

    // Sync "q" param to filter state
    useEffect(() => {
        const queryParam = searchParams.get("q");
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
    }, [cancelSearchDebounce, searchParams]);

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
        const timeoutId = window.setTimeout(() => {
            void loadDecisions({ refreshConfig: true });
        }, 0);

        return () => window.clearTimeout(timeoutId);
    }, [loadDecisions]);

    useEffect(() => {
        if (refreshSignal <= lastRefreshSignalRef.current) {
            return;
        }

        lastRefreshSignalRef.current = refreshSignal;
        void loadDecisionsRef.current({
            isBackground: true,
            page: 1,
            preserveLoadedPages: true,
            refreshConfig: true,
        }).finally(() => setFacetRefreshKey(refreshSignal));
    }, [refreshSignal]);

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
        if (!compiledSearch.ok) {
            return;
        }

        const nextQuery = debouncedSearchDraft.trim();
        const currentQuery = searchParams.get("q") ?? "";

        if (skipSearchParamSyncRef.current === nextQuery) {
            return;
        }
        if (currentQuery === nextQuery) {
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
    }, [compiledSearch, debouncedSearchDraft, searchParams, setSearchParams]);

    const openAddDecision = () => setShowAddModal(true);

    // Trigger modal instead of window.confirm
    const requestDelete = (decision: DecisionListItem) => {
        setPendingDeleteErrorInfo(null);
        setPendingDeleteAction({ kind: "single", ref: decisionRef(decision), ownerInstanceId: decision.instance_id || undefined });
    };

    function renderDeleteDecisionButton(decision: DecisionListItem, isExpired: boolean) {
        return (
            <button
                onClick={(e) => {
                    e.stopPropagation();
                    requestDelete(decision);
                }}
                disabled={isExpired}
                className={`transition-colors p-2 rounded-md relative z-10 cursor-pointer ${isExpired ? 'text-gray-300 dark:text-gray-600 cursor-not-allowed bg-gray-100 dark:bg-gray-800' : 'text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/20'}`}
                title={isExpired ? t('pages.decisions.alreadyExpired') : t('pages.decisions.deleteDecision')}
                aria-label={isExpired ? t('pages.decisions.alreadyExpired') : t('pages.decisions.deleteDecision')}
            >
                <Trash2 size={16} />
            </button>
        );
    }

    const confirmDelete = async () => {
        if (!pendingDeleteAction) return;
        setDeleteInProgress(true);
        setErrorInfo(null);
        setPendingDeleteErrorInfo(null);
        try {
            let resultMessage: string | null = null;

            if (pendingDeleteAction.kind === "single") {
                const instanceScope = searchParams.get('instance');
                // Name the decision's own instance whenever it reports one: an account limited to one
                // instance sees a single instance here even when the server has several configured.
                await deleteDecision(
                    pendingDeleteAction.ref.id,
                    pendingDeleteAction.ownerInstanceId
                        ?? (multipleInstances || (instanceScope && instanceScope !== 'all')
                            ? pendingDeleteAction.ref.instance_id
                            : undefined),
                );
                setSelectedDecisionIds((prev) => prev.filter((id) => id !== `${pendingDeleteAction.ref.instance_id}\u0000${pendingDeleteAction.ref.id}`));
            } else if (pendingDeleteAction.kind === "selected") {
                const result = await bulkDeleteDecisions(multipleInstances
                    ? pendingDeleteAction.refs
                    : pendingDeleteAction.refs.map((ref) => ref.id));
                resultMessage = summarizeDeleteResult(result, t);
                setSelectedDecisionIds([]);
            } else {
                const instanceScope = searchParams.get('instance');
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
                setSelectedDecisionIds([]);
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
                    await loadDecisions({ page: 1, refreshConfig: true });
                    return;
                }
                setRetryCleanupInstances([]);
            }

            setPendingDeleteAction(null);
            setPendingDeleteErrorInfo(null);
            await loadDecisions({ page: 1, refreshConfig: true });
            if (resultMessage) {
                setErrorInfo({ message: resultMessage });
            }
        } catch (error) {
            const fallbackMessage = pendingDeleteAction.kind === "single"
                ? t('pages.decisions.deleteFailed')
                : pendingDeleteAction.kind === "selected"
                    ? t('pages.decisions.deleteSelectedFailed')
                    : t('pages.alerts.deleteIpFailed');
            console.error("Failed to delete decision entries", error);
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

    const toggleDecisionSelection = (decisionId: string) => {
        setSelectedDecisionIds((prev) => (
            prev.includes(decisionId)
                ? prev.filter((id) => id !== decisionId)
                : [...prev, decisionId]
        ));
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

    const clearFilter = useCallback(() => {
        cancelSearchDebounce();
        searchDraftRef.current = "";
        setSearchDraft("");
        setDebouncedSearchDraft("");
        pendingSearchFocusRef.current = null;
        searchSelectionRef.current = { start: 0, end: 0 };
        skipSearchParamSyncRef.current = "";
        const instance = searchParams.get('instance');
        setSearchParams(instance ? { instance } : {});
    }, [cancelSearchDebounce, searchParams, setSearchParams]);

    const removeParam = (key: string) => {
        const newParams = new URLSearchParams(searchParams);
        newParams.delete(key);
        if (key === 'alert_id') newParams.delete('alert_instance');
        setSearchParams(newParams);
    }

    const toggleExpired = () => {
        // An explicit expiration facet would otherwise override the toolbar toggle.
        if (compiledSearch.ok && quickFilterCompatibility.compatible) {
            const status = getSearchFacetSelection(compiledSearch.ast, 'status');
            if (status.included.length || status.excluded.length) {
                applyFacetSelection('status', {
                    included: includeExpiredParam ? [] : ['active', 'expired'],
                    excluded: [],
                });
                return;
            }
        }
        const next = new URLSearchParams(searchParams);
        next.delete('expires_within');
        if (includeExpiredParam) next.delete('include_expired');
        else next.set('include_expired', 'true');
        setSearchParams(next);
    };

    const changeExpiryWindow = (window: DecisionExpiryWindow | undefined) => {
        // An explicit expiration facet could otherwise contradict the window.
        if (window && compiledSearch.ok && quickFilterCompatibility.compatible) {
            const status = getSearchFacetSelection(compiledSearch.ast, 'status');
            if (status.included.length || status.excluded.length) {
                applyFacetSelection('status', { included: [], excluded: [] }, window);
                return;
            }
        }
        const next = new URLSearchParams(searchParams);
        if (window) {
            next.set('expires_within', window);
            next.delete('include_expired');
        } else {
            next.delete('expires_within');
        }
        setSearchParams(next);
    };

    const toggleDuplicates = () => {
        const next = new URLSearchParams(searchParams);
        if (showDuplicates) next.delete('hide_duplicates');
        else next.set('hide_duplicates', 'false');
        setSearchParams(next);
    };

    const visibilityButtonClass = 'inline-flex h-[42px] items-center justify-center gap-2 bg-white px-2 min-[380px]:px-2.5 text-sm font-medium text-gray-600 transition-colors hover:bg-gray-50 focus-visible:-outline-offset-2 aria-pressed:bg-primary-50 aria-pressed:text-primary-700 sm:px-3 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700 dark:aria-pressed:bg-primary-900/40 dark:aria-pressed:text-primary-300';

    const filteredDecisions = decisions;
    const visibleExpiredDecisionIds = new Set(
        filteredDecisions
            .filter((decision) => isDecisionExpired(decision, nowMs))
            .map(decisionKey),
    );
    const activeSelectableDecisionIds = selectableDecisionIds.filter((id) => !visibleExpiredDecisionIds.has(id));
    const selectedFilteredDecisionIds = activeSelectableDecisionIds.filter((id) => selectedDecisionIds.includes(id));
    const selectedFilteredDecisionRefs = filteredDecisions
        .filter((decision) => selectedFilteredDecisionIds.includes(decisionKey(decision)))
        .map(decisionRef);
    const allFilteredDecisionsSelected = activeSelectableDecisionIds.length > 0 && selectedFilteredDecisionIds.length === activeSelectableDecisionIds.length;
    const someFilteredDecisionsSelected = selectedFilteredDecisionIds.length > 0 && !allFilteredDecisionsSelected;

    useEffect(() => {
        if (selectAllDecisionsRef.current) {
            selectAllDecisionsRef.current.indeterminate = someFilteredDecisionsSelected;
        }
    }, [someFilteredDecisionsSelected]);

    const toggleAllFilteredDecisions = () => {
        setSelectedDecisionIds((prev) => {
            if (allFilteredDecisionsSelected) {
                return prev.filter((id) => !activeSelectableDecisionIds.includes(id));
            }

            return Array.from(new Set([...prev, ...activeSelectableDecisionIds]));
        });
    };

    const visibleDecisions = expiresWithin
        ? filteredDecisions.filter((decision) => !visibleExpiredDecisionIds.has(decisionKey(decision)))
        : filteredDecisions;
    const visibleTotal = totalDecisions - (filteredDecisions.length - visibleDecisions.length);

    // Without a visible row nothing can be scrolled into view to load the next ones.
    const needsRefill = Boolean(expiresWithin) && visibleTotal > 0 && filteredDecisions.length > 0
        && visibleDecisions.length === 0 && !initialLoading && !backgroundLoading && !loadingMore;
    useEffect(() => {
        // Wait between attempts: with a fast browser clock, the new rows can look expired too.
        if (!needsRefill || document.hidden || Math.abs(nowMs - lastRefillRef.current) < REFILL_INTERVAL_MS) return;
        lastRefillRef.current = nowMs;
        void loadDecisionsRef.current({ isBackground: true, automatic: true });
    }, [needsRefill, nowMs]);

    const selectedDecisionCount = selectedFilteredDecisionIds.length;
    const deleteActionTitle = pendingDeleteAction?.kind === "single"
        ? t('pages.decisions.deleteDecisionTitle')
        : pendingDeleteAction?.kind === "selected"
            ? t('pages.decisions.deleteSelectedTitle')
            : pendingDeleteAction?.kind === "ip"
                ? t('pages.alerts.deleteAllIpTitle')
                : t('common.delete');
    const pendingDecisionId = pendingDeleteAction?.kind === "single" ? pendingDeleteAction.ref.id : null;
    const pendingIp = pendingDeleteAction?.kind === "ip" ? pendingDeleteAction.ip : null;
    const loadFailed = !initialLoading && !hasLoadedDecisions;
    const summaryText = loadFailed ? '' : initialLoading && !hasLoadedDecisions
        ? t('pages.decisions.loading')
        : totalDecisions !== totalUnfilteredDecisions
            ? t('pages.decisions.summaryFiltered', { count: visibleDecisions.length, total: visibleTotal, unfiltered: totalUnfilteredDecisions })
            : t('pages.decisions.summary', { count: visibleDecisions.length, total: visibleTotal });
    const tableBusy = initialLoading || backgroundLoading || loadingMore;
    const quickFilterProps = {
        page: 'decisions' as const,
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
        onResetQuery: appliedQuery ? clearFilter : undefined,
        lookbackHours: getLookbackHours(instances, searchParams.get('instance'), lookbackHours),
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
                    aria-label={t('components.tableColumns.chooseDecisionColumns')}
                    title={t('components.tableColumns.chooseColumns')}
                >
                    <Columns3 size={18} />
                </button>
                <div className="mr-auto inline-flex shrink-0 divide-x divide-gray-300 overflow-hidden rounded-md border border-gray-300 dark:divide-gray-700 dark:border-gray-700">
                    <button
                        type="button"
                        className={visibilityButtonClass}
                        aria-label={t('pages.decisions.showInactive')}
                        title={t('pages.decisions.showInactive')}
                        aria-pressed={includeExpiredParam}
                        onClick={toggleExpired}
                    >
                        <History size={18} aria-hidden="true" />
                        <span className="hidden lg:inline">{t('common.inactive')}</span>
                    </button>
                    {!alertIdFilter && (
                        <button
                            type="button"
                            className={visibilityButtonClass}
                            aria-label={t('pages.decisions.showDuplicates')}
                            title={t('pages.decisions.showDuplicates')}
                            aria-pressed={showDuplicates}
                            onClick={toggleDuplicates}
                        >
                            <Copy size={18} aria-hidden="true" />
                            <span className="hidden lg:inline">{t('pages.decisions.duplicates')}</span>
                        </button>
                    )}
                    <div
                        className={`${visibilityButtonClass} relative has-focus-visible:outline-2 has-focus-visible:-outline-offset-2 has-focus-visible:outline-primary-500 ${expiresWithin ? 'bg-primary-50! text-primary-700! dark:bg-primary-900/40! dark:text-primary-300!' : ''}`}
                        title={t('pages.decisions.expiresWithin')}
                    >
                        {/* Phones have room for either the icon or the selected window. */}
                        <Clock size={18} className={expiresWithin ? 'max-sm:hidden' : ''} aria-hidden="true" />
                        <span className={expiresWithin ? '' : 'hidden lg:inline'} aria-hidden="true">
                            {expiresWithin ?? t('tableColumns.expiration')}
                        </span>
                        {/* The native select covers the segment, so phones open their own picker. */}
                        <select
                            aria-label={t('tableColumns.expiration')}
                            value={expiresWithin ?? ''}
                            onChange={(event) => changeExpiryWindow(getDecisionExpiryWindow(event.target.value))}
                            className="absolute inset-0 h-full w-full cursor-pointer bg-white text-base text-gray-900 opacity-0 dark:bg-gray-800 dark:text-gray-100"
                        >
                            <option value="">{t('common.all')}</option>
                            {DECISION_EXPIRY_WINDOWS.map((window) => <option key={window} value={window}>{window}</option>)}
                        </select>
                    </div>
                </div>
                <div className="contents sm:ml-auto sm:flex sm:min-w-0 sm:flex-1 sm:items-start sm:justify-end sm:gap-2 lg:ml-2">
                    <CollapsibleSearchControls
                        inputRef={searchInputRef}
                        onHelp={() => setShowSearchSyntaxModal(true)}
                        query={searchDraft}
                        onClear={() => applySavedFilter('')}
                        footer={(queryError || quickFilterDisabledReason) ? (
                            <div className="space-y-1">
                                {queryError && (
                                    <p id="decisions-search-error" className="text-xs text-red-600 dark:text-red-400">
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
                            searchPage="decisions"
                            showSearchIcon={false}
                            containerClassName="rounded-r-none"
                            className="rounded-r-none"
                            searchFeatures={searchValidationFeatures}
                            placeholder={t('pages.decisions.filterPlaceholder')}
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
                            aria-describedby={queryError ? 'decisions-search-error' : undefined}
                        />
                    </CollapsibleSearchControls>
                    <SavedFiltersMenu page="decisions" query={searchDraft} onApply={applySavedFilter} />
                    <QuickFilters {...quickFilterProps} onOpenChange={setQuickFiltersOpen} />
                </div>
            </div>

            <div
                className="bg-white dark:bg-gray-800 rounded-xl overflow-clip border border-gray-200 dark:border-gray-700"
                aria-busy={tableBusy}
            >
                <div
                    data-testid="decisions-summary"
                    className="flex min-h-[1.5rem] flex-wrap items-center justify-end gap-x-2 gap-y-3 px-3 py-3 sm:gap-y-1 text-xs sm:px-4 sm:py-3 sm:text-sm text-gray-600 dark:text-gray-300"
                >
                    {/* On phones the result count gets its own row below the buttons */}
                    <div className="order-last flex basis-full flex-wrap items-center gap-x-2 gap-y-1 sm:contents">
                        <span className="mr-auto">{summaryText}</span>
                        {alertIdFilter && (
                            <FilterContextAction label={`${t('tableColumns.alert')} #${alertIdFilter.split(',').join(', #')}`} onClear={() => removeParam('alert_id')} />
                        )}
                        {simulationFilter !== 'all' && (
                            <FilterContextAction label={t(simulationFilter === 'live' ? 'common.live' : 'pages.dashboard.simulation')} onClear={() => removeParam('simulation')} />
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
                        page="decisions"
                        filters={facetFilters}
                        visibleColumns={visibleDecisionColumns}
                        instanceNames={instances}
                        disabled={queryError !== null || !hasLoadedDecisions}
                    />
                    {canManageEnforcement && (
                        <div className="flex shrink-0 items-center gap-2">
                            <button
                                onClick={() => {
                                    setPendingDeleteErrorInfo(null);
                                    setPendingDeleteAction({ kind: "selected", refs: selectedFilteredDecisionRefs });
                                }}
                                aria-label={t('pages.decisions.deleteSelected')}
                                title={t('pages.decisions.deleteSelected')}
                                disabled={selectedDecisionCount === 0}
                                className="inline-flex shrink-0 items-center max-sm:size-9 max-sm:justify-center gap-2 rounded-md border border-red-300 px-2 py-2 sm:px-3 text-sm font-medium text-red-600 hover:bg-red-50 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-transparent disabled:text-gray-500 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-950/30 dark:disabled:border-gray-700 dark:disabled:text-gray-400"
                            >
                                <Trash2 size={15} className="max-sm:size-[18px]" aria-hidden="true" />
                                <span className="max-sm:sr-only">{t('pages.decisions.deleteSelected')}</span>
                            </button>
                            <button
                                onClick={openAddDecision}
                                title={t('pages.decisions.addDecision')}
                                className="inline-flex shrink-0 items-center max-sm:size-9 max-sm:justify-center gap-2 rounded-md border border-transparent bg-primary-600 px-2 py-2 text-sm font-medium text-white transition-colors hover:bg-primary-700 sm:px-3"
                            >
                                <Gavel size={15} className="max-sm:size-[18px]" aria-hidden="true" />
                                <span className="max-sm:sr-only">{t('pages.decisions.addDecision')}</span>
                            </button>
                        </div>
                    )}
                </div>
                <HorizontalScrollArea>
                    <table
                        ref={decisionTableRef}
                        {...(compact ? {} : decisionColumnWidths.tableProps)}
                        className={`${compact ? 'w-full table-fixed' : ''} ${RESULT_TABLE_CLASS_NAME}`}
                    >
                        {!compact && <TableColumnGroup columnWidths={decisionColumnWidths} />}
                        <thead className="bg-gray-50 dark:bg-gray-900/50">
                            <tr>
                                {canManageEnforcement && (
                                    <th className="w-10 py-3 text-left">
                                        <input
                                            ref={selectAllDecisionsRef}
                                            type="checkbox"
                                            aria-label={t('pages.decisions.selectAllFiltered')}
                                            checked={allFilteredDecisionsSelected}
                                            disabled={activeSelectableDecisionIds.length === 0}
                                            onChange={toggleAllFilteredDecisions}
                                            className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                                        />
                                    </th>
                                )}
                                {compact ? (
                                    <th className="py-2 text-left text-xs text-gray-600 dark:text-gray-300">
                                        <div className="flex justify-between gap-2">
                                            <span className="truncate">{compactDecisionHeader[0]}</span>
                                            <span className="truncate">{compactDecisionHeader[1]}</span>
                                        </div>
                                    </th>
                                ) : visibleDecisionColumns.map((columnId) => {
                                    const column = decisionColumnDefinitionById.get(columnId);
                                    if (!column) {
                                        return null;
                                    }

                                    return (
                                        <ResizableColumnHeader
                                            key={columnId}
                                            columnId={columnId}
                                            label={t(`tableColumns.${column.id}`, { defaultValue: column.label })}
                                            columnWidths={decisionColumnWidths}
                                            className="px-6 py-3 text-left text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider"
                                        />
                                    );
                                })}
                                {showDecisionActions && (
                                    <th className={`px-6 py-3 text-right text-xs font-medium text-gray-500 dark:text-gray-400 uppercase tracking-wider ${STICKY_ACTIONS_HEADER_CLASS_NAME}`}>{t('tableColumns.actions')}</th>
                                )}
                            </tr>
                        </thead>
                        <tbody className="bg-white dark:bg-gray-800 divide-y divide-gray-200 dark:divide-gray-700">
                            {initialLoading && visibleDecisions.length === 0 ? (
                                <tr><td colSpan={decisionTableColSpan} className="px-6 py-4 text-center text-sm text-gray-500">{t('pages.decisions.loading')}</td></tr>
                            ) : loadFailed ? (
                                <TableErrorRow colSpan={decisionTableColSpan} message={t('pages.decisions.loadFailed')} onRetry={() => void loadDecisions({ refreshConfig: true })} />
                            ) : visibleDecisions.length === 0 ? (
                                <tr><td colSpan={decisionTableColSpan} className="px-6 py-4 text-center text-sm text-gray-500">{alertIdFilter ? t('pages.decisions.noDecisionsForAlert') : t('pages.decisions.noDecisions')}</td></tr>
                            ) : (
                                visibleDecisions.map((decision, index) => {
                                    const expirationState = getDecisionExpirationState(decision, nowMs);
                                    const decisionDuration = expirationState.label;
                                    const isExpired = expirationState.isExpired;
                                    const rowClasses = isExpired
                                        ? "group hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors opacity-60 bg-gray-50 dark:bg-gray-900/20"
                                        : "group hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors";

                                    const isLastElement = index === visibleDecisions.length - 1;
                                    const rowKey = decisionKey(decision);
                                    const isSelected = selectedDecisionIds.includes(rowKey);

                                    return (
                                        <tr
                                            key={`${rowKey}-${decision.detail.duration}`}
                                            aria-selected={isSelected}
                                            className={`${rowClasses} aria-selected:bg-primary-50 dark:aria-selected:bg-primary-900/40`}
                                            ref={isLastElement ? lastDecisionElementRef : null}
                                        >
                                            {canManageEnforcement && (
                                                <td className="px-6 py-4 whitespace-nowrap text-sm">
                                                    <input
                                                        type="checkbox"
                                                        aria-label={t('pages.decisions.selectDecision', { id: decision.id })}
                                                        checked={isSelected}
                                                        disabled={isExpired}
                                                        onChange={() => toggleDecisionSelection(rowKey)}
                                                        className="h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500 disabled:cursor-not-allowed disabled:opacity-50"
                                                    />
                                                </td>
                                            )}
                                            {compact ? (
                                                <td>{renderCompactDecision(decision, isExpired, decisionDuration)}</td>
                                            ) : visibleDecisionColumns.map((columnId) => {
                                                switch (columnId) {
                                                    case 'instance':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-gray-100">
                                                                <Badge variant="secondary">{decision.instance_name || decision.instance_id || 'default'}</Badge>
                                                            </td>
                                                        );
                                                    case 'id':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm font-mono text-gray-900 dark:text-gray-100">
                                                                #{decision.id}
                                                            </td>
                                                        );
                                                    case 'time':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm text-gray-900 dark:text-gray-100">
                                                                <TimeDisplay timestamp={decision.created_at} />
                                                            </td>
                                                        );
                                                    case 'scenario':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[200px]" title={decision.detail.reason}>
                                                                <ScenarioName
                                                                    name={decision.detail.reason}
                                                                    showLink={true}
                                                                    linkRecord={decisionExternalLinkRecord(decision)}
                                                                    simulated={simulationsEnabled && isSimulatedDecision(decision)}
                                                                />
                                                            </td>
                                                        );
                                                    case 'target':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[180px]">
                                                                <TargetDisplay
                                                                    target={decision.detail.target}
                                                                    targetCount={decision.detail.target_count}
                                                                />
                                                            </td>
                                                        );
                                                    case 'country':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 align-middle">
                                                                {decision.detail.country && decision.detail.country !== "Unknown" ? (
                                                                    <div className="flex items-center gap-2" title={decision.detail.country}>
                                                                        <CountryFlag code={decision.detail.country} />
                                                                        <span>{getCountryName(decision.detail.country, language)}</span>
                                                                    </div>
                                                                ) : (
                                                                    "-"
                                                                )}
                                                            </td>
                                                        );
                                                    case 'city':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[160px] truncate" title={decision.detail.city}>
                                                                {decision.detail.city || "-"}
                                                            </td>
                                                        );
                                                    case 'region':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[180px] truncate" title={decision.detail.region}>
                                                                {decision.detail.region || "-"}
                                                            </td>
                                                        );
                                                    case 'as':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[150px] truncate" title={decision.detail.as}>
                                                                {decision.detail.as && decision.detail.as !== "Unknown" ? decision.detail.as : "-"}
                                                            </td>
                                                        );
                                                    case 'source':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm font-mono text-gray-900 dark:text-gray-100 max-w-[200px] truncate" title={decision.value}>
                                                                <InspectorLink value={decision.value} instance={searchParams.get('instance')} />
                                                            </td>
                                                        );
                                                    case 'action':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100">
                                                                <Badge variant="danger">{decision.detail.action || "ban"}</Badge>
                                                            </td>
                                                        );
                                                    case 'expiration':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 whitespace-nowrap">
                                                                {isExpired ? "0s" : decisionDuration}
                                                                {isExpired && <span className="ml-2 text-xs text-red-500 dark:text-red-400">{t('pages.decisions.expired')}</span>}
                                                            </td>
                                                        );
                                                    case 'machine':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-500 dark:text-gray-400 max-w-[120px] truncate" title={decision.machine}>
                                                                {decision.machine || "-"}
                                                            </td>
                                                        );
                                                    case 'origin':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-500 dark:text-gray-400 max-w-[120px] truncate" title={decision.detail.origin}>
                                                                {decision.detail.origin || "-"}
                                                            </td>
                                                        );
                                                    case 'message': {
                                                        const message = formatAlertMessage(decision.message);
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 max-w-[260px] truncate" title={message}>
                                                                {message || "-"}
                                                            </td>
                                                        );
                                                    }
                                                    case 'kind':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 text-sm text-gray-900 dark:text-gray-100 align-middle">
                                                                {decision.kind || "-"}
                                                            </td>
                                                        );
                                                    case 'alert':
                                                        return (
                                                            <td key={columnId} className="px-6 py-4 whitespace-nowrap text-sm">
                                                                {decision.detail.alert_id ? (
                                                                    renderAlertLink(decision)
                                                                ) : (
                                                                    <span className="text-gray-400">-</span>
                                                                )}
                                                            </td>
                                                        );
                                                    default:
                                                        return null;
                                                }
                                            })}
                                            {showDecisionActions && (
                                                <td className={`px-6 py-4 whitespace-nowrap text-right text-sm font-medium ${isExpired ? STICKY_ACTIONS_EXPIRED_CELL_CLASS_NAME : STICKY_ACTIONS_CELL_CLASS_NAME}`}>
                                                    <div className="flex items-center justify-end gap-2">
                                                        <ExternalLinksMenu
                                                            links={decisionLinksFor(decision)}
                                                            subject={t('components.externalLinks.subjectDecision', { id: decision.id })}
                                                        />
                                                        {canManageEnforcement && decision.value && (
                                                            <button
                                                                onClick={() => {
                                                                    setPendingDeleteErrorInfo(null);
                                                                    setPendingDeleteAction({ kind: "ip", ip: decision.value || "" });
                                                                }}
                                                                className="text-red-600 hover:text-red-900 dark:text-red-400 dark:hover:text-red-300 hover:bg-red-50 dark:hover:bg-red-900/20 transition-colors p-2 rounded-md relative z-10 cursor-pointer"
                                                                title={t('common.deleteAllForIp', { value: decision.value })}
                                                                aria-label={t('common.deleteAllForIp', { value: decision.value })}
                                                            >
                                                                <ShieldBan size={16} aria-hidden="true" />
                                                            </button>
                                                        )}
                                                        {canDeleteDecision && renderDeleteDecisionButton(decision, isExpired)}
                                                    </div>
                                                </td>
                                            )}
                                        </tr>
                                    );
                                })
                            )}
                            {loadingMore && visibleDecisions.length > 0 && (
                                <TableLoadingRow colSpan={decisionTableColSpan} label={t('pages.decisions.loadingMore')} />
                            )}
                        </tbody>
                    </table>
                </HorizontalScrollArea>
            </div>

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
                    {pendingDecisionId ? (
                        <>
                            {t('pages.decisions.deleteDecisionConfirmPrefix')} <span className="font-mono text-sm font-bold">#{pendingDecisionId}</span>? {t('common.actionCannotBeUndone')}
                        </>
                    ) : pendingIp ? (
                        <>
                            {t('common.deleteIpConfirmPrefix')} <span className="font-mono text-sm font-bold">{pendingIp}</span>? {t('common.actionCannotBeUndone')}
                        </>
                    ) : (
                        <>{t('pages.decisions.deleteSelectedConfirm', { count: selectedFilteredDecisionIds.length })}</>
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

            {showAddModal && (
                <AddDecisionModal
                    initialDecision={{ ip: "", duration: defaultDecisionDuration, reason: "manual" }}
                    defaultDuration={defaultDecisionDuration}
                    instances={instances}
                    multipleInstances={multipleInstances}
                    currentInstanceId={searchParams.get('instance') && searchParams.get('instance') !== 'all'
                        ? searchParams.get('instance')!
                        : undefined}
                    currentInstanceName={instanceNames[searchParams.get('instance') || '']}
                    defaultAllInstances={!searchParams.get('instance') || searchParams.get('instance') === 'all'}
                    onClose={() => setShowAddModal(false)}
                    onDecisionAdded={() => loadDecisions({ page: 1, refreshConfig: true, forceRefresh: true })}
                />
            )}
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
                table="decisions"
                columnPreferences={tableColumnPreferences.decisions}
                onClose={() => setShowColumnsModal(false)}
                hasCustomWidths={decisionColumnWidths.hasCustomWidths}
                onResetWidths={decisionColumnWidths.resetWidths}
                onSave={saveDecisionColumns}
            />
        </div >
    );
}
