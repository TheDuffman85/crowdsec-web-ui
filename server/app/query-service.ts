import type {
  AlertDecision,
  AlertDecisionSummary,
  AlertRecord,
  AlertSession,
  AlertSessionsResponse,
  DashboardStatsResponse,
  DashboardStatsTotals,
  DecisionListItem,
  FacetResponse,
  PaginatedResponse,
  SlimAlert,
} from '../../shared/contracts';
import { matchesIpSearchValue, type SearchNode } from '../../shared/search';
import { unspecifiedSourceSql } from '../../shared/source';
import type { RuntimeConfig } from '../config';
import type { AttackLocationResolver } from '../attack-location-geocoder';
import { addDashboardAttackLocationCoords } from '../dashboard-locations';
import type { CrowdsecDatabase } from '../database';
import type { NormalizedAlertRow, NormalizedDecisionRow } from '../normalized-record';
import type { DatabaseQueryWorker } from '../query-worker-client';
import { RecordTableBuilder, type RecordTable } from '../utils/record-table';
import { resolveDateRange } from './date-range';
import { createLookbackCondition, getInstanceLookback, getLongestLookback, getLookbackCutoffs } from './lookback';
import { createDashboardAlertSearch, createDashboardDecisionSearch } from './dashboard-search';
import { dashboardAlertRecordSchema, dashboardDecisionRecordSchema, dashboardInstanceTable } from './dashboard-record-tables';
import {
  addDashboardAlertBucketsFields,
  addDashboardAlertFields,
  addDashboardDecisionCountryFields,
  addDashboardDecisionFields,
  createDashboardBucketSeries,
  createDashboardDecisionPrimaries,
  DASHBOARD_TOP_LIST_LIMIT,
  getDashboardBucketKeyFromTimestamp,
} from './dashboard-stats';
import type {
  AlertExportKey,
  AlertListFilters,
  DashboardAlertStatsRecord,
  DashboardDecisionStatsRecord,
  DashboardStatsCache,
  DashboardStatsFilters,
  DecisionListFilters,
  FacetRequest,
  PageRequest,
} from './types';
import {
  decisionSearchReadsTableRow,
  isAlertSearchCoveredByFilterIndex,
  searchAstContainsField,
  type AlertCountIndexHint,
  type SqlCondition,
  type SqlWhere,
} from './search-sql';
import {
  ALERT_SESSION_SCAN_BATCH_SIZE,
  AlertSessionWalker,
  type AlertSessionScan,
  type AlertSessionScanRow,
} from './alert-sessions';

export interface QueryServiceState extends Record<string, any> {
  facetCacheVersion: number;
  dashboardStatsCacheVersion: number;
  dashboardStatsResponseVersion: number;
  cacheRefreshCompletedAt: string | null;
  lastDashboardStatsFilters: DashboardStatsFilters | null;
  lastDashboardStatsRequestedAt: number;
  refreshIntervalMs: number;
}

export interface QueryServiceDependencies extends Record<string, any> {
  config: RuntimeConfig;
  database: CrowdsecDatabase;
  queryWorker: DatabaseQueryWorker;
  analyticsQueryWorker: DatabaseQueryWorker;
  facetQueryWorker: DatabaseQueryWorker;
  attackLocationResolver: AttackLocationResolver;
  compileSearchNodeSql: typeof import('./search-sql').compileSearchNodeSql;
  dashboardAttackLocationData: typeof import('../dashboard-locations').dashboardAttackLocationData;
  decisionFromRow: typeof import('../normalized-record').decisionFromRow;
  state: QueryServiceState;
}

export function createQueryService(dependencies: QueryServiceDependencies) {
  const state = dependencies.state;
  const {
    ALERT_RECORD_COLUMNS,
    DECISION_RECORD_COLUMNS,
    FACET_CACHE_MAX_ENTRIES,
    analyticsQueryWorker,
    attackLocationResolver,
    addDashboardAttackLocation,
    addDashboardAlert,
    addDashboardAlertBuckets,
    addDashboardDecision,
    addDashboardDecisionCountry,
    addIpCondition,
    addLike,
    applySimulationModeToAlert,
    alertFieldCondition,
    alertFromRow,
    buildInstanceFacetLabelSql,
    compileSearchNodeSql,
    compileAlertSearch,
    compileDecisionSearch,
    config,
    createDashboardDecisionAccumulator,
    createDashboardStatsAccumulator,
    createSqlWhere,
    decisionSearchCanSplitDuplicateGroup,
    dashboardCountryList,
    dashboardIpList,
    dashboardMachineList,
    dashboardWorldMapData,
    database,
    decisionFieldCondition,
    decisionMachineIdSql,
    decisionMachineLabelSql,
    decisionFromRow,
    emptyAlertDecisionSummary,
    escapeLike,
    facetQueryWorker,
    decisionAlertMessageFreeTextCondition,
    freeTextSearchCondition,
    getAlertCountIndexHint,
    getAlertListFiltersFromValues,
    getAlertSourceValue,
    getAlertTargetSummary,
    getDashboardBucketKey,
    getDecisionListFiltersFromValues,
    getDecisionPageIndexHint,
    getEffectiveRequestTimeZoneValue,
    getSearchFacetSelection,
    getTimeZoneOffsetMs,
    jsonStringArraySql,
    instanceName,
    isAlertSimulated,
    isDecisionListItemExpired,
    likeParam,
    lookbackHours,
    markDuplicateDecisions,
    matchesAlertListFilters,
    matchesDashboardAlertFilters,
    matchesDashboardDecisionFilters,
    matchesDashboardSimulationFilter,
    matchesDecisionListFilters,
    normalizeAlertSimulated,
    normalizedMachineIdSql,
    normalizeDashboardCoordinate,
    normalizeDashboardCountryCode,
    normalizeDecisionSimulated,
    normalizeOrigin,
    parseRecordExtras,
    primaryInstance,
    publishCacheUpdate,
    queryWorker,
    readExtraString,
    readExtraStringArray,
    removeSearchField,
    resolveAlertReason,
    resolveAlertScenario,
    requiresDashboardAlertIpJoin,
    resolveMachineName,
    serializeSearchNode,
    targetFieldCondition,
    toDecisionListItem,
    toPaginatedResponse,
    toSlimAlert,
    topDashboardEntries,
    withAlertTargetSummary,
    withInstanceName,
    withoutAlertFacetFilter,
    withoutDecisionFacetFilter,
    delay,
    formatElapsedTime,
    dashboardAttackLocationData,
    DASHBOARD_INDEX_BATCH_SIZE,
    DASHBOARD_LOOP_YIELD_INTERVAL,
    FACET_MAX_LIMIT,
  } = dependencies;
  const decisionListCountCache = new Map<string, {
    validUntil: number;
    promise: Promise<{ unfilteredTotal: number; total: number }>;
  }>();
  const DECISION_LIST_COUNT_CACHE_MAX_ENTRIES = 100;
  const decisionListPageWindowCache = new Map<string, {
    validUntil: number;
    promise: Promise<DecisionPageWindow>;
  }>();
  const alertListCountCache = new Map<string, {
    validUntil: number;
    promise: Promise<{ count: number; validUntil: number }>;
  }>();
  const alertListPageWindowCache = new Map<string, {
    validUntil: number;
    promise: Promise<number[]>;
  }>();
  const alertSessionWindowCache = new Map<string, {
    validUntil: number;
    promise: Promise<AlertSessionWindow>;
  }>();
  const ALERT_LIST_CACHE_MAX_ENTRIES = 100;
  const ALERT_SESSION_CACHE_MAX_ENTRIES = 20;
  const ALERT_SESSION_MIN_WINDOW = 200;
  const ALERT_SESSION_WINDOW_GROWTH = 5;
  const ALERT_LIST_PAGE_WINDOW_PAGES = 20;
  const DECISION_LIST_PAGE_WINDOW_CACHE_MAX_ENTRIES = 100;
  const DECISION_LIST_PAGE_WINDOW_PAGES = 20;
  const DASHBOARD_CHANGE_JOURNAL_MAX_ENTRIES = 250_000;
  // Open dashboards ask again at least with every refresh, so older entries belong to closed ones.
  const DASHBOARD_CLIENT_TTL_MS = 10 * 60_000;
  const DASHBOARD_CLIENT_MAX_ENTRIES = 500;
  let activeAlertListQueries = 0;
  let activeDecisionListQueries = 0;
  const activeDashboardStatsResponses = new Map<string, Set<Promise<DashboardStatsResponse>>>();
  const activeDashboardStatsResponseControllers = new Map<string, Set<{
    key: string;
    controller: AbortController;
  }>>();
  /** The statistics each open dashboard asked for last, least recently active first. */
  const dashboardClientRequests = new Map<string, { responseScopeKey: string; requestKey: string; at: number }>();
  /** Filters waiting to be built per response scope, keyed by request. */
  const queuedDashboardStatsWarmFilters = new Map<string, Map<string, DashboardStatsFilters>>();
  const dashboardStatsWarmRunners = new Map<string, Promise<void>>();

/** IDs of the configured instances a query may read: all of them, or those of a limited user. */
function scopedInstanceIds(scopeInstanceIds?: string[]): string[] {
  const ids = config.instances.map((instance) => instance.id);
  return scopeInstanceIds ? ids.filter((id) => scopeInstanceIds.includes(id)) : ids;
}

/** Limits a query to the requested instance, or to every instance the user may see. */
function addInstanceScope(where: SqlWhere, instanceId: string, scopeInstanceIds?: string[], column = 'instance_id'): void {
  if (instanceId !== 'all') {
    // Routes reject hidden instances first; this keeps a missed check from reading one. The rows
    // of an instance removed from the configuration stay in the cache but are never read.
    if (!scopedInstanceIds(scopeInstanceIds).includes(instanceId)) where.add('0 = 1');
    else where.add(`${column} = ?`, instanceId);
    return;
  }
  const ids = scopedInstanceIds(scopeInstanceIds);
  if (ids.length === 0) where.add('0 = 1');
  else where.add(`${column} IN (${ids.map(() => '?').join(',')})`, ...ids);
}

/** The instances a query reads: the requested one, or every one the user may see. */
function queriedInstanceIds(filters: { instanceId: string; scopeInstanceIds?: string[] }): string[] {
  return filters.instanceId === 'all' ? scopedInstanceIds(filters.scopeInstanceIds) : [filters.instanceId];
}

/** Leaves out rows older than the lookback of their instance. */
function addLookback(where: SqlWhere, instanceIds: string[], now = Date.now()): void {
  const { sql, params } = createLookbackCondition(config, instanceIds, now);
  where.add(sql, ...params);
}

/** The same, but keeps decisions that are still active. */
function addDecisionLookback(where: SqlWhere, instanceIds: string[], now: string): void {
  const { sql, params } = createLookbackCondition(config, instanceIds, Date.now());
  where.add(`(${sql}) OR stop_at > ?`, ...params, now);
}

/**
 * Whether a scope selects every cached row. Rows of instances removed from the
 * configuration are still filtered out, but they are too few to seek past.
 */
function readsWholeCache(filters: { instanceId: string; scopeInstanceIds?: string[] }): boolean {
  return !filters.scopeInstanceIds && (filters.instanceId === 'all' || config.instances.length === 1);
}

/**
 * Key of the instances a dashboard stats index covers: one instance ID, `all`, or `set:` and the
 * IDs a limited user may see. Instance IDs contain neither `:` nor `,`.
 */
function dashboardIndexScope(filters: Pick<DashboardStatsFilters, 'instanceId' | 'scopeInstanceIds'>): string {
  if (filters.instanceId !== 'all') return filters.instanceId;
  return filters.scopeInstanceIds ? `set:${scopedInstanceIds(filters.scopeInstanceIds).join(',')}` : 'all';
}

function dashboardScopeInstanceIds(scope: string): string[] {
  if (scope === 'all') return scopedInstanceIds();
  if (scope.startsWith('set:')) return scopedInstanceIds(scope.slice('set:'.length).split(',').filter(Boolean));
  return [scope];
}

function addDashboardScope(where: SqlWhere, scope: string): void {
  if (scope === 'all' || scope.startsWith('set:')) {
    const ids = dashboardScopeInstanceIds(scope);
    if (ids.length === 0) where.add('0 = 1');
    else where.add(`instance_id IN (${ids.map(() => '?').join(',')})`, ...ids);
  } else if (!scopedInstanceIds().includes(scope)) {
    where.add('0 = 1');
  } else {
    where.add('instance_id = ?', scope);
  }
}

function dashboardScopeIncludes(scope: string, instanceId: string): boolean {
  return dashboardScopeInstanceIds(scope).includes(instanceId);
}

function trimMap<K, V>(map: Map<K, V>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

/**
 * Replaces an alert's decisions with their cached versions. The decision IDs are `instanceId`'s
 * upstream IDs; looking them up as internal IDs could find another instance's decisions, for
 * example those of an instance that was removed from the configuration.
 */
function hydrateAlertWithDecisions(alert: AlertRecord, instanceId: string): AlertRecord {
  const clone: AlertRecord = { ...alert };
  const decisions = Array.isArray(clone.decisions) ? clone.decisions : [];

  clone.decisions = decisions.map((decisionReference) => {
    const internalId = database.getDecisionInternalId(instanceId, decisionReference.id);
    const databaseDecision = internalId === null ? null : database.getDecisionById(internalId);
    return hydrateDecisionForAlert(databaseDecision ? decisionFromRow(databaseDecision) : decisionReference, clone);
  });

  clone.reason = resolveAlertReason(clone);
  clone.scenario = resolveAlertScenario(clone);
  clone.simulated = isAlertSimulated(clone);

  return clone;
}

function hydrateAlertWithDecisionsBatch(
  alert: AlertRecord,
  decisionRows: NormalizedDecisionRow[],
): AlertRecord {
  const clone: AlertRecord = { ...alert };
  const normalizedDecisions = decisionRows.length > 0
    ? decisionRows.map(decisionFromRow)
    : Array.isArray(clone.decisions) ? clone.decisions : [];
  clone.decisions = normalizedDecisions.map((decision: AlertDecision) => hydrateDecisionForAlert(decision, clone));

  clone.reason = resolveAlertReason(clone);
  clone.scenario = resolveAlertScenario(clone);
  clone.simulated = isAlertSimulated(clone);

  return clone;
}

/**
 * Hydrates stored alert rows with their decisions. Decisions are matched by the alert's internal ID:
 * instances can reuse an upstream alert ID, so that ID alone could attach another instance's decisions.
 */
function hydrateAlertsBatch(rows: NormalizedAlertRow[]): AlertRecord[] {
  const internalIds = rows.flatMap((row) => row.internal_id === undefined || row.internal_id === null ? [] : [row.internal_id]);
  const decisionsByInternalId = database.getDecisionDataByAlertInternalIds(internalIds);
  return rows.map((row) => hydrateAlertWithDecisionsBatch(
    alertFromRow(row),
    row.internal_id === undefined || row.internal_id === null ? [] : decisionsByInternalId.get(String(row.internal_id)) || [],
  ));
}

function hydrateDecisionForAlert(
  decision: AlertDecision & Record<string, unknown>,
  alert: AlertRecord,
): AlertDecision {
  const now = new Date();
  const stopAt = decision.stop_at ? new Date(decision.stop_at) : null;
  const isExpired = !stopAt || stopAt < now;
  let duration = decision.duration;
  if (stopAt && !isExpired) {
    const remainingMs = stopAt.getTime() - now.getTime();
    const hours = Math.floor(remainingMs / 3_600_000);
    const minutes = Math.floor((remainingMs % 3_600_000) / 60_000);
    const seconds = Math.floor((remainingMs % 60_000) / 1_000);
    duration = `${hours > 0 ? `${hours}h` : ''}${minutes > 0 || hours > 0 ? `${minutes}m` : ''}${seconds}s`;
  } else if (isExpired) {
    duration = '0s';
  }
  return {
    ...decision,
    stop_at: stopAt ? stopAt.toISOString() : decision.stop_at,
    duration,
    expired: isExpired,
    simulated: normalizeDecisionSimulated(decision, alert),
  };
}

function buildAlertListWhere(
  filters: AlertListFilters,
  searchAst: SearchNode | null,
): { baseWhere: SqlWhere; filteredWhere: SqlWhere; listCacheKey: string; instanceIds: string[] } {
  const instanceIds = queriedInstanceIds(filters);
  const baseWhere = createSqlWhere();
  addLookback(baseWhere, instanceIds);
  addInstanceScope(baseWhere, filters.instanceId, filters.scopeInstanceIds);
  if (!config.simulationsEnabled) {
    baseWhere.add('simulated = 0');
  }

  const filteredWhere = baseWhere.clone();
  addAlertSqlFilters(filteredWhere, filters);
  const searchWhere = compileAlertSearchSql(searchAst, filters);
  if (searchWhere) {
    filteredWhere.add(searchWhere.sql, ...searchWhere.params);
  }

  return {
    baseWhere,
    filteredWhere,
    instanceIds,
    listCacheKey: JSON.stringify({
      filters,
      search: searchAst ? serializeSearchNode(searchAst) : '',
      simulationsEnabled: config.simulationsEnabled,
    }),
  };
}

async function queryPaginatedAlerts(
  pageRequest: PageRequest,
  filters: AlertListFilters,
  searchAst: SearchNode | null,
  includeDecisions: boolean,
): Promise<PaginatedResponse<SlimAlert>> {
  activeAlertListQueries += 1;
  try {
    const { baseWhere, filteredWhere, listCacheKey, instanceIds } = buildAlertListWhere(filters, searchAst);
    const windowNumber = Math.floor((pageRequest.page - 1) / ALERT_LIST_PAGE_WINDOW_PAGES);
    const windowOffset = windowNumber * ALERT_LIST_PAGE_WINDOW_PAGES * pageRequest.pageSize;
    const windowLimit = ALERT_LIST_PAGE_WINDOW_PAGES * pageRequest.pageSize;
    const countsPromise = queryAlertListCounts(
      listCacheKey,
      baseWhere,
      filteredWhere,
      instanceIds,
      getAlertCountIndexHint(filters, searchAst, readsWholeCache(filters)),
    );
    const windowPromise = queryAlertPageWindow(
      `${listCacheKey}:${pageRequest.pageSize}:${windowNumber}`,
      filteredWhere,
      windowLimit,
      windowOffset,
      countsPromise,
    );
    // A cached window may be awaiting another request's counts.
    const [counts, internalIds] = await Promise.all([countsPromise, windowPromise]);
    const pageIndex = (pageRequest.page - 1) % ALERT_LIST_PAGE_WINDOW_PAGES;
    const pageInternalIds = internalIds.slice(
      pageIndex * pageRequest.pageSize,
      (pageIndex + 1) * pageRequest.pageSize,
    );
    const rows = await queryAlertRowsByInternalIds(pageInternalIds);
    const data = includeDecisions
      ? await buildFullSlimAlertList(rows)
      : await buildSlimAlertList(rows);

    return {
      data,
      pagination: {
        page: pageRequest.page,
        page_size: pageRequest.pageSize,
        total: counts.total,
        total_pages: Math.ceil(counts.total / pageRequest.pageSize),
        unfiltered_total: counts.unfilteredTotal,
      },
      selectable_ids: data.map((alert) => alert.id),
      ...(config.instances.length > 1 ? {
        selectable_refs: data.map((alert) => ({ instance_id: alert.instance_id || primaryInstance.id, id: alert.id })),
      } : {}),
    };
  } finally {
    activeAlertListQueries = Math.max(0, activeAlertListQueries - 1);
  }
}

type AlertListCounts = {
  total: number;
  unfilteredTotal: number;
  validUntil: number;
};

async function queryAlertListCounts(
  cacheKey: string,
  baseWhere: SqlWhere,
  filteredWhere: SqlWhere,
  instanceIds: string[],
  filteredIndexHint: AlertCountIndexHint,
): Promise<AlertListCounts> {
  // Without the parameters: the lookback boundaries among them move, which validUntil accounts for.
  const baseKey = JSON.stringify([baseWhere.toSql(), instanceIds]);
  const sameQuery = baseWhere.toSql() === filteredWhere.toSql()
    && JSON.stringify(baseWhere.params) === JSON.stringify(filteredWhere.params);
  const basePromise = cachedAlertCount(baseKey, baseWhere, instanceIds);
  const [base, filtered] = await Promise.all([
    basePromise,
    sameQuery ? basePromise : cachedAlertCount(cacheKey, filteredWhere, instanceIds, filteredIndexHint, 'filtered alert count'),
  ]);
  return {
    unfilteredTotal: base.count,
    total: filtered.count,
    validUntil: Math.min(base.validUntil, filtered.validUntil),
  };
}

function cachedAlertCount(
  cacheKey: string,
  where: SqlWhere,
  instanceIds: string[],
  indexHint: AlertCountIndexHint = '',
  label?: string,
) {
  const now = Date.now();
  const cached = alertListCountCache.get(cacheKey);
  if (cached && cached.validUntil > now) return cached.promise;
  if (cached) alertListCountCache.delete(cacheKey);

  const promise = queryAlertCountAndExpiry(where, instanceIds, indexHint, label).then(({ count, expiresAt }) => {
    const validUntil = Number.isFinite(expiresAt) ? Math.max(Date.now() + 1, expiresAt) : Number.POSITIVE_INFINITY;
    const entry = alertListCountCache.get(cacheKey);
    if (entry?.promise === promise) entry.validUntil = validUntil;
    return { count, validUntil };
  }).catch((error) => {
    if (alertListCountCache.get(cacheKey)?.promise === promise) {
      alertListCountCache.delete(cacheKey);
    }
    throw error;
  });
  alertListCountCache.set(cacheKey, { validUntil: Number.POSITIVE_INFINITY, promise });
  trimMap(alertListCountCache, ALERT_LIST_CACHE_MAX_ENTRIES);
  return promise;
}

/** Counts alerts, and tells when the first of them leaves the lookback of its instance. */
async function queryAlertCountAndExpiry(
  where: SqlWhere,
  instanceIds: string[],
  indexHint: AlertCountIndexHint = '',
  label = 'baseline alert count',
): Promise<{ count: number; expiresAt: number }> {
  type CountRow = { instance_id?: string; count: number; oldest_created_at: string | null };
  const columns = 'COUNT(*) AS count, MIN(created_at) AS oldest_created_at';
  const from = `FROM alerts ${indexHint} ${where.toSql()}`;
  const rows = getLookbackCutoffs(config, instanceIds, Date.now()).isMixed
    ? await queryWorker.all<CountRow>(`SELECT instance_id, ${columns} ${from} GROUP BY instance_id`, where.params, { label })
    : [await queryWorker.get<CountRow>(`SELECT ${columns} ${from}`, where.params, { label })];
  return {
    count: rows.reduce((total, row) => total + (Number(row.count) || 0), 0),
    expiresAt: Math.min(...rows.map((row) => (
      Date.parse(row.oldest_created_at ?? '') + getInstanceLookback(config, row.instance_id ?? instanceIds[0]).ms
    )).filter(Number.isFinite)),
  };
}

async function queryAlertPageWindow(
  cacheKey: string,
  where: SqlWhere,
  limit: number,
  offset: number,
  countsPromise: Promise<AlertListCounts>,
): Promise<number[]> {
  const now = Date.now();
  const cached = alertListPageWindowCache.get(cacheKey);
  if (cached && cached.validUntil > now) return cached.promise;
  if (cached) alertListPageWindowCache.delete(cacheKey);

  const promise = Promise.all([
    countsPromise,
    queryWorker.get<{ ids: string | null }>(`
      SELECT json_group_array(id) AS ids
      FROM (
        SELECT id
        FROM alerts
        ${where.toSql()}
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
      )
    `, [...where.params, limit, offset], { label: 'alert page IDs' }),
  ]).then(([counts, row]) => {
    const ids = JSON.parse(row.ids || '[]') as number[];
    const entry = alertListPageWindowCache.get(cacheKey);
    if (entry?.promise === promise) entry.validUntil = counts.validUntil;
    return ids;
  }).catch((error) => {
    if (alertListPageWindowCache.get(cacheKey)?.promise === promise) {
      alertListPageWindowCache.delete(cacheKey);
    }
    throw error;
  });
  alertListPageWindowCache.set(cacheKey, { validUntil: Number.POSITIVE_INFINITY, promise });
  trimMap(alertListPageWindowCache, ALERT_LIST_CACHE_MAX_ENTRIES);
  return promise;
}

async function queryAlertRowsByInternalIds(internalIds: number[]): Promise<NormalizedAlertRow[]> {
  if (internalIds.length === 0) return [];
  const rows: NormalizedAlertRow[] = [];
  for (let offset = 0; offset < internalIds.length; offset += 900) {
    const chunk = internalIds.slice(offset, offset + 900);
    rows.push(...await queryWorker.all<NormalizedAlertRow>(`
      SELECT ${ALERT_RECORD_COLUMNS}
      FROM alerts
      WHERE id IN (${chunk.map(() => '?').join(',')})
    `, chunk, { label: 'alert page rows' }));
  }
  const order = new Map(internalIds.map((id, index) => [String(id), index]));
  rows.sort((left, right) => (
    (order.get(String(left.internal_id)) ?? Number.MAX_SAFE_INTEGER)
    - (order.get(String(right.internal_id)) ?? Number.MAX_SAFE_INTEGER)
  ));
  return rows;
}

type AlertSessionWindow = {
  sessions: AlertSessionScan[];
  exhausted: boolean;
};

async function queryAlertSessions(
  pageRequest: PageRequest,
  filters: AlertListFilters,
  searchAst: SearchNode | null,
): Promise<AlertSessionsResponse> {
  activeAlertListQueries += 1;
  try {
    const { baseWhere, filteredWhere, listCacheKey, instanceIds } = buildAlertListWhere(filters, searchAst);
    const countsPromise = queryAlertListCounts(
      listCacheKey,
      baseWhere,
      filteredWhere,
      instanceIds,
      getAlertCountIndexHint(filters, searchAst, readsWholeCache(filters)),
    );
    const offset = (pageRequest.page - 1) * pageRequest.pageSize;
    let windowSize = ALERT_SESSION_MIN_WINDOW;
    while (windowSize < offset + pageRequest.pageSize) windowSize *= ALERT_SESSION_WINDOW_GROWTH;

    const windowPromise = queryAlertSessionWindow(`${listCacheKey}:${windowSize}`, filteredWhere, windowSize, countsPromise);
    const [counts, window] = await Promise.all([countsPromise, windowPromise]);

    return {
      data: await buildAlertSessions(window.sessions.slice(offset, offset + pageRequest.pageSize)),
      pagination: {
        page: pageRequest.page,
        page_size: pageRequest.pageSize,
        has_more: window.sessions.length > offset + pageRequest.pageSize || !window.exhausted,
        total_alerts: counts.total,
        unfiltered_total_alerts: counts.unfilteredTotal,
      },
    };
  } finally {
    activeAlertListQueries = Math.max(0, activeAlertListQueries - 1);
  }
}

async function queryAlertSessionWindow(
  cacheKey: string,
  where: SqlWhere,
  windowSize: number,
  countsPromise: Promise<AlertListCounts>,
): Promise<AlertSessionWindow> {
  const now = Date.now();
  const cached = alertSessionWindowCache.get(cacheKey);
  if (cached && cached.validUntil > now) return cached.promise;
  if (cached) alertSessionWindowCache.delete(cacheKey);

  const promise = Promise.all([
    countsPromise,
    scanAlertSessions(where, windowSize),
  ]).then(([counts, window]) => {
    const entry = alertSessionWindowCache.get(cacheKey);
    if (entry?.promise === promise) entry.validUntil = counts.validUntil;
    return window;
  }).catch((error) => {
    if (alertSessionWindowCache.get(cacheKey)?.promise === promise) {
      alertSessionWindowCache.delete(cacheKey);
    }
    throw error;
  });
  alertSessionWindowCache.set(cacheKey, { validUntil: Number.POSITIVE_INFINITY, promise });
  trimMap(alertSessionWindowCache, ALERT_SESSION_CACHE_MAX_ENTRIES);
  return promise;
}

// Reads short batches on the isolated facet worker, so list pages keep their own
// workers, and stops as soon as enough sessions are complete instead of ranking
// the whole result set.
async function scanAlertSessions(where: SqlWhere, windowSize: number): Promise<AlertSessionWindow> {
  const walker = new AlertSessionWalker(windowSize);
  let cursor: { createdAt: string; id: number } | null = null;

  while (walker.completeCount < windowSize || !walker.hasMore) {
    // Most IPs occur only once. Start small and use full batches if bursts
    // or a dense half-hour window require a longer scan.
    const batchSize = walker.completeCount === windowSize
      ? 1
      : cursor ? ALERT_SESSION_SCAN_BATCH_SIZE : Math.min(windowSize * 2, ALERT_SESSION_SCAN_BATCH_SIZE);
    const batchWhere = where.clone();
    if (cursor) {
      batchWhere.add('created_at <= ?', cursor.createdAt);
      batchWhere.add('NOT (created_at = ? AND id >= ?)', cursor.createdAt, cursor.id);
    }
    const rows: AlertSessionScanRow[] = await facetQueryWorker.all<AlertSessionScanRow>(`
      SELECT id, instance_id, created_at, source_ip, source_scope, simulated, kind, scenario, target,
        stop_at, machine_id, machine_alias
      FROM alerts
      ${batchWhere.toSql()}
      ORDER BY created_at DESC, id DESC
      LIMIT ?
    `, [...batchWhere.params, batchSize], { label: 'alert session scan' });

    for (const row of rows) walker.add(row);
    if (rows.length < batchSize) {
      walker.finish();
      return { sessions: walker.toScans(), exhausted: !walker.hasMore };
    }

    const last = rows[rows.length - 1];
    cursor = { createdAt: last.created_at, id: last.id };
    walker.advanceTo(last.created_at);
  }

  return { sessions: walker.toScans(), exhausted: false };
}

// The IDs travel in a Decisions page URL, which has to stay short enough for proxies.
const MAX_SESSION_DECISION_ALERT_IDS = 500;

// Decisions are read for the requested page only, because their active and expired
// counts change with time and cannot be cached with the session window.
async function buildAlertSessions(scans: AlertSessionScan[]): Promise<AlertSession[]> {
  const rows = await queryAlertRowsByInternalIds(scans.map((scan) => scan.latestAlertId));
  const alertIds = scans.flatMap((scan) => scan.alertIds);
  const summariesByAlertId = await queryAlertDecisionSummariesInChunks(alertIds);
  const scansByLatestAlertId = new Map(scans.map((scan) => [String(scan.latestAlertId), scan]));
  const sessionSummaries = new Map<string, AlertDecisionSummary>(scans.map((scan) => [
    String(scan.latestAlertId),
    mergeAlertDecisionSummaries(scan.alertIds.map((id) => summariesByAlertId.get(String(id)))),
  ]));
  const latestAlerts = await buildSlimAlertList(rows, sessionSummaries);
  const upstreamIdsWithDecisions = await queryAlertUpstreamIdsWithDecisions(alertIds);

  return latestAlerts.flatMap((latest, index) => {
    const scan = scansByLatestAlertId.get(String(rows[index]?.internal_id));
    if (!scan) return [];
    return [{
      key: scan.key,
      alert_count: scan.alertCount,
      first_seen: scan.firstSeen,
      last_seen: scan.lastSeen,
      ended_at: scan.endedAt,
      machine: scan.machine,
      scenario_groups: scan.scenarioGroups,
      scenario_count: scan.scenarioCount,
      targets: scan.targets,
      target_count: scan.targetCount,
      decision_summary_partial: scan.alertIds.length < scan.alertCount,
      decision_alert_ids: scan.alertIds
        .flatMap((id) => upstreamIdsWithDecisions.get(String(id)) ?? [])
        .slice(0, MAX_SESSION_DECISION_ALERT_IDS),
      latest,
    }];
  });
}

async function queryAlertUpstreamIdsWithDecisions(alertIds: number[]): Promise<Map<string, string>> {
  const upstreamIds = new Map<string, string>();
  for (let offset = 0; offset < alertIds.length; offset += 900) {
    const chunk = alertIds.slice(offset, offset + 900);
    const rows = await queryWorker.all<{ alert_id: string | number; alert_upstream_id: string | number | null }>(`
      SELECT DISTINCT alert_id, alert_upstream_id
      FROM decisions
      WHERE alert_id IN (${chunk.map(() => '?').join(',')})
    `, chunk);
    for (const row of rows) {
      if (row.alert_upstream_id !== null) upstreamIds.set(String(row.alert_id), String(row.alert_upstream_id));
    }
  }
  return upstreamIds;
}

async function queryAlertDecisionSummariesInChunks(alertIds: number[]): Promise<Map<string, AlertDecisionSummary>> {
  const summaries = new Map<string, AlertDecisionSummary>();
  // queryAlertDecisionSummaries reads the whole table above this size.
  for (let offset = 0; offset < alertIds.length; offset += 900) {
    const chunk = await queryAlertDecisionSummaries(alertIds.slice(offset, offset + 900));
    for (const [alertId, summary] of chunk) summaries.set(alertId, summary);
  }
  return summaries;
}

function mergeAlertDecisionSummaries(summaries: Array<AlertDecisionSummary | undefined>): AlertDecisionSummary {
  const merged = emptyAlertDecisionSummary();
  const origins = new Set<string>();
  for (const summary of summaries) {
    if (!summary) continue;
    merged.active_count += summary.active_count;
    merged.expired_count += summary.expired_count;
    merged.simulated_active_count += summary.simulated_active_count;
    merged.simulated_expired_count += summary.simulated_expired_count;
    for (const origin of summary.origins) origins.add(origin);
  }
  merged.origins = [...origins].sort((left, right) => left.localeCompare(right));
  return merged;
}

async function buildFullSlimAlertList(rows: NormalizedAlertRow[]): Promise<SlimAlert[]> {
  const internalIds = rows.map((row) => row.internal_id).filter((id): id is string | number => id !== undefined);
  const decisionsByInternalId = new Map<string, NormalizedDecisionRow[]>();
  for (let offset = 0; offset < internalIds.length; offset += 900) {
    const chunk = internalIds.slice(offset, offset + 900);
    const placeholders = chunk.map(() => '?').join(',');
    const decisionRows = await queryWorker.all<NormalizedDecisionRow & { internal_alert_id: string | number }>(`
      SELECT ${DECISION_RECORD_COLUMNS}, alert_id AS internal_alert_id
      FROM decisions
      WHERE alert_id IN (${placeholders})
      ORDER BY created_at DESC, id DESC
    `, chunk);
    for (const decision of decisionRows) {
      const key = String(decision.internal_alert_id);
      const list = decisionsByInternalId.get(key) || [];
      list.push(decision);
      decisionsByInternalId.set(key, list);
    }
  }
  return enrichAlertLocations(rows.map((row) => hydrateAlertWithDecisionsBatch(
    alertFromRow(row),
    decisionsByInternalId.get(String(row.internal_id)) || [],
  ))
    .map(withInstanceName)
    .map((alert) => applySimulationModeToAlert(alert, config.simulationsEnabled))
    .filter((alert): alert is AlertRecord => alert !== null)
    .map(toSlimAlert));
}

async function buildSlimAlertList(
  rows: NormalizedAlertRow[],
  knownDecisionSummaries?: Map<string, AlertDecisionSummary>,
): Promise<SlimAlert[]> {
  const internalIds = rows.map((row) => row.internal_id).filter((id): id is string | number => id !== undefined);
  const decisionSummaries = knownDecisionSummaries ?? await queryAlertDecisionSummaries(internalIds);
  return enrichAlertLocations(rows.map(alertFromRow)
    .map(withInstanceName)
    .map((alert) => applySimulationModeToAlert(alert, config.simulationsEnabled))
    .filter((alert): alert is AlertRecord => alert !== null)
    .map((alert, index) => ({
      ...toSlimAlert(alert),
      decisions: [],
      decision_summary: decisionSummaries.get(String(rows[index]?.internal_id)) || emptyAlertDecisionSummary(),
    })));
}

async function queryAlertDecisionSummaries(
  alertIds: Array<string | number>,
  instanceId?: string,
): Promise<Map<string, AlertDecisionSummary>> {
  const summaries = new Map<string, AlertDecisionSummary>();
  if (alertIds.length === 0) return summaries;

  const now = new Date().toISOString();
  const filterByAlertIds = alertIds.length <= 900;
  const where = createSqlWhere();
  if (filterByAlertIds) where.add(`alert_id IN (${alertIds.map(() => '?').join(', ')})`, ...alertIds);
  if (instanceId !== undefined) where.add('instance_id = ?', instanceId);
  const rows = await queryWorker.all<{
    alert_id: string | number;
    origin?: string | null;
    simulated?: number | boolean | null;
    active_count: number;
    expired_count: number;
  }>(`
    SELECT alert_id, origin, simulated,
      SUM(CASE WHEN stop_at > ? THEN 1 ELSE 0 END) AS active_count,
      SUM(CASE WHEN stop_at <= ? THEN 1 ELSE 0 END) AS expired_count
    FROM decisions INDEXED BY idx_decisions_alert_summary
    ${where.toSql()}
    GROUP BY alert_id, origin, simulated
  `, [now, now, ...where.params]);

  const originsByAlertId = new Map<string, Set<string>>();
  for (const row of rows) {
    const simulated = row.simulated === true || row.simulated === 1;
    if (!config.simulationsEnabled && simulated) continue;

    const alertId = String(row.alert_id);
    const summary = summaries.get(alertId) || emptyAlertDecisionSummary();
    const activeCount = Number(row.active_count) || 0;
    const expiredCount = Number(row.expired_count) || 0;
    summary.active_count += activeCount;
    summary.expired_count += expiredCount;
    if (simulated) {
      summary.simulated_active_count += activeCount;
      summary.simulated_expired_count += expiredCount;
    }
    summaries.set(alertId, summary);

    const origin = normalizeOrigin(row.origin);
    if (origin) {
      const origins = originsByAlertId.get(alertId) || new Set<string>();
      origins.add(origin);
      originsByAlertId.set(alertId, origins);
    }
  }

  for (const [alertId, origins] of originsByAlertId) {
    const summary = summaries.get(alertId);
    if (summary) summary.origins = [...origins].sort((left, right) => left.localeCompare(right));
  }
  return summaries;
}

type DecisionQueryRow = NormalizedDecisionRow & {
  is_duplicate?: number;
  alert_kind?: string | null;
  alert_message?: string | null;
  latitude?: number | null;
  longitude?: number | null;
};

type DecisionPageWindow = {
  internalIds: string[];
  total: number;
  unfilteredTotal: number;
  validUntil: number;
};

async function queryPaginatedDecisions(
  pageRequest: PageRequest,
  filters: DecisionListFilters,
  searchAst: SearchNode | null,
  includeExpired: boolean,
): Promise<PaginatedResponse<DecisionListItem>> {
  activeDecisionListQueries += 1;
  try {
    const now = new Date().toISOString();
    const query = buildDecisionListQuery(
      filters, searchAst, includeExpired, now,
      await pickDecisionCandidateSource(filters, searchAst, includeExpired, now),
    );
    const countCacheKey = includeExpired && !filters.expiresWithinMs
      ? null
      : JSON.stringify({
        filters,
        expiresThrough: query.expiresThrough,
        search: searchAst ? serializeSearchNode(searchAst) : '',
        simulationsEnabled: config.simulationsEnabled,
      });

    let counts: { unfilteredTotal: number; total: number };
    let rows: DecisionQueryRow[];
    if (query.pageCteSql) {
      const window = await queryDynamicDecisionPageWindow(
        query,
        pageRequest,
        now,
        countCacheKey,
      );
      const pageIndex = (pageRequest.page - 1) % DECISION_LIST_PAGE_WINDOW_PAGES;
      const pageInternalIds = window.internalIds.slice(
        pageIndex * pageRequest.pageSize,
        (pageIndex + 1) * pageRequest.pageSize,
      );
      rows = await queryDecisionRowsByInternalIds(pageInternalIds, query.dynamicDedup ? '0' : '(is_duplicate = 1)', filters);
      counts = {
        total: window.total,
        unfilteredTotal: window.unfilteredTotal,
      };
    } else {
      const offset = (pageRequest.page - 1) * pageRequest.pageSize;
      // Without other filters, the first rows in expiry order are the page. Counts and
      // facets scan the whole range and benefit from the covering index instead.
      const pageFromSql = query.expiresThrough
        ? 'decisions AS decisions INDEXED BY idx_decisions_stop_at'
        : query.fromSql;
      [counts, rows] = await Promise.all([
        queryDecisionListCounts(query, now, countCacheKey),
        queryWorker.all<DecisionQueryRow>(`
          SELECT ${DECISION_RECORD_COLUMNS}, (is_duplicate = 1) AS is_duplicate,
            (SELECT kind FROM alerts WHERE alerts.id = decisions.alert_id) AS alert_kind,
            (SELECT message FROM alerts WHERE alerts.id = decisions.alert_id) AS alert_message,
            (SELECT latitude FROM alerts WHERE alerts.id = decisions.alert_id) AS latitude,
            (SELECT longitude FROM alerts WHERE alerts.id = decisions.alert_id) AS longitude
          FROM ${pageFromSql}
          ${query.outerWhereSql}
          ORDER BY ${query.orderBy}
          LIMIT ? OFFSET ?
        `, [...query.params, pageRequest.pageSize, offset]),
      ]);
    }

    const data = await buildDecisionListItems(rows, includeExpired);

    return {
      data,
      pagination: {
        page: pageRequest.page,
        page_size: pageRequest.pageSize,
        total: counts.total,
        total_pages: Math.ceil(counts.total / pageRequest.pageSize),
        unfiltered_total: counts.unfilteredTotal,
        ...(query.expiresThrough ? { as_of: now } : {}),
      },
      selectable_ids: data
        .filter((decision) => !isDecisionListItemExpired(decision))
        .map((decision) => decision.id),
      ...(config.instances.length > 1 ? {
        selectable_refs: data
          .filter((decision) => !isDecisionListItemExpired(decision))
          .map((decision) => ({ instance_id: decision.instance_id || primaryInstance.id, id: decision.id })),
      } : {}),
    };
  } finally {
    activeDecisionListQueries = Math.max(0, activeDecisionListQueries - 1);
  }
}

async function buildDecisionListItems(rows: DecisionQueryRow[], includeExpired: boolean): Promise<DecisionListItem[]> {
  const alertCoordinates = new Map<string, { latitude: number; longitude: number }>();
  const decisions = rows.map((row) => {
    const decision = decisionFromRow(row);
    if (row.alert_kind) decision.kind = row.alert_kind;
    if (row.alert_message) decision.message = row.alert_message;
    decision.instance_name = instanceName(String(decision.instance_id || primaryInstance.id));
    const latitude = normalizeDashboardCoordinate(row.latitude, -90, 90);
    const longitude = normalizeDashboardCoordinate(row.longitude, -180, 180);
    if (row.alert_id !== undefined && row.alert_id !== null && latitude !== undefined && longitude !== undefined) {
      alertCoordinates.set(alertLocationKey(row.instance_id, row.alert_id), { latitude, longitude });
    }
    decision.is_duplicate = row.is_duplicate === 1;
    return toDecisionListItem(decision, includeExpired);
  });
  return enrichDecisionLocations(decisions, alertCoordinates);
}

/**
 * Every alert that matches list filters, newest first. An export reads them once and then loads
 * the rows in batches, so a sync during the download cannot shift, repeat, or reorder rows; rows
 * deleted meanwhile are left out.
 *
 * Alerts are named by instance and upstream ID, not by internal ID, so that what is read later
 * can only ever be the same alert, whatever happened to the cache during a long download.
 */
async function queryAlertExportKeys(filters: AlertListFilters, searchAst: SearchNode | null): Promise<AlertExportKey[]> {
  const { filteredWhere } = buildAlertListWhere(filters, searchAst);
  const row = await queryWorker.get<{ keys: string | null }>(`
    SELECT json_group_array(json_array(instance_id, upstream_id)) AS keys
    FROM (
      SELECT instance_id, upstream_id
      FROM alerts
      ${filteredWhere.toSql()}
      ORDER BY created_at DESC, id DESC
    )
  `, filteredWhere.params, { label: 'alert export keys' });
  return JSON.parse(row.keys || '[]') as AlertExportKey[];
}

/**
 * One batch of an alert export: the list items and, for their nested data, the cached records.
 * Only instances in the scope of `filters` are read, whatever the keys name.
 */
async function queryAlertExportBatch(
  keys: AlertExportKey[],
  filters: AlertListFilters,
): Promise<Array<{ item: SlimAlert; record: AlertRecord }>> {
  const upstreamIdsByInstance = new Map<string, string[]>(
    scopedInstanceIds(filters.scopeInstanceIds).map((instanceId) => [instanceId, []]),
  );
  for (const [instanceId, upstreamId] of keys) upstreamIdsByInstance.get(instanceId)?.push(upstreamId);

  // A history sync writes while requests read, so the decisions, which are found by internal ID,
  // are limited to the alert's instance too.
  const summaries = new Map<string, AlertDecisionSummary>();
  const rows = (await Promise.all([...upstreamIdsByInstance].map(async ([instanceId, upstreamIds]) => {
    if (upstreamIds.length === 0) return [];
    const instanceRows = await queryWorker.all<NormalizedAlertRow>(`
      SELECT ${ALERT_RECORD_COLUMNS}
      FROM alerts
      WHERE instance_id = ? AND upstream_id IN (${upstreamIds.map(() => '?').join(',')})
    `, [instanceId, ...upstreamIds], { label: 'alert export rows' });
    const internalIds = instanceRows.map((row) => row.internal_id).filter((id): id is string | number => id !== undefined);
    for (const [id, summary] of await queryAlertDecisionSummaries(internalIds, instanceId)) summaries.set(id, summary);
    return instanceRows;
  }))).flat();
  const order = new Map(keys.map(([instanceId, upstreamId], index) => [alertLocationKey(instanceId, upstreamId), index]));
  const position = (row: NormalizedAlertRow) => order.get(alertLocationKey(row.instance_id, row.id)) ?? Number.MAX_SAFE_INTEGER;
  rows.sort((left, right) => position(left) - position(right));

  const recordKey = (alert: { instance_id?: string; id: string | number }) => alertLocationKey(alert.instance_id, alert.id);
  const records = new Map(rows.map((row) => {
    const record: AlertRecord = alertFromRow(row);
    return [recordKey(record), record];
  }));
  return (await buildSlimAlertList(rows, summaries)).map((item) => ({ item, record: records.get(recordKey(item))! }));
}

/**
 * The internal IDs of every decision that matches list filters, in list order, with the duplicates
 * and expired decisions the list would show.
 */
async function queryDecisionExportIds(
  filters: DecisionListFilters,
  searchAst: SearchNode | null,
  includeExpired: boolean,
): Promise<string[]> {
  const now = new Date().toISOString();
  const query = buildDecisionListQuery(
    filters, searchAst, includeExpired, now,
    await pickDecisionCandidateSource(filters, searchAst, includeExpired, now),
  );
  const row = await queryWorker.get<{ ids: string | null }>(`
    ${query.cteSql}
    SELECT json_group_array(id) AS ids
    FROM (
      SELECT decisions.id AS id
      FROM ${query.fromSql}
      ${query.outerWhereSql}
      ORDER BY ${query.orderBy}
    )
  `, query.params, { label: 'decision export IDs' });
  return (JSON.parse(row.ids || '[]') as Array<string | number>).map(String);
}

/**
 * One batch of a decision export. `filters` tell whether duplicates can be among the IDs, and
 * limit the batch to the instances in their scope.
 */
async function queryDecisionExportBatch(
  internalIds: string[],
  filters: DecisionListFilters,
): Promise<DecisionListItem[]> {
  // Without duplicates every row is the one its group is listed as, whatever its stored flag says.
  const rows = await queryDecisionRowsByInternalIds(internalIds, filters.showDuplicates ? '(is_duplicate = 1)' : '0', filters);
  return buildDecisionListItems(rows, true);
}

async function queryDecisionRowsByInternalIds(
  internalIds: string[],
  isDuplicateSql: '0' | '(is_duplicate = 1)',
  filters: DecisionListFilters,
): Promise<DecisionQueryRow[]> {
  if (internalIds.length === 0) return [];
  const where = createSqlWhere();
  where.add(`decisions.id IN (${internalIds.map(() => '?').join(',')})`, ...internalIds);
  // The unary `+` keeps SQLite on the primary key instead of an instance index.
  addInstanceScope(where, filters.instanceId, filters.scopeInstanceIds, '+decisions.instance_id');
  return queryWorker.all<DecisionQueryRow>(`
    SELECT ${DECISION_RECORD_COLUMNS}, ${isDuplicateSql} AS is_duplicate,
      (SELECT kind FROM alerts WHERE alerts.id = decisions.alert_id) AS alert_kind,
      (SELECT message FROM alerts WHERE alerts.id = decisions.alert_id) AS alert_message,
      (SELECT latitude FROM alerts WHERE alerts.id = decisions.alert_id) AS latitude,
      (SELECT longitude FROM alerts WHERE alerts.id = decisions.alert_id) AS longitude
    FROM decisions AS decisions
    ${where.toSql()}
    ORDER BY ${decisionListOrder(filters)}
  `, where.params);
}

async function queryDynamicDecisionPageWindow(
  query: ReturnType<typeof buildDecisionListQuery>,
  pageRequest: PageRequest,
  now: string,
  countCacheKey: string | null,
): Promise<DecisionPageWindow> {
  const nowTimestamp = Date.parse(now);
  const windowStartPage = Math.floor((pageRequest.page - 1) / DECISION_LIST_PAGE_WINDOW_PAGES)
    * DECISION_LIST_PAGE_WINDOW_PAGES + 1;
  const windowOffset = (windowStartPage - 1) * pageRequest.pageSize;
  const windowLimit = DECISION_LIST_PAGE_WINDOW_PAGES * pageRequest.pageSize;
  const windowCacheKey = JSON.stringify({
    countCacheKey,
    pageSize: pageRequest.pageSize,
    windowStartPage,
    includeExpired: countCacheKey === null,
  });

  if (countCacheKey) {
    const cached = decisionListPageWindowCache.get(windowCacheKey);
    if (cached && cached.validUntil > nowTimestamp) {
      decisionListPageWindowCache.delete(windowCacheKey);
      decisionListPageWindowCache.set(windowCacheKey, cached);
      return cached.promise;
    }
    decisionListPageWindowCache.delete(windowCacheKey);
  }

  const promise = Promise.all([
    queryWorker.get<{
      count: number;
      next_expiration: string | null;
      internal_ids_json: string;
    }>(`
      ${query.pageCteSql}
      SELECT
        (SELECT COUNT(*) FROM filtered_decisions) AS count,
        (SELECT MIN(stop_at) FROM filtered_decisions) AS next_expiration,
        COALESCE((
          SELECT json_group_array(id)
          FROM (
            SELECT id
            FROM filtered_decisions AS decisions
            ORDER BY ${query.orderBy}
            LIMIT ? OFFSET ?
          )
        ), '[]') AS internal_ids_json
    `, [...query.params, windowLimit, windowOffset], { label: 'filtered decision page window' }),
    queryWorker.get<{ count: number; next_expiration: string | null }>(`
      SELECT COUNT(*) AS count, MIN(stop_at) AS next_expiration
      FROM decisions
      ${query.baseWhere.toSql()}
    `, query.baseWhere.params, { label: 'unfiltered decision count' }),
  ]).then(([filtered, unfiltered]) => {
    const expirationTimestamps = [filtered.next_expiration, unfiltered.next_expiration]
      .map((value) => value ? Date.parse(value) : Number.POSITIVE_INFINITY)
      .filter((value) => Number.isFinite(value) && value > nowTimestamp);
    const validUntil = countCacheKey && expirationTimestamps.length > 0
      ? Math.min(...expirationTimestamps)
      : countCacheKey ? Number.POSITIVE_INFINITY : nowTimestamp;
    let parsedIds: unknown = [];
    try {
      parsedIds = JSON.parse(filtered.internal_ids_json || '[]');
    } catch {
      parsedIds = [];
    }
    const result = {
      internalIds: Array.isArray(parsedIds)
        ? parsedIds
          .filter((id): id is string | number => typeof id === 'string' || typeof id === 'number')
          .map(String)
        : [],
      total: Number(filtered.count || 0),
      unfilteredTotal: Number(unfiltered.count || 0),
      validUntil,
    };
    if (countCacheKey) {
      decisionListCountCache.set(countCacheKey, {
        validUntil,
        promise: Promise.resolve({
          total: result.total,
          unfilteredTotal: result.unfilteredTotal,
        }),
      });
      trimDecisionListCaches();
    }
    return result;
  }).catch((error) => {
    if (countCacheKey) {
      decisionListPageWindowCache.delete(windowCacheKey);
      decisionListCountCache.delete(countCacheKey);
    }
    throw error;
  });

  if (countCacheKey) {
    const entry = {
      validUntil: Number.POSITIVE_INFINITY,
      promise,
    };
    decisionListPageWindowCache.set(windowCacheKey, entry);
    void promise.then((result) => {
      if (decisionListPageWindowCache.get(windowCacheKey) === entry) {
        entry.validUntil = result.validUntil;
      }
    }, () => {
      // The caller handles the failure. Without a handler this second branch
      // would report it as unhandled, which ends the Node process.
    });
    trimDecisionListCaches();
  }
  return promise;
}

function trimDecisionListCaches(): void {
  while (decisionListCountCache.size > DECISION_LIST_COUNT_CACHE_MAX_ENTRIES) {
    const oldestKey = decisionListCountCache.keys().next().value;
    if (oldestKey) decisionListCountCache.delete(oldestKey);
    else break;
  }
  while (decisionListPageWindowCache.size > DECISION_LIST_PAGE_WINDOW_CACHE_MAX_ENTRIES) {
    const oldestKey = decisionListPageWindowCache.keys().next().value;
    if (oldestKey) decisionListPageWindowCache.delete(oldestKey);
    else break;
  }
}

/**
 * How a decision search that needs the table row of each candidate reads them:
 * `table` in table order, `active` by seeking the unexpired ones, or `planner`.
 */
type DecisionCandidateSource = 'planner' | 'table' | 'active';

// Above this share of unexpired decisions, reading the whole table is cheaper
// than looking each of them up.
const DECISION_TABLE_READ_MIN_ACTIVE_SHARE = 0.25;
const ACTIVE_DECISION_SHARE_TTL_MS = 60_000;
let activeDecisionShare: { validUntil: number; promise: Promise<number> } | null = null;

function queryActiveDecisionShare(now: string): Promise<number> {
  const nowTimestamp = Date.now();
  if (activeDecisionShare && activeDecisionShare.validUntil > nowTimestamp) return activeDecisionShare.promise;
  const promise = queryWorker.get<{ active: number; total: number }>(`
    SELECT (SELECT COUNT(*) FROM decisions WHERE stop_at > ?) AS active,
      (SELECT COUNT(*) FROM decisions) AS total
  `, [now], { label: 'active decision share' })
    .then((row) => row.total > 0 ? row.active / row.total : 0)
    // It only picks between two ways of reading the same rows.
    .catch(() => 0);
  activeDecisionShare = { validUntil: nowTimestamp + ACTIVE_DECISION_SHARE_TTL_MS, promise };
  return promise;
}

/**
 * The planner has no statistics and reads the candidates through an index of the
 * instance, which looks up every decision, expired ones included.
 */
async function pickDecisionCandidateSource(
  filters: DecisionListFilters,
  searchAst: SearchNode | null,
  includeExpired: boolean,
  now: string,
): Promise<DecisionCandidateSource> {
  if (
    !decisionSearchReadsTableRow(searchAst)
    || searchAstContainsField(searchAst, 'id', 'alert', 'date', 'ip')
    || filters.alertIds.length > 0
    || filters.dateStart || filters.dateEnd
    || filters.ip || filters.country || filters.scenario || filters.as || filters.target
  ) return 'planner';
  if (readsWholeCache(filters)) {
    // The cache holds little besides decisions of the window and unexpired ones.
    if (includeExpired) return 'table';
    if (await queryActiveDecisionShare(now) >= DECISION_TABLE_READ_MIN_ACTIVE_SHARE) return 'table';
  }
  return includeExpired ? 'planner' : 'active';
}

function decisionListOrder(filters: DecisionListFilters): string {
  return filters.expiresWithinMs
    ? 'decisions.stop_at ASC, decisions.id DESC'
    : 'decisions.created_at DESC, decisions.id DESC';
}

function buildDecisionListQuery(
  filters: DecisionListFilters,
  searchAst: SearchNode | null,
  includeExpired: boolean,
  now: string,
  candidateSource: DecisionCandidateSource = 'planner',
): {
  baseWhere: SqlWhere;
  filteredWhere: SqlWhere;
  cteSql: string;
  /** Set when pages are read from a window of matching IDs; defines `filtered_decisions`. */
  pageCteSql: string;
  expiresThrough?: string;
  fromSql: string;
  countFromSql: string;
  /** Table the duplicate ranking reads its candidates from. */
  candidatesSql: string;
  outerWhereSql: string;
  orderBy: string;
  params: unknown[];
  dynamicDedup: boolean;
} {
  const baseWhere = createSqlWhere();
  addInstanceScope(baseWhere, filters.instanceId, filters.scopeInstanceIds);
  const effectiveIncludeExpired = includeExpired && !filters.expiresWithinMs;
  if (effectiveIncludeExpired) {
    addDecisionLookback(baseWhere, queriedInstanceIds(filters), now);
  } else {
    baseWhere.add('stop_at > ?', now);
  }
  if (!config.simulationsEnabled) {
    baseWhere.add('simulated = 0');
  }

  const dynamicDedup = !filters.showDuplicates
    && decisionFiltersCanSplitDuplicateGroup(filters, searchAst, effectiveIncludeExpired);
  const filteredWhere = baseWhere.clone();
  const orderBy = decisionListOrder(filters);
  // Keep the lower bound exact. New matches enter the window once per minute.
  const expiresThrough = filters.expiresWithinMs
    ? new Date(Math.floor(Date.parse(now) / 60_000) * 60_000 + filters.expiresWithinMs).toISOString()
    : undefined;
  const expirySql = 'stop_at <= ? AND julianday(stop_at) IS NOT NULL';
  const pageIndex = getDecisionPageIndexHint(filters, searchAst);
  let candidatesSql = 'decisions';
  if (dynamicDedup && candidateSource === 'table') {
    candidatesSql = 'decisions NOT INDEXED';
  } else if (
    dynamicDedup && !effectiveIncludeExpired
    && (candidateSource === 'active' || pageIndex === 'INDEXED BY idx_decisions_duplicate_filters')
  ) {
    // Both flag values must participate in ranking. Listing them lets SQLite
    // seek by instance and expiration past the first column of the index.
    filteredWhere.add('decisions.is_duplicate IN (0, 1)');
    if (candidateSource === 'active') candidatesSql = 'decisions INDEXED BY idx_decisions_duplicate_filters';
  }
  addDecisionSqlFilters(filteredWhere, filters, !dynamicDedup);
  const searchWhere = compileDecisionSearchSql(searchAst, filters, now);
  if (searchWhere) {
    filteredWhere.add(searchWhere.sql, ...searchWhere.params);
  }

  if (!dynamicDedup) {
    if (expiresThrough) {
      filteredWhere.add(expirySql, expiresThrough);
      // Allow a seek on (is_duplicate, instance_id, stop_at) for both flag values.
      if (filters.showDuplicates) filteredWhere.add('decisions.is_duplicate IN (0, 1)');
    }
    const countFromSql = filters.showDuplicates && !expiresThrough
      ? 'decisions AS decisions'
      : 'decisions AS decisions INDEXED BY idx_decisions_duplicate_filters';
    // Reading in expiry order would look up every row of the window when few match a filter.
    // The count has to find all matches anyway, so one pass provides the page IDs too.
    const readsPageWindow = expiresThrough && (
      searchAst || !readsWholeCache(filters) || filters.simulation !== 'all' || filters.alertIds.length > 0
      || filters.dateStart || filters.dateEnd
      || filters.ip || filters.country || filters.scenario || filters.as || filters.target
    );
    return {
      expiresThrough,
      baseWhere,
      filteredWhere,
      cteSql: '',
      pageCteSql: readsPageWindow ? `
        WITH filtered_decisions AS MATERIALIZED (
          SELECT id, created_at, stop_at FROM ${countFromSql}
          ${filteredWhere.toSql()}
        )
      ` : '',
      fromSql: expiresThrough ? countFromSql : `decisions AS decisions ${pageIndex}`.trim(),
      countFromSql,
      candidatesSql,
      outerWhereSql: filteredWhere.toSql(),
      orderBy,
      params: filteredWhere.params,
      dynamicDedup: false,
    };
  }

  // Rank all candidates matching the other filters first. A shorter ban must
  // not be promoted just because the winning ban ends outside the window.
  const rankedSql = `
    WITH ranked_filtered_decisions AS (
      SELECT id, created_at, stop_at,
        CASE
          WHEN stop_at <= ? THEN 1
          ELSE ROW_NUMBER() OVER (
            PARTITION BY instance_id, value, simulated
            ORDER BY
              stop_at DESC,
              CASE WHEN id GLOB '[0-9]*' THEN CAST(id AS INTEGER) ELSE -1 END DESC,
              id DESC
          )
        END AS filtered_duplicate_rank
      FROM ${candidatesSql}
      ${filteredWhere.toSql()}
    )
  `;
  const preferredWhere = createSqlWhere();
  preferredWhere.add('filtered_duplicate_rank = 1');
  if (expiresThrough) preferredWhere.add(expirySql, expiresThrough);
  const fromSql = 'preferred_decisions INNER JOIN decisions AS decisions ON decisions.id = preferred_decisions.ranked_id';
  return {
    expiresThrough,
    baseWhere,
    filteredWhere,
    cteSql: `
      ${rankedSql},
      preferred_decisions AS (
        SELECT id AS ranked_id FROM ranked_filtered_decisions
        ${preferredWhere.toSql()}
      )
    `,
    pageCteSql: `
      ${rankedSql},
      filtered_decisions AS MATERIALIZED (
        SELECT id, created_at, stop_at FROM ranked_filtered_decisions
        ${preferredWhere.toSql()}
      )
    `,
    fromSql,
    countFromSql: fromSql,
    candidatesSql,
    outerWhereSql: '',
    orderBy,
    params: [now, ...filteredWhere.params, ...preferredWhere.params],
    dynamicDedup: true,
  };
}

function decisionFiltersCanSplitDuplicateGroup(
  filters: DecisionListFilters,
  searchAst: SearchNode | null,
  includeExpired: boolean,
): boolean {
  return Boolean(
    decisionSearchCanSplitDuplicateGroup(searchAst, includeExpired)
    || filters.alertIds.length > 0
    || filters.country
    || filters.scenario
    || filters.as
    || filters.target
    || filters.dateStart
    || filters.dateEnd
  );
}

async function queryDecisionListCount(query: {
  cteSql: string;
  countFromSql: string;
  outerWhereSql: string;
  params: unknown[];
}): Promise<{ count: number; nextExpiration: string | null }> {
  const row = await queryWorker.get<{ count: number; next_expiration: string | null }>(`
    ${query.cteSql}
    SELECT COUNT(*) AS count, MIN(stop_at) AS next_expiration
    FROM ${query.countFromSql}
    ${query.outerWhereSql}
  `, query.params);
  return {
    count: Number(row.count || 0),
    nextExpiration: row.next_expiration || null,
  };
}

async function queryDecisionListCounts(
  query: {
    baseWhere: SqlWhere;
    cteSql: string;
    countFromSql: string;
    outerWhereSql: string;
    params: unknown[];
  },
  now: string,
  cacheKey: string | null,
): Promise<{ unfilteredTotal: number; total: number }> {
  const nowTimestamp = Date.parse(now);
  if (cacheKey) {
    const cached = decisionListCountCache.get(cacheKey);
    if (cached && cached.validUntil > nowTimestamp) {
      decisionListCountCache.delete(cacheKey);
      decisionListCountCache.set(cacheKey, cached);
      return cached.promise;
    }
    decisionListCountCache.delete(cacheKey);
  }

  const promise = Promise.all([
    queryWorker.get<{ count: number; next_expiration: string | null }>(`
      SELECT COUNT(*) AS count, MIN(stop_at) AS next_expiration
      FROM decisions
      ${query.baseWhere.toSql()}
    `, query.baseWhere.params),
    queryDecisionListCount(query),
  ]).then(([unfiltered, filtered]) => {
    if (cacheKey) {
      const expirationTimestamps = [unfiltered.next_expiration, filtered.nextExpiration]
        .map((value) => value ? Date.parse(value) : Number.POSITIVE_INFINITY)
        .filter((value) => Number.isFinite(value) && value > nowTimestamp);
      const entry = decisionListCountCache.get(cacheKey);
      if (entry) {
        entry.validUntil = expirationTimestamps.length > 0
          ? Math.min(...expirationTimestamps)
          : Number.POSITIVE_INFINITY;
      }
    }
    return {
      unfilteredTotal: Number(unfiltered.count || 0),
      total: filtered.count,
    };
  }).catch((error) => {
    if (cacheKey) decisionListCountCache.delete(cacheKey);
    throw error;
  });

  if (cacheKey) {
    decisionListCountCache.set(cacheKey, {
      validUntil: Number.POSITIVE_INFINITY,
      promise,
    });
    trimDecisionListCaches();
  }
  return promise;
}

async function queryDashboardFilteredListTotals(
  filters: DashboardStatsFilters,
  alertSearchAst: SearchNode | null,
  decisionSearchAst: SearchNode | null,
  nowTimestamp: number,
  signal?: AbortSignal,
): Promise<{
  alerts: number;
  decisions: number;
  simulatedAlerts: number;
  simulatedDecisions: number;
}> {
  const alertFilters: AlertListFilters = {
    instanceId: filters.instanceId,
    ...(filters.scopeInstanceIds ? { scopeInstanceIds: filters.scopeInstanceIds } : {}),
    q: filters.q,
    ip: filters.ip,
    country: filters.country,
    scenario: filters.scenario,
    as: filters.as,
    date: '',
    dateStart: filters.dateStart,
    dateEnd: filters.dateEnd,
    target: filters.target,
    simulation: filters.simulation,
    timezoneOffsetMinutes: filters.timezoneOffsetMinutes,
    timeZone: filters.timeZone,
  };
  const decisionFilters: DecisionListFilters = {
    instanceId: filters.instanceId,
    ...(filters.scopeInstanceIds ? { scopeInstanceIds: filters.scopeInstanceIds } : {}),
    q: filters.decisionQ,
    alertIds: [],
    country: filters.country,
    scenario: filters.scenario,
    as: filters.as,
    ip: filters.ip,
    target: filters.target,
    dateStart: filters.dateStart,
    dateEnd: filters.dateEnd,
    simulation: filters.simulation,
    showDuplicates: false,
    timezoneOffsetMinutes: filters.timezoneOffsetMinutes,
    timeZone: filters.timeZone,
  };

  const alertWhere = createSqlWhere();
  addLookback(alertWhere, queriedInstanceIds(filters), nowTimestamp);
  addInstanceScope(alertWhere, filters.instanceId, filters.scopeInstanceIds);
  if (!config.simulationsEnabled) {
    alertWhere.add('simulated = 0');
  }
  addAlertSqlFilters(alertWhere, alertFilters);
  const alertSearchWhere = compileAlertSearchSql(alertSearchAst, alertFilters);
  if (alertSearchWhere) {
    alertWhere.add(alertSearchWhere.sql, ...alertSearchWhere.params);
  }

  const decisionNow = new Date(nowTimestamp).toISOString();
  const decisionQuery = buildDecisionListQuery(
    decisionFilters,
    decisionSearchAst,
    false,
    decisionNow,
    await pickDecisionCandidateSource(decisionFilters, decisionSearchAst, false, decisionNow),
  );
  // With only active decisions, every matching duplicate group contributes
  // exactly one row. Counting groups avoids sorting the candidates by rank
  // and joining the winning IDs back to the full decisions table.
  const decisionCountFrom = decisionQuery.dynamicDedup
    ? `(
        SELECT simulated FROM ${decisionQuery.candidatesSql}
        ${decisionQuery.filteredWhere.toSql()}
        GROUP BY instance_id, value, simulated
      )`
    : `${decisionQuery.countFromSql} ${decisionQuery.outerWhereSql}`;
  // For Combined totals SQLite otherwise reads the whole alert row just
  // to group by simulation. Keep selective searches on their existing plan.
  const alertIndex = !alertSearchAst && !filters.ip && !filters.country && !filters.scenario
    && !filters.as && !filters.target && !filters.dateStart && !filters.dateEnd
    ? 'INDEXED BY idx_alerts_instance_simulated_created'
    : getAlertCountIndexHint(alertFilters, alertSearchAst, readsWholeCache(alertFilters));
  const [alertRows, decisionRows] = await Promise.all([
    analyticsQueryWorker.all<{ simulated: number; count: number }>(`
      SELECT simulated, COUNT(*) AS count
      FROM alerts ${alertIndex}
      ${alertWhere.toSql()}
      GROUP BY simulated
    `, alertWhere.params, { label: 'dashboard alert totals', signal }),
    analyticsQueryWorker.all<{ simulated: number; count: number }>(`
      SELECT simulated, COUNT(*) AS count
      FROM ${decisionCountFrom}
      GROUP BY simulated
    `, decisionQuery.filteredWhere.params, { label: 'dashboard decision totals', signal }),
  ]);

  const alerts = alertRows.reduce((sum, row) => sum + Number(row.count || 0), 0);
  const simulatedAlerts = alertRows
    .filter((row) => row.simulated === 1)
    .reduce((sum, row) => sum + Number(row.count || 0), 0);
  const decisions = decisionRows
    .filter((row) => row.simulated !== 1)
    .reduce((sum, row) => sum + Number(row.count || 0), 0);
  const simulatedDecisions = decisionRows
    .filter((row) => row.simulated === 1)
    .reduce((sum, row) => sum + Number(row.count || 0), 0);

  return { alerts, decisions, simulatedAlerts, simulatedDecisions };
}

type AlertFacetTableSql = 'alerts' | 'alerts INDEXED BY idx_alerts_filters' | 'alerts NOT INDEXED';

/**
 * Picks how an alert facet reads its rows. A facet visits every alert of the
 * window, and the planner prefers the instance/date index, which then looks up
 * the wide table row of each one. Conditions that can seek to a few alerts are
 * left to the planner.
 */
function alertFacetTableSql(
  field: string,
  filters: AlertListFilters,
  searchAst: SearchNode | null,
): AlertFacetTableSql {
  if (filters.date || filters.dateStart || filters.dateEnd || searchAstContainsField(searchAst, 'date', 'id')) {
    return 'alerts';
  }
  // Within one instance the planner misses the address index and reads every row.
  if (filters.instanceId === 'all' && (filters.ip || searchAstContainsField(searchAst, 'ip'))) return 'alerts';
  const columnFilters = Boolean(filters.ip || filters.country || filters.scenario || filters.as || filters.target);
  // Reading the table in order costs a third of looking every row up through an
  // index. Free text still seeks: its matches are row IDs, which need no index.
  // One instance of several may own only a few rows, so it keeps its index.
  const readTable = readsWholeCache(filters) && !columnFilters ? 'alerts NOT INDEXED' : 'alerts';
  // Their values are only in the table row.
  if (field === 'target' || field === 'machine') return readTable;
  // These two only select alert IDs, which the smaller instance/date index holds.
  if ((field === 'decision' || field === 'origin') && !searchAst && !columnFilters) return 'alerts';
  // Target and machine conditions read columns outside the filter index.
  if (searchAst && (!isAlertSearchCoveredByFilterIndex(searchAst) || searchAstContainsField(searchAst, 'target', 'machine'))) {
    return readTable;
  }
  return 'alerts INDEXED BY idx_alerts_filters';
}

async function queryAlertFacet(
  request: FacetRequest,
  filters: AlertListFilters,
  searchAst: SearchNode | null,
): Promise<FacetResponse> {
  const effectiveFilters = withoutAlertFacetFilter(filters, request.field);
  const prunedSearchAst = removeSearchField(searchAst, request.field);
  const cacheKey = facetCacheKey(
    'alerts',
    request,
    effectiveFilters,
    prunedSearchAst,
    request.field === 'decision' ? { timeBucket: Math.floor(Date.now() / 60_000) } : {},
  );
  const cached = getCachedFacetResponse(cacheKey);
  if (cached) return cached;

  const baseWhere = createSqlWhere();
  addLookback(baseWhere, queriedInstanceIds(effectiveFilters));
  addInstanceScope(baseWhere, effectiveFilters.instanceId, effectiveFilters.scopeInstanceIds);
  if (!config.simulationsEnabled) {
    baseWhere.add('simulated = 0');
  }

  const filteredWhere = baseWhere.clone();
  addAlertSqlFilters(filteredWhere, effectiveFilters);
  const searchWhere = compileAlertSearchSql(prunedSearchAst, effectiveFilters);
  if (searchWhere) {
    filteredWhere.add(searchWhere.sql, ...searchWhere.params);
  }

  const valueSql = ({
    id: "COALESCE(TRIM(CAST(upstream_id AS TEXT)), '')",
    instance: "COALESCE(TRIM(instance_id), '')",
    scenario: "COALESCE(TRIM(scenario), '')",
    kind: "COALESCE(TRIM(kind), '')",
    country: "COALESCE(TRIM(country), '')",
    region: "COALESCE(TRIM(region), '')",
    city: "COALESCE(TRIM(city), '')",
    as: "COALESCE(TRIM(as_name), '')",
    // Blocklist placeholders (0.0.0.0) are no source to filter by.
    ip: `CASE WHEN ${unspecifiedSourceSql('source_ip')} THEN '' ELSE COALESCE(TRIM(source_ip), '') END`,
    target: "COALESCE(TRIM(target), '')",
    machine: normalizedMachineIdSql('machine_id', 'machine'),
    origin: "COALESCE(TRIM(origins), '')",
  } as Record<string, string>)[request.field];
  const tableSql = alertFacetTableSql(request.field, effectiveFilters, prunedSearchAst);
  const instanceLabel = request.field === 'instance'
    ? buildInstanceFacetLabelSql('instance_id', config.instances)
    : null;
  const labelDefinition = request.field === 'country'
    ? {
      sql: "COALESCE(NULLIF(TRIM(country_name), ''), COALESCE(TRIM(country), ''))",
      params: [] as unknown[],
    }
    : request.field === 'machine'
      ? {
        sql: "COALESCE(NULLIF(TRIM(machine), ''), COALESCE(TRIM(machine_id), ''))",
        params: [] as unknown[],
      }
      : instanceLabel;
  if (request.field === 'decision') {
    const simulationSql = config.simulationsEnabled ? '' : ' AND facet_decision.simulated = 0';
    const now = new Date().toISOString();
    const response = await queryFacetValues(
      'alerts',
      "''",
      [],
      filteredWhere,
      request,
      searchAst,
      {
        sql: `
          WITH filtered_alerts AS MATERIALIZED (
            SELECT id
            FROM ${tableSql}
            ${filteredWhere.toSql()}
          )
          SELECT 'active' AS value, 'active' AS label
          FROM filtered_alerts
          WHERE EXISTS (
              SELECT 1 FROM decisions facet_decision
              WHERE facet_decision.alert_id = filtered_alerts.id
                AND facet_decision.stop_at > ?${simulationSql}
            )
          UNION ALL
          SELECT 'expired' AS value, 'expired' AS label
          FROM filtered_alerts
          WHERE EXISTS (
              SELECT 1 FROM decisions facet_decision
              WHERE facet_decision.alert_id = filtered_alerts.id
                AND facet_decision.stop_at <= ?${simulationSql}
            )
          UNION ALL
          SELECT '' AS value, '' AS label
          FROM filtered_alerts
          WHERE NOT EXISTS (
              SELECT 1 FROM decisions facet_decision
              WHERE facet_decision.alert_id = filtered_alerts.id${simulationSql}
            )
        `,
        params: [
          ...filteredWhere.params,
          now,
          now,
        ],
      },
    );
    setCachedFacetResponse(cacheKey, response);
    return response;
  }
  if (request.field === 'origin') {
    const simulationSql = config.simulationsEnabled ? '' : ' AND facet_decision.simulated = 0';
    const response = await queryFacetValues(
      'alerts',
      "''",
      [],
      filteredWhere,
      request,
      searchAst,
      {
        sql: `
          WITH filtered_alerts AS MATERIALIZED (
            SELECT id
            FROM ${tableSql}
            ${filteredWhere.toSql()}
          ),
          distinct_origins AS (
            SELECT DISTINCT filtered_alerts.id AS alert_id, TRIM(facet_decision.origin) AS value
            FROM filtered_alerts
            INNER JOIN decisions AS facet_decision
              ON facet_decision.alert_id = filtered_alerts.id
            WHERE COALESCE(TRIM(facet_decision.origin), '') <> ''${simulationSql}
          )
          SELECT value, value AS label
          FROM distinct_origins
          UNION ALL
          SELECT '' AS value, '' AS label
          FROM filtered_alerts
          WHERE NOT EXISTS (
            SELECT 1
            FROM decisions AS facet_decision
            WHERE facet_decision.alert_id = filtered_alerts.id
              AND COALESCE(TRIM(facet_decision.origin), '') <> ''${simulationSql}
          )
        `,
        params: filteredWhere.params,
      },
    );
    setCachedFacetResponse(cacheKey, response);
    return response;
  }
  if (request.field === 'target') {
    const response = await queryFacetValues(
      'alerts',
      "''",
      [],
      filteredWhere,
      request,
      searchAst,
      {
        sql: `
          WITH filtered_alerts AS (
            SELECT id, target, extra_data
            FROM ${tableSql}
            ${filteredWhere.toSql()}
          ),
          distinct_targets AS (
            SELECT DISTINCT filtered_alerts.id AS alert_id,
              COALESCE(TRIM(CAST(target_value.value AS TEXT)), '') AS value
            FROM filtered_alerts
            INNER JOIN json_each(${jsonStringArraySql('filtered_alerts.extra_data', 'targets', 'filtered_alerts.target')}) AS target_value
          )
          SELECT value, value AS label
          FROM distinct_targets
        `,
        params: filteredWhere.params,
      },
    );
    setCachedFacetResponse(cacheKey, response);
    return response;
  }
  if (!valueSql) throw new Error(`Unsupported alert facet field: ${request.field}`);

  const response = await queryFacetValues(
    tableSql,
    valueSql,
    [],
    filteredWhere,
    request,
    searchAst,
    undefined,
    labelDefinition || undefined,
  );
  setCachedFacetResponse(cacheKey, response);
  return response;
}

async function queryDecisionFacet(
  request: FacetRequest,
  filters: DecisionListFilters,
  searchAst: SearchNode | null,
  includeExpired: boolean,
): Promise<FacetResponse> {
  const effectiveFilters = withoutDecisionFacetFilter(filters, request.field);
  const prunedSearchAst = removeSearchField(searchAst, request.field);
  const now = new Date().toISOString();
  const effectiveIncludeExpired = !effectiveFilters.expiresWithinMs && (includeExpired || request.field === 'status');
  const cacheKey = facetCacheKey('decisions', request, effectiveFilters, prunedSearchAst, {
    includeExpired: effectiveIncludeExpired,
    timeBucket: Math.floor(Date.parse(now) / 60_000),
  });
  const cached = getCachedFacetResponse(cacheKey);
  if (cached) return cached;

  const decisionQuery = buildDecisionListQuery(
    effectiveFilters,
    prunedSearchAst,
    effectiveIncludeExpired,
    now,
    await pickDecisionCandidateSource(effectiveFilters, prunedSearchAst, effectiveIncludeExpired, now),
  );

  const valueDefinition = request.field === 'status'
    ? { sql: "CASE WHEN stop_at > ? THEN 'active' ELSE 'expired' END", params: [now] }
    : {
      sql: ({
        id: "COALESCE(TRIM(CAST(upstream_id AS TEXT)), '')",
        instance: "COALESCE(TRIM(instance_id), '')",
        alert: "COALESCE(TRIM(CAST(alert_upstream_id AS TEXT)), '')",
        scenario: "COALESCE(TRIM(scenario), '')",
        kind: "COALESCE(TRIM((SELECT kind FROM alerts WHERE alerts.id = decisions.alert_id)), '')",
        country: "COALESCE(TRIM(country), '')",
        region: "COALESCE(TRIM(region), '')",
        city: "COALESCE(TRIM(city), '')",
        as: "COALESCE(TRIM(as_name), '')",
        ip: "COALESCE(TRIM(value), '')",
        target: "COALESCE(TRIM(target), '')",
        action: "COALESCE(TRIM(type), '')",
        machine: decisionMachineIdSql('extra_data', 'machine'),
        origin: "COALESCE(TRIM(origin), '')",
      } as Record<string, string>)[request.field],
      params: [],
    };
  if (!valueDefinition.sql) throw new Error(`Unsupported decision facet field: ${request.field}`);

  const instanceLabel = request.field === 'instance'
    ? buildInstanceFacetLabelSql('instance_id', config.instances)
    : null;
  const labelDefinition = request.field === 'country'
    ? {
      sql: "COALESCE(NULLIF(TRIM(country_name), ''), COALESCE(TRIM(country), ''))",
      params: [] as unknown[],
    }
    : request.field === 'machine'
      ? {
        sql: decisionMachineLabelSql('extra_data', 'machine'),
        params: [] as unknown[],
      }
      : instanceLabel;

  if (request.field === 'target') {
    const response = await queryFacetValues(
      'decisions',
      "''",
      [],
      createSqlWhere(),
      request,
      searchAst,
      {
        prefixSql: decisionQuery.cteSql,
        sql: `
          WITH filtered_decisions AS (
            SELECT id, target, extra_data
            FROM ${decisionQuery.fromSql}
            ${decisionQuery.outerWhereSql}
          ),
          distinct_targets AS (
            SELECT DISTINCT filtered_decisions.id AS decision_id,
              COALESCE(TRIM(CAST(target_value.value AS TEXT)), '') AS value
            FROM filtered_decisions
            INNER JOIN json_each(${jsonStringArraySql('filtered_decisions.extra_data', 'targets', 'filtered_decisions.target')}) AS target_value
          )
          SELECT value, value AS label
          FROM distinct_targets
        `,
        params: decisionQuery.params,
      },
    );
    setCachedFacetResponse(cacheKey, response);
    return response;
  }

  const response = await queryFacetValues(
    'decisions',
    valueDefinition.sql,
    valueDefinition.params,
    createSqlWhere(),
    request,
    searchAst,
    {
      prefixSql: decisionQuery.cteSql,
      sql: labelDefinition
        ? `
          SELECT ${valueDefinition.sql} AS value, ${labelDefinition.sql} AS label
          FROM ${decisionQuery.fromSql}
          ${decisionQuery.outerWhereSql}
        `
        : `
          SELECT value, value AS label
          FROM (
            SELECT ${valueDefinition.sql} AS value
            FROM ${decisionQuery.fromSql}
            ${decisionQuery.outerWhereSql}
          )
        `,
      params: decisionQuery.cteSql
        ? [
          ...decisionQuery.params,
          ...valueDefinition.params,
          ...(labelDefinition?.params || []),
        ]
        : [
          ...valueDefinition.params,
          ...(labelDefinition?.params || []),
          ...decisionQuery.params,
        ],
    },
    labelDefinition || undefined,
  );
  setCachedFacetResponse(cacheKey, response);
  return response;
}

async function queryFacetValues(
  tableName: AlertFacetTableSql | 'decisions',
  valueSql: string,
  valueParams: unknown[],
  where: SqlWhere,
  request: FacetRequest,
  originalSearchAst: SearchNode | null,
  facetRows?: { prefixSql?: string; sql: string; params: unknown[] },
  labelDefinition?: { sql: string; params: unknown[] },
): Promise<FacetResponse> {
  const selection = getSearchFacetSelection(originalSearchAst, request.field);
  const selectedValues = [...new Set([...selection.included, ...selection.excluded])]
    .slice(0, FACET_MAX_LIMIT);
  const outerClauses: string[] = [];
  const outerParams: unknown[] = [];
  const selectedPlaceholders = selectedValues.map(() => '?').join(', ');

  if (request.search || request.searchValues.length > 0) {
    const searchClauses: string[] = [];
    const searchParams: unknown[] = [];
    if (request.search) {
      searchClauses.push("LOWER(value) LIKE ? ESCAPE '\\'");
      searchParams.push(likeParam(request.search));
      // Otherwise label is just an alias and SQLite repeats the value expression.
      if (labelDefinition) {
        searchClauses.push("LOWER(label) LIKE ? ESCAPE '\\'");
        searchParams.push(likeParam(request.search));
      }
    }
    if (request.searchValues.length > 0) {
      searchClauses.push(`value IN (${request.searchValues.map(() => '?').join(', ')})`);
      searchParams.push(...request.searchValues);
    }
    const searchClause = `(${searchClauses.join(' OR ')})`;
    if (selectedValues.length > 0) {
      outerClauses.push(`(${searchClause}
        OR value IN (${selectedPlaceholders})
        OR label IN (${selectedPlaceholders}))`);
      outerParams.push(...searchParams, ...selectedValues, ...selectedValues);
    } else {
      outerClauses.push(searchClause);
      outerParams.push(...searchParams);
    }
  }

  const selectedOrderSql = selectedValues.length > 0
    ? `CASE
      WHEN value IN (${selectedPlaceholders}) OR label IN (${selectedPlaceholders}) THEN 0
      ELSE 1
    END, `
    : '';
  const facetRowsCte = facetRows
    ? `facet_rows(value, label) AS (
      ${facetRows.sql}
    )`
    : labelDefinition
      ? `facet_rows(value, label) AS (
        SELECT ${valueSql}
          AS value, ${labelDefinition.sql} AS label
        FROM ${tableName}
        ${where.toSql()}
      )`
      : `facet_values(value) AS (
        SELECT ${valueSql}
        FROM ${tableName}
        ${where.toSql()}
      ),
      facet_rows(value, label) AS (
        SELECT value, value AS label
        FROM facet_values
      )`;
  const rows = await facetQueryWorker.all<{ value: string | null; label: string | null; count: number }>(`
    ${facetRows?.prefixSql
      ? `${facetRows.prefixSql.trim()}, ${facetRowsCte}`
      : `WITH ${facetRowsCte}`}
    SELECT value, MAX(label) AS label, COUNT(*) AS count
    FROM facet_rows
    ${outerClauses.length > 0 ? `WHERE ${outerClauses.join(' AND ')}` : ''}
    GROUP BY value
    ORDER BY ${selectedOrderSql}count DESC, label COLLATE NOCASE ASC, value COLLATE NOCASE ASC
    LIMIT ? OFFSET ?
  `, [
    ...(facetRows?.params ?? [
      ...valueParams,
      ...(labelDefinition?.params || []),
      ...where.params,
    ]),
    ...outerParams,
    ...(selectedValues.length > 0 ? [...selectedValues, ...selectedValues] : []),
    request.limit + 1,
    request.offset,
  ]);

  return {
    field: request.field,
    values: rows.slice(0, request.limit).map((row) => ({
      value: row.value || '',
      ...((row.label || '') !== (row.value || '') ? { label: row.label || '' } : {}),
      count: Number(row.count) || 0,
    })),
    offset: request.offset,
    has_more: rows.length > request.limit,
  };
}

function facetCacheKey(
  page: 'alerts' | 'decisions',
  request: FacetRequest,
  filters: AlertListFilters | DecisionListFilters,
  searchAst: SearchNode | null,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    version: state.facetCacheVersion,
    page,
    request,
    filters,
    query: serializeSearchNode(searchAst),
    ...extra,
  });
}

function getCachedFacetResponse(key: string): FacetResponse | null {
  const cached = state.facetResponseCache.get(key);
  if (!cached) return null;
  state.facetResponseCache.delete(key);
  state.facetResponseCache.set(key, cached);
  return cached;
}

function setCachedFacetResponse(key: string, response: FacetResponse): void {
  state.facetResponseCache.delete(key);
  state.facetResponseCache.set(key, response);
  while (state.facetResponseCache.size > FACET_CACHE_MAX_ENTRIES) {
    const oldestKey = state.facetResponseCache.keys().next().value;
    if (oldestKey) state.facetResponseCache.delete(oldestKey);
    else break;
  }
}

async function queryCount(
  tableName: 'alerts' | 'decisions',
  where: SqlWhere,
  indexHint:
    | ''
    | 'INDEXED BY idx_alerts_filters' = '',
): Promise<number> {
  const row = await queryWorker.get<{ count: number }>(
    `SELECT COUNT(*) AS count FROM ${tableName} ${indexHint} ${where.toSql()}`,
    where.params,
  );
  return row.count;
}

async function enrichAlertLocations(alerts: SlimAlert[]): Promise<SlimAlert[]> {
  const coordinates = alerts.flatMap((alert, index) => {
    if (alert.source?.city && alert.source.region) return [];
    const latitude = normalizeDashboardCoordinate(alert.source?.latitude, -90, 90);
    const longitude = normalizeDashboardCoordinate(alert.source?.longitude, -180, 180);
    return latitude === undefined || longitude === undefined ? [] : [{ index, latitude, longitude }];
  });
  if (coordinates.length === 0) return alerts;

  const resolved = await attackLocationResolver.resolve(coordinates);
  const locationByIndex = new Map(resolved.map((location) => [location.index, location]));
  return alerts.map((alert, index) => {
    const location = locationByIndex.get(index);
    if (!alert.source || (!location?.city && !location?.region)) return alert;
    return {
      ...alert,
      source: {
        ...alert.source,
        city: location.city || alert.source.city,
        region: location.region || alert.source.region,
      },
    };
  });
}

async function enrichAlertRecordLocations(alerts: AlertRecord[]): Promise<AlertRecord[]> {
  const coordinates = alerts.flatMap((alert, index) => {
    if (alert.source?.city && alert.source.region) return [];
    const latitude = normalizeDashboardCoordinate(alert.source?.latitude, -90, 90);
    const longitude = normalizeDashboardCoordinate(alert.source?.longitude, -180, 180);
    return latitude === undefined || longitude === undefined ? [] : [{ index, latitude, longitude }];
  });
  if (coordinates.length === 0) return alerts;

  const resolved = await attackLocationResolver.resolve(coordinates);
  const locationByIndex = new Map(resolved.map((location) => [location.index, location]));
  return alerts.map((alert, index) => {
    const location = locationByIndex.get(index);
    if (!alert.source || (!location?.city && !location?.region)) return alert;
    return {
      ...alert,
      source: {
        ...alert.source,
        city: location.city || alert.source.city,
        region: location.region || alert.source.region,
      },
    };
  });
}

/** Keys alert coordinates by instance and upstream alert ID, since instances can reuse alert IDs. */
function alertLocationKey(instanceId: string | null | undefined, alertId: string | number): string {
  return `${instanceId || primaryInstance.id}\u0000${String(alertId)}`;
}

/** Fills missing decision locations from their alerts' coordinates, keyed with {@link alertLocationKey}. */
async function enrichDecisionLocations(
  decisions: DecisionListItem[],
  alertCoordinates: Map<string, { latitude: number; longitude: number }>,
): Promise<DecisionListItem[]> {
  const coordinates = decisions.flatMap((decision, index) => {
    if (decision.detail.city && decision.detail.region) return [];
    const alertId = decision.detail.alert_id;
    const coordinate = alertId === undefined || alertId === null
      ? undefined
      : alertCoordinates.get(alertLocationKey(decision.instance_id, alertId));
    return coordinate ? [{ index, ...coordinate }] : [];
  });
  if (coordinates.length === 0) return decisions;

  const resolved = await attackLocationResolver.resolve(coordinates);
  const locationByIndex = new Map(resolved.map((location) => [location.index, location]));
  return decisions.map((decision, index) => {
    const location = locationByIndex.get(index);
    if (!location?.city && !location?.region) return decision;
    return {
      ...decision,
      detail: {
        ...decision.detail,
        city: location.city || decision.detail.city,
        region: location.region || decision.detail.region,
        country: decision.detail.country && decision.detail.country !== 'Unknown'
          ? decision.detail.country
          : location.countryCode,
      },
    };
  });
}

async function getAlertCoordinatesByIds(
  alertIds: Array<string | number | null | undefined>,
): Promise<Map<string, { latitude: number; longitude: number }>> {
  const uniqueIds = [...new Set(alertIds.filter((id): id is string | number => id !== null && id !== undefined).map(String))];
  const coordinates = new Map<string, { latitude: number; longitude: number }>();
  for (let offset = 0; offset < uniqueIds.length; offset += 800) {
    const ids = uniqueIds.slice(offset, offset + 800);
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await queryWorker.all<{
      id: string | number;
      latitude?: number | null;
      longitude?: number | null;
    }>(`SELECT id, latitude, longitude FROM alerts WHERE id IN (${placeholders})`, ids);
    for (const row of rows) {
      const latitude = normalizeDashboardCoordinate(row.latitude, -90, 90);
      const longitude = normalizeDashboardCoordinate(row.longitude, -180, 180);
      if (latitude !== undefined && longitude !== undefined) {
        coordinates.set(String(row.id), { latitude, longitude });
      }
    }
  }
  return coordinates;
}

async function getAlertKindsByIds(
  alertIds: Array<string | number | null | undefined>,
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(alertIds.filter((id): id is string | number => id !== null && id !== undefined).map(String))];
  const kinds = new Map<string, string>();
  for (let offset = 0; offset < uniqueIds.length; offset += 800) {
    const ids = uniqueIds.slice(offset, offset + 800);
    const placeholders = ids.map(() => '?').join(', ');
    const rows = await queryWorker.all<{ id: string | number; kind?: string | null }>(
      `SELECT id, kind FROM alerts WHERE id IN (${placeholders})`,
      ids,
    );
    for (const row of rows) {
      if (row.kind) kinds.set(String(row.id), row.kind);
    }
  }
  return kinds;
}

function addAlertSqlFilters(where: SqlWhere, filters: AlertListFilters): void {
  if (filters.ip) addIpCondition(where, 'source_ip', filters.ip);
  if (filters.country) {
    const country = filters.country.trim();
    if (/^[a-z]{2}$/i.test(country)) {
      where.add('country = ?', country.toUpperCase());
    } else {
      where.add("(LOWER(country) LIKE ? ESCAPE '\\' OR LOWER(country_name) LIKE ? ESCAPE '\\')", likeParam(country), likeParam(country));
    }
  }
  if (filters.scenario) addLike(where, 'LOWER(scenario)', filters.scenario);
  if (filters.as) addLike(where, 'LOWER(as_name)', filters.as);
  if (filters.target) addLike(where, 'LOWER(target)', filters.target);
  if (filters.date) where.add("created_at LIKE ? ESCAPE '\\'", `${escapeLike(filters.date)}%`);
  addDateRangeFilter(where, filters);
  addSimulationFilter(where, filters.simulation);
}

function addDecisionSqlFilters(
  where: SqlWhere,
  filters: DecisionListFilters,
  includeDuplicateFilter: boolean,
): void {
  if (includeDuplicateFilter && !filters.showDuplicates) {
    where.add('decisions.is_duplicate = 0');
  }
  if (filters.alertIds.length > 0) {
    // Requests use the API's alert IDs. Only the primary instance stores them as the internal ID.
    const instanceIds = filters.instanceId !== 'all' ? [filters.instanceId] : scopedInstanceIds(filters.scopeInstanceIds);
    where.add(
      `alert_id IN (SELECT id FROM alerts WHERE instance_id IN (${instanceIds.map(() => '?').join(',')}) AND upstream_id IN (${filters.alertIds.map(() => '?').join(',')}))`,
      ...instanceIds,
      ...filters.alertIds,
    );
  }
  addSimulationFilter(where, filters.simulation);
  if (filters.country) where.add('country = ?', filters.country);
  if (filters.scenario) where.add('scenario = ?', filters.scenario);
  if (filters.as) where.add('as_name = ?', filters.as);
  if (filters.ip) addIpCondition(where, 'value', filters.ip);
  if (filters.target) {
    where.add("(LOWER(value) LIKE ? ESCAPE '\\' OR LOWER(target) LIKE ? ESCAPE '\\')", likeParam(filters.target), likeParam(filters.target));
  }
  addDateRangeFilter(where, filters);
}

function addSimulationFilter(where: SqlWhere, filter: string): void {
  if (filter === 'simulated') where.add('simulated = 1');
  if (filter === 'live') where.add('simulated = 0');
}

function addDateRangeFilter(where: SqlWhere, filters: AlertListFilters | DecisionListFilters): void {
  if (!filters.dateStart && !filters.dateEnd) return;
  const { start, end } = resolveDateRange(filters);
  if (start > end) {
    where.add('0 = 1');
    return;
  }
  if (filters.dateStart) where.add('created_at >= ?', new Date(start).toISOString());
  if (filters.dateEnd) where.add('created_at <= ?', new Date(end).toISOString());
}

function compileAlertSearchSql(ast: SearchNode | null, filters: AlertListFilters): SqlCondition | null {
  return compileSearchNodeSql(ast, {
    page: 'alerts',
    dateOptions: filters,
    fieldCondition: (field, value, exact) => alertFieldCondition(
      field,
      value,
      config.instances,
      exact,
      new Date().toISOString(),
      config.simulationsEnabled,
    ),
    freeTextCondition: (value) => freeTextSearchCondition('alerts', value, database.searchIndexAvailable),
  });
}

function compileDecisionSearchSql(
  ast: SearchNode | null,
  filters: DecisionListFilters,
  now: string,
): SqlCondition | null {
  return compileSearchNodeSql(ast, {
    page: 'decisions',
    dateOptions: filters,
    fieldCondition: (field, value, exact) => decisionFieldCondition(field, value, now, config.instances, exact),
    // The default decision view contains only one row per duplicate group.
    // Scanning that small indexed set is substantially cheaper than asking
    // FTS to materialize every matching duplicate ID from large blocklists.
    freeTextCondition: (value) => {
      const decisionMatch: SqlCondition = freeTextSearchCondition(
        'decisions',
        value,
        database.searchIndexAvailable && filters.showDuplicates,
      );
      // The linked alert's message is shown in the table, so free text matches it too.
      const messageMatch: SqlCondition = decisionAlertMessageFreeTextCondition(value);
      return {
        sql: `(${decisionMatch.sql} OR ${messageMatch.sql})`,
        params: [...decisionMatch.params, ...messageMatch.params],
      };
    },
  });
}

function dashboardFiltersUseStoredActiveDecisionPrimaries(filters: DashboardStatsFilters): boolean {
  return !filters.dateStart
    && !filters.dateEnd
    && !filters.q
    && !filters.decisionQ
    && !filters.country
    && !filters.scenario
    && !filters.as
    && !filters.ip
    && !filters.target;
}

type DashboardChangePosition = {
  epoch: number;
  floor: number;
  revision: number;
};

type DashboardAlertIndexRow = {
  changed_id?: string;
  id: string | null;
  internal_id: number | null;
  instance_id: string | null;
  created_at: string | null;
  country?: string | null;
  region?: string | null;
  city?: string | null;
  scenario?: string | null;
  kind?: string | null;
  as_name?: string | null;
  source_ip?: string | null;
  source_value?: string | null;
  source_range?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  target?: string | null;
  machine_id?: string | null;
  machine_alias?: string | null;
  machine?: string | null;
  extra_data?: string | null;
  origins?: string | null;
  simulated?: number | null;
};

type DashboardDecisionIndexRow = {
  changed_id?: string;
  rowid: number | null;
  internal_id: string | null;
  upstream_id?: string | null;
  instance_id: string | null;
  alert_upstream_id?: string | null;
  created_at: string | null;
  stop_at?: string | null;
  value?: string | null;
  country?: string | null;
  region?: string | null;
  city?: string | null;
  scenario?: string | null;
  as_name?: string | null;
  target?: string | null;
  type?: string | null;
  origin?: string | null;
  machine?: string | null;
  extra_data?: string | null;
  duration?: string | null;
  is_duplicate?: number | null;
  simulated?: number | null;
};

async function getDashboardStatsIndex(
  instanceId: string,
  primaryOnly: boolean,
): Promise<DashboardStatsCache> {
  const cacheKey = getDashboardStatsCacheKey(instanceId, primaryOnly);
  const cached = state.dashboardStatsCaches.get(cacheKey);
  if (cached) {
    state.dashboardStatsCaches.delete(cacheKey);
    state.dashboardStatsCaches.set(cacheKey, cached);
    return cached;
  }

  const pending = state.dashboardStatsIndexPromises.get(cacheKey);
  if (pending) {
    return pending;
  }

  // The full Combined index includes every decision candidate, so it can
  // also serve single-instance charts using the stored duplicate flags.
  // Never reuse a primary-only table: it omits active duplicates. Restricted
  // Combined scopes keep their own SQL bounds. Views are transient and never
  // enter the delta builder, which needs the original storage columns.
  if (instanceId !== 'all' && !instanceId.startsWith('set:') && scopedInstanceIds().includes(instanceId)) {
    const combined: DashboardStatsCache | undefined = state.dashboardStatsCaches.get(getDashboardStatsCacheKey('all', false));
    if (combined) {
      const [alerts, decisions] = await Promise.all([
        dashboardInstanceTable(combined.alerts, instanceId),
        dashboardInstanceTable(combined.decisions, instanceId),
      ]);
      return {
        ...combined,
        key: cacheKey,
        scope: instanceId,
        primaryOnly,
        alerts,
        decisions,
      };
    }
  }

  // Wait only for a build that was already running when this request arrived.
  // It can supply the alert table. If it failed, this mode can still build its own.
  const otherPending: Promise<DashboardStatsCache> | undefined =
    state.dashboardStatsIndexPromises.get(getDashboardStatsCacheKey(instanceId, !primaryOnly));
  const loadIndex = () => {
    const stale = [...state.dashboardStatsCaches.values()]
      .reverse()
      .find((candidate) => candidate.scope === instanceId
        && (candidate.primaryOnly === primaryOnly || candidate.completeDecisions));
    return stale
      ? updateDashboardStatsIndex(cacheKey, stale, instanceId, primaryOnly)
      : buildDashboardStatsIndex(cacheKey, instanceId, primaryOnly);
  };
  const promise = (otherPending ? otherPending.then(loadIndex, loadIndex) : loadIndex()).finally(() => {
    state.dashboardStatsIndexPromises.delete(cacheKey);
  });
  state.dashboardStatsIndexPromises.set(cacheKey, promise);
  return promise;
}

/**
 * The index of the other mode, if it is at this position. Both modes use the
 * same alert rows, and a decision table with every duplicate serves both.
 */
function currentDashboardIndexOfOtherMode(
  instanceId: string,
  primaryOnly: boolean,
  position: DashboardChangePosition,
): DashboardStatsCache | undefined {
  const otherMode = state.dashboardStatsCaches.get(getDashboardStatsCacheKey(instanceId, !primaryOnly));
  return otherMode?.changeEpoch === position.epoch && otherMode.changeRevision === position.revision
    ? otherMode : undefined;
}

/**
 * Reads a table in batches, each continuing after the last ID of the one
 * before. The next batch is requested before the current one is handed out, so
 * the query worker reads it while this process handles the rows. At most two
 * batches are held at a time.
 */
async function* readDashboardBatches<Row>(
  readBatch: (lastId: number) => Promise<Row[]>,
  idOf: (row: Row) => number | null,
  firstId: number,
): AsyncGenerator<Row[], void, undefined> {
  const read = async (lastId: number): Promise<Row[]> => {
    await yieldDashboardWarmupToDecisionLists();
    return readBatch(lastId);
  };
  let lastId = firstId;
  let next = read(lastId);
  while (true) {
    const rows = await next;
    if (rows.length === 0) return;
    // A short batch is the last one.
    if (rows.length < DASHBOARD_INDEX_BATCH_SIZE) {
      yield rows;
      return;
    }
    lastId = Number(idOf(rows[rows.length - 1]) || lastId);
    next = read(lastId);
    // A failure surfaces when the batch is awaited, not as an unhandled rejection.
    next.catch(() => undefined);
    yield rows;
  }
}

async function buildDashboardStatsIndex(
  cacheKey: string,
  instanceId: string,
  primaryOnly: boolean,
): Promise<DashboardStatsCache> {
  const changePosition = await getDashboardChangePosition();
  const nowIso = new Date().toISOString();
  const otherMode = currentDashboardIndexOfOtherMode(instanceId, primaryOnly, changePosition);
  const reusableAlerts = otherMode?.alerts;

  const parsedExtrasCache = new Map<string, Record<string, unknown>>();
  const parseCachedExtras = (raw: string | null | undefined): Record<string, unknown> => {
    if (!raw) return {};
    let parsed = parsedExtrasCache.get(raw);
    if (!parsed) {
      parsed = parseRecordExtras(raw) as Record<string, unknown>;
      if (parsedExtrasCache.size >= 256) parsedExtrasCache.clear();
      parsedExtrasCache.set(raw, parsed);
    }
    return parsed;
  };
  const originsCache = new Map<string, string[]>();
  const parseCachedOrigins = (raw: string | null | undefined): string[] | undefined => {
    if (!raw) return undefined;
    let parsed = originsCache.get(raw);
    if (!parsed) {
      parsed = raw.split(/\s+/).filter(Boolean);
      if (originsCache.size >= 256) originsCache.clear();
      originsCache.set(raw, parsed);
    }
    return parsed;
  };

  let alertRecords: RecordTable<DashboardAlertStatsRecord>;
  if (reusableAlerts) {
    alertRecords = reusableAlerts;
  } else {
    const alertWhere = createSqlWhere();
    addLookback(alertWhere, dashboardScopeInstanceIds(instanceId));
    addDashboardScope(alertWhere, instanceId);
    if (!config.simulationsEnabled) {
      alertWhere.add('simulated = 0');
    }
    const alerts = new RecordTableBuilder<DashboardAlertStatsRecord>(dashboardAlertRecordSchema);
    const alertBatches = readDashboardBatches(async (lastAlertId: number) => {
      const batchWhere = alertWhere.clone();
      batchWhere.add('id > ?', lastAlertId);
      // Read forward from the last id. With the instance/created_at index SQLite
      // would collect and sort every remaining alert of the window for each batch,
      // which made a full build quadratic (56 s instead of 1 s for 300k alerts).
      return analyticsQueryWorker.all<DashboardAlertIndexRow>(`
      SELECT COALESCE(upstream_id, CAST(id AS TEXT)) AS id, id AS internal_id,
        instance_id, created_at, country, region, city, scenario, kind, as_name,
        source_ip, source_value, source_range, latitude, longitude, target,
        machine_id, machine_alias, machine, origins, simulated, extra_data
      FROM alerts NOT INDEXED
      ${batchWhere.toSql()}
      ORDER BY alerts.id ASC
      LIMIT ?
    `, [...batchWhere.params, DASHBOARD_INDEX_BATCH_SIZE], { label: 'dashboard alert index' });
    }, (row) => row.internal_id, Number.MIN_SAFE_INTEGER);
    for await (const alertRows of alertBatches) {
      for (let index = 0; index < alertRows.length; index += 1) {
        const row = alertRows[index];
        const createdAt = row.created_at || '';
        const timestamp = Date.parse(createdAt);
        if (!Number.isFinite(timestamp)) {
          continue;
        }

        const simulated = row.simulated === 1;

        const ip = row.source_ip || undefined;
        const sourceValue = row.source_value === row.source_ip ? ip : (row.source_value || undefined);
        const machine = row.machine || undefined;
        const machineId = row.machine_id === row.machine ? machine : (row.machine_id || undefined);
        const extraData = row.extra_data ? parseCachedExtras(row.extra_data) : undefined;

        alerts.add({
          internalId: row.internal_id as number,
          id: row.id as string,
          instanceId: row.instance_id as string,
          createdAt,
          timestamp,
          country: row.country || undefined,
          region: row.region || undefined,
          city: row.city || undefined,
          scenario: row.scenario || undefined,
          kind: row.kind || undefined,
          asName: row.as_name || undefined,
          ip,
          sourceValue,
          sourceRange: row.source_range || undefined,
          latitude: normalizeDashboardCoordinate(row.latitude, -90, 90),
          longitude: normalizeDashboardCoordinate(row.longitude, -180, 180),
          target: row.target || undefined,
          targets: extraData ? readExtraStringArray(extraData, 'targets', row.target) : (row.target?.trim() ? [row.target.trim()] : undefined),
          machine,
          machineId,
          machineAlias: row.machine_alias || undefined,
          origins: parseCachedOrigins(row.origins),
          simulated,
        });
      }

      await delay(0);
    }
    alertRecords = alerts.build();
  }

  // A table with every duplicate serves both modes. Without one, the unfiltered
  // dashboard loads only the primaries, and the first filtered request adds the
  // duplicates to them instead of reading every decision again.
  if (otherMode?.completeDecisions) {
    return publishDashboardStatsIndex({
      key: cacheKey,
      scope: instanceId,
      primaryOnly,
      changeEpoch: changePosition.epoch,
      changeRevision: changePosition.revision,
      alerts: alertRecords,
      decisions: otherMode.decisions,
      completeDecisions: true,
      hasDecisionsWithoutCountry: otherMode.hasDecisionsWithoutCountry,
    });
  }

  const decisionWhere = createSqlWhere();
  addDecisionLookback(decisionWhere, dashboardScopeInstanceIds(instanceId), nowIso);
  addDashboardScope(decisionWhere, instanceId);
  if (!config.simulationsEnabled) {
    decisionWhere.add('simulated = 0');
  }
  const primaries = otherMode?.decisions;
  if (primaryOnly) {
    // Expired rows remain available for history, while active duplicate
    // candidates are unnecessary for an unfiltered dashboard.
    decisionWhere.add('(stop_at <= ? OR is_duplicate = 0)', nowIso);
  } else if (primaries) {
    decisionWhere.add('is_duplicate = 1');
  }
  const decisions = new RecordTableBuilder<DashboardDecisionStatsRecord>(dashboardDecisionRecordSchema, primaries);
  let hasDecisionsWithoutCountry = false;
  // Duplicates that had already expired when the primaries were loaded.
  const loadedDuplicateIds = new Set<string>();
  if (primaries) {
    const primaryDuplicateAt = primaries.column('isDuplicate');
    const primaryInternalIdAt = primaries.column('internalId');
    for (let index = 0; index < primaries.length; index += 1) {
      if (index > 0 && index % DASHBOARD_COPY_YIELD_INTERVAL === 0) await delay(0);
      decisions.copy(primaries, index);
      if (primaryDuplicateAt(index)) loadedDuplicateIds.add(String(primaryInternalIdAt(index)));
    }
    hasDecisionsWithoutCountry = otherMode.hasDecisionsWithoutCountry ?? true;
  }
  const decisionBatches = readDashboardBatches(async (lastDecisionRowId: number) => {
    const batchWhere = decisionWhere.clone();
    batchWhere.add('rowid > ?', lastDecisionRowId);
    return analyticsQueryWorker.all<DashboardDecisionIndexRow>(`
    SELECT rowid, id AS internal_id, COALESCE(upstream_id, CAST(id AS TEXT)) AS upstream_id,
      instance_id, alert_upstream_id, created_at, stop_at, value, country,
      region, city, scenario, as_name, target, type, origin, machine, duration,
      is_duplicate, simulated, extra_data
    FROM decisions NOT INDEXED
    ${batchWhere.toSql()}
    ORDER BY rowid ASC
    LIMIT ?
  `, [...batchWhere.params, DASHBOARD_INDEX_BATCH_SIZE], { label: 'dashboard decision index' });
  }, (row) => row.rowid, 0);
  for await (const decisionRows of decisionBatches) {
    for (let index = 0; index < decisionRows.length; index += 1) {
      const row = decisionRows[index];
      if (loadedDuplicateIds.has(String(row.internal_id))) continue;
      const createdAt = row.created_at || '';
      const timestamp = Date.parse(createdAt);
      if (!Number.isFinite(timestamp)) {
        continue;
      }

      const extraData = parseCachedExtras(row.extra_data);
      const stopAt = row.stop_at || undefined;
      const stopTimestamp = stopAt ? Date.parse(stopAt) : Number.NaN;
      const normalizedStopTimestamp = Number.isFinite(stopTimestamp) ? stopTimestamp : 0;
      const simulated = row.simulated === 1;
      const country = row.country || undefined;
      if (!hasDecisionsWithoutCountry && !normalizeDashboardCountryCode(country)) {
        hasDecisionsWithoutCountry = true;
      }

      decisions.add({
        internalId: row.internal_id as string,
        id: row.upstream_id || row.rowid as number,
        instanceId: row.instance_id as string,
        alertId: row.alert_upstream_id || undefined,
        createdAt,
        stopAt,
        timestamp,
        stopTimestamp: normalizedStopTimestamp,
        value: row.value || undefined,
        country,
        region: row.region || undefined,
        city: row.city || undefined,
        scenario: row.scenario || undefined,
        asName: row.as_name || undefined,
        target: row.target || undefined,
        targets: readExtraStringArray(extraData, 'targets', row.target),
        type: row.type || undefined,
        origin: row.origin || undefined,
        machine: row.machine || undefined,
        machineId: readExtraString(extraData, 'machine_id'),
        machineAlias: readExtraString(extraData, 'machine_alias'),
        duration: row.duration || undefined,
        isDuplicate: row.is_duplicate === 1,
        simulated,
      });
    }

    await delay(0);
  }

  return publishDashboardStatsIndex({
    key: cacheKey,
    scope: instanceId,
    primaryOnly,
    changeEpoch: changePosition.epoch,
    changeRevision: changePosition.revision,
    alerts: alertRecords,
    decisions: decisions.build(),
    completeDecisions: !primaryOnly,
    hasDecisionsWithoutCountry,
  });
}

/** Stores an index unless its key has been invalidated while it was built. */
function publishDashboardStatsIndex(statsCache: DashboardStatsCache): DashboardStatsCache {
  if (statsCache.key === getDashboardStatsCacheKey(statsCache.scope, statsCache.primaryOnly)) {
    storeDashboardStatsCache(statsCache);
  }
  return statsCache;
}

async function getDashboardChangePosition(): Promise<DashboardChangePosition> {
  const row = await analyticsQueryWorker.get<{
    epoch: string | number | null;
    floor: string | number | null;
    revision: string | number | null;
  }>(`
    SELECT
      COALESCE((SELECT value FROM meta WHERE key = 'dashboard_change_epoch'), '1') AS epoch,
      COALESCE((SELECT value FROM meta WHERE key = 'dashboard_change_floor'), '0') AS floor,
      COALESCE((SELECT MAX(revision) FROM dashboard_record_changes), 0) AS revision
  `);
  return {
    epoch: Number(row.epoch) || 1,
    floor: Number(row.floor) || 0,
    revision: Math.max(Number(row.revision) || 0, Number(row.floor) || 0),
  };
}

/** Rows carried over between pauses that let requests through. */
const DASHBOARD_COPY_YIELD_INTERVAL = 20_000;

// Reserve space for inserts so one new row doesn't double every typed array.
// The journal covers all instances, so cap the estimate for small scopes.
function dashboardDeltaCapacity(previous: number, changes: number): number {
  return previous + Math.min(previous, changes);
}

async function updateDashboardStatsIndex(
  cacheKey: string,
  stale: DashboardStatsCache,
  instanceId: string,
  primaryOnly: boolean,
): Promise<DashboardStatsCache> {
  const position = await getDashboardChangePosition();
  if (
    stale.changeEpoch !== position.epoch
    || stale.changeRevision < position.floor
    || stale.changeRevision > position.revision
  ) {
    return buildDashboardStatsIndex(cacheKey, instanceId, primaryOnly);
  }

  const changeParams = [stale.changeRevision, position.revision];
  const otherMode = currentDashboardIndexOfOtherMode(instanceId, primaryOnly, position);
  const reusableAlerts = otherMode?.alerts;
  const reusableDecisions = otherMode?.completeDecisions ? otherMode : undefined;
  const [changedAlerts, changedDecisions] = await Promise.all([
    reusableAlerts ? [] : analyticsQueryWorker.all<DashboardAlertIndexRow>(`
      WITH changed(record_id) AS (
        SELECT record_id
        FROM dashboard_record_changes
        WHERE revision > ? AND revision <= ? AND table_name = 'alerts'
        GROUP BY record_id
      )
      SELECT changed.record_id AS changed_id,
        COALESCE(alerts.upstream_id, CAST(alerts.id AS TEXT)) AS id,
        alerts.id AS internal_id, alerts.instance_id, alerts.created_at,
        alerts.country, alerts.region, alerts.city, alerts.scenario, alerts.kind, alerts.as_name,
        alerts.source_ip, alerts.source_value, alerts.source_range,
        alerts.latitude, alerts.longitude, alerts.target, alerts.machine_id,
        alerts.machine_alias, alerts.machine, alerts.origins, alerts.simulated,
        alerts.extra_data
      FROM changed
      LEFT JOIN alerts ON alerts.id = CAST(changed.record_id AS INTEGER)
    `, changeParams, { label: 'dashboard alert delta' }),
    reusableDecisions ? [] : analyticsQueryWorker.all<DashboardDecisionIndexRow>(`
      WITH changed(record_id) AS (
        SELECT record_id
        FROM dashboard_record_changes
        WHERE revision > ? AND revision <= ? AND table_name = 'decisions'
        GROUP BY record_id
      )
      SELECT changed.record_id AS changed_id, decisions.rowid,
        decisions.id AS internal_id,
        COALESCE(decisions.upstream_id, CAST(decisions.id AS TEXT)) AS upstream_id,
        decisions.instance_id, decisions.alert_upstream_id, decisions.created_at,
        decisions.stop_at, decisions.value, decisions.country, decisions.region,
        decisions.city, decisions.scenario, decisions.as_name, decisions.target,
        decisions.type, decisions.origin, decisions.machine, decisions.duration,
        decisions.is_duplicate, decisions.simulated, decisions.extra_data
      FROM changed
      LEFT JOIN decisions ON decisions.id = changed.record_id
    `, changeParams, { label: 'dashboard decision delta' }),
  ]);

  const nowTimestamp = Date.now();
  const { of: cutoffOf } = getLookbackCutoffs(config, dashboardScopeInstanceIds(instanceId), nowTimestamp);
  const staleAlertInstanceId = stale.alerts.column('instanceId');
  const staleAlertTimestamp = stale.alerts.column('timestamp');
  let alertRecords: RecordTable<DashboardAlertStatsRecord>;
  if (reusableAlerts) {
    alertRecords = reusableAlerts;
  } else if (changedAlerts.length === 0) {
    let anyExpired = false;
    for (let index = 0; index < stale.alerts.length; index += 1) {
      if (staleAlertTimestamp(index) < cutoffOf(staleAlertInstanceId(index))) {
        anyExpired = true;
        break;
      }
    }
    if (!anyExpired) {
      alertRecords = stale.alerts;
    } else {
      const alerts = new RecordTableBuilder<DashboardAlertStatsRecord>(dashboardAlertRecordSchema, stale.alerts);
      for (let index = 0; index < stale.alerts.length; index += 1) {
        if (index > 0 && index % DASHBOARD_COPY_YIELD_INTERVAL === 0) await delay(0);
        if (staleAlertTimestamp(index) < cutoffOf(staleAlertInstanceId(index))) continue;
        alerts.copy(stale.alerts, index);
      }
      alertRecords = alerts.build();
    }
  } else {
    const changedAlertIds = new Set(changedAlerts.map((row) => String(row.changed_id)));
    const alerts = new RecordTableBuilder(
      dashboardAlertRecordSchema, stale.alerts, dashboardDeltaCapacity(stale.alerts.length, changedAlerts.length),
    );
    const staleAlertInternalId = stale.alerts.column('internalId');
    for (let index = 0; index < stale.alerts.length; index += 1) {
      if (index > 0 && index % DASHBOARD_COPY_YIELD_INTERVAL === 0) await delay(0);
      if (staleAlertTimestamp(index) < cutoffOf(staleAlertInstanceId(index))) continue;
      if (changedAlertIds.has(String(staleAlertInternalId(index)))) continue;
      alerts.copy(stale.alerts, index);
    }
    for (const row of changedAlerts) {
      const record = dashboardAlertRecordFromRow(row, instanceId, cutoffOf(row.instance_id));
      if (record) alerts.add(record);
    }
    alertRecords = alerts.build();
  }

  const staleDecisionStop = stale.decisions.column('stopTimestamp');
  const staleDecisionInstanceId = stale.decisions.column('instanceId');
  const staleDecisionTimestamp = stale.decisions.column('timestamp');
  const staleDecisionDuplicate = stale.decisions.column('isDuplicate');
  const staleDecisionCountry = stale.decisions.column('country');
  let decisionRecords: RecordTable<DashboardDecisionStatsRecord>;
  let hasDecisionsWithoutCountry = false;
  // A table that already holds the duplicates keeps them for the other mode.
  const completeDecisions = Boolean(reusableDecisions) || stale.completeDecisions;
  const dropsDuplicates = !completeDecisions;
  if (reusableDecisions) {
    decisionRecords = reusableDecisions.decisions;
    hasDecisionsWithoutCountry = reusableDecisions.hasDecisionsWithoutCountry ?? true;
  } else if (changedDecisions.length === 0) {
    let anyDropped = false;
    for (let index = 0; index < stale.decisions.length; index += 1) {
      const stopTimestamp = staleDecisionStop(index);
      if (staleDecisionTimestamp(index) < cutoffOf(staleDecisionInstanceId(index)) && stopTimestamp <= nowTimestamp) {
        anyDropped = true;
        break;
      }
      if (dropsDuplicates && stopTimestamp > nowTimestamp && staleDecisionDuplicate(index)) {
        anyDropped = true;
        break;
      }
    }
    if (!anyDropped) {
      decisionRecords = stale.decisions;
      hasDecisionsWithoutCountry = stale.hasDecisionsWithoutCountry ?? true;
    } else {
      const decisions = new RecordTableBuilder<DashboardDecisionStatsRecord>(dashboardDecisionRecordSchema, stale.decisions);
      for (let index = 0; index < stale.decisions.length; index += 1) {
        if (index > 0 && index % DASHBOARD_COPY_YIELD_INTERVAL === 0) await delay(0);
        const stopTimestamp = staleDecisionStop(index);
        if (staleDecisionTimestamp(index) < cutoffOf(staleDecisionInstanceId(index)) && stopTimestamp <= nowTimestamp) continue;
        if (dropsDuplicates && stopTimestamp > nowTimestamp && staleDecisionDuplicate(index)) continue;
        if (!hasDecisionsWithoutCountry && !normalizeDashboardCountryCode(staleDecisionCountry(index))) {
          hasDecisionsWithoutCountry = true;
        }
        decisions.copy(stale.decisions, index);
      }
      decisionRecords = decisions.build();
    }
  } else {
    const changedDecisionIds = new Set(changedDecisions.map((row) => String(row.changed_id)));
    const decisions = new RecordTableBuilder(
      dashboardDecisionRecordSchema, stale.decisions, dashboardDeltaCapacity(stale.decisions.length, changedDecisions.length),
    );
    const staleDecisionInternalId = stale.decisions.column('internalId');
    for (let index = 0; index < stale.decisions.length; index += 1) {
      if (index > 0 && index % DASHBOARD_COPY_YIELD_INTERVAL === 0) await delay(0);
      const stopTimestamp = staleDecisionStop(index);
      if (staleDecisionTimestamp(index) < cutoffOf(staleDecisionInstanceId(index)) && stopTimestamp <= nowTimestamp) continue;
      if (dropsDuplicates && stopTimestamp > nowTimestamp && staleDecisionDuplicate(index)) continue;
      if (changedDecisionIds.has(String(staleDecisionInternalId(index)))) continue;
      if (!hasDecisionsWithoutCountry && !normalizeDashboardCountryCode(staleDecisionCountry(index))) {
        hasDecisionsWithoutCountry = true;
      }
      decisions.copy(stale.decisions, index);
    }
    for (const row of changedDecisions) {
      const record = dashboardDecisionRecordFromRow(
        row,
        instanceId,
        dropsDuplicates,
        cutoffOf(row.instance_id),
        nowTimestamp,
      );
      if (record) {
        if (!hasDecisionsWithoutCountry && !normalizeDashboardCountryCode(record.country)) {
          hasDecisionsWithoutCountry = true;
        }
        decisions.add(record);
      }
    }
    decisionRecords = decisions.build();
  }

  return publishDashboardStatsIndex({
    key: cacheKey,
    scope: instanceId,
    primaryOnly,
    changeEpoch: position.epoch,
    changeRevision: position.revision,
    alerts: alertRecords,
    decisions: decisionRecords,
    completeDecisions,
    hasDecisionsWithoutCountry,
  });
}

function dashboardAlertRecordFromRow(
  row: DashboardAlertIndexRow,
  instanceId: string,
  sinceTimestamp: number,
): DashboardAlertStatsRecord | null {
  if (row.internal_id === null || !row.instance_id || !row.created_at || row.id === null) return null;
  const timestamp = Date.parse(row.created_at);
  if (
    !Number.isFinite(timestamp)
    || timestamp < sinceTimestamp
    || !dashboardScopeIncludes(instanceId, row.instance_id)
    || (!config.simulationsEnabled && row.simulated === 1)
  ) return null;
  const simulated = row.simulated === 1;
  return {
    internalId: row.internal_id,
    id: row.id,
    instanceId: row.instance_id,
    createdAt: row.created_at,
    timestamp,
    country: row.country || undefined,
    region: row.region || undefined,
    city: row.city || undefined,
    scenario: row.scenario || undefined,
    kind: row.kind || undefined,
    asName: row.as_name || undefined,
    ip: row.source_ip || undefined,
    sourceValue: row.source_value || undefined,
    sourceRange: row.source_range || undefined,
    latitude: normalizeDashboardCoordinate(row.latitude, -90, 90),
    longitude: normalizeDashboardCoordinate(row.longitude, -180, 180),
    target: row.target || undefined,
    targets: readExtraStringArray(row.extra_data, 'targets', row.target),
    machine: row.machine || undefined,
    machineId: row.machine_id || undefined,
    machineAlias: row.machine_alias || undefined,
    origins: row.origins?.split(/\s+/).filter(Boolean),
    simulated,
  };
}

function dashboardDecisionRecordFromRow(
  row: DashboardDecisionIndexRow,
  instanceId: string,
  dropsDuplicates: boolean,
  sinceTimestamp: number,
  nowTimestamp: number,
): DashboardDecisionStatsRecord | null {
  if (row.internal_id === null || !row.instance_id || !row.created_at) return null;
  const timestamp = Date.parse(row.created_at);
  const stopTimestamp = row.stop_at ? Date.parse(row.stop_at) : Number.NaN;
  const normalizedStopTimestamp = Number.isFinite(stopTimestamp) ? stopTimestamp : 0;
  if (
    !Number.isFinite(timestamp)
    || (timestamp < sinceTimestamp && normalizedStopTimestamp <= nowTimestamp)
    || !dashboardScopeIncludes(instanceId, row.instance_id)
    || (!config.simulationsEnabled && row.simulated === 1)
    || (dropsDuplicates && normalizedStopTimestamp > nowTimestamp && row.is_duplicate === 1)
  ) return null;
  const extraData = parseRecordExtras(row.extra_data);
  return {
    internalId: row.internal_id,
    id: row.upstream_id || row.rowid || row.internal_id,
    instanceId: row.instance_id,
    alertId: row.alert_upstream_id || undefined,
    createdAt: row.created_at,
    stopAt: row.stop_at || undefined,
    timestamp,
    stopTimestamp: normalizedStopTimestamp,
    value: row.value || undefined,
    country: row.country || undefined,
    region: row.region || undefined,
    city: row.city || undefined,
    scenario: row.scenario || undefined,
    asName: row.as_name || undefined,
    target: row.target || undefined,
    targets: readExtraStringArray(extraData, 'targets', row.target),
    type: row.type || undefined,
    origin: row.origin || undefined,
    machine: row.machine || undefined,
    machineId: readExtraString(extraData, 'machine_id'),
    machineAlias: readExtraString(extraData, 'machine_alias'),
    duration: row.duration || undefined,
    isDuplicate: row.is_duplicate === 1,
    simulated: row.simulated === 1,
  };
}

function storeDashboardStatsCache(statsCache: DashboardStatsCache): void {
  for (const [existingKey, cached] of state.dashboardStatsCaches) {
    if (cached.scope !== statsCache.scope) continue;
    if (cached.primaryOnly === statsCache.primaryOnly) {
      state.dashboardStatsCaches.delete(existingKey);
    } else if (statsCache.completeDecisions) {
      // This index serves the other mode too, so do not keep a second pair of
      // tables for it: share these, or drop an index that has fallen behind.
      const current = cached.changeEpoch === statsCache.changeEpoch
        && cached.changeRevision === statsCache.changeRevision;
      if (!current) {
        state.dashboardStatsCaches.delete(existingKey);
      } else if (cached.decisions !== statsCache.decisions) {
        state.dashboardStatsCaches.set(existingKey, {
          ...cached,
          alerts: statsCache.alerts,
          decisions: statsCache.decisions,
          completeDecisions: true,
          hasDecisionsWithoutCountry: statsCache.hasDecisionsWithoutCountry,
        });
      }
    }
  }
  state.dashboardStatsCaches.set(statsCache.key, statsCache);
  while (state.dashboardStatsCaches.size > Math.max(4, (config.instances.length + 1) * 2)) {
    const oldest = state.dashboardStatsCaches.keys().next().value;
    if (oldest) state.dashboardStatsCaches.delete(oldest);
    else break;
  }
  const sameEpoch = [...state.dashboardStatsCaches.values()]
    .filter((cached) => cached.changeEpoch === statsCache.changeEpoch);
  const pruneThrough = sameEpoch.length > 0
    ? Math.min(...sameEpoch.map((cached) => cached.changeRevision))
    : statsCache.changeRevision;
  database.pruneDashboardRecordChanges(statsCache.changeEpoch, pruneThrough);
}

async function yieldDashboardWarmupToDecisionLists(): Promise<void> {
  while (activeAlertListQueries > 0 || activeDecisionListQueries > 0) {
    await delay(10);
  }
}

async function buildDashboardStats(
  filters: DashboardStatsFilters,
  requestSignal?: AbortSignal,
): Promise<DashboardStatsResponse> {
  // A secondary sync can finish while a large Combined index or response is
  // being assembled. Scope generations make that work obsolete. Retry here
  // so a response that completes after the commit can never expose the old
  // generation or put it back into a current cache entry.
  while (true) {
    const primaryOnly = dashboardFiltersUseStoredActiveDecisionPrimaries(filters);
    const indexScope = dashboardIndexScope(filters);
    const statsIndex = await getDashboardStatsIndex(indexScope, primaryOnly);
    if (statsIndex.key !== getDashboardStatsCacheKey(indexScope, primaryOnly)) continue;
    if (requestSignal?.aborted || isDashboardStatsResponseSuperseded(filters)) {
      return createEmptyDashboardStatsResponse({ pending: true });
    }

    const responseCacheKey = getDashboardStatsResponseCacheKey(statsIndex.key, filters);
    const cachedResponse = state.dashboardStatsResponseCache.get(responseCacheKey);
    const cachedResponseValidUntil = state.dashboardStatsResponseValidUntil.get(responseCacheKey) || 0;
    if (cachedResponse && cachedResponseValidUntil > Date.now()) {
      if (statsIndex.key === getDashboardStatsCacheKey(indexScope, primaryOnly)) return cachedResponse;
      continue;
    }
    state.dashboardStatsResponseCache.delete(responseCacheKey);
    state.dashboardStatsResponseValidUntil.delete(responseCacheKey);

    const pending = state.dashboardStatsResponsePromises.get(responseCacheKey);
    if (pending) {
      const response = await pending;
      if (statsIndex.key === getDashboardStatsCacheKey(indexScope, primaryOnly)) return response;
      continue;
    }

    const responseScopeKey = getDashboardStatsResponseScopeKey(filters);
    const responseRequestKey = getDashboardStatsRequestKey(filters);
    const activeResponses = activeDashboardStatsResponses.get(responseScopeKey) || new Set();
    const controller = new AbortController();
    const abortFromRequest = () => controller.abort();
    requestSignal?.addEventListener('abort', abortFromRequest, { once: true });
    if (requestSignal?.aborted) controller.abort();
    const activeControllers = activeDashboardStatsResponseControllers.get(responseScopeKey) || new Set();
    const activeController = { key: responseRequestKey, controller };
    activeControllers.add(activeController);
    activeDashboardStatsResponseControllers.set(responseScopeKey, activeControllers);
    let promise!: Promise<DashboardStatsResponse>;
    promise = buildDashboardStatsResponse(
      statsIndex,
      filters,
      responseCacheKey,
      controller.signal,
    ).finally(() => {
      requestSignal?.removeEventListener('abort', abortFromRequest);
      state.dashboardStatsResponsePromises.delete(responseCacheKey);
      activeResponses.delete(promise);
      if (activeResponses.size === 0) {
        activeDashboardStatsResponses.delete(responseScopeKey);
      }
      activeControllers.delete(activeController);
      if (activeControllers.size === 0) {
        activeDashboardStatsResponseControllers.delete(responseScopeKey);
      }
    });
    activeResponses.add(promise);
    activeDashboardStatsResponses.set(responseScopeKey, activeResponses);
    state.dashboardStatsResponsePromises.set(responseCacheKey, promise);
    const response = await promise;
    if (statsIndex.key === getDashboardStatsCacheKey(indexScope, primaryOnly)) return response;
  }
}

/** Records what a dashboard shows now and cancels builds that no dashboard waits for any more. */
function noteDashboardStatsRequest(filters: DashboardStatsFilters, clientKey: string): void {
  const responseScopeKey = getDashboardStatsResponseScopeKey(filters);
  const now = Date.now();
  const left = [dashboardClientRequests.get(clientKey)];
  dashboardClientRequests.delete(clientKey);
  dashboardClientRequests.set(clientKey, {
    responseScopeKey,
    requestKey: getDashboardStatsRequestKey(filters),
    at: now,
  });
  for (const [key, request] of dashboardClientRequests) {
    if (dashboardClientRequests.size <= DASHBOARD_CLIENT_MAX_ENTRIES && now - request.at <= DASHBOARD_CLIENT_TTL_MS) break;
    dashboardClientRequests.delete(key);
    left.push(request);
  }
  for (const request of left) {
    if (request) dropQueuedDashboardStatsFilters(request.responseScopeKey, request.requestKey);
  }
  for (const active of activeDashboardStatsResponseControllers.get(responseScopeKey) || []) {
    if (isDashboardStatsRequestSuperseded(responseScopeKey, active.key)) active.controller.abort();
  }
}

function createEmptyDashboardStatsResponse(options: { pending?: boolean } = {}): DashboardStatsResponse {
  const totals: DashboardStatsTotals = {
    alerts: 0,
    decisions: 0,
    simulatedAlerts: 0,
    simulatedDecisions: 0,
  };

  return {
    pending: options.pending || undefined,
    retryAfterMs: options.pending ? 1_500 : undefined,
    totals,
    filteredTotals: totals,
    globalTotal: 0,
    topTargets: [],
    topMachines: [],
    topCountries: [],
    allCountries: [],
    attackLocations: [],
    topScenarios: [],
    topAS: [],
    topIPs: [],
    series: {
      alertsHistory: [],
      simulatedAlertsHistory: [],
      decisionsHistory: [],
      simulatedDecisionsHistory: [],
      activeDecisionsHistory: [],
      activeSimulatedDecisionsHistory: [],
      unfilteredAlertsHistory: [],
      unfilteredSimulatedAlertsHistory: [],
      unfilteredDecisionsHistory: [],
      unfilteredSimulatedDecisionsHistory: [],
    },
  };
}

function isDashboardStatsBuildInProgress(filters: DashboardStatsFilters): boolean {
  // A finished response is served even while the statistics of another dashboard are built.
  if (hasCurrentDashboardStatsResponse(filters)) return false;
  const responseScopeKey = getDashboardStatsResponseScopeKey(filters);
  const indexKey = getDashboardStatsCacheKey(
    dashboardIndexScope(filters),
    dashboardFiltersUseStoredActiveDecisionPrimaries(filters),
  );
  if (!state.dashboardStatsCaches.has(indexKey)) {
    return state.dashboardStatsIndexPromises.has(indexKey)
      || Boolean(activeDashboardStatsResponses.get(responseScopeKey)?.size)
      || dashboardStatsWarmRunners.has(responseScopeKey);
  }

  return Boolean(activeDashboardStatsResponses.get(responseScopeKey)?.size)
    || dashboardStatsWarmRunners.has(responseScopeKey);
}

function hasCurrentDashboardStatsResponse(filters: DashboardStatsFilters): boolean {
  const indexKey = getDashboardStatsCacheKey(
    dashboardIndexScope(filters),
    dashboardFiltersUseStoredActiveDecisionPrimaries(filters),
  );
  const responseCacheKey = getDashboardStatsResponseCacheKey(indexKey, filters);
  return state.dashboardStatsCaches.has(indexKey)
    && state.dashboardStatsResponseCache.has(responseCacheKey)
    && (state.dashboardStatsResponseValidUntil.get(responseCacheKey) || 0) > Date.now();
}

/** Forgets queued filters that a dashboard left, unless another one shows them. */
function dropQueuedDashboardStatsFilters(responseScopeKey: string, requestKey: string): void {
  for (const request of dashboardClientRequests.values()) {
    if (request.responseScopeKey === responseScopeKey && request.requestKey === requestKey) return;
  }
  const queued = queuedDashboardStatsWarmFilters.get(responseScopeKey);
  queued?.delete(requestKey);
  if (queued?.size === 0) queuedDashboardStatsWarmFilters.delete(responseScopeKey);
}

function takeQueuedDashboardStatsFilters(responseScopeKey: string): DashboardStatsFilters | undefined {
  const queued = queuedDashboardStatsWarmFilters.get(responseScopeKey);
  for (const [requestKey, filters] of queued || []) {
    queued!.delete(requestKey);
    if (queued!.size === 0) queuedDashboardStatsWarmFilters.delete(responseScopeKey);
    if (!isDashboardStatsRequestSuperseded(responseScopeKey, requestKey)) return filters;
  }
  return undefined;
}

function warmDashboardStatsCache(filters: DashboardStatsFilters): void {
  const responseScopeKey = getDashboardStatsResponseScopeKey(filters);
  const queued = queuedDashboardStatsWarmFilters.get(responseScopeKey) || new Map<string, DashboardStatsFilters>();
  queued.set(getDashboardStatsRequestKey(filters), { ...filters });
  queuedDashboardStatsWarmFilters.set(responseScopeKey, queued);
  if (dashboardStatsWarmRunners.has(responseScopeKey)) return;

  const runner = (async () => {
    while (true) {
      const nextFilters = takeQueuedDashboardStatsFilters(responseScopeKey);
      if (!nextFilters) return;

      const primaryOnly = dashboardFiltersUseStoredActiveDecisionPrimaries(nextFilters);
      try {
        // Requests that share an index start their builds once it is ready. Wait for
        // it first, so that the check below sees them and builds stay one at a time.
        await getDashboardStatsIndex(dashboardIndexScope(nextFilters), primaryOnly);
        const activeResponses = activeDashboardStatsResponses.get(responseScopeKey);
        if (activeResponses?.size) {
          await Promise.allSettled([...activeResponses]);
        }
        const warmingKey = getDashboardStatsCacheKey(dashboardIndexScope(nextFilters), primaryOnly);
        const response = await buildDashboardStats(nextFilters);
        if (response.pending) continue;
        if (
          warmingKey !== getDashboardStatsCacheKey(dashboardIndexScope(nextFilters), primaryOnly)
          || state.dashboardStatsReadyPublishedKeys.has(warmingKey)
          || !state.cacheRefreshCompletedAt
        ) {
          continue;
        }

        // A cold dashboard request initially receives the previous response
        // with pending=true. Notify clients when the newest queued response is
        // read-visible; intermediate range changes are deliberately skipped.
        state.dashboardStatsReadyPublishedKeys.add(warmingKey);
        // Addressed to the instances the statistics cover, so that users limited to them are told.
        publishCacheUpdate(state.cacheRefreshCompletedAt, dashboardScopeInstanceIds(dashboardIndexScope(nextFilters)));
      } catch (error: any) {
        console.error('Failed to warm dashboard statistics cache:', error.message);
      }
    }
  })().finally(() => {
    dashboardStatsWarmRunners.delete(responseScopeKey);
    const queuedFilters = takeQueuedDashboardStatsFilters(responseScopeKey);
    if (queuedFilters) warmDashboardStatsCache(queuedFilters);
  });
  dashboardStatsWarmRunners.set(responseScopeKey, runner);
}

async function prepareDashboardStatsAfterRefresh(
  dataChanged: boolean,
  instanceId?: string,
  options: { force?: boolean } = {},
): Promise<boolean> {
  if (dataChanged) {
    // Preserve the last complete response while the new analytics generation
    // warms. Dashboard requests mark it pending, while list endpoints can
    // immediately read the newly committed SQLite revision.
    invalidateDashboardStatsCache(instanceId, { preserveStale: true });
  } else {
    invalidateFacetResponses();
    if (!state.lastDashboardStatsFilters) return false;
    if (
      instanceId
      && state.lastDashboardStatsFilters.instanceId !== 'all'
      && state.lastDashboardStatsFilters.instanceId !== instanceId
    ) {
      return false;
    }
    const indexKey = getDashboardStatsCacheKey(
      dashboardIndexScope(state.lastDashboardStatsFilters),
      dashboardFiltersUseStoredActiveDecisionPrimaries(state.lastDashboardStatsFilters),
    );
    const responseKey = getDashboardStatsResponseCacheKey(indexKey, state.lastDashboardStatsFilters);
    if (
      state.dashboardStatsResponseCache.has(responseKey)
      && (state.dashboardStatsResponseValidUntil.get(responseKey) || 0) > Date.now()
    ) {
      return false;
    }
    // Time-dependent decision state can change without a SQLite mutation.
    // Keep the expensive row index and rebuild only cached responses so the
    // dashboard and list endpoints use the same current timestamp semantics.
    invalidateDashboardStatsResponses({ preserveStale: true, invalidateFacets: false });
  }
  if (!state.lastDashboardStatsFilters) return false;
  if (
    instanceId
    && state.lastDashboardStatsFilters.instanceId !== 'all'
    && state.lastDashboardStatsFilters.instanceId !== instanceId
  ) {
    return false;
  }
  // A dashboard visit used to make every future refresh rebuild the entire
  // dashboard index, even after the user moved to Alerts or Decisions. Keep
  // eager preparation only while dashboard requests are still active. An
  // inactive dashboard builds synchronously from the published database
  // revision on its next request, so it cannot expose a mixed revision.
  const dashboardActivityWindowMs = Math.max(10_000, state.refreshIntervalMs * 2);
  if (
    !options.force
    && Date.now() - state.lastDashboardStatsRequestedAt > dashboardActivityWindowMs
  ) {
    return false;
  }
  // Build the shared row index first. The user may change dashboard filters
  // while a large post-refresh index is being assembled; in that case only
  // prepare the latest requested response instead of finishing an obsolete
  // filter and then scanning the same rows again.
  const indexFilters = { ...state.lastDashboardStatsFilters };
  await getDashboardStatsIndex(
    dashboardIndexScope(indexFilters),
    dashboardFiltersUseStoredActiveDecisionPrimaries(indexFilters),
  );
  const responseFilters = state.lastDashboardStatsFilters;
  if (
    instanceId
    && responseFilters.instanceId !== 'all'
    && responseFilters.instanceId !== instanceId
  ) {
    return true;
  }
  const response = await buildDashboardStats(responseFilters);
  return response.pending !== true;
}

function prepareDashboardStatsAfterRefreshInBackground(
  dataChanged: boolean,
  instanceId: string | undefined,
  refreshLabel: string,
  onPrepared?: () => void,
): void {
  const startedAt = Date.now();
  // Cache invalidation happens synchronously before the first await in
  // prepareDashboardStatsAfterRefresh. The publication writer can therefore
  // be released as soon as this function returns; only the expensive warm-up
  // continues in the background.
  void prepareDashboardStatsAfterRefresh(dataChanged, instanceId).then((prepared) => {
    if (!prepared) return;
    console.log(`Dashboard statistics prepared in ${formatElapsedTime(Date.now() - startedAt)}.`);
    onPrepared?.();
  }).catch((error: any) => {
    // Dashboard requests retain their normal lazy-build fallback if cache
    // preparation fails; a reporting-cache failure must not lose a valid
    // LAPI delta or prevent the next refresh from running.
    console.error(`Failed to prepare dashboard statistics after ${refreshLabel}:`, error.message);
  });
}

async function buildDashboardStatsResponse(
  statsIndex: DashboardStatsCache,
  filters: DashboardStatsFilters,
  responseCacheKey: string,
  signal: AbortSignal,
): Promise<DashboardStatsResponse> {
  const responseScopeKey = getDashboardStatsResponseScopeKey(filters);
  const responseRequestKey = getDashboardStatsRequestKey(filters);
  const isSuperseded = (): boolean => isDashboardStatsRequestSuperseded(responseScopeKey, responseRequestKey);
  if (signal.aborted || isSuperseded()) {
    return createEmptyDashboardStatsResponse({ pending: true });
  }
  const nowTimestamp = Date.now();
  const queriedIds = filters.instanceId === 'all' ? dashboardScopeInstanceIds(statsIndex.scope) : [filters.instanceId];
  const lookbackCutoffs = getLookbackCutoffs(config, queriedIds, nowTimestamp);
  let responseValidUntil = nowTimestamp + 60 * 60_000;
  const lookbackDays = Math.max(1, Math.round(lookbackHours(getLongestLookback(config, queriedIds).period) / 24));
  const includeTimeBoundary = (timestamp: number) => {
    if (timestamp > nowTimestamp && timestamp < responseValidUntil) {
      responseValidUntil = timestamp;
    }
  };
  // Dashboard buckets only have hour/day precision. Without an IANA timezone the
  // offset is fixed, so one entry per local hour/day suffices. With an IANA
  // timezone, cache by UTC minute so DST transitions stay exact.
  const includeHour = filters.granularity === 'hour';
  const offsetMs = filters.timezoneOffsetMinutes * 60_000;
  const fixedBucketUnitMs = includeHour ? 3_600_000 : 86_400_000;
  const dashboardBucketKeys = new Map<number, string>();
  const resolveDashboardBucketKey = (timestamp: number): string => {
    const slot = filters.timeZone
      ? Math.floor(timestamp / 60_000)
      : Math.floor((timestamp - offsetMs) / fixedBucketUnitMs);
    const cached = dashboardBucketKeys.get(slot);
    if (cached !== undefined) return cached;
    const bucketKey = getDashboardBucketKeyFromTimestamp(timestamp, filters);
    dashboardBucketKeys.set(slot, bucketKey);
    return bucketKey;
  };
  const instanceNameById = new Map(
    config.instances.map((instance) => [instance.id, instance.name]),
  );
  const compiledDashboardSearch = compileAlertSearch(
    filters.q,
    { machineEnabled: true, originEnabled: true },
    {
      timezoneOffsetMinutes: filters.timezoneOffsetMinutes,
      timeZone: filters.timeZone,
    },
  );
  const compiledDashboardDecisionSearch = compileDecisionSearch(
    filters.decisionQ,
    { machineEnabled: true, originEnabled: true },
    {
      timezoneOffsetMinutes: filters.timezoneOffsetMinutes,
      timeZone: filters.timeZone,
    },
  );
  const alertInstanceIdAt = statsIndex.alerts.column('instanceId');
  const dashboardAlertKindByRef = compiledDashboardDecisionSearch.ok
    && searchAstContainsField(compiledDashboardDecisionSearch.ast, 'kind')
    ? new Map<string, string>()
    : null;
  if (dashboardAlertKindByRef) {
    // Active decisions can outlive the alert window. Read only the missing
    // metadata, without adding those alerts to counts, charts or IP filters.
    const where = createSqlWhere();
    addDashboardScope(where, statsIndex.scope);
    const lookback = createLookbackCondition(config, queriedIds, nowTimestamp);
    where.add('created_at < ?', new Date(lookbackCutoffs.newest).toISOString());
    if (lookbackCutoffs.isMixed) where.add(`NOT (${lookback.sql})`, ...lookback.params);
    where.add('kind IS NOT NULL');
    where.add(`EXISTS (
      SELECT 1 FROM decisions
      WHERE decisions.alert_id = alerts.id
        AND (decisions.stop_at > ? OR (${lookback.sql.replaceAll(/\b(created_at|instance_id)\b/g, 'decisions.$1')}))
    )`, new Date(nowTimestamp).toISOString(), ...lookback.params);
    try {
      const olderAlerts = await analyticsQueryWorker.all<{ instance_id: string; id: string; kind: string }>(`
        SELECT instance_id, COALESCE(upstream_id, CAST(id AS TEXT)) AS id, kind
        FROM alerts
        ${where.toSql()}
      `, where.params, { label: 'dashboard retained alert kinds', signal });
      if (signal.aborted || isSuperseded()) return createEmptyDashboardStatsResponse({ pending: true });
      for (const row of olderAlerts) {
        dashboardAlertKindByRef.set(`${row.instance_id}\u0000${row.id}`, row.kind);
      }
    } catch (error) {
      if (signal.aborted) return createEmptyDashboardStatsResponse({ pending: true });
      throw error;
    }
  }
  const dashboardSearchPredicate = compiledDashboardSearch.ok && compiledDashboardSearch.ast !== null
    ? createDashboardAlertSearch(statsIndex.alerts, instanceNameById, compiledDashboardSearch.predicate)
    : null;
  const dashboardDecisionSearchPredicate = compiledDashboardDecisionSearch.ok && compiledDashboardDecisionSearch.ast !== null
    ? createDashboardDecisionSearch(
      statsIndex.decisions, instanceNameById, dashboardAlertKindByRef, nowTimestamp, compiledDashboardDecisionSearch.predicate,
    )
    : null;
  // Keep the database totals query concurrent with the in-memory chart
  // aggregation, but attach its rejection handler immediately. A slow
  // analytics worker used to let this promise reject while the dashboard
  // loops or location resolver were still running; Node then treated the
  // temporarily unhandled rejection as a fatal process error.
  const exactListTotalsResultPromise = queryDashboardFilteredListTotals(
    filters,
    compiledDashboardSearch.ok ? compiledDashboardSearch.ast : null,
    compiledDashboardDecisionSearch.ok ? compiledDashboardDecisionSearch.ast : null,
    nowTimestamp,
    signal,
  ).then(
    (value) => ({ value, error: null as Error | null }),
    (error: unknown) => ({
      value: null,
      error: error instanceof Error ? error : new Error(String(error)),
    }),
  );
  const currentActiveDecisionTotalsPromise = statsIndex.primaryOnly
    ? (() => {
      const where = createSqlWhere();
      where.add('stop_at > ?', new Date(nowTimestamp).toISOString());
      addInstanceScope(where, filters.instanceId, filters.scopeInstanceIds);
      if (!config.simulationsEnabled) where.add('simulated = 0');
      const indexHint = filters.instanceId === 'all' && !filters.scopeInstanceIds
        ? 'INDEXED BY idx_decisions_duplicate_filters'
        : '';
      return analyticsQueryWorker.all<{ simulated: number; count: number }>(`
        SELECT simulated, COUNT(*) AS count
        FROM decisions ${indexHint}
        ${where.toSql()}
        GROUP BY simulated
      `, where.params, { label: 'dashboard active decision totals', signal }).then(
        (rows) => ({ rows, error: null as Error | null }),
        (error: unknown) => ({
          rows: [] as Array<{ simulated: number; count: number }>,
          error: error instanceof Error ? error : new Error(String(error)),
        }),
      );
    })()
    : null;

  // A separate slider only needs history buckets, never the top-list maps.
  const filteredAlertAccumulator = createDashboardStatsAccumulator();
  const needsAlertCountryByIp = statsIndex.hasDecisionsWithoutCountry !== false;
  const alertCountryByIp = new Map<string, string>();
  const needsAlertIpJoin = !filters.decisionQ && requiresDashboardAlertIpJoin(filters);
  const dashboardHasDateRange = Boolean(filters.dateStart || filters.dateEnd);
  const sliderAlertAccumulator = dashboardHasDateRange ? createDashboardStatsAccumulator() : null;
  const sliderAlertIps = new Set<string>();
  const filteredAlertIps = dashboardHasDateRange ? new Set<string>() : sliderAlertIps;
  let currentAlerts = 0;
  let currentSimulatedAlerts = 0;
  let globalTotal = 0;
  const filterAllInstances = filters.instanceId === 'all';
  const filterCountry = filters.country;
  const filterScenario = filters.scenario;
  const filterAs = filters.as;
  const filterIp = filters.ip;
  const filterTarget = filters.target;
  const filterSimulation = filters.simulation;
  // Filter events at the requested precision, independently of chart granularity.
  const { start, end } = resolveDateRange(filters);

  const alertKindAt = statsIndex.alerts.column('kind');
  const alertIdAt = statsIndex.alerts.column('id');
  const alertTimestampAt = statsIndex.alerts.column('timestamp');
  const alertSimulatedAt = statsIndex.alerts.column('simulated');
  const alertCountryAt = statsIndex.alerts.column('country');
  const alertScenarioAt = statsIndex.alerts.column('scenario');
  const alertAsNameAt = statsIndex.alerts.column('asName');
  const alertIpAt = statsIndex.alerts.column('ip');
  const alertTargetAt = statsIndex.alerts.column('target');
  const alertMachineAt = statsIndex.alerts.column('machine');
  const alertMachineIdAt = statsIndex.alerts.column('machineId');
  const alertLatitudeAt = statsIndex.alerts.column('latitude');
  const alertLongitudeAt = statsIndex.alerts.column('longitude');

  for (let index = 0; index < statsIndex.alerts.length; index += 1) {
    if (index > 0 && index % DASHBOARD_LOOP_YIELD_INTERVAL === 0) {
      await delay(0);
      if (signal.aborted || isSuperseded()) {
        return createEmptyDashboardStatsResponse({ pending: true });
      }
    }
    if (!filterAllInstances && alertInstanceIdAt(index) !== filters.instanceId) continue;
    // The same index can serve both filter modes across a moving lookback window.
    // Apply the inclusive SQL cutoff before counting rows or building decision joins.
    const timestamp = alertTimestampAt(index);
    const cutoff = lookbackCutoffs.of(alertInstanceIdAt(index));
    if (timestamp < cutoff) continue;
    includeTimeBoundary(timestamp + nowTimestamp - cutoff + 1);
    currentAlerts += 1;
    if (dashboardAlertKindByRef) {
      const kind = alertKindAt(index);
      if (kind) dashboardAlertKindByRef.set(`${alertInstanceIdAt(index)}\u0000${alertIdAt(index)}`, kind);
    }
    const ip = alertIpAt(index);
    const country = alertCountryAt(index);
    if (needsAlertCountryByIp && ip && country && country !== 'Unknown') {
      alertCountryByIp.set(ip, country);
    }

    const simulated = alertSimulatedAt(index);
    if (simulated) currentSimulatedAlerts += 1;
    if (!matchesDashboardSimulationFilter(simulated, filterSimulation)) {
      continue;
    }
    globalTotal += 1;

    if (filterCountry && country !== filterCountry) continue;
    const scenario = alertScenarioAt(index);
    if (filterScenario && scenario !== filterScenario) continue;
    const asName = alertAsNameAt(index);
    if (filterAs && asName !== filterAs) continue;
    if (filterIp && !matchesIpSearchValue(ip, filterIp)) continue;
    const target = alertTargetAt(index);
    if (filterTarget && target !== filterTarget) continue;
    if (dashboardSearchPredicate && !dashboardSearchPredicate(index)) continue;

    const bucketKey = resolveDashboardBucketKey(timestamp);
    const matchesFiltered = timestamp >= start && timestamp <= end;

    if (sliderAlertAccumulator) addDashboardAlertBucketsFields(sliderAlertAccumulator, simulated, bucketKey);
    if (needsAlertIpJoin && ip) {
      sliderAlertIps.add(ip);
    }

    if (matchesFiltered) {
      addDashboardAlertFields(
        filteredAlertAccumulator,
        simulated,
        country,
        scenario,
        asName,
        ip,
        target,
        alertMachineIdAt(index),
        alertMachineAt(index),
        bucketKey,
      );
      addDashboardAttackLocationCoords(
        filteredAlertAccumulator.attackLocations,
        alertLatitudeAt(index),
        alertLongitudeAt(index),
        simulated,
      );
      if (needsAlertIpJoin && dashboardHasDateRange && ip) {
        filteredAlertIps.add(ip);
      }
    }
  }

  const filteredDecisionAccumulator = createDashboardDecisionAccumulator();
  const chartDecisionAccumulator = createDashboardDecisionAccumulator();
  // Without a date window every slider series has the same counts as its chart.
  const sliderDecisionAccumulator = dashboardHasDateRange ? createDashboardDecisionAccumulator() : null;
  // When no filter can split a duplicate group, aggregate the stored
  // primaries directly and skip ranking.
  const useStoredActiveDecisionPrimaries = statsIndex.primaryOnly;
  // The slider deliberately ignores the selected date window. For a
  // date-only dashboard request its membership therefore still matches the
  // persisted duplicate groups, even though the filtered chart must rerank
  // decisions inside that date window.
  const useStoredSliderActiveDecisionPrimaries = !filters.q
    && !filters.decisionQ
    && !filterCountry
    && !filterScenario
    && !filterAs
    && !filterIp
    && !filterTarget;
  const filteredPrimaries = createDashboardDecisionPrimaries(statsIndex.decisions);
  const sliderPrimaries = dashboardHasDateRange && !useStoredSliderActiveDecisionPrimaries
    ? createDashboardDecisionPrimaries(statsIndex.decisions)
    : null;
  let currentActiveDecisions = 0;
  let currentActiveSimulatedDecisions = 0;
  const addFilteredActiveDecisionFields = (
    timestamp: number,
    simulated: boolean,
    decisionCountry: string | undefined,
    value: string | undefined,
  ): void => {
    const bucketKey = resolveDashboardBucketKey(timestamp);
    addDashboardDecisionFields(chartDecisionAccumulator, simulated, true, bucketKey);
    const country = normalizeDashboardCountryCode(decisionCountry)
      || (value ? alertCountryByIp.get(value) : undefined);
    addDashboardDecisionCountryFields(filteredDecisionAccumulator, simulated, country, true);
    if (simulated) {
      filteredDecisionAccumulator.simulatedDecisions += 1;
    } else {
      filteredDecisionAccumulator.decisions += 1;
    }
  };

  const decisionInstanceIdAt = statsIndex.decisions.column('instanceId');
  const decisionTimestampAt = statsIndex.decisions.column('timestamp');
  const decisionStopTimestampAt = statsIndex.decisions.column('stopTimestamp');
  const decisionSimulatedAt = statsIndex.decisions.column('simulated');
  const decisionDuplicateAt = statsIndex.decisions.column('isDuplicate');
  const decisionValueAt = statsIndex.decisions.column('value');
  const decisionCountryAt = statsIndex.decisions.column('country');
  const decisionScenarioAt = statsIndex.decisions.column('scenario');
  const decisionAsNameAt = statsIndex.decisions.column('asName');
  const decisionTargetAt = statsIndex.decisions.column('target');

  for (let index = 0; index < statsIndex.decisions.length; index += 1) {
    if (index > 0 && index % DASHBOARD_LOOP_YIELD_INTERVAL === 0) {
      await delay(0);
      if (signal.aborted || isSuperseded()) {
        return createEmptyDashboardStatsResponse({ pending: true });
      }
    }
    if (!filterAllInstances && decisionInstanceIdAt(index) !== filters.instanceId) continue;
    const stopTimestamp = decisionStopTimestampAt(index);
    const timestamp = decisionTimestampAt(index);
    const simulated = decisionSimulatedAt(index);
    const isActive = stopTimestamp > nowTimestamp;
    if (isActive) {
      includeTimeBoundary(stopTimestamp);
    } else {
      const cutoff = lookbackCutoffs.of(decisionInstanceIdAt(index));
      if (timestamp < cutoff) continue;
      includeTimeBoundary(timestamp + nowTimestamp - cutoff + 1);
    }
    if (isActive && !useStoredActiveDecisionPrimaries) {
      if (simulated) {
        currentActiveSimulatedDecisions += 1;
      } else {
        currentActiveDecisions += 1;
      }
    }
    if (!matchesDashboardSimulationFilter(simulated, filterSimulation)) {
      continue;
    }

    const value = decisionValueAt(index);
    if (filterIp && !matchesIpSearchValue(value, filterIp)) continue;
    const decisionCountry = decisionCountryAt(index);
    if (filterCountry && decisionCountry !== filterCountry) continue;
    if (filterScenario && decisionScenarioAt(index) !== filterScenario) continue;
    if (filterAs && decisionAsNameAt(index) !== filterAs) continue;
    if (filterTarget && decisionTargetAt(index) !== filterTarget) continue;

    if (dashboardDecisionSearchPredicate && !dashboardDecisionSearchPredicate(index)) continue;
    if (needsAlertIpJoin && (!value || !sliderAlertIps.has(value))) continue;

    if (isActive && useStoredActiveDecisionPrimaries) {
      if (!decisionDuplicateAt(index)) {
        addFilteredActiveDecisionFields(timestamp, simulated, decisionCountry, value);
      }
      continue;
    }

    let bucketKey: string | undefined;
    if (sliderDecisionAccumulator) {
      // The slider includes matches outside the selected window, where a
      // different decision can win the same duplicate group.
      bucketKey = resolveDashboardBucketKey(timestamp);
      if (isActive && sliderPrimaries) {
        sliderPrimaries.select(index);
      } else if (!isActive || !decisionDuplicateAt(index)) {
        addDashboardDecisionFields(sliderDecisionAccumulator, simulated, isActive, bucketKey);
      }
      if (timestamp < start || timestamp > end) continue;
      if (needsAlertIpJoin && (!value || !filteredAlertIps.has(value))) continue;
    }

    if (isActive) {
      filteredPrimaries.select(index);
    } else {
      addDashboardDecisionFields(chartDecisionAccumulator, simulated, false, bucketKey ?? resolveDashboardBucketKey(timestamp));
      const country = normalizeDashboardCountryCode(decisionCountry)
        || (value ? alertCountryByIp.get(value) : undefined);
      addDashboardDecisionCountryFields(filteredDecisionAccumulator, simulated, country, false);
    }
  }

  if (sliderPrimaries && sliderDecisionAccumulator) {
    let processed = 0;
    for (const index of sliderPrimaries.indices) {
      if (processed > 0 && processed % DASHBOARD_LOOP_YIELD_INTERVAL === 0) {
        await delay(0);
        if (signal.aborted || isSuperseded()) {
          return createEmptyDashboardStatsResponse({ pending: true });
        }
      }
      processed += 1;
      addDashboardDecisionFields(
        sliderDecisionAccumulator,
        decisionSimulatedAt(index),
        true,
        resolveDashboardBucketKey(decisionTimestampAt(index)),
      );
    }
  }
  let processed = 0;
  for (const index of filteredPrimaries.indices) {
    if (processed > 0 && processed % DASHBOARD_LOOP_YIELD_INTERVAL === 0) {
      await delay(0);
      if (signal.aborted || isSuperseded()) {
        return createEmptyDashboardStatsResponse({ pending: true });
      }
    }
    processed += 1;
    addFilteredActiveDecisionFields(
      decisionTimestampAt(index), decisionSimulatedAt(index), decisionCountryAt(index), decisionValueAt(index),
    );
  }

  const attackLocations = await attackLocationResolver.resolve(
    dashboardAttackLocationData(filteredAlertAccumulator.attackLocations),
  );
  if (signal.aborted || isSuperseded()) {
    return createEmptyDashboardStatsResponse({ pending: true });
  }
  const exactListTotalsResult = await exactListTotalsResultPromise;
  if (exactListTotalsResult.error) {
    if (signal.aborted && exactListTotalsResult.error.name === 'AbortError') {
      return createEmptyDashboardStatsResponse({ pending: true });
    }
    throw exactListTotalsResult.error;
  }
  const exactListTotals = exactListTotalsResult.value!;
  if (currentActiveDecisionTotalsPromise) {
    const currentActiveDecisionTotals = await currentActiveDecisionTotalsPromise;
    if (currentActiveDecisionTotals.error) {
      if (signal.aborted && currentActiveDecisionTotals.error.name === 'AbortError') {
        return createEmptyDashboardStatsResponse({ pending: true });
      }
      throw currentActiveDecisionTotals.error;
    }
    for (const row of currentActiveDecisionTotals.rows) {
      if (row.simulated === 1) {
        currentActiveSimulatedDecisions += Number(row.count || 0);
      } else {
        currentActiveDecisions += Number(row.count || 0);
      }
    }
  }

  const chartSeries = createDashboardBucketSeries(filters, lookbackDays);
  const sliderSeries = filters.dateStart && filters.dateEnd
    ? createDashboardBucketSeries(filters, lookbackDays, true)
    : chartSeries;
  // Cached responses are read-only. With no date filter the slider can
  // reuse all four chart arrays, including their per-bucket objects.
  const alertsHistory = chartSeries(filteredAlertAccumulator.liveAlertBuckets);
  const simulatedAlertsHistory = chartSeries(filteredAlertAccumulator.simulatedAlertBuckets);
  const decisionsHistory = chartSeries(chartDecisionAccumulator.liveDecisionBuckets);
  const simulatedDecisionsHistory = chartSeries(chartDecisionAccumulator.simulatedDecisionBuckets);
  const response: DashboardStatsResponse = {
    totals: {
      alerts: currentAlerts,
      decisions: currentActiveDecisions,
      simulatedAlerts: currentSimulatedAlerts,
      simulatedDecisions: currentActiveSimulatedDecisions,
    },
    filteredTotals: {
      alerts: exactListTotals.alerts,
      decisions: exactListTotals.decisions,
      simulatedAlerts: exactListTotals.simulatedAlerts,
      simulatedDecisions: exactListTotals.simulatedDecisions,
    },
    globalTotal,
    topTargets: topDashboardEntries(filteredAlertAccumulator.targets, DASHBOARD_TOP_LIST_LIMIT),
    topMachines: dashboardMachineList(filteredAlertAccumulator.machines, DASHBOARD_TOP_LIST_LIMIT),
    topCountries: dashboardCountryList(filteredAlertAccumulator.countries, DASHBOARD_TOP_LIST_LIMIT),
    allCountries: dashboardWorldMapData(filteredAlertAccumulator.countries, filteredDecisionAccumulator.countries),
    attackLocations,
    topScenarios: topDashboardEntries(filteredAlertAccumulator.scenarios, DASHBOARD_TOP_LIST_LIMIT),
    topAS: topDashboardEntries(filteredAlertAccumulator.asNames, DASHBOARD_TOP_LIST_LIMIT),
    topIPs: dashboardIpList(filteredAlertAccumulator.ips, DASHBOARD_TOP_LIST_LIMIT),
    series: {
      alertsHistory,
      simulatedAlertsHistory,
      decisionsHistory,
      simulatedDecisionsHistory,
      activeDecisionsHistory: chartSeries(chartDecisionAccumulator.activeLiveDecisionBuckets),
      activeSimulatedDecisionsHistory: chartSeries(chartDecisionAccumulator.activeSimulatedDecisionBuckets),
      unfilteredAlertsHistory: sliderAlertAccumulator
        ? sliderSeries(sliderAlertAccumulator.liveAlertBuckets)
        : alertsHistory,
      unfilteredSimulatedAlertsHistory: sliderAlertAccumulator
        ? sliderSeries(sliderAlertAccumulator.simulatedAlertBuckets)
        : simulatedAlertsHistory,
      unfilteredDecisionsHistory: sliderDecisionAccumulator
        ? sliderSeries(sliderDecisionAccumulator.liveDecisionBuckets)
        : decisionsHistory,
      unfilteredSimulatedDecisionsHistory: sliderDecisionAccumulator
        ? sliderSeries(sliderDecisionAccumulator.simulatedDecisionBuckets)
        : simulatedDecisionsHistory,
    },
  };

  if (
    !signal.aborted
    && !isDashboardStatsResponseSuperseded(filters)
    && statsIndex.key === getDashboardStatsCacheKey(dashboardIndexScope(filters), statsIndex.primaryOnly)
    && responseCacheKey === getDashboardStatsResponseCacheKey(statsIndex.key, filters)
  ) {
    state.dashboardStatsResponseCache.set(responseCacheKey, response);
    state.dashboardStatsResponseValidUntil.set(responseCacheKey, responseValidUntil);
    const staleCacheKey = getStaleDashboardStatsResponseCacheKey(filters);
    state.staleDashboardStatsResponseCache.set(staleCacheKey, response);
    if (state.dashboardStatsResponseCache.size > 50) {
      const firstKey = state.dashboardStatsResponseCache.keys().next().value;
      if (firstKey) {
        state.dashboardStatsResponseCache.delete(firstKey);
        state.dashboardStatsResponseValidUntil.delete(firstKey);
      }
    }
    if (state.staleDashboardStatsResponseCache.size > 50) {
      const firstKey = state.staleDashboardStatsResponseCache.keys().next().value;
      if (firstKey) {
        state.staleDashboardStatsResponseCache.delete(firstKey);
      }
    }
  }

  return response;
}

function getDashboardStatsCacheKey(instanceId = 'all', primaryOnly = false): string {
  // A limited user's index changes with any of its instances, which each count their changes.
  const scopeVersion = instanceId.startsWith('set:')
    ? dashboardScopeInstanceIds(instanceId).map((id) => state.dashboardStatsScopeVersions.get(id) || 0).join('.')
    : state.dashboardStatsScopeVersions.get(instanceId) || 0;
  return `${state.dashboardStatsCacheVersion}:${scopeVersion}:${config.simulationsEnabled ? 'sim' : 'live'}:${instanceId}:${primaryOnly ? 'primary' : 'dynamic'}`;
}

function getDashboardStatsResponseScopeKey(filters: DashboardStatsFilters): string {
  return `${dashboardIndexScope(filters)}:${dashboardFiltersUseStoredActiveDecisionPrimaries(filters) ? 'primary' : 'dynamic'}`;
}

function getDashboardStatsRequestKey(filters: DashboardStatsFilters): string {
  return JSON.stringify(filters);
}

function isDashboardStatsResponseSuperseded(filters: DashboardStatsFilters): boolean {
  return isDashboardStatsRequestSuperseded(getDashboardStatsResponseScopeKey(filters), getDashboardStatsRequestKey(filters));
}

/** Whether dashboards use this scope, but none of them shows this request any more. */
function isDashboardStatsRequestSuperseded(responseScopeKey: string, requestKey: string): boolean {
  let scopeRequested = false;
  for (const request of dashboardClientRequests.values()) {
    if (request.responseScopeKey !== responseScopeKey) continue;
    if (request.requestKey === requestKey) return false;
    scopeRequested = true;
  }
  return scopeRequested;
}

function invalidateFacetResponses(): void {
  state.facetResponseCache.clear();
  alertListCountCache.clear();
  alertListPageWindowCache.clear();
  alertSessionWindowCache.clear();
  decisionListCountCache.clear();
  decisionListPageWindowCache.clear();
  state.facetCacheVersion += 1;
}

function invalidateDashboardStatsResponses(
  options: { preserveStale?: boolean; invalidateFacets?: boolean } = {},
): void {
  if (options.invalidateFacets !== false) {
    invalidateFacetResponses();
  }
  state.dashboardStatsResponseCache.clear();
  state.dashboardStatsResponseValidUntil.clear();
  state.dashboardStatsReadyPublishedKeys.clear();
  state.dashboardStatsResponseVersion += 1;
  if (!options.preserveStale) {
    state.staleDashboardStatsResponseCache.clear();
  }
}

function invalidateDashboardStatsCache(
  instanceId?: string,
  options: { preserveStale?: boolean } = {},
): void {
  invalidateDashboardStatsResponses({ preserveStale: options.preserveStale });
  if (instanceId) {
    const affectedScopes = new Set([instanceId, 'all']);
    for (const scope of affectedScopes) {
      state.dashboardStatsScopeVersions.set(scope, (state.dashboardStatsScopeVersions.get(scope) || 0) + 1);
    }
  } else {
    state.dashboardStatsCacheVersion += 1;
  }
  if (
    state.dashboardStatsCaches.size === 0
    || database.countDashboardRecordChanges() > DASHBOARD_CHANGE_JOURNAL_MAX_ENTRIES
  ) {
    state.dashboardStatsCaches.clear();
    database.resetDashboardRecordChanges();
  }
}

function getDashboardStatsResponseCacheKey(indexKey: string, filters: DashboardStatsFilters): string {
  return `${state.dashboardStatsResponseVersion}:${indexKey}:${JSON.stringify(filters)}`;
}

function getStaleDashboardStatsResponseCacheKey(filters: DashboardStatsFilters): string {
  return JSON.stringify(filters);
}

function normalizeAlertDetail(input: unknown, alertId: string): AlertRecord | null {
  if (Array.isArray(input)) {
    const matchingAlert = input.find((candidate) => String((candidate as AlertRecord | undefined)?.id) === alertId);
    const alert = matchingAlert ?? input[0];
    return alert ? (alert as AlertRecord) : null;
  }

  if (input && typeof input === 'object') {
    return input as AlertRecord;
  }

  return null;
}



  return {
    hydrateAlertWithDecisions,
    hydrateAlertsBatch,
    alertLocationKey,
    queryPaginatedAlerts,
    queryAlertSessions,
    queryPaginatedDecisions,
    queryAlertExportKeys,
    queryAlertExportBatch,
    queryDecisionExportIds,
    queryDecisionExportBatch,
    queryAlertFacet,
    queryDecisionFacet,
    enrichAlertLocations,
    enrichAlertRecordLocations,
    enrichDecisionLocations,
    getAlertCoordinatesByIds,
    getAlertKindsByIds,
    buildDashboardStats,
    getDashboardStatsIndex,
    createEmptyDashboardStatsResponse,
    noteDashboardStatsRequest,
    isDashboardStatsBuildInProgress,
    warmDashboardStatsCache,
    prepareDashboardStatsAfterRefresh,
    prepareDashboardStatsAfterRefreshInBackground,
    invalidateFacetResponses,
    invalidateDashboardStatsCache,
    getStaleDashboardStatsResponseCacheKey,
    normalizeAlertDetail,
  };
}
