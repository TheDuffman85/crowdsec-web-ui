import { StatisticsService } from './statistics-service';
import { registerStatisticsRoutes } from './app/statistics-routes';
import { lapiConnectionStatus, registerHealthRoutes } from './app/health-routes';
import { PublishedRevisionLock } from './published-revision-lock';
import fs from 'fs';
import path from 'path';
import crypto from 'node:crypto';
import { isIP } from 'node:net';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { bodyLimit } from 'hono/body-limit';
import { serveStatic } from '@hono/node-server/serve-static';
import { DEFAULT_MANUAL_DECISION_DURATION } from '../shared/contracts';
import type {
  AlertRecord,
  BulkDeleteResult,
  DashboardStatsResponse,
  FacetResponse,
  LapiHealthStatus,
  LapiHealthSync,
  LapiStatus,
  SyncStatus,
  UpdateCheckResponse,
} from '../shared/contracts';
import { resolveMachineName } from '../shared/machine';
import { collectDistinctOrigins, normalizeOrigin } from '../shared/origin';
import {
  compileAlertSearch,
  compileDecisionSearch,
  getSearchFacetSelection,
  matchesIpSearchValue,
  removeSearchField,
  serializeSearchNode,
  type SearchNode,
  type SearchParseError,
} from '../shared/search';
import { createRuntimeConfig, getIntervalName, parseLookbackToMs, parseRefreshInterval, type RuntimeConfig } from './config';
import { getDateTimeKey, getTimeZoneOffsetMs, getZonedHourlyBucketKeys } from './utils/date-time';
import {
  CrowdsecDatabase,
  getSqliteMaintenanceWarning,
  SYNC_WATERMARK_META_KEY,
  type AlertInsertParams,
  type DecisionInsertParams,
} from './database';
import {
  ALERT_RECORD_COLUMNS,
  DECISION_RECORD_COLUMNS,
  alertFromRow,
  alertMetadataFingerprint,
  decisionFromRow,
  type NormalizedAlertRow,
  type NormalizedDecisionRow,
} from './normalized-record';
import { LapiClient } from './lapi';
import { createDashboardAuth } from './app-auth';
import { createAuditLogger } from './audit-log';
import { createNotificationService } from './notifications';
import { LEGACY_LAPI_OUTAGE_INCIDENT_KEY, lapiOutageIncidentKey } from './notifications/incident-keys';
import { createNotificationOutboundGuard } from './notifications/outbound-guard';
import { createNotificationSecretStore } from './notifications/secret-store';
import { createUpdateChecker, type UpdateCheckOverrides, type UpdateChecker } from './update-check';
import { createCrowdsecUpdateChecker, type CrowdsecUpdateChecker } from './crowdsec-update-check';
import { getServerTranslator, normalizeLanguagePreference, saveLanguagePreference } from './i18n';
import {
  addDashboardAttackLocation,
  dashboardAttackLocationData,
  type DashboardAttackLocationAccumulator,
} from './dashboard-locations';
import { createAttackLocationResolver, type AttackLocationResolver } from './attack-location-geocoder';
import { createIpGeolocator, type IpGeolocator } from './ip-geolocation';
import { createGeoEnricher } from './geo-enrichment';
import { createMapLayerService, registerMapLayerRoutes } from './app/map-layers';
import { createInstanceAccess } from './app/instance-access';
import { getAlertSourceValue, getAlertTargets, getAlertTargetSummary, resolveAlertHistoryAt, resolveAlertReason, resolveAlertScenario, toSlimAlert, withAlertTargetSummary } from './utils/alerts';
import { parseGoDuration, toDuration } from './utils/duration';
import { isUnspecifiedAddress } from '../shared/source';
import { fetchCrowdsecMetrics, fetchCrowdsecMetricsSamples, summarizeCrowdsecMetrics } from './metrics';
import { DatabaseQueryWorker, QueryWorkerTimeoutError } from './query-worker-client';
import { manualDecisionScenariosOf, registerApiRoutes } from './app/api-routes';
import { registerSavedFilterRoutes } from './app/saved-filters';
import { registerDismissedFindingRoutes } from './app/dismissed-findings';
import { registerBrandingRoutes } from './app/branding-routes';
import { registerExternalLinkRoutes } from './app/external-links';
import { createDiscordService } from './discord/service';
import { registerDiscordRoutes } from './discord/routes';
import { registerCtiRoutes } from './cti/routes';
import { createCtiService } from './cti/service';
import { createTelegramService } from './telegram/service';
import { registerTelegramRoutes } from './telegram/routes';
import type { MqttOpen } from './mqtt/client';
import { registerMqttRoutes } from './mqtt/routes';
import { createMqttService } from './mqtt/service';
import { registerExportRoutes } from './app/export-routes';
import { registerFilteredExportRoutes } from './app/filtered-export-routes';
import { createAllowlistService, registerAllowlistRoutes, type AllowlistService } from './app/allowlists';
import { applyBrandingToIndexHtml, getPublicBranding, serializeBrandingForScript } from './branding';
import { createQueryService } from './app/query-service';
import { createDeletionService } from './app/deletion-service';
import { createSyncService } from './app/sync-service';
import {
  DatabaseSyncWorker,
  type AlertDecisionComparison,
  type AlertDecisionComparisonResult,
  type DatabaseWrite,
  type SyncAlertMutation,
} from './sync-worker-client';
import type {
  DashboardStatsCache,
  DashboardStatsFilters,
} from './app/types';
import {
  loadManualDecisionScenarios,
  loadManualDecisionDefaultDuration,
  loadMetricsSidebarVisible,
  loadAllowlistsSidebarVisible,
  loadStatisticsSidebarVisible,
  loadIpInspectorEnabled,
  loadPersistedConfig,
  resolveNotificationSecretKey,
  saveManualDecisionScenarios,
  saveManualDecisionDefaultDuration,
  saveIpInspectorEnabled,
  saveMetricsSidebarVisible,
  saveAllowlistsSidebarVisible,
  saveStatisticsSidebarVisible,
  savePersistedConfig,
} from './app/preferences';
import {
  applySimulationModeToAlert,
  emptyAlertDecisionSummary,
  isAlertSimulated,
  lookbackHours,
  markDuplicateDecisions,
  normalizeAlertSimulated,
  normalizeDecisionSimulated,
  toDecisionListItem,
} from './app/simulation';
import {
  getAlertListFilters,
  getAlertListFiltersFromValues,
  getDashboardStatsFilters,
  getDecisionListFilters,
  getDecisionListFiltersFromValues,
  getFacetRequest,
  getPageRequest,
  getEffectiveRequestTimeZone,
  getEffectiveRequestTimeZoneValue,
  matchesAlertListFilters,
  matchesDecisionListFilters,
  parseRecordExtras,
  readExtraString,
  readExtraStringArray,
  isBackgroundRead,
  isDecisionListItemExpired,
  toPaginatedResponse,
  toSearchErrorResponse,
  withoutAlertFacetFilter,
  withoutDecisionFacetFilter,
} from './app/request-parsing';
import {
  addDashboardAlert,
  addDashboardAlertBuckets,
  addDashboardDecision,
  addDashboardDecisionCountry,
  createDashboardDecisionAccumulator,
  createDashboardStatsAccumulator,
  dashboardCountryList,
  dashboardIpList,
  dashboardMachineList,
  dashboardWorldMapData,
  getDashboardBucketKey,
  matchesDashboardAlertFilters,
  matchesDashboardDecisionFilters,
  matchesDashboardSimulationFilter,
  normalizeDashboardCoordinate,
  normalizeDashboardCountryCode,
  requiresDashboardAlertIpJoin,
  topDashboardEntries,
} from './app/dashboard-stats';
import {
  addIpCondition,
  addLike,
  alertFieldCondition,
  buildInstanceFacetLabelSql,
  compileSearchNodeSql,
  createSqlWhere,
  decisionAlertMessageFreeTextCondition,
  decisionSearchCanSplitDuplicateGroup,
  decisionFieldCondition,
  decisionMachineIdSql,
  decisionMachineLabelSql,
  escapeLike,
  freeTextSearchCondition,
  getAlertCountIndexHint,
  getDecisionPageIndexHint,
  jsonStringArraySql,
  likeParam,
  normalizedMachineIdSql,
  targetFieldCondition,
} from './app/search-sql';

type HonoContext = any;
type HonoNext = any;
type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type AnyError = Error & {
  code?: string;
  response?: { data?: unknown; status: number };
  request?: unknown;
  helpLink?: string;
  helpText?: string;
};

const COMMON_FACET_FIELDS = [
  'id',
  'instance',
  'scenario',
  'country',
  'region',
  'city',
  'as',
  'ip',
  'target',
  'machine',
  'origin',
] as const;
const ALERT_FACET_FIELDS = [...COMMON_FACET_FIELDS, 'kind', 'decision'] as const;
const DECISION_FACET_FIELDS = [...COMMON_FACET_FIELDS, 'kind', 'alert', 'action', 'status'] as const;
const FACET_DEFAULT_LIMIT = 10;
const FACET_MAX_LIMIT = 50;
const FACET_MAX_OFFSET = 500;
const FACET_CACHE_MAX_ENTRIES = 256;

export interface CreateAppOptions {
  config?: RuntimeConfig;
  database?: CrowdsecDatabase;
  lapiClient?: LapiClient;
  lapiClients?: Map<string, LapiClient>;
  distRoot?: string;
  startBackgroundTasks?: boolean;
  updateChecker?: UpdateChecker;
  crowdsecUpdateChecker?: CrowdsecUpdateChecker;
  notificationFetchImpl?: FetchLike;
  metricsFetchImpl?: FetchLike;
  mqttOpen?: MqttOpen;
  initialCacheState?: Partial<CacheState>;
  rootRedirectPath?: string;
  queryWorker?: DatabaseQueryWorker;
  analyticsQueryWorker?: DatabaseQueryWorker;
  facetQueryWorker?: DatabaseQueryWorker;
  syncWorker?: Pick<
    DatabaseSyncWorker,
    | 'persistAlerts'
    | 'deleteAlertsMissingBetween'
    | 'deleteCachedAlerts'
    | 'deleteCachedDecisions'
    | 'beginDeferredSearchIndexUpdates'
    | 'rebuildSearchIndexes'
    | 'refreshDecisionDuplicateFlags'
    | 'cleanupOldData'
    | 'clearSyncData'
    | 'setMeta'
    | 'runExclusive'
    | 'close'
  > & Partial<Pick<DatabaseSyncWorker, 'compareAlertDecisions' | 'runTransaction' | 'runIncrementalVacuum' | 'replaceAllowlists' | 'configureStatistics' | 'statisticsBatch' | 'acknowledgeStatistics'>>;
  attackLocationResolver?: AttackLocationResolver;
  ipGeolocator?: IpGeolocator;
}

export interface AppController {
  statistics: StatisticsService;
  app: Hono;
  fetch: Hono['fetch'];
  config: RuntimeConfig;
  database: CrowdsecDatabase;
  lapiClient: LapiClient;
  lapiClients: Map<string, LapiClient>;
  startBackgroundTasks: () => void;
  stopBackgroundTasks: () => void;
  getSyncStatus: () => SyncStatus;
  getLapiStatus: () => LapiStatus;
  getCacheLastUpdate: () => string | null;
  subscribeCacheUpdates: (listener: (updatedAt: string, instanceIds: string[]) => void) => () => void;
  /** Calls the listener when `/api/config` changed for instances without a new cache revision. */
  subscribeConfigChanges: (listener: (instanceIds: string[]) => void) => () => void;
}

const RECONCILE_WINDOW_STATE_META_KEY = 'alert_reconcile_window_state';

interface CacheState {
  isInitialized: boolean;
  isComplete: boolean;
  lastUpdate: string | null;
}

interface UpdateCache {
  lastCheck: number;
  data: UpdateCheckResponse | null;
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
  committedThrough: string | null;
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

interface ReconcileWindowState {
  version: 1;
  configFingerprint: string;
  headLastSuccess: number;
  windows: Record<string, number>;
  retainedLastSuccess?: number;
}

const API_BODY_LIMIT_BYTES = 1024 * 1024;
// Applies the saved theme before first paint, so a dark-mode refresh doesn't
// flash the light background while the app bundle loads. Mirrors
// client/src/lib/theme.ts: a missing or unknown value means "system", and the
// login and setup pages always follow the system. Runs as an inline script under the page's CSP nonce.
export const THEME_BOOTSTRAP_SCRIPT = "(function(){try{var m=/\\/(login|setup)\\/?$/.test(location.pathname)?null:localStorage.getItem('theme');var d=m==='dark'||(m!=='light'&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',d);}catch(e){}})();";
const delay = (ms: number): Promise<void> => new Promise((resolve) => {
  if (ms === 0) setImmediate(resolve);
  else setTimeout(resolve, ms);
});
// Let list requests handle worker replies between short chart aggregation batches.
const DASHBOARD_LOOP_YIELD_INTERVAL = 1_000;
const DASHBOARD_INDEX_BATCH_SIZE = 2_000;
// Keep worker-message overhead reasonable while bounding each transaction so
// interactive writes do not sit behind a long cache batch in the shared queue.
const SYNC_WRITE_BATCH_SIZE = 100;
const SYNC_WRITE_DECISION_BATCH_SIZE = 500;
const SYNC_DEFER_SEARCH_INDEX_DECISION_THRESHOLD = 10_000;
const LEGACY_UNFILTERED_ALERT_ORIGIN_TOKENS = new Set(['none']);
const CAPI_ALERT_ORIGIN = 'CAPI';
const LISTS_ALERT_ORIGIN = 'lists';
const COMMUNITY_BLOCKLIST_SOURCE_SCOPE = 'crowdsecurity/community-blocklist';
const LIST_SOURCE_SCOPE_PREFIX = 'lists:';
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}(\/\d{1,2})?$/;
const IPV6_RE = /^([0-9a-fA-F]{0,4}:){2,7}[0-9a-fA-F]{0,4}(\/\d{1,3})?$/;

function usesSingleScopeAlertQuery(origin: string | undefined): boolean {
  return origin === CAPI_ALERT_ORIGIN || origin === LISTS_ALERT_ORIGIN;
}

function getAlertFallbackOrigins(alert: Pick<AlertRecord, 'decisions' | 'source'>): string[] {
  const decisionOrigins = collectDistinctOrigins(alert.decisions);
  if (decisionOrigins.length > 0) return decisionOrigins;

  const sourceScope = typeof alert.source?.scope === 'string' ? alert.source.scope.trim() : '';
  if (sourceScope === COMMUNITY_BLOCKLIST_SOURCE_SCOPE) {
    return [CAPI_ALERT_ORIGIN];
  }
  if (sourceScope.startsWith(LIST_SOURCE_SCOPE_PREFIX)) {
    return [LISTS_ALERT_ORIGIN];
  }

  return [];
}

function countAlertDecisions(alerts: AlertRecord[]): number {
  return alerts.reduce((total, alert) => total + (Array.isArray(alert.decisions) ? alert.decisions.length : 0), 0);
}

function formatElapsedTime(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  return `${(ms / 1_000).toFixed(2)}s`;
}

function getPublicRequestOrigin(context: HonoContext): string {
  const forwardedHost = context.req.header('x-forwarded-host')?.split(',')[0]?.trim();
  const host = forwardedHost || context.req.header('host');
  const forwardedProto = context.req.header('x-forwarded-proto')?.split(',')[0]?.trim();
  const url = new URL(context.req.url);
  const protocol = forwardedProto || url.protocol.replace(/:$/, '');
  return host ? `${protocol}://${host}` : url.origin;
}

function isRequestOriginAllowed(context: HonoContext): boolean {
  if (context.req.header('sec-fetch-site') === 'cross-site') return false;
  const origin = context.req.header('origin');
  if (!origin) return true;
  try {
    return new URL(origin).origin === new URL(getPublicRequestOrigin(context)).origin;
  } catch {
    return false;
  }
}

function readUpdateCheckOverrides(query: Record<string, string | string[]>): UpdateCheckOverrides {
  return {
    branch: readSingleQueryValue(query.branch),
    commitHash: readSingleQueryValue(query.commit_hash),
    version: readSingleQueryValue(query.version),
  };
}

function describeSettingSource(managed: boolean, saved: unknown): string {
  if (managed) return 'managed by application config';
  return saved !== undefined ? 'from saved config' : 'from startup configuration';
}

function readSingleQueryValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

export function createApp(options: CreateAppOptions = {}): AppController {
  const config = options.config || createRuntimeConfig();
  const database = options.database || new CrowdsecDatabase({
    dataDir: config.dbDir,
    cacheDir: config.dbCacheDir,
    walEnabled: config.sqliteWalEnabled,
    incrementalVacuumEnabled: config.sqliteIncrementalVacuumEnabled,
    journalSizeLimitBytes: config.sqliteJournalSizeLimitBytes,
  });
  if (config.sqliteIncrementalVacuumEnabled && !database.wasFresh) {
    const warning = getSqliteMaintenanceWarning(database.getStorageStats());
    if (warning) console.warn(warning);
  }
  if (config.instances.length > 1 && database.getMeta('multi_instance_cache_schema_ready')?.value !== 'true') {
    const pendingDeletions = database.getPendingAlertDeletions();
    if (pendingDeletions.length > 0) {
      throw new Error(`Cannot enable multi-instance mode while ${pendingDeletions.length} durable alert deletion job(s) remain unresolved.`);
    }
    database.clearSyncData();
    database.setMeta(RECONCILE_WINDOW_STATE_META_KEY, '[]');
    database.setMeta('multi_instance_cache_schema_ready', 'true');
  }
  const primaryInstance = config.instances[0];
  // Deletions queued by versions that did not key them by instance are the primary instance's at the
  // time. Those versions recorded it only in the cache, so it is read before the new one is recorded;
  // with a new cache it is unknown, and those deletions are stopped instead of sent to a guessed LAPI.
  const previousPrimaryId = database.wasFresh ? null : database.getMeta('multi_instance_primary_id')?.value || null;
  const legacyDeletions = database.assignLegacyAlertDeletions(previousPrimaryId, new Date().toISOString());
  if (legacyDeletions.assigned > 0) {
    console.log(`[deletion-queue] Assigned ${legacyDeletions.assigned} queued alert deletion(s) to instance "${previousPrimaryId}".`);
  }
  if (legacyDeletions.abandoned > 0) {
    console.warn(`[deletion-queue] Stopped ${legacyDeletions.abandoned} queued alert deletion(s) from an earlier version: the instance they were queued for is unknown. Delete those alerts again if needed.`);
  }
  // Those versions also kept a single instance's ongoing outage without its instance. Given it, the
  // outage continues: no second outage notification, and its recovery is reported. With the instance
  // unknown it is left, and resolved silently.
  if (previousPrimaryId) {
    database.renameActiveNotificationIncidents(LEGACY_LAPI_OUTAGE_INCIDENT_KEY, lapiOutageIncidentKey(previousPrimaryId));
  }
  database.setMeta('multi_instance_primary_id', primaryInstance.id);
  for (const instance of config.instances) {
    const key = `crowdsec_instance_url:${instance.id}`;
    const previousUrl = database.getMeta(key)?.value;
    if (previousUrl && previousUrl !== instance.lapiUrl) {
      console.warn(`CrowdSec instance "${instance.id}" changed URL from ${previousUrl} to ${instance.lapiUrl}. Verify that the immutable ID still represents the same LAPI.`);
    }
    database.setMeta(key, instance.lapiUrl);
  }
  const configuredLapiClients = options.lapiClients || new Map<string, LapiClient>();
  if (options.lapiClient) configuredLapiClients.set(primaryInstance.id, options.lapiClient);
  for (const instance of config.instances) {
    if (configuredLapiClients.has(instance.id)) continue;
    configuredLapiClients.set(instance.id, new LapiClient({
      crowdsecUrl: instance.lapiUrl,
      auth: instance.lapiAuth,
      tls: instance.lapiTls,
      simulationsEnabled: config.simulationsEnabled,
      lookbackPeriod: instance.sync.lookbackPeriod || config.lookbackPeriod,
      requestTimeoutMs: instance.sync.requestTimeoutMs || config.lapiRequestTimeoutMs,
      version: config.version,
    }));
  }
  const lapiClients = configuredLapiClients;
  const lapiClient = lapiClients.get(primaryInstance.id) || new LapiClient({
    crowdsecUrl: primaryInstance.lapiUrl,
    auth: primaryInstance.lapiAuth,
    tls: primaryInstance.lapiTls,
    simulationsEnabled: config.simulationsEnabled,
    lookbackPeriod: config.lookbackPeriod,
    requestTimeoutMs: config.lapiRequestTimeoutMs,
    version: config.version,
  });
  const checkForUpdates = options.updateChecker || createUpdateChecker({
    dockerImageRef: config.dockerImageRef,
    imageVariant: config.imageVariant,
    branch: config.branch,
    commitHash: config.commitHash,
    version: config.version,
    enabled: config.updateCheckEnabled,
  });
  const checkCrowdsecUpdates = options.crowdsecUpdateChecker || createCrowdsecUpdateChecker({
    instances: config.instances,
    prometheusTimeoutMs: config.prometheusRequestTimeoutMs,
    metricsFetchImpl: options.metricsFetchImpl,
  });
  const notificationSecretKey = resolveNotificationSecretKey(database, config.notificationSecretKey);
  const notificationSecretStore = createNotificationSecretStore(notificationSecretKey);
  const notificationOutboundGuard = createNotificationOutboundGuard({
    allowPrivateAddresses: config.notificationAllowPrivateAddresses,
  });
  const queryWorker = options.queryWorker || new DatabaseQueryWorker({
    dbPath: database.cachePath,
    timeoutMs: config.dbQueryTimeoutMs,
  });
  const analyticsQueryWorker = options.analyticsQueryWorker
    || (options.queryWorker ? queryWorker : new DatabaseQueryWorker({
      dbPath: database.cachePath,
      timeoutMs: config.dbAnalyticsQueryTimeoutMs,
      queueTimeoutMs: 30_000,
      maxWorkers: 1,
    }));
  const facetQueryWorker = options.facetQueryWorker || new DatabaseQueryWorker({
    dbPath: database.cachePath,
    timeoutMs: 5_000,
    maxWorkers: 1,
  });
  const syncWorker = options.syncWorker || new DatabaseSyncWorker({
    dbPath: database.cachePath,
    walEnabled: config.sqliteWalEnabled,
    incrementalVacuumEnabled: config.sqliteIncrementalVacuumEnabled,
    journalSizeLimitBytes: config.sqliteJournalSizeLimitBytes,
    maintenanceTimeoutMs: config.dbMaintenanceTimeoutMs,
  });
  // The sync helper only opens cache.db, so writes that touch nothing but state.db need not
  // queue behind it. A refresh holds that queue while it waits for LAPI, which would block
  // logins and settings. Anything that writes cache.db must use syncWorker.runExclusive.
  const writeState: DatabaseWrite = async (operation) => operation();
  const attackLocationResolver = options.attackLocationResolver || createAttackLocationResolver({
    dumpDirectory: config.geonamesDumpDir,
  });
  const ipGeolocator = options.ipGeolocator || createIpGeolocator({ directory: config.ipGeoDir });
  const geoEnricher = createGeoEnricher({
    instances: config.instances,
    geolocator: ipGeolocator,
    locationResolver: attackLocationResolver,
  });
  const notificationService = createNotificationService({
    sendDiscord: (destination, payload) => discordService.sendNotification(destination, payload),
    sendTelegram: (notification) => telegramService.sendNotification(notification),
    publishMqtt: (message) => mqttService.publish(message),
    checkMqttTopic: (topic) => mqttService.checkNotificationTopic(topic),
    describeTurnedOff: (type) => {
      if (type === 'discord') return discordService.describeTurnedOff();
      if (type === 'telegram') return telegramService.describeTurnedOff();
      return type === 'mqtt' ? mqttService.describeTurnedOff() : null;
    },
    database,
    queryWorker,
    writeDatabase: writeState,
    writeCache: (operation) => syncWorker.runExclusive(operation),
    fetchImpl: options.notificationFetchImpl,
    updateChecker: checkForUpdates,
    crowdsecUpdateChecker: checkCrowdsecUpdates,
    getLapiStatus: () => lapiClient.getStatus(),
    lapiInstance: { id: primaryInstance.id, name: primaryInstance.name },
    ...(config.instances.length > 1 ? {
      getLapiStatuses: () => config.instances.map((instance) => ({
        instanceId: instance.id,
        instanceName: instance.name,
        status: lapiClients.get(instance.id)!.getStatus(),
      })),
    } : {}),
    outboundGuard: notificationOutboundGuard,
    hostname: config.hostname,
    secretStore: notificationSecretStore,
    debugPayloads: config.notificationDebugPayloads,
    timeZone: config.timeZone,
    timeFormat: config.timeFormat,
    dateFormat: config.dateFormat,
    instanceAware: config.instances.length > 1,
    instances: config.instances.map((instance) => ({ id: instance.id, name: instance.name })),
    getInstancesSyncedAt: () => instanceLastUpdates,
  });
  const dashboardAuth = createDashboardAuth({
    config: config.dashboardAuth,
    database,
    basePath: config.basePath,
    instanceReadOnly: config.readOnly,
    instanceIds: config.instances.map((instance) => instance.id),
    writeDatabase: writeState,
    configEnvironmentOverrides: config.configEnvironmentOverrides,
    // The audit logger needs the auth module to name the actor, so it is created afterwards.
    recordAudit: (context, event) => auditLog.record(context, event),
  });
  const instanceAccess = createInstanceAccess(config, (context) => dashboardAuth.getSession(context));
  const auditLog = createAuditLogger({
    enabled: config.auditEnabled,
    logFile: config.auditLogFile,
    getActor: (context) => dashboardAuth.getSession(context),
  });
  const discordService = createDiscordService({
    config,
    database,
    secretStore: notificationSecretStore,
    fetchImpl: options.notificationFetchImpl || notificationOutboundGuard.fetch,
    writeDatabase: writeState,
  });
  const ctiService = createCtiService({
    config,
    database,
    secretStore: notificationSecretStore,
    fetchImpl: options.notificationFetchImpl || notificationOutboundGuard.fetch,
    writeDatabase: writeState,
  });
  const telegramService = createTelegramService({
    config,
    database,
    secretStore: notificationSecretStore,
    fetchImpl: options.notificationFetchImpl || notificationOutboundGuard.fetch,
    auth: dashboardAuth,
    auditLog,
    writeDatabase: writeState,
    handleRequest: (request, env) => app.fetch(request, env),
    isValidIpOrRange: (value) => isValidIpOrRange(value),
  });
  const mqttService = createMqttService({
    config,
    database,
    secretStore: notificationSecretStore,
    outboundGuard: notificationOutboundGuard,
    queryWorker: analyticsQueryWorker,
    writeDatabase: writeState,
    isComplete: (instanceIds) => cache.isInitialized
      && instanceIds.every((id) => !historicalInstanceSyncPending.has(id) && syncService.isHistoryComplete(id)),
    acquireRead: () => acquirePublishedRevisionRead(),
    open: options.mqttOpen,
  });

  const app = new Hono();
  const distRoot = options.distRoot || path.resolve(process.cwd(), 'dist/client');
  const staticFiles = [
    '/logo.svg',
    '/logo-sidebar.png',
    '/favicon.ico',
    '/robots.txt',
    '/world-50m.json',
    '/favicon-96x96.png',
    '/apple-touch-icon.png',
    '/android-chrome-192x192.png',
    '/android-chrome-512x512.png',
  ];

  const syncStatus: SyncStatus = {
    isSyncing: false,
    progress: 0,
    message: '',
    startedAt: null,
    completedAt: null,
    state: 'idle',
    errors: [],
  };
  const instanceSyncStatuses = new Map(config.instances.map((instance) => [instance.id, instance.id === primaryInstance.id
    ? syncStatus
    : ({ isSyncing: false, progress: 0, message: '', startedAt: null, completedAt: null, state: 'idle', errors: [] } satisfies SyncStatus)]));

  function aggregateLapiStatus(instances: RuntimeConfig['instances'] = config.instances): LapiHealthStatus {
    return lapiConnectionStatus(instances, lapiClients);
  }

  function instanceName(instanceId: string): string {
    return config.instances.find((instance) => instance.id === instanceId)?.name || instanceId;
  }

  function withInstanceName<T extends { instance_id?: string; instance_name?: string }>(record: T): T {
    const instanceId = record.instance_id || primaryInstance.id;
    return { ...record, instance_id: instanceId, instance_name: instanceName(instanceId) };
  }

  const cache: CacheState = {
    isInitialized: options.initialCacheState?.isInitialized ?? false,
    isComplete: options.initialCacheState?.isComplete ?? false,
    lastUpdate: options.initialCacheState?.lastUpdate ?? null,
  };
  const statistics = new StatisticsService({
    config, database, sync: syncWorker, ready: () => cache.isInitialized,
    complete: () => cache.isComplete && ![...instanceSyncStatuses.values()].some((status) => status.state === 'partial' || status.state === 'failed'),
    busy: () => [...instanceSyncStatuses.values()].some((status) => status.isSyncing),
  });
  const instanceLastUpdates = new Map(config.instances.map((instance) => [
    instance.id,
    instance.id === primaryInstance.id ? cache.lastUpdate : null,
  ]));
  // End of the newest LAPI window each instance's cache holds, as health checks
  // report it. Unlike instanceLastUpdates, the delta cursor, a historical sync
  // never moves it past a window that failed.
  const instanceCoverage = new Map<string, string | null>(instanceLastUpdates);
  // Keep the LAPI cursor separate from the timestamp exposed to clients. The
  // cursor marks the authoritative end of the fetched window, while this value
  // only advances after all post-import maintenance is complete and the new
  // data is safe for every API consumer to read.
  let cacheRefreshCompletedAt = options.initialCacheState?.lastUpdate ?? null;
  const cacheUpdateListeners = new Set<(updatedAt: string, instanceIds: string[]) => void>();
  const configChangeListeners = new Set<(instanceIds: string[]) => void>();
  const facetResponseCache = new Map<string, FacetResponse>();
  let facetCacheVersion = 0;

  function publishCacheUpdate(updatedAt: string, instanceIds = [primaryInstance.id]): void {
    for (const listener of cacheUpdateListeners) {
      try {
        listener(updatedAt, instanceIds);
      } catch (error) {
        console.error('Cache update listener failed:', error);
      }
    }
  }
  /** Publishes a cache change made outside a sync as a new revision, so open pages refetch. */
  function publishCacheChange(instanceIds: string[]): void {
    const revision = new Date().toISOString();
    cacheRefreshCompletedAt = revision;
    publishCacheUpdate(revision, instanceIds);
  }
  /** Tells open pages to reload the config, but not their data. */
  function publishConfigChange(instanceIds: string[]): void {
    for (const listener of configChangeListeners) {
      try {
        listener(instanceIds);
      } catch (error) {
        console.error('Config change listener failed:', error);
      }
    }
  }
  const dashboardStatsCaches = new Map<string, DashboardStatsCache>();
  let dashboardStatsCacheVersion = 0;
  let dashboardStatsResponseVersion = 0;
  const dashboardStatsScopeVersions = new Map<string, number>([
    ['all', 0],
    ...config.instances.map((instance) => [instance.id, 0] as const),
  ]);
  const dashboardStatsReadyPublishedKeys = new Set<string>();
  const dashboardStatsResponseCache = new Map<string, DashboardStatsResponse>();
  const dashboardStatsResponseValidUntil = new Map<string, number>();
  const staleDashboardStatsResponseCache = new Map<string, DashboardStatsResponse>();
  const dashboardStatsIndexPromises = new Map<string, Promise<DashboardStatsCache>>();
  const dashboardStatsResponsePromises = new Map<string, Promise<DashboardStatsResponse>>();
  let lastDashboardStatsFilters: DashboardStatsFilters | null = null;
  let lastDashboardStatsRequestedAt = 0;
  const publishedRevisionLock = new PublishedRevisionLock(
    Math.max(config.dbQueryTimeoutMs, config.dbAnalyticsQueryTimeoutMs) + 30_000,
  );
  const acquirePublishedRevisionRead = () => publishedRevisionLock.acquireRead();
  const acquirePublishedRevisionWrite = () => publishedRevisionLock.acquireWrite();
  const onDemandRefreshPreparedContextKey = 'onDemandRefreshPrepared';

  const persistedConfig = loadPersistedConfig(database);
  // Values set by the application config win over values saved in Settings.
  const savedRefreshIntervalMs = config.refreshIntervalManaged ? undefined : persistedConfig.refresh_interval_ms;
  const savedManualRefreshEnabled = config.manualRefreshEnabledManaged ? undefined : persistedConfig.manual_refresh_enabled;
  let refreshIntervalMs = savedRefreshIntervalMs ?? config.refreshIntervalMs;
  let manualRefreshEnabled = savedManualRefreshEnabled ?? config.manualRefreshEnabled;
  let ipInspectorEnabled = config.ipInspectorEnabledManaged ? config.ipInspectorEnabled : loadIpInspectorEnabled(database);
  // The config endpoint stays available while a fresh cache builds its large
  // SQLite indexes. Keep this tiny preference in memory so startup polling
  // never contends with the index writer (notably when WAL is disabled).
  let metricsSidebarVisible = config.metricsSidebarVisibleManaged
    ? config.metricsSidebarVisible
    : loadMetricsSidebarVisible(database);
  let allowlistsSidebarVisible = config.allowlistsSidebarVisibleManaged
    ? config.allowlistsSidebarVisible
    : loadAllowlistsSidebarVisible(database);
  let statisticsSidebarVisible = config.statisticsSidebarVisibleManaged
    ? config.statisticsSidebarVisible
    : loadStatisticsSidebarVisible(database);
  let manualDecisionScenarios = loadManualDecisionScenarios(database);
  // A duration set by the application config wins over one saved in Settings.
  let manualDecisionDefaultDuration = config.manualDecisionDefaultDuration
    ?? loadManualDecisionDefaultDuration(database)
    ?? DEFAULT_MANUAL_DECISION_DURATION;
  const reconcileConfigFingerprint = crypto.createHash('sha256').update(JSON.stringify({
    lookbackMs: config.lookbackMs,
    reconcileWindowMs: config.reconcileWindowMs,
    alertFilterMode: config.alertFilterMode,
    alertIncludeOrigins: config.alertIncludeOrigins,
    alertExcludeOrigins: config.alertExcludeOrigins,
    alertIncludeCapi: config.alertIncludeCapi,
    alertIncludeOriginEmpty: config.alertIncludeOriginEmpty,
    alertExcludeOriginEmpty: config.alertExcludeOriginEmpty,
    legacyAlertOrigins: config.legacyAlertOrigins,
    legacyAlertExtraScenarios: config.legacyAlertExtraScenarios,
    simulationsEnabled: config.simulationsEnabled,
  })).digest('hex');
  // Every instance reconciles its own LAPI windows. LAPI filters alerts by
  // started_at, so long-running buckets are created after the delta cursor
  // has already passed their start and only a window reconcile finds them.
  const reconcileWindowStates = new Map(config.instances.map((instance) => [
    instance.id,
    loadReconcileWindowState(instance.id),
  ]));
  let initializationPromise: Promise<SyncHistorySummary | null> | null = null;
  const initialHistorySyncs = new Set(config.instances.map((instance) => instance.id));
  let lastRequestTime = Date.now();
  let schedulerTimeout: ReturnType<typeof setTimeout> | null = null;
  let nextRefreshAt: string | null = null;
  let isSchedulerRunning = false;
  let stopped = false;
  let bootstrapRetryTimeout: ReturnType<typeof setTimeout> | null = null;
  let bootstrapPromise: Promise<boolean> | null = null;
  let bootstrapSource: string | null = null;
  let bootstrapWaitLogged = false;
  let cacheRefreshPromise: Promise<void> | null = null;
  let pendingAlertDeletionTimeout: ReturnType<typeof setTimeout> | null = null;
  let pendingAlertDeletionPromise: Promise<void> | null = null;
  let pendingAlertDeletionRerunRequested = false;
  let pendingAlertDeletionStopped = false;
  const instanceRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const instanceRefreshPromises = new Map<string, Promise<string | null>>();
  const historicalInstanceSyncPending = new Set<string>();
  const instanceNetworkWaiters: Array<() => void> = [];
  let activeInstanceNetworkSyncs = 0;
  const maxConcurrentInstanceNetworkSyncs = 2;

  /** Sync state and cache coverage of every instance, for the public readiness check. */
  function lapiSyncHealth(): Map<string, LapiHealthSync> {
    const aggregate = aggregateHistoricalSyncStatus();
    const states = aggregate.instances
      ? new Map(aggregate.instances.map((instance) => [instance.instance_id, instance.state]))
      : new Map([[primaryInstance.id, aggregate.state]]);
    return new Map(config.instances.map((instance) => [instance.id, {
      sync_state: states.get(instance.id) ?? 'idle',
      synced_through: instanceCoverage.get(instance.id) ?? null,
    }]));
  }

  /** Sync status of the given instances; a limited user only learns about their own instances. */
  function aggregateHistoricalSyncStatus(scope: RuntimeConfig['instances'] = config.instances): SyncStatus {
    if (config.instances.length === 1) return { ...syncStatus, allowlists: allowlistService?.getSyncProgress(primaryInstance.id) };

    const limited = scope.length !== config.instances.length;
    const instances = scope.map((instance) => {
      const status = instanceSyncStatuses.get(instance.id) || syncStatus;
      const waiting = historicalInstanceSyncPending.has(instance.id) && !status.isSyncing;
      const primaryCacheReady = instance.id === primaryInstance.id
        && !historicalInstanceSyncPending.has(instance.id)
        && !status.isSyncing
        && cache.isInitialized
        && status.state === 'idle';
      return {
        instance_id: instance.id,
        instance_name: instance.name,
        icon: instance.icon,
        isSyncing: status.isSyncing,
        progress: waiting ? 0 : primaryCacheReady ? 100 : status.progress,
        message: waiting ? '' : status.message,
        startedAt: waiting ? null : status.startedAt,
        completedAt: waiting ? null : primaryCacheReady ? cache.lastUpdate : status.completedAt,
        state: waiting ? 'idle' as const : primaryCacheReady ? 'complete' as const : status.state,
        errors: [...(status.errors || [])],
        allowlists: allowlistService?.getSyncProgress(instance.id),
      };
    });
    const isSyncing = limited
      ? instances.some((instance) => instance.isSyncing || historicalInstanceSyncPending.has(instance.instance_id))
      : syncStatus.isSyncing || historicalInstanceSyncPending.size > 0;
    const errors = instances.flatMap((instance) => (instance.errors || []).map(
      (error) => `${instance.instance_name}: ${error}`,
    ));
    const settledStates = instances.map((instance) => instance.state);
    const completedAtValues = instances
      .map((instance) => instance.completedAt)
      .filter((value): value is string => Boolean(value));
    const startedAtValues = instances
      .map((instance) => instance.startedAt)
      .filter((value): value is string => Boolean(value));
    const state = isSyncing
      ? 'syncing'
      : settledStates.every((candidate) => candidate === 'complete')
        ? 'complete'
        : settledStates.every((candidate) => candidate === 'failed')
          ? 'failed'
          : settledStates.some((candidate) => candidate === 'failed' || candidate === 'partial')
            ? 'partial'
            : syncStatus.state;

    return {
      isSyncing,
      progress: Math.round(instances.reduce((total, instance) => total + instance.progress, 0) / instances.length),
      // The primary instance's message may describe an instance a limited user cannot see.
      message: isSyncing ? '' : limited ? (instances.length === 1 ? instances[0].message : '') : syncStatus.message,
      startedAt: startedAtValues.sort()[0] || null,
      completedAt: isSyncing ? null : completedAtValues.sort().at(-1) || null,
      state,
      errors,
      instances,
    };
  }

  async function withInstanceNetworkSlot<T>(operation: () => Promise<T>): Promise<T> {
    if (activeInstanceNetworkSyncs >= maxConcurrentInstanceNetworkSyncs) {
      await new Promise<void>((resolve) => instanceNetworkWaiters.push(resolve));
    }
    activeInstanceNetworkSyncs += 1;
    try {
      return await operation();
    } finally {
      activeInstanceNetworkSyncs -= 1;
      instanceNetworkWaiters.shift()?.();
    }
  }

  function getInstanceSyncRuntime(instanceId: string): InstanceSyncRuntime {
    const instance = config.instances.find((candidate) => candidate.id === instanceId);
    const client = lapiClients.get(instanceId);
    const status = instanceSyncStatuses.get(instanceId);
    if (!instance || !client || !status) throw new Error(`Unknown CrowdSec instance ${instanceId}`);
    return {
      instanceId,
      instanceName: instance.name,
      client,
      status,
      lookbackMs: instance.sync.lookbackPeriod
        ? parseLookbackToMs(instance.sync.lookbackPeriod)
        : config.lookbackMs,
      chunkSizeMs: instance.sync.alertSyncChunkMs ?? config.alertSyncChunkMs,
      minChunkSizeMs: instance.sync.alertSyncMinChunkMs ?? config.alertSyncMinChunkMs,
      requestTimeoutMs: instance.sync.requestTimeoutMs ?? config.lapiRequestTimeoutMs,
      reconcileWindowMs: instance.sync.reconcileWindowMs ?? config.reconcileWindowMs,
      reconcileRecentAgeMs: instance.sync.reconcileRecentAgeMs ?? config.reconcileRecentAgeMs,
      reconcileRecentIntervalMs: instance.sync.reconcileRecentIntervalMs ?? config.reconcileRecentIntervalMs,
      reconcileActiveIntervalMs: instance.sync.reconcileActiveIntervalMs ?? config.reconcileActiveIntervalMs,
      reconcileOldIntervalMs: instance.sync.reconcileOldIntervalMs ?? config.reconcileOldIntervalMs,
      reconcileWindowsPerRefresh: instance.sync.reconcileWindowsPerRefresh ?? config.reconcileWindowsPerRefresh,
    };
  }

  function emptyReconcileWindowState(): ReconcileWindowState {
    return {
      version: 1,
      configFingerprint: reconcileConfigFingerprint,
      headLastSuccess: 0,
      windows: {},
    };
  }

  function reconcileWindowStateMetaKey(instanceId: string): string {
    // The primary keeps the original key so existing state survives upgrades.
    return instanceId === primaryInstance.id
      ? RECONCILE_WINDOW_STATE_META_KEY
      : `${RECONCILE_WINDOW_STATE_META_KEY}:${instanceId}`;
  }

  function getReconcileWindowState(instanceId = primaryInstance.id): ReconcileWindowState {
    let current = reconcileWindowStates.get(instanceId);
    if (!current) {
      current = emptyReconcileWindowState();
      reconcileWindowStates.set(instanceId, current);
    }
    return current;
  }

  function setReconcileWindowState(nextState: ReconcileWindowState, instanceId = primaryInstance.id): void {
    reconcileWindowStates.set(instanceId, nextState);
  }

  function loadReconcileWindowState(instanceId: string): ReconcileWindowState {
    try {
      const value = database.getMeta(reconcileWindowStateMetaKey(instanceId))?.value;
      if (!value) return emptyReconcileWindowState();
      const parsed = JSON.parse(value) as Partial<ReconcileWindowState>;
      if (
        parsed.version !== 1
        || parsed.configFingerprint !== reconcileConfigFingerprint
        || typeof parsed.headLastSuccess !== 'number'
        || !parsed.windows
        || typeof parsed.windows !== 'object'
      ) {
        return emptyReconcileWindowState();
      }
      return parsed as ReconcileWindowState;
    } catch {
      return emptyReconcileWindowState();
    }
  }

  function saveReconcileWindowState(
    nextState?: ReconcileWindowState,
    instanceId = primaryInstance.id,
  ): Promise<void> {
    return syncWorker.setMeta(
      reconcileWindowStateMetaKey(instanceId),
      JSON.stringify(nextState ?? getReconcileWindowState(instanceId)),
    );
  }

  async function resetReconcileWindowState(): Promise<void> {
    for (const instance of config.instances) {
      const nextState = emptyReconcileWindowState();
      await saveReconcileWindowState(nextState, instance.id);
      setReconcileWindowState(nextState, instance.id);
    }
  }

  // Bump to force one full resynchronization after a release changes what the
  // cache stores for already-synchronized LAPI rows.
  const SYNC_WATERMARK_FORMAT = 2;
  // Instances whose cached history is known to be complete in this process.
  // Only these advance their persisted watermark; a partial import keeps the
  // previous one so a restart retries the missing range.
  const syncWatermarkEligible = new Set<string>();
  const syncWatermarkFingerprints = new Map<string, string>();

  function syncWatermarkMetaKey(instanceId: string): string {
    return instanceId === primaryInstance.id
      ? SYNC_WATERMARK_META_KEY
      : `${SYNC_WATERMARK_META_KEY}:${instanceId}`;
  }

  function syncWatermarkFingerprint(instanceId: string): string {
    let fingerprint = syncWatermarkFingerprints.get(instanceId);
    if (fingerprint) return fingerprint;
    const instance = config.instances.find((candidate) => candidate.id === instanceId);
    const runtime = getInstanceSyncRuntime(instanceId);
    fingerprint = crypto.createHash('sha256').update(JSON.stringify({
      format: SYNC_WATERMARK_FORMAT,
      // Covers the global lookback, reconcile window, alert filters and
      // simulation mode, so the reconcile state is valid whenever this is.
      reconcileConfigFingerprint,
      instanceId,
      lapiUrl: instance?.lapiUrl ?? null,
      lookbackMs: runtime.lookbackMs,
      reconcileWindowMs: runtime.reconcileWindowMs,
    })).digest('hex');
    syncWatermarkFingerprints.set(instanceId, fingerprint);
    return fingerprint;
  }

  function loadSyncWatermark(instanceId: string): { syncedThrough: number } | { invalid: string } {
    try {
      const value = database.getMeta(syncWatermarkMetaKey(instanceId))?.value;
      if (!value) return { invalid: 'no sync watermark' };
      const parsed = JSON.parse(value) as { version?: unknown; fingerprint?: unknown; syncedThrough?: unknown };
      if (parsed.version !== 1 || typeof parsed.syncedThrough !== 'number' || !Number.isFinite(parsed.syncedThrough)) {
        return { invalid: 'unreadable sync watermark' };
      }
      if (parsed.fingerprint !== syncWatermarkFingerprint(instanceId)) {
        return { invalid: 'sync configuration changed' };
      }
      return { syncedThrough: parsed.syncedThrough };
    } catch {
      return { invalid: 'unreadable sync watermark' };
    }
  }

  function saveSyncWatermark(instanceId: string, syncedThrough: number): Promise<void> {
    return syncWorker.setMeta(syncWatermarkMetaKey(instanceId), JSON.stringify({
      version: 1,
      fingerprint: syncWatermarkFingerprint(instanceId),
      syncedThrough,
    }));
  }

  // Persists the watermark only while the instance's history is complete.
  // Callers run it inside the refresh transaction, so it commits atomically
  // with the rows it describes.
  async function advanceSyncWatermark(instanceId: string, syncedThrough: number): Promise<void> {
    if (!syncWatermarkEligible.has(instanceId)) return;
    await saveSyncWatermark(instanceId, syncedThrough);
  }

  async function clearSyncWatermark(instanceId: string): Promise<void> {
    syncWatermarkEligible.delete(instanceId);
    await syncWorker.setMeta(syncWatermarkMetaKey(instanceId), '');
  }

  console.log(`Cache Configuration:
  Lookback Period: ${config.lookbackPeriod} (${config.lookbackMs}ms)
  Refresh Interval: ${getIntervalName(refreshIntervalMs)} (${describeSettingSource(config.refreshIntervalManaged, savedRefreshIntervalMs)})
  Manual Refresh: ${manualRefreshEnabled ? 'Enabled' : 'Disabled'} (${describeSettingSource(config.manualRefreshEnabledManaged, savedManualRefreshEnabled)})
  LAPI Request Timeout: ${getIntervalName(config.lapiRequestTimeoutMs)}
  Alert Sync Chunk: ${getIntervalName(config.alertSyncChunkMs)}
  Alert Sync Min Chunk: ${getIntervalName(config.alertSyncMinChunkMs)}
  Reconcile Window: ${getIntervalName(config.reconcileWindowMs)}
  Recent Reconcile: ${getIntervalName(config.reconcileRecentIntervalMs)} for ${getIntervalName(config.reconcileRecentAgeMs)}
  Active Reconcile: ${getIntervalName(config.reconcileActiveIntervalMs)}
  Older Reconcile: ${getIntervalName(config.reconcileOldIntervalMs)}
  Reconcile Windows Per Refresh: ${config.reconcileWindowsPerRefresh}
  Machine Heartbeat: ${config.heartbeatIntervalMs > 0 ? getIntervalName(config.heartbeatIntervalMs) : 'Disabled'}
  Deletion Queue Maximum Age: ${config.deletionQueueMaxAgeMs > 0 ? getIntervalName(config.deletionQueueMaxAgeMs) : 'Disabled'}
  Prometheus Metrics: ${config.prometheusUrl ? `Enabled (${config.prometheusUrl})` : 'Disabled'}
  Auth Mode: ${config.crowdsecAuthMode}
  Simulations: ${config.simulationsEnabled ? 'Enabled' : 'Disabled'}
  Alert Filter Mode: ${config.alertFilterMode}
  Alert Include Origins: ${config.alertIncludeOrigins.length > 0 ? config.alertIncludeOrigins.join(', ') : 'Disabled'}
  Alert Exclude Origins: ${config.alertExcludeOrigins.length > 0 ? config.alertExcludeOrigins.join(', ') : 'Disabled'}
  Alert Include CAPI: ${config.alertIncludeCapi ? 'Enabled' : 'Disabled'}
  Alert Include Origin Empty: ${config.alertIncludeOriginEmpty ? 'Enabled' : 'Disabled'}
  Alert Exclude Origin Empty: ${config.alertExcludeOriginEmpty ? 'Enabled' : 'Disabled'}
  Bootstrap Retry: ${config.bootstrapRetryEnabled ? getIntervalName(config.bootstrapRetryDelayMs) : 'Disabled'}
  Startup Sync: ${config.fullResyncOnStartup ? 'Full resync' : 'Resume from last sync'}
  Decisions Beyond Lookback: ${config.reconcileDecisionsBeyondLookback ? `Reconciled every ${getIntervalName(config.reconcileActiveIntervalMs)}` : 'Reconciled on startup and full refresh'}
  Notification Secret Storage: Encrypted (${config.notificationSecretKey ? 'configured key' : 'auto-generated key'})
  Notification Private Destinations: ${config.notificationAllowPrivateAddresses ? 'Allowed' : 'Blocked'}
  Time Zone: ${config.timeZone || 'Browser local'}
  Time Format: ${config.timeFormat}
  Date Format: ${config.dateFormat}
  Dashboard Auth: ${dashboardAuth.enabled ? 'Enabled' : 'Disabled'}
  Dashboard OIDC: ${dashboardAuth.oidcEnabled ? 'Enabled' : 'Disabled'}
  Read-only Mode: ${config.readOnly ? 'Enabled' : 'Disabled'}
  Audit Log: ${config.auditEnabled ? `Enabled${config.auditLogFile ? ` (file: ${config.auditLogFile})` : ''}` : 'Disabled'}
`);

  if (!lapiClient.hasAuthConfig()) {
    console.warn(
      'WARNING: CrowdSec LAPI authentication is not configured. Configure instances[].lapi.auth in the application YAML (recommended), or use the legacy CrowdSec authentication environment variables.',
    );
  }

  const queryServiceState = {
    facetResponseCache,
    get facetCacheVersion() { return facetCacheVersion; },
    set facetCacheVersion(value: number) { facetCacheVersion = value; },
    dashboardStatsCaches,
    get dashboardStatsCacheVersion() { return dashboardStatsCacheVersion; },
    set dashboardStatsCacheVersion(value: number) { dashboardStatsCacheVersion = value; },
    get dashboardStatsResponseVersion() { return dashboardStatsResponseVersion; },
    set dashboardStatsResponseVersion(value: number) { dashboardStatsResponseVersion = value; },
    dashboardStatsScopeVersions,
    dashboardStatsReadyPublishedKeys,
    dashboardStatsResponseCache,
    dashboardStatsResponseValidUntil,
    staleDashboardStatsResponseCache,
    dashboardStatsIndexPromises,
    dashboardStatsResponsePromises,
    get cacheRefreshCompletedAt() { return cacheRefreshCompletedAt; },
    get lastDashboardStatsFilters() { return lastDashboardStatsFilters; },
    get lastDashboardStatsRequestedAt() { return lastDashboardStatsRequestedAt; },
    get refreshIntervalMs() { return refreshIntervalMs; },
  };
  const {
    hydrateAlertWithDecisions,
    hydrateAlertsBatch,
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
    alertLocationKey,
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
  } = createQueryService({
    state: queryServiceState,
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
    compileAlertSearch,
    compileDecisionSearch,
    compileSearchNodeSql,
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
  });

  let syncService: any;
  // Created after the sync service, whose refreshes also refresh cached allowlists.
  let allowlistService: AllowlistService;

  const deletionServiceState = {
    get pendingAlertDeletionTimeout() { return pendingAlertDeletionTimeout; },
    set pendingAlertDeletionTimeout(value: ReturnType<typeof setTimeout> | null) { pendingAlertDeletionTimeout = value; },
    get pendingAlertDeletionPromise() { return pendingAlertDeletionPromise; },
    set pendingAlertDeletionPromise(value: Promise<void> | null) { pendingAlertDeletionPromise = value; },
    get pendingAlertDeletionRerunRequested() { return pendingAlertDeletionRerunRequested; },
    set pendingAlertDeletionRerunRequested(value: boolean) { pendingAlertDeletionRerunRequested = value; },
    get pendingAlertDeletionStopped() { return pendingAlertDeletionStopped; },
    set pendingAlertDeletionStopped(value: boolean) { pendingAlertDeletionStopped = value; },
  };
  const {
    normalizeDeleteIds,
    validateInstanceEntityRefs,
    groupInstanceEntityRefs,
    normalizeNotificationIds,
    isValidIpOrRange,
    isPermissionError,
    getLapiErrorMessage,
    toFailure,
    deleteAlertFromLapi,
    deleteDecisionFromLapi,
    createDeleteResult,
    clearPendingAlertDeletionTimeout,
    getBlockedAlertDeletions,
    processPendingAlertDeletions,
    deleteAlertsByIds,
    deleteAlertsByRefs,
    deleteDecisionsByIds,
    removeDeletedDecisionsFromCache,
    expireDecisionsByValueOnInstance,
    handleApiError,
  } = createDeletionService({
    state: deletionServiceState,
    IPV4_RE,
    IPV6_RE,
    config,
    createSqlWhere,
    database,
    getAlertSourceValue,
    getIntervalName,
    invalidateDashboardStatsCache,
    lapiClient,
    lapiClients,
    normalizeAlertDetail,
    publishCacheChange,
    publishConfigChange,
    queryWorker,
    runNotificationEvaluation: (...args: any[]) => syncService.runNotificationEvaluation(...args),
    syncWorker,
    updateCacheDelta: (...args: any[]) => syncService.updateCacheDelta(...args),
  });

  const syncServiceState = {
    get stopped() { return stopped; },
    getReconcileWindowState,
    setReconcileWindowState,
    get initializationPromise() { return initializationPromise; },
    set initializationPromise(value: Promise<SyncHistorySummary | null> | null) { initializationPromise = value; },
    get cacheRefreshCompletedAt() { return cacheRefreshCompletedAt; },
    set cacheRefreshCompletedAt(value: string | null) { cacheRefreshCompletedAt = value; },
    get cacheRefreshPromise() { return cacheRefreshPromise; },
    set cacheRefreshPromise(value: Promise<void> | null) { cacheRefreshPromise = value; },
    get bootstrapRetryTimeout() { return bootstrapRetryTimeout; },
    set bootstrapRetryTimeout(value: ReturnType<typeof setTimeout> | null) { bootstrapRetryTimeout = value; },
    get bootstrapPromise() { return bootstrapPromise; },
    set bootstrapPromise(value: Promise<boolean> | null) { bootstrapPromise = value; },
    get bootstrapSource() { return bootstrapSource; },
    set bootstrapSource(value: string | null) { bootstrapSource = value; },
    get bootstrapWaitLogged() { return bootstrapWaitLogged; },
    set bootstrapWaitLogged(value: boolean) { bootstrapWaitLogged = value; },
    get lastRequestTime() { return lastRequestTime; },
    set lastRequestTime(value: number) { lastRequestTime = value; },
    get schedulerTimeout() { return schedulerTimeout; },
    set schedulerTimeout(value: ReturnType<typeof setTimeout> | null) { schedulerTimeout = value; },
    get nextRefreshAt() { return nextRefreshAt; },
    set nextRefreshAt(value: string | null) { nextRefreshAt = value; },
    get isSchedulerRunning() { return isSchedulerRunning; },
    set isSchedulerRunning(value: boolean) { isSchedulerRunning = value; },
    get activeInstanceNetworkSyncs() { return activeInstanceNetworkSyncs; },
    set activeInstanceNetworkSyncs(value: number) { activeInstanceNetworkSyncs = value; },
    get refreshIntervalMs() { return refreshIntervalMs; },
    set refreshIntervalMs(value: number) { refreshIntervalMs = value; },
  };
  syncService = createSyncService({
    state: syncServiceState,
    syncAllowlists: (instanceIds: string[]) => allowlistService.syncInstances(instanceIds),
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
    primaryInstance,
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
    syncStatus,
    syncWorker,
    toDuration,
    usesSingleScopeAlertQuery,
    withInstanceName,
    withInstanceNetworkSlot,
  });
  const {
    runNotificationEvaluation,
    withoutNotificationEvaluation,
    syncHistory,
    syncAlertWindow,
    planDueReconcileWindows,
    recordReconcileWindowSuccess,
    runPlannedReconcileWindows,
    finishReconcilePlan,
    updateCacheDelta,
    refreshLatestWindow,
    refreshFullHistory,
    runConsistentDatabaseRefresh,
    updateCache,
    prepareReadCache,
    prepareOnDemandRefresh,
    ensureBootstrapReady,
    startRefreshScheduler,
    stopRefreshScheduler,
    startHeartbeatScheduler,
    stopHeartbeatScheduler,
    activityTrackerMiddleware,
    ensureAuth,
  } = syncService;

  app.use('*', compress());
  app.use('*', async (context, next) => {
    const cspNonce = crypto.randomBytes(16).toString('base64');
    (context as HonoContext).set('cspNonce', cspNonce);
    await next();
    context.header('X-Content-Type-Options', 'nosniff');
    context.header('X-Frame-Options', 'DENY');
    context.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    context.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    // Handlers serving user-supplied content (e.g. the branding logo) set a
    // stricter policy and their own caching; keep those intact.
    if (!context.res.headers.has('Content-Security-Policy')) {
      context.header(
        'Content-Security-Policy',
        `default-src 'self'; base-uri 'self'; connect-src 'self'; font-src 'self' data:; form-action 'self'; frame-ancestors 'none'; img-src 'self' data:; object-src 'none'; script-src 'self' 'nonce-${cspNonce}'; style-src 'self' 'unsafe-inline'; worker-src 'self' blob:`,
      );
    }
    const pathname = new URL(context.req.url).pathname;
    const apiPrefix = `${config.basePath}/api/`;
    if ((pathname.startsWith(apiPrefix) || pathname === `${config.basePath}/api`) && !context.res.headers.has('Cache-Control')) {
      context.header('Cache-Control', 'private, no-store');
      context.header('Pragma', 'no-cache');
      context.header('Expires', '0');
    }
  });

  app.use(`${config.basePath}/api/*`, bodyLimit({
    maxSize: API_BODY_LIMIT_BYTES,
    onError: (context) => context.json({ error: 'Request body is too large' }, 413),
  }));
  app.use(`${config.basePath}/api/*`, async (context, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(context.req.method) && !isRequestOriginAllowed(context)) {
      return context.json({ error: 'Cross-origin request rejected' }, 403);
    }
    await next();
  });
  app.use('*', activityTrackerMiddleware);

  registerHealthRoutes({ app, basePath: config.basePath, instances: config.instances, lapiClients, syncHealth: lapiSyncHealth });
  dashboardAuth.registerRoutes(app);
  registerSavedFilterRoutes({
    app,
    basePath: config.basePath,
    database,
    auth: dashboardAuth,
    writeDatabase: writeState,
  });

  const ensureCanManageEnforcement = (context: HonoContext) => {
    if (dashboardAuth.getPermissions(context).can_manage_enforcement) return null;
    return context.json({ error: 'Read-only mode is enabled', code: 'READ_ONLY' }, 403);
  };

  const ensureCanManageSettings = (context: HonoContext) => {
    if (dashboardAuth.getPermissions(context).can_manage_settings) return null;
    return context.json({ error: 'Read-only mode is enabled', code: 'READ_ONLY' }, 403);
  };

  // Removing a single decision is the one enforcement action operators may take.
  const ensureCanDeleteDecision = (context: HonoContext) => {
    if (dashboardAuth.getPermissions(context).can_delete_decision) return null;
    return context.json({ error: 'Read-only mode is enabled', code: 'READ_ONLY' }, 403);
  };

  registerBrandingRoutes({
    app,
    basePath: config.basePath,
    database,
    auth: dashboardAuth,
    ensureCanManageSettings,
    writeDatabase: writeState,
  });

  registerDiscordRoutes({
    app,
    basePath: config.basePath,
    service: discordService,
    auth: dashboardAuth,
    auditLog,
    ensureCanManageSettings,
  });

  registerCtiRoutes({
    app,
    basePath: config.basePath,
    database,
    writeDatabase: writeState,
    service: ctiService,
    auth: dashboardAuth,
    auditLog,
    instanceAccess,
    isIpInspectorEnabled: () => ipInspectorEnabled,
    ensureCanManageSettings,
  });

  registerTelegramRoutes({
    app,
    basePath: config.basePath,
    service: telegramService,
    database,
    auth: dashboardAuth,
    auditLog,
    ensureCanManageSettings,
    writeDatabase: writeState,
  });

  registerMqttRoutes({
    app,
    basePath: config.basePath,
    service: mqttService,
    auth: dashboardAuth,
    auditLog,
    ensureCanManageSettings,
  });

  registerExternalLinkRoutes({
    app,
    basePath: config.basePath,
    database,
    auth: dashboardAuth,
    instanceAccess,
    configuredInstanceIds: () => config.instances.map((instance) => instance.id),
    ensureCanManageSettings,
    writeDatabase: writeState,
  });

  const ensurePublishedRevisionRead = async (context: HonoContext, next: HonoNext) => {
    if (refreshIntervalMs === 0 && !isBackgroundRead(context)) {
      await updateCache({ skipIfBusy: true });
      context.set(onDemandRefreshPreparedContextKey, true);
    }
    const releaseRevision = await acquirePublishedRevisionRead();
    try {
      await next();
    } finally {
      releaseRevision();
    }
  };

  const apiRouteState = {
    get refreshIntervalMs() { return refreshIntervalMs; },
    set refreshIntervalMs(value: number) { refreshIntervalMs = value; },
    get manualRefreshEnabled() { return manualRefreshEnabled; },
    set manualRefreshEnabled(value: boolean) { manualRefreshEnabled = value; },
    get ipInspectorEnabled() { return ipInspectorEnabled; },
    set ipInspectorEnabled(value: boolean) { ipInspectorEnabled = value; },
    get metricsSidebarVisible() { return metricsSidebarVisible; },
    set metricsSidebarVisible(value: boolean) { metricsSidebarVisible = value; },
    get allowlistsSidebarVisible() { return allowlistsSidebarVisible; },
    set allowlistsSidebarVisible(value: boolean) { allowlistsSidebarVisible = value; },
    get statisticsSidebarVisible() { return statisticsSidebarVisible; },
    set statisticsSidebarVisible(value: boolean) { statisticsSidebarVisible = value; },
    get manualDecisionScenarios() { return manualDecisionScenarios; },
    set manualDecisionScenarios(value: string[]) { manualDecisionScenarios = value; },
    get manualDecisionDefaultDuration() { return manualDecisionDefaultDuration; },
    set manualDecisionDefaultDuration(value: string) { manualDecisionDefaultDuration = value; },
    get cacheRefreshCompletedAt() { return cacheRefreshCompletedAt; },
    set cacheRefreshCompletedAt(value: string | null) { cacheRefreshCompletedAt = value; },
    cache,
    initialHistorySyncs,
    instanceLastUpdates,
    instanceCoverage,
    syncWatermarkEligible,
    staleDashboardStatsResponseCache,
    get lastDashboardStatsFilters() { return lastDashboardStatsFilters; },
    set lastDashboardStatsFilters(value: DashboardStatsFilters | null) { lastDashboardStatsFilters = value; },
    get lastDashboardStatsRequestedAt() { return lastDashboardStatsRequestedAt; },
    set lastDashboardStatsRequestedAt(value: number) { lastDashboardStatsRequestedAt = value; },
    historicalInstanceSyncPending,
    get nextRefreshAt() { return nextRefreshAt; },
    get cacheRefreshPromise() { return cacheRefreshPromise; },
    get initializationPromise() { return initializationPromise; },
    get bootstrapPromise() { return bootstrapPromise; },
  };
  allowlistService = createAllowlistService({
    config,
    lapiClients,
    database,
    queryWorker,
    syncWorker,
    runConsistentDatabaseRefresh,
    onChange: publishCacheChange,
  });
  registerAllowlistRoutes({
    app,
    basePath: config.basePath,
    ensureAuth,
    ensurePublishedRevisionRead,
    allowlistService,
    isValidIpOrRange,
    instanceAccess,
  });
  registerMapLayerRoutes({
    app,
    basePath: config.basePath,
    ensureAuth,
    ensurePublishedRevisionRead,
    instanceAccess,
    mapLayerService: createMapLayerService({
      config,
      queryWorker,
      geoEnricher,
      geolocator: ipGeolocator,
      getRevision: () => cacheRefreshCompletedAt,
    }),
  });
  registerExportRoutes({
    app,
    config,
    database,
    auditLog,
    ensureAuth,
    ensurePublishedRevisionRead,
    ensureCanManageSettings,
    acquirePublishedRevisionRead,
  });
  // Registered before the API routes: `/api/alerts/:id` would match the alert export too.
  registerFilteredExportRoutes({
    app,
    config,
    auditLog,
    instanceAccess,
    ensureAuth,
    ensurePublishedRevisionRead,
    acquirePublishedRevisionRead,
    prepareOnDemandRefresh,
    prepareReadCache,
    queryAlertExportKeys,
    queryAlertExportBatch,
    queryDecisionExportIds,
    queryDecisionExportBatch,
  });
  registerDismissedFindingRoutes({
    app,
    basePath: config.basePath,
    database,
    auth: dashboardAuth,
    instanceAccess,
    writeDatabase: writeState,
  });
  registerStatisticsRoutes({ app, config, statistics, ensureAuth, ensureCanManageSettings, instanceAccess,
    manualDecisionScenarios: () => Object.fromEntries(config.instances.map((instance) => [instance.id, manualDecisionScenariosOf(config, instance, manualDecisionScenarios)])) });
  registerApiRoutes({
    acquirePublishedRevisionRead,
    statistics,
    app,
    state: apiRouteState,
    allowlistService,
    ALERT_FACET_FIELDS,
    DECISION_FACET_FIELDS,
    analyticsQueryWorker,
    attackLocationResolver,
    aggregateHistoricalSyncStatus,
    aggregateLapiStatus,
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
    instanceAccess,
    database,
    deleteAlertFromLapi,
    deleteAlertsByIds,
    getBlockedAlertDeletions,
    deleteAlertsByRefs,
    deleteDecisionFromLapi,
    deleteDecisionsByIds,
    deleteEntriesByIpOnInstance,
    enrichAlertLocations,
    enrichAlertRecordLocations,
    enrichDecisionLocations,
    ensureAuth,
    ensureBootstrapReady,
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
    hydrateAlertsBatch,
    hydrateAlertWithDecisions,
    groupInstanceEntityRefs,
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
    refreshLatestWindow,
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
    startRefreshScheduler,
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
    updateCache,
    updateCacheDelta,
    validateInstanceEntityRefs,
    noteDashboardStatsRequest,
    warmDashboardStatsCache,
    withAlertTargetSummary,
    withInstanceName,
    decisionFromRow,
  });

  app.use(`${config.basePath}/assets/*`, async (context, next) => {
    context.header('Cache-Control', 'public, max-age=31536000, immutable');
    await next();
  });

  app.use(
    `${config.basePath}/assets/*`,
    serveStatic({
      root: distRoot,
      precompressed: true,
      rewriteRequestPath: (requestPath) => (config.basePath ? requestPath.replace(config.basePath, '') : requestPath),
    }),
  );

  app.get(`${config.basePath}/assets/*`, (context) => {
    context.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    context.header('Pragma', 'no-cache');
    return context.text('Not Found', 404);
  });

  app.use(`${config.basePath}/world-50m.json`, async (context, next) => {
    context.header('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
    await next();
  });

  staticFiles.forEach((file) => {
    app.use(
      `${config.basePath}${file}`,
      serveStatic({
        root: distRoot,
        precompressed: true,
        rewriteRequestPath: (requestPath) => (config.basePath ? requestPath.replace(config.basePath, '') : requestPath),
      }),
    );
  });

  app.get(`${config.basePath}/site.webmanifest`, (context) => {
    const branding = getPublicBranding(database, config.basePath);
    const customized = branding.appName !== branding.defaultAppName;
    context.header('Cache-Control', 'no-cache');
    return context.json({
      name: branding.appName,
      short_name: customized ? branding.appName : 'CrowdSec',
      icons: branding.logoUrl
        ? [{ src: branding.logoUrl, sizes: 'any' }]
        : [
          { src: `${config.basePath}/android-chrome-192x192.png`, sizes: '192x192', type: 'image/png' },
          { src: `${config.basePath}/android-chrome-512x512.png`, sizes: '512x512', type: 'image/png' },
        ],
      theme_color: '#ffffff',
      background_color: '#ffffff',
      display: 'standalone',
      start_url: config.basePath || '/',
    });
  });

  app.get(`${config.basePath}/*`, (context) => {
    try {
      const requestPath = new URL(context.req.url).pathname;
      const rootPath = config.basePath ? `${config.basePath}/` : '/';
      if (options.rootRedirectPath && requestPath === rootPath) {
        const redirectPath = `${config.basePath}${options.rootRedirectPath.startsWith('/') ? options.rootRedirectPath : `/${options.rootRedirectPath}`}`;
        return context.redirect(redirectPath);
      }

      const indexPath = path.join(distRoot, 'index.html');
      let html = fs.readFileSync(indexPath, 'utf-8');
      const safePath = config.basePath.replace(/[^a-zA-Z0-9/_-]/g, '');
      const cspNonce = String((context as HonoContext).get('cspNonce') || '');
      const branding = getPublicBranding(database, config.basePath);
      const configScript = `<script nonce="${cspNonce}">window.__BASE_PATH__="${safePath}";window.__BRANDING__=${serializeBrandingForScript(branding)};</script>`;
      const themeScript = `<script nonce="${cspNonce}">${THEME_BOOTSTRAP_SCRIPT}</script>`;
      html = applyBrandingToIndexHtml(html, branding);
      html = html.replace('</head>', () => `${configScript}\n${themeScript}\n</head>`);

      if (config.basePath) {
        html = html.replace(/href="\.\//g, `href="${config.basePath}/`);
        html = html.replace(/src="\.\//g, `src="${config.basePath}/`);
      }

      context.header('Cache-Control', 'no-store, no-cache, must-revalidate');
      context.header('Pragma', 'no-cache');
      context.header('Expires', '0');
      return context.html(html);
    } catch {
      return context.text('Not Found', 404);
    }
  });

  if (config.basePath) {
    app.get('/', (context) => context.redirect(`${config.basePath}/`));
  }

  /**
   * Syncs an instance's recent alerts and decisions. Resolves to the error that stopped it, or null.
   * An explicit (manual) refresh does not join a sync already running, which may have started before
   * the data the user expects: it waits for it and runs its own, and it notifies pages even when
   * nothing changed. With latestWindow it also refetches the whole current reconcile window, which
   * finds alerts created after the delta cursor passed their start.
   */
  async function syncInstanceDelta(
    instanceId: string,
    options: { explicit?: boolean; latestWindow?: boolean } = {},
  ): Promise<string | null> {
    if (options.explicit) {
      while (instanceRefreshPromises.has(instanceId)) await instanceRefreshPromises.get(instanceId);
    } else if (instanceRefreshPromises.has(instanceId)) {
      return instanceRefreshPromises.get(instanceId)!;
    }
    const instance = config.instances.find((candidate) => candidate.id === instanceId);
    if (!instance) return `Unknown CrowdSec instance ${instanceId}`;
    const runtime = getInstanceSyncRuntime(instanceId);
    const promise = withInstanceNetworkSlot(async () => {
      const { client, status } = runtime;
      status.isSyncing = true;
      status.state = 'syncing';
      status.progress = 5;
      status.startedAt = new Date().toISOString();
      status.completedAt = null;
      status.errors = [];
      status.message = `Syncing ${instance.name}`;
      try {
        const refreshMs = instance.sync.refreshIntervalMs ?? refreshIntervalMs;
        if (!client.hasToken() && !await client.login(`instance ${instance.name}`)) {
          throw new Error(client.getStatus().lastError || 'Authentication failed');
        }
        const now = Date.now();
        const previousUpdate = instanceLastUpdates.get(instanceId);
        const previousUpdateMs = previousUpdate ? Date.parse(previousUpdate) : Number.NaN;
        const overlapMs = Math.max(refreshMs, 60_000) + 60_000;
        const normalStart = Number.isFinite(previousUpdateMs)
          ? Math.max(now - runtime.lookbackMs, previousUpdateMs - 10_000)
          : Math.max(now - runtime.lookbackMs, now - overlapMs);
        const reconcilePlan = await planDueReconcileWindows(now, runtime);
        const headWindow = reconcilePlan.windows.find((window: { head?: boolean }) => window.head);
        const latestWindowStart = options.latestWindow
          ? Math.max(now - runtime.lookbackMs, Math.floor(now / runtime.reconcileWindowMs) * runtime.reconcileWindowMs)
          : normalStart;
        const start = Math.min(normalStart, headWindow?.start ?? normalStart, latestWindowStart);
        const reconcileStateBeforeRefresh = structuredClone(getReconcileWindowState(instanceId));
        const committedRefresh = await runConsistentDatabaseRefresh(async () => {
          const deltaSummary = await syncAlertWindow(start, now, now, (window: string, alerts: number, decisions: number) => {
            status.progress = 60;
            status.message = getServerTranslator(database)('components.syncOverlay.statusProcessingWindow', {
              window,
              alerts,
              decisions,
            });
          }, runtime);
          if (deltaSummary.errors.length > 0) {
            throw deltaSummary.lastError || new Error(deltaSummary.errors.join('; '));
          }
          // The expanded delta already reconciled the moving head window.
          if (headWindow) recordReconcileWindowSuccess(headWindow, now, instanceId);
          const excludedKeys = headWindow ? new Set([headWindow.key]) : new Set<string>();
          const reconcileSummary = await runPlannedReconcileWindows(reconcilePlan, now, excludedKeys, runtime);
          await syncWorker.refreshDecisionDuplicateFlags(new Date().toISOString());
          await finishReconcilePlan(reconcilePlan, instanceId);
          if (options.latestWindow && !headWindow) {
            // The widened delta covered the whole current window, as the head reconcile would.
            getReconcileWindowState(instanceId).headLastSuccess = now;
            await saveReconcileWindowState(undefined, instanceId);
          }
          await advanceSyncWatermark(instanceId, now);
          return { deltaSummary, reconcileSummary };
        }).catch((error: unknown) => {
          setReconcileWindowState(reconcileStateBeforeRefresh, instanceId);
          throw error;
        });
        let publishedRevision: string | null = null;
        try {
          const { deltaSummary, reconcileSummary } = committedRefresh.result;
          const changed = deltaSummary.changed || reconcileSummary.changed;
          // An explicit refresh always notifies pages, even without new data.
          const publishRevision = changed || options.explicit === true;
          const reconcileError = reconcileSummary.lastError
            || (reconcileSummary.errors[0] ? new Error(reconcileSummary.errors[0]) : null);
          if (reconcileError) client.updateStatus(false, reconcileError);
          else client.updateStatus(true);
          syncService.settleRefreshStatus(instanceId, null, reconcileError);
          status.progress = 100;
          status.message = `${instance.name} sync complete`;
          instanceLastUpdates.set(instanceId, new Date(now).toISOString());
          instanceCoverage.set(instanceId, new Date(now).toISOString());
          prepareDashboardStatsAfterRefreshInBackground(
            changed,
            instanceId,
            `${instance.name} update`,
            publishRevision
              ? undefined
              : () => {
                  const revision = new Date().toISOString();
                  cacheRefreshCompletedAt = revision;
                  publishCacheUpdate(revision, [instanceId]);
                },
          );
          if (publishRevision) {
            const revision = new Date().toISOString();
            cacheRefreshCompletedAt = revision;
            publishedRevision = revision;
          }
          const completedReconcileWindows = reconcileSummary.successfulWindows + (headWindow ? 1 : 0);
          console.log(
            `[${instance.name}] Delta update complete: ${deltaSummary.alerts} alerts and ${deltaSummary.decisions} decisions synced; `
            + `${completedReconcileWindows} reconciliation window${completedReconcileWindows === 1 ? '' : 's'} completed`,
          );
        } finally {
          committedRefresh.releasePublishedRevision();
        }
        if (publishedRevision) publishCacheUpdate(publishedRevision, [instanceId]);
        await allowlistService.syncInstance(instanceId);
        return null;
      } catch (error: any) {
        client.updateStatus(false, error);
        syncService.settleRefreshStatus(instanceId, error || new Error(String(error)));
        status.progress = 0;
        status.message = `${instance.name} sync failed`;
        return status.errors![0];
      } finally {
        status.isSyncing = false;
        status.completedAt = new Date().toISOString();
      }
    }).finally(() => instanceRefreshPromises.delete(instanceId));
    instanceRefreshPromises.set(instanceId, promise);
    return promise;
  }

  function resolveOperationInstances(scope: 'all' | 'instance' | undefined, instanceId: string | undefined) {
    if (!scope) return [primaryInstance];
    if (scope === 'all') return config.instances;
    const instance = config.instances.find((candidate) => candidate.id === instanceId);
    return instance ? [instance] : { error: 'A valid instance_id is required when scope is instance' };
  }

  async function deleteEntriesByIpOnInstance(instanceId: string, ip: string): Promise<BulkDeleteResult> {
    const instance = config.instances.find((candidate) => candidate.id === instanceId);
    const client = lapiClients.get(instanceId);
    if (!instance || !client) throw new Error(`Unknown CrowdSec instance ${instanceId}`);
    if (!client.hasToken() && !await client.login(`cleanup ${instance.name}`)) {
      throw new Error(client.getStatus().lastError || 'Authentication failed');
    }
    // A blocklist import sets a placeholder source such as 0.0.0.0 on one alert
    // that holds bans for many other IPs, so an alert is never deleted for such a
    // source, and the lookup is skipped for one: it could only fail the cleanup.
    // Decisions for the placeholder value itself are still expired by value below.
    const matching = isUnspecifiedAddress(ip) ? [] : await findAlertsForSourceValue(client, instance, ip);

    // The matched alerts are queued for deletion first, and their decisions are
    // then expired right away rather than by the queue, including those of an
    // alert an earlier request queued. LAPI's count from expiring by
    // value below then only holds the decisions that are not counted with these
    // alerts. Subtracting the alerts' decisions from that count instead would
    // undercount whenever something else had expired one since the lookup.
    const result = await deleteAlertsByRefs(
      matching.map((alert) => ({ instance_id: instanceId, id: String(alert.id) })),
      new Map(matching.map((alert) => [String(alert.id), alert])),
      { expireDecisionsNow: true },
    );

    // Decisions for the IP can also sit in alerts with another source, such as a
    // blocklist import, so expire them by value as well. A decision of a matched
    // alert that could not be expired above may be in LAPI's count as well. It
    // is not subtracted, so a ban LAPI expired is never hidden; at worst it is
    // counted twice.
    let expiredByValue = 0;
    try {
      expiredByValue = await expireDecisionsByValueOnInstance(instanceId, ip);
    } catch (error) {
      // Once alerts are queued, the failure is reported next to that progress.
      if (isPermissionError(error as Error) && result.deleted_alerts === 0 && result.failed.length === 0) throw error;
      result.failed.push(toFailure('decision', ip, error as Error));
    }
    result.requested_decisions += expiredByValue;
    result.deleted_decisions += expiredByValue;
    return { ...result, ip };
  }

  /** The alerts on one LAPI whose source value is exactly `ip`. Callers skip placeholder sources. */
  async function findAlertsForSourceValue(
    client: LapiClient,
    instance: RuntimeConfig['instances'][number],
    ip: string,
  ): Promise<AlertRecord[]> {
    // Ask LAPI for this source value only, and let any failed request fail the
    // cleanup: loading every alert can time out, and a partial list would look
    // like "nothing to delete" while the ban stays in place (#612). The second
    // request finds long-lived decisions whose alert is older than the lookback.
    // include_capi=false would drop an alert for this source as soon as it also
    // holds a CAPI or Lists decision; the value filter already keeps the lookup small.
    const filters = { value: ip, requireAllScopes: true, includeCapi: true };
    const [recentAlerts, activeAlerts] = await Promise.all([
      client.fetchAlerts(instance.sync.lookbackPeriod || config.lookbackPeriod, null, filters),
      client.fetchAlerts(null, null, { ...filters, hasActiveDecision: true }),
    ]);
    const alertsById = new Map<string, AlertRecord>();
    for (const alert of [...recentAlerts, ...activeAlerts] as AlertRecord[]) {
      if (alert?.id !== undefined && alert.id !== null) alertsById.set(String(alert.id), alert);
    }
    // LAPI already matched the value; this also keeps a server that ignores the filter from widening the cleanup.
    return Array.from(alertsById.values()).filter((alert) => getAlertSourceValue(alert.source) === ip);
  }

  function scheduleInstanceRefresh(instanceId: string): void {
    if (stopped) return;
    const instance = config.instances.find((candidate) => candidate.id === instanceId);
    if (!instance) return;
    const interval = instance.sync.refreshIntervalMs ?? refreshIntervalMs;
    if (interval <= 0) return;
    const delayMs = interval;
    const timer = setTimeout(() => {
      void syncInstanceDelta(instanceId)
        // The primary's refresh evaluates the rules too, but it can be much later or turned off.
        // As there, a failed sync counts too: rules can report that the instance is unavailable.
        // While the cache is loaded anew it is incomplete, and the load ends with an evaluation of its own.
        .then(() => stopped || !cache.isInitialized ? undefined : runNotificationEvaluation('instance update'))
        .finally(() => scheduleInstanceRefresh(instanceId));
    }, delayMs);
    timer.unref();
    instanceRefreshTimers.set(instanceId, timer);
  }

  if (options.startBackgroundTasks) {
    startBackgroundTasks();
  }

  return {
    statistics,
    app,
    fetch: app.fetch,
    config,
    database,
    lapiClient,
    lapiClients,
    startBackgroundTasks,
    stopBackgroundTasks: () => {
      stopped = true;
      pendingAlertDeletionStopped = true;
      stopRefreshScheduler();
      stopHeartbeatScheduler();
      discordService.stop();
      telegramService.stop();
      void mqttService.stop();
      clearPendingAlertDeletionTimeout();
      for (const timer of instanceRefreshTimers.values()) clearTimeout(timer);
      instanceRefreshTimers.clear();
      historicalInstanceSyncPending.clear();
      statistics.close();
      queryWorker.close();
      if (analyticsQueryWorker !== queryWorker) analyticsQueryWorker.close();
      facetQueryWorker.close();
      syncWorker.close();
      cacheUpdateListeners.clear();
      configChangeListeners.clear();
    },
    getSyncStatus: () => aggregateHistoricalSyncStatus(),
    getLapiStatus: () => lapiClient.getStatus(),
    getCacheLastUpdate: () => cacheRefreshCompletedAt,
    subscribeCacheUpdates: (listener) => {
      cacheUpdateListeners.add(listener);
      return () => cacheUpdateListeners.delete(listener);
    },
    subscribeConfigChanges: (listener) => {
      configChangeListeners.add(listener);
      return () => configChangeListeners.delete(listener);
    },
  };

  function startBackgroundTasks(): void {
    if (stopped) return;
    statistics.start();
    telegramService.start();
    cacheUpdateListeners.add(mqttService.refresh);
    mqttService.start();
    if (!lapiClient.hasAuthConfig()) {
      console.warn('Cache initialization skipped - CrowdSec LAPI authentication not configured');
      return;
    }
    startHeartbeatScheduler();
    startRefreshScheduler();
    // Allowlists do not depend on alert history, so they are cached without waiting for bootstrap.
    void allowlistService.syncInstances(config.instances.map((instance) => instance.id));
    if (config.instances.length > 1 && !cache.isInitialized) {
      for (const instance of config.instances) historicalInstanceSyncPending.add(instance.id);
    }
    void ensureBootstrapReady('startup').then(() => {
      if (stopped) return;
      for (const instance of config.instances.slice(1)) scheduleInstanceRefresh(instance.id);
      void statistics.run();
    }).catch((error: unknown) => {
      if (!stopped) console.error('Background bootstrap failed:', error);
    });
  }

}
