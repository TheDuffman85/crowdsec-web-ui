import { isIP } from 'node:net';
import type {
  AlertDecision,
  AlertMetaValue,
  AlertSpikeRuleConfig,
  ApplicationUpdateRuleConfig,
  CrowdsecUpdateRuleConfig,
  AlertRecord,
  AlertThresholdRuleConfig,
  IpBanRuleConfig,
  LapiAvailabilityRuleConfig,
  LapiStatus,
  NewAlertDecisionRuleConfig,
  NewCveRuleConfig,
  NotificationChannel,
  NotificationChannelTestResult,
  NotificationChannelType,
  NotificationDeliveryResult,
  NotificationFilter,
  NotificationItem,
  NotificationListResponse,
  NotificationRule,
  NotificationRuleTestResult,
  NotificationRuleConfig,
  NotificationRuleType,
  NotificationSeverity,
  NotificationSettingsResponse,
  UpsertNotificationChannelRequest,
  UpsertNotificationRuleRequest,
} from '../shared/contracts';
import { CrowdsecDatabase } from './database';
import { lapiAvailabilityIncidentPrefix } from './notifications/incident-keys';
import {
  UNMIGRATED_MQTT_DESTINATION,
  getNotificationProvider,
  getNotificationProviderTypes,
  type NotificationProviderContext,
  type NotificationProviderPayload,
} from './notifications/providers';
import type { NotificationOutboundGuard } from './notifications/outbound-guard';
import type { NotificationSecretStore } from './notifications/secret-store';
import type { UpdateChecker } from './update-check';
import type { CrowdsecUpdateChecker, CrowdsecUpdateObservation } from './crowdsec-update-check';
import { getServerTranslator, type Translator } from './i18n';
import { getAppName } from './branding';
import type { DateFormat, TimeFormat } from './config';
import { formatDateTime } from './utils/date-time';
import { validateDiscordHiddenFields } from '../shared/discord';
import { isUnspecifiedSourceAddress } from '../shared/source';
import { formatUpdateTargetVersion } from '../shared/update-tag';
import {
  ALERT_RECORD_COLUMNS,
  DECISION_RECORD_COLUMNS,
  alertFromRow,
  decisionFromRow,
  type NormalizedAlertRow,
  type NormalizedDecisionRow,
} from './normalized-record';
import type { DatabaseQueryWorker } from './query-worker-client';
import type { DatabaseWrite } from './sync-worker-client';

const NOTIFICATION_WRITE_BATCH_SIZE = 100;
const CVE_LOOKUP_TIMEOUT_MS = 10_000;
/** How long no CVE is looked up after NVD failed or refused a request. */
const CVE_LOOKUP_PAUSE_MS = 5 * 60_000;
/** NVD counts requests in a rolling window of 30 seconds. */
const CVE_RATE_LIMIT_PAUSE_MS = 30_000;
/** No further lookup starts once an evaluation of a rule has spent this long; the next one continues. */
const CVE_LOOKUP_BUDGET_MS = 10_000;
const UNLISTED_CVE_RETRY_MS = 60 * 60_000;
/** How long a lookup without a date puts a CVE behind the others. */
const UNDATED_CVE_MEMORY_MS = 24 * 60 * 60_000;
/** Destinations that send through an integration, which can be turned off in Settings. */
const INTEGRATION_CHANNEL_TYPES: NotificationChannelType[] = ['mqtt', 'telegram', 'discord'];

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type RuleConfigInput = NotificationRuleConfig | Record<string, AlertMetaValue>;

export interface NotificationServiceOptions {
  database: CrowdsecDatabase;
  queryWorker?: Pick<DatabaseQueryWorker, 'all' | 'get'>;
  /** Runs writes to state.db. */
  writeDatabase?: DatabaseWrite;
  /** Runs writes to cache.db, which the sync helper writes too. */
  writeCache?: DatabaseWrite;
  fetchImpl?: FetchLike;
  publishMqtt?: NotificationProviderContext['publishMqtt'];
  /** Why an MQTT topic cannot be used by a destination, or null if it can. */
  checkMqttTopic?: (topic: string) => string | null;
  sendDiscord?: NotificationProviderContext['sendDiscord'];
  sendTelegram?: NotificationProviderContext['sendTelegram'];
  /** Why nothing is sent to destinations of a type, because their integration is turned off, or null if it is on. */
  describeTurnedOff?: (type: NotificationChannelType) => string | null;
  updateChecker?: UpdateChecker;
  crowdsecUpdateChecker?: CrowdsecUpdateChecker;
  getLapiStatus?: () => LapiStatus;
  getLapiStatuses?: () => Array<{ instanceId: string; instanceName: string; status: LapiStatus }>;
  /** The instance `getLapiStatus` reports on, so that its notifications reach users scoped to it. */
  lapiInstance?: { id: string; name: string };
  outboundGuard: NotificationOutboundGuard;
  hostname?: string;
  secretStore: NotificationSecretStore;
  debugPayloads?: boolean;
  timeZone?: string | null;
  timeFormat?: TimeFormat;
  dateFormat?: DateFormat;
  instanceAware?: boolean;
  instances?: ReadonlyArray<{ id: string; name: string }>;
  /** When each instance was last read from its LAPI, or null if it was not. */
  getInstancesSyncedAt?: () => ReadonlyMap<string, string | null>;
}

/** Where a rule that reports single records starts to look, for all instances and for those it can start later for. */
interface RecordWindow {
  start: Date;
  instanceStarts: ReadonlyMap<string, Date>;
}

interface NotificationCandidate {
  dedupeKey: string;
  title: string;
  message: string;
  metadata: Record<string, AlertMetaValue>;
  incidentStartedAt?: string;
  severity?: NotificationSeverity;
  /** Set when different records share the key: a record this long after the last one is a new incident. */
  recurrence?: { recordedAt: number; afterMs: number };
}

interface NotificationIncidentState {
  incidentKey: string;
  firstSeenAt: string;
  lastSeenAt: string;
  resolvedAt: string | null;
}

interface NotificationDeliveryRuleContext {
  id: string;
  name: string;
  type: NotificationRuleType | 'test';
}

interface NotificationDeliveryError extends Error {
  status?: number;
  responseSnippet?: string;
  requestBodySnippet?: string;
}

export interface NotificationService {
  listSettings: () => NotificationSettingsResponse;
  /** `instanceIds` limits the list to notifications about those instances; leave it out for all. */
  listNotifications: (page?: number, pageSize?: number, instanceIds?: string[]) => NotificationListResponse;
  /** Of `ids`, those a user limited to `instanceIds` may see. */
  visibleNotificationIds: (ids: string[], instanceIds: string[]) => string[];
  createChannel: (input: UpsertNotificationChannelRequest) => Promise<NotificationChannel>;
  updateChannel: (id: string, input: UpsertNotificationChannelRequest) => Promise<NotificationChannel>;
  deleteChannel: (id: string) => Promise<void>;
  createRule: (input: UpsertNotificationRuleRequest) => Promise<NotificationRule>;
  updateRule: (id: string, input: UpsertNotificationRuleRequest) => Promise<NotificationRule>;
  deleteRule: (id: string) => Promise<void>;
  deleteNotification: (id: string) => Promise<boolean>;
  deleteNotifications: (ids: string[]) => Promise<number>;
  deleteReadNotifications: () => Promise<number>;
  markNotificationRead: (id: string) => Promise<boolean>;
  markNotificationsRead: (ids: string[]) => Promise<number>;
  markAllNotificationsRead: () => Promise<number>;
  testChannel: (id: string) => Promise<NotificationChannelTestResult>;
  testRule: (id: string) => Promise<NotificationRuleTestResult>;
  evaluateRules: (now?: Date) => Promise<void>;
}

/** Incidents and history could not be saved, which affects every rule. */
class NotificationWriteError extends Error {}

export function createNotificationService(options: NotificationServiceOptions): NotificationService {
  const database = options.database;
  const writeDatabase: DatabaseWrite = options.writeDatabase ?? (async (operation) => operation());
  const writeCache: DatabaseWrite = options.writeCache ?? (async (operation) => operation());
  const queryWorker = options.queryWorker || {
    all: async <T>(sql: string, params: unknown[] = []) => database.db.prepare(sql).all(...params) as T[],
    get: async <T>(sql: string, params: unknown[] = []) => database.db.prepare(sql).get(...params) as T,
  };
  const fetchImpl = options.fetchImpl || fetch;
  const updateChecker = options.updateChecker;
  const crowdsecUpdateChecker = options.crowdsecUpdateChecker;
  const getLapiStatus = options.getLapiStatus;
  const getLapiStatuses = options.getLapiStatuses;
  const lapiInstance = options.lapiInstance ?? { id: 'default', name: 'CrowdSec' };
  const outboundGuard = options.outboundGuard;
  const secretStore = options.secretStore;
  const debugPayloads = options.debugPayloads === true;
  const instanceAware = options.instanceAware === true;
  const instanceNames = new Map((options.instances || []).map((instance) => [instance.id, instance.name]));
  const instanceOrder = new Map((options.instances || []).map((instance, index) => [instance.id, index]));
  const previousEvaluations = new Map<string, { at: number; readThrough: Map<string, number>; lastRecordedAt: Map<string, number> }>();
  // Evaluations hold up the cache refresh, so they must not wait for NVD again and again.
  let cveLookupsPausedUntil = 0;
  const unlistedCves = new Map<string, number>();
  /** When a CVE was last looked up without getting its date, because the lookup failed or NVD does not list it. */
  const undatedCves = new Map<string, number>();

  return {
    listSettings,
    listNotifications,
    visibleNotificationIds,
    createChannel,
    updateChannel,
    deleteChannel,
    createRule,
    updateRule,
    deleteRule,
    deleteNotification,
    deleteNotifications,
    deleteReadNotifications,
    markNotificationRead,
    markNotificationsRead,
    markAllNotificationsRead,
    testChannel,
    testRule,
    evaluateRules,
  };

  function listSettings(): NotificationSettingsResponse {
    return {
      channels: loadChannels(true),
      turned_off_types: INTEGRATION_CHANNEL_TYPES.filter((type) => options.describeTurnedOff?.(type)),
      rules: loadRules(),
    };
  }

  function visibleNotificationIds(ids: string[], instanceIds: string[]): string[] {
    return database.listScopedNotificationIds(instanceIds, ids);
  }

  function listNotifications(page = 1, pageSize = 50, instanceIds?: string[]): NotificationListResponse {
    const total = instanceIds ? database.countScopedNotifications(instanceIds) : database.countNotifications();
    const safePage = Math.max(1, page);
    const safePageSize = Math.max(1, pageSize);
    const rows = instanceIds
      ? database.listScopedNotificationsPage(safePage, safePageSize, instanceIds)
      : database.listNotificationsPage(safePage, safePageSize);
    const data = rows.map((row) => ({
      id: String(row.id),
      rule_id: String(row.rule_id),
      rule_name: String(row.rule_name),
      rule_type: normalizeRuleType(row.rule_type),
      severity: normalizeSeverity(row.severity),
      title: String(row.title),
      message: String(row.message),
      created_at: String(row.created_at),
      read_at: row.read_at ? String(row.read_at) : null,
      metadata: parseJsonRecord(row.metadata_json),
      deliveries: parseJsonArray<NotificationDeliveryResult>(row.deliveries_json),
    }));

    return {
      data,
      pagination: {
        page: safePage,
        page_size: safePageSize,
        total,
        total_pages: Math.ceil(total / safePageSize),
        unfiltered_total: total,
      },
      selectable_ids: instanceIds ? database.listScopedNotificationIds(instanceIds) : database.listNotificationIds(),
      unread_count: instanceIds ? database.countScopedNotifications(instanceIds, true) : database.countUnreadNotifications(),
    };
  }

  async function createChannel(input: UpsertNotificationChannelRequest): Promise<NotificationChannel> {
    const now = new Date().toISOString();
    const channel = normalizeChannelInput(input, null, crypto.randomUUID(), now);
    await writeDatabase(() => saveChannel(channel));
    return sanitizeChannel(channel);
  }

  async function updateChannel(id: string, input: UpsertNotificationChannelRequest): Promise<NotificationChannel> {
    const existing = getStoredChannel(id);
    if (!existing) {
      throw new Error('Notification channel not found');
    }

    const channel = normalizeChannelInput(input, existing, id, existing.created_at);
    await writeDatabase(() => saveChannel(channel));
    return sanitizeChannel(channel);
  }

  async function deleteChannel(id: string): Promise<void> {
    await writeDatabase(() => {
      database.deleteNotificationChannel(id);

      for (const rule of loadRules()) {
        if (!rule.channel_ids.includes(id)) {
          continue;
        }
        saveRule({
          ...rule,
          channel_ids: rule.channel_ids.filter((value) => value !== id),
          updated_at: new Date().toISOString(),
        });
      }
    });
  }

  async function createRule(input: UpsertNotificationRuleRequest): Promise<NotificationRule> {
    const now = new Date().toISOString();
    const rule = normalizeRuleInput(input, null, crypto.randomUUID(), now);
    await writeDatabase(() => saveRule(rule));
    return rule;
  }

  async function updateRule(id: string, input: UpsertNotificationRuleRequest): Promise<NotificationRule> {
    const existing = getStoredRule(id);
    if (!existing) {
      throw new Error('Notification rule not found');
    }

    const rule = normalizeRuleInput(input, existing, id, existing.created_at);
    await writeDatabase(() => {
      saveRule(rule);
      if (shouldResetIncidentState(existing, rule)) {
        database.deleteNotificationIncidentsByRule(id);
        previousEvaluations.delete(id);
      }
    });
    return rule;
  }

  async function deleteRule(id: string): Promise<void> {
    await writeDatabase(() => {
      database.deleteNotificationIncidentsByRule(id);
      database.deleteNotificationRule(id);
    });
  }

  function deleteNotification(id: string): Promise<boolean> {
    return writeDatabase(() => database.deleteNotification(id));
  }

  function deleteNotifications(ids: string[]): Promise<number> {
    return writeDatabase(() => database.deleteNotifications(ids));
  }

  function deleteReadNotifications(): Promise<number> {
    return writeDatabase(() => database.deleteReadNotifications());
  }

  function markNotificationRead(id: string): Promise<boolean> {
    return writeDatabase(() => database.markNotificationRead(id, new Date().toISOString()));
  }

  function markNotificationsRead(ids: string[]): Promise<number> {
    return writeDatabase(() => database.markNotificationsRead(ids, new Date().toISOString()));
  }

  function markAllNotificationsRead(): Promise<number> {
    return writeDatabase(() => database.markAllNotificationsRead(new Date().toISOString()));
  }

  async function testChannel(id: string): Promise<NotificationChannelTestResult> {
    const channel = getStoredChannel(id);
    if (!channel) {
      throw new Error('Notification channel not found');
    }
    if (!channel.enabled) {
      throw new Error('Enable the notification channel before testing it');
    }
    const t = getServerTranslator(database);

    const candidate: NotificationCandidate = {
      title: t('server.notifications.test.title'),
      message: t('server.notifications.test.message', {
        appName: getAppName(database),
        timestamp: formatDateTime(new Date(), options.timeZone ?? null, options.timeFormat ?? 'browser', options.dateFormat ?? 'browser'),
      }),
      metadata: { kind: 'test' },
      dedupeKey: `test:${Date.now()}`,
    };
    const delivery = await sendToChannel(channel, candidate, 'info', {
      id: 'test',
      name: t('server.notifications.test.ruleName'),
      type: 'test',
    });
    if (delivery.status !== 'delivered') {
      throw new Error(delivery.error || 'Test notification failed');
    }
    return { success: true, title: candidate.title, message: candidate.message, delivery };
  }

  async function testRule(id: string): Promise<NotificationRuleTestResult> {
    const rule = getStoredRule(id);
    if (!rule) {
      throw new Error('Notification rule not found');
    }

    const channels = loadChannels(false).filter((channel) => channel.enabled && rule.channel_ids.includes(channel.id));
    if (channels.length === 0) {
      throw new Error('This rule has no enabled outbound destinations');
    }

    const now = new Date();
    const t = getServerTranslator(database);
    const candidates = rule.type === 'crowdsec-update'
      ? evaluateCrowdsecUpdateRule(rule, await crowdsecUpdateChecker?.() || [], t)
      : await evaluateRule(rule, now, t);
    const source: NotificationRuleTestResult['source'] = candidates.length > 0 ? 'current' : 'sample';
    const candidate = candidates.at(-1) || createSampleRuleCandidate(rule, now, t);
    const testCandidate: NotificationCandidate = {
      ...candidate,
      title: t('server.notifications.ruleTest.title', { title: candidate.title }),
      metadata: { ...candidate.metadata, kind: 'test', test_source: source },
      dedupeKey: `test:${crypto.randomUUID()}`,
    };
    const deliveries = await Promise.all(channels.map((channel) =>
      sendToChannel(channel, testCandidate, candidate.severity || rule.severity, rule)));

    return { source, title: testCandidate.title, message: testCandidate.message, deliveries };
  }

  function createSampleRuleCandidate(rule: NotificationRule, now: Date, t: Translator): NotificationCandidate {
    const name = { ruleName: rule.name };
    const timestamp = now.toISOString();
    const sample = (title: string, message: string, metadata: Record<string, AlertMetaValue>): NotificationCandidate => ({
      dedupeKey: 'sample', title, message, metadata,
    });

    if (rule.type === 'alert-spike') {
      const config = normalizeRuleConfig('alert-spike', rule.config);
      const count = Math.max(10, config.minimum_current_alerts, Math.ceil(config.percent_increase / 100) + 2);
      const previousCount = 1;
      const percent = (count - previousCount) * 100;
      return sample(t('server.notifications.alertSpike.title', name),
        t('server.notifications.alertSpike.message', { count, minutes: config.window_minutes, percent, previousCount }),
        { current_count: count, previous_count: previousCount, increase_percent: percent, window_minutes: config.window_minutes });
    }
    if (rule.type === 'alert-threshold') {
      const config = normalizeRuleConfig('alert-threshold', rule.config);
      return sample(t('server.notifications.alertThreshold.title', name),
        t('server.notifications.alertThreshold.message', { count: config.alert_threshold, minutes: config.window_minutes, threshold: config.alert_threshold }),
        { matched_alerts: config.alert_threshold, threshold: config.alert_threshold, window_minutes: config.window_minutes });
    }
    if (rule.type === 'new-alert-decision') {
      const config = normalizeRuleConfig('new-alert-decision', rule.config);
      if (config.event_type === 'decision') {
        return sample(t('server.notifications.newEvent.decisionTitle', name),
          t('server.notifications.newEvent.decisionMessage', { id: '1', type: 'ban', value: '192.0.2.1', scenario: 'example/scenario', target: 'ssh', createdAt: timestamp, stopAt: timestamp }),
          { event_type: 'decision', decision_id: '1', type: 'ban', value: '192.0.2.1', scenario: 'example/scenario', target: 'ssh', created_at: timestamp, stop_at: timestamp });
      }
      return sample(t('server.notifications.newEvent.alertTitle', name),
        t('server.notifications.newEvent.alertMessage', { id: '1', scenario: 'example/scenario', source: '192.0.2.1', target: 'ssh', createdAt: timestamp, description: t('server.notifications.ruleTest.sampleAlert') }),
        { event_type: 'alert', alert_id: '1', scenario: 'example/scenario', source: '192.0.2.1', target: 'ssh', created_at: timestamp, message: t('server.notifications.ruleTest.sampleAlert') });
    }
    if (rule.type === 'new-cve') {
      return sample(t('server.notifications.newCve.title', name),
        t('server.notifications.newCve.message', { cveId: `CVE-${now.getUTCFullYear()}-0001`, ageDays: 1, count: 1 }),
        { cve_id: `CVE-${now.getUTCFullYear()}-0001`, age_days: 1, matched_alerts: 1 });
    }
    if (rule.type === 'ip-ban') {
      return sample(t('server.notifications.ipBan.title', name),
        t('server.notifications.ipBan.message', { value: '192.0.2.1', scenarioDetail: '', stopAtDetail: '' }),
        { decision_id: '1', value: '192.0.2.1', type: 'ban', scenario: null, stop_at: null });
    }
    if (rule.type === 'application-update') {
      return sample(t('server.notifications.applicationUpdate.title', name),
        t('server.notifications.applicationUpdate.message', { appName: getAppName(database), currentVersion: 'v1.0.0', targetVersion: 'v1.1.0' }),
        { update_available: true, local_version: 'v1.0.0', remote_version: 'v1.1.0' });
    }
    if (rule.type === 'crowdsec-update') {
      return sample(t('server.notifications.crowdsecUpdate.title', name),
        t('server.notifications.crowdsecUpdate.message', { instanceName: 'CrowdSec', endpointName: 'LAPI', currentVersion: 'v1.0.0', targetVersion: 'v1.1.0' }),
        { instance_name: 'CrowdSec', endpoint_name: 'LAPI', local_version: 'v1.0.0', remote_version: 'v1.1.0' });
    }
    const config = normalizeRuleConfig('lapi-availability', rule.config);
    return sample(t('server.notifications.lapiUnavailable.title', name),
      t('server.notifications.lapiUnavailable.message', { seconds: config.outage_threshold_seconds }),
      { outage_threshold_seconds: config.outage_threshold_seconds, outage_duration_seconds: config.outage_threshold_seconds });
  }

  async function evaluateRules(now = new Date()): Promise<void> {
    const rules = loadRules().filter((rule) => rule.enabled);
    const enabledRuleIds = new Set(rules.map((rule) => rule.id));
    for (const id of previousEvaluations.keys()) {
      if (!enabledRuleIds.has(id)) previousEvaluations.delete(id);
    }
    if (rules.length === 0) {
      return;
    }

    // What is found now is not sent through an integration that is off now, even if it is turned on again before its turn comes.
    const activeChannels = loadChannels(false).filter((channel) => channel.enabled && !options.describeTurnedOff?.(channel.type));
    const t = getServerTranslator(database);
    for (const rule of rules) {
      try {
        await evaluateAndNotify(rule, now, activeChannels, t);
      } catch (error) {
        // What cannot be recorded is sent again next time, so do not send for the other rules as well.
        if (error instanceof NotificationWriteError) throw error;
        console.error(`Failed to evaluate notification rule "${rule.name}":`, error);
      }
    }
  }

  async function evaluateAndNotify(rule: NotificationRule, now: Date, activeChannels: NotificationChannel[], t: Translator): Promise<void> {
    const timestamp = now.toISOString();
    if (rule.type === 'crowdsec-update' && !crowdsecUpdateChecker) return;
    // Taken before the records are read: a sync that ends in between may add some that are missed here.
    const readThrough = getReadThrough(rule.id, now);
    const crowdsecObservations = rule.type === 'crowdsec-update'
      ? await crowdsecUpdateChecker?.() || []
      : null;
    // Incidents this evaluation cannot decide on. They stay as they are, or they would be reported again.
    const undecidedKeys = new Set<string>();
    const matches = crowdsecObservations
      ? evaluateCrowdsecUpdateRule(rule, crowdsecObservations, t)
      : await evaluateRule(rule, now, t, undecidedKeys);
    const activeIncidents = loadActiveIncidents(rule.id);
    const recurrences = findRecurrences(matches, activeIncidents, previousEvaluations.get(rule.id)?.lastRecordedAt);
    const candidates = dedupeCandidates(matches)
      .map((candidate) => recurrences.repeated.get(candidate.dedupeKey) || candidate);
    const candidateKeys = new Set(candidates.map((candidate) => candidate.dedupeKey));
    const unknownPrefixes = crowdsecObservations?.filter((observation) => observation.updateAvailable === null)
      .map((observation) => crowdsecUpdateIncidentPrefix(observation)) || [];

    const writes: Array<() => void> = [];

    for (const incident of activeIncidents.values()) {
      if (!candidateKeys.has(incident.incidentKey)
        && !undecidedKeys.has(incident.incidentKey)
        && !unknownPrefixes.some((prefix) => incident.incidentKey.startsWith(prefix))) {
        writes.push(() => {
          database.resolveNotificationIncident(rule.id, incident.incidentKey, timestamp);
          if (rule.type === 'application-update' || rule.type === 'crowdsec-update') {
            database.deleteNotificationByRuleAndDedupeKey(rule.id, incident.incidentKey);
          }
        });
      }
    }

    for (const candidate of candidates) {
      const existingIncident = activeIncidents.get(candidate.dedupeKey);
      if (existingIncident && !recurrences.repeated.has(candidate.dedupeKey)) {
        writes.push(() => database.upsertNotificationIncident({
          $rule_id: rule.id,
          $incident_key: existingIncident.incidentKey,
          $first_seen_at: existingIncident.firstSeenAt,
          $last_seen_at: timestamp,
          $resolved_at: null,
        }));
        continue;
      }

      const candidateSeverity = candidate.severity || rule.severity;
      // Sent at the same time, so a destination that times out does not hold back the others.
      // MQTT destinations share a broker and its client ID, which only one connection can use, so they take turns.
      let mqttTurn: Promise<unknown> = Promise.resolve();
      const results = await Promise.all(activeChannels
        .filter((channel) => rule.channel_ids.includes(channel.id))
        .map((channel) => {
          const send = () => sendToChannel(channel, candidate, candidateSeverity, rule);
          if (channel.type !== 'mqtt') return send();
          const delivery = mqttTurn.then(send);
          mqttTurn = delivery;
          return delivery;
        }));
      // Like a destination that is disabled itself, one whose integration is turned off does not count.
      const deliveries: NotificationDeliveryResult[] = results.filter((delivery) => delivery.status !== 'skipped');

      // Later evaluations do not resend, so a failed or missing delivery has to stay unread in the app.
      const markRead = rule.mark_read_on_delivery
        && deliveries.length > 0
        && deliveries.every((delivery) => delivery.status === 'delivered');
      const incidentStartedAt = candidate.incidentStartedAt || timestamp;
      writes.push(() => {
        database.insertNotification({
          $id: crypto.randomUUID(),
          $created_at: timestamp,
          $updated_at: timestamp,
          $rule_id: rule.id,
          $rule_name: rule.name,
          $rule_type: rule.type,
          $severity: candidateSeverity,
          $title: candidate.title,
          $message: candidate.message,
          $read_at: markRead ? timestamp : null,
          $metadata_json: JSON.stringify(candidate.metadata),
          $deliveries_json: JSON.stringify(deliveries),
          $dedupe_key: candidate.dedupeKey,
        });
        database.upsertNotificationIncident({
          $rule_id: rule.id,
          $incident_key: candidate.dedupeKey,
          $first_seen_at: incidentStartedAt,
          $last_seen_at: timestamp,
          $resolved_at: null,
        });
      });
      // Record sent notifications promptly so a crash cannot resend a large backlog.
      if (writes.length >= NOTIFICATION_WRITE_BATCH_SIZE) await flushWrites(writes);
    }
    await flushWrites(writes);
    previousEvaluations.set(rule.id, { at: now.getTime(), readThrough, lastRecordedAt: recurrences.lastRecordedAt });
  }

  // Rules that report single records look back one window before their previous evaluation.
  // Evaluations follow refreshes, which can be further apart than the window, above all
  // while the application is idle. The overlap covers records that were created before the
  // previous evaluation but reached the cache after it; incidents keep them from repeating.
  // Every instance has its own start. An evaluation also follows the syncs of the other instances and
  // failed ones, and must not move past the records that an instance has yet to deliver.
  function getRecordWindow(ruleId: string, windowMinutes: number, now: Date): RecordWindow {
    const previous = previousEvaluations.get(ruleId);
    const startFrom = (reference = now.getTime()) => new Date(Math.min(now.getTime(), reference) - windowMinutes * 60_000);
    const instanceStarts = new Map([...previous?.readThrough ?? []].map(([id, reference]) => [id, startFrom(reference)]));
    if (instanceStarts.size === 0) return { start: startFrom(previous?.at), instanceStarts };
    return { start: new Date(Math.min(...[...instanceStarts.values()].map(Number))), instanceStarts };
  }

  /** Up to when the records of each instance are known after this evaluation. Never goes back, or resolved incidents would be reported again. */
  function getReadThrough(ruleId: string, now: Date): Map<string, number> {
    const previous = previousEvaluations.get(ruleId)?.readThrough;
    return new Map([...options.getInstancesSyncedAt?.() ?? []].map(([id, syncedAt]) => [
      id,
      Math.max(previous?.get(id) ?? now.getTime(), syncedAt ? Math.min(Date.parse(syncedAt), now.getTime()) : 0),
    ]));
  }

  // state.db commits are fully synced, so incident and history updates share bounded
  // transactions instead of committing every row on its own. Each batch yields afterwards,
  // also when candidate processing continues, so timers and requests run in between.
  async function flushWrites(writes: Array<() => void>): Promise<void> {
    while (writes.length > 0) {
      const batch = writes.splice(0, NOTIFICATION_WRITE_BATCH_SIZE);
      try {
        await writeDatabase(() => database.transaction<void>(() => {
          for (const write of batch) write();
        })(undefined));
      } catch (error) {
        throw new NotificationWriteError(error instanceof Error ? error.message : String(error), { cause: error });
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  // Evaluations can be so far apart that a record still keeps its incident open when the next
  // one with the same key arrives. The time between the records tells whether it is a new
  // incident. `known` holds the latest record per key as of the previous evaluation; without
  // it, after a restart, the time of that evaluation stands in.
  function findRecurrences(
    candidates: NotificationCandidate[],
    activeIncidents: Map<string, NotificationIncidentState>,
    known?: Map<string, number>,
  ): { repeated: Map<string, NotificationCandidate>; lastRecordedAt: Map<string, number> } {
    const repeated = new Map<string, NotificationCandidate>();
    const latest = new Map<string, number>();
    const records = candidates
      .flatMap((candidate) => candidate.recurrence ? [{ candidate, ...candidate.recurrence }] : [])
      .sort((left, right) => left.recordedAt - right.recordedAt);
    for (const { candidate, recordedAt, afterMs } of records) {
      const key = candidate.dedupeKey;
      const incident = activeIncidents.get(key);
      // An incident starts with the record it reported, which an interrupted evaluation may not have remembered.
      const previous = latest.get(key) ?? (incident
        ? Math.max(known?.get(key) ?? Date.parse(incident.lastSeenAt), Date.parse(incident.firstSeenAt))
        : recordedAt);
      if (incident && recordedAt - previous >= afterMs) repeated.set(key, candidate);
      latest.set(key, Math.max(previous, recordedAt));
    }
    return { repeated, lastRecordedAt: latest };
  }

  function dedupeCandidates(candidates: NotificationCandidate[]): NotificationCandidate[] {
    const seenKeys = new Set<string>();
    return candidates.filter((candidate) => {
      if (seenKeys.has(candidate.dedupeKey)) {
        return false;
      }
      seenKeys.add(candidate.dedupeKey);
      return true;
    });
  }

  function getStoredChannel(id: string): NotificationChannel | null {
    const row = database.getNotificationChannelById(id);
    return row ? hydrateChannel(row) : null;
  }

  function getStoredRule(id: string): NotificationRule | null {
    const row = database.getNotificationRuleById(id);
    return row ? hydrateRule(row) : null;
  }

  function loadChannels(sanitize = true): NotificationChannel[] {
    return database.listNotificationChannels().map((row) => {
      const channel = hydrateChannel(row);
      return sanitize ? sanitizeChannel(channel) : channel;
    });
  }

  function loadRules(): NotificationRule[] {
    return database.listNotificationRules().map(hydrateRule);
  }

  function loadActiveIncidents(ruleId: string): Map<string, NotificationIncidentState> {
    return new Map(
      database
        .listActiveNotificationIncidents(ruleId)
        .map((row) => [
          String(row.incident_key),
          {
            incidentKey: String(row.incident_key),
            firstSeenAt: String(row.first_seen_at),
            lastSeenAt: String(row.last_seen_at),
            resolvedAt: row.resolved_at == null ? null : String(row.resolved_at),
          } satisfies NotificationIncidentState,
        ]),
    );
  }

  function hydrateChannel(row: {
    id?: string;
    created_at?: string;
    updated_at?: string;
    name?: string;
    type?: string;
    enabled?: number;
    config_json?: string;
  }): NotificationChannel {
    const type = normalizeChannelType(row.type);
    const provider = getNotificationProvider(type);
    const parsedConfig = secretStore.parseConfig(String(row.config_json || '{}'));
    const config = provider.normalizeConfig(parsedConfig.config as Record<string, AlertMetaValue>);
    const configuredSecrets = provider.getConfiguredSecrets(config);
    if (configuredSecrets.length > 0 && !parsedConfig.isEncrypted && !secretStore.hasKey()) {
      throw new Error('A notification secret key is required to load notification destinations with saved secrets');
    }
    return {
      id: String(row.id),
      name: String(row.name),
      type,
      enabled: row.enabled === 1,
      config,
      configured_secrets: configuredSecrets,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  function hydrateRule(row: {
    id?: string;
    created_at?: string;
    updated_at?: string;
    name?: string;
    type?: string;
    enabled?: number;
    severity?: string;
    channel_ids_json?: string;
    mark_read_on_delivery?: number;
    config_json?: string;
  }): NotificationRule {
    const type = normalizeRuleType(row.type);
    return {
      id: String(row.id),
      name: String(row.name),
      type,
      enabled: row.enabled === 1,
      severity: normalizeSeverity(row.severity),
      channel_ids: parseJsonArray<string>(row.channel_ids_json).filter((value): value is string => typeof value === 'string'),
      mark_read_on_delivery: row.mark_read_on_delivery === 1,
      config: normalizeRuleConfig(type, parseJsonRecord(row.config_json)),
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
    };
  }

  function saveChannel(channel: NotificationChannel): void {
    const provider = getNotificationProvider(channel.type);
    database.upsertNotificationChannel({
      $id: channel.id,
      $created_at: channel.created_at,
      $updated_at: channel.updated_at,
      $name: channel.name,
      $type: channel.type,
      $enabled: channel.enabled ? 1 : 0,
      $config_json: secretStore.serializeConfig(channel.config, provider.getConfiguredSecrets(channel.config).length > 0),
    });
  }

  function saveRule(rule: NotificationRule): void {
    database.upsertNotificationRule({
      $id: rule.id,
      $created_at: rule.created_at,
      $updated_at: rule.updated_at,
      $name: rule.name,
      $type: rule.type,
      $enabled: rule.enabled ? 1 : 0,
      $severity: rule.severity,
      $channel_ids_json: JSON.stringify(rule.channel_ids),
      $mark_read_on_delivery: rule.mark_read_on_delivery ? 1 : 0,
      $config_json: JSON.stringify(rule.config),
    });
  }

  function sanitizeChannel(channel: NotificationChannel): NotificationChannel {
    const provider = getNotificationProvider(channel.type);
    return { ...channel, config: provider.maskConfig(channel.config) };
  }

  function normalizeChannelInput(
    input: UpsertNotificationChannelRequest,
    existing: NotificationChannel | null,
    id: string,
    createdAt: string,
  ): NotificationChannel {
    const type = normalizeChannelType(input.type);
    const provider = getNotificationProvider(type);
    const name = String(input.name || '').trim();
    if (!name) {
      throw new Error('Channel name is required');
    }

    if (type === 'mqtt' && input.config && 'brokerUrl' in input.config) {
      // Ignoring it would send the notifications to another broker than the one asked for.
      throw new Error('The MQTT broker is set up under Settings → Integrations and not in a destination');
    }
    if (type === 'mqtt' && existing?.config.brokerUrl) throw new Error(UNMIGRATED_MQTT_DESTINATION);
    const hiddenFieldsError = type === 'discord' ? validateDiscordHiddenFields(input.config?.hiddenFields) : null;
    if (hiddenFieldsError) throw new Error(hiddenFieldsError);
    const config = provider.normalizeConfig(input.config, existing?.config);
    const validationError = provider.validateConfig(config)
      ?? (type === 'mqtt' ? options.checkMqttTopic?.(String(config.topic)) : null);
    if (validationError) {
      throw new Error(validationError);
    }

    return {
      id,
      name,
      type,
      enabled: input.enabled !== false,
      config,
      configured_secrets: provider.getConfiguredSecrets(config),
      created_at: createdAt,
      updated_at: new Date().toISOString(),
    };
  }

  function normalizeRuleInput(
    input: UpsertNotificationRuleRequest,
    existing: NotificationRule | null,
    id: string,
    createdAt: string,
  ): NotificationRule {
    const type = normalizeRuleType(input.type);
    const name = String(input.name || '').trim();
    if (!name) {
      throw new Error('Rule name is required');
    }

    const channelIds = Array.isArray(input.channel_ids)
      ? input.channel_ids.filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
      : [];

    const knownChannels = new Set(loadChannels(false).map((channel) => channel.id));
    for (const channelId of channelIds) {
      if (!knownChannels.has(channelId)) {
        throw new Error(`Unknown notification channel: ${channelId}`);
      }
    }

    return {
      id,
      name,
      type,
      enabled: input.enabled !== false,
      severity: normalizeSeverity(input.severity),
      channel_ids: channelIds,
      mark_read_on_delivery: typeof input.mark_read_on_delivery === 'boolean'
        ? input.mark_read_on_delivery
        : existing?.mark_read_on_delivery === true,
      config: normalizeRuleConfig(type, input.config),
      created_at: createdAt,
      updated_at: new Date().toISOString(),
    };
  }

  async function evaluateRule(rule: NotificationRule, now: Date, t: Translator, undecidedKeys?: Set<string>): Promise<NotificationCandidate[]> {
    if (rule.type === 'alert-spike') {
      return evaluateAlertSpikeRule(rule, now, t);
    }
    if (rule.type === 'alert-threshold') {
      return evaluateAlertThresholdRule(rule, now, t);
    }
    if (rule.type === 'new-alert-decision') {
      return evaluateNewAlertDecisionRule(rule, now, t);
    }
    if (rule.type === 'application-update') {
      return evaluateApplicationUpdateRule(rule, t);
    }
    if (rule.type === 'lapi-availability') {
      return evaluateLapiAvailabilityRule(rule, now, t);
    }
    if (rule.type === 'ip-ban') {
      return evaluateIpBanRule(rule, now, t);
    }
    return evaluateNewCveRule(rule, now, t, undecidedKeys);
  }

  function evaluateCrowdsecUpdateRule(rule: NotificationRule, observations: CrowdsecUpdateObservation[], t: Translator): NotificationCandidate[] {
    return observations.flatMap((observation) => {
      if (!observation.updateAvailable || !observation.currentVersion || !observation.remoteVersion) return [];
      return [{
        dedupeKey: `${crowdsecUpdateIncidentPrefix(observation)}${observation.remoteVersion}`,
        title: t('server.notifications.crowdsecUpdate.title', { ruleName: rule.name }),
        message: [
          t('server.notifications.crowdsecUpdate.message', {
            instanceName: observation.instanceName,
            endpointName: observation.endpointName,
            currentVersion: observation.currentVersion,
            targetVersion: observation.remoteVersion,
          }),
          observation.releaseUrl,
        ].filter(Boolean).join(' '),
        metadata: {
          instance_id: observation.instanceId,
          instance_name: observation.instanceName,
          endpoint_id: observation.endpointId,
          endpoint_name: observation.endpointName,
          local_version: observation.currentVersion,
          remote_version: observation.remoteVersion,
          release_url: observation.releaseUrl,
        },
      }];
    });
  }

  function crowdsecUpdateIncidentPrefix(observation: CrowdsecUpdateObservation): string {
    return `crowdsec-update:${encodeURIComponent(observation.instanceId)}:${encodeURIComponent(observation.endpointId)}:`;
  }

  async function evaluateAlertSpikeRule(rule: NotificationRule, now: Date, t: Translator): Promise<NotificationCandidate[]> {
    const config = normalizeRuleConfig('alert-spike', rule.config);
    const windowMs = config.window_minutes * 60_000;
    const currentStart = now.getTime() - windowMs;
    const previousStart = currentStart - windowMs;
    const currentAlertCounts = await countAlertsByInstanceBetween(new Date(currentStart), now, config.filters);
    const previousAlertCounts = await countAlertsByInstanceBetween(new Date(previousStart), new Date(currentStart), config.filters);
    const currentAlertCount = sumCounts(currentAlertCounts);
    const previousAlertCount = sumCounts(previousAlertCounts);
    const baseline = Math.max(previousAlertCount, 1);
    const increasePercent = ((currentAlertCount - previousAlertCount) / baseline) * 100;

    if (
      currentAlertCount < config.minimum_current_alerts ||
      currentAlertCount <= previousAlertCount ||
      increasePercent < config.percent_increase
    ) {
      return [];
    }

    return [withInstanceContext({
      dedupeKey: 'spike:active',
      title: t('server.notifications.alertSpike.title', { ruleName: rule.name }),
      message: t('server.notifications.alertSpike.message', {
        count: currentAlertCount,
        minutes: config.window_minutes,
        percent: Math.round(increasePercent),
        previousCount: previousAlertCount,
      }),
      metadata: {
        current_count: currentAlertCount,
        previous_count: previousAlertCount,
        increase_percent: Math.round(increasePercent),
        window_minutes: config.window_minutes,
        filters: toMetaRecord(config.filters),
      },
    // Both windows feed the counts in the message, so the notification belongs to every instance in
    // either: an account limited to some instances must not see counts from the others.
    }, [...currentAlertCounts.keys(), ...previousAlertCounts.keys()])];
  }

  async function evaluateAlertThresholdRule(rule: NotificationRule, now: Date, t: Translator): Promise<NotificationCandidate[]> {
    const config = normalizeRuleConfig('alert-threshold', rule.config);
    const windowMs = config.window_minutes * 60_000;
    const alertCounts = await countAlertsByInstanceBetween(new Date(now.getTime() - windowMs), now, config.filters);
    const alertCount = sumCounts(alertCounts);

    if (alertCount < config.alert_threshold) {
      return [];
    }

    return [withInstanceContext({
      dedupeKey: 'threshold:active',
      title: t('server.notifications.alertThreshold.title', { ruleName: rule.name }),
      message: t('server.notifications.alertThreshold.message', {
        count: alertCount,
        minutes: config.window_minutes,
        threshold: config.alert_threshold,
      }),
      metadata: {
        matched_alerts: alertCount,
        threshold: config.alert_threshold,
        window_minutes: config.window_minutes,
        filters: toMetaRecord(config.filters),
      },
    }, [...alertCounts.keys()])];
  }

  async function evaluateNewAlertDecisionRule(rule: NotificationRule, now: Date, t: Translator): Promise<NotificationCandidate[]> {
    const config = normalizeRuleConfig('new-alert-decision', rule.config);
    const window = getRecordWindow(rule.id, config.window_minutes, now);
    const candidates: NotificationCandidate[] = [];

    if (config.event_type === 'alert' || config.event_type === 'both') {
      for (const alert of await getAlertsBetween(window, now, config.filters)) {
        const alertId = String(alert.id);
        const instanceId = String((alert as AlertRecord & { instance_id?: string }).instance_id || 'default');
        const source = getAlertSourceValue(alert);
        // Blocklist alerts carry a placeholder source (0.0.0.0), not an attacker
        // IP. The message says so; the metadata keeps the stored value.
        const sourceLabel = isUnspecifiedSourceAddress(source)
          ? t('server.notifications.newEvent.aggregateSource')
          : source;
        const scenario = String(alert.scenario || alert.reason || '—');
        const target = String(alert.target || '—');
        const description = String(alert.message || '—');

        candidates.push(withInstanceContext({
          dedupeKey: `${instanceAware ? `${encodeURIComponent(instanceId)}:` : ''}new-alert:${encodeURIComponent(alertId)}`,
          title: t('server.notifications.newEvent.alertTitle', { ruleName: rule.name }),
          message: t('server.notifications.newEvent.alertMessage', {
            id: alertId,
            scenario,
            source: sourceLabel,
            target,
            createdAt: alert.created_at,
            description,
          }),
          incidentStartedAt: alert.created_at,
          metadata: {
            event_type: 'alert',
            instance_id: instanceId,
            alert_id: alertId,
            uuid: typeof alert.uuid === 'string' ? alert.uuid : null,
            scenario,
            source,
            target,
            created_at: alert.created_at,
            message: description,
            simulated: alert.simulated === true,
            machine: alert.machine_alias || alert.machine_id || null,
            events_count: typeof alert.events_count === 'number' ? alert.events_count : null,
            decision_count: Array.isArray(alert.decisions) ? alert.decisions.length : 0,
            filters: toMetaRecord(config.filters),
          },
        }, [instanceId]));
      }
    }

    if (config.event_type === 'decision' || config.event_type === 'both') {
      for (const decision of await getDecisionsBetween(window, now, config.filters)) {
        const createdAt = String(decision.created_at || '');

        const decisionId = String(decision.id);
        const instanceId = String(decision.instance_id || 'default');
        const value = String(decision.value || '—');
        const decisionType = String(decision.type || decision.action || '—');
        const scenario = String(decision.scenario || decision.reason || '—');
        const target = String(decision.target || '—');
        const stopAt = String(decision.stop_at || '—');

        candidates.push(withInstanceContext({
          dedupeKey: `${instanceAware ? `${encodeURIComponent(instanceId)}:` : ''}new-decision:${encodeURIComponent(decisionId)}`,
          title: t('server.notifications.newEvent.decisionTitle', { ruleName: rule.name }),
          message: t('server.notifications.newEvent.decisionMessage', {
            id: decisionId,
            type: decisionType,
            value,
            scenario,
            target,
            createdAt,
            stopAt,
          }),
          incidentStartedAt: createdAt,
          metadata: {
            event_type: 'decision',
            instance_id: instanceId,
            decision_id: decisionId,
            alert_id: typeof decision.alert_id === 'string' || typeof decision.alert_id === 'number' ? decision.alert_id : null,
            type: decisionType,
            value,
            scenario,
            target,
            origin: typeof decision.origin === 'string' ? decision.origin : null,
            created_at: createdAt,
            stop_at: stopAt,
            simulated: decision.simulated === true,
            filters: toMetaRecord(config.filters),
          },
        }, [instanceId]));
      }
    }

    return candidates;
  }

  async function evaluateNewCveRule(rule: NotificationRule, now: Date, t: Translator, undecidedKeys?: Set<string>): Promise<NotificationCandidate[]> {
    const config = normalizeRuleConfig('new-cve', rule.config);
    const alerts = await getAlertsBetween(new Date(now.getTime() - 7 * 86_400_000), now, config.filters);
    const matches = new Map<string, AlertRecord[]>();

    for (const alert of alerts) {
      for (const cveId of extractCveIds(alert)) {
        const list = matches.get(cveId) || [];
        list.push(alert);
        matches.set(cveId, list);
      }
    }

    const candidates: NotificationCandidate[] = [];
    forgetOldCveLookups();
    // A failed lookup pauses all of them, and NVD allows only a few at a time. So new CVEs go first, then
    // the ones that waited longest since their last lookup.
    const orderedMatches = [...matches].sort(([left], [right]) => (undatedCves.get(left) ?? 0) - (undatedCves.get(right) ?? 0));
    const lookupsEndAt = Date.now() + CVE_LOOKUP_BUDGET_MS;
    for (const [cveId, matchedAlerts] of orderedMatches) {
      const publishedAt = await getCvePublishedAt(cveId, lookupsEndAt);
      if (!publishedAt) {
        undecidedKeys?.add(`cve:${cveId}`);
        continue;
      }

      const ageDays = Math.floor((now.getTime() - publishedAt.getTime()) / 86_400_000);
      if (ageDays > config.max_cve_age_days) {
        continue;
      }

      candidates.push(withInstanceContext({
        dedupeKey: `cve:${cveId}`,
        title: t('server.notifications.newCve.title', { ruleName: rule.name }),
        message: t('server.notifications.newCve.message', {
          cveId,
          ageDays,
          count: matchedAlerts.length,
        }),
        metadata: {
          cve_id: cveId,
          age_days: ageDays,
          published_at: publishedAt.toISOString(),
          matched_alerts: matchedAlerts.length,
          filters: toMetaRecord(config.filters),
        },
      }, matchedAlerts.map((alert) => String(alert.instance_id || 'default'))));
    }

    return candidates;
  }

  async function evaluateIpBanRule(rule: NotificationRule, now: Date, t: Translator): Promise<NotificationCandidate[]> {
    const config = normalizeRuleConfig('ip-ban', rule.config);
    const window = getRecordWindow(rule.id, config.window_minutes, now);
    return (await getDecisionsBetween(window, now, config.filters, { activeAt: now }))
      .filter((decision) => normalizeDecisionType(decision) === 'ban')
      .map((decision) => {
        const decisionId = String(decision.id);
        const value = String(decision.value || 'unknown');
        const stopAt = typeof decision.stop_at === 'string' ? decision.stop_at : null;
        const scenario = typeof decision.scenario === 'string' ? decision.scenario : null;
        const origin = typeof decision.origin === 'string' ? decision.origin : null;
        const target = typeof decision.target === 'string' ? decision.target : null;
        const country = typeof decision.country === 'string' ? decision.country : null;
        const alertId = typeof decision.alert_id === 'string' || typeof decision.alert_id === 'number' ? decision.alert_id : null;

        return withInstanceContext({
          dedupeKey: buildIpBanDedupeKey(decision, instanceAware),
          title: t('server.notifications.ipBan.title', { ruleName: rule.name }),
          message: t('server.notifications.ipBan.message', {
            value,
            scenarioDetail: scenario ? t('server.notifications.ipBan.scenarioDetail', { scenario }) : '',
            stopAtDetail: stopAt ? t('server.notifications.ipBan.stopAtDetail', { stopAt }) : '',
          }),
          incidentStartedAt: typeof decision.created_at === 'string' ? decision.created_at : undefined,
          recurrence: typeof decision.created_at === 'string'
            ? { recordedAt: Date.parse(decision.created_at), afterMs: config.window_minutes * 60_000 }
            : undefined,
          metadata: {
            decision_id: decisionId,
            value,
            type: normalizeDecisionType(decision),
            origin,
            scenario,
            target,
            country,
            alert_id: alertId,
            created_at: typeof decision.created_at === 'string' ? decision.created_at : null,
            stop_at: stopAt,
            simulated: decision.simulated === true,
            filters: toMetaRecord(config.filters),
          },
        }, [String(decision.instance_id || 'default')]);
      });
  }

  async function evaluateApplicationUpdateRule(rule: NotificationRule, t: Translator): Promise<NotificationCandidate[]> {
    if (!updateChecker) {
      return [];
    }

    const status = await updateChecker();
    if (!status.update_available || !status.remote_version) {
      return [];
    }

    const targetVersion = formatUpdateTargetVersion(status.tag, status.remote_version);
    const currentVersion = status.local_version || t('server.notifications.currentVersion');

    return [{
      dedupeKey: `application-update:${targetVersion}`,
      title: t('server.notifications.applicationUpdate.title', { ruleName: rule.name }),
      message: t('server.notifications.applicationUpdate.message', { appName: getAppName(database), currentVersion, targetVersion }),
      metadata: {
        update_available: true,
        local_version: status.local_version || null,
        remote_version: status.remote_version,
        release_url: status.release_url || null,
        tag: status.tag || null,
      },
    }];
  }

  async function evaluateLapiAvailabilityRule(rule: NotificationRule, now: Date, t: Translator): Promise<NotificationCandidate[]> {
    if (!getLapiStatus && !getLapiStatuses) {
      return [];
    }

    const config = normalizeRuleConfig('lapi-availability', rule.config);
    const candidates: NotificationCandidate[] = [];
    const activeIncidents = loadActiveIncidents(rule.id);
    const statuses = getLapiStatuses?.() || [{ instanceId: lapiInstance.id, instanceName: lapiInstance.name, status: getLapiStatus!() }];
    for (const { instanceId, instanceName, status } of statuses) {
      const incidentPrefix = lapiAvailabilityIncidentPrefix(instanceId);
      const activeOutageIncident = activeIncidents.get(`${incidentPrefix}:offline`);
      if (!status.isConnected) {
        // An outage already reported lasts until the instance is seen connected again, dated from its
        // incident: after a restart the client dates it from its own first failed check instead, and
        // can report no time at all before that check.
        const offlineSince = activeOutageIncident?.firstSeenAt ?? status.offline_since;
        if (!offlineSince) continue;
        const outageDurationSeconds = Math.max(0, Math.floor((now.getTime() - new Date(offlineSince).getTime()) / 1_000));
        if (activeOutageIncident || outageDurationSeconds >= config.outage_threshold_seconds) {
          candidates.push(withInstanceContext({
            dedupeKey: `${incidentPrefix}:offline`,
            title: t('server.notifications.lapiUnavailable.title', { ruleName: rule.name }),
            message: t('server.notifications.lapiUnavailable.message', { seconds: outageDurationSeconds }),
            incidentStartedAt: offlineSince,
            metadata: {
              instance_id: instanceId,
              instance_name: instanceName,
              offline_since: offlineSince,
              last_check: status.lastCheck,
              last_error: status.lastError,
              outage_threshold_seconds: config.outage_threshold_seconds,
              outage_duration_seconds: outageDurationSeconds,
            },
          }, [{ id: instanceId, name: instanceName }]));
        }
        continue;
      }
      if (status.isConnected && config.notify_on_recovery && activeOutageIncident) {
        const recoveredAt = now.toISOString();
        const outageDurationSeconds = Math.max(0, Math.floor((now.getTime() - new Date(activeOutageIncident.firstSeenAt).getTime()) / 1_000));
        candidates.push(withInstanceContext({
          dedupeKey: `${incidentPrefix}:recovery:${recoveredAt}`,
          title: t('server.notifications.lapiRecovered.title', { ruleName: rule.name }),
          message: t('server.notifications.lapiRecovered.message', { seconds: outageDurationSeconds }),
          metadata: {
            instance_id: instanceId,
            instance_name: instanceName,
            offline_since: activeOutageIncident.firstSeenAt,
            recovered_at: recoveredAt,
            last_check: status.lastCheck,
            last_error: status.lastError,
            outage_threshold_seconds: config.outage_threshold_seconds,
            outage_duration_seconds: outageDurationSeconds,
          },
          severity: 'info',
        }, [{ id: instanceId, name: instanceName }]));
      }
    }

    return candidates;
  }

  async function countAlertsByInstanceBetween(start: Date, end: Date, filters?: NotificationFilter): Promise<Map<string, number>> {
    const condition = buildNotificationDataCondition('alerts', start, end, filters);
    const rows = await queryWorker.all<{ instance_id: string; count: number }>(
      `SELECT instance_id, COUNT(*) AS count FROM alerts WHERE ${condition.sql} GROUP BY instance_id`,
      condition.params,
    );
    return new Map(rows.map((row) => [String(row.instance_id || 'default'), Number(row.count || 0)]));
  }

  function sumCounts(counts: Map<string, number>): number {
    return [...counts.values()].reduce((total, count) => total + count, 0);
  }

  /**
   * Records the instances a notification is about. The metadata is written with a single configured
   * instance too: accounts limited to instances only see notifications that name theirs. The title
   * names the instances only when several are configured.
   */
  function withInstanceContext(
    candidate: NotificationCandidate,
    instances: Array<string | { id: string; name: string }>,
  ): NotificationCandidate {
    const namesById = new Map<string, string>();
    for (const instance of instances) {
      const id = typeof instance === 'string' ? instance : instance.id;
      const name = typeof instance === 'string' ? instanceNames.get(id) || id : instance.name;
      if (!namesById.has(id)) namesById.set(id, name);
    }
    const orderedInstances = [...namesById.entries()].sort(([leftId], [rightId]) => {
      const leftOrder = instanceOrder.get(leftId) ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = instanceOrder.get(rightId) ?? Number.MAX_SAFE_INTEGER;
      return leftOrder - rightOrder || leftId.localeCompare(rightId);
    });
    if (orderedInstances.length === 0) {
      return candidate;
    }
    const ids = orderedInstances.map(([id]) => id);
    const names = orderedInstances.map(([, name]) => name);
    const metadata = ids.length === 1
      ? { ...candidate.metadata, instance_id: ids[0], instance_name: names[0] }
      : { ...candidate.metadata, instance_ids: ids, instance_names: names };

    return {
      ...candidate,
      title: instanceAware ? `[${names.join(', ')}] ${candidate.title}` : candidate.title,
      metadata,
    };
  }

  async function getAlertsBetween(start: Date | RecordWindow, end: Date, filters?: NotificationFilter): Promise<AlertRecord[]> {
    const condition = buildNotificationDataCondition('alerts', start, end, filters);
    const alerts: AlertRecord[] = [];
    let lastId: number | null = null;
    while (true) {
      const rows: NormalizedAlertRow[] = await queryWorker.all<NormalizedAlertRow>(`
        SELECT ${ALERT_RECORD_COLUMNS}
        FROM alerts
        WHERE ${condition.sql}${lastId === null ? '' : ' AND alerts.id > ?'}
        ORDER BY alerts.id ASC
        LIMIT 1000
      `, lastId === null ? condition.params : [...condition.params, lastId]);
      if (rows.length === 0) break;
      for (const row of rows) {
        const alert = alertFromRow(row);
        if (matchesAlertFilters(alert, filters)) alerts.push(alert);
      }
      // The selected `id` is the upstream ID as text; paging needs the integer key.
      lastId = Number(rows[rows.length - 1].internal_id);
    }
    return alerts;
  }

  async function getDecisionsBetween(
    start: Date | RecordWindow,
    end: Date,
    filters?: NotificationFilter,
    options: { activeAt?: Date } = {},
  ): Promise<Array<AlertDecision & Record<string, unknown>>> {
    const condition = buildNotificationDataCondition('decisions', start, end, filters, options.activeAt);
    const decisions: Array<AlertDecision & Record<string, unknown>> = [];
    let lastRowId = 0;
    while (true) {
      const rows = await queryWorker.all<NormalizedDecisionRow & { rowid: number }>(`
        SELECT rowid, ${DECISION_RECORD_COLUMNS}
        FROM decisions
        WHERE ${condition.sql} AND rowid > ?
        ORDER BY rowid ASC
        LIMIT 1000
      `, [...condition.params, lastRowId]);
      if (rows.length === 0) break;
      for (const row of rows) {
        const decision = decisionFromRow(row);
        if (matchesDecisionFilters(decision, filters)) decisions.push(decision);
      }
      lastRowId = rows[rows.length - 1].rowid;
    }
    return decisions;
  }

  function buildNotificationDataCondition(
    table: 'alerts' | 'decisions',
    from: Date | RecordWindow,
    end: Date,
    filters?: NotificationFilter,
    activeAt?: Date,
  ): { sql: string; params: unknown[] } {
    const clauses = ['created_at >= ?', 'created_at < ?'];
    const { start, instanceStarts } = from instanceof Date ? { start: from, instanceStarts: new Map<string, Date>() } : from;
    const params: unknown[] = [start.toISOString(), end.toISOString()];
    for (const [instanceId, instanceStart] of instanceStarts) {
      if (instanceStart <= start) continue;
      clauses.push('NOT (instance_id = ? AND created_at < ?)');
      params.push(instanceId, instanceStart.toISOString());
    }
    if (filters?.include_simulated !== true) clauses.push('simulated = 0');
    if (filters?.scenario) {
      clauses.push(filters.exclude_scenario === true
        ? "(scenario IS NULL OR LOWER(scenario) NOT LIKE ? ESCAPE '\\')"
        : "LOWER(scenario) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeSqlLike(filters.scenario.toLowerCase())}%`);
    }
    if (filters?.target) {
      clauses.push("LOWER(target) LIKE ? ESCAPE '\\'");
      params.push(`%${escapeSqlLike(filters.target.toLowerCase())}%`);
    }
    if (filters?.values && filters.values.length > 0) {
      const valueColumn = table === 'alerts' ? 'source_ip' : 'value';
      // The search function also finds partial addresses, which would let 1.1.1.1 match 11.1.1.1.
      // Counts have no second check, so this has to select the same rows as `matchesIpRangeFilters`.
      clauses.push(`(${filters.values.map((value) => value.includes('/')
        ? `(TRIM(${valueColumn}) = ? COLLATE NOCASE OR (INSTR(${valueColumn}, '/') = 0 AND matches_ip_search_value(${valueColumn}, ?) = 1))`
        : `TRIM(${valueColumn}) = ? COLLATE NOCASE`).join(' OR ')})`);
      params.push(...filters.values.flatMap((value) => value.includes('/') ? [value, value] : [value]));
    }
    if (filters?.countries && filters.countries.length > 0) {
      const placeholders = filters.countries.map(() => '?').join(', ');
      clauses.push(filters.exclude_countries === true
        ? `(country IS NULL OR country NOT IN (${placeholders}))`
        : `country IN (${placeholders})`);
      params.push(...filters.countries);
    }
    if (table === 'decisions' && activeAt) {
      clauses.push('stop_at > ?');
      params.push(activeAt.toISOString());
    }
    return { sql: clauses.join(' AND '), params };
  }

  function escapeSqlLike(value: string): string {
    return value.replace(/[\\%_]/g, (character) => `\\${character}`);
  }

  function forgetOldCveLookups(): void {
    const now = Date.now();
    for (const [cveId, retryAt] of unlistedCves) if (retryAt <= now) unlistedCves.delete(cveId);
    for (const [cveId, askedAt] of undatedCves) if (askedAt + UNDATED_CVE_MEMORY_MS <= now) undatedCves.delete(cveId);
  }

  async function getCvePublishedAt(cveId: string, lookupsEndAt: number): Promise<Date | null> {
    const cached = database.getCveCacheEntry(cveId);
    if (cached?.published_at) {
      return new Date(String(cached.published_at));
    }
    const now = Date.now();
    if (now >= lookupsEndAt || now < cveLookupsPausedUntil || now < (unlistedCves.get(cveId) ?? 0)) {
      return null;
    }

    let pauseMs = CVE_LOOKUP_PAUSE_MS;
    try {
      const response = await fetchImpl(`https://services.nvd.nist.gov/rest/json/cves/2.0?cveId=${encodeURIComponent(cveId)}`, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'crowdsec-web-ui',
        },
        signal: AbortSignal.timeout(CVE_LOOKUP_TIMEOUT_MS),
      });
      if (response.status === 403 || response.status === 429) pauseMs = CVE_RATE_LIMIT_PAUSE_MS;
      if (!response.ok && response.status !== 404) {
        throw new Error(`NVD responded with status ${response.status}`);
      }

      const payload = response.ok
        ? await response.json() as { vulnerabilities?: Array<{ cve?: { published?: string } }> }
        : null;
      const published = payload?.vulnerabilities?.[0]?.cve?.published;
      if (!published) {
        unlistedCves.set(cveId, Date.now() + UNLISTED_CVE_RETRY_MS);
        undatedCves.set(cveId, Date.now());
        return null;
      }
      unlistedCves.delete(cveId);
      undatedCves.delete(cveId);

      await writeCache(() => database.upsertCveCacheEntry(cveId, published, new Date().toISOString()));
      return new Date(published);
    } catch (error) {
      cveLookupsPausedUntil = Date.now() + pauseMs;
      undatedCves.set(cveId, Date.now());
      console.error(`Failed to resolve ${cveId} from NVD:`, error);
      return null;
    }
  }

  async function sendToChannel(
    channel: NotificationChannel,
    candidate: NotificationCandidate,
    severity: NotificationSeverity,
    rule?: NotificationDeliveryRuleContext,
  ): Promise<NotificationDeliveryResult> {
    const attemptedAt = new Date().toISOString();
    const skipIfTurnedOff = (): NotificationDeliveryResult | null => {
      const error = options.describeTurnedOff?.(channel.type);
      return error
        ? { channel_id: channel.id, channel_name: channel.name, channel_type: channel.type, status: 'skipped', attempted_at: attemptedAt, error }
        : null;
    };
    const skipped = skipIfTurnedOff();
    if (skipped) return skipped;
    try {
      const provider = getNotificationProvider(channel.type);
      const payload: NotificationProviderPayload = {
        title: candidate.title,
        message: candidate.message,
        severity,
        metadata: candidate.metadata,
        sent_at: attemptedAt,
        channel_id: channel.id,
        channel_name: channel.name,
        channel_type: channel.type,
        rule_id: rule?.id || null,
        rule_name: rule?.name || null,
        rule_type: rule?.type || null,
        app_name: getAppName(database),
      };
      await provider.send(channel, payload, {
        fetchImpl: options.fetchImpl || outboundGuard.fetch,
        publishMqtt: options.publishMqtt,
        sendDiscord: options.sendDiscord,
        sendTelegram: options.sendTelegram,
        assertHostAllowed: outboundGuard.assertHostAllowed,
        assertUrlAllowed: outboundGuard.assertUrlAllowed,
        lookup: outboundGuard.lookup,
        hostname: options.hostname,
      });

      return {
        channel_id: channel.id,
        channel_name: channel.name,
        channel_type: channel.type,
        status: 'delivered',
        attempted_at: attemptedAt,
      };
    } catch (error) {
      // It may have been turned off while this was sent.
      const stopped = skipIfTurnedOff();
      if (stopped) return stopped;
      logNotificationDeliveryFailure(channel, rule, error);
      return {
        channel_id: channel.id,
        channel_name: channel.name,
        channel_type: channel.type,
        status: 'failed',
        attempted_at: attemptedAt,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  function logNotificationDeliveryFailure(
    channel: NotificationChannel,
    rule: NotificationDeliveryRuleContext | undefined,
    error: unknown,
  ): void {
    const deliveryError = error instanceof Error ? error as NotificationDeliveryError : null;
    const contextLabel = rule?.type === 'test'
      ? 'test notification'
      : rule
        ? `rule "${rule.name}" (${rule.type})`
        : 'notification';
    const details: string[] = [];
    if (deliveryError?.status) {
      details.push(`status=${deliveryError.status}`);
    }
    if (deliveryError?.responseSnippet) {
      details.push(`response="${deliveryError.responseSnippet}"`);
    }
    if (debugPayloads && deliveryError?.requestBodySnippet) {
      details.push(`request_body="${deliveryError.requestBodySnippet}"`);
    }
    const message = deliveryError?.message || String(error);
    const suffix = details.length > 0 ? ` (${details.join(', ')})` : '';
    console.warn(
      `Notification delivery failed for ${contextLabel} to "${channel.name}" (${channel.type}): ${message}${suffix}`,
    );
  }
}

function normalizeRuleConfig(type: 'alert-spike', config: RuleConfigInput): AlertSpikeRuleConfig;
function normalizeRuleConfig(type: 'alert-threshold', config: RuleConfigInput): AlertThresholdRuleConfig;
function normalizeRuleConfig(type: 'new-alert-decision', config: RuleConfigInput): NewAlertDecisionRuleConfig;
function normalizeRuleConfig(type: 'new-cve', config: RuleConfigInput): NewCveRuleConfig;
function normalizeRuleConfig(type: 'ip-ban', config: RuleConfigInput): IpBanRuleConfig;
function normalizeRuleConfig(type: 'application-update', config: RuleConfigInput): ApplicationUpdateRuleConfig;
function normalizeRuleConfig(type: 'crowdsec-update', config: RuleConfigInput): CrowdsecUpdateRuleConfig;
function normalizeRuleConfig(type: 'lapi-availability', config: RuleConfigInput): LapiAvailabilityRuleConfig;
function normalizeRuleConfig(type: NotificationRuleType, config: RuleConfigInput): NotificationRuleConfig;
function normalizeRuleConfig(type: NotificationRuleType, config: RuleConfigInput): NotificationRuleConfig {
  const safeConfig = config && typeof config === 'object' && !Array.isArray(config)
    ? config as Record<string, unknown>
    : {};
  const filters = normalizeFilters(safeConfig.filters as NotificationFilter | undefined);

  if (type === 'alert-spike') {
    return {
      window_minutes: normalizePositiveNumber(safeConfig.window_minutes, 60),
      percent_increase: normalizePositiveNumber(safeConfig.percent_increase, 100),
      minimum_current_alerts: normalizePositiveNumber(safeConfig.minimum_current_alerts, 10),
      filters,
    };
  }

  if (type === 'alert-threshold') {
    return {
      window_minutes: normalizePositiveNumber(safeConfig.window_minutes, 60),
      alert_threshold: normalizePositiveNumber(safeConfig.alert_threshold, 25),
      filters,
    };
  }

  if (type === 'new-alert-decision') {
    return {
      window_minutes: normalizePositiveNumber(safeConfig.window_minutes, 5),
      event_type: normalizeNewAlertDecisionEventType(safeConfig.event_type),
      filters,
    };
  }

  if (type === 'application-update' || type === 'crowdsec-update') {
    return {};
  }

  if (type === 'ip-ban') {
    return {
      window_minutes: normalizePositiveNumber(safeConfig.window_minutes, 60),
      filters,
    };
  }

  if (type === 'lapi-availability') {
    return {
      outage_threshold_seconds: normalizePositiveNumber(safeConfig.outage_threshold_seconds, 60),
      notify_on_recovery: safeConfig.notify_on_recovery === true,
    };
  }

  return {
    max_cve_age_days: normalizePositiveNumber(safeConfig.max_cve_age_days, 14),
    filters,
  };
}

function toMetaRecord(filters?: NotificationFilter): Record<string, unknown> {
  return filters ? { ...filters } : {};
}

function normalizeFilters(filters: NotificationFilter | undefined): NotificationFilter | undefined {
  if (!filters || typeof filters !== 'object') {
    return undefined;
  }
  const rawFilters = filters as Record<string, unknown>;
  const scenario = typeof rawFilters.scenario === 'string' ? rawFilters.scenario.trim() : '';
  const target = typeof rawFilters.target === 'string' ? rawFilters.target.trim() : '';
  const values = normalizeIpRangeFilterValues(rawFilters.values);
  const countries = normalizeCountryFilterValues(rawFilters.countries);
  if (!scenario && !target && filters.include_simulated !== true && values.length === 0 && countries.length === 0) {
    return undefined;
  }
  return {
    scenario: scenario || undefined,
    exclude_scenario: scenario && filters.exclude_scenario === true ? true : undefined,
    target: target || undefined,
    include_simulated: filters.include_simulated === true,
    values: values.length > 0 ? values : undefined,
    countries: countries.length > 0 ? countries : undefined,
    exclude_countries: countries.length > 0 && filters.exclude_countries === true,
  };
}

function matchesScenarioFilter(scenario: string, filter: string, exclude: boolean): boolean {
  return scenario.toLowerCase().includes(filter.toLowerCase()) !== exclude;
}

function matchesAlertFilters(alert: AlertRecord, filters?: NotificationFilter): boolean {
  if (filters?.include_simulated !== true && alert.simulated === true) {
    return false;
  }
  if (filters?.scenario && !matchesScenarioFilter(String(alert.scenario || ''), filters.scenario, filters.exclude_scenario === true)) {
    return false;
  }
  if (filters?.target && !String(alert.target || '').toLowerCase().includes(filters.target.toLowerCase())) {
    return false;
  }
  if (filters?.values && filters.values.length > 0 && !matchesIpRangeFilters(getAlertSourceValue(alert), filters.values)) {
    return false;
  }
  if (!matchesCountryFilters(String(alert.source?.cn || ''), filters)) {
    return false;
  }
  return true;
}

function getAlertSourceValue(alert: AlertRecord): string {
  return String(alert.source?.ip || alert.source?.range || alert.source?.value || '—');
}

function matchesDecisionFilters(decision: AlertDecision & Record<string, unknown>, filters?: NotificationFilter): boolean {
  if (filters?.include_simulated !== true && decision.simulated === true) {
    return false;
  }
  if (filters?.scenario && !matchesScenarioFilter(String(decision.scenario || ''), filters.scenario, filters.exclude_scenario === true)) {
    return false;
  }
  if (filters?.target && !String(decision.target || '').toLowerCase().includes(filters.target.toLowerCase())) {
    return false;
  }
  if (filters?.values && filters.values.length > 0 && !matchesIpRangeFilters(String(decision.value || ''), filters.values)) {
    return false;
  }
  if (!matchesCountryFilters(String(decision.country || ''), filters)) {
    return false;
  }
  return true;
}

function matchesCountryFilters(country: string, filters?: NotificationFilter): boolean {
  if (!filters?.countries || filters.countries.length === 0) {
    return true;
  }
  const matches = filters.countries.includes(country.trim().toUpperCase());
  return filters.exclude_countries === true ? !matches : matches;
}

function normalizeDecisionType(decision: AlertDecision & Record<string, unknown>): string {
  return String(decision.type || decision.action || '').trim().toLowerCase();
}

function buildIpBanDedupeKey(decision: AlertDecision & Record<string, unknown>, instanceAware = false): string {
  return [
    'ip-ban',
    ...(instanceAware ? [String(decision.instance_id || 'default')] : []),
    String(decision.value || '').trim().toLowerCase(),
    String(decision.origin || '').trim().toLowerCase(),
    String(decision.scenario || '').trim().toLowerCase(),
    String(decision.target || '').trim().toLowerCase(),
  ].map(encodeURIComponent).join(':');
}

function extractCveIds(alert: AlertRecord): string[] {
  const inputs: string[] = [];
  if (typeof alert.message === 'string') inputs.push(alert.message);
  if (typeof alert.meta_search === 'string') inputs.push(alert.meta_search);
  for (const event of alert.events || []) {
    for (const meta of event.meta || []) {
      if (typeof meta.value === 'string') inputs.push(meta.value);
    }
  }

  const matcher = /\bCVE-\d{4}-\d{4,7}\b/gi;
  const values = new Set<string>();
  for (const input of inputs) {
    for (const match of input.matchAll(matcher)) {
      values.add(match[0].toUpperCase());
    }
  }
  return [...values];
}

function normalizeChannelType(value: unknown): NotificationChannelType {
  const type = getNotificationProviderTypes().find(candidate => candidate === value);
  if (type) return type;
  throw new Error('Invalid notification channel type');
}

function normalizeRuleType(value: unknown): NotificationRuleType {
  if (
    value === 'alert-spike' ||
    value === 'alert-threshold' ||
    value === 'new-alert-decision' ||
    value === 'new-cve' ||
    value === 'ip-ban' ||
    value === 'application-update' ||
    value === 'crowdsec-update' ||
    value === 'lapi-availability'
  ) return value;
  throw new Error('Invalid notification rule type');
}

function normalizeNewAlertDecisionEventType(value: unknown): NewAlertDecisionRuleConfig['event_type'] {
  return value === 'alert' || value === 'decision' || value === 'both' ? value : 'both';
}

function normalizeSeverity(value: unknown): NotificationItem['severity'] {
  return value === 'info' || value === 'warning' || value === 'critical' ? value : 'warning';
}

function normalizePositiveNumber(value: unknown, fallback: number): number {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.round(numeric) : fallback;
}

function normalizeIpRangeFilterValues(value: unknown): string[] {
  const rawEntries = Array.isArray(value)
    ? value.flatMap((entry) => (typeof entry === 'string' ? splitIpRangeFilterValue(entry) : []))
    : typeof value === 'string'
      ? splitIpRangeFilterValue(value)
      : [];
  const values = [...new Set(rawEntries.map((entry) => entry.trim()).filter(Boolean))];
  const invalidValue = values.find((entry) => !isValidIpOrCidr(entry));
  if (invalidValue) {
    throw new Error(`Invalid IP/range filter value: ${invalidValue}`);
  }
  return values;
}

function normalizeCountryFilterValues(value: unknown): string[] {
  const rawEntries = Array.isArray(value)
    ? value.flatMap((entry) => (typeof entry === 'string' ? splitCountryFilterValue(entry) : []))
    : typeof value === 'string'
      ? splitCountryFilterValue(value)
      : [];
  const countries = [...new Set(rawEntries.map((entry) => entry.trim().toUpperCase()).filter(Boolean))];
  const invalidCountry = countries.find((entry) => !/^[A-Z]{2}$/.test(entry));
  if (invalidCountry) {
    throw new Error(`Invalid country filter value: ${invalidCountry}`);
  }
  return countries;
}

function splitCountryFilterValue(value: string): string[] {
  return value.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
}

function splitIpRangeFilterValue(value: string): string[] {
  return value.split(/[\s,]+/).map((entry) => entry.trim()).filter(Boolean);
}

function isValidIpOrCidr(value: string): boolean {
  const [address, prefix, extra] = value.split('/');
  const version = isIP(address || '');
  if (version === 0 || extra !== undefined) {
    return false;
  }
  if (prefix === undefined) {
    return true;
  }
  if (!/^\d+$/.test(prefix)) {
    return false;
  }
  const numericPrefix = Number(prefix);
  const maxPrefix = version === 4 ? 32 : 128;
  return Number.isInteger(numericPrefix) && numericPrefix >= 0 && numericPrefix <= maxPrefix;
}

function matchesIpRangeFilters(value: string, filters: string[]): boolean {
  const normalizedValue = value.trim().toLowerCase();
  if (!normalizedValue) {
    return false;
  }

  for (const filter of filters) {
    if (normalizedValue === filter.toLowerCase()) {
      return true;
    }
    if (filter.includes('/') && !normalizedValue.includes('/') && cidrContainsIp(filter, normalizedValue)) {
      return true;
    }
  }
  return false;
}

function cidrContainsIp(cidr: string, value: string): boolean {
  const [networkAddress, prefixText] = cidr.split('/');
  const version = isIP(networkAddress || '');
  if (version === 0 || isIP(value) !== version) {
    return false;
  }
  const ipVersion = version === 4 ? 4 : 6;
  const prefix = Number(prefixText);
  const bits = ipVersion === 4 ? 32 : 128;
  const network = parseIpAddress(networkAddress || '', ipVersion);
  const address = parseIpAddress(value, ipVersion);
  if (network === null || address === null || !Number.isInteger(prefix) || prefix < 0 || prefix > bits) {
    return false;
  }

  const hostBits = BigInt(bits - prefix);
  const mask = hostBits === BigInt(bits)
    ? 0n
    : ((1n << BigInt(bits)) - 1n) ^ ((1n << hostBits) - 1n);
  return (network & mask) === (address & mask);
}

function parseIpAddress(value: string, version: 4 | 6): bigint | null {
  return version === 4 ? parseIpv4Address(value) : parseIpv6Address(value);
}

function parseIpv4Address(value: string): bigint | null {
  const parts = value.split('.');
  if (parts.length !== 4) {
    return null;
  }
  let result = 0n;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) {
      return null;
    }
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) {
      return null;
    }
    result = (result << 8n) + BigInt(octet);
  }
  return result;
}

function parseIpv6Address(value: string): bigint | null {
  const normalized = value.toLowerCase();
  const [leftText, rightText, extraText] = normalized.split('::');
  if (extraText !== undefined) {
    return null;
  }

  const leftParts = splitIpv6Parts(leftText || '');
  const rightParts = rightText === undefined ? [] : splitIpv6Parts(rightText || '');
  if (!leftParts || !rightParts) {
    return null;
  }

  const missingParts = 8 - leftParts.length - rightParts.length;
  if (rightText === undefined ? missingParts !== 0 : missingParts < 1) {
    return null;
  }

  const parts = [...leftParts, ...Array.from({ length: missingParts }, () => 0), ...rightParts];
  if (parts.length !== 8) {
    return null;
  }

  return parts.reduce((result, part) => (result << 16n) + BigInt(part), 0n);
}

function splitIpv6Parts(value: string): number[] | null {
  if (!value) {
    return [];
  }
  const parts = value.split(':');
  const parsed: number[] = [];
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) {
      return null;
    }
    parsed.push(Number.parseInt(part, 16));
  }
  return parsed;
}

function shouldResetIncidentState(existing: NotificationRule, next: NotificationRule): boolean {
  if (!next.enabled) {
    return true;
  }
  if (existing.type !== next.type) {
    return true;
  }
  return JSON.stringify(existing.config) !== JSON.stringify(next.config);
}

function parseJsonRecord(value: string | undefined): Record<string, AlertMetaValue> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as Record<string, AlertMetaValue>;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function parseJsonArray<T>(value: string | undefined): T[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as T[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
