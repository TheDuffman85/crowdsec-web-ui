import type { Dispatch, ReactNode, SetStateAction } from 'react';
import type { AllowlistMatch, SyncStatus } from '../../../shared/contracts';

export type {
  AddDecisionRequest,
  AlertSession,
  AlertSessionsResponse,
  AllowlistCheckInstanceResult,
  AllowlistCheckResponse,
  AllowlistEntriesResponse,
  AllowlistEntry,
  AllowlistInstanceStatus,
  AllowlistSummary,
  AllowlistMatch,
  AllowlistedDecisionResponse,
  AllowlistsResponse,
  AllowlistSourceStatus,
  AlertDecision,
  AlertDecisionSummary,
  AlertEvent,
  AlertMeta,
  AlertMetaValue,
  AlertRecord,
  AlertSource,
  ConfigResponse,
  IpInspection,
  InstanceEntityRef,
  InstanceOperationResult,
  InstanceSummary,
  InstanceSyncStatus,
  AllowlistSyncProgress,
  MultiInstanceOperationResponse,
  DashboardAllowlistLocationDatum,
  DashboardAllowlistLocationEntry,
  DashboardAttackLocationDatum,
  DashboardGranularity,
  DashboardInstanceLocationDatum,
  DashboardMapLayersResponse,
  DashboardSimulationFilter,
  DashboardStatListItem,
  DashboardStatsBucket,
  DashboardStatsResponse,
  DashboardStatsSeries,
  DashboardStatsTotals,
  DashboardWorldMapDatum,
  CrowdsecMetricsApiEntity,
  CrowdsecMetricsAppsecEngine,
  CrowdsecMetricsAppsecChallenge,
  CrowdsecMetricsAppsecChallengeReason,
  CrowdsecMetricsLapiRoute,
  CrowdsecMetricsBouncerMode,
  CrowdsecMetricsParserNode,
  CrowdsecMetricsParserSource,
  CrowdsecMetricsResponse,
  CrowdsecMetricsSource,
  CrowdsecMetricsRouteActivity,
  CrowdsecMetricsScenario,
  CrowdsecMetricsTiming,
  CrowdsecMetricsWhitelist,
  BulkAddDecisionRequest,
  BulkAddDecisionResponse,
  BulkDeleteRequest,
  ManualDecisionLookupResponse,
  BulkDeleteResult,
  CleanupByIpRequest,
  NotificationChannel,
  NotificationChannelTestResult,
  NotificationChannelType,
  DeleteResourceKind,
  NotificationDeliveryResult,
  NotificationDeliveryStatus,
  NotificationFilter,
  NotificationItem,
  NotificationListResponse,
  PaginatedResponse,
  PaginationMeta,
  NotificationRule,
  NotificationRuleTestResult,
  NotificationRuleConfig,
  NotificationRuleType,
  NotificationSeverity,
  NotificationSettingsResponse,
  BulkDeleteFailure,
  DecisionListItem,
  FacetField,
  FacetResponse,
  FacetValue,
  SlimAlert,
  SlimDecision,
  StatsAlert,
  StatsDecision,
  SyncStatus,
  TableColumnId,
  TableColumnPreferences,
  TableColumnPreferenceTable,
  UpsertNotificationChannelRequest,
  UpsertNotificationRuleRequest,
  UpdateMetricsSidebarPreferenceRequest,
  UpdateAllowlistsSidebarPreferenceRequest,
  UpdateStatisticsSidebarPreferenceRequest,
  UpdateManualRefreshSettingRequest,
  UpdateIpInspectorSettingRequest,
  UpdateManualDecisionScenariosRequest,
  UpdateManualDecisionDefaultDurationRequest,
  ManualDecisionScenarioSettings,
  UpdateCheckResponse,
} from '../../../shared/contracts';

export interface DateRangeSelection {
  start: string;
  end: string;
}

export type SimulationFilter = 'all' | 'live' | 'simulated';

export interface DashboardFilters {
  dateRange: DateRangeSelection | null;
  dateRangeSticky: boolean;
  country: string | null;
  scenario: string | null;
  as: string | null;
  ip: string | null;
  target: string | null;
  simulation: SimulationFilter;
}

export interface AggregatedChartPoint {
  date: string;
  count: number;
  label: string;
  fullDate: string;
}

export interface StatListItem {
  label: string;
  count: number;
  value?: string;
  countryCode?: string;
}

export interface WorldMapDatum {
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

export type ActivityChartSeriesPoint = AggregatedChartPoint;
export type ManualRefreshMode = 'delta' | 'latest' | 'full';

/** An instance whose LAPI refuses to delete alerts that are already removed here. */
export interface BlockedAlertDeletionInstance {
  instanceId: string;
  instanceName: string;
  queued: number;
  reason: string;
  lastRequestedAt: string;
}

export interface RefreshContextValue {
  lastUpdated: Date | null;
  setLastUpdated: Dispatch<SetStateAction<Date | null>>;
  intervalMs: number;
  nextRefreshAt: Date | null;
  setIntervalMs: (newIntervalMs: number) => Promise<void>;
  refreshSignal: number;
  /** Whether a historical sync is running. The full status is in useSyncStatus(). */
  isSyncing: boolean;
  manualRefreshEnabled?: boolean;
  /** Whether the IP Inspector is available (`ui.ipInspectorEnabled`); undefined until the config is known. */
  ipInspectorEnabled?: boolean;
  lapiConnections?: Record<string, boolean> | null;
  /** Whether the data pages warn about an incomplete last sync (`ui.syncWarningVisible`). */
  syncWarningVisible?: boolean;
  blockedAlertDeletions?: BlockedAlertDeletionInstance[];
  refreshNow?: (mode: ManualRefreshMode) => Promise<void>;
}

export interface NotificationUnreadContextValue {
  unreadCount: number;
  setUnreadCount: Dispatch<SetStateAction<number>>;
  refreshUnreadCount: () => Promise<void>;
}

export interface ApiPermissionError extends Error {
  helpLink?: string;
  helpText?: string;
}

/** Thrown by `addDecision` when the target value is allowlisted and the request did not bypass it. */
export interface AllowlistedDecisionError extends Error {
  code: 'ALLOWLISTED';
  allowlisted: AllowlistMatch[];
}

export interface WithChildren {
  children: ReactNode;
}
