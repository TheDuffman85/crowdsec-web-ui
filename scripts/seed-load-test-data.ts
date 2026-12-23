import { rmSync } from 'node:fs';
import path from 'node:path';
import { parseBooleanEnv, parseLookbackToMs } from '../server/config';
import { DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES, parseByteSize } from '../server/config-file';
import { CACHE_DATABASE_FILE, CrowdsecDatabase, STATE_DATABASE_FILE } from '../server/database';
import { installTimestampedConsole } from '../server/logging';
import {
  DEFAULT_LOAD_TEST_BLOCKLIST_DECISIONS,
  getLoadTestDecisionIdsForAlertLayout,
  getLoadTestPlaceholderAlert,
  isLoadTestPlaceholderAlert,
  isLoadTestListOrigin,
  LOAD_TEST_ALERT_SOURCE_IP_BASE,
  normalizeLoadTestBlocklistDecisionCounts,
  withoutLoadTestListAlertAddress,
} from './load-test-shape';
import { DEFAULT_STATISTICS_SETTINGS } from '../shared/statistics';
import {
  measureLegacyPlaceholderMigration,
  removeStatisticsDatabase,
  seedStatisticsArchive,
  simulateLegacyPlaceholderArchive,
  statisticsAlertShape,
  statisticsBotDetectionAlert,
  type StatisticsAlertShape,
} from './load-test-statistics';
import { createLoadTestRuntimeConfig, LOAD_TEST_MULTI_INSTANCE_IDS } from './load-test-config';

const DEFAULT_ALERTS = 300_000;
const DEFAULT_DECISIONS = 300_000;
const ALERT_BURST_WINDOW_MS = 20 * 60_000;
const ALERT_SESSION_WINDOW_MS = 5 * 60_000;
const DEFAULT_SEED = 1337;
const DEFAULT_DB_DIR = path.join(process.env.TMPDIR || '/tmp', 'crowdsec-web-ui-load-test');
const DEFAULT_ACTIVE_DECISION_RATIO = 0.7;
const DEFAULT_SIMULATION_RATIO = 0.1;
const DEFAULT_DUPLICATE_VALUE_RATIO = 0.15;
const LOADTEST_SOURCE_TABLE = 'loadtest_alert_source';

interface LoadTestConfig {
  alerts: number;
  decisions: number;
  seed: number;
  dbDir: string;
  activeDecisionRatio: number;
  simulationRatio: number;
  duplicateValueRatio: number;
  blocklistDecisionCounts: number[];
  blocklistDecisionTotal: number;
  emptyAlerts: number;
  expiredAlerts: number;
  expiringSoonDecisions: number;
  alertSessionSize: number;
  alertSourceIps: number;
  alertBurstSize: number;
  alertIpSeed: number;
  /** Fraction of regular alerts posted by a blocklist importer with a 0.0.0.0 or :: source. */
  placeholderAlertRatio: number;
  lookbackMs: number;
  /** Shapes alerts for the Statistics page and builds archive history before the cache window. */
  statistics: boolean;
  statisticsHistoryDays: number;
  statisticsDailyAlerts: number;
  /** Rewrites archived placeholder cells like older versions stored them, so the server migrates them on start. */
  statisticsLegacyPlaceholders: boolean;
  sqliteWalEnabled: boolean;
  sqliteIncrementalVacuumEnabled: boolean;
  sqliteJournalSizeLimitBytes: number;
}

interface AlertTemplate {
  id: number;
  createdAt: string;
  scenario: string;
  reason: string;
  ip: string;
  country: string;
  city: string;
  region: string;
  asName: string;
  asNumber: number;
  target: string;
  machine: string;
  origin: string;
  latitude: number;
  longitude: number;
  simulated: boolean;
  eventsCount: number;
  isBlocklist: boolean;
  blocklistDecisionCount: number;
  isExpiredDecisionAlert: boolean;
  /** The unspecified source address of a blocklist importer alert. */
  placeholderSource?: string;
  /** Statistics profile only. */
  statisticsShape?: StatisticsAlertShape;
}

interface DecisionTemplate {
  id: number;
  alertId: number;
  createdAt: string;
  stopAt: string;
  value: string;
  type: string;
  origin: string;
  scenario: string;
  machine: string;
  country: string;
  asName: string;
  target: string;
  simulated: boolean;
  duration: string;
}

const scenarios = [
  ['crowdsecurity/ssh-bf', 'SSH brute force', 'ssh'],
  ['crowdsecurity/http-probing', 'HTTP probing', 'reverse-proxy'],
  ['crowdsecurity/http-cve-probing', 'HTTP CVE probing', 'app'],
  ['crowdsecurity/appsec-vpatch', 'Virtual patch match', 'appsec'],
  ['crowdsecurity/mysql-bf', 'MySQL brute force', 'database'],
  ['crowdsecurity/postfix-spam', 'Postfix spam attempt', 'mail'],
  ['crowdsecurity/nginx-req-limit-exceeded', 'HTTP rate limit exceeded', 'reverse-proxy'],
] as const;

const countries = [
  ['US', 37.7749, -122.4194, 'San Francisco', 'California'],
  ['DE', 50.1109, 8.6821, 'Frankfurt am Main', 'Hesse'],
  ['NL', 52.3676, 4.9041, 'Amsterdam', 'North Holland'],
  ['FR', 48.8566, 2.3522, 'Paris', 'Île-de-France'],
  ['GB', 51.5072, -0.1276, 'London', 'England'],
  ['BR', -23.5505, -46.6333, 'São Paulo', 'São Paulo'],
  ['IN', 28.6139, 77.2090, 'New Delhi', 'Delhi'],
  ['JP', 35.6762, 139.6503, 'Tokyo', 'Tokyo'],
  ['SG', 1.3521, 103.8198, 'Singapore', 'Singapore'],
  ['AU', -33.8688, 151.2093, 'Sydney', 'New South Wales'],
] as const;

const asNames = [
  ['Hetzner Online GmbH', 24940],
  ['DigitalOcean LLC', 14061],
  ['OVH SAS', 16276],
  ['Amazon.com, Inc.', 16509],
  ['Google LLC', 15169],
  ['Microsoft Corporation', 8075],
  ['Akamai Technologies', 20940],
  ['Comcast Cable', 7922],
  ['Telecom Italia', 3269],
  ['NTT Communications', 2914],
] as const;

const machines = [
  'edge-gateway-01',
  'edge-gateway-02',
  'proxy-01',
  'proxy-02',
  'appsec-01',
  'mail-01',
  'database-01',
  'dev-bastion',
] as const;

const origins = ['crowdsec', 'manual', 'cscli-import', 'lists'] as const;
const attackOrigins = ['crowdsec', 'manual', 'cscli-import'] as const;

function parseIntegerEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  return parsed;
}

function parseRatioEnv(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  const parsed = Number.parseFloat(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    throw new Error(`${name} must be a number between 0 and 1.`);
  }
  return parsed;
}

function parseIntegerListEnv(name: string): number[] | null {
  const raw = process.env[name];
  if (raw === undefined) return null;
  if (!raw.trim()) return [];
  return raw.split(',').map((value) => {
    const parsed = Number.parseInt(value.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`${name} must be a comma-separated list of non-negative integers.`);
    }
    return parsed;
  });
}

function readConfig(): LoadTestConfig {
  const alerts = parseIntegerEnv('LOADTEST_ALERTS', DEFAULT_ALERTS);
  const decisions = parseIntegerEnv('LOADTEST_DECISIONS', DEFAULT_DECISIONS);
  const requestedBlocklistCounts = parseIntegerListEnv('LOADTEST_BLOCKLIST_SIZES')
    ?? [parseIntegerEnv('LOADTEST_BLOCKLIST_DECISIONS', DEFAULT_LOAD_TEST_BLOCKLIST_DECISIONS)];
  const blocklistDecisionCounts = normalizeLoadTestBlocklistDecisionCounts(
    alerts,
    decisions,
    requestedBlocklistCounts,
  );
  const blocklistDecisionTotal = blocklistDecisionCounts.reduce((total, count) => total + count, 0);
  const regularAlertCapacity = Math.max(0, alerts - blocklistDecisionCounts.length);
  const requestedEmptyAlerts = parseIntegerEnv('LOADTEST_EMPTY_ALERTS', 0);
  const maximumEmptyAlerts = Math.max(0, regularAlertCapacity - (decisions > blocklistDecisionTotal ? 1 : 0));
  const emptyAlerts = Math.min(requestedEmptyAlerts, maximumEmptyAlerts);
  const expiredAlerts = Math.min(
    parseIntegerEnv('LOADTEST_EXPIRED_ALERTS', 0),
    Math.max(0, regularAlertCapacity - emptyAlerts),
  );
  return {
    alerts,
    decisions,
    seed: parseIntegerEnv('LOADTEST_SEED', DEFAULT_SEED),
    dbDir: process.env.LOADTEST_DB_DIR || DEFAULT_DB_DIR,
    activeDecisionRatio: parseRatioEnv('LOADTEST_ACTIVE_DECISION_RATIO', DEFAULT_ACTIVE_DECISION_RATIO),
    simulationRatio: parseRatioEnv('LOADTEST_SIMULATION_RATIO', DEFAULT_SIMULATION_RATIO),
    duplicateValueRatio: parseRatioEnv('LOADTEST_DUPLICATE_VALUE_RATIO', DEFAULT_DUPLICATE_VALUE_RATIO),
    blocklistDecisionCounts,
    blocklistDecisionTotal,
    emptyAlerts,
    expiredAlerts,
    expiringSoonDecisions: Math.min(
      parseIntegerEnv('LOADTEST_EXPIRING_SOON_DECISIONS', 0),
      Math.max(0, decisions - blocklistDecisionTotal),
    ),
    alertSessionSize: Math.max(1, parseIntegerEnv('LOADTEST_ALERT_SESSION_SIZE', 1)),
    alertSourceIps: parseIntegerEnv('LOADTEST_ALERT_SOURCE_IPS', 0),
    alertBurstSize: Math.min(parseIntegerEnv('LOADTEST_ALERT_BURST_SIZE', 0), regularAlertCapacity),
    // Instances keep this seed, so one attacker can reach several of them.
    alertIpSeed: parseIntegerEnv('LOADTEST_SEED', DEFAULT_SEED),
    placeholderAlertRatio: parseRatioEnv('LOADTEST_PLACEHOLDER_ALERT_RATIO', 0),
    lookbackMs: parseLookbackToMs(process.env.CONFIG_CROWDSEC_SYNC_LOOKBACK || '30d'),
    statistics: parseBooleanEnv(process.env.LOADTEST_STATISTICS, false),
    statisticsHistoryDays: Math.min(3650, parseIntegerEnv('LOADTEST_STATISTICS_HISTORY_DAYS', DEFAULT_STATISTICS_SETTINGS.retentionDays)),
    statisticsDailyAlerts: parseIntegerEnv('LOADTEST_STATISTICS_DAILY_ALERTS', 0),
    statisticsLegacyPlaceholders: parseBooleanEnv(process.env.LOADTEST_STATISTICS_LEGACY_PLACEHOLDERS, false),
    sqliteWalEnabled: parseBooleanEnv(process.env.CONFIG_STORAGE_WAL_ENABLED, true),
    sqliteIncrementalVacuumEnabled: parseBooleanEnv(
      process.env.CONFIG_STORAGE_INCREMENTAL_VACUUM_ENABLED,
      true,
    ),
    sqliteJournalSizeLimitBytes: process.env.CONFIG_STORAGE_JOURNAL_SIZE_LIMIT === undefined
      ? DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES
      : parseByteSize(process.env.CONFIG_STORAGE_JOURNAL_SIZE_LIMIT, 'CONFIG_STORAGE_JOURNAL_SIZE_LIMIT'),
  };
}

function hash32(value: number, seed: number): number {
  let next = Math.imul(value ^ seed, 0x45d9f3b);
  next ^= next >>> 16;
  next = Math.imul(next, 0x45d9f3b);
  next ^= next >>> 16;
  return next >>> 0;
}

function fraction(value: number, seed: number, salt: number): number {
  return hash32(value + Math.imul(salt, 1_000_003), seed) / 0x1_0000_0000;
}

function pick<T>(items: readonly T[], value: number, seed: number, salt: number): T {
  return items[hash32(value + salt, seed) % items.length];
}

function ipFor(index: number, seed: number): string {
  const value = hash32(index, seed);
  const second = 1 + (value % 223);
  const third = 1 + ((value >>> 8) % 254);
  const fourth = 1 + ((value >>> 16) % 254);
  return `45.${second}.${third}.${fourth}`;
}

function duplicateIpFor(index: number, seed: number): string {
  return ipFor(10_000_000 + (hash32(index, seed) % 512), seed);
}

function alertSessionFor(id: number, config: LoadTestConfig): { ip: string; offsetMs: number } {
  const burstEnd = config.blocklistDecisionCounts.length + config.alertBurstSize;
  if (id > config.blocklistDecisionCounts.length && id <= burstEnd) {
    return {
      ip: ipFor(30_000_000, config.alertIpSeed),
      offsetMs: Math.floor(fraction(id, config.seed, 83) * ALERT_BURST_WINDOW_MS),
    };
  }

  const sessionId = Math.floor(id / config.alertSessionSize);
  const sessionOffsetMs = Math.floor(fraction(sessionId, config.seed, 29) * config.lookbackMs * 0.95);
  return {
    ip: config.alertSourceIps > 0
      ? ipFor(LOAD_TEST_ALERT_SOURCE_IP_BASE + (hash32(sessionId, config.seed) % config.alertSourceIps), config.alertIpSeed)
      : ipFor(sessionId, config.seed),
    offsetMs: config.alertSessionSize > 1
      ? sessionOffsetMs + Math.floor(fraction(id, config.seed, 89) * ALERT_SESSION_WINDOW_MS)
      : sessionOffsetMs,
  };
}

function isoFromOffset(nowMs: number, offsetMs: number): string {
  return new Date(nowMs - offsetMs).toISOString();
}

function buildAlertTemplate(id: number, config: LoadTestConfig, nowMs: number): AlertTemplate {
  const scenarioTuple = pick(scenarios, id, config.seed, 11);
  const countryTuple = pick(countries, id, config.seed, 17);
  const asTuple = pick(asNames, id, config.seed, 23);
  const blocklistDecisionCount = config.blocklistDecisionCounts[id - 1] || 0;
  const isBlocklist = blocklistDecisionCount > 0;
  const alertSession = alertSessionFor(id, config);
  const createdAt = isBlocklist
    ? isoFromOffset(nowMs, id * 30_000)
    : isoFromOffset(nowMs, alertSession.offsetMs);
  const decisionBearingAlertEnd = config.alerts - config.emptyAlerts;
  const expiredAlertStart = Math.max(
    config.blocklistDecisionCounts.length + 1,
    decisionBearingAlertEnd - config.expiredAlerts + 1,
  );
  const isExpiredDecisionAlert = !isBlocklist
    && config.expiredAlerts > 0
    && id >= expiredAlertStart
    && id <= decisionBearingAlertEnd;
  const burstEnd = config.blocklistDecisionCounts.length + config.alertBurstSize;
  if (!isBlocklist && id > burstEnd && isLoadTestPlaceholderAlert(id, config.seed, config.placeholderAlertRatio)) {
    const placeholder = getLoadTestPlaceholderAlert(id, config.seed);
    return {
      id,
      createdAt,
      scenario: placeholder.scenario,
      reason: 'Blocklist import',
      ip: placeholder.address,
      country: '',
      city: '',
      region: '',
      asName: '',
      asNumber: 0,
      target: '',
      machine: placeholder.machine,
      origin: placeholder.origin,
      latitude: 0,
      longitude: 0,
      simulated: false,
      eventsCount: 1,
      isBlocklist,
      blocklistDecisionCount,
      isExpiredDecisionAlert,
      placeholderSource: placeholder.address,
    };
  }
  const statisticsShape = config.statistics && !isBlocklist
    ? statisticsAlertShape(id, Date.parse(createdAt), nowMs, config.seed, config.alertIpSeed)
    : undefined;
  if (statisticsShape) {
    const country = countries.find((entry) => entry[0] === statisticsShape.country) || countryTuple;
    return {
      id,
      createdAt,
      scenario: statisticsShape.scenario,
      reason: statisticsShape.reason,
      ip: statisticsShape.ip,
      country: statisticsShape.country,
      city: country[3],
      region: country[4],
      asName: statisticsShape.asName,
      asNumber: statisticsShape.asNumber,
      target: statisticsShape.target,
      machine: statisticsShape.machine,
      origin: 'crowdsec',
      latitude: country[1] + (fraction(id, config.seed, 41) - 0.5) * 4,
      longitude: country[2] + (fraction(id, config.seed, 43) - 0.5) * 4,
      simulated: statisticsShape.simulated,
      eventsCount: statisticsShape.eventsCount,
      isBlocklist,
      blocklistDecisionCount,
      isExpiredDecisionAlert,
      statisticsShape,
    };
  }
  return {
    id,
    createdAt,
    scenario: isBlocklist ? 'crowdsecurity/blocklist-import' : scenarioTuple[0],
    reason: isBlocklist ? 'Synthetic blocklist import' : scenarioTuple[1],
    ip: isBlocklist ? ipFor(id, config.seed) : alertSession.ip,
    country: countryTuple[0],
    city: countryTuple[3],
    region: countryTuple[4],
    asName: asTuple[0],
    asNumber: asTuple[1],
    target: isBlocklist ? 'blocklist' : scenarioTuple[2],
    // Blocklist imports are not raised by an agent; in the statistics profile
    // a machine here would keep a deliberately quiet machine active.
    machine: isBlocklist && config.statistics ? '' : pick(machines, id, config.seed, 31),
    // List origins drop the source address, so in bursts they would only add one-alert rows.
    origin: isBlocklist
      ? (id % 2 === 0 ? 'CAPI' : 'lists')
      : pick(config.alertSessionSize > 1 ? attackOrigins : origins, id, config.seed, 37),
    latitude: countryTuple[1] + (fraction(id, config.seed, 41) - 0.5) * 4,
    longitude: countryTuple[2] + (fraction(id, config.seed, 43) - 0.5) * 4,
    simulated: fraction(id, config.seed, 47) < config.simulationRatio,
    eventsCount: isBlocklist ? blocklistDecisionCount : 1 + Math.floor(fraction(id, config.seed, 53) * 120),
    isBlocklist,
    blocklistDecisionCount,
    isExpiredDecisionAlert,
  };
}

function buildDecisionTemplate(
  id: number,
  alert: AlertTemplate,
  config: LoadTestConfig,
  nowMs: number,
): DecisionTemplate {
  const regularDecisionOrdinal = id - config.blocklistDecisionTotal;
  const expiringSoon = !alert.isExpiredDecisionAlert
    && regularDecisionOrdinal > 0
    && regularDecisionOrdinal <= config.expiringSoonDecisions;
  const active = expiringSoon || (!alert.isExpiredDecisionAlert && fraction(id, config.seed, 59) < config.activeDecisionRatio);
  const duplicate = fraction(id, config.seed, 61) < config.duplicateValueRatio;
  const simulated = alert.placeholderSource
    ? false
    : alert.simulated || fraction(id, config.seed, 67) < config.simulationRatio;
  const hours = alert.isExpiredDecisionAlert
    ? 1 + Math.floor(fraction(id, config.seed, 71) * 72)
    : 1 + Math.floor(fraction(id, config.seed, 71) * 168);
  const expiringSoonMinutes = 5 + Math.floor(fraction(id, config.seed, 79) * 11);
  const stopOffsetMs = expiringSoon ? expiringSoonMinutes * 60_000 : hours * 3_600_000;
  const stopAt = new Date(nowMs + (active ? stopOffsetMs : -stopOffsetMs)).toISOString();

  return {
    id,
    alertId: alert.id,
    createdAt: alert.createdAt,
    stopAt,
    // Blocklist decisions carry the listed IPs, not the alert's source.
    value: alert.isBlocklist || alert.placeholderSource
      ? ipFor(20_000_000 + id, config.seed)
      : duplicate
        ? duplicateIpFor(id, config.seed)
        : alert.ip,
    type: alert.statisticsShape?.decisionType ?? (alert.placeholderSource || fraction(id, config.seed, 73) >= 0.08 ? 'ban' : 'captcha'),
    origin: alert.origin,
    scenario: alert.scenario,
    machine: alert.machine,
    country: alert.country,
    asName: alert.asName,
    target: alert.target,
    simulated,
    duration: expiringSoon ? `${expiringSoonMinutes}m` : `${hours}h`,
  };
}

function decisionSummary(decision: DecisionTemplate) {
  return {
    id: String(decision.id),
    type: decision.type,
    value: decision.value,
    duration: decision.duration,
    stop_at: decision.stopAt,
    created_at: decision.createdAt,
    origin: decision.origin,
    scenario: decision.scenario,
    simulated: decision.simulated,
  };
}

function buildEvents(alert: AlertTemplate) {
  return (alert.statisticsShape?.paths ?? [undefined]).map((path) => ({
    timestamp: alert.createdAt,
    meta: [
      { key: 'target_fqdn', value: alert.target },
      { key: 'service', value: alert.target },
      { key: 'log_type', value: alert.target === 'ssh' ? 'auth' : 'access' },
      { key: 'method', value: alert.target === 'ssh' ? 'password' : 'GET' },
      { key: 'status', value: alert.target === 'ssh' ? 'failed' : '403' },
      ...(path ? [{ key: 'http_path', value: path }] : []),
    ],
  }));
}

function buildEmbeddedDecisions(alert: AlertTemplate, config: LoadTestConfig, nowMs: number) {
  if (config.decisions === 0 || config.alerts === 0) return [];
  // CrowdSec issues no decision for in-band AppSec blocks or unprofiled scenarios.
  if (alert.statisticsShape && !alert.statisticsShape.bans) return [];
  const decisions = [];
  for (const decisionId of getLoadTestDecisionIdsForAlertLayout(alert.id, {
    alertCount: config.alerts,
    decisionCount: config.decisions,
    blocklistDecisionCounts: config.blocklistDecisionCounts,
    emptyAlertCount: config.emptyAlerts,
  })) {
    decisions.push(decisionSummary(buildDecisionTemplate(decisionId, alert, config, nowMs)));
  }
  return decisions;
}

function buildPlaceholderAlertRecord(alert: AlertTemplate, decisions: ReturnType<typeof buildEmbeddedDecisions>) {
  return {
    id: alert.id,
    uuid: `loadtest-alert-${alert.id}`,
    created_at: alert.createdAt,
    scenario: alert.scenario,
    reason: alert.reason,
    message: `${decisions.length} IPs imported by ${alert.scenario}`,
    machine_id: alert.machine,
    machine_alias: alert.machine,
    events_count: decisions.length,
    events: [],
    decisions,
    target: alert.target,
    simulated: alert.simulated,
    // Importers send only the placeholder: no scope-specific value, no enrichment.
    source: { scope: 'Ip', value: alert.placeholderSource, ip: alert.placeholderSource },
  };
}

function buildAlertRecord(alert: AlertTemplate, config: LoadTestConfig, nowMs: number) {
  const decisions = buildEmbeddedDecisions(alert, config, nowMs);
  if (alert.placeholderSource) return buildPlaceholderAlertRecord(alert, decisions);
  const listOrigin = isLoadTestListOrigin(alert.origin);
  const source = withoutLoadTestListAlertAddress({
    scope: listOrigin ? `lists:load-test-blocklist-${alert.id}` : 'ip',
    value: alert.ip,
    ip: alert.ip,
    cn: alert.country,
    city: alert.city,
    region: alert.region,
    as_name: alert.asName,
    as_number: alert.asNumber,
    latitude: Number(alert.latitude.toFixed(4)),
    longitude: Number(alert.longitude.toFixed(4)),
  }, [alert.origin]);
  return {
    id: alert.id,
    uuid: `loadtest-alert-${alert.id}`,
    created_at: alert.createdAt,
    scenario: alert.scenario,
    reason: alert.reason,
    message: alert.isBlocklist
      ? `${decisions.length} decisions imported from the synthetic blocklist`
      : `${alert.eventsCount} events matched ${alert.scenario}${listOrigin ? '' : ` from ${alert.ip}`}`,
    machine_id: alert.machine,
    machine_alias: alert.machine,
    events_count: alert.eventsCount,
    events: buildEvents(alert),
    decisions,
    target: alert.target,
    simulated: alert.simulated,
    source,
    ...(alert.statisticsShape ? statisticsBotDetectionAlert(alert.statisticsShape, alert.id, alert.createdAt, config.seed) : undefined),
  };
}

function removeExistingDatabase(dbDir: string): void {
  for (const file of [CACHE_DATABASE_FILE, STATE_DATABASE_FILE, 'crowdsec.db']) {
    for (const suffix of ['', '-shm', '-wal', '-journal']) {
      rmSync(path.join(dbDir, `${file}${suffix}`), { force: true });
    }
  }
  // A previous run's archive would not match the new synthetic cache.
  removeStatisticsDatabase(dbDir);
}

function logProgress(label: string, current: number, total: number): void {
  if (total === 0 || current === total || current % 25_000 === 0) {
    console.log(`${label}: ${current.toLocaleString('en-US')}/${total.toLocaleString('en-US')}`);
  }
}

function formatElapsed(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  return `${(ms / 1_000).toFixed(2)}s`;
}

function ensureLoadTestSourceTable(database: CrowdsecDatabase, tableName = LOADTEST_SOURCE_TABLE): void {
  database.db.exec(`
    CREATE TABLE IF NOT EXISTS ${tableName} (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      scenario TEXT,
      origins TEXT,
      raw_data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_${tableName}_created_at
      ON ${tableName}(created_at);
  `);
}

function sourceOrigins(record: ReturnType<typeof buildAlertRecord>): string {
  const origins = new Set<string>();
  for (const decision of record.decisions || []) {
    if (decision.origin) origins.add(String(decision.origin));
  }
  return `\n${Array.from(origins).join('\n')}\n`;
}

installTimestampedConsole();
const config = readConfig();
const dbPath = path.join(config.dbDir, CACHE_DATABASE_FILE);
const nowMs = Date.now();
const seedStartedAt = Date.now();

console.log(`Seeding load-test database at ${dbPath}`);
console.log(`Alerts: ${config.alerts.toLocaleString('en-US')}`);
console.log(`Decisions: ${config.decisions.toLocaleString('en-US')}`);
console.log(`Blocklist decision sizes: ${config.blocklistDecisionCounts.length > 0 ? config.blocklistDecisionCounts.map((count) => count.toLocaleString('en-US')).join(', ') : 'none'}`);
console.log(`Alerts without decisions: ${config.emptyAlerts.toLocaleString('en-US')}`);
console.log(`Alerts with expired decisions: ${config.expiredAlerts.toLocaleString('en-US')}`);
console.log(`Decisions expiring 5-15 minutes after seed: ${config.expiringSoonDecisions.toLocaleString('en-US')}`);
if (config.placeholderAlertRatio > 0) {
  console.log(`Blocklist importer alerts with a placeholder source: about ${Math.round(config.placeholderAlertRatio * 100)}% of regular alerts`);
}
console.log(`Seed: ${config.seed}`);
if (config.alerts === 0 && config.decisions > 0) {
  console.log('Warning: LOADTEST_DECISIONS requires alerts in CrowdSec alert payloads; no decisions will be generated when LOADTEST_ALERTS=0.');
}

removeExistingDatabase(config.dbDir);

const database = new CrowdsecDatabase({
  dataDir: config.dbDir,
  walEnabled: config.sqliteWalEnabled,
  incrementalVacuumEnabled: config.sqliteIncrementalVacuumEnabled,
  journalSizeLimitBytes: config.sqliteJournalSizeLimitBytes,
});
const multiInstance = process.env.LOADTEST_MULTI_INSTANCE === 'true';
const instanceSeeds: Array<{ table: string; name: string; config: LoadTestConfig }> = multiInstance
  ? [
      { table: LOADTEST_SOURCE_TABLE, name: 'Primary', config },
      { table: `${LOADTEST_SOURCE_TABLE}_secondary`, name: 'Secondary', config: {
        ...config,
        alerts: parseIntegerEnv('LOADTEST_SECONDARY_ALERTS', 100_000),
        decisions: parseIntegerEnv('LOADTEST_SECONDARY_DECISIONS', 100_000),
        seed: config.seed + 1,
        blocklistDecisionCounts: [parseIntegerEnv('LOADTEST_SECONDARY_BLOCKLIST_DECISIONS', 25_000)],
        blocklistDecisionTotal: parseIntegerEnv('LOADTEST_SECONDARY_BLOCKLIST_DECISIONS', 25_000),
        emptyAlerts: 0,
        expiredAlerts: 0,
        expiringSoonDecisions: 0,
      } },
      { table: `${LOADTEST_SOURCE_TABLE}_edge`, name: 'Edge', config: {
        ...config,
        alerts: parseIntegerEnv('LOADTEST_EDGE_ALERTS', 25_000),
        decisions: parseIntegerEnv('LOADTEST_EDGE_DECISIONS', 50_000),
        seed: config.seed + 2,
        blocklistDecisionCounts: [parseIntegerEnv('LOADTEST_EDGE_BLOCKLIST_DECISIONS', 10_000)],
        blocklistDecisionTotal: parseIntegerEnv('LOADTEST_EDGE_BLOCKLIST_DECISIONS', 10_000),
        emptyAlerts: 0,
        expiredAlerts: 0,
        expiringSoonDecisions: 0,
      } },
    ]
  : [{ table: LOADTEST_SOURCE_TABLE, name: 'Default', config }];

for (const instanceSeed of instanceSeeds) {
  const seedConfig = instanceSeed.config;
  ensureLoadTestSourceTable(database, instanceSeed.table);
  const insertSourceAlert = database.db.prepare(`
    INSERT INTO ${instanceSeed.table} (id, created_at, scenario, origins, raw_data)
    VALUES (?, ?, ?, ?, ?)
  `);
  const insertSourceAlertsBatch = database.db.transaction((start: number, end: number) => {
    let embeddedDecisions = 0;
    for (let id = start; id <= end; id += 1) {
      const alert = buildAlertTemplate(id, seedConfig, nowMs);
      const record = buildAlertRecord(alert, seedConfig, nowMs);
      embeddedDecisions += record.decisions.length;
      insertSourceAlert.run(String(alert.id), alert.createdAt, record.scenario || null, sourceOrigins(record), JSON.stringify(record));
    }
    return embeddedDecisions;
  });

  const alertSeedStartedAt = Date.now();
  let embeddedDecisionCount = 0;
  for (let start = 1; start <= seedConfig.alerts; start += 25_000) {
    const end = Math.min(seedConfig.alerts, start + 25_000 - 1);
    embeddedDecisionCount += insertSourceAlertsBatch(start, end) as number;
    logProgress(`${instanceSeed.name} source alerts`, end, seedConfig.alerts);
  }
  console.log(`${instanceSeed.name} source seeding completed in ${formatElapsed(Date.now() - alertSeedStartedAt)}.`);
  console.log(`${instanceSeed.name} embedded decisions: ${embeddedDecisionCount.toLocaleString('en-US')}/${seedConfig.decisions.toLocaleString('en-US')}`);
}
if (config.statistics) {
  const lookbackDays = config.lookbackMs / 86_400_000;
  // Cached alerts span 95% of the lookback; the archive continues at their daily rate.
  const cacheStartMs = nowMs - config.lookbackMs * 0.95;
  const regularAlerts = (seedConfig: LoadTestConfig) => Math.max(0, seedConfig.alerts - seedConfig.blocklistDecisionCounts.length);
  const primaryAlerts = regularAlerts(config);
  // A configured rate applies to the primary instance; the others keep their share of the cache volume.
  const dailyAlertsFor = (seedConfig: LoadTestConfig) => config.statisticsDailyAlerts
    ? Math.round(config.statisticsDailyAlerts * (primaryAlerts > 0 ? regularAlerts(seedConfig) / primaryAlerts : 1))
    : Math.round(regularAlerts(seedConfig) / (lookbackDays * 0.95));
  const retentionDays = Math.max(DEFAULT_STATISTICS_SETTINGS.retentionDays, config.statisticsHistoryDays);
  // Saved like a Settings change, so the controls stay editable and CONFIG_STATISTICS_* still override.
  database.setMeta('statistics_settings', JSON.stringify({ enabled: true, retentionDays, jobInterval: '5m', jobTimeBudget: '60s' }));
  // The archive must use the server's instance IDs, or its coverage and cells
  // would belong to instances the page never queries.
  const instanceIds: readonly string[] = multiInstance
    ? LOAD_TEST_MULTI_INSTANCE_IDS
    : [createLoadTestRuntimeConfig(process.env, config.dbDir).instances[0].id];
  const archiveDays = Math.max(0, config.statisticsHistoryDays - lookbackDays * 0.95);
  const estimatedAlerts = Math.round(instanceSeeds.reduce((sum, instanceSeed) => sum + dailyAlertsFor(instanceSeed.config), 0) * archiveDays);
  console.log(`Statistics archive: ${config.statisticsHistoryDays} days of history for ${instanceSeeds.length} instance(s) at about ${instanceSeeds.map((instanceSeed) => dailyAlertsFor(instanceSeed.config).toLocaleString('en-US')).join(' / ')} alerts per day before the cache window`);
  // Measured: about 10,000 archived alerts per second and 1.5 KB per alert.
  const estimatedMegabytes = estimatedAlerts * 1.5 / 1024;
  const estimatedSize = estimatedMegabytes >= 1024 ? `${(estimatedMegabytes / 1024).toFixed(1)} GB` : `${Math.ceil(estimatedMegabytes)} MB`;
  console.log(`Statistics archive: about ${estimatedAlerts.toLocaleString('en-US')} alerts, ${estimatedSize}, ${Math.ceil(estimatedAlerts / 10_000)} s`);
  if (estimatedAlerts > 1_000_000) {
    console.log(`Warning: the ${Math.round(lookbackDays)}-day cache window gives ${dailyAlertsFor(config).toLocaleString('en-US')} alerts per day. Set CONFIG_CROWDSEC_SYNC_LOOKBACK=30d or LOADTEST_STATISTICS_DAILY_ALERTS to seed a smaller archive.`);
  }
  instanceSeeds.forEach((instanceSeed, index) => {
    const archiveStartedAt = Date.now();
    const archive = seedStatisticsArchive({
      dbDir: config.dbDir, instanceId: instanceIds[index], seed: instanceSeed.config.seed, sourceSeed: instanceSeed.config.alertIpSeed, nowMs,
      historyDays: config.statisticsHistoryDays, cacheStartMs, dailyAlerts: dailyAlertsFor(instanceSeed.config), retentionDays,
      placeholderAlertRatio: config.placeholderAlertRatio,
      log: (message) => console.log(`${instanceSeed.name} ${message}`),
    });
    console.log(`${instanceSeed.name} statistics archive: ${archive.alerts.toLocaleString('en-US')} alerts and ${archive.decisions.toLocaleString('en-US')} decisions in ${formatElapsed(Date.now() - archiveStartedAt)}.`);
    if (archive.placeholderAlerts > 0) {
      console.log(`${instanceSeed.name} statistics archive: ${archive.placeholderAlerts.toLocaleString('en-US')} blocklist importer alerts with a placeholder source.`);
    }
  });
  if (config.statisticsLegacyPlaceholders) {
    const legacy = simulateLegacyPlaceholderArchive(config.dbDir);
    console.log(`Statistics archive: stored ${legacy.cells.toLocaleString('en-US')} daily and ${legacy.hours.toLocaleString('en-US')} hourly placeholder cells under 0.0.0.0 like older versions; the server clears them once on start.`);
    // Timed on a copy, so the server still runs the migration itself.
    const migration = measureLegacyPlaceholderMigration(config.dbDir);
    console.log(`Statistics archive: placeholder migration of a copy took ${formatElapsed(migration.elapsedMs)} (${migration.remaining} placeholder cells left).`);
    if (migration.remaining > 0) throw new Error('The placeholder migration left 0.0.0.0 cells in the statistics archive.');
  }
}
database.close();

console.log(`Seeded load-test database at ${dbPath}`);
console.log(`Total load-test seed time: ${formatElapsed(Date.now() - seedStartedAt)}.`);
