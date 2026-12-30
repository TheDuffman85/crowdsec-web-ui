import { isBackgroundRead } from './request-parsing';
import { getInstanceLookback } from './lookback';
import { createRefreshScheduler } from './refresh-scheduler';
import type {
  AlertDecision,
  AlertRecord,
  LapiStatus,
  SyncState,
  SyncStatus,
} from '../../shared/contracts';
import type { SearchNode } from '../../shared/search';
import type { RuntimeConfig } from '../config';
import type { AlertInsertParams, CrowdsecDatabase, DecisionInsertParams } from '../database';
import { describeConnectionError, type LapiClient } from '../lapi';
import type { NormalizedAlertRow } from '../normalized-record';
import type { DatabaseQueryWorker } from '../query-worker-client';
import { healthPaths } from './health-routes';
import { enrichAlertSourcesFromCache, type SourceEnrichmentRow } from '../source-enrichment';
import type {
  AlertDecisionComparison,
  AlertDecisionComparisonResult,
  SyncAlertMutation,
} from '../sync-worker-client';

type HonoContext = any;
type HonoNext = any;

interface AlertSyncQuery {
  origin?: string;
  scenario?: string;
  includeCapi?: boolean;
  singleScopeOnly?: boolean;
}

interface AlertSyncDelta {
  decisionIdsToPersist: Set<string> | null;
  removedIds: Set<string>;
  reconcileDecisions: boolean;
  updateAlertRawDataOnly: boolean;
}

interface SyncHistorySummary {
  historicalAlerts: number;
  historicalDecisions: number;
  historicalErrors: string[];
  errors: string[];
  state: 'complete' | 'partial' | 'failed';
  cachedAlerts: number;
  cachedDecisions: number;
  changed: boolean;
  syncedThrough: string;
  /** End of the newest lookback window that synced completely, or null when none did. */
  committedThrough: string | null;
}

interface WindowSyncSummary {
  alerts: number;
  decisions: number;
  errors: string[];
  successfulWindows: number;
  changed: boolean;
  lastError?: Error;
}

interface InstanceSyncRuntime {
  instanceId: string;
  instanceName: string;
  client: LapiClient;
  status: SyncStatus;
  lookbackMs: number;
  chunkSizeMs: number;
  minChunkSizeMs: number;
  requestTimeoutMs: number;
  reconcileWindowMs: number;
  reconcileRecentAgeMs: number;
  reconcileRecentIntervalMs: number;
  reconcileActiveIntervalMs: number;
  reconcileOldIntervalMs: number;
  reconcileWindowsPerRefresh: number;
}

interface InstanceHeartbeatRuntime {
  client: LapiClient;
  label: string;
  timeout: ReturnType<typeof setTimeout> | null;
  promise: Promise<void> | null;
  failureLogged: boolean;
}

interface ReconcileWindowState {
  version: 1;
  configFingerprint: string;
  headLastSuccess: number;
  windows: Record<string, number>;
  // Last successful check of active decisions whose alerts are older than the
  // lookback. Optional so persisted state from older versions stays valid.
  retainedLastSuccess?: number;
}

interface ReconcileWindow {
  key: string;
  start: number;
  end: number;
  active: boolean;
  intervalMs: number;
  lastSuccess: number;
  head?: boolean;
}

interface ReconcilePlan {
  windows: ReconcileWindow[];
  currentKeys: Set<string>;
  // Also check active decisions whose alerts are older than the lookback.
  retained?: boolean;
}

const SQLITE_INCREMENTAL_VACUUM_MIN_BYTES = 128 * 1024 * 1024;
const SQLITE_INCREMENTAL_VACUUM_MIN_RATIO = 0.25;
const SQLITE_INCREMENTAL_VACUUM_MAX_PAGES = 4096;
const SQLITE_INCREMENTAL_VACUUM_COOLDOWN_MS = 24 * 60 * 60 * 1000;
// Cleanup batches adapt to the host: every commit rewrites index pages shared
// with the next batch, so fast hosts use few large batches, while slow hosts
// keep batches small enough to commit progress well within worker timeouts.
const RETENTION_CLEANUP_MIN_BATCH_SIZE = 1_000;
const RETENTION_CLEANUP_MAX_BATCH_SIZE = 100_000;
const RETENTION_CLEANUP_TARGET_BATCH_MS = 3_000;
const RETENTION_CLEANUP_TIME_BUDGET_MS = 60_000;
// Bootstrap retries double their delay after each failed attempt, up to this
// cap (or the configured delay when it is longer), and shorten each delay by
// up to BOOTSTRAP_RETRY_JITTER_RATIO so retries of several replicas spread out.
const BOOTSTRAP_RETRY_MAX_DELAY_MS = 15 * 60 * 1_000;
const BOOTSTRAP_RETRY_JITTER_RATIO = 0.2;

type CleanupResult = { alerts: number; decisions: number; succeeded: boolean };

export interface SyncServiceState extends Record<string, any> {
  getReconcileWindowState: (instanceId: string) => ReconcileWindowState;
  setReconcileWindowState: (nextState: ReconcileWindowState, instanceId: string) => void;
  initializationPromise: Promise<SyncHistorySummary | null> | null;
  cacheRefreshCompletedAt: string | null;
  refreshIntervalMs: number;
}

export interface SyncServiceDependencies extends Record<string, any> {
  config: RuntimeConfig;
  database: CrowdsecDatabase;
  lapiClient: LapiClient;
  lapiClients: Map<string, LapiClient>;
  queryWorker: DatabaseQueryWorker;
  state: SyncServiceState;
}

export function createSyncService(dependencies: SyncServiceDependencies) {
  const state = dependencies.state;
  const refreshScheduler = createRefreshScheduler({
    config: dependencies.config,
    getGlobalIntervalMs: () => state.refreshIntervalMs,
    getLastRequestTime: () => state.lastRequestTime,
    refresh: runScheduledRefresh,
  });
  const instanceRefreshPromises = new Map<string, Promise<string | null>>();
  // While set, no scheduled or on-demand refresh starts: an operation replaces cached history.
  let refreshPauses = 0;
  /** Settles when the running replacement of cached history ends. */
  let historyReplacement: Promise<void> | null = null;
  /** Instances to refresh once their history is loaded. */
  const awaitingHistory = new Set<string>();
  let isRetryingUnreachable = false;
  /** When the last refresh of an instance failed. A login or a heartbeat does not show that LAPI delivers alerts. */
  const failedRefreshes = new Map<string, number>();
  // The retention cleanup covers every instance. One that finds that another instance's refresh ran
  // it since its own last refresh leaves it out.
  let cleanupRuns = 0;
  const seenCleanupRuns = new Map<string, number>();
  let heartbeatGeneration = 0;
  const instanceHeartbeats = new Map<string, InstanceHeartbeatRuntime>();
  let retentionCleanupBatchSize = RETENTION_CLEANUP_MIN_BATCH_SIZE;
  // Retries scheduled since the last complete bootstrap; sets the backoff.
  /** Failed attempts to load the history of an instance, and when it is tried again. */
  const bootstrapRetryAttempts = new Map<string, number>();
  const bootstrapRetryDueAt = new Map<string, number>();
  // Instances whose historical sync has started in this process. The others
  // run on a preloaded cache whose history was never checked here.
  const historyStartedInstances = new Set<string>();
  let notificationEvaluation: Promise<void> | null = null;
  let notificationEvaluationRerunRequested = false;
  let notificationEvaluationHolds = 0;
  let latestNotificationEvaluationSource = '';
  const {
    CAPI_ALERT_ORIGIN,
    COMMUNITY_BLOCKLIST_SOURCE_SCOPE,
    ALERT_RECORD_COLUMNS,
    LEGACY_UNFILTERED_ALERT_ORIGIN_TOKENS,
    LISTS_ALERT_ORIGIN,
    LIST_SOURCE_SCOPE_PREFIX,
    SYNC_DEFER_SEARCH_INDEX_DECISION_THRESHOLD,
    SYNC_WRITE_BATCH_SIZE,
    SYNC_WRITE_DECISION_BATCH_SIZE,
    acquirePublishedRevisionWrite,
    alertFromRow,
    alertMetadataFingerprint,
    cache,
    collectDistinctOrigins,
    config,
    database,
    delay,
    countAlertDecisions,
    dashboardAuth,
    enrichAlertRecordLocations,
    formatElapsedTime,
    geoEnricher,
    getAlertFallbackOrigins,
    getAlertSourceValue,
    getAlertTargets,
    getAlertTargetSummary,
    getDateTimeKey,
    getInstanceSyncRuntime,
    getDashboardStatsIndex,
    getIntervalName,
    getLapiErrorMessage,
    getServerTranslator,
    getTimeZoneOffsetMs,
    getZonedHourlyBucketKeys,
    historicalInstanceSyncPending,
    hydrateAlertWithDecisions,
    initialHistorySyncs,
    instanceLastUpdates,
    instanceCoverage,
    instanceNetworkWaiters,
    instanceSyncStatuses,
    invalidateDashboardStatsCache,
    invalidateFacetResponses,
    isAlertSimulated,
    lapiClient,
    lapiClients,
    maxConcurrentInstanceNetworkSyncs,
    normalizeAlertDetail,
    normalizeAlertSimulated,
    normalizeDecisionSimulated,
    normalizeOrigin,
    notificationService,
    onDemandRefreshPreparedContextKey,
    parseGoDuration,
    prepareDashboardStatsAfterRefresh,
    prepareDashboardStatsAfterRefreshInBackground,
    processPendingAlertDeletions,
    publishCacheUpdate,
    queryWorker,
    reconcileConfigFingerprint,
    resetReconcileWindowState,
    resolveAlertHistoryAt,
    resolveAlertReason,
    resolveAlertScenario,
    resolveMachineName,
    saveReconcileWindowState,
    loadSyncWatermark,
    saveSyncWatermark,
    advanceSyncWatermark,
    clearSyncWatermark,
    syncWatermarkEligible,
    syncAllowlists,
    syncStatus,
    syncWorker,
    toDuration,
    usesSingleScopeAlertQuery,
    withInstanceName,
    withInstanceNetworkSlot,
  } = dependencies;

function updateSyncStatus(updates: Partial<SyncStatus>): void {
  Object.assign(syncStatus, updates);
}

/**
 * Whether the cache has the whole history of an instance. A later refresh that fails does not change
 * that. An instance whose history never ran here (a preloaded cache) follows the cache's completeness.
 */
function isHistoryComplete(instanceId: string): boolean {
  return historyStartedInstances.has(instanceId) ? syncWatermarkEligible.has(instanceId) : cache.isComplete;
}

/**
 * Settles an instance's sync status after a refresh, so health checks and the
 * sync warning see it. A refresh that failed is failed; one that committed its
 * delta but could not reconcile an older window is partial. A clean refresh
 * restores the state of the instance's own history: complete only while that
 * history is complete.
 */
function settleRefreshStatus(instanceId: string, error: unknown, reconcileError: unknown = null): void {
  const status = instanceSyncStatuses.get(instanceId);
  if (!status) return;
  const completedAt = new Date().toISOString();
  const problem = error || reconcileError;
  if (problem) {
    const message = problem instanceof Error ? problem.message : String(problem);
    Object.assign(status, { state: error ? 'failed' : 'partial', errors: [message], completedAt });
    return;
  }
  const historyState: SyncState = isHistoryComplete(instanceId) ? 'complete' : 'partial';
  // An unchanged state keeps the history's own errors, such as its failed windows.
  if (status.state !== historyState) Object.assign(status, { state: historyState, errors: [], completedAt });
}

/**
 * Settles an instance's status after one of its refreshes. A historical sync owns the status while
 * it runs, and isSyncing is left alone because it opens the sync overlay.
 */
function recordRefreshResult(instanceId: string, error: unknown, reconcileError: unknown = null): void {
  const status = instanceSyncStatuses.get(instanceId);
  if (!status || status.isSyncing || status.state === 'syncing') return;
  settleRefreshStatus(instanceId, error, reconcileError);
}

/** Coverage after a historical sync: the newest window it synced completely, never earlier than before it. */
function historyCoverage(previous: string | null | undefined, summary: SyncHistorySummary): string | null {
  const committed = summary.committedThrough;
  if (!committed) return previous ?? null;
  return previous && Date.parse(previous) > Date.parse(committed) ? previous : committed;
}

// Rules are read before notifications are recorded, so overlapping evaluations could send the
// same notification twice. A request during an evaluation runs once more after it, however many
// arrive, and the caller's promise covers that run too.
function runNotificationEvaluation(source: string): Promise<void> {
  if (notificationEvaluationHolds > 0) return Promise.resolve();
  latestNotificationEvaluationSource = source;
  if (notificationEvaluation) {
    notificationEvaluationRerunRequested = true;
    return notificationEvaluation;
  }

  notificationEvaluation = (async () => {
    try {
      do {
        notificationEvaluationRerunRequested = false;
        const currentSource = latestNotificationEvaluationSource;
        try {
          await notificationService.evaluateRules();
        } catch (error: any) {
          console.error(`Notification evaluation failed during ${currentSource}:`, error.message);
        }
      } while (notificationEvaluationRerunRequested && notificationEvaluationHolds === 0);
    } finally {
      notificationEvaluation = null;
    }
  })();
  return notificationEvaluation;
}

/**
 * Empties the cache while no rule is evaluated. An evaluation that finds the records gone would end
 * their incidents, and report them again once they are loaded.
 */
async function withoutNotificationEvaluation(operation: () => Promise<void>): Promise<void> {
  notificationEvaluationHolds += 1;
  try {
    await notificationEvaluation;
    await operation();
  } finally {
    notificationEvaluationHolds -= 1;
  }
}

function getLegacyAlertSyncQueries(): AlertSyncQuery[] {
  const queries: AlertSyncQuery[] = [];
  let includeUnfiltered = false;

  for (const origin of config.legacyAlertOrigins) {
    if (LEGACY_UNFILTERED_ALERT_ORIGIN_TOKENS.has(origin.trim().toLowerCase())) {
      includeUnfiltered = true;
      continue;
    }
    queries.push({
      origin,
      includeCapi: origin.trim().toUpperCase() === CAPI_ALERT_ORIGIN,
      singleScopeOnly: usesSingleScopeAlertQuery(origin),
    });
  }

  if (includeUnfiltered) {
    queries.push({ includeCapi: false });
  }

  for (const scenario of config.legacyAlertExtraScenarios) {
    queries.push({ scenario, includeCapi: false });
  }

  return queries;
}

function getNewAlertSyncQueries(): AlertSyncQuery[] {
  const queries: AlertSyncQuery[] = [];
  const includedOrigins = new Set(config.alertIncludeOrigins);
  const needsUnfilteredNonCapiLane = config.alertIncludeOriginEmpty || config.alertIncludeOrigins.length === 0;

  if (needsUnfilteredNonCapiLane) {
    queries.push({ includeCapi: false });
  }

  if (config.alertIncludeCapi) {
    includedOrigins.add(CAPI_ALERT_ORIGIN);
  }

  for (const origin of includedOrigins) {
    if (origin === CAPI_ALERT_ORIGIN && config.alertExcludeOrigins.includes(CAPI_ALERT_ORIGIN)) {
      continue;
    }

    queries.push({
      origin,
      includeCapi: origin === CAPI_ALERT_ORIGIN,
      singleScopeOnly: usesSingleScopeAlertQuery(origin),
    });
  }

  return queries;
}

function getAlertSyncQueries(): AlertSyncQuery[] {
  if (config.alertFilterMode === 'legacy') {
    return getLegacyAlertSyncQueries();
  }
  if (config.alertFilterMode === 'new') {
    return getNewAlertSyncQueries();
  }
  return [];
}

function hasExplicitNewAlertIncludes(): boolean {
  return config.alertIncludeOrigins.length > 0 || config.alertIncludeOriginEmpty;
}

function getEffectiveIncludedOrigins(): Set<string> {
  const includedOrigins = new Set(config.alertIncludeOrigins);
  if (config.alertIncludeCapi) {
    includedOrigins.add(CAPI_ALERT_ORIGIN);
  }
  return includedOrigins;
}

function shouldIncludeAlertByOrigin(alert: AlertRecord): boolean {
  if (config.alertFilterMode !== 'new' || !hasExplicitNewAlertIncludes()) {
    return true;
  }

  const effectiveOrigins = getAlertFallbackOrigins(alert);
  if (effectiveOrigins.length === 0) {
    return config.alertIncludeOriginEmpty;
  }

  const includedOrigins = getEffectiveIncludedOrigins();
  return effectiveOrigins.some((origin: string) => includedOrigins.has(origin));
}

function shouldExcludeAlertByOrigin(alert: AlertRecord): boolean {
  const effectiveOrigins = getAlertFallbackOrigins(alert);
  if (effectiveOrigins.length === 0) {
    return config.alertExcludeOriginEmpty;
  }

  if (config.alertExcludeOrigins.length === 0) return false;
  return effectiveOrigins.some((origin: string) => config.alertExcludeOrigins.includes(origin));
}

function hasLegacyUnfilteredNonCapiLane(): boolean {
  return config.legacyAlertOrigins.some((origin) =>
    LEGACY_UNFILTERED_ALERT_ORIGIN_TOKENS.has(origin.trim().toLowerCase()),
  );
}

function hasLegacyDefaultNonCapiLane(): boolean {
  return config.legacyAlertOrigins.length === 0 && config.legacyAlertExtraScenarios.length === 0;
}

function isLegacyCapiIncluded(): boolean {
  return config.legacyAlertOrigins.some((origin) => origin.trim().toUpperCase() === CAPI_ALERT_ORIGIN);
}

function matchesLegacyExtraScenario(alert: AlertRecord): boolean {
  if (!alert.scenario || config.legacyAlertExtraScenarios.length === 0) {
    return false;
  }
  return config.legacyAlertExtraScenarios.includes(alert.scenario);
}

function isNonCapiOrigin(origin: string): boolean {
  return origin !== CAPI_ALERT_ORIGIN;
}

function isCachedAlertAllowedByCurrentFilter(alert: AlertRecord): boolean {
  const effectiveOrigins = getAlertFallbackOrigins(alert);

  if (config.alertFilterMode === 'new') {
    if (shouldExcludeAlertByOrigin(alert)) {
      return false;
    }

    if (hasExplicitNewAlertIncludes()) {
      return shouldIncludeAlertByOrigin(alert);
    }

    if (effectiveOrigins.length === 0) {
      return !config.alertExcludeOriginEmpty;
    }

    return effectiveOrigins.some(isNonCapiOrigin) || config.alertIncludeCapi;
  }

  if (config.alertFilterMode === 'legacy') {
    const legacyIncludesCapi = isLegacyCapiIncluded();
    const hasUnfilteredNonCapiLane = hasLegacyUnfilteredNonCapiLane() || hasLegacyDefaultNonCapiLane();
    const matchesExtraScenario = matchesLegacyExtraScenario(alert);

    if (effectiveOrigins.length === 0) {
      return hasUnfilteredNonCapiLane || matchesExtraScenario;
    }

    const hasCapiOrigin = effectiveOrigins.includes(CAPI_ALERT_ORIGIN);
    const hasAllowedExplicitOrigin = effectiveOrigins.some((origin: string) =>
      origin === CAPI_ALERT_ORIGIN
        ? legacyIncludesCapi
        : config.legacyAlertOrigins.includes(origin),
    );
    const hasAllowedUnfilteredOrigin = effectiveOrigins.some(isNonCapiOrigin) && (hasUnfilteredNonCapiLane || matchesExtraScenario);

    return hasAllowedExplicitOrigin || hasAllowedUnfilteredOrigin || (!hasCapiOrigin && matchesExtraScenario);
  }

  if (effectiveOrigins.length === 0) {
    return true;
  }

  return effectiveOrigins.some(isNonCapiOrigin);
}

function isDecisionOriginAllowedByCurrentFilter(origin: string | undefined): boolean {
  if (!origin) {
    if (config.alertFilterMode === 'new') {
      return hasExplicitNewAlertIncludes()
        ? config.alertIncludeOriginEmpty && !config.alertExcludeOriginEmpty
        : !config.alertExcludeOriginEmpty;
    }
    if (config.alertFilterMode === 'legacy') {
      return hasLegacyUnfilteredNonCapiLane() || hasLegacyDefaultNonCapiLane();
    }
    return true;
  }

  if (config.alertFilterMode === 'new') {
    if (config.alertExcludeOrigins.includes(origin)) {
      return false;
    }
    if (hasExplicitNewAlertIncludes()) {
      return getEffectiveIncludedOrigins().has(origin);
    }
    return origin !== CAPI_ALERT_ORIGIN || config.alertIncludeCapi;
  }

  if (config.alertFilterMode === 'legacy') {
    if (origin === CAPI_ALERT_ORIGIN) {
      return isLegacyCapiIncluded();
    }
    return hasLegacyUnfilteredNonCapiLane() || hasLegacyDefaultNonCapiLane() || config.legacyAlertOrigins.includes(origin);
  }

  return origin !== CAPI_ALERT_ORIGIN;
}

function alertFilterFingerprintMetaKey(instanceId: string): string {
  return `alert_filter_fingerprint:${instanceId}`;
}

function getAlertFilterFingerprint(): string {
  const sorted = (values: string[]) => [...values].sort();
  return JSON.stringify({
    mode: config.alertFilterMode,
    includeOrigins: sorted(config.alertIncludeOrigins),
    excludeOrigins: sorted(config.alertExcludeOrigins),
    includeCapi: config.alertIncludeCapi,
    includeOriginEmpty: config.alertIncludeOriginEmpty,
    excludeOriginEmpty: config.alertExcludeOriginEmpty,
    legacyOrigins: sorted(config.legacyAlertOrigins),
    legacyExtraScenarios: sorted(config.legacyAlertExtraScenarios),
  });
}

// The startup cleanup scans every cached alert and decision, which can exceed
// the query timeout on large databases. Window reconciliation already keeps the
// cache aligned with LAPI, so the scan only runs when the alert filters changed.
async function pruneCachedEntriesIfAlertFiltersChanged(instanceId: string): Promise<{ alerts: number; decisions: number }> {
  const metaKey = alertFilterFingerprintMetaKey(instanceId);
  const fingerprint = getAlertFilterFingerprint();
  const storedFingerprint = database.getMeta(metaKey)?.value;
  if (storedFingerprint === fingerprint) {
    return { alerts: 0, decisions: 0 };
  }
  if (storedFingerprint === undefined) {
    // Caches created before fingerprints were stored have already been pruned
    // for their filters on every previous startup.
    database.setMeta(metaKey, fingerprint);
    return { alerts: 0, decisions: 0 };
  }

  console.log(`[${getInstanceSyncRuntime(instanceId).instanceName}] Alert filters changed, removing cached entries that no longer match...`);
  const pruned = await pruneCachedEntriesForCurrentAlertFilters(instanceId);
  database.setMeta(metaKey, fingerprint);
  return pruned;
}

async function pruneCachedEntriesForCurrentAlertFilters(instanceId: string): Promise<{ alerts: number; decisions: number }> {
  const cachedAlerts = await queryWorker.all<NormalizedAlertRow & { origins?: string | null }>(
    `SELECT ${ALERT_RECORD_COLUMNS}, origins FROM alerts WHERE instance_id = ?`,
    [instanceId],
  );
  const allAlertIds = new Set<string>();
  const staleAlertIds: string[] = [];
  const staleAlertIdSet = new Set<string>();

  for (let index = 0; index < cachedAlerts.length; index += 1) {
    if (index > 0 && index % SYNC_WRITE_BATCH_SIZE === 0) {
      await delay(0);
    }
    const row = cachedAlerts[index];
    try {
      const alert = alertFromRow(row);
      if (!alert?.id) {
        continue;
      }

      const alertId = String(alert.id);
      const internalAlertId = String(row.internal_id ?? alert.id);
      allAlertIds.add(internalAlertId);
      const storedOrigins = String(row.origins || '')
        .split('\n')
        .map((origin) => origin.trim())
        .filter(Boolean);
      const alertForFilter = storedOrigins.length > 0 && collectDistinctOrigins(alert.decisions).length === 0
        ? {
            ...alert,
            decisions: storedOrigins.map((origin, originIndex) => ({ id: `cached-origin-${originIndex}`, origin })),
          }
        : alert;
      if (!isCachedAlertAllowedByCurrentFilter(alertForFilter)) {
        staleAlertIds.push(internalAlertId);
        staleAlertIdSet.add(internalAlertId);
      }
    } catch {
      // Keep malformed cache rows; normal sync reconciliation can replace them.
    }
  }

  const remainingAlertIds = new Set([...allAlertIds].filter((id) => !staleAlertIdSet.has(id)));
  const prunedAlerts = await syncWorker.deleteCachedAlerts(staleAlertIds);
  const staleDecisionIds: string[] = [];
  const cachedDecisions = await queryWorker.all<{
    id: string | number;
    alert_id?: string | number | null;
    origin?: string | null;
  }>('SELECT id, alert_id, origin FROM decisions WHERE instance_id = ?', [instanceId]);

  for (let index = 0; index < cachedDecisions.length; index += 1) {
    if (index > 0 && index % SYNC_WRITE_BATCH_SIZE === 0) {
      await delay(0);
    }
    const row = cachedDecisions[index];
    if (row.alert_id !== undefined && row.alert_id !== null && remainingAlertIds.has(String(row.alert_id))) {
      continue;
    }
    const origin = normalizeOrigin(row.origin);
    if (!isDecisionOriginAllowedByCurrentFilter(origin)) {
      staleDecisionIds.push(String(row.id));
    }
  }

  const orphanDecisions = await syncWorker.deleteCachedDecisions(staleDecisionIds);
  const pruned = {
    alerts: prunedAlerts.alerts,
    decisions: prunedAlerts.decisions + orphanDecisions,
  };

  if (pruned.alerts > 0 || pruned.decisions > 0) {
    console.log(`Alert filter cleanup: removed ${pruned.alerts} stale cached alerts and ${pruned.decisions} stale cached decisions.`);
  }

  return pruned;
}

interface FetchedAlerts {
  alerts: AlertRecord[];
  /**
   * When LAPI's answer arrived. LAPI sends a decision's remaining time, so its
   * expiry counts from here, however much later the alerts are written.
   */
  observedAt: string;
}

async function fetchAlertsForSync(
  startMs: number,
  endMs: number,
  options: { requireComplete?: boolean; hasActiveDecision?: boolean } = {},
  runtime: InstanceSyncRuntime,
): Promise<FetchedAlerts> {
  const configuredQueries = getAlertSyncQueries();
  if (configuredQueries.length === 0 && config.alertFilterMode === 'new' && hasExplicitNewAlertIncludes()) {
    return { alerts: [], observedAt: new Date().toISOString() };
  }

  const queries = configuredQueries.length === 0 ? [{ includeCapi: false }] : configuredQueries;
  const merged = new Map<string, AlertRecord>();
  for (const query of queries) {
    // Recalculate relative boundaries for every scope query. Scope queries
    // run sequentially, so reusing the first query's durations could move a
    // later response outside the authoritative local window.
    const requestNow = Date.now();
    const paddingMs = runtime.requestTimeoutMs;
    const since = formatQueryDuration(requestNow - startMs + paddingMs, 'up');
    const until = formatQueryDuration(requestNow - endMs - paddingMs, 'down');
    const resultSet = await runtime.client.fetchAlerts(since, until, {
      ...query,
      requireAllScopes: options.requireComplete,
      hasActiveDecision: options.hasActiveDecision,
      relativeWindow: { startMs, endMs, paddingMs },
    });
    for (const alert of resultSet) {
      const typedAlert = alert as AlertRecord;
      if (!typedAlert?.id) continue;
      // The cache is reconciled by time window, so a complete list must place
      // every alert in time; one it cannot would look deleted from its window.
      if (options.requireComplete && !Number.isFinite(Date.parse(resolveAlertHistoryAt(typedAlert)))) {
        throw new Error(`LAPI returned alert ${typedAlert.id} without a valid start_at or created_at`);
      }
      merged.set(String(typedAlert.id), typedAlert);
    }
  }

  const observedAt = new Date().toISOString();
  const alerts = Array.from(merged.values())
    .filter((alert) => shouldIncludeAlertByOrigin(alert))
    .filter((alert) => !shouldExcludeAlertByOrigin(alert));
  return { alerts, observedAt };
}

function buildAlertMutation(
  alert: AlertRecord,
  reconcileDecisions = true,
  decisionIdsToPersist: Set<string> | null = null,
  updateAlertRawDataOnly = false,
  observedAt: string,
  instanceId: string,
): SyncAlertMutation | null {
  if (!alert || !alert.id) return null;
  const decisions = alert.decisions || [];
  const alertSource = alert.source || null;
  const sourceValue = getAlertSourceValue(alertSource);
  const targets = getAlertTargets(alert);
  const targetSummary = targets.length === 0
    ? { target: '', count: 0 }
    : { target: targets[0] || 'Unknown', count: Math.max(1, targets.length) };
  const target = targetSummary.target;
  const machine = resolveMachineName(alert);
  const simulated = isAlertSimulated(alert);
  const enrichedAlert: AlertRecord = {
    ...alert,
    target,
    targets,
    target_count: targetSummary.count,
    simulated,
  };
  const alertHistoryAt = resolveAlertHistoryAt(alert);
  const alertData: AlertInsertParams = {
    $id: alert.id,
    $instance_id: instanceId,
    $uuid: alert.uuid || String(alert.id),
    $created_at: alertHistoryAt,
    $scenario: alert.scenario,
    $source_ip: sourceValue,
    $message: alert.message || '',
    $record: enrichedAlert,
  };

  const currentDecisionIds: string[] = [];
  const decisionData: DecisionInsertParams[] = [];
  const observedAtMs = Date.parse(observedAt);
  const observedAtValid = Number.isFinite(observedAtMs);
  let lastDuration: string | undefined;
  let lastStopAt = '';
  for (const decision of decisions) {
    const decisionId = String(decision.id);
    if (reconcileDecisions) currentDecisionIds.push(decisionId);
    if (decisionIdsToPersist && !decisionIdsToPersist.has(decisionId)) {
      continue;
    }
    const decisionSimulated = normalizeDecisionSimulated(decision, alert);
    // Bucket start time is for alert history; a decision is issued when the
    // alert is created, potentially many hours after the bucket started.
    const createdAt = decision.created_at || alert.created_at || alertHistoryAt;
    let stopAt: string;
    if (decision.stop_at) {
      stopAt = decision.stop_at;
    } else if (decision.duration && observedAtValid) {
      if (decision.duration === lastDuration) {
        stopAt = lastStopAt;
      } else {
        stopAt = new Date(observedAtMs + parseGoDuration(decision.duration)).toISOString();
        lastDuration = decision.duration;
        lastStopAt = stopAt;
      }
    } else {
      stopAt = createdAt;
    }

    const enrichedDecision = {
      ...decision,
      created_at: createdAt,
      stop_at: stopAt,
      scenario: decision.scenario || alert.scenario || 'unknown',
      origin: decision.origin || decision.scenario || alert.scenario || 'unknown',
      alert_id: alert.id,
      value: decision.value || sourceValue,
      type: decision.type || 'ban',
      // A decision located on its own (for another address than the alert's source) keeps that location.
      country: decision.country ?? alertSource?.cn,
      region: decision.region ?? alertSource?.region,
      city: decision.city ?? alertSource?.city,
      as: decision.as ?? alertSource?.as_name,
      machine,
      machine_id: alert.machine_id,
      machine_alias: alert.machine_alias,
      target,
      targets,
      target_count: targetSummary.count,
      simulated: decisionSimulated,
      is_duplicate: false,
    };

    decisionData.push({
      $id: decisionId,
      $instance_id: instanceId,
      $uuid: decisionId,
      $alert_id: alert.id,
      $created_at: createdAt,
      $stop_at: stopAt,
      $value: enrichedDecision.value,
      $type: decision.type,
      $origin: enrichedDecision.origin,
      $scenario: enrichedDecision.scenario,
      $record: enrichedDecision,
    });
  }

  return {
    instanceId,
    alert: alertData,
    decisions: decisionData,
    keepDecisionIds: reconcileDecisions ? currentDecisionIds : [],
    reconcileDecisions,
    ...(updateAlertRawDataOnly ? { updateAlertRawDataOnly: true } : {}),
  };
}

function* splitAlertMutation(mutation: SyncAlertMutation): Generator<SyncAlertMutation> {
  if (!mutation.alert || mutation.decisions.length <= SYNC_WRITE_DECISION_BATCH_SIZE) {
    yield mutation;
    return;
  }

  for (let offset = 0; offset < mutation.decisions.length; offset += SYNC_WRITE_DECISION_BATCH_SIZE) {
    const end = Math.min(offset + SYNC_WRITE_DECISION_BATCH_SIZE, mutation.decisions.length);
    const isFirst = offset === 0;
    const isFinal = end === mutation.decisions.length;
    yield {
      instanceId: mutation.instanceId,
      ...(isFirst ? { alert: mutation.alert } : { alertId: mutation.alert.$id }),
      ...(isFirst && mutation.updateAlertRawDataOnly ? { updateAlertRawDataOnly: true } : {}),
      decisions: mutation.decisions.slice(offset, end),
      keepDecisionIds: isFinal && mutation.reconcileDecisions !== false ? mutation.keepDecisionIds : [],
      reconcileDecisions: isFinal ? mutation.reconcileDecisions : false,
    };
  }
}

function* createSyncWriteBatches(
  alerts: AlertRecord[],
  decisionIdsToPersistByAlertId: Map<string, Set<string>> | null = null,
  rawDataOnlyAlertIds: Set<string> | null = null,
  skipDecisionReconciliationAlertIds: Set<string> | null = null,
  observedAt: string,
  instanceId: string,
  freshBulkImport = false,
): Generator<SyncAlertMutation[]> {
  // LAPI serializes duration-only decisions as time remaining at response
  // time. Use one observation point for the whole response so processing
  // order cannot introduce artificial expiry differences between duplicate
  // decisions that actually expire together.
  let batch: SyncAlertMutation[] = [];
  let alertCount = 0;
  let decisionCount = 0;

  const resetBatch = () => {
    batch = [];
    alertCount = 0;
    decisionCount = 0;
  };

  for (const alert of alerts) {
    const mutation = buildAlertMutation(
      alert,
      !freshBulkImport && !skipDecisionReconciliationAlertIds?.has(String(alert.id)),
      decisionIdsToPersistByAlertId?.get(String(alert.id)) || null,
      rawDataOnlyAlertIds?.has(String(alert.id)) === true,
      observedAt,
      instanceId,
    );
    if (!mutation) continue;

    for (const fragment of splitAlertMutation(mutation)) {
      const fragmentAlertCount = fragment.alert ? 1 : 0;
      const fragmentDecisionCount = fragment.decisions.length;
      if (
        batch.length > 0
        && (
          alertCount + fragmentAlertCount > SYNC_WRITE_BATCH_SIZE
          || decisionCount + fragmentDecisionCount > SYNC_WRITE_DECISION_BATCH_SIZE
        )
      ) {
        yield batch;
        resetBatch();
      }

      batch.push(fragment);
      alertCount += fragmentAlertCount;
      decisionCount += fragmentDecisionCount;
      if (
        alertCount >= SYNC_WRITE_BATCH_SIZE
        || decisionCount >= SYNC_WRITE_DECISION_BATCH_SIZE
      ) {
        yield batch;
        resetBatch();
      }
    }
  }

  if (batch.length > 0) yield batch;
}

async function reconcileSyncedAlertWindow(
  { alerts, observedAt }: FetchedAlerts,
  start: string,
  end: string,
  runtime: InstanceSyncRuntime,
  freshBulkImport = false,
): Promise<{ alerts: number; decisions: number; changed: boolean }> {
  const keepIds = alerts.map((alert) => alert.id);
  let changed = await persistChangedAlerts({ alerts, observedAt }, runtime.instanceId, freshBulkImport);
  if (freshBulkImport) {
    return { alerts: 0, decisions: 0, changed };
  }
  const pruned = await syncWorker.deleteAlertsMissingBetween(start, end, keepIds, runtime.instanceId);
  return {
    ...pruned,
    changed: changed || pruned.alerts > 0 || pruned.decisions > 0,
  };
}

async function persistChangedAlerts(
  fetched: FetchedAlerts,
  instanceId: string,
  freshBulkImport = false,
): Promise<boolean> {
  const { observedAt } = fetched;
  let { alerts } = fetched;
  // Enrichment happens before the metadata fingerprint is taken, so a stored
  // alert compares unchanged until its copied enrichment would change.
  alerts = await enrichAlertSourcesFromCache(alerts, (sql, params) => queryWorker.all<SourceEnrichmentRow>(sql, params, {
    label: `manual alert source enrichment (${instanceId})`,
  }));
  // Whatever CrowdSec and earlier alerts could not tell is looked up next:
  // public addresses in the IP database, local ones at the instance's location.
  alerts = await geoEnricher.enrichAlerts(alerts, instanceId);
  alerts = await enrichAlertRecordLocations(alerts);
  if (freshBulkImport) {
    let changed = false;
    for (const mutations of createSyncWriteBatches(alerts, null, null, null, observedAt, instanceId, true)) {
      const result = await syncWorker.persistAlerts(mutations);
      changed = result.changed || changed;
    }
    return changed;
  }

  const alertsToPersist: AlertRecord[] = [];
  const decisionIdsToPersistByAlertId = new Map<string, Set<string>>();
  const rawDataOnlyAlertIds = new Set<string>();
  const skipDecisionReconciliationAlertIds = new Set<string>();
  const removedDecisionIds = new Set<string>();
  const affectedDecisionIds = new Set<string>();
  const deltas = await getAlertSyncDeltas(alerts, observedAt, instanceId);
  let decisionMutationCount = 0;
  for (let alertIndex = 0; alertIndex < alerts.length; alertIndex += 1) {
    const alert = alerts[alertIndex];
    const decisions = Array.isArray(alert.decisions) ? alert.decisions : [];
    const alertId = String(alert.id);
    const delta = deltas[alertIndex];
    if (delta) {
      alertsToPersist.push(alert);
      if (delta.decisionIdsToPersist) {
        decisionIdsToPersistByAlertId.set(alertId, delta.decisionIdsToPersist);
        decisionMutationCount += delta.decisionIdsToPersist.size;
        for (const id of delta.decisionIdsToPersist) affectedDecisionIds.add(id);
      } else {
        decisionMutationCount += decisions.length;
        for (const decision of decisions) affectedDecisionIds.add(String(decision.id));
      }
      if (delta.reconcileDecisions === false) {
        skipDecisionReconciliationAlertIds.add(alertId);
      }
      if (delta.updateAlertRawDataOnly) {
        rawDataOnlyAlertIds.add(alertId);
      }
      for (const id of delta.removedIds) {
        removedDecisionIds.add(id);
        affectedDecisionIds.add(id);
      }
    }
  }

  const deferSearchIndexes = decisionMutationCount >= SYNC_DEFER_SEARCH_INDEX_DECISION_THRESHOLD;
  if (deferSearchIndexes) {
    await syncWorker.beginDeferredSearchIndexUpdates(false, false);
  }

  let changed = false;
  try {
    for (const mutations of createSyncWriteBatches(
      alertsToPersist,
      decisionIdsToPersistByAlertId,
      rawDataOnlyAlertIds,
      skipDecisionReconciliationAlertIds,
      observedAt,
      instanceId,
    )) {
      const result = await syncWorker.persistAlerts(mutations);
      changed = result.changed || changed;
    }
    const removedIds = Array.from(removedDecisionIds);
    for (let offset = 0; offset < removedIds.length; offset += SYNC_WRITE_DECISION_BATCH_SIZE) {
      const chunk = removedIds.slice(offset, offset + SYNC_WRITE_DECISION_BATCH_SIZE);
      changed = (await syncWorker.deleteCachedDecisions(chunk)) > 0 || changed;
    }
    return changed;
  } finally {
    if (deferSearchIndexes) {
      await syncWorker.rebuildSearchIndexes({
        alertIds: alertsToPersist.map((alert) => String(alert.id)),
        decisionIds: Array.from(affectedDecisionIds),
      });
    }
  }
}

async function getAlertSyncDeltas(
  alerts: AlertRecord[],
  observedAt: string,
  instanceId: string,
): Promise<Array<AlertSyncDelta | null>> {
  if (!syncWorker.compareAlertDecisions) {
    return alerts.map((alert) => getAlertSyncDelta(
      alert,
      Array.isArray(alert.decisions) ? alert.decisions : [],
      observedAt,
      instanceId,
    ));
  }

  const comparisons = alerts.map((alert) => buildAlertDecisionComparison(
    alert,
    Array.isArray(alert.decisions) ? alert.decisions : [],
    observedAt,
    instanceId,
  ));
  const decisionCount = comparisons.reduce((total, comparison) => total + comparison.decisionIds.length, 0);
  const startedAt = Date.now();
  const results = await syncWorker.compareAlertDecisions(comparisons);
  if (decisionCount >= SYNC_DEFER_SEARCH_INDEX_DECISION_THRESHOLD) {
    console.log(
      `Compared ${decisionCount} incoming decision IDs with the committed cache `
      + `in ${formatElapsedTime(Date.now() - startedAt)} off the request thread.`,
    );
  }
  return results.map(toAlertSyncDelta);
}

function buildAlertDecisionComparison(
  alert: AlertRecord,
  decisions: AlertDecision[],
  observedAt: string,
  instanceId: string,
): AlertDecisionComparison {
  const decisionIds: string[] = [];
  const inactiveDecisionIds: string[] = [];
  for (const decision of decisions) {
    const id = String(decision.id);
    decisionIds.push(id);
    if (isIncomingDecisionInactive(decision)) inactiveDecisionIds.push(id);
  }

  const { decisions: _incomingDecisions, ...incomingAlertMetadata } = alert;
  const targets = getAlertTargets(alert);
  const targetSummary = targets.length === 0
    ? { target: '', count: 0 }
    : { target: targets[0] || 'Unknown', count: Math.max(1, targets.length) };
  const incomingMetadata = {
    ...incomingAlertMetadata,
    target: targetSummary.target,
    targets,
    target_count: targetSummary.count,
    simulated: isAlertSimulated(alert),
  } as AlertRecord;
  return {
    alertId: alert.id,
    instanceId,
    metadataHash: alertMetadataFingerprint(incomingMetadata),
    decisionIds,
    inactiveDecisionIds,
    observedAt,
    origins: collectDistinctOrigins(decisions).join(' ').trim() || null,
    simulated: isAlertSimulated(alert) ? 1 : 0,
  };
}

function toAlertSyncDelta(result: AlertDecisionComparisonResult | null): AlertSyncDelta | null {
  if (!result) return null;
  return {
    decisionIdsToPersist: result.decisionIdsToPersist === null
      ? null
      : new Set(result.decisionIdsToPersist),
    removedIds: new Set(result.removedIds),
    reconcileDecisions: result.reconcileDecisions,
    updateAlertRawDataOnly: result.updateAlertRawDataOnly,
  };
}

function getAlertSyncDelta(
  alert: AlertRecord,
  decisions: AlertDecision[],
  observedAt: string,
  instanceId: string,
): AlertSyncDelta | null {
  // Most CrowdSec decision changes are membership changes. Expiration is the
  // exception: LAPI retains the ID on its historical alert and changes the
  // remaining duration to zero/negative. Track only those rare candidates so
  // unchanged large blocklist alerts retain the allocation-light ID path.
  const allDecisionIds = new Set<string>();
  const inactiveDecisionIds: string[] = [];
  for (const decision of decisions) {
    const id = String(decision.id);
    allDecisionIds.add(id);
    if (isIncomingDecisionInactive(decision)) inactiveDecisionIds.push(id);
  }
  const snapshot = database.getAlertDecisionSnapshot(alert.id, instanceId);
  if (!snapshot) {
    return { decisionIdsToPersist: null, removedIds: new Set(), reconcileDecisions: true, updateAlertRawDataOnly: false };
  }

  const { decisions: _incomingDecisions, ...incomingAlertMetadata } = alert;
  const targets = getAlertTargets(alert);
  const targetSummary = targets.length === 0
    ? { target: '', count: 0 }
    : { target: targets[0] || 'Unknown', count: Math.max(1, targets.length) };
  const incomingMetadata = {
    ...incomingAlertMetadata,
    target: targetSummary.target,
    targets,
    target_count: targetSummary.count,
    simulated: isAlertSimulated(alert),
  } as AlertRecord;
  if (snapshot.metadata_hash !== alertMetadataFingerprint(incomingMetadata)) {
    // Alert metadata is copied into decision indexes, so let the guarded
    // upserts inspect every decision only when that metadata changed.
    return { decisionIdsToPersist: null, removedIds: new Set(), reconcileDecisions: true, updateAlertRawDataOnly: false };
  }

  const cachedIds = new Set(database.getDecisionIdsByAlertId(alert.id, instanceId));
  if (snapshot.decision_count !== cachedIds.size) {
    return { decisionIdsToPersist: null, removedIds: new Set(), reconcileDecisions: true, updateAlertRawDataOnly: false };
  }
  const addedIds = new Set<string>();
  for (const id of allDecisionIds) {
    if (!cachedIds.delete(id)) addedIds.add(id);
  }

  if (inactiveDecisionIds.length > 0) {
    const observedAtMs = Date.parse(observedAt);
    const cachedStopAtById = database.getDecisionStopAtBatch(inactiveDecisionIds, instanceId);
    for (const id of inactiveDecisionIds) {
      const cachedStopAt = cachedStopAtById.get(id);
      if (cachedStopAt && Date.parse(cachedStopAt) > observedAtMs) addedIds.add(id);
    }
  }

  if (addedIds.size === 0 && cachedIds.size === 0) return null;
  const origins = collectDistinctOrigins(decisions).join(' ').trim() || null;
  const simulated = isAlertSimulated(alert) ? 1 : 0;
  return {
    decisionIdsToPersist: addedIds,
    removedIds: cachedIds,
    reconcileDecisions: false,
    updateAlertRawDataOnly: snapshot.origins === origins && snapshot.simulated === simulated,
  };
}

function isIncomingDecisionInactive(decision: AlertDecision): boolean {
  const duration = decision.duration?.trim();
  return duration === '0s' || duration?.startsWith('-') === true;
}

function isTimeoutError(error: unknown): boolean {
  const candidate = error as { code?: string; message?: string } | null | undefined;
  return candidate?.code === 'ETIMEDOUT' || /timeout/i.test(candidate?.message || '');
}

function combineWindowSummaries(left: WindowSyncSummary, right: WindowSyncSummary): WindowSyncSummary {
  return {
    alerts: left.alerts + right.alerts,
    decisions: left.decisions + right.decisions,
    errors: [...left.errors, ...right.errors],
    successfulWindows: left.successfulWindows + right.successfulWindows,
    changed: left.changed || right.changed,
    lastError: right.lastError || left.lastError,
  };
}

function formatSyncWindow(startMs: number, endMs: number, nowMs: number): string {
  return `${toDuration(startMs, nowMs)} -> ${toDuration(endMs, nowMs)} ago`;
}

function formatQueryDuration(milliseconds: number, round: 'up' | 'down'): string {
  const seconds = round === 'up'
    ? Math.ceil(Math.max(0, milliseconds) / 1_000)
    : Math.floor(Math.max(0, milliseconds) / 1_000);
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  return `${hours}h${minutes}m${seconds % 60}s`;
}

function isAlertInsideWindow(alert: AlertRecord, startMs: number, endMs: number): boolean {
  const historyAt = Date.parse(resolveAlertHistoryAt(alert));
  return Number.isFinite(historyAt) && historyAt >= startMs && historyAt < endMs;
}

function canSplitWindow(startMs: number, endMs: number, runtime: InstanceSyncRuntime): boolean {
  return endMs - startMs > runtime.minChunkSizeMs;
}

function splitWindow(startMs: number, endMs: number): [number, number, number] {
  const midpoint = Math.floor((startMs + endMs) / 2);
  return [startMs, midpoint, endMs];
}

interface PrefetchedAlertWindow {
  startMs: number;
  result: Promise<FetchedAlerts>;
  /** The client's `decisionDeletionRevision` when the window was requested. */
  deletionRevision: number;
}

interface AlertWindowFetchOptions {
  /** This window's alerts, already requested while the previous window was written. */
  prefetched?: PrefetchedAlertWindow;
  /** Runs once this window's alerts arrived, before they are written. */
  afterFetch?: () => void;
}

/** Starts fetching a window ahead of time; a failure surfaces when the result is awaited. */
function prefetchAlertWindow(
  startMs: number,
  endMs: number,
  runtime: InstanceSyncRuntime,
): PrefetchedAlertWindow {
  const deletionRevision = runtime.client.decisionDeletionRevision;
  const result = fetchAlertsForSync(startMs, endMs, { requireComplete: true }, runtime);
  result.catch(() => undefined);
  return { startMs, result, deletionRevision };
}

/**
 * A window's alerts, from its prefetch when there is one. A prefetch that a
 * decision deletion overlapped is dropped and requested again: it may have been
 * read before the deletion, and writing it would bring the decision back.
 */
async function resolveAlertWindow(
  startMs: number,
  endMs: number,
  runtime: InstanceSyncRuntime,
  prefetched?: PrefetchedAlertWindow,
): Promise<FetchedAlerts> {
  if (prefetched) {
    // Waited for even when already outdated, so LAPI still serves one request at a time.
    const fetched = await prefetched.result;
    if (prefetched.deletionRevision === runtime.client.decisionDeletionRevision) return fetched;
  }
  return fetchAlertsForSync(startMs, endMs, { requireComplete: true }, runtime);
}

type LoadedAlertWindow = PrefetchedAlertWindow & { endMs: number };

/** Requests a window before anything is written. One that times out is split, like in `syncAlertWindow`. */
async function loadAlertWindows(startMs: number, endMs: number, runtime: InstanceSyncRuntime): Promise<LoadedAlertWindow[]> {
  const prefetched = prefetchAlertWindow(startMs, endMs, runtime);
  try {
    await prefetched.result;
    return [{ ...prefetched, endMs }];
  } catch (error) {
    if (!isTimeoutError(error) || !canSplitWindow(startMs, endMs, runtime)) throw error;
    const [, midpoint] = splitWindow(startMs, endMs);
    console.warn(`Alert sync window timed out (${formatSyncWindow(startMs, endMs, Date.now())}); splitting into smaller windows.`);
    const first = await loadAlertWindows(startMs, midpoint, runtime);
    return [...first, ...await loadAlertWindows(midpoint, endMs, runtime)];
  }
}

async function syncAlertWindow(
  startMs: number,
  endMs: number,
  nowMs: number,
  onFetched: ((windowLabel: string, alerts: number, decisions: number) => void) | undefined,
  runtime: InstanceSyncRuntime,
  freshBulkImport = false,
  fetchOptions: AlertWindowFetchOptions = {},
): Promise<WindowSyncSummary> {
  const windowLabel = formatSyncWindow(startMs, endMs, nowMs);

  try {
    // LAPI accepts relative, whole-second boundaries. Pad both sides by the
    // request timeout so transport delay and duration rounding can only make
    // the response a superset, then constrain it to the exact SQLite window.
    const fetched = await resolveAlertWindow(startMs, endMs, runtime, fetchOptions.prefetched);
    fetchOptions.afterFetch?.();
    const alerts = fetched.alerts.filter((alert) => isAlertInsideWindow(alert, startMs, endMs));
    const decisionCount = countAlertDecisions(alerts);
    onFetched?.(windowLabel, alerts.length, decisionCount);
    const pruned = await reconcileSyncedAlertWindow(
      { alerts, observedAt: fetched.observedAt },
      new Date(startMs).toISOString(),
      new Date(endMs).toISOString(),
      runtime,
      freshBulkImport,
    );
    if (alerts.length > 0) {
      console.log(`  -> Fetched ${alerts.length} alerts and ${decisionCount} decisions.`);
    }
    if (pruned.alerts > 0 || pruned.decisions > 0) {
      console.log(`  -> Pruned ${pruned.alerts} stale alerts and ${pruned.decisions} stale decisions.`);
    }

    return {
      alerts: alerts.length,
      decisions: decisionCount,
      errors: [],
      successfulWindows: 1,
      changed: pruned.changed,
    };
  } catch (error: any) {
    if (isTimeoutError(error) && canSplitWindow(startMs, endMs, runtime)) {
      const [, midpoint] = splitWindow(startMs, endMs);
      console.warn(`Alert sync window timed out (${windowLabel}); splitting into smaller windows.`);
      const first = await syncAlertWindow(startMs, midpoint, nowMs, onFetched, runtime, freshBulkImport);
      const second = await syncAlertWindow(midpoint, endMs, nowMs, onFetched, runtime, freshBulkImport);
      return combineWindowSummaries(first, second);
    }

    const errorMessage = `Alerts ${windowLabel}: ${error.message}`;
    const lastError = error instanceof Error ? error : new Error(String(error));
    console.error('Failed to sync chunk:', error.message);
    return {
      alerts: 0,
      decisions: 0,
      errors: [errorMessage],
      successfulWindows: 0,
      changed: false,
      lastError,
    };
  }
}

// Window syncs only cover alerts inside the lookback, but a decision can
// outlive it (long manual bans, long scenario durations). This imports every
// alert older than `lookbackStartMs` that still carries an active decision and
// removes cached active decisions of such alerts that LAPI no longer reports.
async function syncActiveDecisionsBeforeLookback(
  lookbackStartMs: number,
  nowMs: number,
  runtime: InstanceSyncRuntime,
  freshBulkImport = false,
): Promise<WindowSyncSummary> {
  const label = 'Active decisions older than the lookback';
  try {
    const fetched = await fetchAlertsForSync(
      lookbackStartMs,
      lookbackStartMs,
      { requireComplete: true, hasActiveDecision: true },
      runtime,
    );
    const alerts = fetched.alerts.filter((alert) => {
      const historyAt = Date.parse(resolveAlertHistoryAt(alert));
      return Number.isFinite(historyAt) && historyAt < lookbackStartMs;
    });
    const decisionCount = countAlertDecisions(alerts);
    let changed = await persistChangedAlerts(
      { alerts, observedAt: fetched.observedAt },
      runtime.instanceId,
      freshBulkImport,
    );
    let prunedAlerts = 0;
    let prunedDecisions = 0;
    if (!freshBulkImport) {
      const keepAlertIds = new Set(alerts.map((alert) => String(alert.id)));
      const keepDecisionIds = new Set<string>();
      for (const alert of alerts) {
        for (const decision of Array.isArray(alert.decisions) ? alert.decisions : []) {
          if (decision?.id !== undefined && decision?.id !== null) keepDecisionIds.add(String(decision.id));
        }
      }
      // The retention cleanup of earlier versions removed old alerts but kept
      // their active decisions. Such decisions older than the lookback are
      // checked too; newer ones without an alert are left alone.
      const cachedRows = await queryWorker.all<{
        id: string | number;
        upstream_id: string | number;
        alert_id: string | number | null;
        alert_upstream_id: string | number | null;
      }>(`
        SELECT decisions.id,
          COALESCE(decisions.upstream_id, CAST(decisions.id AS TEXT)) AS upstream_id,
          alerts.id AS alert_id,
          COALESCE(alerts.upstream_id, CAST(alerts.id AS TEXT)) AS alert_upstream_id
        FROM decisions
        LEFT JOIN alerts ON alerts.id = decisions.alert_id
        WHERE decisions.instance_id = ?
          AND decisions.stop_at > ?
          AND CASE WHEN alerts.id IS NULL THEN decisions.created_at ELSE alerts.created_at END < ?
      `, [runtime.instanceId, new Date(nowMs).toISOString(), new Date(lookbackStartMs).toISOString()], {
        label: `active decisions older than the lookback (${runtime.instanceId})`,
      });
      const staleAlertIds = new Set<string>();
      const staleDecisionIds: string[] = [];
      for (const row of cachedRows) {
        if (keepDecisionIds.has(String(row.upstream_id))) continue;
        if (row.alert_id !== null && row.alert_id !== undefined) {
          // A returned alert had its stale decisions reconciled when it was persisted.
          if (!keepAlertIds.has(String(row.alert_upstream_id))) staleAlertIds.add(String(row.alert_id));
        } else {
          staleDecisionIds.push(String(row.id));
        }
      }
      if (staleAlertIds.size > 0) {
        const removed = await syncWorker.deleteCachedAlerts(Array.from(staleAlertIds));
        prunedAlerts += removed.alerts;
        prunedDecisions += removed.decisions;
      }
      if (staleDecisionIds.length > 0) {
        prunedDecisions += await syncWorker.deleteCachedDecisions(staleDecisionIds);
      }
      changed = changed || prunedAlerts > 0 || prunedDecisions > 0;
    }
    if (alerts.length > 0) {
      console.log(`  -> ${label}: fetched ${alerts.length} alerts and ${decisionCount} decisions.`);
    }
    if (prunedAlerts > 0 || prunedDecisions > 0) {
      console.log(`  -> ${label}: pruned ${prunedAlerts} stale alerts and ${prunedDecisions} stale decisions.`);
    }
    return {
      alerts: alerts.length,
      decisions: decisionCount,
      errors: [],
      successfulWindows: 1,
      changed,
    };
  } catch (error: any) {
    console.error(`Failed to sync ${label.toLowerCase()}:`, error.message);
    return {
      alerts: 0,
      decisions: 0,
      errors: [`${label}: ${error.message}`],
      successfulWindows: 0,
      changed: false,
      lastError: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

function reconcileWindowKey(start: number, end: number): string {
  return `${start}:${end}`;
}

function createClosedReconcileWindows(
  now: number,
  runtime: InstanceSyncRuntime,
): Array<{ key: string; start: number; end: number }> {
  const windowMs = runtime.reconcileWindowMs;
  const lookbackStart = now - runtime.lookbackMs;
  const firstWindowStart = Math.floor(lookbackStart / windowMs) * windowMs;
  const openWindowStart = Math.floor(now / windowMs) * windowMs;
  const windows: Array<{ key: string; start: number; end: number }> = [];
  for (let fixedStart = firstWindowStart; fixedStart < openWindowStart; fixedStart += windowMs) {
    const end = fixedStart + windowMs;
    windows.push({
      key: reconcileWindowKey(fixedStart, end),
      start: Math.max(fixedStart, lookbackStart),
      end,
    });
  }
  return windows;
}

async function getActiveReconcileWindowKeys(now: number, runtime: InstanceSyncRuntime): Promise<Set<string>> {
  const since = new Date(now - runtime.lookbackMs).toISOString();
  // The covering index keeps this to an index range scan; large blocklists
  // would otherwise need one table row lookup per active decision.
  const rows = await queryWorker.all<{ created_at: string }>(`
    SELECT alerts.created_at
    FROM alerts
    WHERE alerts.created_at >= ?
      AND alerts.id IN (
        SELECT active.alert_id
        FROM decisions AS active INDEXED BY idx_decisions_stop_alert_id
        WHERE active.stop_at > ?
          AND active.instance_id = ?
      )
  `, [since, new Date(now).toISOString(), runtime.instanceId], {
    label: `active alert reconciliation windows (${runtime.instanceId})`,
  });
  const keys = new Set<string>();
  for (const row of rows) {
    const createdAt = Date.parse(row.created_at);
    if (!Number.isFinite(createdAt)) continue;
    const start = Math.floor(createdAt / runtime.reconcileWindowMs) * runtime.reconcileWindowMs;
    keys.add(reconcileWindowKey(start, start + runtime.reconcileWindowMs));
  }
  return keys;
}

async function seedReconcileWindowState(
  now: number,
  runtime: InstanceSyncRuntime,
): Promise<void> {
  const windows = Object.fromEntries(
    createClosedReconcileWindows(now, runtime).map((window) => [window.key, now]),
  );
  const nextState: ReconcileWindowState = {
    version: 1,
    configFingerprint: reconcileConfigFingerprint,
    headLastSuccess: now,
    windows,
    retainedLastSuccess: now,
  };
  await saveReconcileWindowState(nextState, runtime.instanceId);
  state.setReconcileWindowState(nextState, runtime.instanceId);
}

async function planDueReconcileWindows(
  now: number,
  runtime: InstanceSyncRuntime,
): Promise<ReconcilePlan> {
  const reconcileWindowState = state.getReconcileWindowState(runtime.instanceId);
  const closedWindows = createClosedReconcileWindows(now, runtime);
  const currentKeys = new Set(closedWindows.map((window) => window.key));
  const activeKeys = await getActiveReconcileWindowKeys(now, runtime);
  const currentWindowStart = Math.floor(now / runtime.reconcileWindowMs) * runtime.reconcileWindowMs;
  const headStart = Math.max(now - runtime.lookbackMs, currentWindowStart);
  const headKey = 'head';
  const headActive = Array.from(activeKeys).some((key) => {
    const start = Number(key.split(':', 1)[0]);
    return Number.isFinite(start) && start + runtime.reconcileWindowMs > headStart;
  });
  const candidates: ReconcileWindow[] = closedWindows.map((window) => {
    const active = activeKeys.has(window.key);
    const age = Math.max(0, now - window.end);
    const intervalMs = active
      ? runtime.reconcileActiveIntervalMs
      : age <= runtime.reconcileRecentAgeMs
        ? runtime.reconcileRecentIntervalMs
        : runtime.reconcileOldIntervalMs;
    return {
      ...window,
      active,
      intervalMs,
      lastSuccess: reconcileWindowState.windows[window.key] || 0,
    };
  });
  candidates.push({
    key: headKey,
    start: headStart,
    end: now,
    active: headActive,
    intervalMs: headActive ? runtime.reconcileActiveIntervalMs : runtime.reconcileRecentIntervalMs,
    lastSuccess: reconcileWindowState.headLastSuccess,
    head: true,
  });

  const dueByPriority = candidates
    .filter((window) => now - window.lastSuccess >= window.intervalMs)
    .sort((left, right) => {
      const leftOverdue = left.lastSuccess === 0 ? Number.POSITIVE_INFINITY : (now - left.lastSuccess) / left.intervalMs;
      const rightOverdue = right.lastSuccess === 0 ? Number.POSITIVE_INFINITY : (now - right.lastSuccess) / right.intervalMs;
      if (leftOverdue !== rightOverdue) return rightOverdue - leftOverdue;
      if (left.active !== right.active) return left.active ? -1 : 1;
      return right.end - left.end;
    });

  const dueByAge = [...dueByPriority].sort((left, right) => {
    if (left.lastSuccess !== right.lastSuccess) return left.lastSuccess - right.lastSuccess;
    return left.end - right.end;
  });
  const selected: ReconcileWindow[] = [];
  const selectedKeys = new Set<string>();
  const addWindow = (window: ReconcileWindow | undefined) => {
    if (!window || selectedKeys.has(window.key)) return;
    selected.push(window);
    selectedKeys.add(window.key);
  };

  if (runtime.reconcileWindowsPerRefresh === 1) {
    // With a single slot, oldest-success-first is the only starvation-free
    // policy. Active/recent cadence still makes those windows due sooner.
    addWindow(dueByAge[0]);
  } else {
    // Reserve one slot for the least recently successful due window. Fill
    // the remaining budget by normalized overdue priority so active and
    // recent windows retain their lower latency without starving old data.
    for (const window of dueByPriority.slice(0, runtime.reconcileWindowsPerRefresh - 1)) {
      addWindow(window);
    }
    addWindow(dueByAge.find((window) => !selectedKeys.has(window.key)));
    for (const window of dueByPriority) {
      if (selected.length >= runtime.reconcileWindowsPerRefresh) break;
      addWindow(window);
    }
  }

  return { windows: selected, currentKeys, retained: await isRetainedDecisionCheckDue(now, runtime) };
}

// With `crowdsec.sync.reconcileDecisionsBeyondLookback`, active decisions of
// alerts older than the lookback are checked at the active reconcile cadence,
// but only while the cache holds any. New alerts always start inside the
// lookback, where the window syncs import them. The check is off by default:
// on large deployments it repeats a query over every active decision.
async function isRetainedDecisionCheckDue(now: number, runtime: InstanceSyncRuntime): Promise<boolean> {
  if (!config.reconcileDecisionsBeyondLookback) return false;
  const lastSuccess = state.getReconcileWindowState(runtime.instanceId).retainedLastSuccess || 0;
  if (now - lastSuccess < runtime.reconcileActiveIntervalMs) return false;
  const rows = await queryWorker.all<{ found: number }>(`
    SELECT 1 AS found
    FROM decisions
    LEFT JOIN alerts ON alerts.id = decisions.alert_id
    WHERE decisions.instance_id = ?
      AND decisions.stop_at > ?
      AND CASE WHEN alerts.id IS NULL THEN decisions.created_at ELSE alerts.created_at END < ?
    LIMIT 1
  `, [runtime.instanceId, new Date(now).toISOString(), new Date(now - runtime.lookbackMs).toISOString()], {
    label: `retained active decision check (${runtime.instanceId})`,
  });
  return rows.length > 0;
}

function recordRetainedDecisionCheckSuccess(now: number, instanceId: string): void {
  state.getReconcileWindowState(instanceId).retainedLastSuccess = now;
}

function recordReconcileWindowSuccess(window: ReconcileWindow, now: number, instanceId: string): void {
  const reconcileWindowState = state.getReconcileWindowState(instanceId);
  if (window.head) reconcileWindowState.headLastSuccess = now;
  else reconcileWindowState.windows[window.key] = now;
}

async function finishReconcilePlan(plan: ReconcilePlan, instanceId: string): Promise<void> {
  const reconcileWindowState = state.getReconcileWindowState(instanceId);
  reconcileWindowState.windows = Object.fromEntries(
    Object.entries(reconcileWindowState.windows).filter(([key]) => plan.currentKeys.has(key)),
  );
  if (plan.windows.length > 0 || plan.retained) await saveReconcileWindowState(reconcileWindowState, instanceId);
}

async function runPlannedReconcileWindows(
  plan: ReconcilePlan,
  now: number,
  excludedKeys: Set<string> = new Set(),
  runtime: InstanceSyncRuntime,
): Promise<WindowSyncSummary> {

  let summary: WindowSyncSummary = {
    alerts: 0,
    decisions: 0,
    errors: [],
    successfulWindows: 0,
    changed: false,
  };
  for (const window of plan.windows) {
    if (excludedKeys.has(window.key)) continue;
    const instanceLabel = getInstanceLabel(runtime);
    console.log(`${instanceLabel}Reconciling ${window.active ? 'active ' : ''}alert window ${formatSyncWindow(window.start, window.end, now)}...`);
    const result = await syncAlertWindow(window.start, window.end, now, undefined, runtime);
    summary = combineWindowSummaries(summary, result);
    if (result.errors.length === 0) {
      recordReconcileWindowSuccess(window, now, runtime.instanceId);
    }
    await delay(0);
  }
  if (plan.retained) {
    const instanceLabel = getInstanceLabel(runtime);
    console.log(`${instanceLabel}Reconciling active decisions older than the lookback...`);
    const result = await syncActiveDecisionsBeforeLookback(now - runtime.lookbackMs, now, runtime);
    summary = combineWindowSummaries(summary, result);
    if (result.errors.length === 0) {
      recordRetainedDecisionCheckSuccess(now, runtime.instanceId);
    }
  }
  return summary;
}

async function syncHistory(
  forceOverlay = false,
  runtime: InstanceSyncRuntime,
  freshBulkImport = false,
  resumeFromMs: number | null = null,
): Promise<SyncHistorySummary> {
  const showOverlay = forceOverlay || initialHistorySyncs.delete(runtime.instanceId);
  const t = getServerTranslator(database);
  console.log(resumeFromMs === null
    ? `[${runtime.instanceName}] Starting historical data sync...`
    : `[${runtime.instanceName}] Resuming data sync from ${new Date(resumeFromMs).toISOString()}...`);

  Object.assign(runtime.status, {
    isSyncing: showOverlay,
    progress: 0,
    message: t('components.syncOverlay.statusStarting'),
    startedAt: new Date().toISOString(),
    completedAt: null,
    state: 'syncing',
    errors: [],
  });
  historyStartedInstances.add(runtime.instanceId);

  const now = Date.now();
  // A resumed sync only fetches the range after the persisted watermark; the
  // cache already holds everything before it.
  const lookbackStart = resumeFromMs === null
    ? now - runtime.lookbackMs
    : Math.min(now, Math.max(now - runtime.lookbackMs, resumeFromMs));
  const chunkSizeMs = runtime.chunkSizeMs;
  const totalDuration = now - lookbackStart;
  let currentStart = lookbackStart;
  let totalAlerts = 0;
  let totalDecisions = 0;
  let successfulWindows = 0;
  // Windows run oldest first, so the last one without errors is the newest synced.
  let committedThrough: number | null = null;
  const historicalErrors: string[] = [];
  let changed = false;

  if (!runtime.client.hasToken() && !await runtime.client.login(`historical sync: ${runtime.instanceName}`)) {
    throw new Error(runtime.client.getStatus().lastError || `Authentication failed for ${runtime.instanceName}`);
  }

  const filterPruned = await pruneCachedEntriesIfAlertFiltersChanged(runtime.instanceId);
  changed = filterPruned.alerts > 0 || filterPruned.decisions > 0;
  if (filterPruned.alerts > 0 || filterPruned.decisions > 0) {
    Object.assign(runtime.status, {
      message: t('components.syncOverlay.statusRemovedStale', {
        alerts: filterPruned.alerts,
        decisions: filterPruned.decisions,
      }),
    });
  }

  // The next window is requested as soon as the current one has arrived, so
  // LAPI answers while the current one is written. LAPI still serves one
  // request at a time, and a window only counts as synced once it is written.
  // Assigned in the fetch callback below, so declare it without narrowing to null.
  let prefetched = null as PrefetchedAlertWindow | null;
  while (currentStart < now) {
    const currentEnd = Math.min(currentStart + chunkSizeMs, now);
    const windowStart = currentStart;
    const currentPrefetch = prefetched?.startMs === windowStart ? prefetched : undefined;
    prefetched = null;
    const prefetchNext = () => {
      if (currentEnd >= now) return;
      const nextEnd = Math.min(currentEnd + chunkSizeMs, now);
      prefetched = prefetchAlertWindow(currentEnd, nextEnd, runtime);
    };
    const progress = Math.round(((currentEnd - lookbackStart) / totalDuration) * 100);
    const windowLabel = formatSyncWindow(currentStart, currentEnd, now);
    const progressMessage = t('components.syncOverlay.statusFetchingWindow', {
      window: windowLabel,
      alerts: totalAlerts,
      decisions: totalDecisions,
    });
    const progressLogMessage = `Syncing: ${windowLabel} (${totalAlerts} alerts, ${totalDecisions} decisions)`;

    Object.assign(runtime.status, {
      progress: Math.min(progress, 90),
      message: progressMessage,
    });
    console.log(`[${runtime.instanceName}] ${progressLogMessage}`);

    const result = await syncAlertWindow(currentStart, currentEnd, now, (processedWindow, alerts, decisions) => {
      Object.assign(runtime.status, {
        progress: Math.min(progress, 90),
        message: t('components.syncOverlay.statusProcessingWindow', {
          window: processedWindow,
          alerts,
          decisions,
        }),
      });
    }, runtime, freshBulkImport, { prefetched: currentPrefetch, afterFetch: prefetchNext });
    totalAlerts += result.alerts;
    totalDecisions += result.decisions;
    successfulWindows += result.successfulWindows;
    historicalErrors.push(...result.errors);
    changed = result.changed || changed;
    if (result.errors.length === 0) committedThrough = currentEnd;

    currentStart = currentEnd;
    // Let requests through; the next window is usually already being fetched.
    await delay(0);
  }

  // The chunks above only cover the lookback. Every sync also imports alerts
  // older than it whose decisions are still active.
  const retainedResult = await syncActiveDecisionsBeforeLookback(now - runtime.lookbackMs, now, runtime, freshBulkImport);
  totalAlerts += retainedResult.alerts;
  totalDecisions += retainedResult.decisions;
  successfulWindows += retainedResult.successfulWindows;
  historicalErrors.push(...retainedResult.errors);
  changed = retainedResult.changed || changed;
  if (retainedResult.errors.length === 0) {
    recordRetainedDecisionCheckSuccess(now, runtime.instanceId);
  }

  const cachedAlerts = database.countAlerts(runtime.instanceId);
  const cachedDecisions = database.countDecisions(runtime.instanceId);
  const errors = [...historicalErrors];
  const state = errors.length === 0
    ? 'complete'
    : successfulWindows > 0
      ? 'partial'
      : 'failed';
  const message = state === 'complete'
    ? t('server.sync.complete', { alerts: cachedAlerts, decisions: cachedDecisions })
    : state === 'partial'
      ? t('server.sync.partial', { alerts: cachedAlerts, decisions: cachedDecisions, failures: errors.length })
      : t('server.sync.failed', { reason: errors[0] || t('server.sync.failedNoWindows') });
  const logMessage = state === 'complete'
    ? `Sync complete. ${cachedAlerts} alerts and ${cachedDecisions} decisions cached.`
    : state === 'partial'
      ? `Sync partially complete. ${cachedAlerts} alerts and ${cachedDecisions} decisions cached; ${errors.length} window${errors.length === 1 ? '' : 's'} failed.`
      : `Sync failed: ${errors[0] || 'no alert windows could be synced'}`;
  console.log(`[${runtime.instanceName}] ${logMessage}`);

  Object.assign(runtime.status, {
    // Keep the initial overlay open until initializeCache has finalized all
    // read-visible indexes and dashboard cache state.
    isSyncing: showOverlay,
    progress: state === 'failed' ? 0 : showOverlay ? 95 : 100,
    message,
    completedAt: showOverlay ? null : new Date().toISOString(),
    state,
    errors,
  });

  return {
    historicalAlerts: totalAlerts,
    historicalDecisions: totalDecisions,
    historicalErrors,
    state,
    errors,
    cachedAlerts,
    cachedDecisions,
    changed,
    syncedThrough: new Date(now).toISOString(),
    committedThrough: committedThrough === null ? null : new Date(committedThrough).toISOString(),
  };
}

interface InitializeCacheOptions {
  showOverlay?: boolean;
  // Re-import the whole lookback even when a valid sync watermark exists.
  forceFull?: boolean;
  // Multi-instance only: synchronize just these instances and keep the cache
  // state of the others. A bootstrap retry uses it for the instances whose
  // history is incomplete, so a healthy instance is not re-synchronized (and
  // the shared search index not rebuilt) on every attempt.
  instanceIds?: string[];
}

// Overlap with the previous sync, matching the delta refresh overlap.
const SYNC_RESUME_OVERLAP_MS = 10_000;

// Returns where a startup sync can resume, or null when the whole lookback
// must be re-imported. Resuming relies on the persisted reconcile state to
// verify older windows (deletions made while the UI was down) over time.
function resolveSyncResumePoint(runtime: InstanceSyncRuntime, options: InitializeCacheOptions, now: number): number | null {
  const label = `[${runtime.instanceName}]`;
  if (options.forceFull) return null;
  if (config.fullResyncOnStartup) {
    console.log(`${label} Full resynchronization on startup is enabled; re-importing the whole lookback window.`);
    return null;
  }
  const watermark = loadSyncWatermark(runtime.instanceId);
  if ('invalid' in watermark) {
    console.log(`${label} Full synchronization required: ${watermark.invalid}.`);
    return null;
  }
  if (watermark.syncedThrough > now) {
    console.log(`${label} Full synchronization required: sync watermark is in the future.`);
    return null;
  }
  if (watermark.syncedThrough <= now - runtime.lookbackMs) {
    console.log(`${label} Full synchronization required: last sync is older than the lookback window.`);
    return null;
  }
  console.log(
    `${label} Resuming from sync watermark ${new Date(watermark.syncedThrough).toISOString()} `
    + `(gap ${formatQueryDuration(now - watermark.syncedThrough, 'up')}); full resynchronization skipped.`,
  );
  return watermark.syncedThrough - SYNC_RESUME_OVERLAP_MS;
}

// Small catch-ups index their rows directly. When the gap covers most of the
// lookback, deferring search-index writes and rebuilding them once is cheaper,
// as it is for a full import.
function shouldDeferIndexesForImport(runtime: InstanceSyncRuntime, resumeFromMs: number | null, now: number): boolean {
  return resumeFromMs === null || now - resumeFromMs > runtime.lookbackMs / 2;
}

async function initializeSingleInstanceCache(options: InitializeCacheOptions = {}): Promise<SyncHistorySummary | null> {
  if (state.initializationPromise) {
    console.log('Cache initialization already in progress, waiting...');
    return state.initializationPromise;
  }

  state.initializationPromise = (async () => {
    const t = getServerTranslator(database);
    const runtime = getInstanceSyncRuntime(config.instances[0].id);
    const resolvedAt = Date.now();
    const resumeFromMs = resolveSyncResumePoint(runtime, options, resolvedAt);
    const deferIndexUpdates = !cache.isInitialized && shouldDeferIndexesForImport(runtime, resumeFromMs, resolvedAt);
    const freshBulkImport = deferIndexUpdates
      && resumeFromMs === null
      && database.countAlerts() === 0
      && database.countDecisions() === 0;
    let deferredIndexesRebuilt = false;
    try {
      if (resumeFromMs === null) {
        // Until this import completes, the cache is not known to be complete
        // through any point; a crash must lead to another full import.
        await clearSyncWatermark(runtime.instanceId);
      }
      if (deferIndexUpdates) {
        // A populated startup cache still benefits substantially from deferring
        // FTS writes, but it must retain the alert_id indexes used to reconcile
        // stale decisions. A brand-new cache can defer every secondary index.
        await syncWorker.beginDeferredSearchIndexUpdates(freshBulkImport);
      }
      console.log(resumeFromMs === null
        ? 'Initializing cache with chunked data load...'
        : 'Initializing cache from persisted data and catching up...');
      const syncSummary = await syncHistory(
        options.showOverlay,
        runtime,
        freshBulkImport,
        resumeFromMs,
      );
      if (syncStatus.isSyncing && syncSummary.state !== 'failed') {
        updateSyncStatus({
          progress: 96,
          message: t('components.syncOverlay.statusFinalizingDecisions'),
        });
      }
      let duplicateFlagsRefreshed = false;
      if (deferIndexUpdates && freshBulkImport) {
        const duplicateRefreshStartedAt = Date.now();
        await syncWorker.refreshDecisionDuplicateFlags(new Date().toISOString(), { initialSync: true });
        duplicateFlagsRefreshed = true;
        console.log(`Decision duplicate index refreshed in ${formatElapsedTime(Date.now() - duplicateRefreshStartedAt)}.`);
      }
      if (deferIndexUpdates) {
        console.log('Building secondary and search indexes after initial cache load...');
        if (syncStatus.isSyncing) {
          updateSyncStatus({
            progress: 98,
            message: t('components.syncOverlay.statusBuildingIndexes'),
          });
        }
        const indexStartedAt = Date.now();
        await syncWorker.rebuildSearchIndexes();
        deferredIndexesRebuilt = true;
        console.log(`Secondary and search indexes built in ${formatElapsedTime(Date.now() - indexStartedAt)}.`);
      }
      if (!duplicateFlagsRefreshed) {
        const duplicateRefreshStartedAt = Date.now();
        await syncWorker.refreshDecisionDuplicateFlags(new Date().toISOString(), { initialSync: true });
        console.log(`Decision duplicate index refreshed in ${formatElapsedTime(Date.now() - duplicateRefreshStartedAt)}.`);
      }
      cache.lastUpdate = syncSummary.syncedThrough;
      // A failed import committed nothing new, so neither the cursor nor the coverage moves.
      if (syncSummary.state !== 'failed') instanceLastUpdates.set(runtime.instanceId, syncSummary.syncedThrough);
      instanceCoverage.set(runtime.instanceId, historyCoverage(instanceCoverage.get(runtime.instanceId), syncSummary));
      cache.isInitialized = syncSummary.state !== 'failed';
      cache.isComplete = syncSummary.state === 'complete';
      if (syncSummary.state === 'complete') {
        // A resumed sync keeps the persisted reconcile state: windows that
        // went overdue while the UI was down are reconciled by the scheduler.
        if (resumeFromMs === null) await seedReconcileWindowState(Date.parse(syncSummary.syncedThrough), runtime);
        await saveSyncWatermark(runtime.instanceId, Date.parse(syncSummary.syncedThrough));
        syncWatermarkEligible.add(runtime.instanceId);
      } else {
        syncWatermarkEligible.delete(runtime.instanceId);
      }
      lapiClient.updateStatus(syncSummary.state === 'complete', syncSummary.errors[0] ? { message: syncSummary.errors[0] } : null);
      if (cache.isInitialized) {
        if (syncStatus.isSyncing) {
          updateSyncStatus({
            progress: 99,
            message: t('components.syncOverlay.statusPreparingDashboard'),
          });
        }
        try {
          const prepared = await prepareDashboardStatsAfterRefresh(
            syncSummary.changed,
            undefined,
            { force: true },
          );
          if (!prepared) {
            await getDashboardStatsIndex('all', true);
          }
        } catch (error: any) {
          console.error('Failed to prepare dashboard data before completing initial sync:', error.message);
        }
      }
      const completedAt = new Date().toISOString();
      updateSyncStatus({
        isSyncing: false,
        progress: syncSummary.state === 'failed' ? 0 : 100,
        message: syncSummary.state === 'complete'
          ? t('server.sync.complete', { alerts: syncSummary.cachedAlerts, decisions: syncSummary.cachedDecisions })
          : syncSummary.state === 'partial'
            ? t('server.sync.partial', {
                alerts: syncSummary.cachedAlerts,
                decisions: syncSummary.cachedDecisions,
                failures: syncSummary.errors.length,
              })
            : t('server.sync.failed', {
                reason: syncSummary.errors[0] || t('server.sync.failedNoWindows'),
              }),
        completedAt,
      });
      await runNotificationEvaluation('cache initialization');
      state.cacheRefreshCompletedAt = new Date().toISOString();
      publishCacheUpdate(state.cacheRefreshCompletedAt, [runtime.instanceId]);
      const errorSummary = syncSummary.errors.length > 0
        ? `  Errors: ${syncSummary.errors.length} window${syncSummary.errors.length === 1 ? '' : 's'} failed
`
        : '';
      const cacheSummary = `Cache ${syncSummary.state === 'complete' ? 'initialized successfully' : 'initialized partially'}:
  ${resumeFromMs === null ? 'Historical' : 'Resumed'}: ${syncSummary.historicalAlerts} alerts and ${syncSummary.historicalDecisions} decisions fetched
  Cache: ${syncSummary.cachedAlerts} alerts and ${syncSummary.cachedDecisions} decisions
${errorSummary}  Status: ${syncSummary.state}
  Refresh Interval: ${getIntervalName(state.refreshIntervalMs)}
`;
      if (syncSummary.state === 'complete') {
        console.log(cacheSummary);
      } else {
        console.warn(cacheSummary);
      }
      return syncSummary;
    } catch (error: any) {
      cache.isInitialized = false;
      cache.isComplete = false;
      syncWatermarkEligible.delete(runtime.instanceId);
      lapiClient.updateStatus(false, error);
      console.error('Failed to initialize cache:', error.message);
      updateSyncStatus({
        isSyncing: false,
        progress: 0,
        message: `Sync failed: ${error.message}`,
        completedAt: new Date().toISOString(),
        state: 'failed',
        errors: [error.message],
      });
      return null;
    } finally {
      if (deferIndexUpdates && !deferredIndexesRebuilt) {
        try {
          await syncWorker.rebuildSearchIndexes();
        } catch (error: any) {
          console.error('Failed to rebuild deferred indexes:', error.message);
        }
      }
    }
  })().finally(() => { state.initializationPromise = null; });

  return state.initializationPromise;
}

async function initializeMultiInstanceCache(options: InitializeCacheOptions = {}): Promise<SyncHistorySummary | null> {
  if (state.initializationPromise) {
    console.log('Multi-instance cache initialization already in progress, waiting...');
    return state.initializationPromise;
  }

  state.initializationPromise = (async () => {
    const startedAt = Date.now();
    const t = getServerTranslator(database);
    const freshBulkImport = database.countAlerts() === 0 && database.countDecisions() === 0;
    let deferredIndexes = false;
    let indexesRebuilt = false;
    const requestedInstanceIds = options.instanceIds ? new Set(options.instanceIds) : null;
    const instances = requestedInstanceIds
      ? config.instances.filter((instance) => requestedInstanceIds.has(instance.id))
      : config.instances;
    // Instances left out keep their history and status; the cache stays usable
    // through them even if every retried instance fails again.
    const retryingSubset = instances.length < config.instances.length;
    const initializedBefore = cache.isInitialized;
    const runtimes = instances.map((instance) => getInstanceSyncRuntime(instance.id));
    if (retryingSubset) {
      console.log(`Retrying historical sync for ${runtimes.map((runtime) => runtime.instanceName).join(', ')}...`);
    }
    const resolvedAt = Date.now();
    const resumePoints = runtimes.map((runtime) => resolveSyncResumePoint(runtime, options, resolvedAt));
    const deferSearchIndexes = runtimes.some((runtime, index) => (
      shouldDeferIndexesForImport(runtime, resumePoints[index], resolvedAt)
    ));
    for (const runtime of runtimes) historicalInstanceSyncPending.add(runtime.instanceId);

    try {
      for (let index = 0; index < runtimes.length; index += 1) {
        if (resumePoints[index] === null) await clearSyncWatermark(runtimes[index].instanceId);
      }
      if (deferSearchIndexes) {
        // Keep the read/paging indexes available, but avoid row-by-row FTS
        // maintenance while multiple chunked imports share the writer. When
        // every instance only catches up a small gap, a full FTS rebuild would
        // cost more than indexing the new rows directly.
        await syncWorker.beginDeferredSearchIndexUpdates(false, false);
        deferredIndexes = true;
      }

      const summaries = await Promise.all(runtimes.map((runtime, index) => withInstanceNetworkSlot(async () => {
        try {
          const resumeFromMs = resumePoints[index];
          return await syncHistory(
            options.showOverlay ?? true,
            runtime,
            freshBulkImport && resumeFromMs === null,
            resumeFromMs,
          );
        } catch (error) {
          const failure = error instanceof Error ? error : new Error(String(error));
          runtime.client.updateStatus(false, failure);
          Object.assign(runtime.status, {
            isSyncing: true,
            progress: 0,
            message: `${runtime.instanceName} sync failed: ${failure.message}`,
            completedAt: null,
            state: 'failed',
            errors: [failure.message],
          });
          console.error(`[${runtime.instanceName}] Historical sync failed: ${failure.message}`);
          return {
            historicalAlerts: 0,
            historicalDecisions: 0,
            historicalErrors: [failure.message],
            errors: [failure.message],
            state: 'failed' as const,
            cachedAlerts: database.countAlerts(runtime.instanceId),
            cachedDecisions: database.countDecisions(runtime.instanceId),
            changed: false,
            syncedThrough: new Date().toISOString(),
            committedThrough: null,
          };
        }
      })));

      for (const runtime of runtimes) {
        if (runtime.status.state === 'failed') continue;
        runtime.status.progress = 96;
        runtime.status.message = t('components.syncOverlay.statusFinalizingDecisions');
      }
      if (deferredIndexes) {
        await syncWorker.rebuildSearchIndexes();
        indexesRebuilt = true;
      }
      await syncWorker.refreshDecisionDuplicateFlags(new Date().toISOString(), { initialSync: true });

      const anyUsable = summaries.some((summary) => summary.state !== 'failed');
      cache.isInitialized = anyUsable || (retryingSubset && initializedBefore);
      // An instance that was left out can still wait for a retry of its own.
      cache.isComplete = summaries.every((summary) => summary.state === 'complete')
        && config.instances.every(({ id }) => !requestedInstanceIds || requestedInstanceIds.has(id) || syncWatermarkEligible.has(id));
      const successfulThrough = summaries
        .filter((summary) => summary.state !== 'failed')
        .map((summary) => summary.syncedThrough);
      if (retryingSubset) {
        for (const instance of config.instances) {
          if (requestedInstanceIds?.has(instance.id)) continue;
          const lastUpdate = instanceLastUpdates.get(instance.id);
          if (lastUpdate) successfulThrough.push(lastUpdate);
        }
      }
      successfulThrough.sort();
      cache.lastUpdate = successfulThrough[0] || null;
      for (let index = 0; index < runtimes.length; index += 1) {
        const runtime = runtimes[index];
        const summary = summaries[index];
        if (summary.state !== 'failed') instanceLastUpdates.set(runtime.instanceId, summary.syncedThrough);
        instanceCoverage.set(runtime.instanceId, historyCoverage(instanceCoverage.get(runtime.instanceId), summary));
        runtime.client.updateStatus(summary.state === 'complete', summary.errors[0] ? { message: summary.errors[0] } : null);
        if (summary.state !== 'failed') {
          runtime.status.progress = 99;
          runtime.status.message = t('components.syncOverlay.statusPreparingDashboard');
        }
      }
      if (cache.isInitialized) {
        try {
          // Multi-instance initialization has always invalidated the combined
          // dashboard after rebuilding shared indexes, even when LAPI rows did
          // not change. Keep that boundary while warming the active response.
          const prepared = await prepareDashboardStatsAfterRefresh(
            true,
            undefined,
            { force: true },
          );
          if (!prepared) {
            await getDashboardStatsIndex('all', true);
          }
        } catch (error: any) {
          console.error('Failed to prepare Combined dashboard data before completing initial sync:', error.message);
        }
      }

      const completedAt = new Date().toISOString();
      const allErrors: string[] = [];
      for (let index = 0; index < runtimes.length; index += 1) {
        const runtime = runtimes[index];
        const summary = summaries[index];
        const errors = summary.errors.map((error: string) => `${runtime.instanceName}: ${error}`);
        allErrors.push(...errors);
        Object.assign(runtime.status, {
          isSyncing: false,
          progress: summary.state === 'failed' ? 0 : 100,
          message: summary.state === 'complete'
            ? t('server.sync.complete', { alerts: summary.cachedAlerts, decisions: summary.cachedDecisions })
            : summary.state === 'partial'
              ? t('server.sync.partial', {
                  alerts: summary.cachedAlerts,
                  decisions: summary.cachedDecisions,
                  failures: summary.errors.length,
                })
              : t('server.sync.failed', { reason: summary.errors[0] || t('server.sync.failedNoWindows') }),
          completedAt,
          state: summary.state,
          errors: summary.errors,
        });
        historicalInstanceSyncPending.delete(runtime.instanceId);
      }
      for (let index = 0; index < runtimes.length; index += 1) {
        const summary = summaries[index];
        const { instanceId } = runtimes[index];
        if (summary.state === 'complete') {
          // Resumed instances keep their persisted reconcile state.
          if (resumePoints[index] === null) {
            await seedReconcileWindowState(Date.parse(summary.syncedThrough), runtimes[index]);
          }
          await saveSyncWatermark(instanceId, Date.parse(summary.syncedThrough));
          syncWatermarkEligible.add(instanceId);
        } else {
          syncWatermarkEligible.delete(instanceId);
        }
      }
      await runNotificationEvaluation('multi-instance cache initialization');
      dependencies.state.cacheRefreshCompletedAt = completedAt;
      publishCacheUpdate(completedAt, runtimes.map((runtime) => runtime.instanceId));

      // Equivalent to "every instance failed" for a full sync; a retried subset
      // that fails again leaves a cache that is still usable, so partial.
      const state = summaries.every((summary) => summary.state === 'complete')
        ? 'complete'
        : cache.isInitialized
          ? 'partial'
          : 'failed';
      const result: SyncHistorySummary = {
        historicalAlerts: summaries.reduce((total, summary) => total + summary.historicalAlerts, 0),
        historicalDecisions: summaries.reduce((total, summary) => total + summary.historicalDecisions, 0),
        historicalErrors: allErrors,
        errors: allErrors,
        state,
        cachedAlerts: database.countAlerts(),
        cachedDecisions: database.countDecisions(),
        changed: summaries.some((summary) => summary.changed),
        syncedThrough: cache.lastUpdate || completedAt,
        // The combined cache is only covered as far as its least covered instance.
        committedThrough: summaries.every((summary) => summary.committedThrough)
          ? summaries.map((summary) => summary.committedThrough!).sort()[0] ?? null
          : null,
      };
      console.log(`All instance histories finalized in ${formatElapsedTime(Date.now() - startedAt)}.`);
      return result;
    } catch (error: any) {
      cache.isInitialized = retryingSubset && initializedBefore;
      cache.isComplete = false;
      const completedAt = new Date().toISOString();
      for (const runtime of runtimes) {
        const historyFailed = runtime.status.state === 'failed';
        Object.assign(runtime.status, {
          isSyncing: false,
          progress: historyFailed ? 0 : 100,
          completedAt,
          state: historyFailed ? 'failed' : 'partial',
          errors: [...(runtime.status.errors || []), error.message],
          message: `${runtime.instanceName} sync finalization failed: ${error.message}`,
        });
        runtime.client.updateStatus(false, error);
        historicalInstanceSyncPending.delete(runtime.instanceId);
      }
      for (const runtime of runtimes) syncWatermarkEligible.delete(runtime.instanceId);
      console.error('Failed to initialize multi-instance cache:', error.message);
      return null;
    } finally {
      if (deferredIndexes && !indexesRebuilt) {
        try {
          await syncWorker.rebuildSearchIndexes();
        } catch (error: any) {
          console.error('Failed to restore search indexes after multi-instance initialization:', error.message);
        }
      }
    }
  })().finally(() => { state.initializationPromise = null; });

  return state.initializationPromise;
}

function initializeCache(options: InitializeCacheOptions = {}): Promise<SyncHistorySummary | null> {
  return config.instances.length > 1
    ? initializeMultiInstanceCache(options)
    : initializeSingleInstanceCache(options);
}

interface RefreshOptions {
  /**
   * The caller expects data that a refresh already running may have missed: wait for that one and
   * run another. Pages are notified even without new data.
   */
  explicit?: boolean;
  /** Also refetch the whole current reconcile window, which finds alerts created after the cursor passed their start. */
  latestWindow?: boolean;
}

/**
 * Syncs the recent alerts and decisions of an instance. Every refresh of every instance goes through
 * here. Resolves to the error that stopped it, or null.
 */
async function syncInstanceDelta(instanceId: string, options: RefreshOptions = {}): Promise<string | null> {
  if (!options.explicit && instanceRefreshPromises.has(instanceId)) return instanceRefreshPromises.get(instanceId)!;
  // Checked again after every wait, because history can start to load meanwhile.
  while (true) {
    // Without any cached data yet, the caller waits for the first load below.
    if (cache.isInitialized && isHistoryLoading(instanceId)) {
      // Loading can take long, and may be past the data the caller expects.
      if (options.explicit) refreshAfterHistoryLoad(instanceId);
      return 'The history is being loaded';
    }
    if (instanceRefreshPromises.has(instanceId)) {
      await instanceRefreshPromises.get(instanceId);
      continue;
    }
    if (cache.isInitialized && cache.lastUpdate) break;
    console.log('Cache not initialized, performing full load...');
    let isReady: boolean;
    try {
      isReady = await ensureBootstrapReady('delta update full load');
    } catch (error: any) {
      // The caller may have added a decision already, and has to be able to tell that apart.
      handleBootstrapFailure('delta update full load', error);
      return error?.message || String(error);
    }
    if (!isReady || !cache.isInitialized || !cache.lastUpdate) return 'The cache could not be initialized';
    if (!options.explicit) return null;
  }
  const runtime = getInstanceSyncRuntime(instanceId);
  const promise = withInstanceNetworkSlot(() => runInstanceDelta(runtime, options))
    .finally(() => instanceRefreshPromises.delete(instanceId));
  instanceRefreshPromises.set(instanceId, promise);
  return promise;
}

/** Whether an instance's history is being loaded or replaced. Nothing else may write to it meanwhile. */
function isHistoryLoading(instanceId: string): boolean {
  const isLoading = refreshPauses > 0 || state.bootstrapPromise || state.initializationPromise;
  return Boolean(isLoading) && getRefreshBlocker(instanceId) !== null;
}

/** Refreshes an instance once its history is loaded, for a change the load may have missed. */
function refreshAfterHistoryLoad(instanceId: string): void {
  if (awaitingHistory.has(instanceId)) return;
  awaitingHistory.add(instanceId);
  (async () => {
    while (!state.stopped && isHistoryLoading(instanceId)) {
      await Promise.allSettled([historyReplacement, state.bootstrapPromise, state.initializationPromise]);
      await delay(0);
    }
    awaitingHistory.delete(instanceId);
    if (!state.stopped && !getRefreshBlocker(instanceId)) await refreshInstance(instanceId, { explicit: true });
  })().catch((error: unknown) => {
    awaitingHistory.delete(instanceId);
    console.error('Refresh after loading the history failed:', error);
  });
}

async function runInstanceDelta(runtime: InstanceSyncRuntime, options: RefreshOptions): Promise<string | null> {
  // A refresh that waited for its network slot can start after the shutdown.
  if (state.stopped) return 'The application is shutting down';
  const { instanceId, client } = runtime;
  const label = getInstanceLabel(runtime);
  let removed: CleanupResult = { alerts: 0, decisions: 0, succeeded: false };
  let removalPublished = false;
  try {
    // Retention cleanup commits its own batches before the delta transaction.
    // A slow cleanup can then neither roll back nor block the LAPI delta.
    if (seenCleanupRuns.get(instanceId) === undefined || seenCleanupRuns.get(instanceId) === cleanupRuns) {
      removed = await cleanupOldData();
    }
    seenCleanupRuns.set(instanceId, cleanupRuns);
    // Read before the login, which counts as a connection. LAPI can accept it and still not deliver alerts.
    const wasUnreachable = isUnreachable(instanceId) || !client.getStatus().isConnected;
    if (!client.hasToken() && !await client.login(`instance ${runtime.instanceName}`)) {
      throw new Error(client.getStatus().lastError || 'Authentication failed');
    }

    const startedAt = Date.now();
    const oldestStart = startedAt - runtime.lookbackMs;
    const previousUpdateMs = Date.parse(instanceLastUpdates.get(instanceId) ?? '');
    // Without a cursor, such as after a failed import, the retry of the history covers what is older.
    const cursorMs = Number.isFinite(previousUpdateMs)
      ? previousUpdateMs - 10_000
      : startedAt - Math.max(refreshScheduler.getSchedule(instanceId).activeMs, 60_000) - 60_000;
    const reconcilePlan = await planDueReconcileWindows(startedAt, runtime);
    const headWindow = reconcilePlan.windows.find((window) => window.head);
    const currentWindowStart = Math.floor(startedAt / runtime.reconcileWindowMs) * runtime.reconcileWindowMs;
    const start = Math.max(oldestStart, Math.min(
      cursorMs,
      headWindow?.start ?? cursorMs,
      options.latestWindow ? currentWindowStart : cursorMs,
    ));
    console.log(`${label}Fetching delta updates (${formatSyncWindow(start, startedAt, startedAt)})...`);
    // Nothing else can write to the database during the transaction below, so a LAPI that did not
    // answer last time has to answer before it starts.
    const windows: Array<{ startMs: number; endMs: number; prefetched?: PrefetchedAlertWindow }> = wasUnreachable
      ? (await loadAlertWindows(start, startedAt, runtime)).map((window) => ({ ...window, prefetched: window }))
      : [{ startMs: start, endMs: startedAt }];
    const reconcileStateBeforeRefresh = structuredClone(state.getReconcileWindowState(instanceId));
    const committedRefresh = await runConsistentDatabaseRefresh(async () => {
      const summaries: WindowSyncSummary[] = [];
      for (const { startMs, endMs, prefetched } of windows) {
        summaries.push(await syncAlertWindow(startMs, endMs, startedAt, undefined, runtime, false, { prefetched }));
      }
      const deltaSummary = summaries.reduce(combineWindowSummaries);
      if (deltaSummary.errors.length > 0) {
        throw deltaSummary.lastError || new Error(`Delta update incomplete: ${deltaSummary.errors.join('; ')}`);
      }
      // The expanded delta already authoritatively reconciled the moving
      // head, avoiding a second set of LAPI scope requests for that window.
      if (headWindow) recordReconcileWindowSuccess(headWindow, startedAt, instanceId);
      const excludedKeys = headWindow ? new Set([headWindow.key]) : new Set<string>();
      const reconcileSummary = await runPlannedReconcileWindows(reconcilePlan, startedAt, excludedKeys, runtime);
      await syncWorker.refreshDecisionDuplicateFlags(new Date().toISOString());
      // Persist through the worker before commit. A queued post-commit save
      // could wait on another refresh that needs our publication lock.
      await finishReconcilePlan(reconcilePlan, instanceId);
      if (options.latestWindow && !headWindow) {
        // The widened delta covered the whole current window, as the head reconcile would.
        state.getReconcileWindowState(instanceId).headLastSuccess = startedAt;
        await saveReconcileWindowState(state.getReconcileWindowState(instanceId), instanceId);
      }
      await advanceSyncWatermark(instanceId, startedAt);
      return { deltaSummary, reconcileSummary };
    }).catch((error: unknown) => {
      state.setReconcileWindowState(reconcileStateBeforeRefresh, instanceId);
      throw error;
    });

    let publishedRevision: string | null = null;
    const hasRemoved = removed.alerts > 0 || removed.decisions > 0;
    try {
      const { deltaSummary, reconcileSummary } = committedRefresh.result;
      const dataChanged = deltaSummary.changed || reconcileSummary.changed || hasRemoved;
      // Pushing an unchanged revision makes every open page refetch. With an
      // on-demand refresh interval each of those reads starts another delta,
      // so unchanged deltas only notify clients once time-dependent dashboard
      // statistics were actually rebuilt.
      const publishRevision = dataChanged || options.explicit === true;
      removalPublished = true;
      prepareDashboardStatsAfterRefreshInBackground(
        dataChanged,
        // The cleanup removes rows of every instance.
        hasRemoved ? undefined : instanceId,
        `${label}delta update`,
        publishRevision
          ? undefined
          : () => {
              if (state.cacheRefreshCompletedAt) publishCacheUpdate(state.cacheRefreshCompletedAt, [instanceId]);
            },
      );
      // Advance only through the exact authoritative delta end. Work performed
      // after this timestamp is intentionally picked up by the next overlap.
      const syncedThrough = new Date(startedAt).toISOString();
      cache.lastUpdate = syncedThrough;
      instanceLastUpdates.set(instanceId, syncedThrough);
      instanceCoverage.set(instanceId, syncedThrough);
      const reconcileError = reconcileSummary.lastError || (reconcileSummary.errors[0] ? new Error(reconcileSummary.errors[0]) : null);
      client.updateStatus(!reconcileError, reconcileError);
      failedRefreshes.delete(instanceId);
      recordRefreshResult(instanceId, null, reconcileError);
      const completedReconcileWindows = reconcileSummary.successfulWindows + (headWindow ? 1 : 0);
      console.log(
        `${label}Delta update complete: ${deltaSummary.alerts} alerts and ${deltaSummary.decisions} decisions synced; ${completedReconcileWindows} reconciliation window${completedReconcileWindows === 1 ? '' : 's'} completed`,
      );
      state.cacheRefreshCompletedAt = new Date().toISOString();
      if (publishRevision) publishedRevision = state.cacheRefreshCompletedAt;
    } finally {
      committedRefresh.releasePublishedRevision();
    }
    if (publishedRevision) {
      publishCacheUpdate(publishedRevision, hasRemoved ? config.instances.map((instance) => instance.id) : [instanceId]);
    }
    if (removed.succeeded) await maybeRunIncrementalVacuum();
    return null;
  } catch (error: any) {
    if (!removalPublished) publishCleanupChanges(removed);
    const message = error?.message || String(error);
    console.error(`${label}Failed to update cache delta:`, message);
    client.updateStatus(false, error);
    failedRefreshes.set(instanceId, Date.now());
    recordRefreshResult(instanceId, error || new Error(message));
    return message;
  }
}

/** Names the instance in log lines, when there are several. */
function getInstanceLabel(runtime: Pick<InstanceSyncRuntime, 'instanceName'>): string {
  return config.instances.length > 1 ? `[${runtime.instanceName}] ` : '';
}

/** Refreshes an instance completely: its alerts and decisions, its allowlists, and the notification rules. */
async function refreshInstance(instanceId: string, options: RefreshOptions = {}): Promise<string | null> {
  const error = await syncInstanceDelta(instanceId, options);
  if (error !== null && options.explicit) return error;
  if (state.stopped) return error;
  await syncAllowlists([instanceId]);
  // A failed refresh counts too: rules can report that the instance is unavailable. While the cache
  // is loaded anew it is incomplete, and the load ends with an evaluation of its own.
  if (!state.stopped && cache.isInitialized) await runNotificationEvaluation('cache update');
  return error;
}

/** Why a scheduled refresh of an instance has to wait, or null. */
function getRefreshBlocker(instanceId: string): string | null {
  if (historicalInstanceSyncPending.has(instanceId)) return 'until the instance history is synchronized';
  // The retry of another instance's history does not hold up the ones that have theirs.
  const isRecovering = Boolean(state.bootstrapPromise || state.initializationPromise);
  if (refreshPauses > 0 || (isRecovering && (config.instances.length === 1 || !cache.isInitialized))) {
    return 'until bootstrap recovery completes';
  }
  return cache.isInitialized ? null : 'because the cache is not initialized';
}

async function runScheduledRefresh(instanceId: string, isIdle: boolean): Promise<void> {
  const label = getInstanceLabel(getInstanceSyncRuntime(instanceId));
  const blocker = getRefreshBlocker(instanceId);
  if (blocker) {
    if (!state.bootstrapWaitLogged) {
      state.bootstrapWaitLogged = true;
      console.log(`Background refresh paused ${blocker}.`);
    }
    if (!cache.isInitialized && !state.bootstrapPromise && !state.initializationPromise) {
      scheduleBootstrapRetry('cache is not initialized');
    }
    return;
  }
  if (instanceRefreshPromises.has(instanceId)) {
    console.log(`${label}Background refresh skipped because another refresh is already in progress.`);
    return;
  }
  console.log(`${label}Background refresh triggered (${isIdle ? 'IDLE' : 'ACTIVE'})...`);
  try {
    await refreshInstance(instanceId);
  } catch (error) {
    console.error(`${label}Scheduler update failed:`, error);
  }
  const { isExtended, delayMs } = refreshScheduler.getSchedule(instanceId);
  if (isExtended && !state.stopped) console.log(`${label}Idle mode active. Next refresh in ${getIntervalName(delayMs)}.`);
}

/**
 * Runs an operation that replaces cached history, without anything else writing to it at the same
 * time: it waits for what is running, and holds back refreshes, imports and other replacements. The
 * operation loads the history with the function it receives.
 */
async function withRefreshesPaused<T>(
  operation: (loadHistory: (source: string) => Promise<boolean>) => Promise<T>,
): Promise<T> {
  refreshPauses += 1;
  const previous = historyReplacement;
  const run = (async () => {
    await previous;
    await Promise.allSettled([...instanceRefreshPromises.values(), state.bootstrapPromise, state.initializationPromise]);
    return operation(recoverBootstrap);
  })();
  const settled = run.then(() => undefined, () => undefined);
  historyReplacement = settled;
  try {
    return await run;
  } finally {
    refreshPauses -= 1;
    if (historyReplacement === settled) historyReplacement = null;
  }
}

async function refreshFullHistory(): Promise<void> {
  await withRefreshesPaused(async () => {
    const summary = await initializeCache({ showOverlay: true, forceFull: true });
    // What could not be loaded is retried like after a start.
    if (!cache.isComplete) scheduleBootstrapRetry('full refresh is incomplete', { allowInitialized: true });
    if (!summary || summary.state === 'failed') {
      throw new Error(summary?.errors[0] || 'Full historical refresh failed');
    }
  });
  // Not while refreshes are paused: these wait for readers, and a reader without a cache waits for the pause to end.
  const removed = await cleanupOldData();
  publishCleanupChanges(removed);
  if (removed.succeeded) await maybeRunIncrementalVacuum();
  await syncAllowlists(config.instances.map((instance) => instance.id));
}

async function cleanupOldData(): Promise<CleanupResult> {
  const startedAt = Date.now();
  cleanupRuns += 1;
  // Rows of instances that are no longer configured are kept for the global lookback.
  const cutoff = new Date(startedAt - config.lookbackMs).toISOString();
  const ownCutoffs = Object.fromEntries(config.instances
    .map(({ id }) => [id, new Date(startedAt - getInstanceLookback(config, id).ms).toISOString()] as const)
    .filter(([, own]) => own !== cutoff));
  let alerts = 0;
  let decisions = 0;
  try {
    while (true) {
      // Each batch is its own committed transaction, so progress survives a
      // later timeout and a large backlog is worked off across refreshes.
      const batchSize = retentionCleanupBatchSize;
      let batchMs = 0;
      const batch = await runConsistentDatabaseRefresh<{ alerts: number; decisions: number }>(
        async () => {
          // Time only the deletion, not queueing or waiting for readers.
          const batchStartedAt = Date.now();
          const removed = await syncWorker.cleanupOldData(cutoff, batchSize, ownCutoffs);
          batchMs = Date.now() - batchStartedAt;
          return removed;
        },
        { requiresPublication: (removed) => removed.alerts > 0 || removed.decisions > 0 },
      );
      try {
        alerts += batch.result.alerts;
        decisions += batch.result.decisions;
        // Drop cached counts and analytics before readers can see the deleted
        // rows. Warming and client notification wait for the refresh publish.
        if (batch.result.alerts > 0 || batch.result.decisions > 0) {
          invalidateDashboardStatsCache(undefined, { preserveStale: true });
        }
      } finally {
        batch.releasePublishedRevision();
      }
      const fullBatch = batch.result.alerts >= batchSize || batch.result.decisions >= batchSize;
      if (batchMs > RETENTION_CLEANUP_TARGET_BATCH_MS) {
        retentionCleanupBatchSize = Math.max(RETENTION_CLEANUP_MIN_BATCH_SIZE, Math.floor(batchSize / 2));
      } else if (fullBatch && batchMs < RETENTION_CLEANUP_TARGET_BATCH_MS / 2) {
        retentionCleanupBatchSize = Math.min(RETENTION_CLEANUP_MAX_BATCH_SIZE, batchSize * 2);
      }
      if (!fullBatch) {
        console.log(`Cleanup: Removed ${alerts} old alerts, ${decisions} old decisions`);
        break;
      }
      if (state.stopped || Date.now() - startedAt >= RETENTION_CLEANUP_TIME_BUDGET_MS) {
        console.log(`Cleanup: Removed ${alerts} old alerts, ${decisions} old decisions; remaining old data is removed on the next refresh`);
        break;
      }
    }
    return { alerts, decisions, succeeded: true };
  } catch (error: any) {
    // A failed batch has no usable duration for adaptation. Retry at the
    // minimum next refresh instead of repeatedly timing out at the same size.
    retentionCleanupBatchSize = RETENTION_CLEANUP_MIN_BATCH_SIZE;
    console.error('Cleanup failed:', error.message);
    return { alerts, decisions, succeeded: false };
  }
}

// Committed cleanup batches must still invalidate cached dashboard data when
// the refresh that would normally publish them fails.
function publishCleanupChanges(removed: CleanupResult): void {
  if (removed.alerts === 0 && removed.decisions === 0) return;
  prepareDashboardStatsAfterRefreshInBackground(true, undefined, 'retention cleanup');
  state.cacheRefreshCompletedAt = new Date().toISOString();
  // Cleanup removes old rows of every instance.
  publishCacheUpdate(state.cacheRefreshCompletedAt, config.instances.map((instance) => instance.id));
}

async function maybeRunIncrementalVacuum(): Promise<void> {
  if (!config.sqliteIncrementalVacuumEnabled || typeof syncWorker.runIncrementalVacuum !== 'function') return;
  const now = Date.now();
  if (now - state.lastRequestTime <= config.idleThresholdMs) return;
  try {
    const result = await syncWorker.runIncrementalVacuum({
      now,
      minFreeRatio: SQLITE_INCREMENTAL_VACUUM_MIN_RATIO,
      minFreeBytes: SQLITE_INCREMENTAL_VACUUM_MIN_BYTES,
      maxPages: SQLITE_INCREMENTAL_VACUUM_MAX_PAGES,
      cooldownMs: SQLITE_INCREMENTAL_VACUUM_COOLDOWN_MS,
    });
    if (result.performed) {
      const reclaimed = Math.max(0, result.before.reclaimableBytes - result.after.reclaimableBytes);
      console.log(`SQLite incremental vacuum completed (${reclaimed} bytes reclaimed).`);
    }
  } catch (error) {
    console.warn(
      'SQLite incremental vacuum failed; it will be retried after a future cleanup:',
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function runConsistentDatabaseRefresh<T>(
  operation: () => Promise<T>,
  options: { requiresPublication?: (result: T) => boolean } = {},
): Promise<{ result: T; releasePublishedRevision: () => void }> {
  let releasePublishedRevision: (() => void) | null = null;
  let operationResult: T;
  try {
    const result = syncWorker.runTransaction
      ? await syncWorker.runTransaction(async () => (operationResult = await operation()), {
          beforeCommit: async () => {
            // Commits that change nothing visible need not wait for readers.
            if (options.requiresPublication?.(operationResult) === false) return;
            releasePublishedRevision = await acquirePublishedRevisionWrite();
          },
        })
      : await (async () => {
          releasePublishedRevision = await acquirePublishedRevisionWrite();
          return operation();
        })();
    let released = false;
    return {
      result,
      releasePublishedRevision: () => {
        if (released) return;
        released = true;
        releasePublishedRevision?.();
      },
    };
  } catch (error) {
    (releasePublishedRevision as (() => void) | null)?.();
    throw error;
  }
}

function clearBootstrapRetryTimeout(): void {
  if (state.bootstrapRetryTimeout) {
    clearTimeout(state.bootstrapRetryTimeout);
    state.bootstrapRetryTimeout = null;
  }
}

function finalizeBootstrapRecovery(): void {
  if (state.stopped) return;
  clearBootstrapRetryTimeout();
  state.bootstrapWaitLogged = false;
  if (!refreshScheduler.isRunning()) startRefreshScheduler();
}

function getBootstrapRetryDelayMs(baseMs: number, attempt: number, jitter: number): number {
  const maxMs = Math.max(baseMs, BOOTSTRAP_RETRY_MAX_DELAY_MS);
  const backoffMs = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  const delayMs = backoffMs * (1 - BOOTSTRAP_RETRY_JITTER_RATIO * jitter);
  // Whole seconds keep the log readable; sub-second delays are left as set.
  return backoffMs >= 1_000 ? Math.max(1_000, Math.round(delayMs / 1_000) * 1_000) : Math.round(delayMs);
}

function hasAuthenticatedInstance(): boolean {
  return config.instances.some((instance) => lapiClients.get(instance.id)!.hasAuthConfig());
}

/** The instances whose history is not loaded completely. While nothing is cached yet, that is all of them. */
function getInstancesToRecover(): RuntimeConfig['instances'] {
  const incomplete = config.instances.filter((instance) => !syncWatermarkEligible.has(instance.id));
  return cache.isInitialized && incomplete.length > 0 ? incomplete : config.instances;
}

/**
 * Plans the next attempt for every instance that still needs one, each with its own delay and
 * backoff. An attempt that is planned already stays as it is.
 */
function scheduleBootstrapRetry(reason = 'retry requested', options: { allowInitialized?: boolean } = {}): void {
  if (
    state.stopped ||
    !hasAuthenticatedInstance() ||
    (!options.allowInitialized && cache.isInitialized) ||
    state.bootstrapRetryTimeout
  ) {
    return;
  }

  // One jitter for all, so that instances with the same delay are retried together.
  const jitter = Math.random();
  const now = Date.now();
  const dueTimes: number[] = [];
  for (const { id, sync } of getInstancesToRecover()) {
    if (!(sync.bootstrapRetryEnabled ?? config.bootstrapRetryEnabled)) continue;
    if (!lapiClients.get(id)!.hasAuthConfig()) continue;
    let dueAt = bootstrapRetryDueAt.get(id);
    if (dueAt === undefined) {
      const attempts = bootstrapRetryAttempts.get(id) ?? 0;
      dueAt = now + getBootstrapRetryDelayMs(sync.bootstrapRetryDelayMs ?? config.bootstrapRetryDelayMs, attempts, jitter);
      bootstrapRetryAttempts.set(id, attempts + 1);
      bootstrapRetryDueAt.set(id, dueAt);
    }
    dueTimes.push(dueAt);
  }
  if (dueTimes.length === 0) return;

  const nextDueAt = Math.min(...dueTimes);
  const delayMs = Math.max(0, nextDueAt - now);
  console.log(`Next bootstrap attempt scheduled in ${getIntervalName(delayMs)}: ${reason}.`);
  state.bootstrapRetryTimeout = setTimeout(() => {
    state.bootstrapRetryTimeout = null;
    const dueInstanceIds = [...bootstrapRetryDueAt].filter(([, dueAt]) => dueAt <= nextDueAt).map(([id]) => id);
    recoverBootstrapInBackground('bootstrap retry', dueInstanceIds);
  }, delayMs);
}

/** Forgets the failed attempts of the instances whose history is complete. */
function resetBootstrapRetries(): void {
  for (const { id } of config.instances) {
    if (!cache.isComplete && !syncWatermarkEligible.has(id)) continue;
    bootstrapRetryAttempts.delete(id);
    bootstrapRetryDueAt.delete(id);
  }
}

/** Starts a recovery that nobody waits for: a failure must not end the process, nor the attempts. */
function recoverBootstrapInBackground(source: string, retryInstanceIds?: string[]): void {
  ensureBootstrapReady(source, retryInstanceIds).catch((error: unknown) => handleBootstrapFailure(source, error));
}

function handleBootstrapFailure(source: string, error: unknown): void {
  if (state.stopped) return;
  console.error(`Bootstrap recovery failed (${source}):`, error);
  // No history is being loaded any more. Instances left pending would pause every later refresh.
  historicalInstanceSyncPending.clear();
  scheduleBootstrapRetry(`unexpected error during ${source}`, { allowInitialized: true });
}

async function prepareReadCache(source: string): Promise<void> {
  if (cache.isInitialized) {
    return;
  }

  if (state.bootstrapPromise && isBackgroundBootstrapSource(state.bootstrapSource)) {
    return;
  }

  await ensureBootstrapReady(source);
}

// How long on-demand refreshes leave an instance alone after its LAPI did not answer.
const UNREACHABLE_ON_DEMAND_RETRY_MS = 60_000;

/** Refreshes the instances that have no schedule, for a read that needs current data. */
async function prepareOnDemandRefresh(context: HonoContext): Promise<void> {
  if (context.get(onDemandRefreshPreparedContextKey) || isBackgroundRead(context)) return;
  context.set(onDemandRefreshPreparedContextKey, true);
  const unscheduled = config.instances.filter(({ id }) => refreshScheduler.getSchedule(id).activeMs === 0);
  if (unscheduled.length === 0) return;
  if (!cache.isInitialized) {
    await ensureBootstrapReady('on-demand refresh');
    return;
  }
  // With several instances, a LAPI that does not answer must not hold up every read. It is tried
  // again in the background, and only now and then.
  const mayWait = (id: string) => config.instances.length === 1 || !isUnreachable(id);
  await Promise.all(unscheduled
    .filter(({ id }) => mayWait(id) && !instanceRefreshPromises.has(id) && !getRefreshBlocker(id))
    .map(({ id }) => refreshInstance(id)));
  retryUnreachableInBackground(unscheduled.map(({ id }) => id).filter((id) => !mayWait(id)));
}

/** Whether the last contact with an instance's LAPI failed. */
function isUnreachable(instanceId: string): boolean {
  const { isConnected, lastCheck } = lapiClients.get(instanceId)!.getStatus();
  return failedRefreshes.has(instanceId) || (!isConnected && Boolean(lastCheck));
}

/** One after the other, because every running refresh takes one of the few network slots. */
function retryUnreachableInBackground(instanceIds: string[]): void {
  const dueIds = instanceIds.filter((id) => {
    const lastAttempt = failedRefreshes.get(id) ?? Date.parse(lapiClients.get(id)!.getStatus().lastCheck ?? '');
    return !(Date.now() - lastAttempt < UNREACHABLE_ON_DEMAND_RETRY_MS);
  });
  if (isRetryingUnreachable || dueIds.length === 0) return;
  isRetryingUnreachable = true;
  (async () => {
    for (const id of dueIds) {
      if (!state.stopped && !getRefreshBlocker(id)) await refreshInstance(id);
    }
  })()
    .catch((error: unknown) => console.error('On-demand refresh failed:', error))
    .finally(() => { isRetryingUnreachable = false; });
}

function isBackgroundBootstrapSource(source: string | null): boolean {
  return source === 'startup' || source === 'bootstrap retry';
}

/**
 * Resolves to true as soon as one instance is signed in, and to false once all
 * have failed. The historical sync signs in to the others itself, so a LAPI that
 * is unreachable or slow to answer does not hold back the rest.
 */
async function loginToAnyInstance(source: string): Promise<boolean> {
  const logins = config.instances.map(async (instance) => {
    const label = config.instances.length > 1 ? `, ${instance.name}` : '';
    if (!await lapiClients.get(instance.id)!.login(`bootstrap: ${source}${label}`)) {
      throw new Error(`Authentication failed for ${instance.name}`);
    }
    return true;
  });
  return Promise.any(logins).catch(() => false);
}

/**
 * Loads the history if there is none yet. A background retry passes the instances that are due;
 * once some history is cached, only those are loaded again and the others are kept current by the
 * regular refresh.
 */
async function ensureBootstrapReady(source = 'bootstrap', retryInstanceIds?: string[]): Promise<boolean> {
  while (historyReplacement) await historyReplacement;
  return recoverBootstrap(source, retryInstanceIds);
}

async function recoverBootstrap(source: string, retryInstanceIds?: string[]): Promise<boolean> {
  if (state.stopped || !hasAuthenticatedInstance()) {
    return false;
  }

  if (cache.isInitialized && (cache.isComplete || !retryInstanceIds)) {
    // Clears a planned retry, so it has to come before planning the next one.
    finalizeBootstrapRecovery();
    resetBootstrapRetries();
    if (!cache.isComplete) {
      scheduleBootstrapRetry(`cache is partially initialized during ${source}`, { allowInitialized: true });
    }
    return true;
  }

  if (state.bootstrapPromise) {
    console.log(`Bootstrap recovery already in progress; joining it (${source})...`);
    return state.bootstrapPromise;
  }

  // A manually or request-triggered recovery supersedes any older retry that
  // was scheduled while the cache was unavailable.
  clearBootstrapRetryTimeout();
  const incompleteIds = getInstancesToRecover().map((instance) => instance.id);
  const dueIds = cache.isInitialized ? incompleteIds.filter((id) => retryInstanceIds?.includes(id)) : [];
  const instanceIds = dueIds.length > 0 ? dueIds : incompleteIds;
  for (const id of instanceIds) bootstrapRetryDueAt.delete(id);
  state.bootstrapSource = source;
  state.bootstrapPromise = (async () => {
    console.log(`Starting bootstrap recovery (${source})...`);
    if (!config.instances.some((instance) => lapiClients.get(instance.id)!.hasToken())) {
      const loginSuccess = await loginToAnyInstance(source);
      if (state.stopped) return false;
      if (!loginSuccess) {
        // Some instances can be cached already while the others still wait for their retry.
        scheduleBootstrapRetry(`authentication failed during ${source}`, { allowInitialized: true });
        return false;
      }
    }

    // Pending deletions are durable tombstones. Process their current phase
    // before history sync so a restart cannot reintroduce a user-deleted
    // alert while its delayed LAPI deletion is still outstanding.
    await processPendingAlertDeletions(`before historical sync: ${source}`);
    if (state.stopped) return false;

    // A refresh that is still running could remove what the history sync stores. Once these ended,
    // no other can start before the history sync has marked its instances as pending.
    while (instanceIds.some((id) => instanceRefreshPromises.has(id))) {
      await Promise.allSettled(instanceIds.map((id) => instanceRefreshPromises.get(id)));
    }
    if (state.stopped) return false;

    const syncSummary = await initializeCache(instanceIds.length < config.instances.length ? { instanceIds } : {});
    resetBootstrapRetries();
    if (syncSummary?.state === 'complete' && cache.isComplete) {
      finalizeBootstrapRecovery();
      console.log(`Bootstrap recovery completed successfully (${source}).`);
      return true;
    }

    // A retry of some instances can fail while the others keep the cache
    // usable; keep retrying those in the background.
    if (syncSummary?.state === 'partial' || (cache.isInitialized && !cache.isComplete)) {
      finalizeBootstrapRecovery();
      console.warn(`Bootstrap recovery completed partially (${source}); retrying incomplete windows in the background.`);
      scheduleBootstrapRetry(`partial cache initialization during ${source}`, { allowInitialized: true });
      return true;
    }

    console.error(`Bootstrap recovery could not initialize the cache (${source}).`);
    scheduleBootstrapRetry(`cache initialization failed during ${source}`);
    return false;
  })();

  try {
    return await state.bootstrapPromise;
  } finally {
    state.bootstrapPromise = null;
    state.bootstrapSource = null;
  }
}

function startRefreshScheduler(): void {
  for (const instance of config.instances) {
    const { activeMs, idleMs } = refreshScheduler.getSchedule(instance.id);
    const label = getInstanceLabel(getInstanceSyncRuntime(instance.id));
    console.log(activeMs > 0
      ? `${label}Starting smart scheduler (active: ${getIntervalName(activeMs)}, idle: ${getIntervalName(idleMs)})...`
      : `${label}Manual refresh mode - cache will update on each request`);
  }
  refreshScheduler.start();
}

/** Applies an interval changed in the UI. */
function applyRefreshInterval(): void {
  if (state.stopped) return;
  if (refreshScheduler.isRunning()) refreshScheduler.applyGlobalInterval();
  else startRefreshScheduler();
}

/** Stops the refreshes for good, together with a pending retry of the history. */
function stopRefreshScheduler(): void {
  if (refreshScheduler.isRunning() || state.bootstrapRetryTimeout) console.log('Stopping refresh scheduler...');
  refreshScheduler.stop();
  clearBootstrapRetryTimeout();
}

async function sendMachineHeartbeat(runtime: InstanceHeartbeatRuntime): Promise<void> {
  if (runtime.promise) {
    return runtime.promise;
  }

  runtime.promise = Promise.resolve().then(async () => {
    try {
      await runtime.client.heartbeat();
      await runtime.client.sendUsageMetrics();
      if (runtime.failureLogged) {
        console.log(`${runtime.label}CrowdSec machine heartbeat restored.`);
      }
      runtime.failureLogged = false;
    } catch (error: any) {
      const message = describeConnectionError(error) || 'Unknown error';
      if (!runtime.failureLogged) {
        console.warn(`${runtime.label}CrowdSec machine heartbeat or metrics update failed: ${message}`);
      }
      runtime.failureLogged = true;
    } finally {
      runtime.promise = null;
    }
  });

  return runtime.promise;
}

async function runHeartbeatLoop(runtime: InstanceHeartbeatRuntime, intervalMs: number, generation: number): Promise<void> {
  if (generation !== heartbeatGeneration) return;
  runtime.timeout = null;

  await sendMachineHeartbeat(runtime);

  // An in-flight request may finish after stop or restart. Only the current
  // scheduler owns the next timer, and each instance waits for its own request.
  if (generation !== heartbeatGeneration) return;

  runtime.timeout = setTimeout(() => {
    void runHeartbeatLoop(runtime, intervalMs, generation);
  }, intervalMs);
}

function startHeartbeatScheduler(): void {
  stopHeartbeatScheduler(false);
  const generation = heartbeatGeneration;
  for (const instance of config.instances) {
    const client = lapiClients.get(instance.id)!;
    const intervalMs = instance.sync.heartbeatIntervalMs ?? config.heartbeatIntervalMs;
    const label = config.instances.length > 1 ? `[${instance.name}] ` : '';
    if (intervalMs <= 0) {
      console.log(`${label}CrowdSec machine heartbeat disabled.`);
      continue;
    }
    if (!client.hasAuthConfig()) continue;

    let runtime = instanceHeartbeats.get(instance.id);
    if (!runtime) {
      runtime = { client, label, timeout: null, promise: null, failureLogged: false };
      instanceHeartbeats.set(instance.id, runtime);
    }
    const heartbeatRuntime = runtime;
    console.log(`${label}Starting CrowdSec machine heartbeat (${getIntervalName(intervalMs)})...`);
    heartbeatRuntime.timeout = setTimeout(() => {
      void runHeartbeatLoop(heartbeatRuntime, intervalMs, generation);
    }, 0);
  }
}

function stopHeartbeatScheduler(logStop = true): void {
  heartbeatGeneration += 1;
  for (const runtime of instanceHeartbeats.values()) {
    if (logStop && (runtime.timeout || runtime.promise)) {
      console.log(`${runtime.label}Stopping CrowdSec machine heartbeat...`);
    }
    if (runtime.timeout) {
      clearTimeout(runtime.timeout);
      runtime.timeout = null;
    }
  }
}

async function activityTrackerMiddleware(context: HonoContext, next: HonoNext): Promise<void> {
  const pathname = new URL(context.req.url).pathname;
  if (healthPaths(config.basePath).includes(pathname) || isBackgroundRead(context)) {
    await next();
    return;
  }

  state.lastRequestTime = Date.now();
  if (refreshScheduler.wake()) console.log('System waking up from idle mode. Triggering immediate refresh...');

  await next();
}

async function ensureAuth(context: HonoContext, next: HonoNext): Promise<Response | void> {
  let authorized = false;
  const authResponse = await dashboardAuth.ensureAuth(context, async () => {
    authorized = true;
  });
  if (authResponse) return authResponse;
  if (!authorized) return undefined;

  // With several instances, an unreachable first LAPI must not block the API for
  // the others. Requests that need a LAPI sign in through that instance's client.
  if (config.instances.length === 1 && !lapiClient.hasToken()) {
    const success = await lapiClient.login('request authentication');
    if (!success) {
      return context.json({ error: 'Failed to authenticate with CrowdSec LAPI' }, 502);
    }

    if (!cache.isInitialized) {
      recoverBootstrapInBackground('post-auth recovery');
    }
  }

  await next();
}



  return {
    runNotificationEvaluation,
    withoutNotificationEvaluation,
    syncAlertWindow,
    planDueReconcileWindows,
    recordReconcileWindowSuccess,
    runPlannedReconcileWindows,
    isHistoryComplete,
    settleRefreshStatus,
    finishReconcilePlan,
    syncHistory,
    syncInstanceDelta,
    refreshInstance,
    refreshFullHistory,
    withRefreshesPaused,
    refreshScheduler,
    applyRefreshInterval,
    runConsistentDatabaseRefresh,
    prepareReadCache,
    prepareOnDemandRefresh,
    ensureBootstrapReady,
    handleBootstrapFailure,
    startRefreshScheduler,
    stopRefreshScheduler,
    startHeartbeatScheduler,
    stopHeartbeatScheduler,
    activityTrackerMiddleware,
    ensureAuth,
  };
}
