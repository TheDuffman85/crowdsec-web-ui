export interface ApiErrorResponse {
  error: string;
}

export interface PaginationMeta {
  page: number;
  page_size: number;
  total: number;
  total_pages: number;
  unfiltered_total: number;
  /** When the server evaluated a page of an expiry window. Rows ending by then are not counted. */
  as_of?: string;
}

/** Marks reads a page repeats by itself: they neither count as activity nor start a synchronization. */
export const BACKGROUND_READ_HEADER = 'X-Background-Read';

export interface PaginatedResponse<T> {
  data: T[];
  pagination: PaginationMeta;
  selectable_ids: Array<string | number>;
  selectable_refs?: InstanceEntityRef[];
}

export type CommonFacetField =
  | 'id'
  | 'instance'
  | 'scenario'
  | 'country'
  | 'region'
  | 'city'
  | 'as'
  | 'ip'
  | 'target'
  | 'machine'
  | 'origin';
export type AlertFacetField = CommonFacetField | 'kind' | 'decision';
export type DecisionFacetField = CommonFacetField | 'kind' | 'alert' | 'action' | 'status';
export type FacetField = AlertFacetField | DecisionFacetField;

export interface FacetValue {
  value: string;
  label?: string;
  count: number;
}

export interface FacetResponse {
  field: FacetField;
  values: FacetValue[];
  offset: number;
  has_more: boolean;
}

export interface InstanceEntityRef {
  instance_id: string;
  id: string | number;
}

export interface PrometheusEndpointSummary {
  id: string;
  name: string;
  icon?: string;
}

/** Alert deletions that wait because the instance's LAPI refuses them, usually for a missing `trusted_ips` entry. */
export interface BlockedAlertDeletions {
  /** Alerts removed from the Web UI that LAPI has not deleted yet. */
  queued: number;
  /** LAPI's reason, such as "access forbidden from this IP (172.20.0.5)". */
  reason: string;
  /** When the newest of these deletions was requested. A dismissed notice returns once this is later. */
  last_requested_at: string;
}

export interface InstanceSummary {
  id: string;
  name: string;
  icon?: string;
  lapi_status: LapiStatus;
  sync_status: SyncStatus;
  /** Only in `GET /api/config`, and only for users who can delete alerts. */
  blocked_alert_deletions?: BlockedAlertDeletions;
  /** How far back the instance's history goes. */
  lookback_hours?: number;
  prometheus: PrometheusEndpointSummary[];
  sync_overrides?: Record<string, string | number | boolean>;
  manual_decision_scenarios?: string[];
}

export type TableColumnPreferenceTable = 'alerts' | 'decisions';
export type AlertTableColumnId = 'id' | 'instance' | 'time' | 'scenario' | 'message' | 'kind' | 'target' | 'country' | 'region' | 'city' | 'as' | 'source' | 'machine' | 'origin' | 'decisions';
export type DecisionTableColumnId = 'id' | 'instance' | 'time' | 'scenario' | 'message' | 'kind' | 'target' | 'country' | 'region' | 'city' | 'as' | 'source' | 'action' | 'expiration' | 'machine' | 'origin' | 'alert';
export type TableColumnId = AlertTableColumnId | DecisionTableColumnId;

export interface TableColumnDefinition {
  id: TableColumnId;
  label: string;
  defaultVisible: boolean;
}

export type TableColumnPreferences = Record<TableColumnPreferenceTable, TableColumnId[]>;

export const TABLE_COLUMN_DEFINITIONS: Record<TableColumnPreferenceTable, TableColumnDefinition[]> = {
  alerts: [
    { id: 'id', label: 'ID', defaultVisible: false },
    { id: 'instance', label: 'Instance', defaultVisible: false },
    { id: 'time', label: 'Time', defaultVisible: true },
    { id: 'scenario', label: 'Scenario', defaultVisible: true },
    { id: 'message', label: 'Message', defaultVisible: false },
    { id: 'kind', label: 'Kind', defaultVisible: false },
    { id: 'country', label: 'Country', defaultVisible: true },
    { id: 'region', label: 'Region', defaultVisible: false },
    { id: 'city', label: 'City', defaultVisible: false },
    { id: 'as', label: 'AS', defaultVisible: true },
    { id: 'source', label: 'IP / Range', defaultVisible: true },
    { id: 'target', label: 'Target', defaultVisible: true },
    { id: 'machine', label: 'Machine', defaultVisible: false },
    { id: 'origin', label: 'Origin', defaultVisible: false },
    { id: 'decisions', label: 'Decisions', defaultVisible: true },
  ],
  decisions: [
    { id: 'id', label: 'ID', defaultVisible: false },
    { id: 'instance', label: 'Instance', defaultVisible: false },
    { id: 'time', label: 'Time', defaultVisible: true },
    { id: 'scenario', label: 'Scenario', defaultVisible: true },
    { id: 'message', label: 'Message', defaultVisible: false },
    { id: 'kind', label: 'Kind', defaultVisible: false },
    { id: 'country', label: 'Country', defaultVisible: true },
    { id: 'region', label: 'Region', defaultVisible: false },
    { id: 'city', label: 'City', defaultVisible: false },
    { id: 'as', label: 'AS', defaultVisible: true },
    { id: 'source', label: 'IP / Range', defaultVisible: true },
    { id: 'action', label: 'Action', defaultVisible: true },
    { id: 'expiration', label: 'Expiration', defaultVisible: true },
    { id: 'target', label: 'Target', defaultVisible: true },
    { id: 'machine', label: 'Machine', defaultVisible: false },
    { id: 'origin', label: 'Origin', defaultVisible: false },
    { id: 'alert', label: 'Alert', defaultVisible: true },
  ],
};

const DEFAULT_ALERT_TABLE_COLUMNS = TABLE_COLUMN_DEFINITIONS.alerts
  .filter((column) => column.defaultVisible)
  .map((column) => column.id);
const DEFAULT_DECISION_TABLE_COLUMNS = TABLE_COLUMN_DEFINITIONS.decisions
  .filter((column) => column.defaultVisible)
  .map((column) => column.id);

export const DEFAULT_TABLE_COLUMN_PREFERENCES: TableColumnPreferences = {
  alerts: [...DEFAULT_ALERT_TABLE_COLUMNS],
  decisions: [...DEFAULT_DECISION_TABLE_COLUMNS],
};

export type AlertMetaValue =
  | string
  | number
  | boolean
  | null
  | Record<string, unknown>
  | unknown[];

export interface LapiStatus {
  isConnected: boolean;
  lastCheck: string | null;
  lastError: string | null;
  offline_since: string | null;
}

export type LapiHealthStatus = 'healthy' | 'partial' | 'offline';

export interface LapiHealthInstance {
  id: string;
  name: string;
  connected: boolean;
  last_check: string | null;
  offline_since: string | null;
  /** Result of the instance's latest cache sync; `syncing` while one runs. Independent of `connected`. */
  sync_state: SyncState;
  /** End of the latest LAPI window committed to the cache, or null before the first sync. */
  synced_through: string | null;
}

/** Sync fields of one instance in `GET /api/health/lapi`. */
export type LapiHealthSync = Pick<LapiHealthInstance, 'sync_state' | 'synced_through'>;

/** `GET /api/health/lapi`: returned with 200 when `connected`, otherwise 503. */
export interface LapiHealthResponse {
  status: LapiHealthStatus;
  /** True only when every reported instance is connected. */
  connected: boolean;
  instances: LapiHealthInstance[];
}

/** `GET /api/health`: always 200 while the server is running. */
export interface HealthResponse {
  status: 'ok';
  lapi: Pick<LapiHealthResponse, 'status' | 'connected'>;
}

export type SyncState = 'idle' | 'syncing' | 'complete' | 'partial' | 'failed';

/** Progress of caching one instance's allowlists, shown next to the alert sync. */
export interface AllowlistSyncProgress {
  state: 'pending' | 'syncing' | 'complete' | 'failed' | 'unsupported';
  allowlists?: number;
  entries?: number;
  error?: string;
}

export interface InstanceSyncStatus {
  instance_id: string;
  instance_name: string;
  icon?: string;
  isSyncing: boolean;
  progress: number;
  message: string;
  startedAt: string | null;
  completedAt: string | null;
  state?: SyncState;
  errors?: string[];
  allowlists?: AllowlistSyncProgress;
}

export interface SyncStatus {
  isSyncing: boolean;
  progress: number;
  message: string;
  startedAt: string | null;
  completedAt: string | null;
  state?: SyncState;
  errors?: string[];
  instances?: InstanceSyncStatus[];
  /** Single-instance deployments report allowlist progress here instead of per instance. */
  allowlists?: AllowlistSyncProgress;
}

export interface AlertMeta {
  key: string;
  value: AlertMetaValue;
}

export interface AlertEvent {
  meta?: AlertMeta[];
  timestamp?: string;
  [key: string]: unknown;
}

export interface AlertSource {
  ip?: string;
  value?: string;
  cn?: string;
  as_name?: string;
  as_number?: string | number;
  scope?: string;
  latitude?: string | number;
  longitude?: string | number;
  city?: string;
  region?: string;
  range?: string;
  [key: string]: unknown;
}

export interface AlertDecision {
  id: string | number;
  type?: string;
  value?: string;
  duration?: string;
  stop_at?: string;
  created_at?: string;
  origin?: string;
  scenario?: string;
  expired?: boolean;
  simulated?: boolean;
  [key: string]: unknown;
}

export interface AlertRecord {
  id: string | number;
  instance_id?: string;
  instance_name?: string;
  uuid?: string;
  created_at: string;
  start_at?: string;
  stop_at?: string;
  scenario?: string;
  kind?: string;
  reason?: string;
  source?: AlertSource | null;
  message?: string;
  machine_id?: string;
  machine_alias?: string;
  events_count?: number;
  events?: AlertEvent[];
  meta?: AlertMeta[];
  decisions?: AlertDecision[];
  target?: string;
  targets?: string[];
  target_count?: number;
  meta_search?: string;
  simulated?: boolean;
  [key: string]: unknown;
}

export interface SlimDecision {
  id: string | number;
  type?: string;
  value?: string;
  duration?: string;
  stop_at?: string;
  origin?: string;
  expired?: boolean;
  simulated?: boolean;
}

export interface AlertDecisionSummary {
  origins: string[];
  active_count: number;
  expired_count: number;
  simulated_active_count: number;
  simulated_expired_count: number;
}

export interface SlimAlert {
  id: string | number;
  instance_id?: string;
  instance_name?: string;
  /** When the alert's events started, or when it was created without a start time. */
  created_at: string;
  /** When the alert's last event was seen. */
  stop_at?: string;
  scenario?: string;
  kind?: string;
  reason?: string;
  message?: string;
  events_count?: number;
  machine_id?: string;
  machine_alias?: string;
  source: AlertSource | null;
  target?: string;
  targets?: string[];
  target_count?: number;
  meta_search: string;
  decisions: SlimDecision[];
  decision_summary?: AlertDecisionSummary;
  simulated?: boolean;
}

export interface AlertSessionScenarioGroup {
  kind: string | null;
  scenario_count: number;
  alert_count: number;
  scenarios: Array<{ scenario: string; count: number }>;
}

export interface AlertSessionTarget {
  value: string;
  count: number;
}

export interface AlertSession {
  key: string;
  alert_count: number;
  first_seen: string;
  /** When the newest alert started. */
  last_seen: string;
  /** When the last of its alerts ended, which an older alert can make later than `last_seen`. */
  ended_at?: string;
  /** The machine that raised every alert, or null when they differ or none is known. */
  machine?: string | null;
  scenario_groups: AlertSessionScenarioGroup[];
  scenario_count: number;
  targets: AlertSessionTarget[];
  target_count: number;
  decision_summary_partial: boolean;
  /** IDs of the session's alerts that have decisions, newest first, for the `alert_id` decision filter. */
  decision_alert_ids: string[];
  latest: SlimAlert;
}

export interface AlertSessionsResponse {
  data: AlertSession[];
  pagination: {
    page: number;
    page_size: number;
    has_more: boolean;
    total_alerts: number;
    unfiltered_total_alerts: number;
  };
}

export interface DecisionListDetail {
  origin: string;
  type?: string;
  reason?: string;
  action?: string;
  country?: string;
  city?: string;
  region?: string;
  as?: string;
  events_count?: number;
  duration?: string;
  expiration?: string;
  alert_id?: string | number;
  target?: string | null;
  targets?: string[];
  target_count?: number;
  simulated?: boolean;
}

export interface DecisionListItem {
  id: string | number;
  instance_id?: string;
  instance_name?: string;
  created_at: string;
  machine?: string;
  machine_id?: string;
  machine_alias?: string;
  scenario?: string;
  kind?: string;
  /** Message of the alert that created the decision. */
  message?: string;
  value?: string;
  expired: boolean;
  is_duplicate: boolean;
  simulated?: boolean;
  detail: DecisionListDetail;
}

export interface StatsAlert {
  created_at: string;
  kind?: string;
  scenario?: string;
  source: Pick<AlertSource, 'ip' | 'value' | 'range' | 'cn' | 'city' | 'region' | 'as_name' | 'scope'> | null;
  target?: string;
  simulated?: boolean;
}

export interface StatsDecision {
  id: string | number;
  created_at: string;
  scenario?: string;
  value?: string;
  stop_at?: string;
  target?: string;
  simulated?: boolean;
}

export type DashboardGranularity = 'day' | 'hour';
export type DashboardSimulationFilter = 'all' | 'live' | 'simulated';

export interface DashboardStatsBucket {
  date: string;
  count: number;
  fullDate: string;
}

export interface DashboardStatListItem {
  label: string;
  count: number;
  value?: string;
  countryCode?: string;
  sourceCountryCode?: string;
}

export interface DashboardWorldMapDatum {
  label: string;
  count: number;
  countryCode: string;
  simulatedCount?: number;
  liveCount?: number;
  liveDecisionCount?: number;
  simulatedDecisionCount?: number;
  activeLiveDecisionCount?: number;
  activeSimulatedDecisionCount?: number;
}

export interface DashboardAttackLocationDatum {
  latitude: number;
  longitude: number;
  count: number;
  liveCount: number;
  simulatedCount: number;
  city?: string;
  region?: string;
  countryCode?: string;
}

/** A CrowdSec instance placed on the map by its configured location. */
export interface DashboardInstanceLocationDatum {
  instanceId: string;
  name: string;
  icon?: string;
  latitude: number;
  longitude: number;
  city?: string;
  region?: string;
  countryCode?: string;
  /** Alerts and active decisions for local addresses, which the map places on the instance. */
  localAlerts: number;
  localDecisions: number;
  localAllowlistEntries: number;
}

export interface DashboardAllowlistLocationEntry {
  value: string;
  allowlist: string;
  instanceId: string;
  alerts: number;
  activeDecisions: number;
}

/** Allowlist entries that are active now, grouped by location. */
export interface DashboardAllowlistLocationDatum {
  latitude: number;
  longitude: number;
  count: number;
  /** Entries that are ranges, located by their network address. */
  rangeCount: number;
  /** Entries whose addresses still have alerts or active decisions in the cache. */
  flaggedCount: number;
  local: boolean;
  city?: string;
  region?: string;
  countryCode?: string;
  /** Flagged entries first, at most a few. */
  entries: DashboardAllowlistLocationEntry[];
}

/** Providers whose IP geolocation data must be credited where it is shown. */
export type IpGeolocationAttribution = 'db-ip' | 'ip2location';

export interface DashboardMapLayersResponse {
  instances: DashboardInstanceLocationDatum[];
  allowlists: DashboardAllowlistLocationDatum[];
  /** Active allowlist entries in scope that could not be located. */
  unlocatedAllowlistEntries: number;
  ipGeolocation: {
    available: boolean;
    /** Omitted when no database in use requires a credit. */
    attributions?: IpGeolocationAttribution[];
  };
}

export interface DashboardStatsTotals {
  alerts: number;
  decisions: number;
  simulatedAlerts: number;
  simulatedDecisions: number;
}

export interface DashboardStatsSeries {
  alertsHistory: DashboardStatsBucket[];
  simulatedAlertsHistory: DashboardStatsBucket[];
  decisionsHistory: DashboardStatsBucket[];
  simulatedDecisionsHistory: DashboardStatsBucket[];
  activeDecisionsHistory: DashboardStatsBucket[];
  activeSimulatedDecisionsHistory: DashboardStatsBucket[];
  unfilteredAlertsHistory: DashboardStatsBucket[];
  unfilteredSimulatedAlertsHistory: DashboardStatsBucket[];
  unfilteredDecisionsHistory: DashboardStatsBucket[];
  unfilteredSimulatedDecisionsHistory: DashboardStatsBucket[];
}

export interface DashboardStatsResponse {
  pending?: boolean;
  stale?: boolean;
  retryAfterMs?: number;
  totals: DashboardStatsTotals;
  filteredTotals: DashboardStatsTotals;
  globalTotal: number;
  topTargets: DashboardStatListItem[];
  topMachines: DashboardStatListItem[];
  topCountries: DashboardStatListItem[];
  allCountries: DashboardWorldMapDatum[];
  attackLocations: DashboardAttackLocationDatum[];
  topScenarios: DashboardStatListItem[];
  topAS: DashboardStatListItem[];
  topIPs: DashboardStatListItem[];
  series: DashboardStatsSeries;
}

export interface UpdateCheckResponse {
  update_available: boolean;
  reason?: string;
  local_version?: string | null;
  remote_version?: string | null;
  release_url?: string;
  tag?: string;
  error?: string;
}

export type NotificationChannelType = 'apprise' | 'ntfy' | 'gotify' | 'discord' | 'telegram' | 'email' | 'mqtt' | 'webhook';
export type NotificationRuleType = 'alert-spike' | 'alert-threshold' | 'new-alert-decision' | 'new-cve' | 'ip-ban' | 'application-update' | 'crowdsec-update' | 'lapi-availability';
export type NotificationSeverity = 'info' | 'warning' | 'critical';
export type NotificationDeliveryStatus = 'delivered' | 'failed' | 'skipped';

export interface NotificationFilter {
  scenario?: string;
  exclude_scenario?: boolean;
  target?: string;
  include_simulated?: boolean;
  values?: string[];
  countries?: string[];
  exclude_countries?: boolean;
}

export interface AlertSpikeRuleConfig {
  window_minutes: number;
  percent_increase: number;
  minimum_current_alerts: number;
  filters?: NotificationFilter;
}

export interface AlertThresholdRuleConfig {
  window_minutes: number;
  alert_threshold: number;
  filters?: NotificationFilter;
}

export type NewAlertDecisionEventType = 'alert' | 'decision' | 'both';

export interface NewAlertDecisionRuleConfig {
  window_minutes: number;
  event_type: NewAlertDecisionEventType;
  filters?: NotificationFilter;
}

export interface NewCveRuleConfig {
  max_cve_age_days: number;
  filters?: NotificationFilter;
}

export interface IpBanRuleConfig {
  window_minutes: number;
  filters?: NotificationFilter;
}

export interface ApplicationUpdateRuleConfig {}

export interface CrowdsecUpdateRuleConfig {}

export interface LapiAvailabilityRuleConfig {
  outage_threshold_seconds: number;
  notify_on_recovery: boolean;
}

export type NotificationRuleConfig =
  | AlertSpikeRuleConfig
  | AlertThresholdRuleConfig
  | NewAlertDecisionRuleConfig
  | NewCveRuleConfig
  | IpBanRuleConfig
  | ApplicationUpdateRuleConfig
  | CrowdsecUpdateRuleConfig
  | LapiAvailabilityRuleConfig;

export interface NotificationChannel {
  id: string;
  name: string;
  type: NotificationChannelType;
  enabled: boolean;
  config: Record<string, AlertMetaValue>;
  configured_secrets: string[];
  created_at: string;
  updated_at: string;
}

export interface NotificationRule {
  id: string;
  name: string;
  type: NotificationRuleType;
  enabled: boolean;
  severity: NotificationSeverity;
  channel_ids: string[];
  /** Saves notifications as already read when every attempted delivery succeeded. */
  mark_read_on_delivery: boolean;
  config: NotificationRuleConfig;
  created_at: string;
  updated_at: string;
}

export interface NotificationDeliveryResult {
  channel_id: string;
  channel_name: string;
  channel_type: NotificationChannelType;
  status: NotificationDeliveryStatus;
  attempted_at: string;
  error?: string;
}

export interface NotificationChannelTestResult {
  success: true;
  title: string;
  message: string;
  delivery: NotificationDeliveryResult;
}

export interface NotificationRuleTestResult {
  source: 'current' | 'sample';
  title: string;
  message: string;
  deliveries: NotificationDeliveryResult[];
}

export interface NotificationItem {
  id: string;
  rule_id: string;
  rule_name: string;
  rule_type: NotificationRuleType;
  severity: NotificationSeverity;
  title: string;
  message: string;
  created_at: string;
  read_at: string | null;
  metadata: Record<string, AlertMetaValue>;
  deliveries: NotificationDeliveryResult[];
}

export interface NotificationListResponse extends PaginatedResponse<NotificationItem> {
  unread_count: number;
}

export interface NotificationSettingsResponse {
  channels: NotificationChannel[];
  /** Destination types whose integration is turned off in Settings, so that nothing is sent to them. */
  turned_off_types: NotificationChannelType[];
  rules: NotificationRule[];
}

export interface UpsertNotificationChannelRequest {
  name: string;
  type: NotificationChannelType;
  enabled: boolean;
  config: Record<string, AlertMetaValue>;
}

export interface UpsertNotificationRuleRequest {
  name: string;
  type: NotificationRuleType;
  enabled: boolean;
  severity: NotificationSeverity;
  channel_ids: string[];
  /** Omitted: an update keeps the saved value, a new rule starts with false. */
  mark_read_on_delivery?: boolean;
  config: NotificationRuleConfig;
}

export type ManagedConfigSetting = 'refresh_interval' | 'manual_refresh_enabled' | 'ip_inspector_enabled' | 'allowlists_sidebar_visible' | 'metrics_sidebar_visible' | 'statistics_sidebar_visible' | 'manual_decision_default_duration';

/** Where the application config sets a value that Settings cannot change. */
export interface ManagedSettingSource {
  /** Application config path, for example crowdsec.sync.refreshInterval. */
  path: string;
  /** The CONFIG_ variable that sets the value; unset when it comes from the config file. */
  env?: string;
}

export interface ConfigResponse {
  statistics?: import('./statistics').StatisticsConfiguration;
  lookback_period: string;
  lookback_hours: number;
  lookback_days: number;
  refresh_interval: number;
  manual_refresh_enabled?: boolean;
  /** Whether the IP Inspector page, its links and its API are available. */
  ip_inspector_enabled?: boolean;
  /** Settings set by the application config, which Settings cannot change. */
  managed_settings?: Partial<Record<ManagedConfigSetting, ManagedSettingSource>>;
  current_interval_name: string;
  lapi_status: LapiStatus;
  instances?: InstanceSummary[];
  aggregate_lapi_status?: LapiHealthStatus;
  sync_status: SyncStatus;
  cache_last_update?: string | null;
  next_refresh_at?: string | null;
  simulations_enabled: boolean;
  machine_features_enabled: boolean;
  origin_features_enabled: boolean;
  time_zone?: string | null;
  time_format?: 'browser' | '12h' | '24h';
  date_format?: string;
  metrics_enabled?: boolean;
  metrics_sidebar_visible?: boolean;
  allowlists_sidebar_visible?: boolean;
  statistics_sidebar_visible?: boolean;
  /** Whether the data pages warn when an instance's last sync ended partial or failed. */
  sync_warning_visible?: boolean;
  manual_decision_scenario_settings?: ManualDecisionScenarioSettings;
  /** Duration the Add Decision form starts with, such as 4h. */
  manual_decision_default_duration?: string;
  deployment_mode?: 'load-test';
  load_test_profile?: string;
  permissions?: {
    mode: 'admin' | 'operator' | 'read-only';
    /** Adds decisions, deletes alerts, and runs bulk deletions and cleanups. */
    can_manage_enforcement: boolean;
    /** Deletes a single decision; also granted to operators. */
    can_delete_decision?: boolean;
    can_manage_settings?: boolean;
  };
}

export interface UpdateMetricsSidebarPreferenceRequest {
  visible: boolean;
}

export interface UpdateAllowlistsSidebarPreferenceRequest {
  visible: boolean;
}

export interface UpdateStatisticsSidebarPreferenceRequest {
  visible: boolean;
}

export interface UpdateManualRefreshSettingRequest {
  enabled: boolean;
}

export interface UpdateIpInspectorSettingRequest {
  enabled: boolean;
}

export interface ManualDecisionScenarioSettings {
  /** Scenarios from the config file or CONFIG_ variables; read-only in the UI. */
  configured: string[];
  /** Scenarios added in Settings; offered for every instance. */
  custom: string[];
}

export interface UpdateManualDecisionScenariosRequest {
  scenarios: string[];
}

export interface UpdateManualDecisionDefaultDurationRequest {
  duration: string;
}

export type CrowdsecMetricsBouncerMode = 'live' | 'stream' | 'mixed' | 'unknown';

export interface CrowdsecMetricsRouteActivity {
  method: string;
  route: string;
  requests: number;
}

export interface CrowdsecMetricsApiEntity {
  source_id?: string;
  name: string;
  requests: number;
  topRoute: string | null;
  topMethod: string | null;
  decisionsOk?: number;
  decisionsKo?: number;
  routes?: CrowdsecMetricsRouteActivity[];
  alertRequests?: number;
  heartbeatRequests?: number;
  lastHeartbeatAt?: string | null;
  otherRequests?: number;
  mode?: CrowdsecMetricsBouncerMode;
}

export interface CrowdsecMetricsParserSource {
  source_id?: string;
  source: string;
  type: string;
  acquisTypes: string[];
  linesRead: number | null;
  processed: number;
  parsedOk: number;
  parsedKo: number;
  pouredToBucket: number;
  whitelisted: number;
  successRate: number | null;
}

export interface CrowdsecMetricsParserNode {
  source_id?: string;
  name: string;
  stage: string;
  source: string;
  type: string;
  acquisType: string | null;
  isChild: boolean;
  processed: number;
  parsedOk: number;
  parsedKo: number;
  successRate: number | null;
}

export interface CrowdsecMetricsTiming {
  source_id?: string;
  source: string;
  type: string;
  count: number;
  averageSeconds: number | null;
}

export interface CrowdsecMetricsWhitelist {
  source_id?: string;
  name: string;
  reason: string;
  hits: number;
  whitelisted: number;
}

export interface CrowdsecMetricsLapiRoute {
  source_id?: string;
  method: string;
  route: string;
  requests: number;
  averageSeconds: number | null;
}

export interface CrowdsecMetricsAppsecEngine {
  source_id?: string;
  engine: string;
  source: string;
  requests: number;
  blocked: number;
  blockRate: number | null;
}

/** Outcome a bot-detection reason belongs to, as CrowdSec labels it. */
export type CrowdsecMetricsAppsecChallengeReasonKind = 'granted' | 'exempt' | 'protocol' | 'submission' | 'cookie';

export interface CrowdsecMetricsAppsecChallengeReason {
  kind: CrowdsecMetricsAppsecChallengeReasonKind;
  reason: string;
  count: number;
}

/** AppSec bot-detection (challenge) counters of one engine and source. */
export interface CrowdsecMetricsAppsecChallenge {
  source_id?: string;
  engine: string;
  source: string;
  /** Challenge pages served. */
  requested: number;
  submitted: number;
  /** Cookies issued for a valid submission. */
  solved: number;
  /** Cookies issued by a GrantChallengeCookie hook. */
  granted: number;
  exempt: number;
  /** Submissions that failed the crypto or proof-of-work check. */
  rejectedProtocol: number;
  /** Submissions refused by a RejectSubmission hook. */
  rejectedSubmission: number;
  /** Incoming challenge cookies that were invalid. */
  rejectedCookie: number;
  /** Most frequent reasons first. */
  reasons: CrowdsecMetricsAppsecChallengeReason[];
}

export interface CrowdsecMetricsScenario {
  source_id?: string;
  name: string;
  current: number;
  instantiations: number;
  overflows: number;
  underflows: number;
  canceled: number;
  poured: number;
}

export interface CrowdsecMetricsSource {
  id: string;
  instance_id: string;
  instance_name: string;
  instance_icon?: string;
  endpoint_id: string;
  endpoint_name: string;
  endpoint_icon?: string;
  status: 'available' | 'unavailable';
  error?: string;
  fetched_at?: string;
  crowdsecVersion?: string | null;
  crowdsecStartedAt?: string | null;
}

export interface CrowdsecMetricsAggregation {
  partial: boolean;
  sources: CrowdsecMetricsSource[];
}

export interface CrowdsecMetricsResponse {
  fetched_at: string;
  crowdsecVersion?: string | null;
  crowdsecStartedAt?: string | null;
  aggregation?: CrowdsecMetricsAggregation;
  totals: {
    bouncerRequests: number;
    machineRequests: number;
    machineAlertRequests?: number;
    machineHeartbeatRequests?: number;
    appsecRequests: number;
    appsecBlocked: number;
    activeDecisions?: number;
    alerts?: number;
    parserProcessed: number;
    parserOk: number;
    parserKo: number;
    parserSuccessRate: number | null;
    parserAverageSeconds: number | null;
    whitelistHits: number;
    whitelisted: number;
  };
  bouncers: CrowdsecMetricsApiEntity[];
  machines: CrowdsecMetricsApiEntity[];
  parserSources: CrowdsecMetricsParserSource[];
  parserNodes: CrowdsecMetricsParserNode[];
  whitelists: CrowdsecMetricsWhitelist[];
  scenarios?: CrowdsecMetricsScenario[];
  parserTimings: CrowdsecMetricsTiming[];
  lapiRoutes?: CrowdsecMetricsLapiRoute[];
  appsecEngines?: CrowdsecMetricsAppsecEngine[];
  appsecChallenges?: CrowdsecMetricsAppsecChallenge[];
}

export const DEFAULT_MANUAL_DECISION_SCENARIO = 'manual/web-ui';
/** Duration the Add Decision form starts with unless Settings or the config set another. */
export const DEFAULT_MANUAL_DECISION_DURATION = '4h';
/** Prefix of the alert message the Web UI writes when it adds a manual decision. */
export const MANUAL_DECISION_MESSAGE_PREFIX = 'Manual decision from Web UI';

/** An alert message for display, without the prefix the Web UI adds to manual decisions. */
export function formatAlertMessage(message: string | null | undefined): string | undefined {
  if (typeof message !== 'string') return undefined;
  const trimmed = message.trim();
  const manualPrefix = `${MANUAL_DECISION_MESSAGE_PREFIX}:`;
  const displayed = trimmed.startsWith(manualPrefix) ? trimmed.slice(manualPrefix.length).trim() : trimmed;
  return displayed || undefined;
}

const DECISION_SCENARIO_PATTERN = /^[\w.-]+\/[\w.-]+$/;

export function isValidDecisionScenario(scenario: string): boolean {
  return scenario.length <= 256 && DECISION_SCENARIO_PATTERN.test(scenario);
}

const DECISION_DURATION_PATTERN = /^(\d{1,6})[smhd]$/;

/** Whether a default decision duration is a whole, positive number of seconds, minutes, hours or days, such as 4h. */
export function isValidDefaultDecisionDuration(duration: string): boolean {
  const match = DECISION_DURATION_PATTERN.exec(duration);
  return match !== null && Number.parseInt(match[1], 10) > 0;
}

export interface AddDecisionRequest {
  ip: string;
  duration?: string;
  reason?: string;
  type?: 'ban' | 'captcha';
  scenario?: string;
  scope?: 'all' | 'instance';
  instance_id?: string;
  /** LAPI trusts decisions sent with an alert, so allowlists are checked here unless this is set. */
  bypass_allowlist?: boolean;
}

export interface AllowlistEntry {
  value: string;
  description?: string;
  created_at?: string;
  /** Null when the entry never expires. */
  expiration: string | null;
  /** Instances in the requested scope whose allowlist of this name contains the entry. */
  instance_ids: string[];
}

/** Allowlists with the same name on several instances are combined into one summary. */
export interface AllowlistSummary {
  name: string;
  description?: string;
  created_at?: string;
  updated_at?: string;
  console_managed: boolean;
  /** Instances in the requested scope that have an allowlist of this name. */
  instance_ids: string[];
  entry_count: number;
  /** Entries matching the `q` filter; equals `entry_count` without a filter. */
  matching_entries: number;
}

/** `unsupported` means the LAPI predates centralized allowlists (CrowdSec 1.6.5). */
export type AllowlistSourceStatus = 'available' | 'unsupported' | 'unavailable';

export interface AllowlistInstanceStatus {
  instance_id: string;
  instance_name: string;
  instance_icon?: string;
  status: AllowlistSourceStatus;
  error?: string;
}

export interface AllowlistsResponse {
  instances: AllowlistInstanceStatus[];
  allowlists: AllowlistSummary[];
  partial: boolean;
}

export interface AllowlistEntriesResponse {
  allowlist: AllowlistSummary;
  data: AllowlistEntry[];
  pagination: PaginationMeta;
}

export interface AllowlistCheckInstanceResult {
  instance_id: string;
  instance_name: string;
  instance_icon?: string;
  status: AllowlistSourceStatus;
  allowlisted: boolean;
  /** CrowdSec's description of the matching entries, for example `10.0.0.0/8 from office (VPN)`. */
  reason?: string;
  error?: string;
}

export interface InspectedDecision {
  id: string;
  alert_id: string | null;
  value: string;
  type: string | null;
  origin: string | null;
  scenario: string | null;
  stop_at: string;
  simulated: boolean;
}

export interface IpInspection {
  ip: string;
  instances: Array<{
    instance_id: string;
    instance_name: string;
    instance_icon?: string;
    synced_through: string | null;
    incomplete: boolean;
    allowlist: Pick<AllowlistCheckInstanceResult, 'status' | 'allowlisted' | 'reason'>;
    decisions: InspectedDecision[];
  }>;
}

export interface AllowlistCheckResponse {
  value: string;
  allowlisted: boolean;
  results: AllowlistCheckInstanceResult[];
}

export interface AllowlistMatch {
  instance_id: string;
  instance_name: string;
  reason?: string;
}

/** Body of the `409` returned when a manual decision targets an allowlisted value. */
export interface AllowlistedDecisionResponse {
  error: string;
  code: 'ALLOWLISTED';
  allowlisted: AllowlistMatch[];
}

export interface RefreshIntervalRequest {
  interval: 'manual' | '0' | '5s' | '30s' | '1m' | '5m';
}

export interface BulkDeleteRequest {
  ids?: Array<string | number>;
  refs?: InstanceEntityRef[];
}

export interface CleanupByIpRequest {
  ip: string;
  scope?: 'all' | 'instance';
  instance_id?: string;
}

export interface InstanceOperationResult {
  instance_id: string;
  instance_name: string;
  success: boolean;
  error?: string;
  result?: unknown;
  /** The operation succeeded, but the cache could not be refreshed afterwards: lists show it after the next refresh. */
  sync_error?: string;
}

export interface MultiInstanceOperationResponse {
  results: InstanceOperationResult[];
  succeeded: number;
  failed: number;
}

/** Most values one bulk add accepts; matches the longest list a statistics finding can show. */
export const BULK_ADD_DECISIONS_MAX = 500;

/** Adds one decision per value with the same settings, in one LAPI request per instance. */
export interface BulkAddDecisionRequest extends Omit<AddDecisionRequest, 'ip'> {
  values: string[];
}

export interface BulkAddDecisionResponse extends MultiInstanceOperationResponse {
  /** Values sent to LAPI. */
  added: string[];
  /** Values skipped because they are allowlisted; resend them with `bypass_allowlist` to add them anyway. */
  allowlisted: Array<{ value: string; allowlisted: AllowlistMatch[] }>;
}

/** Most values one manual decision lookup accepts. */
export const MANUAL_DECISION_LOOKUP_MAX = 500;

/** Finds the active manual decisions, such as ones added in this Web UI or with cscli, for the given values. */
export interface ManualDecisionLookupRequest {
  values: string[];
}

export interface ManualDecisionLookupResponse {
  /** One entry per value and instance, with the latest expiry. */
  decisions: Array<{ value: string; instance_id: string; stop_at: string }>;
}

export type DeleteResourceKind = 'alert' | 'decision';

export interface BulkDeleteFailure {
  kind: DeleteResourceKind;
  id: string;
  error: string;
}

export interface BulkDeleteResult {
  requested_alerts: number;
  requested_decisions: number;
  deleted_alerts: number;
  deleted_decisions: number;
  failed: BulkDeleteFailure[];
  ip?: string;
  instance_results?: InstanceOperationResult[];
}

export interface DeleteResult {
  message: string;
}
