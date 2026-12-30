import type { Hono } from 'hono';
import { isIP } from 'node:net';
import { inspectDecisions } from './ip-inspector';
import type {
  AddDecisionRequest,
  AlertRecord,
  AllowlistedDecisionResponse,
  AllowlistMatch,
  BulkAddDecisionRequest,
  BulkAddDecisionResponse,
  BulkDeleteResult,
  BulkDeleteRequest,
  CleanupByIpRequest,
  ConfigResponse,
  IpInspection,
  ManualDecisionLookupRequest,
  ManualDecisionLookupResponse,
  CrowdsecMetricsResponse,
  CrowdsecMetricsSource,
  InstanceEntityRef,
  ManagedConfigSetting,
  ManagedSettingSource,
  StatsAlert,
  StatsDecision,
  UpdateManualDecisionScenariosRequest,
  UpdateManualDecisionDefaultDurationRequest,
  UpdateManualRefreshSettingRequest,
  UpdateIpInspectorSettingRequest,
  UpdateMetricsSidebarPreferenceRequest,
  UpdateAllowlistsSidebarPreferenceRequest,
  UpdateStatisticsSidebarPreferenceRequest,
  UpsertNotificationChannelRequest,
  UpsertNotificationRuleRequest,
} from '../../shared/contracts';
import { BULK_ADD_DECISIONS_MAX, DEFAULT_MANUAL_DECISION_SCENARIO, MANUAL_DECISION_LOOKUP_MAX, isValidDecisionScenario, isValidDefaultDecisionDuration } from '../../shared/contracts';
import type { AuditOutcome } from '../audit-log';
import { resolveManagedSettingSource, type RuntimeConfig } from '../config';
import type { CrowdsecDatabase } from '../database';
import type { LapiClient } from '../lapi';
import type { AllowlistService } from './allowlists';
import type { InstanceAccess } from './instance-access';
import type { DatabaseQueryWorker } from '../query-worker-client';
import type { PrometheusSample } from '../metrics';
import { createLookbackCondition, getInstanceLookback, getLongestLookback, getLookbackCutoffs } from './lookback';
import type { DashboardStatsFilters } from './types';

type HonoContext = any;
/** Live LAPI allowlist checks in flight at once during a bulk add. */
const BULK_ALLOWLIST_CHECK_CONCURRENCY = 8;
/** Origins of decisions that a person added: this Web UI and cscli use `cscli`. */
const MANUAL_DECISION_ORIGINS = ['cscli', 'cscli-import', 'console'];
type AnyError = Error & {
  code?: string;
  response?: { data?: unknown; status: number };
  request?: unknown;
  helpLink?: string;
  helpText?: string;
};

export interface ApiRouteState {
  refreshIntervalMs: number;
  manualRefreshEnabled: boolean;
  ipInspectorEnabled: boolean;
  metricsSidebarVisible: boolean;
  allowlistsSidebarVisible: boolean;
  statisticsSidebarVisible: boolean;
  manualDecisionScenarios: string[];
  manualDecisionDefaultDuration: string;
  cacheRefreshCompletedAt: string | null;
  cache: { isInitialized: boolean; isComplete: boolean; lastUpdate: string | null };
  initialHistorySyncs: Set<string>;
  instanceLastUpdates: Map<string, string | null>;
  instanceCoverage: Map<string, string | null>;
  syncWatermarkEligible: Set<string>;
  staleDashboardStatsResponseCache: Map<string, unknown>;
  lastDashboardStatsFilters: DashboardStatsFilters | null;
  lastDashboardStatsRequestedAt: number;
  historicalInstanceSyncPending: Set<string>;
  initializationPromise: Promise<unknown> | null;
  bootstrapPromise: Promise<unknown> | null;
}

export interface ApiRouteDependencies extends Record<string, any> {
  app: Hono;
  config: RuntimeConfig;
  database: CrowdsecDatabase;
  lapiClient: LapiClient;
  lapiClients: Map<string, LapiClient>;
  analyticsQueryWorker: DatabaseQueryWorker;
  allowlistService: AllowlistService;
  instanceAccess: InstanceAccess;
  state: ApiRouteState;
}

/**
 * Scenarios offered for manual decisions on an instance: the default, the instance's
 * configured list (or the global one), and the scenarios added in Settings for every instance.
 */
export function manualDecisionScenariosOf(config: RuntimeConfig, instance: RuntimeConfig['instances'][number], custom: string[]): string[] {
  return [...new Set([DEFAULT_MANUAL_DECISION_SCENARIO, ...(instance.manualDecisionScenarios ?? config.manualDecisionScenarios), ...custom])];
}

export function registerApiRoutes(dependencies: ApiRouteDependencies): void {
  const app = dependencies.app;
  const state = dependencies.state;
  const instanceAccess = dependencies.instanceAccess;
  const {
    acquirePublishedRevisionRead,
    ALERT_FACET_FIELDS,
    DECISION_FACET_FIELDS,
    analyticsQueryWorker,
    attackLocationResolver,
    aggregateHistoricalSyncStatus,
    aggregateLapiStatus,
    allowlistService,
    applySimulationModeToAlert,
    auditLog,
    buildDashboardStats,
    checkForUpdates,
    compileAlertSearch,
    compileDecisionSearch,
    config,
    createDeleteResult,
    createEmptyDashboardStatsResponse,
    createSqlWhere,
    dashboardAuth,
    database,
    deleteAlertFromLapi,
    deleteAlertsByIds,
    deleteAlertsByRefs,
    getBlockedAlertDeletions,
    deleteDecisionFromLapi,
    deleteDecisionsByIds,
    deleteEntriesByIpOnInstance,
    enrichAlertLocations,
    enrichAlertRecordLocations,
    enrichDecisionLocations,
    ensureAuth,
    ensureCanManageEnforcement,
    ensureCanDeleteDecision,
    ensureCanManageSettings,
    ensurePublishedRevisionRead,
    fetchCrowdsecMetrics,
    fetchCrowdsecMetricsSamples,
    alertLocationKey,
    getAlertCoordinatesByIds,
    getAlertKindsByIds,
    getAlertListFilters,
    getDashboardStatsFilters,
    getDecisionListFilters,
    getEffectiveRequestTimeZone,
    getFacetRequest,
    getInstanceSyncRuntime,
    getIntervalName,
    getLapiErrorMessage,
    getPageRequest,
    getStaleDashboardStatsResponseCacheKey,
    handleApiError,
    groupInstanceEntityRefs,
    hydrateAlertsBatch,
    hydrateAlertWithDecisions,
    invalidateDashboardStatsCache,
    instanceSyncStatuses,
    isDashboardStatsBuildInProgress,
    isPermissionError,
    isValidIpOrRange,
    lapiClient,
    lapiClients,
    lookbackHours,
    markDuplicateDecisions,
    normalizeAlertDetail,
    normalizeDeleteIds,
    normalizeLanguagePreference,
    normalizeNotificationIds,
    noteDashboardStatsRequest,
    notificationService,
    options,
    prepareOnDemandRefresh,
    prepareReadCache,
    parseRefreshInterval,
    primaryInstance,
    queryAlertFacet,
    queryDecisionFacet,
    queryPaginatedAlerts,
    queryAlertSessions,
    queryPaginatedDecisions,
    QueryWorkerTimeoutError,
    readUpdateCheckOverrides,
    resetReconcileWindowState,
    refreshFullHistory,
    withRefreshesPaused,
    refreshInstance,
    refreshScheduler,
    applyRefreshInterval,
    removeDeletedDecisionsFromCache,
    resolveOperationInstances,
    runConsistentDatabaseRefresh,
    runNotificationEvaluation,
    withoutNotificationEvaluation,
    saveLanguagePreference,
    saveManualDecisionScenarios,
    saveManualDecisionDefaultDuration,
    saveMetricsSidebarVisible,
    saveAllowlistsSidebarVisible,
    saveStatisticsSidebarVisible,
    saveIpInspectorEnabled,
    savePersistedConfig,
    syncStatus,
    syncInstanceDelta,
    syncWorker,
    writeState,
    summarizeCrowdsecMetrics,
    toDecisionListItem,
    toFailure,
    toPaginatedResponse,
    toSearchErrorResponse,
    toSlimAlert,
    validateInstanceEntityRefs,
    warmDashboardStatsCache,
    withAlertTargetSummary,
    withInstanceName,
    decisionFromRow,
  } = dependencies;

  /** What a user limited to some instances gets for one outside them: the same as for an unknown one. */
  const UNKNOWN_INSTANCE = { error: 'Unknown CrowdSec instance' };

  /**
   * The configured instances a request may read: all of them, or those of a user limited to some.
   * The cache can still hold rows of an instance removed from the configuration; they are never read.
   */
  function visibleInstanceIds(context: HonoContext): string[] {
    const scope = instanceAccess.scope(context);
    const ids = config.instances.map((instance) => instance.id);
    return scope ? ids.filter((id) => scope.includes(id)) : ids;
  }

  /** Limits a query to the configured instances the user may see. */
  function addInstanceScopeCondition(context: HonoContext, where: { add: (clause: string, ...params: unknown[]) => unknown }): void {
    const ids = visibleInstanceIds(context);
    if (ids.length === 0) where.add('0 = 1');
    else where.add(`instance_id IN (${ids.map(() => '?').join(', ')})`, ...ids);
  }

  /**
   * Which instances the unpaginated lists may return for a request: the requested instance, or with
   * `instance=all` or none every instance the user may see. Returns null when a limited user names an
   * instance outside their scope, which answers like an unknown one. An unlimited user naming an
   * unknown instance gets no rows, as from the paginated lists. Rows cached for an instance that was
   * removed from the configuration are never returned.
   */
  function legacyListInstanceFilter(context: HonoContext): ((instanceId: unknown) => boolean) | null {
    const scope = instanceAccess.scope(context);
    const visible = new Set(visibleInstanceIds(context));
    const requested = context.req.query('instance');
    if (requested && requested !== 'all') {
      if (scope && !scope.includes(requested)) return null;
      return (instanceId) => String(instanceId) === requested && visible.has(requested);
    }
    return (instanceId) => visible.has(String(instanceId));
  }

  // Audit lists stay bounded so a large bulk operation cannot produce an
  // unusable log line; the requested/deleted counters remain exact.
  const AUDIT_LIST_LIMIT = 100;

  function capAuditEntries<T>(entries: T[]): { entries: T[]; truncated: boolean } {
    return entries.length > AUDIT_LIST_LIMIT
      ? { entries: entries.slice(0, AUDIT_LIST_LIMIT), truncated: true }
      : { entries, truncated: false };
  }

  function auditTargetOutcome(outcomes: AuditOutcome[]): AuditOutcome {
    if (outcomes.length === 0) return 'success';
    if (outcomes.every((outcome) => outcome === 'success' || outcome === 'queued')) {
      return outcomes.includes('queued') ? 'queued' : 'success';
    }
    if (outcomes.every((outcome) => outcome === 'failure')) return 'failure';
    return 'partial';
  }

  // Deletions are requested by decision ID, so the banned value (IP or range)
  // is resolved from the local cache while the rows still exist. A ref without an
  // instance is the primary instance's, from a single-instance route.
  function resolveDecisionAuditTargets(refs: Array<{ id: string | number; instance_id?: string }>): Array<{ id: string; value?: string }> {
    const targets: Array<{ id: string; value?: string }> = [];
    for (const ref of refs) {
      const internalId = database.getDecisionInternalId(ref.instance_id ?? primaryInstance.id, ref.id);
      const value = internalId === null ? undefined : database.getDecisionById(internalId)?.value;
      targets.push({
        id: ref.instance_id ? `${ref.instance_id}:${ref.id}` : String(ref.id),
        ...(typeof value === 'string' && value ? { value } : {}),
      });
    }
    return targets;
  }

  function decisionAuditValues(targets: Array<{ value?: string }>): string[] {
    return Array.from(new Set(targets.flatMap((target) => target.value ? [target.value] : [])));
  }

app.get(`${config.basePath}/api/alerts`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  try {
    await prepareOnDemandRefresh(context);

    await prepareReadCache('alerts request');

    const pageRequest = getPageRequest(context);
    if (pageRequest) {
      const filters = instanceAccess.scopeFilters(context, getAlertListFilters(context, config.timeZone));
      if (!filters) return context.json(UNKNOWN_INSTANCE, 404);
      const compiledSearch = compileAlertSearch(filters.q, {
        machineEnabled: true,
        originEnabled: true,
      }, {
        timezoneOffsetMinutes: filters.timezoneOffsetMinutes,
        timeZone: filters.timeZone,
      });
      if (!compiledSearch.ok) {
        return context.json(toSearchErrorResponse(compiledSearch.error), 400);
      }
      return context.json(await queryPaginatedAlerts(
        pageRequest,
        filters,
        compiledSearch.ast,
        context.req.query('include_decisions') !== 'false',
      ));
    }

    const inInstanceScope = legacyListInstanceFilter(context);
    if (!inInstanceScope) return context.json(UNKNOWN_INSTANCE, 404);
    const cutoffs = getLookbackCutoffs(config, visibleInstanceIds(context), Date.now());
    const alertRows = database.getAlertRowsSince(new Date(cutoffs.oldest).toISOString());
    const alerts = hydrateAlertsBatch(cutoffs.isMixed
      ? alertRows.filter((row) => Date.parse(String(row.created_at)) >= cutoffs.of(row.instance_id))
      : alertRows)
      .map((alert: AlertRecord) => applySimulationModeToAlert(alert, config.simulationsEnabled))
      .filter((alert: AlertRecord | null): alert is AlertRecord => alert !== null)
      .filter((alert: AlertRecord) => inInstanceScope(alert.instance_id))
      .map((alert: AlertRecord) => toSlimAlert(alert))
      .sort((left: { created_at: string }, right: { created_at: string }) =>
        new Date(right.created_at).getTime() - new Date(left.created_at).getTime());

    return context.json(await enrichAlertLocations(alerts));
  } catch (error: any) {
    if (error instanceof QueryWorkerTimeoutError) {
      console.warn('Timed out serving alerts from database:', error.message);
      return context.json({ error: 'Alert query timed out' }, 504);
    }
    console.error('Error serving alerts from database:', error.message);
    return context.json({ error: 'Failed to retrieve alerts' }, 500);
  }
});

app.get(`${config.basePath}/api/alerts/facets`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  const request = getFacetRequest(context, ALERT_FACET_FIELDS);
  if ('error' in request) {
    return context.json({ error: request.error }, 400);
  }

  try {
    await prepareOnDemandRefresh(context);
    await prepareReadCache('alert facets request');

    const filters = instanceAccess.scopeFilters(context, getAlertListFilters(context, config.timeZone));
    if (!filters) return context.json(UNKNOWN_INSTANCE, 404);
    const compiledSearch = compileAlertSearch(filters.q, {
      machineEnabled: true,
      originEnabled: true,
    }, {
      timezoneOffsetMinutes: filters.timezoneOffsetMinutes,
      timeZone: filters.timeZone,
    });
    if (!compiledSearch.ok) {
      return context.json(toSearchErrorResponse(compiledSearch.error), 400);
    }

    return context.json(await queryAlertFacet(request, filters, compiledSearch.ast));
  } catch (error: any) {
    if (error instanceof QueryWorkerTimeoutError) {
      return context.json({ error: 'Facet query timed out' }, 504);
    }
    console.error('Error serving alert facets from database:', error.message);
    return context.json({ error: 'Failed to retrieve alert facets' }, 500);
  }
});

app.get(`${config.basePath}/api/alerts/sessions`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  try {
    await prepareOnDemandRefresh(context);
    await prepareReadCache('alert sessions request');

    const filters = instanceAccess.scopeFilters(context, getAlertListFilters(context, config.timeZone));
    if (!filters) return context.json(UNKNOWN_INSTANCE, 404);
    const compiledSearch = compileAlertSearch(filters.q, {
      machineEnabled: true,
      originEnabled: true,
    }, {
      timezoneOffsetMinutes: filters.timezoneOffsetMinutes,
      timeZone: filters.timeZone,
    });
    if (!compiledSearch.ok) {
      return context.json(toSearchErrorResponse(compiledSearch.error), 400);
    }

    return context.json(await queryAlertSessions(
      getPageRequest(context) ?? { page: 1, pageSize: 50 },
      filters,
      compiledSearch.ast,
    ));
  } catch (error: any) {
    if (error instanceof QueryWorkerTimeoutError) {
      console.warn('Timed out serving alert sessions from database:', error.message);
      return context.json({ error: 'Alert session query timed out' }, 504);
    }
    console.error('Error serving alert sessions from database:', error.message);
    return context.json({ error: 'Failed to retrieve alert sessions' }, 500);
  }
});

app.post(`${config.basePath}/api/alerts/bulk-delete`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageEnforcement(context);
  if (readOnlyResponse) return readOnlyResponse;

  const doRequest = async () => {
    const body = await context.req.json<BulkDeleteRequest>();
    if (Array.isArray(body.refs) && body.refs.length > 0) {
      const validated = validateInstanceEntityRefs(body.refs);
      if ('error' in validated) return context.json({ error: validated.error }, 400);
      const result = await deleteAlertsByRefs(validated);
      const failedIds = new Set(result.failed.map((failure: { id: string }) => failure.id));
      const alertIds = capAuditEntries(validated.map((ref: InstanceEntityRef) => `${ref.instance_id}:${ref.id}`));
      const targetResults = capAuditEntries(validated.map((ref: InstanceEntityRef) => {
        const id = `${ref.instance_id}:${ref.id}`;
        return { id, outcome: failedIds.has(id) ? 'failure' as const : 'queued' as const };
      }));
      auditLog.record(context, {
        action: 'alert.delete',
        alert_ids: alertIds.entries,
        target_results: targetResults.entries,
        ...(alertIds.truncated || targetResults.truncated ? { truncated: true } : {}),
        requested_alerts: result.requested_alerts,
        deleted_alerts: result.deleted_alerts,
        requested_decisions: result.requested_decisions,
        deleted_decisions: result.deleted_decisions,
        outcome: result.failed.length === 0 ? 'queued' : result.deleted_alerts > 0 ? 'partial' : 'failure',
      });
      if (result.deleted_decisions > 0) {
        void runNotificationEvaluation('bulk alert delete');
      }
      return context.json(result);
    }
    if (!Array.isArray(body.ids) || body.ids.length === 0) {
      return context.json({ error: 'At least one alert ID is required' }, 400);
    }
    if (config.instances.length > 1) {
      return context.json({ error: 'Structured instance refs are required when multiple CrowdSec instances are configured' }, 400);
    }
    const ids = normalizeDeleteIds(body.ids);
    if (ids.length !== body.ids.length) {
      return context.json({ error: 'Alert IDs must be numeric' }, 400);
    }

    const result = await deleteAlertsByIds(ids);
    const alertIds = capAuditEntries(ids);
    const targetResults = capAuditEntries(ids.map((id: string) => ({ id, outcome: 'queued' as const })));
    auditLog.record(context, {
      action: 'alert.delete',
      alert_ids: alertIds.entries,
      target_results: targetResults.entries,
      ...(alertIds.truncated || targetResults.truncated ? { truncated: true } : {}),
      requested_alerts: result.requested_alerts,
      requested_decisions: result.requested_decisions,
      deleted_alerts: result.deleted_alerts,
      deleted_decisions: result.deleted_decisions,
      outcome: 'queued',
    });
    if (result.deleted_decisions > 0) {
      void runNotificationEvaluation('bulk alert delete');
    }
    return context.json(result);
  };

  try {
    return await doRequest();
  } catch (error) {
    return handleApiError(error as AnyError, context, 'bulk deleting alerts', doRequest);
  }
});

app.get(`${config.basePath}/api/alerts/:id`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  if (config.instances.length > 1) return context.json({ error: 'instance_id is required when multiple CrowdSec instances are configured' }, 400);
  const alertId = String(context.req.param('id'));
  if (!/^\d+$/.test(alertId)) {
    return context.json({ error: 'Invalid alert ID' }, 400);
  }

  const doRequest = async () => {
    if (context.req.query('include_decisions') === 'false') {
      // Cached rows are looked up as the configured instance's: the cache can still hold rows
      // with the same upstream IDs from an instance that was removed from the configuration.
      const snapshot = database.getAlertDecisionSnapshot(alertId, primaryInstance.id);
      let alert = snapshot ? normalizeAlertDetail(JSON.parse(snapshot.raw_data), alertId) : null;
      if (!alert) {
        alert = normalizeAlertDetail(await lapiClient.getAlertById(alertId), alertId);
      }
      if (!alert) {
        return context.json({ error: 'Alert not found' }, 404);
      }
      const payload = applySimulationModeToAlert({ ...withAlertTargetSummary(alert), decisions: [] }, config.simulationsEnabled);
      return payload ? context.json(payload) : context.json({ error: 'Alert not found' }, 404);
    }

    const alertData = await lapiClient.getAlertById(alertId);
    const normalizedAlert = normalizeAlertDetail(alertData, alertId);
    if (!normalizedAlert) {
      return context.json({ error: 'Alert not found' }, 404);
    }

    const payload = applySimulationModeToAlert(hydrateAlertWithDecisions(withAlertTargetSummary(normalizedAlert), primaryInstance.id), config.simulationsEnabled);
    if (!payload) {
      return context.json({ error: 'Alert not found' }, 404);
    }
    return context.json(payload);
  };

  try {
    return await doRequest();
  } catch (error) {
    return handleApiError(error as AnyError, context, 'fetching alert details', doRequest);
  }
});

app.delete(`${config.basePath}/api/alerts/:id`, ensureAuth, async (context) => {
  if (config.instances.length > 1) return context.json({ error: 'instance_id is required when multiple CrowdSec instances are configured' }, 400);
  const readOnlyResponse = ensureCanManageEnforcement(context);
  if (readOnlyResponse) return readOnlyResponse;

  const alertId = String(context.req.param('id'));
  if (!/^\d+$/.test(alertId)) {
    return context.json({ error: 'Invalid alert ID' }, 400);
  }

  const doRequest = async () => {
    const result = await deleteAlertsByIds([alertId]);
    auditLog.record(context, {
      action: 'alert.delete',
      alert_ids: [alertId],
      target_results: [{ id: alertId, outcome: 'queued' }],
      requested_alerts: result.requested_alerts,
      requested_decisions: result.requested_decisions,
      deleted_alerts: result.deleted_alerts,
      deleted_decisions: result.deleted_decisions,
      outcome: 'queued',
    });
    if (result.deleted_decisions > 0) {
      void runNotificationEvaluation('alert decision delete');
    }
    return context.json(result);
  };

  try {
    return await doRequest();
  } catch (error) {
    return handleApiError(error as AnyError, context, 'deleting alert', doRequest);
  }
});

app.get(`${config.basePath}/api/decisions`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  try {
    await prepareOnDemandRefresh(context);

    await prepareReadCache('decisions request');

    const pageRequest = getPageRequest(context);
    const includeExpired = context.req.query('include_expired') === 'true';
    if (pageRequest) {
      const filters = instanceAccess.scopeFilters(context, getDecisionListFilters(context, config.timeZone));
      if (!filters) return context.json(UNKNOWN_INSTANCE, 404);
      const compiledSearch = compileDecisionSearch(filters.q, {
        machineEnabled: true,
        originEnabled: true,
      }, {
        timezoneOffsetMinutes: filters.timezoneOffsetMinutes,
        timeZone: filters.timeZone,
      });
      if (!compiledSearch.ok) {
        return context.json(toSearchErrorResponse(compiledSearch.error), 400);
      }
      return context.json(await queryPaginatedDecisions(pageRequest, filters, compiledSearch.ast, includeExpired));
    }

    const inInstanceScope = legacyListInstanceFilter(context);
    if (!inInstanceScope) return context.json(UNKNOWN_INSTANCE, 404);
    const now = new Date().toISOString();
    const cutoffs = getLookbackCutoffs(config, visibleInstanceIds(context), Date.now());
    const rows = (includeExpired
      ? database.getDecisionsSince(new Date(cutoffs.oldest).toISOString(), now).filter((row) => !cutoffs.isMixed
        || Date.parse(String(row.created_at)) >= cutoffs.of(row.instance_id)
        || String(row.stop_at) > now)
      : database.getActiveDecisions(now))
      .filter((row) => inInstanceScope(row.instance_id));

    // Alerts are looked up by internal ID: instances can reuse upstream alert IDs.
    const [coordinatesByInternalId, kindsByInternalId] = await Promise.all([
      getAlertCoordinatesByIds(rows.map((row) => row.internal_alert_id)),
      getAlertKindsByIds(rows.map((row) => row.internal_alert_id)),
    ]);

    const alertCoordinates = new Map<string, { latitude: number; longitude: number }>();
    let decisions = rows.map((row) => {
      const decision = decisionFromRow(row);
      const internalAlertId = row.internal_alert_id === undefined || row.internal_alert_id === null
        ? undefined
        : String(row.internal_alert_id);
      const kind = internalAlertId === undefined ? undefined : kindsByInternalId.get(internalAlertId);
      if (kind) decision.kind = kind;
      const coordinate = internalAlertId === undefined ? undefined : coordinatesByInternalId.get(internalAlertId);
      if (coordinate && row.alert_id !== undefined && row.alert_id !== null) {
        alertCoordinates.set(alertLocationKey(row.instance_id, row.alert_id), coordinate);
      }
      return toDecisionListItem(decision, includeExpired);
    });
    if (!config.simulationsEnabled) {
      decisions = decisions.filter((decision) => !decision.simulated);
    }
    decisions = markDuplicateDecisions(decisions);
    decisions.sort((left, right) => new Date(right.created_at).getTime() - new Date(left.created_at).getTime());
    decisions = await enrichDecisionLocations(decisions, alertCoordinates);

    return context.json(decisions);
  } catch (error: any) {
    if (error instanceof QueryWorkerTimeoutError) {
      console.warn('Timed out serving decisions from database:', error.message);
      return context.json({ error: 'Decision query timed out' }, 504);
    }
    console.error('Error serving decisions from database:', error.message);
    return context.json({ error: 'Failed to retrieve decisions' }, 500);
  }
});

app.get(`${config.basePath}/api/decisions/facets`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  const request = getFacetRequest(context, DECISION_FACET_FIELDS);
  if ('error' in request) {
    return context.json({ error: request.error }, 400);
  }

  try {
    await prepareOnDemandRefresh(context);
    await prepareReadCache('decision facets request');

    const filters = instanceAccess.scopeFilters(context, getDecisionListFilters(context, config.timeZone));
    if (!filters) return context.json(UNKNOWN_INSTANCE, 404);
    const compiledSearch = compileDecisionSearch(filters.q, {
      machineEnabled: true,
      originEnabled: true,
    }, {
      timezoneOffsetMinutes: filters.timezoneOffsetMinutes,
      timeZone: filters.timeZone,
    });
    if (!compiledSearch.ok) {
      return context.json(toSearchErrorResponse(compiledSearch.error), 400);
    }

    return context.json(await queryDecisionFacet(
      request,
      filters,
      compiledSearch.ast,
      context.req.query('include_expired') === 'true',
    ));
  } catch (error: any) {
    if (error instanceof QueryWorkerTimeoutError) {
      return context.json({ error: 'Facet query timed out' }, 504);
    }
    console.error('Error serving decision facets from database:', error.message);
    return context.json({ error: 'Failed to retrieve decision facets' }, 500);
  }
});

app.get(`${config.basePath}/api/instances/:instanceId/alerts/:id`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  const instanceId = String(context.req.param('instanceId'));
  const instance = config.instances.find((candidate) => candidate.id === instanceId);
  if (!instance || !instanceAccess.canAccess(context, instanceId)) return context.json(UNKNOWN_INSTANCE, 404);
  try {
    const alert = normalizeAlertDetail(await lapiClients.get(instanceId)!.getAlertById(context.req.param('id')), context.req.param('id'));
    return alert
      ? context.json(withInstanceName({ ...withAlertTargetSummary(alert), instance_id: instanceId }))
      : context.json({ error: 'Alert not found' }, 404);
  } catch (error: any) {
    return context.json({ error: error?.message || 'Failed to retrieve alert' }, error?.status === 404 ? 404 : 502);
  }
});

app.delete(`${config.basePath}/api/instances/:instanceId/alerts/:id`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageEnforcement(context);
  if (readOnlyResponse) return readOnlyResponse;
  const instanceId = String(context.req.param('instanceId'));
  const instance = config.instances.find((candidate) => candidate.id === instanceId);
  if (!instance || !instanceAccess.canAccess(context, instanceId)) return context.json(UNKNOWN_INSTANCE, 404);
  try {
    const alertId = String(context.req.param('id'));
    if (!/^\d+$/.test(alertId)) return context.json({ error: 'Invalid alert ID' }, 400);
    const result = await deleteAlertsByRefs([{ instance_id: instanceId, id: alertId }]);
    if (result.failed.length > 0) return context.json({ error: result.failed[0].error }, 502);
    auditLog.record(context, {
      action: 'alert.delete',
      alert_ids: [alertId],
      target_results: [{ id: `${instanceId}:${alertId}`, outcome: 'queued' }],
      instance: instance.name,
      instance_id: instance.id,
      outcome: 'queued',
    });
    if (result.deleted_decisions > 0) {
      void runNotificationEvaluation('alert decision delete');
    }
    return context.json(result);
  } catch (error: any) {
    return context.json({ error: error?.message || 'Failed to delete alert' }, 502);
  }
});

app.delete(`${config.basePath}/api/instances/:instanceId/decisions/:id`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanDeleteDecision(context);
  if (readOnlyResponse) return readOnlyResponse;
  const instanceId = String(context.req.param('instanceId'));
  const instance = config.instances.find((candidate) => candidate.id === instanceId);
  if (!instance || !instanceAccess.canAccess(context, instanceId)) return context.json(UNKNOWN_INSTANCE, 404);
  const decisionId = String(context.req.param('id'));
  if (!/^\d+$/.test(decisionId)) {
    return context.json({ error: 'Invalid decision ID' }, 400);
  }
  return deleteSingleDecision(context, decisionId, instance);
});

/**
 * Deletes one decision from LAPI and the local cache, for both delete routes. With an instance, the
 * decision ID is that instance's; without one it is the primary instance's in a single-instance
 * setup. A decision already gone from LAPI is still removed locally, a 401 signs in again and
 * retries, and LAPI errors such as 403 keep their status for the client's guidance.
 */
async function deleteSingleDecision(
  context: HonoContext,
  decisionId: string,
  instance?: RuntimeConfig['instances'][number],
): Promise<Response> {
  const auditInstance = instance ?? primaryInstance;
  const client = instance ? lapiClients.get(instance.id)! : undefined;
  const doRequest = async () => {
    const targets = resolveDecisionAuditTargets([instance ? { id: decisionId, instance_id: instance.id } : { id: decisionId }]);
    const values = decisionAuditValues(targets);
    const result = await deleteDecisionFromLapi(decisionId, client);
    console.log(`Removing decision ${decisionId} from local cache...`);
    try {
      // Behind a running sync this answers before the removal, which then finishes in the background.
      await removeDeletedDecisionsFromCache(
        () => database.deleteDecisionByInstanceId(auditInstance.id, decisionId),
        [auditInstance.id],
        () => void runNotificationEvaluation('decision delete'),
      );
    } catch (error) {
      auditLog.record(context, {
        action: 'decision.delete',
        decision_ids: [decisionId],
        target_results: targets.map((target) => ({ ...target, outcome: 'partial' })),
        ...(values.length > 0 ? { values } : {}),
        instance: auditInstance.name,
        instance_id: auditInstance.id,
        remote_deleted: true,
        local_cache_updated: false,
        outcome: 'partial',
      });
      throw error;
    }
    auditLog.record(context, {
      action: 'decision.delete',
      decision_ids: [decisionId],
      target_results: targets.map((target) => ({ ...target, outcome: 'success' })),
      ...(values.length > 0 ? { values } : {}),
      instance: auditInstance.name,
      instance_id: auditInstance.id,
      outcome: 'success',
    });
    return context.json((result as object) || { message: 'Deleted' });
  };

  try {
    return await doRequest();
  } catch (error) {
    return handleApiError(error as AnyError, context, 'deleting decision', doRequest, client);
  }
}

// Only shapes the Web UI's Add Decision form; POST /api/decisions accepts any valid scenario.
// Scenarios added in Settings apply to every instance on top of the configured list.
const manualDecisionScenarios = (instance: RuntimeConfig['instances'][number]): string[] => manualDecisionScenariosOf(config, instance, state.manualDecisionScenarios);
const configuredManualDecisionScenarios = (instances = config.instances): string[] => [
  ...new Set([
    ...config.manualDecisionScenarios,
    ...instances.flatMap((instance) => instance.manualDecisionScenarios ?? []),
  ]),
];
const MAX_CUSTOM_MANUAL_DECISION_SCENARIOS = 100;
const managedConfigSettings: Partial<Record<ManagedConfigSetting, ManagedSettingSource>> = {
  ...(config.metricsSidebarVisibleManaged
    ? { metrics_sidebar_visible: resolveManagedSettingSource(config.configEnvironmentOverrides, 'ui.metricsSidebarVisible') }
    : {}),
  ...(config.allowlistsSidebarVisibleManaged
    ? { allowlists_sidebar_visible: resolveManagedSettingSource(config.configEnvironmentOverrides, 'ui.allowlistsSidebarVisible') }
    : {}),
  ...(config.statisticsSidebarVisibleManaged
    ? { statistics_sidebar_visible: resolveManagedSettingSource(config.configEnvironmentOverrides, 'ui.statisticsSidebarVisible') }
    : {}),
  ...(config.refreshIntervalManaged
    ? { refresh_interval: resolveManagedSettingSource(config.configEnvironmentOverrides, 'crowdsec.sync.refreshInterval') }
    : {}),
  ...(config.manualRefreshEnabledManaged
    ? { manual_refresh_enabled: resolveManagedSettingSource(config.configEnvironmentOverrides, 'crowdsec.sync.manualRefreshEnabled') }
    : {}),
  ...(config.ipInspectorEnabledManaged
    ? { ip_inspector_enabled: resolveManagedSettingSource(config.configEnvironmentOverrides, 'ui.ipInspectorEnabled') }
    : {}),
  ...(config.manualDecisionDefaultDuration
    ? { manual_decision_default_duration: resolveManagedSettingSource(config.configEnvironmentOverrides, 'crowdsec.manualDecisions.defaultDuration') }
    : {}),
};
// Personal preferences belong to the signed-in user. Without dashboard authentication there
// are no users, so they stay instance-wide.
const preferenceUserId = (context: HonoContext): number | null => {
  if (!dashboardAuth.enabled) return null;
  const userId = dashboardAuth.getSession(context)?.userId;
  return userId && userId > 0 ? userId : null;
};
const SIDEBAR_PREFERENCE_KEYS = ['metrics_sidebar_visible', 'allowlists_sidebar_visible', 'statistics_sidebar_visible'] as const;
// The configuration locks a sidebar for everyone; otherwise a user's choice wins over the instance-wide value.
const resolveSidebarVisibility = (context: HonoContext) => {
  const userId = preferenceUserId(context);
  const preferences = userId ? database.getUserPreferences(userId) : {};
  const [metricsKey, allowlistsKey, statisticsKey] = SIDEBAR_PREFERENCE_KEYS;
  return {
    metrics_sidebar_visible: !config.metricsSidebarVisibleManaged && preferences[metricsKey] !== undefined
      ? preferences[metricsKey] === 'true'
      : state.metricsSidebarVisible,
    allowlists_sidebar_visible: !config.allowlistsSidebarVisibleManaged && preferences[allowlistsKey] !== undefined
      ? preferences[allowlistsKey] === 'true'
      : state.allowlistsSidebarVisible,
    statistics_sidebar_visible: !config.statisticsSidebarVisibleManaged && preferences[statisticsKey] !== undefined
      ? preferences[statisticsKey] === 'true'
      : state.statisticsSidebarVisible,
  };
};

const managedByConfigResponse = (context: HonoContext, setting: string) => context.json({
  error: `${setting} is managed by the application configuration`,
  code: 'MANAGED_BY_CONFIG',
}, 409);

const instanceSummary = (instance: RuntimeConfig['instances'][number]) => ({
  id: instance.id,
  name: instance.name,
  icon: instance.icon,
  lapi_status: lapiClients.get(instance.id)!.getStatus(),
  sync_status: { ...(instanceSyncStatuses.get(instance.id) || syncStatus) },
  lookback_hours: lookbackHours(getInstanceLookback(config, instance.id).period),
  prometheus: instance.prometheus.map((endpoint) => ({ id: endpoint.id, name: endpoint.name, icon: endpoint.icon })),
  sync_overrides: { ...instance.sync },
  manual_decision_scenarios: manualDecisionScenarios(instance),
});

app.get(`${config.basePath}/api/config`, ensureAuth, (context) => {
  // Users limited to some instances learn nothing about the others, not even that they exist.
  const limited = instanceAccess.scope(context) !== null;
  const instances: RuntimeConfig['instances'] = instanceAccess.allowed(context);
  const lookback = getLongestLookback(config, instances.map((instance) => instance.id));
  const hours = lookbackHours(lookback.period);
  const permissions = dashboardAuth.getPermissions(context);
  const payload: ConfigResponse = {
    statistics: dependencies.statistics.configuration(),
    lookback_period: lookback.period,
    lookback_hours: hours,
    lookback_days: Math.max(1, Math.round(hours / 24)),
    refresh_interval: state.refreshIntervalMs,
    manual_refresh_enabled: state.manualRefreshEnabled,
    managed_settings: managedConfigSettings,
    ip_inspector_enabled: state.ipInspectorEnabled,
    current_interval_name: getIntervalName(state.refreshIntervalMs),
    lapi_status: limited ? lapiClients.get(instances[0].id)!.getStatus() : lapiClient.getStatus(),
    instances: instances.map((instance) => ({
      ...instanceSummary(instance),
      ...(permissions.can_manage_enforcement ? { blocked_alert_deletions: getBlockedAlertDeletions(instance.id) } : {}),
    })),
    aggregate_lapi_status: limited ? aggregateLapiStatus(instances) : aggregateLapiStatus(),
    sync_status: limited ? aggregateHistoricalSyncStatus(instances) : aggregateHistoricalSyncStatus(),
    cache_last_update: state.cacheRefreshCompletedAt,
    next_refresh_at: refreshScheduler.getNextRefreshAt(instances.map((instance) => instance.id)),
    simulations_enabled: config.simulationsEnabled,
    machine_features_enabled: true,
    origin_features_enabled: true,
    time_zone: config.timeZone,
    time_format: config.timeFormat,
    date_format: config.dateFormat,
    metrics_enabled: instances.some((instance) => instance.prometheus.length > 0),
    sync_warning_visible: config.syncWarningVisible,
    ...resolveSidebarVisibility(context),
    manual_decision_scenario_settings: {
      configured: configuredManualDecisionScenarios(instances),
      custom: [...state.manualDecisionScenarios],
    },
    manual_decision_default_duration: state.manualDecisionDefaultDuration,
    ...(config.deploymentMode === 'load-test' ? { deployment_mode: config.deploymentMode } : {}),
    ...(config.loadTestProfile ? { load_test_profile: config.loadTestProfile } : {}),
    permissions,
  };

  return context.json(payload);
});

app.get(`${config.basePath}/api/instances`, ensureAuth, (context) => {
  const limited = instanceAccess.scope(context) !== null;
  const instances: RuntimeConfig['instances'] = instanceAccess.allowed(context);
  return context.json({
    data: instances.map(instanceSummary),
    aggregate_status: limited ? aggregateLapiStatus(instances) : aggregateLapiStatus(),
  });
});

app.get(`${config.basePath}/api/metrics/crowdsec`, ensureAuth, async (context) => {
  // The first instance the user may see stands in for the primary one when that is hidden.
  const endpoint = (instanceAccess.canAccess(context, primaryInstance.id) ? primaryInstance : instanceAccess.allowed(context)[0])?.prometheus[0];
  if (!endpoint) {
    return context.json({ error: 'CrowdSec Prometheus metrics are not enabled' }, 404);
  }

  try {
    const payload: CrowdsecMetricsResponse = await fetchCrowdsecMetrics({
      url: endpoint.url,
      timeoutMs: endpoint.requestTimeoutMs || config.prometheusRequestTimeoutMs,
      auth: endpoint.auth,
      tls: endpoint.tls,
      fetchImpl: options.metricsFetchImpl,
    });

    return context.json(payload);
  } catch (error: any) {
    const message = error?.message || 'Failed to read CrowdSec Prometheus metrics';
    console.error('Error fetching CrowdSec Prometheus metrics:', message);
    return context.json({ error: message }, 502);
  }
});

app.get(`${config.basePath}/api/metrics/crowdsec/combined`, ensureAuth, async (context) => {
  const defaultInstance = instanceAccess.canAccess(context, primaryInstance.id) ? primaryInstance : instanceAccess.allowed(context)[0];
  const requestedScope = context.req.query('instance') || defaultInstance?.id || primaryInstance.id;
  const selectedInstances = instanceAccess.resolve(context, requestedScope) ?? [];
  if (selectedInstances.length === 0) {
    return context.json({ error: `Unknown CrowdSec instance scope "${requestedScope}"` }, 404);
  }

  const configuredSources = selectedInstances.flatMap((instance) => instance.prometheus.map((endpoint) => ({
    instance,
    endpoint,
    id: `${instance.id}:${endpoint.id}`,
  })));
  if (configuredSources.length === 0) {
    return context.json({ error: 'No CrowdSec Prometheus metrics endpoints are configured for this scope' }, 404);
  }

  const results = await Promise.allSettled(configuredSources.map(async ({ instance, endpoint, id }) => {
    const samples = await fetchCrowdsecMetricsSamples({
      url: endpoint.url,
      timeoutMs: endpoint.requestTimeoutMs || config.prometheusRequestTimeoutMs,
      auth: endpoint.auth,
      tls: endpoint.tls,
      fetchImpl: options.metricsFetchImpl,
    });
    const sourceSummary = summarizeCrowdsecMetrics(samples);
    return {
      samples: samples.map((sample: PrometheusSample) => ({ ...sample, source_id: id })),
      source: {
        id,
        instance_id: instance.id,
        instance_name: instance.name,
        ...(instance.icon ? { instance_icon: instance.icon } : {}),
        endpoint_id: endpoint.id,
        endpoint_name: endpoint.name,
        ...(endpoint.icon ? { endpoint_icon: endpoint.icon } : {}),
        status: 'available' as const,
        fetched_at: sourceSummary.fetched_at,
        crowdsecVersion: sourceSummary.crowdsecVersion,
        crowdsecStartedAt: sourceSummary.crowdsecStartedAt,
      },
    };
  }));

  const sources: CrowdsecMetricsSource[] = results.map((result, index) => {
    if (result.status === 'fulfilled') return result.value.source;
    const { instance, endpoint, id } = configuredSources[index];
    return {
      id,
      instance_id: instance.id,
      instance_name: instance.name,
      ...(instance.icon ? { instance_icon: instance.icon } : {}),
      endpoint_id: endpoint.id,
      endpoint_name: endpoint.name,
      ...(endpoint.icon ? { endpoint_icon: endpoint.icon } : {}),
      status: 'unavailable',
      error: result.reason instanceof Error ? result.reason.message : String(result.reason),
    };
  });
  const successfulResults = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);

  if (successfulResults.length === 0) {
    return context.json({
      error: 'Failed to read every CrowdSec Prometheus metrics endpoint in this scope',
      sources,
    }, 502);
  }

  const summary = summarizeCrowdsecMetrics(successfulResults.flatMap((result) => result.samples));
  const { crowdsecVersion: _combinedVersion, crowdsecStartedAt: _combinedStartedAt, ...combinedSummary } = summary;
  return context.json({
    ...combinedSummary,
    aggregation: {
      partial: successfulResults.length !== configuredSources.length,
      sources,
    },
  });
});

app.get(`${config.basePath}/api/instances/:instanceId/metrics/:endpointId`, ensureAuth, async (context) => {
  const instance = config.instances.find((candidate) => candidate.id === context.req.param('instanceId')
    && instanceAccess.canAccess(context, candidate.id));
  const endpoint = instance?.prometheus.find((candidate) => candidate.id === context.req.param('endpointId'));
  if (!instance || !endpoint) return context.json({ error: 'Unknown CrowdSec instance or Prometheus endpoint' }, 404);
  try {
    return context.json(await fetchCrowdsecMetrics({
      url: endpoint.url,
      timeoutMs: endpoint.requestTimeoutMs || config.prometheusRequestTimeoutMs,
      auth: endpoint.auth,
      tls: endpoint.tls,
      fetchImpl: options.metricsFetchImpl,
    }));
  } catch (error: any) {
    return context.json({ error: error?.message || 'Failed to read CrowdSec Prometheus metrics' }, 502);
  }
});

app.put(`${config.basePath}/api/config/allowlists-sidebar`, ensureAuth, async (context) => {
  const userId = preferenceUserId(context);
  // Display preferences remain editable in read-only mode, including without dashboard authentication.
  if (config.allowlistsSidebarVisibleManaged) return managedByConfigResponse(context, 'Allowlists sidebar visibility');

  try {
    const body = await context.req.json<UpdateAllowlistsSidebarPreferenceRequest>();
    if (typeof body.visible !== 'boolean') {
      return context.json({ error: 'visible must be a boolean' }, 400);
    }

    if (userId) {
      await writeState(() => database.setUserPreference(userId, 'allowlists_sidebar_visible', String(body.visible)));
    } else {
      await writeState(() => saveAllowlistsSidebarVisible(database, body.visible));
      state.allowlistsSidebarVisible = body.visible;
    }

    return context.json({ success: true, allowlists_sidebar_visible: body.visible });
  } catch (error: any) {
    console.error('Error updating allowlists sidebar preference:', error.message);
    return context.json({ error: 'Failed to update allowlists sidebar preference' }, 500);
  }
});

app.put(`${config.basePath}/api/config/statistics-sidebar`, ensureAuth, async (context) => {
  const userId = preferenceUserId(context);
  // Display preferences remain editable in read-only mode, including without dashboard authentication.
  if (config.statisticsSidebarVisibleManaged) return managedByConfigResponse(context, 'Statistics sidebar visibility');

  try {
    const body = await context.req.json<UpdateStatisticsSidebarPreferenceRequest>();
    if (typeof body.visible !== 'boolean') {
      return context.json({ error: 'visible must be a boolean' }, 400);
    }

    if (userId) {
      await writeState(() => database.setUserPreference(userId, 'statistics_sidebar_visible', String(body.visible)));
    } else {
      await writeState(() => saveStatisticsSidebarVisible(database, body.visible));
      state.statisticsSidebarVisible = body.visible;
    }

    return context.json({ success: true, statistics_sidebar_visible: body.visible });
  } catch (error: any) {
    console.error('Error updating statistics sidebar preference:', error.message);
    return context.json({ error: 'Failed to update statistics sidebar preference' }, 500);
  }
});

app.put(`${config.basePath}/api/config/metrics-sidebar`, ensureAuth, async (context) => {
  if (config.metricsSidebarVisibleManaged) return managedByConfigResponse(context, 'Metrics sidebar visibility');

  try {
    const body = await context.req.json<UpdateMetricsSidebarPreferenceRequest>();
    if (typeof body.visible !== 'boolean') {
      return context.json({ error: 'visible must be a boolean' }, 400);
    }

    const userId = preferenceUserId(context);
    if (userId) {
      await writeState(() => database.setUserPreference(userId, 'metrics_sidebar_visible', String(body.visible)));
    } else {
      await writeState(() => saveMetricsSidebarVisible(database, body.visible));
      state.metricsSidebarVisible = body.visible;
    }

    return context.json({
      success: true,
      metrics_sidebar_visible: body.visible,
    });
  } catch (error: any) {
    console.error('Error updating metrics sidebar preference:', error.message);
    return context.json({ error: 'Failed to update metrics sidebar preference' }, 500);
  }
});

app.put(`${config.basePath}/api/config/manual-decision-scenarios`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  try {
    const body = await context.req.json<UpdateManualDecisionScenariosRequest>();
    if (!Array.isArray(body?.scenarios) || body.scenarios.some((scenario) => typeof scenario !== 'string')) {
      return context.json({ error: 'scenarios must be an array of strings' }, 400);
    }
    const configured = new Set([DEFAULT_MANUAL_DECISION_SCENARIO, ...configuredManualDecisionScenarios()]);
    const scenarios = [...new Set(body.scenarios.map((scenario) => scenario.trim()))]
      .filter((scenario) => scenario && !configured.has(scenario));
    const invalid = scenarios.find((scenario) => !isValidDecisionScenario(scenario));
    if (invalid) {
      return context.json({ error: `Invalid scenario format: "${invalid}". Use e.g. "${DEFAULT_MANUAL_DECISION_SCENARIO}"` }, 400);
    }
    if (scenarios.length > MAX_CUSTOM_MANUAL_DECISION_SCENARIOS) {
      return context.json({ error: `At most ${MAX_CUSTOM_MANUAL_DECISION_SCENARIOS} scenarios can be added` }, 400);
    }

    await writeState(() => saveManualDecisionScenarios(database, scenarios));
    state.manualDecisionScenarios = scenarios;
    console.log(`Manual decision scenarios updated: ${scenarios.join(', ') || '(none)'}`);

    return context.json({
      success: true,
      manual_decision_scenario_settings: {
        configured: configuredManualDecisionScenarios(),
        custom: scenarios,
      },
    });
  } catch (error: any) {
    console.error('Error updating manual decision scenarios:', error.message);
    return context.json({ error: 'Failed to update manual decision scenarios' }, 500);
  }
});

app.put(`${config.basePath}/api/config/manual-decision-default-duration`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;
  if (config.manualDecisionDefaultDuration) return managedByConfigResponse(context, 'Manual decision default duration');

  try {
    const body = await context.req.json<UpdateManualDecisionDefaultDurationRequest>();
    const duration = typeof body?.duration === 'string' ? body.duration.trim().toLowerCase() : '';
    if (!isValidDefaultDecisionDuration(duration)) {
      return context.json({ error: 'Invalid duration. Use a positive whole number followed by s, m, h or d, e.g. "4h", "30m", "7d"' }, 400);
    }

    await writeState(() => saveManualDecisionDefaultDuration(database, duration));
    state.manualDecisionDefaultDuration = duration;
    console.log(`Manual decision default duration updated: ${duration}`);

    return context.json({ success: true, manual_decision_default_duration: duration });
  } catch (error: any) {
    console.error('Error updating manual decision default duration:', error.message);
    return context.json({ error: 'Failed to update manual decision default duration' }, 500);
  }
});

app.put(`${config.basePath}/api/config/refresh-interval`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;
  if (config.refreshIntervalManaged) return managedByConfigResponse(context, 'Refresh interval');

  try {
    const body = await context.req.json<{ interval?: string }>();
    const interval = body.interval;

    if (!interval) {
      return context.json({ error: 'interval is required' }, 400);
    }

    const validIntervals = ['manual', '0', '5s', '30s', '1m', '5m'];
    if (!validIntervals.includes(interval)) {
      return context.json({ error: `Invalid interval. Must be one of: ${validIntervals.join(', ')}` }, 400);
    }

    const nextInterval = parseRefreshInterval(interval);
    const previous = getIntervalName(state.refreshIntervalMs);
    state.refreshIntervalMs = nextInterval;
    await writeState(() => savePersistedConfig(database, { refresh_interval_ms: nextInterval }));
    applyRefreshInterval();
    console.log(`Refresh interval changed: ${previous} -> ${interval} (${nextInterval}ms)`);

    return context.json({
      success: true,
      old_interval: previous,
      new_interval: interval,
      new_interval_ms: nextInterval,
      next_refresh_at: refreshScheduler.getNextRefreshAt(visibleInstanceIds(context)),
      message: `Refresh interval updated to ${interval}`,
    });
  } catch (error: any) {
    console.error('Error updating refresh interval:', error.message);
    return context.json({ error: 'Failed to update refresh interval' }, 500);
  }
});

app.put(`${config.basePath}/api/config/ip-inspector`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;
  if (config.ipInspectorEnabledManaged) return managedByConfigResponse(context, 'IP Inspector');

  try {
    const body = await context.req.json<UpdateIpInspectorSettingRequest>();
    if (typeof body.enabled !== 'boolean') {
      return context.json({ error: 'enabled must be a boolean' }, 400);
    }

    await syncWorker.runExclusive(() => saveIpInspectorEnabled(database, body.enabled));
    state.ipInspectorEnabled = body.enabled;
    console.log(`IP Inspector ${body.enabled ? 'enabled' : 'disabled'}`);

    return context.json({ success: true, ip_inspector_enabled: body.enabled });
  } catch (error: any) {
    console.error('Error updating IP Inspector setting:', error.message);
    return context.json({ error: 'Failed to update IP Inspector setting' }, 500);
  }
});

app.put(`${config.basePath}/api/config/manual-refresh`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;
  if (config.manualRefreshEnabledManaged) return managedByConfigResponse(context, 'Manual refresh');

  try {
    const body = await context.req.json<UpdateManualRefreshSettingRequest>();
    if (typeof body.enabled !== 'boolean') {
      return context.json({ error: 'enabled must be a boolean' }, 400);
    }

    state.manualRefreshEnabled = body.enabled;
    await writeState(() => savePersistedConfig(database, {
      manual_refresh_enabled: state.manualRefreshEnabled,
    }));
    console.log(`Manual refresh ${state.manualRefreshEnabled ? 'enabled' : 'disabled'}`);

    return context.json({
      success: true,
      manual_refresh_enabled: state.manualRefreshEnabled,
    });
  } catch (error: any) {
    console.error('Error updating manual refresh setting:', error.message);
    return context.json({ error: 'Failed to update manual refresh setting' }, 500);
  }
});

// Set for a whole manual refresh of all its instances, and while the cache is cleared. A scheduled
// refresh does not count: the manual one waits for it.
let manualRefreshInProgress = false;
const isRefreshInProgress = () => Boolean(manualRefreshInProgress || state.initializationPromise || state.bootstrapPromise);

app.post(`${config.basePath}/api/cache/refresh`, ensureAuth, async (context) => {
  if (!state.manualRefreshEnabled) {
    return context.json({
      error: 'Manual refresh is disabled',
      code: 'MANUAL_REFRESH_DISABLED',
    }, 403);
  }

  let body: { mode?: string };
  try {
    body = await context.req.json<{ mode?: string }>();
  } catch {
    return context.json({ error: 'A JSON request body is required' }, 400);
  }

  if (body.mode !== 'delta' && body.mode !== 'latest' && body.mode !== 'full') {
    return context.json({ error: 'mode must be one of: delta, latest, full' }, 400);
  }
  if (isRefreshInProgress()) {
    return context.json({ error: 'A cache refresh is already in progress', code: 'REFRESH_IN_PROGRESS' }, 409);
  }

  const mode = body.mode;
  const instanceIds = visibleInstanceIds(context);
  if (instanceIds.length === 0) return context.json({ error: 'No CrowdSec instance is available to this account' }, 403);
  const limited = instanceAccess.scope(context) !== null;

  manualRefreshInProgress = true;
  try {
    return await runManualRefresh(context, mode, instanceIds, limited);
  } finally {
    manualRefreshInProgress = false;
  }
});

async function runManualRefresh(
  context: HonoContext,
  mode: 'delta' | 'latest' | 'full',
  instanceIds: string[],
  limited: boolean,
) {
  if (mode === 'full') {
    // Rebuilds every instance's history. Its errors may concern instances a limited user cannot see.
    try {
      await refreshFullHistory();
      return context.json({ success: true, mode, completed_at: state.cacheRefreshCompletedAt });
    } catch (error: any) {
      const message = error?.message || 'Cache refresh failed';
      console.error('Manual full refresh failed:', message);
      return context.json({ error: limited ? 'Cache refresh failed' : message }, 502);
    }
  }

  // The instances the user can see, each with the requested mode. An explicit refresh notifies
  // pages even without new data, and does not join a scheduled one that is already running.
  const failures = await Promise.all(instanceIds.map(async (instanceId) => {
    const message: string | null = await refreshInstance(instanceId, { explicit: true, latestWindow: mode === 'latest' });
    if (message === null) return null;
    const name = config.instances.find((instance) => instance.id === instanceId)?.name ?? instanceId;
    console.error(`Manual ${mode} refresh of ${name} failed:`, message);
    return config.instances.length > 1 ? `${name}: ${message}` : message;
  }));
  const errors = failures.filter((failure): failure is string => failure !== null);
  if (errors.length > 0) return context.json({ error: errors.join('; ') }, 502);
  return context.json({ success: true, mode, completed_at: state.cacheRefreshCompletedAt });
}

app.put(`${config.basePath}/api/config/language`, ensureAuth, async (context) => {
  try {
    const body = await context.req.json<{ language?: string }>();
    const language = body.language;
    const normalizedLanguage = normalizeLanguagePreference(language);
    if (language !== normalizedLanguage && normalizedLanguage === 'browser') {
      return context.json({ error: 'Invalid language preference' }, 400);
    }

    const userId = preferenceUserId(context);
    await writeState(() => {
      if (userId) database.setUserPreference(userId, 'language', normalizedLanguage);
      // The instance-wide language is used for notification texts, so only administrators change it.
      if (!userId || dashboardAuth.getPermissions(context).can_manage_settings) {
        saveLanguagePreference(database, normalizedLanguage);
      }
    });
    return context.json({
      success: true,
      language: normalizedLanguage,
    });
  } catch (error: any) {
    console.error('Error updating language preference:', error.message);
    return context.json({ error: 'Failed to update language preference' }, 500);
  }
});

app.put(`${config.basePath}/api/config/theme`, ensureAuth, async (context) => {
  const body = await context.req.json<{ theme?: unknown }>().catch(() => null);
  const theme = body?.theme;
  if (theme !== 'light' && theme !== 'dark' && theme !== 'system') {
    return context.json({ error: 'Invalid theme preference' }, 400);
  }
  const userId = preferenceUserId(context);
  if (userId) await writeState(() => database.setUserPreference(userId, 'theme', theme));
  return context.json({ success: true, theme });
});

app.get(`${config.basePath}/api/notifications`, ensureAuth, (context) => {
  const pageRequest = getPageRequest(context) || { page: 1, pageSize: 50 };
  return context.json(notificationService.listNotifications(pageRequest.page, pageRequest.pageSize, instanceAccess.scope(context) ?? undefined));
});

app.post(`${config.basePath}/api/cleanup/by-ip`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageEnforcement(context);
  if (readOnlyResponse) return readOnlyResponse;

  const doRequest = async () => {
    const body = await context.req.json<CleanupByIpRequest>();
    const ip = String(body.ip || '').trim();
    if (!isValidIpOrRange(ip)) {
      return context.json({ error: 'Invalid IP address format' }, 400);
    }

    const targets = resolveOperationInstances(body.scope, body.instance_id);
    if ('error' in targets) return context.json({ error: targets.error }, 400);
    const results = await Promise.all(targets.map(async (instance: RuntimeConfig['instances'][number]) => {
      try {
        // Without a scope the primary instance is cleaned up the same way; only the response stays unwrapped.
        const result = await deleteEntriesByIpOnInstance(instance.id, ip);
        return {
          instance_id: instance.id,
          instance_name: instance.name,
          success: result.failed.length === 0,
          ...(result.failed.length > 0 ? { error: `${result.failed.length} item(s) failed` } : {}),
          result,
        };
      } catch (error: any) {
        return { instance_id: instance.id, instance_name: instance.name, success: false, error: error?.message || String(error) };
      }
    }));
    const succeeded = results.filter((result) => result.success).length;
    const payload = { results, succeeded, failed: results.length - succeeded };
    const instanceResultEntries = results.map((result) => ({
      instance_id: result.instance_id,
      instance: result.instance_name,
      outcome: result.success
        ? ('result' in result && result.result?.deleted_alerts > 0 ? 'queued' as const : 'success' as const)
        : ('result' in result && result.result
          && result.result.deleted_alerts + result.result.deleted_decisions > 0 ? 'partial' as const : 'failure' as const),
    }));
    const instanceResults = capAuditEntries(instanceResultEntries);
    auditLog.record(context, {
      action: 'cleanup.by-ip',
      ip,
      instances: results.map((result) => result.instance_name),
      instance_results: instanceResults.entries,
      ...(instanceResults.truncated ? { truncated: true } : {}),
      deleted_alerts: results.reduce((total, entry) => total + ('result' in entry && entry.result ? entry.result.deleted_alerts : 0), 0),
      deleted_decisions: results.reduce((total, entry) => total + ('result' in entry && entry.result ? entry.result.deleted_decisions : 0), 0),
      outcome: auditTargetOutcome(instanceResultEntries.map((result) => result.outcome)),
    });
    if (succeeded > 0) void runNotificationEvaluation('cleanup by ip');
    if (results.length === 1 && body.scope === undefined && results[0].success && 'result' in results[0]) {
      return context.json(results[0].result);
    }
    return context.json(payload, succeeded === results.length ? 200 : succeeded > 0 ? 207 : 502);
  };

  try {
    return await doRequest();
  } catch (error) {
    return handleApiError(error as AnyError, context, 'deleting entries by IP', doRequest);
  }
});

app.post(`${config.basePath}/api/notifications/:id/read`, ensureAuth, async (context) => {
  const id = String(context.req.param('id'));
  const scope = instanceAccess.scope(context);
  // Read state is shared, so users limited to some instances may mark only the notifications they see.
  if (scope && notificationService.visibleNotificationIds([id], scope).length === 0) {
    return context.json({ error: 'Notification not found' }, 404);
  }
  const updated = await notificationService.markNotificationRead(id);
  if (!updated) {
    return context.json({ error: 'Notification not found' }, 404);
  }
  return context.json({ success: true });
});

app.post(`${config.basePath}/api/notifications/bulk-read`, ensureAuth, async (context) => {
  const body = await context.req.json<BulkDeleteRequest>();
  const ids = normalizeNotificationIds(body.ids);
  if (ids.length === 0) {
    return context.json({ error: 'At least one notification ID is required' }, 400);
  }

  const scope = instanceAccess.scope(context);
  const visibleIds = scope ? notificationService.visibleNotificationIds(ids, scope) : ids;
  return context.json({ updated: visibleIds.length > 0 ? await notificationService.markNotificationsRead(visibleIds) : 0 });
});

app.post(`${config.basePath}/api/notifications/bulk-delete`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  const body = await context.req.json<BulkDeleteRequest>();
  const ids = normalizeNotificationIds(body.ids);
  if (ids.length === 0) {
    return context.json({ error: 'At least one notification ID is required' }, 400);
  }

  return context.json({ deleted: await notificationService.deleteNotifications(ids) });
});

app.post(`${config.basePath}/api/notifications/delete-read`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  return Response.json({ deleted: await notificationService.deleteReadNotifications() });
});

app.delete(`${config.basePath}/api/notifications/:id`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  const id = String(context.req.param('id'));
  if (!await notificationService.deleteNotification(id)) {
    return context.json({ error: 'Notification not found' }, 404);
  }

  return context.json({ success: true });
});

app.get(`${config.basePath}/api/notifications/settings`, ensureAuth, (context) => (
  // Channels and rules can name any instance; users limited to some instances see none of them.
  instanceAccess.scope(context) ? context.json({ channels: [], turned_off_types: [], rules: [] }) : Response.json(notificationService.listSettings())
));

app.post(`${config.basePath}/api/notification-channels`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  try {
    const body = await context.req.json<UpsertNotificationChannelRequest>();
    return context.json(await notificationService.createChannel(body), 201);
  } catch (error: any) {
    return context.json({ error: error.message || 'Failed to create notification channel' }, 400);
  }
});

app.put(`${config.basePath}/api/notification-channels/:id`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  try {
    const id = String(context.req.param('id'));
    const body = await context.req.json<UpsertNotificationChannelRequest>();
    return context.json(await notificationService.updateChannel(id, body));
  } catch (error: any) {
    const status = error.message === 'Notification channel not found' ? 404 : 400;
    return context.json({ error: error.message || 'Failed to update notification channel' }, status);
  }
});

app.delete(`${config.basePath}/api/notification-channels/:id`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  const id = String(context.req.param('id'));
  await notificationService.deleteChannel(id);
  return context.json({ success: true });
});

app.post(`${config.basePath}/api/notification-channels/:id/test`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  try {
    const id = String(context.req.param('id'));
    return context.json(await notificationService.testChannel(id));
  } catch (error: any) {
    const status = error.message === 'Notification channel not found' ? 404 : 400;
    return context.json({ error: error.message || 'Failed to send test notification' }, status);
  }
});

app.post(`${config.basePath}/api/notification-rules`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  try {
    const body = await context.req.json<UpsertNotificationRuleRequest>();
    return context.json(await notificationService.createRule(body), 201);
  } catch (error: any) {
    return context.json({ error: error.message || 'Failed to create notification rule' }, 400);
  }
});

app.put(`${config.basePath}/api/notification-rules/:id`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  try {
    const id = String(context.req.param('id'));
    const body = await context.req.json<UpsertNotificationRuleRequest>();
    return context.json(await notificationService.updateRule(id, body));
  } catch (error: any) {
    const status = error.message === 'Notification rule not found' ? 404 : 400;
    return context.json({ error: error.message || 'Failed to update notification rule' }, status);
  }
});

app.post(`${config.basePath}/api/notification-rules/:id/test`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  try {
    const id = String(context.req.param('id'));
    return context.json(await notificationService.testRule(id));
  } catch (error: any) {
    const status = error.message === 'Notification rule not found' ? 404 : 400;
    return context.json({ error: error.message || 'Failed to send rule test' }, status);
  }
});

app.delete(`${config.basePath}/api/notification-rules/:id`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageSettings(context);
  if (readOnlyResponse) return readOnlyResponse;

  const id = String(context.req.param('id'));
  await notificationService.deleteRule(id);
  return context.json({ success: true });
});

app.post(`${config.basePath}/api/cache/clear`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageEnforcement(context);
  if (readOnlyResponse) return readOnlyResponse;

  // Clearing the cache under a running import would remove what it has stored so far.
  if (isRefreshInProgress()) {
    return context.json({ error: 'A cache refresh is already in progress', code: 'REFRESH_IN_PROGRESS' }, 409);
  }

  manualRefreshInProgress = true;
  try {
    console.log('Manual cache clear requested');
    await withRefreshesPaused(async (loadHistory: (source: string) => Promise<boolean>) => {
      await withoutNotificationEvaluation(async () => {
        // Stop deltas from persisting a watermark for data that is being removed.
        state.syncWatermarkEligible.clear();
        await syncWorker.clearSyncData();
        await resetReconcileWindowState();
        state.cache.isInitialized = false;
      });
      state.cache.isComplete = false;
      state.cache.lastUpdate = null;
      for (const instance of config.instances) {
        state.initialHistorySyncs.add(instance.id);
        state.instanceLastUpdates.set(instance.id, null);
        state.instanceCoverage.set(instance.id, null);
      }
      state.cacheRefreshCompletedAt = null;
      state.staleDashboardStatsResponseCache.clear();
      invalidateDashboardStatsCache();
      await loadHistory('manual cache clear');
    });

    return context.json({
      success: true,
      message: 'Cache cleared and re-synced',
      alert_count: database.countAlerts(),
    });
  } catch (error: any) {
    console.error('Error clearing cache:', error.message);
    return context.json({ error: 'Failed to clear cache' }, 500);
  } finally {
    manualRefreshInProgress = false;
  }
});

app.get(`${config.basePath}/api/stats/alerts`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  try {
    await prepareOnDemandRefresh(context);

    await prepareReadCache('stats alerts request');

    const where = createSqlWhere();
    const lookback = createLookbackCondition(config, visibleInstanceIds(context), Date.now());
    where.add(lookback.sql, ...lookback.params);
    if (!config.simulationsEnabled) {
      where.add('simulated = 0');
    }
    addInstanceScopeCondition(context, where);
    const alerts = (await analyticsQueryWorker.all<{
      created_at: string;
      scenario?: string | null;
      kind?: string | null;
      source_ip?: string | null;
      country?: string | null;
      as_name?: string | null;
      target?: string | null;
      simulated?: number | null;
    }>(`
      SELECT created_at, scenario, kind, source_ip, country, as_name, target, simulated
      FROM alerts
      ${where.toSql()}
      ORDER BY created_at DESC, id DESC
    `, where.params, { label: 'alert statistics' })).map((row): StatsAlert => ({
      created_at: row.created_at,
      scenario: row.scenario || undefined,
      kind: row.kind || undefined,
      source: row.source_ip || row.country || row.as_name
        ? {
            ip: row.source_ip && !row.source_ip.includes('/') ? row.source_ip : undefined,
            value: row.source_ip || undefined,
            range: row.source_ip && row.source_ip.includes('/') ? row.source_ip : undefined,
            cn: row.country || undefined,
            as_name: row.as_name || undefined,
          }
        : null,
      target: row.target || undefined,
      simulated: row.simulated === 1,
    }));

    return context.json(alerts);
  } catch (error: any) {
    if (error instanceof QueryWorkerTimeoutError) {
      console.warn('Timed out serving stats alerts from database:', error.message);
      return context.json({ error: 'Alert statistics query timed out' }, 504);
    }
    console.error('Error serving stats alerts from database:', error.message);
    return context.json({ error: 'Failed to retrieve alert statistics' }, 500);
  }
});

app.get(`${config.basePath}/api/stats/decisions`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  try {
    await prepareOnDemandRefresh(context);

    await prepareReadCache('stats decisions request');

    const now = new Date().toISOString();
    const where = createSqlWhere();
    const lookback = createLookbackCondition(config, visibleInstanceIds(context), Date.now());
    where.add(`(${lookback.sql}) OR stop_at > ?`, ...lookback.params, now);
    if (!config.simulationsEnabled) {
      where.add('simulated = 0');
    }
    addInstanceScopeCondition(context, where);
    const decisions = (await analyticsQueryWorker.all<{
      id: string | number;
      created_at: string;
      scenario?: string | null;
      value?: string | null;
      stop_at?: string | null;
      target?: string | null;
      simulated?: number | null;
    }>(`
      SELECT id, created_at, scenario, value, stop_at, target, simulated
      FROM decisions
      ${where.toSql()}
      ORDER BY created_at DESC, id DESC
    `, where.params, { label: 'decision statistics' })).map((row): StatsDecision => ({
      id: row.id,
      created_at: row.created_at,
      scenario: row.scenario || undefined,
      value: row.value || undefined,
      stop_at: row.stop_at || undefined,
      target: row.target || undefined,
      simulated: row.simulated === 1,
    }));

    return context.json(decisions);
  } catch (error: any) {
    if (error instanceof QueryWorkerTimeoutError) {
      console.warn('Timed out serving stats decisions from database:', error.message);
      return context.json({ error: 'Decision statistics query timed out' }, 504);
    }
    console.error('Error serving stats decisions from database:', error.message);
    return context.json({ error: 'Failed to retrieve decision statistics' }, 500);
  }
});

// Read the decision snapshot without holding a publication lock across live LAPI requests.
app.get(`${config.basePath}/api/ip-inspector`, ensureAuth, async (context) => {
  if (!state.ipInspectorEnabled) return context.json({ error: 'IP Inspector is disabled', code: 'IP_INSPECTOR_DISABLED' }, 403);
  const ip = context.req.query('ip')?.trim() || '';
  if (ip.includes('%') || !isIP(ip)) return context.json({ error: 'A single IPv4 or IPv6 address is required' }, 400);
  const instances = instanceAccess.resolve(context, context.req.query('instance'));
  if (!instances?.length) return context.json(UNKNOWN_INSTANCE, 404);

  try {
    await prepareOnDemandRefresh(context);
    await prepareReadCache('IP inspector');
    const readSnapshot = async () => {
      const release = await acquirePublishedRevisionRead();
      try {
        const decisions = await inspectDecisions(analyticsQueryWorker, instances.map(({ id }) => id), ip, config.simulationsEnabled);
        return instances.map(({ id, name, icon }) => {
          const syncedThrough = state.instanceCoverage.get(id) ?? null;
          const sync = instanceSyncStatuses.get(id);
          return {
            instance_id: id,
            instance_name: name,
            instance_icon: icon,
            synced_through: syncedThrough,
            incomplete: !syncedThrough || !state.cache.isInitialized || state.historicalInstanceSyncPending.has(id)
              || (sync?.state === 'idle' && !state.cache.isComplete) || sync?.isSyncing === true
              || sync?.state === 'partial' || sync?.state === 'failed' || !lapiClients.get(id)!.getStatus().isConnected,
            decisions: decisions.get(id) ?? [],
          };
        });
      } finally {
        release();
      }
    };
    const [snapshot, checks] = await Promise.all([readSnapshot(), allowlistService.checkValue(instances, ip)]);
    const results = snapshot.map((instance, index) => {
      const { status, allowlisted, reason } = checks.results[index];
      return { ...instance, allowlist: { status, allowlisted, reason } };
    });
    context.header('Cache-Control', 'private, no-store');
    return context.json({ ip, instances: results } satisfies IpInspection);
  } catch (error) {
    if (error instanceof QueryWorkerTimeoutError) return context.json({ error: 'IP inspection timed out' }, 504);
    return context.json({ error: 'Failed to inspect IP' }, 500);
  }
});

// Lets the Statistics page show which listed values already received a manual decision.
// Like the statistics routes, it reads the cache as it is: an on-demand LAPI refresh per lookup would make
// opening the page or a finding sync, and decisions added in this UI reach the cache before their request returns.
app.post(`${config.basePath}/api/decisions/manual-lookup`, ensureAuth, async (context) => {
  let body: ManualDecisionLookupRequest;
  try { body = await context.req.json<ManualDecisionLookupRequest>(); } catch { return context.json({ error: 'Invalid JSON body' }, 400); }
  if (!Array.isArray(body?.values) || !body.values.every((value) => typeof value === 'string')) {
    return context.json({ error: 'values must be an array of strings' }, 400);
  }
  const values = [...new Set(body.values.map((value) => value.trim()).filter(Boolean))];
  if (values.length > MANUAL_DECISION_LOOKUP_MAX) {
    return context.json({ error: `At most ${MANUAL_DECISION_LOOKUP_MAX} values can be looked up at once` }, 400);
  }
  if (values.length === 0) return context.json({ decisions: [] } satisfies ManualDecisionLookupResponse);
  try {
    await prepareReadCache('manual decision lookup');
    const instanceIds = visibleInstanceIds(context);
    if (instanceIds.length === 0) return context.json({ decisions: [] } satisfies ManualDecisionLookupResponse);
    const rows = await analyticsQueryWorker.all<{ value: string; instance_id: string; stop_at: string }>(`
      SELECT value, instance_id, MAX(stop_at) AS stop_at
      FROM decisions
      WHERE value IN (${values.map(() => '?').join(', ')})
        AND stop_at > ?
        AND simulated = 0
        AND origin IN (${MANUAL_DECISION_ORIGINS.map(() => '?').join(', ')})
        AND instance_id IN (${instanceIds.map(() => '?').join(', ')})
      GROUP BY value, instance_id
    `, [...values, new Date().toISOString(), ...MANUAL_DECISION_ORIGINS, ...instanceIds], { label: 'manual decision lookup' });
    return context.json({ decisions: rows } satisfies ManualDecisionLookupResponse);
  } catch (error: any) {
    if (error instanceof QueryWorkerTimeoutError) {
      console.warn('Timed out looking up manual decisions:', error.message);
      return context.json({ error: 'Manual decision lookup timed out' }, 504);
    }
    console.error('Error looking up manual decisions:', error.message);
    return context.json({ error: 'Failed to look up manual decisions' }, 500);
  }
});

app.get(`${config.basePath}/api/dashboard/stats`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
  try {
    await prepareOnDemandRefresh(context);

    await prepareReadCache('dashboard stats request');
    const filters = instanceAccess.scopeFilters(context, getDashboardStatsFilters(context, config.timeZone));
    if (!filters) return context.json(UNKNOWN_INSTANCE, 404);
    // Tabs identify themselves, so that changing the filters in one never cancels another's statistics.
    const clientId = (context.req.header('x-dashboard-client') || '').slice(0, 64);
    noteDashboardStatsRequest(filters, `${dashboardAuth.getSession(context)?.userId ?? ''}:${clientId}`);
    state.lastDashboardStatsFilters = { ...filters };
    state.lastDashboardStatsRequestedAt = Date.now();
    const initialScopePending = filters.instanceId !== 'all'
      ? state.historicalInstanceSyncPending.has(filters.instanceId)
      : filters.scopeInstanceIds
        ? filters.scopeInstanceIds.some((id: string) => state.historicalInstanceSyncPending.has(id))
        : state.historicalInstanceSyncPending.size > 0;
    if (initialScopePending) {
      return context.json(createEmptyDashboardStatsResponse({ pending: true }));
    }
    if (isDashboardStatsBuildInProgress(filters)) {
      warmDashboardStatsCache(filters);
      const staleResponse = state.staleDashboardStatsResponseCache.get(getStaleDashboardStatsResponseCacheKey(filters));
      if (staleResponse) {
        return context.json({
          ...staleResponse,
          pending: true,
          stale: true,
          retryAfterMs: 1_500,
        });
      }
      return context.json(createEmptyDashboardStatsResponse({ pending: true }));
    }

    return context.json(await buildDashboardStats(filters, context.req.raw.signal));
  } catch (error: any) {
    if (error instanceof QueryWorkerTimeoutError) {
      console.warn('Timed out serving dashboard statistics from database:', error.message);
      return context.json({ error: 'Dashboard statistics query timed out' }, 504);
    }
    console.error('Error serving dashboard statistics from database:', error.message);
    return context.json({ error: 'Failed to retrieve dashboard statistics' }, 500);
  }
});

/** Validates the settings shared by single and bulk decision adds. */
function parseDecisionSettings(body: Omit<AddDecisionRequest, 'ip'>): { error: string } | { duration: string; reason: string; type: string; scenario: string } {
  const duration = body.duration || state.manualDecisionDefaultDuration;
  const reason = body.reason || 'manual';
  const type = body.type || 'ban';
  const scenario = typeof body.scenario === 'string' && body.scenario.trim()
    ? body.scenario.trim()
    : DEFAULT_MANUAL_DECISION_SCENARIO;
  const validTypes = ['ban', 'captcha'];
  if (!validTypes.includes(type)) return { error: `Invalid type. Must be one of: ${validTypes.join(', ')}` };
  if (!/^\d+[smhd]$/.test(duration)) return { error: 'Invalid duration format. Use e.g. "4h", "30m", "1d"' };
  if ((body.scenario != null && typeof body.scenario !== 'string') || !isValidDecisionScenario(scenario)) {
    return { error: `Invalid scenario format. Use e.g. "${DEFAULT_MANUAL_DECISION_SCENARIO}"` };
  }
  return { duration, reason, type, scenario };
}

app.post(`${config.basePath}/api/decisions`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageEnforcement(context);
  if (readOnlyResponse) return readOnlyResponse;

  const doRequest = async () => {
    const body = await context.req.json<AddDecisionRequest>();
    const ip = body.ip;

    if (!ip) {
      return context.json({ error: 'IP address is required' }, 400);
    }

    if (!isValidIpOrRange(ip)) {
      return context.json({ error: 'Invalid IP address format' }, 400);
    }

    const settings = parseDecisionSettings(body);
    if ('error' in settings) return context.json({ error: settings.error }, 400);
    const { duration, reason, type, scenario } = settings;

    const targets = resolveOperationInstances(body.scope, body.instance_id);
    if ('error' in targets) return context.json({ error: targets.error }, 400);
    const bypassAllowlist = body.bypass_allowlist === true;
    // LAPI skips its allowlist check for alerts that already carry decisions,
    // so mirror `cscli decisions add` and refuse unless explicitly bypassed.
    if (!bypassAllowlist) {
      const check = await allowlistService.checkValue(targets, ip);
      for (const result of check.results) {
        if (result.status === 'unavailable') {
          console.warn(`[decisions] Allowlist check for ${ip} failed on ${result.instance_name}: ${result.error}`);
        }
      }
      const allowlisted: AllowlistMatch[] = check.results.flatMap((result) => result.allowlisted
        ? [{ instance_id: result.instance_id, instance_name: result.instance_name, ...(result.reason ? { reason: result.reason } : {}) }]
        : []);
      if (allowlisted.length > 0) {
        const response: AllowlistedDecisionResponse = { error: `${ip} is allowlisted`, code: 'ALLOWLISTED', allowlisted };
        return context.json(response, 409);
      }
    }
    const targetOutcomes = new Map<string, AuditOutcome>();
    const results = await Promise.all(targets.map(async (instance: RuntimeConfig['instances'][number]) => {
      const client = lapiClients.get(instance.id)!;
      let upstreamAdded = false;
      try {
        const result = await client.addDecision(ip, type, duration, reason.slice(0, 256), scenario);
        upstreamAdded = true;
        const syncError: string | null = await syncInstanceDelta(instance.id, { explicit: true });
        targetOutcomes.set(instance.id, 'success');
        return {
          instance_id: instance.id, instance_name: instance.name, success: true, result,
          ...(syncError ? { sync_error: syncError } : {}),
        };
      } catch (error: any) {
        targetOutcomes.set(instance.id, upstreamAdded ? 'partial' : 'failure');
        return {
          instance_id: instance.id, instance_name: instance.name, success: false, error: error?.message || String(error),
          // CrowdSec has the decision; only the local list could not be refreshed.
          ...(upstreamAdded ? { added: true } : {}),
        };
      }
    }));
    const succeeded = results.filter((result) => result.success).length;
    const payload = { results, succeeded, failed: results.length - succeeded };
    for (const result of results) {
      if (result.success) console.log(`[decisions] Added ${type} decision for ${ip} (${duration}, ${scenario}). Instance: ${result.instance_name}.`);
    }
    const instanceResultEntries = results.map((result) => ({
      instance_id: result.instance_id,
      instance: result.instance_name,
      outcome: targetOutcomes.get(result.instance_id) || 'failure',
    }));
    const instanceResults = capAuditEntries(instanceResultEntries);
    auditLog.record(context, {
      action: 'decision.add',
      ip,
      type,
      scenario,
      duration,
      reason: reason.slice(0, 256),
      ...(bypassAllowlist ? { bypass_allowlist: true } : {}),
      instances: results.map((result) => result.instance_name),
      instance_results: instanceResults.entries,
      ...(instanceResults.truncated ? { truncated: true } : {}),
      outcome: auditTargetOutcome(instanceResultEntries.map((result) => result.outcome)),
    });
    if (succeeded > 0) void runNotificationEvaluation('manual decision add');
    if (results.length === 1 && body.scope === undefined && results[0].success) {
      return context.json({
        message: 'Decision added (via Alert)',
        result: results[0].result,
        ...(results[0].sync_error ? { sync_error: results[0].sync_error } : {}),
      });
    }
    return context.json(payload, succeeded === results.length ? 200 : succeeded > 0 ? 207 : 502);
  };

  try {
    return await doRequest();
  } catch (error) {
    return handleApiError(error as AnyError, context, 'adding decision', doRequest);
  }
});

app.post(`${config.basePath}/api/decisions/bulk-add`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageEnforcement(context);
  if (readOnlyResponse) return readOnlyResponse;

  const doRequest = async () => {
    const body = await context.req.json<BulkAddDecisionRequest>();
    if (!Array.isArray(body.values) || body.values.length === 0) {
      return context.json({ error: 'At least one value is required' }, 400);
    }
    const values = [...new Set(body.values.map((value) => (typeof value === 'string' ? value.trim() : '')))];
    if (values.length > BULK_ADD_DECISIONS_MAX) {
      return context.json({ error: `At most ${BULK_ADD_DECISIONS_MAX} values can be added at once` }, 400);
    }
    const invalid = values.find((value) => !value || !isValidIpOrRange(value));
    if (invalid !== undefined) return context.json({ error: `Invalid IP address format: ${invalid}` }, 400);
    const settings = parseDecisionSettings(body);
    if ('error' in settings) return context.json({ error: settings.error }, 400);
    const { duration, reason, type, scenario } = settings;

    const targets = resolveOperationInstances(body.scope, body.instance_id);
    if ('error' in targets) return context.json({ error: targets.error }, 400);
    const bypassAllowlist = body.bypass_allowlist === true;
    // Allowlisted values are skipped rather than failing the whole request,
    // and reported so they can be resent with an explicit bypass.
    const allowlisted: BulkAddDecisionResponse['allowlisted'] = [];
    if (!bypassAllowlist) {
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(BULK_ALLOWLIST_CHECK_CONCURRENCY, values.length) }, async () => {
        while (next < values.length) {
          const value = values[next++];
          const check = await allowlistService.checkValue(targets, value);
          const matches: AllowlistMatch[] = check.results.flatMap((result) => {
            if (result.status === 'unavailable') console.warn(`[decisions] Allowlist check for ${value} failed on ${result.instance_name}: ${result.error}`);
            return result.allowlisted
              ? [{ instance_id: result.instance_id, instance_name: result.instance_name, ...(result.reason ? { reason: result.reason } : {}) }]
              : [];
          });
          if (matches.length > 0) allowlisted.push({ value, allowlisted: matches });
        }
      }));
    }
    const skipped = new Set(allowlisted.map((entry) => entry.value));
    const added = values.filter((value) => !skipped.has(value));
    allowlisted.sort((a, b) => values.indexOf(a.value) - values.indexOf(b.value));
    if (added.length === 0) {
      const response: BulkAddDecisionResponse = { added, allowlisted, results: [], succeeded: 0, failed: 0 };
      return context.json(response);
    }

    const targetOutcomes = new Map<string, AuditOutcome>();
    const results = await Promise.all(targets.map(async (instance: RuntimeConfig['instances'][number]) => {
      const client = lapiClients.get(instance.id)!;
      let upstreamAdded = false;
      try {
        const result = await client.addDecisions(added, type, duration, reason.slice(0, 256), scenario);
        upstreamAdded = true;
        const syncError: string | null = await syncInstanceDelta(instance.id, { explicit: true });
        targetOutcomes.set(instance.id, 'success');
        return {
          instance_id: instance.id, instance_name: instance.name, success: true, result,
          ...(syncError ? { sync_error: syncError } : {}),
        };
      } catch (error: any) {
        targetOutcomes.set(instance.id, upstreamAdded ? 'partial' : 'failure');
        return { instance_id: instance.id, instance_name: instance.name, success: false, error: error?.message || String(error) };
      }
    }));
    const succeeded = results.filter((result) => result.success).length;
    for (const result of results) {
      if (result.success) console.log(`[decisions] Added ${added.length} ${type} decisions (${duration}, ${scenario}). Instance: ${result.instance_name}.`);
    }
    const instanceResultEntries = results.map((result) => ({
      instance_id: result.instance_id,
      instance: result.instance_name,
      outcome: targetOutcomes.get(result.instance_id) || 'failure',
    }));
    const instanceResults = capAuditEntries(instanceResultEntries);
    const auditValues = capAuditEntries(added);
    auditLog.record(context, {
      action: 'decision.add',
      values: auditValues.entries,
      type,
      scenario,
      duration,
      reason: reason.slice(0, 256),
      ...(bypassAllowlist ? { bypass_allowlist: true } : {}),
      instances: results.map((result) => result.instance_name),
      instance_results: instanceResults.entries,
      ...(instanceResults.truncated || auditValues.truncated ? { truncated: true } : {}),
      outcome: auditTargetOutcome(instanceResultEntries.map((result) => result.outcome)),
    });
    if (succeeded > 0) void runNotificationEvaluation('manual decision add');
    const response: BulkAddDecisionResponse = { added, allowlisted, results, succeeded, failed: results.length - succeeded };
    return context.json(response, succeeded === results.length ? 200 : succeeded > 0 ? 207 : 502);
  };

  try {
    return await doRequest();
  } catch (error) {
    return handleApiError(error as AnyError, context, 'adding decisions', doRequest);
  }
});

app.post(`${config.basePath}/api/decisions/bulk-delete`, ensureAuth, async (context) => {
  const readOnlyResponse = ensureCanManageEnforcement(context);
  if (readOnlyResponse) return readOnlyResponse;

  const doRequest = async () => {
    const body = await context.req.json<BulkDeleteRequest>();
    if (Array.isArray(body.refs) && body.refs.length > 0) {
      const validated = validateInstanceEntityRefs(body.refs);
      if ('error' in validated) return context.json({ error: validated.error }, 400);
      const resolvedTargets = resolveDecisionAuditTargets(validated);
      const auditValues = capAuditEntries(decisionAuditValues(resolvedTargets));
      const result = createDeleteResult({ requested_decisions: validated.length });
      const groups = groupInstanceEntityRefs(validated);
      const targetOutcomes = new Map<string, AuditOutcome>();
      const deleted: InstanceEntityRef[] = [];
      await Promise.all(Array.from(groups, async ([instanceId, ids]) => {
        const client = lapiClients.get(instanceId)!;
        for (const id of ids) {
          const targetId = `${instanceId}:${id}`;
          try {
            await client.deleteDecision(id);
            deleted.push({ instance_id: instanceId, id });
            targetOutcomes.set(targetId, 'success');
          } catch (error) {
            result.failed.push(toFailure('decision', targetId, error as AnyError));
            targetOutcomes.set(targetId, 'failure');
          }
        }
      }));
      if (deleted.length > 0) {
        try {
          // Behind a running sync this answers before the removal, which then finishes in the background.
          await removeDeletedDecisionsFromCache(
            () => {
              for (const ref of deleted) database.deleteDecisionByInstanceId(ref.instance_id, ref.id);
            },
            Array.from(new Set(deleted.map((ref) => ref.instance_id))),
            () => void runNotificationEvaluation('bulk decision delete'),
          );
          result.deleted_decisions = deleted.length;
        } catch (error) {
          for (const ref of deleted) {
            const targetId = `${ref.instance_id}:${ref.id}`;
            result.failed.push(toFailure('decision', targetId, error as AnyError));
            targetOutcomes.set(targetId, 'partial');
          }
        }
      }
      const decisionIds = capAuditEntries(validated.map((ref: InstanceEntityRef) => `${ref.instance_id}:${ref.id}`));
      const targetResults = capAuditEntries(resolvedTargets.map((target) => ({
        ...target,
        outcome: targetOutcomes.get(target.id) || 'failure',
      })));
      auditLog.record(context, {
        action: 'decision.delete',
        decision_ids: decisionIds.entries,
        target_results: targetResults.entries,
        ...(auditValues.entries.length > 0 ? { values: auditValues.entries } : {}),
        ...(decisionIds.truncated || auditValues.truncated || targetResults.truncated ? { truncated: true } : {}),
        requested_decisions: result.requested_decisions,
        deleted_decisions: result.deleted_decisions,
        outcome: auditTargetOutcome(Array.from(targetOutcomes.values())),
      });
      return context.json(result);
    }
    if (!Array.isArray(body.ids) || body.ids.length === 0) {
      return context.json({ error: 'At least one decision ID is required' }, 400);
    }
    if (config.instances.length > 1) {
      return context.json({ error: 'Structured instance refs are required when multiple CrowdSec instances are configured' }, 400);
    }
    const ids = normalizeDeleteIds(body.ids);
    if (ids.length !== body.ids.length) {
      return context.json({ error: 'Decision IDs must be numeric' }, 400);
    }

    const resolvedTargets = resolveDecisionAuditTargets(ids.map((id: string) => ({ id })));
    const auditValues = capAuditEntries(decisionAuditValues(resolvedTargets));
    const result = await deleteDecisionsByIds(ids);
    const decisionIds = capAuditEntries(ids);
    const failedIds = new Set(result.failed.map((failure: { id: string }) => failure.id));
    const targetResultEntries = resolvedTargets.map((target) => ({
      ...target,
      outcome: failedIds.has(target.id) ? 'failure' as const : 'success' as const,
    }));
    const targetResults = capAuditEntries(targetResultEntries);
    auditLog.record(context, {
      action: 'decision.delete',
      decision_ids: decisionIds.entries,
      target_results: targetResults.entries,
      ...(auditValues.entries.length > 0 ? { values: auditValues.entries } : {}),
      ...(decisionIds.truncated || auditValues.truncated || targetResults.truncated ? { truncated: true } : {}),
      requested_decisions: result.requested_decisions,
      deleted_decisions: result.deleted_decisions,
      outcome: auditTargetOutcome(targetResultEntries.map((target) => target.outcome)),
    });
    return context.json(result);
  };

  try {
    return await doRequest();
  } catch (error) {
    return handleApiError(error as AnyError, context, 'bulk deleting decisions', doRequest);
  }
});

app.delete(`${config.basePath}/api/decisions/:id`, ensureAuth, async (context) => {
  if (config.instances.length > 1) return context.json({ error: 'instance_id is required when multiple CrowdSec instances are configured' }, 400);
  const readOnlyResponse = ensureCanDeleteDecision(context);
  if (readOnlyResponse) return readOnlyResponse;

  const decisionId = String(context.req.param('id'));
  if (!/^\d+$/.test(decisionId)) {
    return context.json({ error: 'Invalid decision ID' }, 400);
  }
  return deleteSingleDecision(context, decisionId);
});

app.get(`${config.basePath}/api/update-check`, ensureAuth, async (context) => {
  try {
    const status = await checkForUpdates(readUpdateCheckOverrides(context.req.query()));
    context.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    context.header('Pragma', 'no-cache');
    return context.json(status);
  } catch (error: any) {
    console.error('Error checking for updates:', error.message);
    context.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    context.header('Pragma', 'no-cache');
    return context.json({ error: 'Update check failed' }, 500);
  }
});


}
