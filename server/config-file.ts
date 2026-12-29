import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { isMap, isSeq, parse as parseYaml, parseDocument as parseYamlDocument, stringify as stringifyYaml } from 'yaml';
import type { RuntimeConfig } from './config';
import { validateStatisticsSettings, type StatisticsSettings } from '../shared/statistics';
import { parseDurationMs } from '../shared/duration';
import { DEFAULT_MANUAL_DECISION_DURATION, isValidDefaultDecisionDuration } from '../shared/contracts';
import {
  TELEGRAM_DEFAULT_EXPIRY_DAYS, TELEGRAM_DEFAULT_SERVER_URL, TELEGRAM_MAX_LOCAL_EXPIRY_DAYS, TELEGRAM_MAX_SSO_EXPIRY_DAYS,
  type TelegramActions, type TelegramConfig,
} from '../shared/telegram';
import { ConfigurationEnvironmentError } from './config-error';
import { parseInstancesConfig, parseManualDecisionScenarios, type CrowdsecInstanceConfig } from './instances-config';
import { isLogLevel, LOG_LEVELS, type LogLevel } from './logging';

type UnknownRecord = Record<string, unknown>;
type ConfigPath = readonly (string | number)[];

export interface ParsedConfigFile {
  hostname?: string;
  logLevel: LogLevel;
  statistics: StatisticsSettings;
  statisticsManaged: Array<keyof StatisticsSettings>;
  environment: NodeJS.ProcessEnv;
  instances: CrowdsecInstanceConfig[];
  sqliteWalEnabled: boolean;
  sqliteIncrementalVacuumEnabled: boolean;
  sqliteJournalSizeLimitBytes: number;
  updateCheckEnabled?: boolean;
  manualDecisionScenarios: string[];
  /** Set only when the config file or a CONFIG_ variable sets it, which locks it in Settings. */
  manualDecisionDefaultDuration?: string;
  /** The bot token is resolved from `environment`, like other secrets. */
  telegram: Omit<TelegramConfig, 'botToken'>;
}

export const DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES = 128 * 1024 * 1024;

// These values describe the build or bootstrap the process. They intentionally
// remain environment variables and are never treated as application settings.
const RETAINED_METADATA_ENV = [
  'DOCKER_IMAGE_REF',
  'IMAGE_VARIANT',
  'VITE_VERSION',
  'VITE_BRANCH',
  'VITE_COMMIT_HASH',
  'CROWDSEC_WEB_UI_MODE',
  'LOADTEST_PROFILE',
] as const;

export const DEPRECATED_CONFIG_ENV = [
  'PORT', 'BASE_PATH', 'DB_DIR', 'GEONAMES_DUMP_DIR', 'TZ', 'TIME_FORMAT', 'CROWDSEC_TIME_FORMAT', 'DATE_FORMAT',
  'PERMISSION_READ_ONLY',
  'AUTH_ENABLED', 'CROWDSEC_AUTH_ENABLED',
  'AUTH_SECRET_FILE', 'AUTH_TOTP_SECRET_FILE', 'AUTH_TOTP_SEED_FILE',
  'AUTH_OIDC_ISSUER_URL', 'AUTH_OIDC_CLIENT_ID', 'AUTH_OIDC_CLIENT_SECRET_FILE', 'AUTH_OIDC_SCOPE',
  'AUTH_OIDC_GROUPS_CLAIM', 'AUTH_OIDC_ADMIN_GROUPS', 'AUTH_OIDC_READ_ONLY_GROUPS', 'AUTH_OIDC_UNMATCHED_ROLE',
  'CROWDSEC_AUTH_SECRET', 'CROWDSEC_AUTH_SECRET_FILE', 'CROWDSEC_AUTH_TOTP_SECRET', 'CROWDSEC_AUTH_TOTP_SECRET_FILE',
  'CROWDSEC_AUTH_TOTP_SEED', 'CROWDSEC_AUTH_TOTP_SEED_FILE', 'CROWDSEC_AUTH_OIDC_ISSUER_URL',
  'CROWDSEC_AUTH_OIDC_CLIENT_ID', 'CROWDSEC_AUTH_OIDC_CLIENT_SECRET', 'CROWDSEC_AUTH_OIDC_CLIENT_SECRET_FILE',
  'CROWDSEC_AUTH_OIDC_SCOPE', 'CROWDSEC_AUTH_OIDC_GROUPS_CLAIM', 'CROWDSEC_AUTH_OIDC_ADMIN_GROUPS',
  'CROWDSEC_AUTH_OIDC_READ_ONLY_GROUPS', 'CROWDSEC_AUTH_OIDC_UNMATCHED_ROLE',
  'CROWDSEC_INSTANCES_CONFIG_FILE', 'CROWDSEC_URL', 'CROWDSEC_USER', 'CROWDSEC_PASSWORD_FILE',
  'CROWDSEC_TLS_CERT_PATH', 'CROWDSEC_TLS_KEY_PATH', 'CROWDSEC_TLS_CA_CERT_PATH',
  'CROWDSEC_INSTANCE_NAME', 'CROWDSEC_INSTANCE_ICON', 'CROWDSEC_PROMETHEUS_URL',
  'CROWDSEC_PROMETHEUS_REQUEST_TIMEOUT', 'CROWDSEC_SIMULATIONS_ENABLED', 'CROWDSEC_LOOKBACK_PERIOD',
  'CROWDSEC_REFRESH_INTERVAL', 'CROWDSEC_MANUAL_REFRESH_ENABLED', 'CROWDSEC_IDLE_REFRESH_INTERVAL',
  'CROWDSEC_IDLE_THRESHOLD', 'CROWDSEC_LAPI_REQUEST_TIMEOUT', 'CROWDSEC_BOUNCER_PROPAGATION_DELAY',
  'CROWDSEC_DELETION_QUEUE_MAX_AGE',
  'CROWDSEC_HEARTBEAT_INTERVAL', 'CROWDSEC_ALERT_SYNC_CHUNK', 'CROWDSEC_ALERT_SYNC_MIN_CHUNK',
  'CROWDSEC_RECONCILE_WINDOW', 'CROWDSEC_RECONCILE_RECENT_AGE', 'CROWDSEC_RECONCILE_RECENT_INTERVAL',
  'CROWDSEC_RECONCILE_ACTIVE_INTERVAL', 'CROWDSEC_RECONCILE_OLD_INTERVAL',
  'CROWDSEC_RECONCILE_WINDOWS_PER_REFRESH', 'CROWDSEC_BOOTSTRAP_RETRY_DELAY',
  'CROWDSEC_BOOTSTRAP_RETRY_ENABLED', 'CROWDSEC_ALERT_INCLUDE_ORIGINS', 'CROWDSEC_ALERT_EXCLUDE_ORIGINS',
  'CROWDSEC_ALERT_INCLUDE_CAPI', 'CROWDSEC_ALERT_INCLUDE_ORIGIN_EMPTY', 'CROWDSEC_ALERT_EXCLUDE_ORIGIN_EMPTY',
  'CROWDSEC_ALERT_ORIGINS', 'CROWDSEC_ALERT_EXTRA_SCENARIOS',
  'NOTIFICATION_SECRET_KEY_FILE', 'NOTIFICATION_ALLOW_PRIVATE_ADDRESSES', 'NOTIFICATION_DEBUG_PAYLOADS',
] as const;

function record(value: unknown, label: string): UnknownRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Configuration error: ${label} must be an object.`);
  }
  return value as UnknownRecord;
}

function section(root: UnknownRecord, key: string): UnknownRecord {
  return root[key] === undefined ? {} : record(root[key], key);
}

function knownKeys(input: UnknownRecord, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(input).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Error(`Configuration error: unknown ${label} setting(s): ${unknown.join(', ')}.`);
}

function string(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    throw new Error(`Configuration error: ${label} must be ${allowEmpty ? 'a string' : 'a non-empty string'}.`);
  }
  return value.trim();
}

function boolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`Configuration error: ${label} must be a boolean.`);
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) <= 0) {
    throw new Error(`Configuration error: ${label} must be a positive integer.`);
  }
  return Number(value);
}

export function parseByteSize(value: unknown, label: string): number {
  if (typeof value === 'string' && value.trim().toLowerCase() === 'unlimited') return -1;
  if (Number.isSafeInteger(value) && Number(value) >= 0) return Number(value);
  if (typeof value === 'string') {
    const match = value.trim().match(/^(\d+)\s*(b|kib|mib|gib)$/i);
    if (match) {
      const multiplier = match[2].toLowerCase() === 'gib' ? 1024 ** 3
        : match[2].toLowerCase() === 'mib' ? 1024 ** 2
          : match[2].toLowerCase() === 'kib' ? 1024
            : 1;
      const bytes = Number(match[1]) * multiplier;
      if (Number.isSafeInteger(bytes)) return bytes;
    }
  }
  throw new Error(`Configuration error: ${label} must be a byte size (for example 128MiB) or unlimited.`);
}

function formatByteSize(bytes: number): string {
  if (bytes < 0) return 'unlimited';
  for (const [suffix, divisor] of [['GiB', 1024 ** 3], ['MiB', 1024 ** 2], ['KiB', 1024]] as const) {
    if (bytes > 0 && bytes % divisor === 0) return `${bytes / divisor}${suffix}`;
  }
  return `${bytes}B`;
}

function stringArray(value: unknown, label: string): string[] {
  const entries = Array.isArray(value) ? Array.from(value) : null;
  if (!entries || entries.some((entry) => typeof entry !== 'string' || !entry.trim())) {
    throw new Error(`Configuration error: ${label} must be an array of non-empty strings.`);
  }
  return [...new Set(entries.map((entry) => String(entry).trim()))];
}

function setString(env: NodeJS.ProcessEnv, input: UnknownRecord, key: string, envName: string, label: string, allowEmpty = false): void {
  if (input[key] !== undefined) env[envName] = string(input[key], `${label}.${key}`, allowEmpty);
}

function setDuration(env: NodeJS.ProcessEnv, input: UnknownRecord, key: string, envName: string, label: string, allowZero: boolean): void {
  if (input[key] === undefined) return;
  if (allowZero && input[key] === 0) {
    env[envName] = '0';
    return;
  }
  setString(env, input, key, envName, label);
}

// Node.js runs a setTimeout with a longer delay after 1ms instead.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Rejects a duration used as a timer delay that Node.js cannot schedule. */
function assertTimerDuration(input: UnknownRecord, key: string, label: string): void {
  if (typeof input[key] !== 'string') return;
  const ms = parseDurationMs(input[key].trim());
  if (ms !== null && ms > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `Configuration error: ${label}.${key} must be at most ${MAX_TIMER_DELAY_MS}ms (about 24 days), the longest timer Node.js supports.`,
    );
  }
}

function setBoolean(env: NodeJS.ProcessEnv, input: UnknownRecord, key: string, envName: string, label: string): void {
  if (input[key] !== undefined) env[envName] = String(boolean(input[key], `${label}.${key}`));
}

function setInteger(env: NodeJS.ProcessEnv, input: UnknownRecord, key: string, envName: string, label: string): void {
  if (input[key] !== undefined) env[envName] = String(positiveInteger(input[key], `${label}.${key}`));
}

function setArray(env: NodeJS.ProcessEnv, input: UnknownRecord, key: string, envName: string, label: string): void {
  if (input[key] !== undefined) env[envName] = stringArray(input[key], `${label}.${key}`).join(',');
}

function applySecretReference(
  value: unknown,
  label: string,
  env: NodeJS.ProcessEnv,
  sourceEnv: NodeJS.ProcessEnv,
  targetName: string,
): void {
  if (value === undefined) return;
  if (typeof value === 'string') {
    if (value.length === 0) throw new Error(`Configuration error: ${label} must be a non-empty string.`);
    env[targetName] = value;
    return;
  }
  const reference = record(value, label);
  knownKeys(reference, ['env', 'file'], label);
  const envName = reference.env === undefined ? undefined : string(reference.env, `${label}.env`);
  const file = reference.file === undefined ? undefined : string(reference.file, `${label}.file`);
  if ((envName ? 1 : 0) + (file ? 1 : 0) !== 1) {
    throw new Error(`Configuration error: ${label} must set exactly one of env or file.`);
  }
  if (envName) {
    const secret = sourceEnv[envName];
    if (!secret) throw new Error(`Configuration error: ${label}.env references missing or empty ${envName}.`);
    env[targetName] = secret;
    return;
  }
  env[`${targetName}_FILE`] = file;
}

const HOSTNAME_LABEL_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function parseHostname(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const hostname = string(value, 'server.hostname', true).trim();
  if (!hostname) return undefined;
  if (net.isIP(hostname)) return hostname;
  if (hostname.length <= 253 && hostname.split('.').every((label) => HOSTNAME_LABEL_PATTERN.test(label))) return hostname;
  throw new Error(`Configuration error: Invalid server.hostname value "${hostname}". Use a hostname such as crowdsec.example.com or an IP address.`);
}

function parseLogLevel(value: unknown): LogLevel {
  if (value === undefined) return 'info';
  const level = string(value, 'server.logLevel').trim().toLowerCase();
  if (isLogLevel(level)) return level;
  throw new Error(`Configuration error: server.logLevel must be one of: ${LOG_LEVELS.join(', ')}.`);
}

export function parseApplicationConfig(parsed: unknown, sourceEnv: NodeJS.ProcessEnv): ParsedConfigFile {
  const root = record(parsed, 'config');
  knownKeys(root, ['server', 'storage', 'ui', 'auth', 'notifications', 'discord', 'telegram', 'cti', 'audit', 'updates', 'crowdsec', 'instances', 'statistics'], 'root');

  const env: NodeJS.ProcessEnv = {};
  for (const name of RETAINED_METADATA_ENV) {
    if (sourceEnv[name] !== undefined) env[name] = sourceEnv[name];
  }

  const server = section(root, 'server');
  knownKeys(server, ['port', 'basePath', 'hostname', 'logLevel'], 'server');
  setInteger(env, server, 'port', 'PORT', 'server');
  setString(env, server, 'basePath', 'BASE_PATH', 'server', true);
  const hostname = parseHostname(server.hostname);
  const logLevel = parseLogLevel(server.logLevel);

  const storage = section(root, 'storage');
  knownKeys(storage, [
    'dataDir', 'cacheDir', 'geonamesDir', 'ipGeoDir', 'walEnabled', 'incrementalVacuumEnabled', 'journalSizeLimit',
    'queryTimeout', 'analyticsQueryTimeout', 'maintenanceTimeout',
  ], 'storage');
  setString(env, storage, 'dataDir', 'DB_DIR', 'storage');
  setString(env, storage, 'cacheDir', 'DB_CACHE_DIR', 'storage');
  setString(env, storage, 'geonamesDir', 'GEONAMES_DUMP_DIR', 'storage');
  // An empty value turns IP geolocation off.
  setString(env, storage, 'ipGeoDir', 'IPGEO_DIR', 'storage', true);
  setDuration(env, storage, 'queryTimeout', 'DB_QUERY_TIMEOUT', 'storage', false);
  setDuration(env, storage, 'analyticsQueryTimeout', 'DB_ANALYTICS_QUERY_TIMEOUT', 'storage', false);
  assertTimerDuration(storage, 'maintenanceTimeout', 'storage');
  setDuration(env, storage, 'maintenanceTimeout', 'DB_MAINTENANCE_TIMEOUT', 'storage', false);
  const sqliteWalEnabled = storage.walEnabled === undefined
    ? true
    : boolean(storage.walEnabled, 'storage.walEnabled');
  const sqliteIncrementalVacuumEnabled = storage.incrementalVacuumEnabled === undefined
    ? true
    : boolean(storage.incrementalVacuumEnabled, 'storage.incrementalVacuumEnabled');
  const sqliteJournalSizeLimitBytes = storage.journalSizeLimit === undefined
    ? DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT_BYTES
    : parseByteSize(storage.journalSizeLimit, 'storage.journalSizeLimit');

  const ui = section(root, 'ui');
  knownKeys(ui, ['timeZone', 'timeFormat', 'dateFormat', 'readOnly', 'allowlistsSidebarVisible', 'metricsSidebarVisible', 'statisticsSidebarVisible', 'ipInspectorEnabled', 'syncWarningVisible'], 'ui');
  if (ui.timeZone !== undefined && ui.timeZone !== null && ui.timeZone !== 'browser') {
    env.TZ = string(ui.timeZone, 'ui.timeZone');
  }
  if (ui.timeFormat !== undefined && ui.timeFormat !== 'browser') setString(env, ui, 'timeFormat', 'TIME_FORMAT', 'ui');
  if (ui.dateFormat !== undefined && ui.dateFormat !== 'browser') setString(env, ui, 'dateFormat', 'DATE_FORMAT', 'ui');
  setBoolean(env, ui, 'readOnly', 'PERMISSION_READ_ONLY', 'ui');
  setBoolean(env, ui, 'allowlistsSidebarVisible', 'UI_ALLOWLISTS_SIDEBAR_VISIBLE', 'ui');
  setBoolean(env, ui, 'metricsSidebarVisible', 'UI_METRICS_SIDEBAR_VISIBLE', 'ui');
  setBoolean(env, ui, 'statisticsSidebarVisible', 'UI_STATISTICS_SIDEBAR_VISIBLE', 'ui');
  setBoolean(env, ui, 'ipInspectorEnabled', 'UI_IP_INSPECTOR_ENABLED', 'ui');
  setBoolean(env, ui, 'syncWarningVisible', 'UI_SYNC_WARNING_VISIBLE', 'ui');

  const auth = section(root, 'auth');
  knownKeys(auth, ['enabled', 'sessionSecret', 'totpSecret', 'totpSeed', 'passwordLogin', 'oidc'], 'auth');
  if (auth.enabled !== undefined && auth.enabled !== 'auto') setBoolean(env, auth, 'enabled', 'AUTH_ENABLED', 'auth');
  applySecretReference(auth.sessionSecret, 'auth.sessionSecret', env, sourceEnv, 'AUTH_SECRET');
  applySecretReference(auth.totpSecret, 'auth.totpSecret', env, sourceEnv, 'AUTH_TOTP_SECRET');
  applySecretReference(auth.totpSeed, 'auth.totpSeed', env, sourceEnv, 'AUTH_TOTP_SEED');
  const passwordLogin = auth.passwordLogin === undefined ? {} : record(auth.passwordLogin, 'auth.passwordLogin');
  knownKeys(passwordLogin, ['enabled'], 'auth.passwordLogin');
  setBoolean(env, passwordLogin, 'enabled', 'AUTH_PASSWORD_LOGIN_ENABLED', 'auth.passwordLogin');
  const oidc = auth.oidc === undefined ? {} : record(auth.oidc, 'auth.oidc');
  knownKeys(oidc, ['issuerUrl', 'clientId', 'clientSecret', 'scope', 'groupsClaim', 'adminGroups', 'operatorGroups', 'readOnlyGroups', 'unmatchedRole', 'endSession', 'autoLogin', 'backchannelLogout', 'autoLinkUsername'], 'auth.oidc');
  setString(env, oidc, 'issuerUrl', 'AUTH_OIDC_ISSUER_URL', 'auth.oidc');
  setString(env, oidc, 'clientId', 'AUTH_OIDC_CLIENT_ID', 'auth.oidc');
  applySecretReference(oidc.clientSecret, 'auth.oidc.clientSecret', env, sourceEnv, 'AUTH_OIDC_CLIENT_SECRET');
  setString(env, oidc, 'scope', 'AUTH_OIDC_SCOPE', 'auth.oidc');
  setString(env, oidc, 'groupsClaim', 'AUTH_OIDC_GROUPS_CLAIM', 'auth.oidc');
  setArray(env, oidc, 'adminGroups', 'AUTH_OIDC_ADMIN_GROUPS', 'auth.oidc');
  setArray(env, oidc, 'operatorGroups', 'AUTH_OIDC_OPERATOR_GROUPS', 'auth.oidc');
  setArray(env, oidc, 'readOnlyGroups', 'AUTH_OIDC_READ_ONLY_GROUPS', 'auth.oidc');
  setString(env, oidc, 'unmatchedRole', 'AUTH_OIDC_UNMATCHED_ROLE', 'auth.oidc');
  setBoolean(env, oidc, 'endSession', 'AUTH_OIDC_END_SESSION', 'auth.oidc');
  setBoolean(env, oidc, 'autoLogin', 'AUTH_OIDC_AUTO_LOGIN', 'auth.oidc');
  setBoolean(env, oidc, 'backchannelLogout', 'AUTH_OIDC_BACKCHANNEL_LOGOUT', 'auth.oidc');
  setBoolean(env, oidc, 'autoLinkUsername', 'AUTH_OIDC_AUTO_LINK_USERNAME', 'auth.oidc');

  const notifications = section(root, 'notifications');
  knownKeys(notifications, ['secretKey', 'allowPrivateAddresses', 'debugPayloads'], 'notifications');
  applySecretReference(notifications.secretKey, 'notifications.secretKey', env, sourceEnv, 'NOTIFICATION_SECRET_KEY');
  setBoolean(env, notifications, 'allowPrivateAddresses', 'NOTIFICATION_ALLOW_PRIVATE_ADDRESSES', 'notifications');
  setBoolean(env, notifications, 'debugPayloads', 'NOTIFICATION_DEBUG_PAYLOADS', 'notifications');

  const discord = section(root, 'discord');
  knownKeys(discord, ['botToken'], 'discord');
  applySecretReference(discord.botToken, 'discord.botToken', env, sourceEnv, 'DISCORD_BOT_TOKEN');

  const telegram = section(root, 'telegram');
  applySecretReference(telegram.botToken, 'telegram.botToken', env, sourceEnv, 'TELEGRAM_BOT_TOKEN');
  const telegramConfig = parseTelegramConfig(telegram);

  const cti = section(root, 'cti');
  knownKeys(cti, ['apiKey'], 'cti');
  applySecretReference(cti.apiKey, 'cti.apiKey', env, sourceEnv, 'CTI_API_KEY');

  const audit = section(root, 'audit');
  knownKeys(audit, ['enabled', 'logFile'], 'audit');
  setBoolean(env, audit, 'enabled', 'AUDIT_ENABLED', 'audit');
  setString(env, audit, 'logFile', 'AUDIT_LOG_FILE', 'audit', true);

  const updates = section(root, 'updates');
  knownKeys(updates, ['enabled'], 'updates');
  const updateCheckEnabled = updates.enabled === undefined ? undefined : boolean(updates.enabled, 'updates.enabled');

  const crowdsec = section(root, 'crowdsec');
  knownKeys(crowdsec, ['simulationsEnabled', 'alertFilters', 'manualDecisions', 'sync'], 'crowdsec');
  setBoolean(env, crowdsec, 'simulationsEnabled', 'CROWDSEC_SIMULATIONS_ENABLED', 'crowdsec');
  const filters = crowdsec.alertFilters === undefined ? {} : record(crowdsec.alertFilters, 'crowdsec.alertFilters');
  knownKeys(filters, ['includeOrigins', 'excludeOrigins', 'includeCapi', 'includeOriginEmpty', 'excludeOriginEmpty', 'legacy'], 'crowdsec.alertFilters');
  setArray(env, filters, 'includeOrigins', 'CROWDSEC_ALERT_INCLUDE_ORIGINS', 'crowdsec.alertFilters');
  setArray(env, filters, 'excludeOrigins', 'CROWDSEC_ALERT_EXCLUDE_ORIGINS', 'crowdsec.alertFilters');
  setBoolean(env, filters, 'includeCapi', 'CROWDSEC_ALERT_INCLUDE_CAPI', 'crowdsec.alertFilters');
  setBoolean(env, filters, 'includeOriginEmpty', 'CROWDSEC_ALERT_INCLUDE_ORIGIN_EMPTY', 'crowdsec.alertFilters');
  setBoolean(env, filters, 'excludeOriginEmpty', 'CROWDSEC_ALERT_EXCLUDE_ORIGIN_EMPTY', 'crowdsec.alertFilters');
  const legacyFilters = filters.legacy === undefined ? undefined : record(filters.legacy, 'crowdsec.alertFilters.legacy');
  if (legacyFilters) {
    knownKeys(legacyFilters, ['origins', 'extraScenarios'], 'crowdsec.alertFilters.legacy');
    setArray(env, legacyFilters, 'origins', 'CROWDSEC_ALERT_ORIGINS', 'crowdsec.alertFilters.legacy');
    setArray(env, legacyFilters, 'extraScenarios', 'CROWDSEC_ALERT_EXTRA_SCENARIOS', 'crowdsec.alertFilters.legacy');
  }
  const manualDecisionScenarios = parseManualDecisionScenarios(crowdsec.manualDecisions, 'crowdsec.manualDecisions', ['scenarios', 'defaultDuration']) ?? [];
  const manualDecisionDefaultDuration = parseManualDecisionDefaultDuration(crowdsec.manualDecisions);

  const sync = crowdsec.sync === undefined ? {} : record(crowdsec.sync, 'crowdsec.sync');
  const syncKeys = {
    lookback: 'CROWDSEC_LOOKBACK_PERIOD', refreshInterval: 'CROWDSEC_REFRESH_INTERVAL',
    idleRefreshInterval: 'CROWDSEC_IDLE_REFRESH_INTERVAL', idleThreshold: 'CROWDSEC_IDLE_THRESHOLD',
    requestTimeout: 'CROWDSEC_LAPI_REQUEST_TIMEOUT', bouncerPropagationDelay: 'CROWDSEC_BOUNCER_PROPAGATION_DELAY',
    deletionQueueMaxAge: 'CROWDSEC_DELETION_QUEUE_MAX_AGE',
    metricsRequestTimeout: 'CROWDSEC_PROMETHEUS_REQUEST_TIMEOUT', heartbeatInterval: 'CROWDSEC_HEARTBEAT_INTERVAL',
    alertSyncChunk: 'CROWDSEC_ALERT_SYNC_CHUNK', alertSyncMinChunk: 'CROWDSEC_ALERT_SYNC_MIN_CHUNK',
    reconcileWindow: 'CROWDSEC_RECONCILE_WINDOW', reconcileRecentAge: 'CROWDSEC_RECONCILE_RECENT_AGE',
    reconcileRecentInterval: 'CROWDSEC_RECONCILE_RECENT_INTERVAL', reconcileActiveInterval: 'CROWDSEC_RECONCILE_ACTIVE_INTERVAL',
    reconcileOldInterval: 'CROWDSEC_RECONCILE_OLD_INTERVAL', bootstrapRetryDelay: 'CROWDSEC_BOOTSTRAP_RETRY_DELAY',
  } as const;
  knownKeys(sync, [
    ...Object.keys(syncKeys), 'manualRefreshEnabled', 'reconcileWindowsPerRefresh', 'bootstrapRetryEnabled',
    'fullResyncOnStartup', 'reconcileDecisionsBeyondLookback',
  ], 'crowdsec.sync');
  const zeroDurationKeys = new Set([
    'refreshInterval', 'idleRefreshInterval', 'idleThreshold', 'bouncerPropagationDelay', 'deletionQueueMaxAge',
    'heartbeatInterval', 'bootstrapRetryDelay',
  ]);
  for (const [key, envName] of Object.entries(syncKeys)) {
    setDuration(env, sync, key, envName, 'crowdsec.sync', zeroDurationKeys.has(key));
  }
  setBoolean(env, sync, 'manualRefreshEnabled', 'CROWDSEC_MANUAL_REFRESH_ENABLED', 'crowdsec.sync');
  setInteger(env, sync, 'reconcileWindowsPerRefresh', 'CROWDSEC_RECONCILE_WINDOWS_PER_REFRESH', 'crowdsec.sync');
  setBoolean(env, sync, 'bootstrapRetryEnabled', 'CROWDSEC_BOOTSTRAP_RETRY_ENABLED', 'crowdsec.sync');
  setBoolean(env, sync, 'fullResyncOnStartup', 'CROWDSEC_FULL_RESYNC_ON_STARTUP', 'crowdsec.sync');
  setBoolean(env, sync, 'reconcileDecisionsBeyondLookback', 'CROWDSEC_RECONCILE_DECISIONS_BEYOND_LOOKBACK', 'crowdsec.sync');

  let statistics: StatisticsSettings;
  try { statistics = validateStatisticsSettings(section(root, 'statistics')); }
  catch (error) { throw new Error(`Configuration error: ${error instanceof Error ? error.message : String(error)}`); }
  return {
    statistics,
    statisticsManaged: Object.keys(section(root, 'statistics')) as Array<keyof StatisticsSettings>,
    environment: env,
    instances: parseInstancesConfig({ instances: root.instances }, sourceEnv),
    ...(hostname ? { hostname } : {}),
    logLevel,
    sqliteWalEnabled,
    sqliteIncrementalVacuumEnabled,
    sqliteJournalSizeLimitBytes,
    updateCheckEnabled,
    manualDecisionScenarios,
    ...(manualDecisionDefaultDuration ? { manualDecisionDefaultDuration } : {}),
    telegram: telegramConfig,
  };
}

/** Accepts an http(s) address without credentials, query or fragment, and drops trailing slashes. */
export function normalizeHttpBaseUrl(value: string): string | null {
  try {
    const url = new URL(value.trim());
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) return null;
    return url.href.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function parseTelegramConfig(telegram: UnknownRecord): Omit<TelegramConfig, 'botToken'> {
  knownKeys(telegram, ['botToken', 'serverUrl', 'webUiUrl', 'actions', 'linkExpiry'], 'telegram');
  const url = (key: 'serverUrl' | 'webUiUrl'): string | undefined => {
    if (telegram[key] === undefined) return undefined;
    const normalized = normalizeHttpBaseUrl(string(telegram[key], `telegram.${key}`));
    if (!normalized) throw new Error(`Configuration error: telegram.${key} must be an http or https URL without credentials, query, or fragment.`);
    return normalized;
  };
  const actionInput = telegram.actions === undefined ? {} : record(telegram.actions, 'telegram.actions');
  const actionKeys = ['view', 'deleteDecisions', 'addDecisions', 'deleteAlerts'] as const;
  knownKeys(actionInput, actionKeys, 'telegram.actions');
  const actions: Partial<TelegramActions> = {};
  for (const key of actionKeys) {
    if (actionInput[key] !== undefined) actions[key] = boolean(actionInput[key], `telegram.actions.${key}`);
  }
  const expiry = telegram.linkExpiry === undefined ? {} : record(telegram.linkExpiry, 'telegram.linkExpiry');
  knownKeys(expiry, ['localDays', 'ssoDays'], 'telegram.linkExpiry');
  const days = (key: 'localDays' | 'ssoDays', maximum: number): number | undefined => {
    if (expiry[key] === undefined) return undefined;
    const value = positiveInteger(expiry[key], `telegram.linkExpiry.${key}`);
    if (value > maximum) throw new Error(`Configuration error: telegram.linkExpiry.${key} must be at most ${maximum}.`);
    return value;
  };
  const localExpiryDays = expiry.localDays === 'never' ? null : days('localDays', TELEGRAM_MAX_LOCAL_EXPIRY_DAYS);
  const ssoExpiryDays = days('ssoDays', TELEGRAM_MAX_SSO_EXPIRY_DAYS);
  const webUiUrl = url('webUiUrl');
  return {
    serverUrl: url('serverUrl') ?? TELEGRAM_DEFAULT_SERVER_URL,
    actions,
    ...(webUiUrl ? { webUiUrl } : {}),
    ...(localExpiryDays !== undefined ? { localExpiryDays } : {}),
    ...(ssoExpiryDays !== undefined ? { ssoExpiryDays } : {}),
  };
}

function parseManualDecisionDefaultDuration(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const defaultDuration = record(value, 'crowdsec.manualDecisions').defaultDuration;
  if (defaultDuration === undefined) return undefined;
  const duration = typeof defaultDuration === 'string' ? defaultDuration.trim() : '';
  if (!isValidDefaultDecisionDuration(duration)) {
    throw new Error('Configuration error: crowdsec.manualDecisions.defaultDuration must be a positive whole number followed by s, m, h or d, such as 4h.');
  }
  return duration;
}

export function readApplicationConfig(file: string): unknown {
  try {
    return parseYaml(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Configuration error: failed to read CONFIG_FILE at "${file}": ${message}`);
  }
}

export function loadApplicationConfig(file: string, sourceEnv: NodeJS.ProcessEnv): ParsedConfigFile {
  return parseApplicationConfig(readApplicationConfig(file), sourceEnv);
}

function duration(milliseconds: number): string {
  if (milliseconds === 0) return '0';
  if (milliseconds % 86_400_000 === 0) return `${milliseconds / 86_400_000}d`;
  if (milliseconds % 3_600_000 === 0) return `${milliseconds / 3_600_000}h`;
  if (milliseconds % 60_000 === 0) return `${milliseconds / 60_000}m`;
  if (milliseconds % 1_000 === 0) return `${milliseconds / 1_000}s`;
  return `${milliseconds}ms`;
}

function has(env: NodeJS.ProcessEnv, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(env, name);
}

const INITIAL_CONFIG_HEADER = [
  'This file was created automatically because no application config existed.',
  'Commented settings show current defaults and examples for optional fields.',
  'While a setting remains commented out, the application uses its current default,',
  'so defaults may change when the application is updated. Uncomment a setting to',
  'manage and pin its value. After creation, this file is the user\'s responsibility;',
  'the application does not update these comments or defaults automatically.',
] as const;

export const CONFIG_KEY_ORDER = new Map<string, readonly string[]>([
  ['', ['server', 'storage', 'ui', 'updates', 'auth', 'notifications', 'discord', 'telegram', 'cti', 'audit', 'statistics', 'crowdsec', 'instances']],
  ['statistics', ['enabled', 'retentionDays', 'jobInterval', 'jobTimeBudget']],
  ['server', ['port', 'basePath', 'hostname', 'logLevel']],
  ['storage', [
    'dataDir', 'cacheDir', 'geonamesDir', 'ipGeoDir', 'walEnabled', 'incrementalVacuumEnabled', 'journalSizeLimit',
    'queryTimeout', 'analyticsQueryTimeout', 'maintenanceTimeout',
  ]],
  ['ui', ['timeZone', 'timeFormat', 'dateFormat', 'readOnly', 'allowlistsSidebarVisible', 'metricsSidebarVisible', 'statisticsSidebarVisible', 'ipInspectorEnabled', 'syncWarningVisible']],
  ['updates', ['enabled']],
  ['auth', ['enabled', 'sessionSecret', 'totpSecret', 'totpSeed', 'passwordLogin', 'oidc']],
  ['auth.passwordLogin', ['enabled']],
  ['auth.oidc', ['issuerUrl', 'clientId', 'clientSecret', 'scope', 'groupsClaim', 'adminGroups', 'operatorGroups', 'readOnlyGroups', 'unmatchedRole', 'endSession', 'autoLogin', 'backchannelLogout', 'autoLinkUsername']],
  ['notifications', ['secretKey', 'allowPrivateAddresses', 'debugPayloads']],
  ['discord', ['botToken']],
  ['telegram', ['botToken', 'serverUrl', 'webUiUrl', 'actions', 'linkExpiry']],
  ['telegram.actions', ['view', 'deleteDecisions', 'addDecisions', 'deleteAlerts']],
  ['telegram.linkExpiry', ['localDays', 'ssoDays']],
  ['cti', ['apiKey']],
  ['audit', ['enabled', 'logFile']],
  ['crowdsec', ['simulationsEnabled', 'alertFilters', 'manualDecisions', 'sync']],
  ['crowdsec.alertFilters', ['includeOrigins', 'excludeOrigins', 'includeCapi', 'includeOriginEmpty', 'excludeOriginEmpty', 'legacy']],
  ['crowdsec.alertFilters.legacy', ['origins', 'extraScenarios']],
  ['crowdsec.manualDecisions', ['scenarios', 'defaultDuration']],
  ['crowdsec.sync', [
    'lookback', 'refreshInterval', 'manualRefreshEnabled', 'idleRefreshInterval', 'idleThreshold',
    'requestTimeout', 'bouncerPropagationDelay', 'deletionQueueMaxAge', 'metricsRequestTimeout', 'heartbeatInterval',
    'alertSyncChunk', 'alertSyncMinChunk', 'reconcileWindow', 'reconcileRecentAge',
    'reconcileRecentInterval', 'reconcileActiveInterval', 'reconcileOldInterval',
    'reconcileWindowsPerRefresh', 'bootstrapRetryDelay', 'bootstrapRetryEnabled', 'fullResyncOnStartup',
    'reconcileDecisionsBeyondLookback',
  ]],
  ['instances[]', ['id', 'name', 'icon', 'location', 'lapi', 'metrics', 'manualDecisions', 'sync']],
  ['instances[].location', ['latitude', 'longitude']],
  ['instances[].lapi', ['url', 'auth', 'tls']],
  ['instances[].lapi.auth', ['type', 'username', 'password', 'certFile', 'keyFile']],
  ['instances[].lapi.tls', ['caFile']],
  ['instances[].metrics[]', ['id', 'name', 'icon', 'url', 'requestTimeout', 'auth', 'tls']],
  ['instances[].metrics[].auth', ['type', 'username', 'password', 'token']],
  ['instances[].metrics[].tls', ['caFile', 'certFile', 'keyFile']],
  ['instances[].manualDecisions', ['scenarios']],
  ['instances[].sync', [
    'lookback', 'refreshInterval', 'idleRefreshInterval', 'idleThreshold', 'requestTimeout',
    'heartbeatInterval', 'alertSyncChunk', 'alertSyncMinChunk', 'reconcileWindow',
    'reconcileRecentAge', 'reconcileRecentInterval', 'reconcileActiveInterval',
    'reconcileOldInterval', 'reconcileWindowsPerRefresh', 'bootstrapRetryDelay',
    'bootstrapRetryEnabled', 'bouncerPropagationDelay',
  ]],
]);

function configOrderPath(path: ConfigPath): string {
  return path.reduce<string>((result, part) => (
    typeof part === 'number' ? `${result}[]` : `${result}${result ? '.' : ''}${part}`
  ), '');
}

function canonicalizeConfig(value: unknown, path: ConfigPath = []): unknown {
  if (Array.isArray(value)) {
    return value.map((item, index) => canonicalizeConfig(item, [...path, index]));
  }
  if (!value || typeof value !== 'object') return value;

  const source = value as UnknownRecord;
  const order = CONFIG_KEY_ORDER.get(configOrderPath(path)) || [];
  const rank = new Map(order.map((key, index) => [key, index]));
  const keys = Object.keys(source).sort((left, right) => {
    const leftRank = rank.get(left) ?? Number.MAX_SAFE_INTEGER;
    const rightRank = rank.get(right) ?? Number.MAX_SAFE_INTEGER;
    return leftRank - rightRank || left.localeCompare(right);
  });
  const result: UnknownRecord = {};
  for (const key of keys) {
    const child = canonicalizeConfig(source[key], [...path, key]);
    if (child && typeof child === 'object' && !Array.isArray(child) && Object.keys(child).length === 0) continue;
    result[key] = child;
  }
  return result;
}

const LEGACY_GENERATED_CONFIG_PATHS = [
  ['PORT', ['server', 'port']],
  ['BASE_PATH', ['server', 'basePath']],
  ['DB_DIR', ['storage', 'dataDir']],
  ['GEONAMES_DUMP_DIR', ['storage', 'geonamesDir']],
  ['TZ', ['ui', 'timeZone']],
  ['TIME_FORMAT', ['ui', 'timeFormat']],
  ['CROWDSEC_TIME_FORMAT', ['ui', 'timeFormat']],
  ['DATE_FORMAT', ['ui', 'dateFormat']],
  ['PERMISSION_READ_ONLY', ['ui', 'readOnly']],
  ['AUTH_ENABLED', ['auth', 'enabled']],
  ['CROWDSEC_AUTH_ENABLED', ['auth', 'enabled']],
  ['AUTH_SECRET', ['auth', 'sessionSecret']],
  ['AUTH_SECRET_FILE', ['auth', 'sessionSecret']],
  ['CROWDSEC_AUTH_SECRET', ['auth', 'sessionSecret']],
  ['CROWDSEC_AUTH_SECRET_FILE', ['auth', 'sessionSecret']],
  ['AUTH_TOTP_SECRET', ['auth', 'totpSecret']],
  ['AUTH_TOTP_SECRET_FILE', ['auth', 'totpSecret']],
  ['CROWDSEC_AUTH_TOTP_SECRET', ['auth', 'totpSecret']],
  ['CROWDSEC_AUTH_TOTP_SECRET_FILE', ['auth', 'totpSecret']],
  ['AUTH_TOTP_SEED', ['auth', 'totpSeed']],
  ['AUTH_TOTP_SEED_FILE', ['auth', 'totpSeed']],
  ['CROWDSEC_AUTH_TOTP_SEED', ['auth', 'totpSeed']],
  ['CROWDSEC_AUTH_TOTP_SEED_FILE', ['auth', 'totpSeed']],
  ['AUTH_OIDC_ISSUER_URL', ['auth', 'oidc', 'issuerUrl']],
  ['CROWDSEC_AUTH_OIDC_ISSUER_URL', ['auth', 'oidc', 'issuerUrl']],
  ['AUTH_OIDC_CLIENT_ID', ['auth', 'oidc', 'clientId']],
  ['CROWDSEC_AUTH_OIDC_CLIENT_ID', ['auth', 'oidc', 'clientId']],
  ['AUTH_OIDC_CLIENT_SECRET', ['auth', 'oidc', 'clientSecret']],
  ['AUTH_OIDC_CLIENT_SECRET_FILE', ['auth', 'oidc', 'clientSecret']],
  ['CROWDSEC_AUTH_OIDC_CLIENT_SECRET', ['auth', 'oidc', 'clientSecret']],
  ['CROWDSEC_AUTH_OIDC_CLIENT_SECRET_FILE', ['auth', 'oidc', 'clientSecret']],
  ['AUTH_OIDC_SCOPE', ['auth', 'oidc', 'scope']],
  ['CROWDSEC_AUTH_OIDC_SCOPE', ['auth', 'oidc', 'scope']],
  ['AUTH_OIDC_GROUPS_CLAIM', ['auth', 'oidc', 'groupsClaim']],
  ['CROWDSEC_AUTH_OIDC_GROUPS_CLAIM', ['auth', 'oidc', 'groupsClaim']],
  ['AUTH_OIDC_ADMIN_GROUPS', ['auth', 'oidc', 'adminGroups']],
  ['CROWDSEC_AUTH_OIDC_ADMIN_GROUPS', ['auth', 'oidc', 'adminGroups']],
  ['AUTH_OIDC_READ_ONLY_GROUPS', ['auth', 'oidc', 'readOnlyGroups']],
  ['CROWDSEC_AUTH_OIDC_READ_ONLY_GROUPS', ['auth', 'oidc', 'readOnlyGroups']],
  ['AUTH_OIDC_UNMATCHED_ROLE', ['auth', 'oidc', 'unmatchedRole']],
  ['CROWDSEC_AUTH_OIDC_UNMATCHED_ROLE', ['auth', 'oidc', 'unmatchedRole']],
  ['NOTIFICATION_SECRET_KEY', ['notifications', 'secretKey']],
  ['NOTIFICATION_SECRET_KEY_FILE', ['notifications', 'secretKey']],
  ['NOTIFICATION_ALLOW_PRIVATE_ADDRESSES', ['notifications', 'allowPrivateAddresses']],
  ['NOTIFICATION_DEBUG_PAYLOADS', ['notifications', 'debugPayloads']],
  ['CROWDSEC_SIMULATIONS_ENABLED', ['crowdsec', 'simulationsEnabled']],
  ['CROWDSEC_ALERT_INCLUDE_ORIGINS', ['crowdsec', 'alertFilters', 'includeOrigins']],
  ['CROWDSEC_ALERT_EXCLUDE_ORIGINS', ['crowdsec', 'alertFilters', 'excludeOrigins']],
  ['CROWDSEC_ALERT_INCLUDE_CAPI', ['crowdsec', 'alertFilters', 'includeCapi']],
  ['CROWDSEC_ALERT_INCLUDE_ORIGIN_EMPTY', ['crowdsec', 'alertFilters', 'includeOriginEmpty']],
  ['CROWDSEC_ALERT_EXCLUDE_ORIGIN_EMPTY', ['crowdsec', 'alertFilters', 'excludeOriginEmpty']],
  ['CROWDSEC_ALERT_ORIGINS', ['crowdsec', 'alertFilters', 'legacy', 'origins']],
  ['CROWDSEC_ALERT_EXTRA_SCENARIOS', ['crowdsec', 'alertFilters', 'legacy', 'extraScenarios']],
  ['CROWDSEC_LOOKBACK_PERIOD', ['crowdsec', 'sync', 'lookback']],
  ['CROWDSEC_REFRESH_INTERVAL', ['crowdsec', 'sync', 'refreshInterval']],
  ['CROWDSEC_MANUAL_REFRESH_ENABLED', ['crowdsec', 'sync', 'manualRefreshEnabled']],
  ['CROWDSEC_IDLE_REFRESH_INTERVAL', ['crowdsec', 'sync', 'idleRefreshInterval']],
  ['CROWDSEC_IDLE_THRESHOLD', ['crowdsec', 'sync', 'idleThreshold']],
  ['CROWDSEC_LAPI_REQUEST_TIMEOUT', ['crowdsec', 'sync', 'requestTimeout']],
  ['CROWDSEC_BOUNCER_PROPAGATION_DELAY', ['crowdsec', 'sync', 'bouncerPropagationDelay']],
  ['CROWDSEC_DELETION_QUEUE_MAX_AGE', ['crowdsec', 'sync', 'deletionQueueMaxAge']],
  ['CROWDSEC_PROMETHEUS_REQUEST_TIMEOUT', ['crowdsec', 'sync', 'metricsRequestTimeout']],
  ['CROWDSEC_HEARTBEAT_INTERVAL', ['crowdsec', 'sync', 'heartbeatInterval']],
  ['CROWDSEC_ALERT_SYNC_CHUNK', ['crowdsec', 'sync', 'alertSyncChunk']],
  ['CROWDSEC_ALERT_SYNC_MIN_CHUNK', ['crowdsec', 'sync', 'alertSyncMinChunk']],
  ['CROWDSEC_RECONCILE_WINDOW', ['crowdsec', 'sync', 'reconcileWindow']],
  ['CROWDSEC_RECONCILE_RECENT_AGE', ['crowdsec', 'sync', 'reconcileRecentAge']],
  ['CROWDSEC_RECONCILE_RECENT_INTERVAL', ['crowdsec', 'sync', 'reconcileRecentInterval']],
  ['CROWDSEC_RECONCILE_ACTIVE_INTERVAL', ['crowdsec', 'sync', 'reconcileActiveInterval']],
  ['CROWDSEC_RECONCILE_OLD_INTERVAL', ['crowdsec', 'sync', 'reconcileOldInterval']],
  ['CROWDSEC_RECONCILE_WINDOWS_PER_REFRESH', ['crowdsec', 'sync', 'reconcileWindowsPerRefresh']],
  ['CROWDSEC_BOOTSTRAP_RETRY_DELAY', ['crowdsec', 'sync', 'bootstrapRetryDelay']],
  ['CROWDSEC_BOOTSTRAP_RETRY_ENABLED', ['crowdsec', 'sync', 'bootstrapRetryEnabled']],
] as const satisfies readonly (readonly [string, ConfigPath])[];

function secretReference(env: NodeJS.ProcessEnv, canonical: string, legacy?: string): UnknownRecord | undefined {
  for (const name of [canonical, legacy].filter((value): value is string => Boolean(value))) {
    if (has(env, name)) return { env: name };
    if (has(env, `${name}_FILE`)) return { file: env[`${name}_FILE`] };
  }
  return undefined;
}

function legacySingleInstance(env: NodeJS.ProcessEnv, config: RuntimeConfig): UnknownRecord {
  let auth: UnknownRecord = { type: 'none' };
  if (config.crowdsecAuth.mode === 'password') {
    auth = {
      type: 'password',
      username: config.crowdsecAuth.user,
      ...(has(env, 'CROWDSEC_PASSWORD_FILE')
        ? { password: { file: env.CROWDSEC_PASSWORD_FILE } }
        : { password: { env: 'CROWDSEC_PASSWORD' } }),
    };
  } else if (config.crowdsecAuth.mode === 'mtls') {
    auth = { type: 'mtls', certFile: config.crowdsecAuth.certPath, keyFile: config.crowdsecAuth.keyPath };
  }
  return {
    id: 'default',
    name: env.CROWDSEC_INSTANCE_NAME?.trim() || 'CrowdSec',
    ...(env.CROWDSEC_INSTANCE_ICON?.trim() ? { icon: env.CROWDSEC_INSTANCE_ICON.trim() } : {}),
    lapi: {
      url: config.crowdsecUrl,
      auth,
      ...(config.crowdsecTlsCaCertPath ? { tls: { caFile: config.crowdsecTlsCaCertPath } } : {}),
    },
    metrics: config.prometheusUrl ? [{
      id: 'default', name: 'CrowdSec', url: config.prometheusUrl, auth: { type: 'none' },
      requestTimeout: duration(config.prometheusRequestTimeoutMs),
    }] : [],
  };
}

function generatedInstances(env: NodeJS.ProcessEnv, config: RuntimeConfig): unknown[] {
  const oldFile = env.CROWDSEC_INSTANCES_CONFIG_FILE?.trim();
  if (!oldFile) return [legacySingleInstance(env, config)];
  try {
    const oldRoot = record(parseYaml(fs.readFileSync(oldFile, 'utf8')), 'instances config');
    if (!Array.isArray(oldRoot.instances)) throw new Error('instances must be an array');
    return oldRoot.instances;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Configuration error: cannot migrate CROWDSEC_INSTANCES_CONFIG_FILE at "${oldFile}": ${message}`);
  }
}

export function generateApplicationConfig(env: NodeJS.ProcessEnv, config: RuntimeConfig): UnknownRecord {
  const document: UnknownRecord = {
    statistics: { ...config.statistics },
    server: { port: config.port, basePath: config.basePath, logLevel: config.logLevel },
    storage: {
      dataDir: config.dbDir,
      cacheDir: config.dbCacheDir ?? config.dbDir,
      geonamesDir: config.geonamesDumpDir,
      ipGeoDir: config.ipGeoDir ?? '',
      walEnabled: config.sqliteWalEnabled,
      incrementalVacuumEnabled: config.sqliteIncrementalVacuumEnabled,
      journalSizeLimit: formatByteSize(config.sqliteJournalSizeLimitBytes),
      queryTimeout: duration(config.dbQueryTimeoutMs),
      analyticsQueryTimeout: duration(config.dbAnalyticsQueryTimeoutMs),
      maintenanceTimeout: duration(config.dbMaintenanceTimeoutMs),
    },
    ui: {
      timeZone: config.timeZone || 'browser', timeFormat: config.timeFormat, dateFormat: config.dateFormat,
      readOnly: config.readOnly, allowlistsSidebarVisible: config.allowlistsSidebarVisible,
      metricsSidebarVisible: config.metricsSidebarVisible, statisticsSidebarVisible: config.statisticsSidebarVisible,
      ipInspectorEnabled: config.ipInspectorEnabled, syncWarningVisible: config.syncWarningVisible,
    },
    auth: {
      enabled: config.dashboardAuth.enabled === null ? 'auto' : config.dashboardAuth.enabled,
      ...(secretReference(env, 'AUTH_SECRET', 'CROWDSEC_AUTH_SECRET') ? { sessionSecret: secretReference(env, 'AUTH_SECRET', 'CROWDSEC_AUTH_SECRET') } : {}),
      ...(secretReference(env, 'AUTH_TOTP_SECRET', 'CROWDSEC_AUTH_TOTP_SECRET') ? { totpSecret: secretReference(env, 'AUTH_TOTP_SECRET', 'CROWDSEC_AUTH_TOTP_SECRET') } : {}),
      ...(secretReference(env, 'AUTH_TOTP_SEED', 'CROWDSEC_AUTH_TOTP_SEED') ? { totpSeed: secretReference(env, 'AUTH_TOTP_SEED', 'CROWDSEC_AUTH_TOTP_SEED') } : {}),
      ...(config.dashboardAuth.passwordLoginEnabled !== null
        ? { passwordLogin: { enabled: config.dashboardAuth.passwordLoginEnabled } }
        : {}),
      oidc: {
        ...(config.dashboardAuth.oidcIssuerUrl ? { issuerUrl: config.dashboardAuth.oidcIssuerUrl } : {}),
        ...(config.dashboardAuth.oidcClientId ? { clientId: config.dashboardAuth.oidcClientId } : {}),
        ...(secretReference(env, 'AUTH_OIDC_CLIENT_SECRET', 'CROWDSEC_AUTH_OIDC_CLIENT_SECRET') ? { clientSecret: secretReference(env, 'AUTH_OIDC_CLIENT_SECRET', 'CROWDSEC_AUTH_OIDC_CLIENT_SECRET') } : {}),
        scope: config.dashboardAuth.oidcScope,
        groupsClaim: config.dashboardAuth.oidcGroupsClaim,
        adminGroups: config.dashboardAuth.oidcAdminGroups,
        operatorGroups: config.dashboardAuth.oidcOperatorGroups,
        readOnlyGroups: config.dashboardAuth.oidcReadOnlyGroups,
        unmatchedRole: config.dashboardAuth.oidcUnmatchedRole,
        ...(config.dashboardAuth.oidcEndSession !== null ? { endSession: config.dashboardAuth.oidcEndSession } : {}),
        autoLogin: config.dashboardAuth.oidcAutoLogin,
        backchannelLogout: config.dashboardAuth.oidcBackchannelLogout,
        autoLinkUsername: config.dashboardAuth.oidcAutoLinkUsername,
      },
    },
    notifications: {
      ...(secretReference(env, 'NOTIFICATION_SECRET_KEY') ? { secretKey: secretReference(env, 'NOTIFICATION_SECRET_KEY') } : {}),
      allowPrivateAddresses: config.notificationAllowPrivateAddresses,
      debugPayloads: config.notificationDebugPayloads,
    },
    audit: {
      enabled: config.auditEnabled,
      ...(config.auditLogFile ? { logFile: config.auditLogFile } : {}),
    },
    updates: { enabled: config.updateCheckEnabled },
    crowdsec: {
      simulationsEnabled: config.simulationsEnabled,
      alertFilters: {
        ...(config.alertFilterMode === 'new' ? {
          includeOrigins: config.alertIncludeOrigins,
          excludeOrigins: config.alertExcludeOrigins,
          includeCapi: config.alertIncludeCapi,
          includeOriginEmpty: config.alertIncludeOriginEmpty,
          excludeOriginEmpty: config.alertExcludeOriginEmpty,
        } : {}),
        ...(config.alertFilterMode === 'legacy'
          || has(env, 'CROWDSEC_ALERT_ORIGINS')
          || has(env, 'CROWDSEC_ALERT_EXTRA_SCENARIOS')
          ? { legacy: { origins: config.legacyAlertOrigins, extraScenarios: config.legacyAlertExtraScenarios } }
          : {}),
      },
      manualDecisions: { scenarios: config.manualDecisionScenarios },
      sync: {
        lookback: config.lookbackPeriod,
        refreshInterval: duration(config.refreshIntervalMs),
        manualRefreshEnabled: config.manualRefreshEnabled,
        idleRefreshInterval: duration(config.idleRefreshIntervalMs),
        idleThreshold: duration(config.idleThresholdMs),
        requestTimeout: duration(config.lapiRequestTimeoutMs),
        bouncerPropagationDelay: duration(config.bouncerPropagationDelayMs),
        deletionQueueMaxAge: duration(config.deletionQueueMaxAgeMs),
        metricsRequestTimeout: duration(config.prometheusRequestTimeoutMs),
        heartbeatInterval: duration(config.heartbeatIntervalMs),
        alertSyncChunk: duration(config.alertSyncChunkMs),
        alertSyncMinChunk: duration(config.alertSyncMinChunkMs),
        reconcileWindow: duration(config.reconcileWindowMs),
        reconcileRecentAge: duration(config.reconcileRecentAgeMs),
        reconcileRecentInterval: duration(config.reconcileRecentIntervalMs),
        reconcileActiveInterval: duration(config.reconcileActiveIntervalMs),
        reconcileOldInterval: duration(config.reconcileOldIntervalMs),
        reconcileWindowsPerRefresh: config.reconcileWindowsPerRefresh,
        bootstrapRetryDelay: duration(config.bootstrapRetryDelayMs),
        bootstrapRetryEnabled: config.bootstrapRetryEnabled,
        fullResyncOnStartup: config.fullResyncOnStartup,
        reconcileDecisionsBeyondLookback: config.reconcileDecisionsBeyondLookback,
      },
    },
    instances: generatedInstances(env, config),
  };
  return document;
}

const CONFIG_SECTION_ENV = [
  ['CONFIG_STATISTICS', ['statistics']],
  ['CONFIG_SERVER', ['server']],
  ['CONFIG_STORAGE', ['storage']],
  ['CONFIG_UI', ['ui']],
  ['CONFIG_AUTH', ['auth']],
  ['CONFIG_NOTIFICATIONS', ['notifications']],
  ['CONFIG_DISCORD', ['discord']],
  ['CONFIG_TELEGRAM', ['telegram']],
  ['CONFIG_CTI', ['cti']],
  ['CONFIG_AUDIT', ['audit']],
  ['CONFIG_UPDATES', ['updates']],
  ['CONFIG_CROWDSEC', ['crowdsec']],
  ['CONFIG_INSTANCES', ['instances']],
] as const;

const CONFIG_VALUE_ENV = [
  ['CONFIG_STATISTICS_ENABLED', ['statistics', 'enabled']],
  ['CONFIG_STATISTICS_RETENTION_DAYS', ['statistics', 'retentionDays']],
  ['CONFIG_STATISTICS_JOB_INTERVAL', ['statistics', 'jobInterval']],
  ['CONFIG_STATISTICS_JOB_TIME_BUDGET', ['statistics', 'jobTimeBudget']],
  ['CONFIG_SERVER_PORT', ['server', 'port']],
  ['CONFIG_SERVER_BASE_PATH', ['server', 'basePath']],
  ['CONFIG_SERVER_HOSTNAME', ['server', 'hostname']],
  ['CONFIG_SERVER_LOG_LEVEL', ['server', 'logLevel']],
  ['CONFIG_STORAGE_DATA_DIR', ['storage', 'dataDir']],
  ['CONFIG_STORAGE_CACHE_DIR', ['storage', 'cacheDir']],
  ['CONFIG_STORAGE_GEONAMES_DIR', ['storage', 'geonamesDir']],
  ['CONFIG_STORAGE_IP_GEO_DIR', ['storage', 'ipGeoDir']],
  ['CONFIG_STORAGE_WAL_ENABLED', ['storage', 'walEnabled']],
  ['CONFIG_STORAGE_INCREMENTAL_VACUUM_ENABLED', ['storage', 'incrementalVacuumEnabled']],
  ['CONFIG_STORAGE_JOURNAL_SIZE_LIMIT', ['storage', 'journalSizeLimit']],
  ['CONFIG_STORAGE_QUERY_TIMEOUT', ['storage', 'queryTimeout']],
  ['CONFIG_STORAGE_ANALYTICS_QUERY_TIMEOUT', ['storage', 'analyticsQueryTimeout']],
  ['CONFIG_STORAGE_MAINTENANCE_TIMEOUT', ['storage', 'maintenanceTimeout']],
  ['CONFIG_UI_TIME_ZONE', ['ui', 'timeZone']],
  ['CONFIG_UI_TIME_FORMAT', ['ui', 'timeFormat']],
  ['CONFIG_UI_DATE_FORMAT', ['ui', 'dateFormat']],
  ['CONFIG_UI_READ_ONLY', ['ui', 'readOnly']],
  ['CONFIG_UI_ALLOWLISTS_SIDEBAR_VISIBLE', ['ui', 'allowlistsSidebarVisible']],
  ['CONFIG_UI_METRICS_SIDEBAR_VISIBLE', ['ui', 'metricsSidebarVisible']],
  ['CONFIG_UI_STATISTICS_SIDEBAR_VISIBLE', ['ui', 'statisticsSidebarVisible']],
  ['CONFIG_UI_IP_INSPECTOR_ENABLED', ['ui', 'ipInspectorEnabled']],
  ['CONFIG_UI_SYNC_WARNING_VISIBLE', ['ui', 'syncWarningVisible']],
  ['CONFIG_AUTH_ENABLED', ['auth', 'enabled']],
  ['CONFIG_AUTH_PASSWORD_LOGIN_ENABLED', ['auth', 'passwordLogin', 'enabled']],
  ['CONFIG_AUTH_OIDC_ISSUER_URL', ['auth', 'oidc', 'issuerUrl']],
  ['CONFIG_AUTH_OIDC_CLIENT_ID', ['auth', 'oidc', 'clientId']],
  ['CONFIG_AUTH_OIDC_SCOPE', ['auth', 'oidc', 'scope']],
  ['CONFIG_AUTH_OIDC_GROUPS_CLAIM', ['auth', 'oidc', 'groupsClaim']],
  ['CONFIG_AUTH_OIDC_ADMIN_GROUPS', ['auth', 'oidc', 'adminGroups']],
  ['CONFIG_AUTH_OIDC_OPERATOR_GROUPS', ['auth', 'oidc', 'operatorGroups']],
  ['CONFIG_AUTH_OIDC_READ_ONLY_GROUPS', ['auth', 'oidc', 'readOnlyGroups']],
  ['CONFIG_AUTH_OIDC_UNMATCHED_ROLE', ['auth', 'oidc', 'unmatchedRole']],
  ['CONFIG_AUTH_OIDC_END_SESSION', ['auth', 'oidc', 'endSession']],
  ['CONFIG_AUTH_OIDC_AUTO_LOGIN', ['auth', 'oidc', 'autoLogin']],
  ['CONFIG_AUTH_OIDC_BACKCHANNEL_LOGOUT', ['auth', 'oidc', 'backchannelLogout']],
  ['CONFIG_AUTH_OIDC_AUTO_LINK_USERNAME', ['auth', 'oidc', 'autoLinkUsername']],
  ['CONFIG_NOTIFICATIONS_ALLOW_PRIVATE_ADDRESSES', ['notifications', 'allowPrivateAddresses']],
  ['CONFIG_NOTIFICATIONS_DEBUG_PAYLOADS', ['notifications', 'debugPayloads']],
  ['CONFIG_TELEGRAM_SERVER_URL', ['telegram', 'serverUrl']],
  ['CONFIG_TELEGRAM_WEB_UI_URL', ['telegram', 'webUiUrl']],
  ['CONFIG_TELEGRAM_ACTIONS_VIEW', ['telegram', 'actions', 'view']],
  ['CONFIG_TELEGRAM_ACTIONS_DELETE_DECISIONS', ['telegram', 'actions', 'deleteDecisions']],
  ['CONFIG_TELEGRAM_ACTIONS_ADD_DECISIONS', ['telegram', 'actions', 'addDecisions']],
  ['CONFIG_TELEGRAM_ACTIONS_DELETE_ALERTS', ['telegram', 'actions', 'deleteAlerts']],
  ['CONFIG_TELEGRAM_LINK_EXPIRY_LOCAL_DAYS', ['telegram', 'linkExpiry', 'localDays']],
  ['CONFIG_TELEGRAM_LINK_EXPIRY_SSO_DAYS', ['telegram', 'linkExpiry', 'ssoDays']],
  ['CONFIG_AUDIT_ENABLED', ['audit', 'enabled']],
  ['CONFIG_AUDIT_LOG_FILE', ['audit', 'logFile']],
  ['CONFIG_UPDATES_ENABLED', ['updates', 'enabled']],
  ['CONFIG_CROWDSEC_SIMULATIONS_ENABLED', ['crowdsec', 'simulationsEnabled']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_INCLUDE_ORIGINS', ['crowdsec', 'alertFilters', 'includeOrigins']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_EXCLUDE_ORIGINS', ['crowdsec', 'alertFilters', 'excludeOrigins']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_INCLUDE_CAPI', ['crowdsec', 'alertFilters', 'includeCapi']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_INCLUDE_ORIGIN_EMPTY', ['crowdsec', 'alertFilters', 'includeOriginEmpty']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_EXCLUDE_ORIGIN_EMPTY', ['crowdsec', 'alertFilters', 'excludeOriginEmpty']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_LEGACY_ORIGINS', ['crowdsec', 'alertFilters', 'legacy', 'origins']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_LEGACY_EXTRA_SCENARIOS', ['crowdsec', 'alertFilters', 'legacy', 'extraScenarios']],
  ['CONFIG_CROWDSEC_MANUAL_DECISIONS_SCENARIOS', ['crowdsec', 'manualDecisions', 'scenarios']],
  ['CONFIG_CROWDSEC_MANUAL_DECISIONS_DEFAULT_DURATION', ['crowdsec', 'manualDecisions', 'defaultDuration']],
  ['CONFIG_CROWDSEC_SYNC_LOOKBACK', ['crowdsec', 'sync', 'lookback']],
  ['CONFIG_CROWDSEC_SYNC_REFRESH_INTERVAL', ['crowdsec', 'sync', 'refreshInterval']],
  ['CONFIG_CROWDSEC_SYNC_MANUAL_REFRESH_ENABLED', ['crowdsec', 'sync', 'manualRefreshEnabled']],
  ['CONFIG_CROWDSEC_SYNC_IDLE_REFRESH_INTERVAL', ['crowdsec', 'sync', 'idleRefreshInterval']],
  ['CONFIG_CROWDSEC_SYNC_IDLE_THRESHOLD', ['crowdsec', 'sync', 'idleThreshold']],
  ['CONFIG_CROWDSEC_SYNC_REQUEST_TIMEOUT', ['crowdsec', 'sync', 'requestTimeout']],
  ['CONFIG_CROWDSEC_SYNC_BOUNCER_PROPAGATION_DELAY', ['crowdsec', 'sync', 'bouncerPropagationDelay']],
  ['CONFIG_CROWDSEC_SYNC_DELETION_QUEUE_MAX_AGE', ['crowdsec', 'sync', 'deletionQueueMaxAge']],
  ['CONFIG_CROWDSEC_SYNC_METRICS_REQUEST_TIMEOUT', ['crowdsec', 'sync', 'metricsRequestTimeout']],
  ['CONFIG_CROWDSEC_SYNC_HEARTBEAT_INTERVAL', ['crowdsec', 'sync', 'heartbeatInterval']],
  ['CONFIG_CROWDSEC_SYNC_ALERT_SYNC_CHUNK', ['crowdsec', 'sync', 'alertSyncChunk']],
  ['CONFIG_CROWDSEC_SYNC_ALERT_SYNC_MIN_CHUNK', ['crowdsec', 'sync', 'alertSyncMinChunk']],
  ['CONFIG_CROWDSEC_SYNC_RECONCILE_WINDOW', ['crowdsec', 'sync', 'reconcileWindow']],
  ['CONFIG_CROWDSEC_SYNC_RECONCILE_RECENT_AGE', ['crowdsec', 'sync', 'reconcileRecentAge']],
  ['CONFIG_CROWDSEC_SYNC_RECONCILE_RECENT_INTERVAL', ['crowdsec', 'sync', 'reconcileRecentInterval']],
  ['CONFIG_CROWDSEC_SYNC_RECONCILE_ACTIVE_INTERVAL', ['crowdsec', 'sync', 'reconcileActiveInterval']],
  ['CONFIG_CROWDSEC_SYNC_RECONCILE_OLD_INTERVAL', ['crowdsec', 'sync', 'reconcileOldInterval']],
  ['CONFIG_CROWDSEC_SYNC_RECONCILE_WINDOWS_PER_REFRESH', ['crowdsec', 'sync', 'reconcileWindowsPerRefresh']],
  ['CONFIG_CROWDSEC_SYNC_BOOTSTRAP_RETRY_DELAY', ['crowdsec', 'sync', 'bootstrapRetryDelay']],
  ['CONFIG_CROWDSEC_SYNC_BOOTSTRAP_RETRY_ENABLED', ['crowdsec', 'sync', 'bootstrapRetryEnabled']],
  ['CONFIG_CROWDSEC_SYNC_FULL_RESYNC_ON_STARTUP', ['crowdsec', 'sync', 'fullResyncOnStartup']],
  ['CONFIG_CROWDSEC_SYNC_RECONCILE_DECISIONS_BEYOND_LOOKBACK', ['crowdsec', 'sync', 'reconcileDecisionsBeyondLookback']],
] as const;

const CONFIG_SECRET_ENV = [
  ['CONFIG_AUTH_SESSION_SECRET', ['auth', 'sessionSecret']],
  ['CONFIG_AUTH_TOTP_SECRET', ['auth', 'totpSecret']],
  ['CONFIG_AUTH_TOTP_SEED', ['auth', 'totpSeed']],
  ['CONFIG_AUTH_OIDC_CLIENT_SECRET', ['auth', 'oidc', 'clientSecret']],
  ['CONFIG_NOTIFICATIONS_SECRET_KEY', ['notifications', 'secretKey']],
  ['CONFIG_DISCORD_BOT_TOKEN', ['discord', 'botToken']],
  ['CONFIG_TELEGRAM_BOT_TOKEN', ['telegram', 'botToken']],
  ['CONFIG_CTI_API_KEY', ['cti', 'apiKey']],
] as const;

const CONFIG_ARRAY_ENV = [
  ['CONFIG_AUTH_OIDC_ADMIN_GROUPS', ['auth', 'oidc', 'adminGroups']],
  ['CONFIG_AUTH_OIDC_OPERATOR_GROUPS', ['auth', 'oidc', 'operatorGroups']],
  ['CONFIG_AUTH_OIDC_READ_ONLY_GROUPS', ['auth', 'oidc', 'readOnlyGroups']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_INCLUDE_ORIGINS', ['crowdsec', 'alertFilters', 'includeOrigins']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_EXCLUDE_ORIGINS', ['crowdsec', 'alertFilters', 'excludeOrigins']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_LEGACY_ORIGINS', ['crowdsec', 'alertFilters', 'legacy', 'origins']],
  ['CONFIG_CROWDSEC_ALERT_FILTERS_LEGACY_EXTRA_SCENARIOS', ['crowdsec', 'alertFilters', 'legacy', 'extraScenarios']],
  ['CONFIG_CROWDSEC_MANUAL_DECISIONS_SCENARIOS', ['crowdsec', 'manualDecisions', 'scenarios']],
] as const;

const CONFIG_INSTANCE_VALUE_SUFFIX = new Map<string, readonly string[]>([
  ['ID', ['id']],
  ['NAME', ['name']],
  ['ICON', ['icon']],
  ['LOCATION', ['location']],
  ['LOCATION_LATITUDE', ['location', 'latitude']],
  ['LOCATION_LONGITUDE', ['location', 'longitude']],
  ['LAPI', ['lapi']],
  ['LAPI_URL', ['lapi', 'url']],
  ['LAPI_AUTH', ['lapi', 'auth']],
  ['LAPI_AUTH_TYPE', ['lapi', 'auth', 'type']],
  ['LAPI_AUTH_USERNAME', ['lapi', 'auth', 'username']],
  ['LAPI_AUTH_CERT_FILE', ['lapi', 'auth', 'certFile']],
  ['LAPI_AUTH_KEY_FILE', ['lapi', 'auth', 'keyFile']],
  ['LAPI_TLS', ['lapi', 'tls']],
  ['LAPI_TLS_CA_FILE', ['lapi', 'tls', 'caFile']],
  ['METRICS', ['metrics']],
  ['MANUAL_DECISIONS', ['manualDecisions']],
  ['MANUAL_DECISIONS_SCENARIOS', ['manualDecisions', 'scenarios']],
  ['SYNC', ['sync']],
  ['SYNC_LOOKBACK', ['sync', 'lookback']],
  ['SYNC_REFRESH_INTERVAL', ['sync', 'refreshInterval']],
  ['SYNC_IDLE_REFRESH_INTERVAL', ['sync', 'idleRefreshInterval']],
  ['SYNC_IDLE_THRESHOLD', ['sync', 'idleThreshold']],
  ['SYNC_REQUEST_TIMEOUT', ['sync', 'requestTimeout']],
  ['SYNC_HEARTBEAT_INTERVAL', ['sync', 'heartbeatInterval']],
  ['SYNC_ALERT_SYNC_CHUNK', ['sync', 'alertSyncChunk']],
  ['SYNC_ALERT_SYNC_MIN_CHUNK', ['sync', 'alertSyncMinChunk']],
  ['SYNC_RECONCILE_WINDOW', ['sync', 'reconcileWindow']],
  ['SYNC_RECONCILE_RECENT_AGE', ['sync', 'reconcileRecentAge']],
  ['SYNC_RECONCILE_RECENT_INTERVAL', ['sync', 'reconcileRecentInterval']],
  ['SYNC_RECONCILE_ACTIVE_INTERVAL', ['sync', 'reconcileActiveInterval']],
  ['SYNC_RECONCILE_OLD_INTERVAL', ['sync', 'reconcileOldInterval']],
  ['SYNC_RECONCILE_WINDOWS_PER_REFRESH', ['sync', 'reconcileWindowsPerRefresh']],
  ['SYNC_BOOTSTRAP_RETRY_DELAY', ['sync', 'bootstrapRetryDelay']],
  ['SYNC_BOOTSTRAP_RETRY_ENABLED', ['sync', 'bootstrapRetryEnabled']],
  ['SYNC_BOUNCER_PROPAGATION_DELAY', ['sync', 'bouncerPropagationDelay']],
]);

const CONFIG_METRICS_VALUE_SUFFIX = new Map<string, readonly string[]>([
  ['ID', ['id']],
  ['NAME', ['name']],
  ['ICON', ['icon']],
  ['URL', ['url']],
  ['REQUEST_TIMEOUT', ['requestTimeout']],
  ['AUTH', ['auth']],
  ['AUTH_TYPE', ['auth', 'type']],
  ['AUTH_USERNAME', ['auth', 'username']],
  ['TLS', ['tls']],
  ['TLS_CA_FILE', ['tls', 'caFile']],
  ['TLS_CERT_FILE', ['tls', 'certFile']],
  ['TLS_KEY_FILE', ['tls', 'keyFile']],
]);

type IndexedConfigOverride = {
  name: string;
  path: ConfigPath;
  secret: 'direct' | 'file' | null;
};

export interface AppliedConfigEnvironmentOverride {
  name: string;
  path: ConfigPath;
  previousValue: unknown;
  value: unknown;
}

function indexedConfigOverrides(env: NodeJS.ProcessEnv): IndexedConfigOverride[] {
  const overrides: IndexedConfigOverride[] = [];
  for (const name of Object.keys(env)) {
    for (const [prefix, path] of CONFIG_ARRAY_ENV) {
      const match = name.match(new RegExp(`^${prefix}_(\\d+)$`));
      if (match) {
        overrides.push({ name, path: [...path, Number(match[1])], secret: null });
        break;
      }
      if (name.startsWith(`${prefix}_`)) {
        throw new Error(`Configuration error: unknown indexed CONFIG_ variable ${name}.`);
      }
    }

    const indexedInstanceMatch = name.match(/^CONFIG_INSTANCES_(\d+)_(.+)$/);
    const defaultInstanceMatch = name.match(/^CONFIG_INSTANCE_(.+)$/);
    if (!indexedInstanceMatch && name.match(/^CONFIG_INSTANCES_(.+)$/)) {
      throw new Error(`Configuration error: unknown indexed CONFIG_ variable ${name}. Use CONFIG_INSTANCE_* for the default instance or CONFIG_INSTANCES_<INDEX>_* for an indexed instance.`);
    }
    if (!indexedInstanceMatch && !defaultInstanceMatch) continue;
    const instanceIndex = indexedInstanceMatch ? Number(indexedInstanceMatch[1]) : 0;
    const suffix = indexedInstanceMatch ? indexedInstanceMatch[2] : defaultInstanceMatch![1];
    const instancePath: ConfigPath = ['instances', instanceIndex];

    if (suffix === 'LAPI_AUTH_PASSWORD' || suffix === 'LAPI_AUTH_PASSWORD_FILE') {
      overrides.push({
        name,
        path: [...instancePath, 'lapi', 'auth', 'password'],
        secret: suffix.endsWith('_FILE') ? 'file' : 'direct',
      });
      continue;
    }

    const indexedMetricsMatch = suffix.match(/^METRICS_(\d+)_(.+)$/);
    const defaultMetricsMatch = suffix.match(/^METRICS_(.+)$/);
    const metricsMatch = indexedMetricsMatch || defaultMetricsMatch;
    if (metricsMatch) {
      const metricsIndex = indexedMetricsMatch ? Number(indexedMetricsMatch[1]) : 0;
      const metricsSuffix = indexedMetricsMatch ? indexedMetricsMatch[2] : defaultMetricsMatch![1];
      const metricsPath: ConfigPath = [...instancePath, 'metrics', metricsIndex];
      if (['AUTH_PASSWORD', 'AUTH_PASSWORD_FILE', 'AUTH_TOKEN', 'AUTH_TOKEN_FILE'].includes(metricsSuffix)) {
        overrides.push({
          name,
          path: [...metricsPath, 'auth', metricsSuffix.startsWith('AUTH_TOKEN') ? 'token' : 'password'],
          secret: metricsSuffix.endsWith('_FILE') ? 'file' : 'direct',
        });
        continue;
      }
      const relativePath = CONFIG_METRICS_VALUE_SUFFIX.get(metricsSuffix);
      if (!relativePath) throw new Error(`Configuration error: unknown indexed CONFIG_ variable ${name}.`);
      overrides.push({ name, path: [...metricsPath, ...relativePath], secret: null });
      continue;
    }

    const relativePath = CONFIG_INSTANCE_VALUE_SUFFIX.get(suffix);
    if (!relativePath) throw new Error(`Configuration error: unknown indexed CONFIG_ variable ${name}.`);
    overrides.push({ name, path: [...instancePath, ...relativePath], secret: null });
  }
  const paths = new Map<string, string>();
  for (const override of overrides) {
    const pathKey = JSON.stringify(override.path);
    const existing = paths.get(pathKey);
    if (existing) {
      throw new Error(`Configuration error: both ${existing} and ${override.name} target the same setting. Set only one.`);
    }
    paths.set(pathKey, override.name);
  }
  return overrides.sort((left, right) => {
    if (left.path.length !== right.path.length) return left.path.length - right.path.length;
    const leftIsAuthType = left.name.endsWith('_AUTH_TYPE');
    const rightIsAuthType = right.name.endsWith('_AUTH_TYPE');
    return Number(rightIsAuthType) - Number(leftIsAuthType);
  });
}

export function hasConfigEnvironmentOverrides(env: NodeJS.ProcessEnv): boolean {
  for (const [name] of [...CONFIG_SECTION_ENV, ...CONFIG_VALUE_ENV]) if (has(env, name)) return true;
  for (const [name] of CONFIG_SECRET_ENV) if (has(env, name) || has(env, `${name}_FILE`)) return true;
  return indexedConfigOverrides(env).length > 0;
}

function parseConfigEnvironmentValue(name: string, value: string | undefined): unknown {
  if (!value) return '';
  try {
    // Client IDs are opaque strings; numeric parsing can lose precision or leading zeros.
    return name === 'CONFIG_AUTH_OIDC_CLIENT_ID'
      ? parseYaml(value, { schema: 'failsafe' })
      : parseYaml(value);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Configuration error: failed to parse ${name} as YAML: ${message}`);
  }
}

function setConfigPath(document: UnknownRecord, keys: ConfigPath, value: unknown): void {
  let current: UnknownRecord | unknown[] = document;
  for (let index = 0; index < keys.length - 1; index += 1) {
    const key = keys[index];
    const nextIsIndex = typeof keys[index + 1] === 'number';
    const existing = Array.isArray(current) ? current[Number(key)] : current[String(key)];
    const valid = nextIsIndex
      ? Array.isArray(existing)
      : Boolean(existing) && typeof existing === 'object' && !Array.isArray(existing);
    if (!valid) {
      const replacement = nextIsIndex ? [] : {};
      if (Array.isArray(current)) current[Number(key)] = replacement;
      else current[String(key)] = replacement;
    }
    current = (Array.isArray(current) ? current[Number(key)] : current[String(key)]) as UnknownRecord | unknown[];
  }
  const lastKey = keys.at(-1)!;
  if (Array.isArray(current)) current[Number(lastKey)] = value;
  else current[String(lastKey)] = value;
}

function getConfigPath(document: UnknownRecord, keys: ConfigPath): unknown {
  let current: unknown = document;
  for (const key of keys) {
    if (!current || typeof current !== 'object') return undefined;
    current = Array.isArray(current)
      ? current[Number(key)]
      : (current as UnknownRecord)[String(key)];
  }
  return current;
}

function missingConfigCollectionEntry(value: unknown): boolean {
  return value === undefined || value === null;
}

function validateIndexedCollectionContinuity(
  overrides: readonly IndexedConfigOverride[],
  getPath: (keys: ConfigPath) => unknown,
): void {
  const instanceIndexes = [...new Set(overrides.flatMap((override) => (
    override.path[0] === 'instances' && typeof override.path[1] === 'number'
      ? [override.path[1]]
      : []
  )))].sort((left, right) => left - right);
  const highestInstanceIndex = instanceIndexes.at(-1);
  if (highestInstanceIndex !== undefined) {
    for (let index = 0; index < highestInstanceIndex; index += 1) {
      if (!missingConfigCollectionEntry(getPath(['instances', index]))) continue;
      const configuredIndex = instanceIndexes.find((candidate) => candidate > index)!;
      const relatedOverrides = overrides.filter((override) => override.path[0] === 'instances'
        && override.path[1] === configuredIndex);
      throw new ConfigurationEnvironmentError(
        `instance index ${index} is missing before configured index ${configuredIndex}. `
          + 'Instance indexes must be zero-based and contiguous. '
          + `Rename CONFIG_INSTANCES_${configuredIndex}_* to CONFIG_INSTANCES_${index}_*, `
          + `or define CONFIG_INSTANCES_${index}_* first.`,
        relatedOverrides.map((override) => override.name),
      );
    }
  }

  const metricsIndexes = new Map<number, Set<number>>();
  for (const override of overrides) {
    if (override.path[0] !== 'instances'
      || typeof override.path[1] !== 'number'
      || override.path[2] !== 'metrics'
      || typeof override.path[3] !== 'number') continue;
    const indexes = metricsIndexes.get(override.path[1]) || new Set<number>();
    indexes.add(override.path[3]);
    metricsIndexes.set(override.path[1], indexes);
  }
  for (const [instanceIndex, configuredIndexes] of metricsIndexes) {
    const sortedIndexes = [...configuredIndexes].sort((left, right) => left - right);
    const highestMetricsIndex = sortedIndexes.at(-1)!;
    for (let index = 0; index < highestMetricsIndex; index += 1) {
      if (!missingConfigCollectionEntry(getPath(['instances', instanceIndex, 'metrics', index]))) continue;
      const configuredIndex = sortedIndexes.find((candidate) => candidate > index)!;
      const relatedOverrides = overrides.filter((override) => override.path[0] === 'instances'
        && override.path[1] === instanceIndex
        && override.path[2] === 'metrics'
        && override.path[3] === configuredIndex);
      const configuredPrefix = relatedOverrides[0]?.name.match(
        new RegExp(`^(CONFIG_(?:INSTANCE|INSTANCES_\\d+)_METRICS_)${configuredIndex}_`),
      )?.[1] || `CONFIG_INSTANCES_${instanceIndex}_METRICS_`;
      throw new ConfigurationEnvironmentError(
        `metrics index ${index} is missing for instance ${instanceIndex} before configured index ${configuredIndex}. `
          + 'Metrics indexes must be zero-based and contiguous. '
          + `Rename ${configuredPrefix}${configuredIndex}_* `
          + `to ${configuredPrefix}${index}_*, or define that index first.`,
        relatedOverrides.map((override) => override.name),
      );
    }
  }

  const scalarArrays = new Map<string, { path: ConfigPath; entries: IndexedConfigOverride[] }>();
  for (const override of overrides) {
    if (override.path[0] === 'instances' || typeof override.path.at(-1) !== 'number') continue;
    const collectionPath = override.path.slice(0, -1);
    const key = JSON.stringify(collectionPath);
    const collection = scalarArrays.get(key) || { path: collectionPath, entries: [] };
    collection.entries.push(override);
    scalarArrays.set(key, collection);
  }
  for (const { path: collectionPath, entries } of scalarArrays.values()) {
    const sortedEntries = entries.sort((left, right) => Number(left.path.at(-1)) - Number(right.path.at(-1)));
    const highestIndex = Number(sortedEntries.at(-1)!.path.at(-1));
    for (let index = 0; index < highestIndex; index += 1) {
      if (!missingConfigCollectionEntry(getPath([...collectionPath, index]))) continue;
      const configuredEntry = sortedEntries.find((entry) => Number(entry.path.at(-1)) > index)!;
      const configuredIndex = Number(configuredEntry.path.at(-1));
      const suggestedName = configuredEntry.name.replace(new RegExp(`_${configuredIndex}$`), `_${index}`);
      const label = collectionPath.map((part) => String(part)).join('.');
      throw new ConfigurationEnvironmentError(
        `index ${index} is missing for ${label} before ${configuredEntry.name}. `
          + 'Indexed CONFIG_ values must be zero-based and contiguous. '
          + `Define index ${index} first, or rename ${configuredEntry.name} to ${suggestedName}.`,
        [configuredEntry.name],
      );
    }
  }
}

function applyIndexedCollectionDefaults(
  overrides: readonly IndexedConfigOverride[],
  setPath: (keys: ConfigPath, value: unknown) => void,
  getPath: (keys: ConfigPath) => unknown,
  forceSetupDefaults: boolean,
): void {
  validateIndexedCollectionContinuity(overrides, getPath);
  const instanceIndexes = [...new Set(overrides.flatMap((override) => (
    override.path[0] === 'instances' && typeof override.path[1] === 'number'
      ? [override.path[1]]
      : []
  )))];

  for (const instanceIndex of instanceIndexes) {
    const instanceOverrides = overrides.filter((override) => override.path[0] === 'instances'
      && override.path[1] === instanceIndex);
    const hasPath = (...relativePath: ConfigPath): boolean => instanceOverrides.some((override) => (
      override.path.length === relativePath.length + 2
      && relativePath.every((part, index) => override.path[index + 2] === part)
    ));
    const idPath: ConfigPath = ['instances', instanceIndex, 'id'];
    if ((!hasPath('id') && forceSetupDefaults) || getPath(idPath) === undefined) {
      setPath(idPath, String(instanceIndex));
    }

    const namePath: ConfigPath = ['instances', instanceIndex, 'name'];
    if ((!hasPath('name') && forceSetupDefaults) || getPath(namePath) === undefined) {
      setPath(namePath, `Instance ${instanceIndex}`);
    }

    const authTypePath: ConfigPath = ['instances', instanceIndex, 'lapi', 'auth', 'type'];
    const hasAuthContainerOverride = hasPath('lapi') || hasPath('lapi', 'auth');
    const hasExplicitAuthType = hasPath('lapi', 'auth', 'type')
      || (hasAuthContainerOverride && getPath(authTypePath) !== undefined);
    const hasPasswordOverride = hasPath('lapi', 'auth', 'username') || hasPath('lapi', 'auth', 'password');
    const hasMtlsOverride = hasPath('lapi', 'auth', 'certFile') || hasPath('lapi', 'auth', 'keyFile');
    if (!hasExplicitAuthType) {
      if (hasPasswordOverride && hasMtlsOverride) {
        throw new Error(`Configuration error: instances[${instanceIndex}].lapi.auth.type cannot be inferred from mixed password and mTLS credentials.`);
      }
      const hasMtlsCredentials = hasMtlsOverride
        || getPath(['instances', instanceIndex, 'lapi', 'auth', 'certFile']) !== undefined
        || getPath(['instances', instanceIndex, 'lapi', 'auth', 'keyFile']) !== undefined;
      const hasPasswordCredentials = hasPasswordOverride
        || getPath(['instances', instanceIndex, 'lapi', 'auth', 'username']) !== undefined
        || getPath(['instances', instanceIndex, 'lapi', 'auth', 'password']) !== undefined;
      if (hasMtlsOverride || hasPasswordOverride || getPath(authTypePath) === undefined) {
        setPath(authTypePath, hasMtlsCredentials ? 'mtls' : hasPasswordCredentials ? 'password' : 'none');
      }
    }
  }

  const metricsIndexes = new Map<number, Set<number>>();
  for (const override of overrides) {
    if (override.path[0] !== 'instances'
      || typeof override.path[1] !== 'number'
      || override.path[2] !== 'metrics'
      || typeof override.path[3] !== 'number') continue;
    const endpoints = metricsIndexes.get(override.path[1]) || new Set<number>();
    endpoints.add(override.path[3]);
    metricsIndexes.set(override.path[1], endpoints);
  }
  for (const [instanceIndex, endpointIndexes] of metricsIndexes) {
    for (const endpointIndex of endpointIndexes) {
      const endpointOverrides = overrides.filter((override) => override.path[0] === 'instances'
        && override.path[1] === instanceIndex
        && override.path[2] === 'metrics'
        && override.path[3] === endpointIndex);
      const hasEndpointPath = (...relativePath: ConfigPath): boolean => endpointOverrides.some((override) => (
        override.path.length === relativePath.length + 4
        && relativePath.every((part, index) => override.path[index + 4] === part)
      ));
      const idPath: ConfigPath = ['instances', instanceIndex, 'metrics', endpointIndex, 'id'];
      const hasExplicitId = hasEndpointPath('id');
      if ((!hasExplicitId && forceSetupDefaults) || getPath(idPath) === undefined) {
        setPath(idPath, String(endpointIndex));
      }

      const namePath: ConfigPath = ['instances', instanceIndex, 'metrics', endpointIndex, 'name'];
      const hasExplicitName = hasEndpointPath('name');
      if ((!hasExplicitName && forceSetupDefaults) || getPath(namePath) === undefined) {
        setPath(namePath, `Metrics ${endpointIndex}`);
      }

      const authTypePath: ConfigPath = ['instances', instanceIndex, 'metrics', endpointIndex, 'auth', 'type'];
      const hasExplicitAuthType = hasEndpointPath('auth', 'type')
        || (hasEndpointPath('auth') && getPath(authTypePath) !== undefined);
      const hasBasicOverride = hasEndpointPath('auth', 'username') || hasEndpointPath('auth', 'password');
      const hasBearerOverride = hasEndpointPath('auth', 'token');
      if (!hasExplicitAuthType) {
        if (hasBasicOverride && hasBearerOverride) {
          throw new Error(`Configuration error: instances[${instanceIndex}].metrics[${endpointIndex}].auth.type cannot be inferred from mixed basic and bearer credentials.`);
        }
        const hasBearerCredentials = hasBearerOverride
          || getPath(['instances', instanceIndex, 'metrics', endpointIndex, 'auth', 'token']) !== undefined;
        const hasBasicCredentials = hasBasicOverride
          || getPath(['instances', instanceIndex, 'metrics', endpointIndex, 'auth', 'username']) !== undefined
          || getPath(['instances', instanceIndex, 'metrics', endpointIndex, 'auth', 'password']) !== undefined;
        if (hasBearerOverride || hasBasicOverride || getPath(authTypePath) === undefined) {
          setPath(authTypePath, hasBearerCredentials ? 'bearer' : hasBasicCredentials ? 'basic' : 'none');
        }
      }
    }
  }
}

function applyConfigEnvironment(
  env: NodeJS.ProcessEnv,
  setPath: (keys: ConfigPath, value: unknown) => void,
  getPath?: (keys: ConfigPath) => unknown,
  appliedOverrides?: AppliedConfigEnvironmentOverride[],
): IndexedConfigOverride[] {
  const applyOverride = (name: string, keys: ConfigPath, value: unknown): void => {
    const previousValue = structuredClone(getPath?.(keys));
    setPath(keys, value);
    appliedOverrides?.push({ name, path: keys, previousValue, value: structuredClone(value) });
  };

  for (const [name, keys] of [...CONFIG_SECTION_ENV, ...CONFIG_VALUE_ENV]) {
    if (has(env, name)) applyOverride(name, keys, parseConfigEnvironmentValue(name, env[name]));
  }
  for (const [name, keys] of CONFIG_SECRET_ENV) {
    const fileName = `${name}_FILE`;
    if (has(env, name) && has(env, fileName)) {
      throw new Error(`Configuration error: both ${name} and ${fileName} are set. Set only one.`);
    }
    if (has(env, name)) applyOverride(name, keys, { env: name });
    if (has(env, fileName)) applyOverride(fileName, keys, { file: env[fileName] });
  }

  const indexedOverrides = indexedConfigOverrides(env);
  const secrets = new Map<string, IndexedConfigOverride>();
  for (const override of indexedOverrides) {
    if (override.secret) {
      const pathKey = JSON.stringify(override.path);
      const existing = secrets.get(pathKey);
      if (existing) {
        throw new Error(`Configuration error: both ${existing.name} and ${override.name} are set. Set only one.`);
      }
      secrets.set(pathKey, override);
      applyOverride(
        override.name,
        override.path,
        override.secret === 'file' ? { file: env[override.name] } : { env: override.name },
      );
    } else {
      const value = parseConfigEnvironmentValue(override.name, env[override.name]);
      if (override.name.endsWith('_AUTH_TYPE')) applyOverride(override.name, override.path.slice(0, -1), { type: value });
      else applyOverride(override.name, override.path, value);
    }
  }
  return indexedOverrides;
}

export function applyConfigSetupEnvironment(
  document: unknown,
  env: NodeJS.ProcessEnv,
  appliedOverrides?: AppliedConfigEnvironmentOverride[],
): UnknownRecord {
  const root = record(document, 'config');
  const setPath = (keys: ConfigPath, value: unknown): void => setConfigPath(root, keys, value);
  const indexedOverrides = applyConfigEnvironment(
    env,
    setPath,
    (keys) => getConfigPath(root, keys),
    appliedOverrides,
  );
  applyIndexedCollectionDefaults(indexedOverrides, setPath, (keys) => getConfigPath(root, keys), true);
  return root;
}

export interface MergedApplicationConfig {
  document: UnknownRecord;
  overrides: AppliedConfigEnvironmentOverride[];
  yaml: string;
}

function useBlockCollectionStyle(node: unknown): void {
  if (isSeq(node)) {
    node.flow = false;
    for (const item of node.items) useBlockCollectionStyle(item);
  } else if (isMap(node)) {
    node.flow = false;
    for (const pair of node.items) useBlockCollectionStyle(pair.value);
  }
}

export function mergeApplicationConfigEnvironment(file: string, env: NodeJS.ProcessEnv): MergedApplicationConfig {
  let yamlDocument;
  try {
    yamlDocument = parseYamlDocument(fs.readFileSync(file, 'utf8'));
    if (yamlDocument.errors.length > 0) throw yamlDocument.errors[0];
    record(yamlDocument.toJS(), 'config');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Configuration error: failed to read CONFIG_FILE at "${file}": ${message}`);
  }

  const setPath = (keys: ConfigPath, value: unknown): void => {
    for (let index = 0; index < keys.length - 1; index += 1) {
      if (typeof keys[index + 1] !== 'number') continue;
      const prefix = keys.slice(0, index + 1);
      const collection = yamlDocument.getIn(prefix, true);
      if (!isSeq(collection)) {
        yamlDocument.setIn(prefix, yamlDocument.createNode([]));
      } else if (collection.flow) {
        // Persisted array changes remain readable instead of growing an
        // existing inline collection into one long line.
        useBlockCollectionStyle(collection);
      }
    }
    yamlDocument.setIn(keys, yamlDocument.createNode(value));
  };
  const appliedOverrides: AppliedConfigEnvironmentOverride[] = [];
  const getPath = (keys: ConfigPath): unknown => getConfigPath(record(yamlDocument.toJS(), 'config'), keys);
  const indexedOverrides = applyConfigEnvironment(env, setPath, getPath, appliedOverrides);
  applyIndexedCollectionDefaults(indexedOverrides, setPath, (keys) => yamlDocument.getIn(keys), false);
  return {
    document: record(yamlDocument.toJS(), 'config'),
    overrides: appliedOverrides,
    yaml: yamlDocument.toString({ lineWidth: 0 }),
  };
}

function sameConfigPath(left: ConfigPath, right: ConfigPath): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

function configPathStartsWith(path: ConfigPath, prefix: ConfigPath): boolean {
  return prefix.length <= path.length && prefix.every((part, index) => part === path[index]);
}

function initialRequiredInstancePaths(document: UnknownRecord): ConfigPath[] {
  const paths: ConfigPath[] = [];
  const instances = Array.isArray(document.instances) ? document.instances : [];
  for (const [instanceIndex, rawInstance] of instances.entries()) {
    const instance = record(rawInstance, `instances[${instanceIndex}]`);
    const instancePath: ConfigPath = ['instances', instanceIndex];

    // Preserve compatibility identities that differ from the YAML parser's
    // inferred index-based values. Inferred IDs and names remain comments.
    if (instance.id !== String(instanceIndex)) paths.push([...instancePath, 'id']);
    if (instance.name !== `Instance ${instanceIndex}`) paths.push([...instancePath, 'name']);
    if (instance.icon !== undefined) paths.push([...instancePath, 'icon']);
    if (instance.location !== undefined) paths.push([...instancePath, 'location']);

    const lapi = record(instance.lapi, `instances[${instanceIndex}].lapi`);
    paths.push([...instancePath, 'lapi', 'url']);
    const lapiAuth = lapi.auth === undefined ? {} : record(lapi.auth, `instances[${instanceIndex}].lapi.auth`);
    for (const key of ['username', 'password', 'certFile', 'keyFile']) {
      if (lapiAuth[key] !== undefined) paths.push([...instancePath, 'lapi', 'auth', key]);
    }
    if (lapi.tls !== undefined) paths.push([...instancePath, 'lapi', 'tls']);

    const metrics = Array.isArray(instance.metrics) ? instance.metrics : [];
    for (const [metricsIndex, rawEndpoint] of metrics.entries()) {
      const endpoint = record(rawEndpoint, `instances[${instanceIndex}].metrics[${metricsIndex}]`);
      const endpointPath: ConfigPath = [...instancePath, 'metrics', metricsIndex];
      if (endpoint.id !== String(metricsIndex)) paths.push([...endpointPath, 'id']);
      if (endpoint.name !== `Metrics ${metricsIndex}`) paths.push([...endpointPath, 'name']);
      if (endpoint.icon !== undefined) paths.push([...endpointPath, 'icon']);
      paths.push([...endpointPath, 'url']);
      const metricsAuth = endpoint.auth === undefined
        ? {}
        : record(endpoint.auth, `instances[${instanceIndex}].metrics[${metricsIndex}].auth`);
      for (const key of ['username', 'password', 'token']) {
        if (metricsAuth[key] !== undefined) paths.push([...endpointPath, 'auth', key]);
      }
      if (endpoint.tls !== undefined) paths.push([...endpointPath, 'tls']);
    }
  }
  return paths;
}

function initialExplicitConfigPaths(env: NodeJS.ProcessEnv, document: UnknownRecord): ConfigPath[] {
  // Unlike the optional application sections, each generated instance needs an
  // active LAPI connection. Optional and inferred instance values stay comments.
  const paths: ConfigPath[] = has(env, 'CROWDSEC_INSTANCES_CONFIG_FILE')
    ? [['instances']]
    : initialRequiredInstancePaths(document);
  for (const [name, path] of LEGACY_GENERATED_CONFIG_PATHS) {
    if (has(env, name)) paths.push(path);
  }
  for (const [name, path] of [...CONFIG_SECTION_ENV, ...CONFIG_VALUE_ENV]) {
    if (has(env, name)) paths.push(path);
  }
  for (const [name, path] of CONFIG_SECRET_ENV) {
    if (has(env, name) || has(env, `${name}_FILE`)) paths.push(path);
  }
  for (const override of indexedConfigOverrides(env)) {
    const arrayPath = CONFIG_ARRAY_ENV.find(([, candidate]) => (
      configPathStartsWith(override.path, candidate)
      && typeof override.path[candidate.length] === 'number'
    ))?.[1];
    paths.push(arrayPath || override.path);
  }
  return paths.filter((path, index) => paths.findIndex((candidate) => sameConfigPath(candidate, path)) === index);
}

function initialConfigReference(document: UnknownRecord): UnknownRecord {
  const server = record(document.server, 'server');
  const auth = record(document.auth, 'auth');
  const oidc = record(auth.oidc, 'auth.oidc');
  const notifications = record(document.notifications, 'notifications');
  const audit = record(document.audit, 'audit');
  const telegram = section(document, 'telegram');
  const telegramActions = section(telegram, 'actions');
  const telegramExpiry = section(telegram, 'linkExpiry');
  const crowdsec = record(document.crowdsec, 'crowdsec');
  const sync = record(crowdsec.sync, 'crowdsec.sync');
  const manualDecisions = crowdsec.manualDecisions === undefined ? {} : record(crowdsec.manualDecisions, 'crowdsec.manualDecisions');
  const filters = crowdsec.alertFilters === undefined ? {} : record(crowdsec.alertFilters, 'crowdsec.alertFilters');
  const instances = (document.instances as unknown[]).map((rawInstance, instanceIndex) => {
    const instance = record(rawInstance, `instances[${instanceIndex}]`);
    const lapi = record(instance.lapi, `instances[${instanceIndex}].lapi`);
    const lapiAuth = lapi.auth === undefined ? {} : record(lapi.auth, `instances[${instanceIndex}].lapi.auth`);
    const lapiTls = lapi.tls === undefined ? {} : record(lapi.tls, `instances[${instanceIndex}].lapi.tls`);
    const instanceSync = instance.sync === undefined ? {} : record(instance.sync, `instances[${instanceIndex}].sync`);
    const instanceManualDecisions = instance.manualDecisions === undefined
      ? {}
      : record(instance.manualDecisions, `instances[${instanceIndex}].manualDecisions`);
    const rawMetrics = Array.isArray(instance.metrics) ? instance.metrics : [];
    const metrics = (rawMetrics.length > 0 ? rawMetrics : [{}]).map((rawEndpoint, metricsIndex) => {
      const endpoint = record(rawEndpoint, `instances[${instanceIndex}].metrics[${metricsIndex}]`);
      const metricsAuth = endpoint.auth === undefined
        ? {}
        : record(endpoint.auth, `instances[${instanceIndex}].metrics[${metricsIndex}].auth`);
      const metricsTls = endpoint.tls === undefined
        ? {}
        : record(endpoint.tls, `instances[${instanceIndex}].metrics[${metricsIndex}].tls`);
      return {
        id: String(metricsIndex),
        name: `Metrics ${metricsIndex}`,
        icon: '📊',
        url: 'http://crowdsec:6060/metrics',
        requestTimeout: sync.metricsRequestTimeout,
        ...endpoint,
        auth: {
          type: 'none',
          username: 'prometheus',
          password: { file: '/run/secrets/metrics_password' },
          token: { file: '/run/secrets/metrics_token' },
          ...metricsAuth,
        },
        tls: {
          caFile: '/certs/metrics-ca.pem',
          certFile: '/certs/metrics-client.pem',
          keyFile: '/certs/metrics-client-key.pem',
          ...metricsTls,
        },
      };
    });
    return {
      id: String(instanceIndex),
      name: `Instance ${instanceIndex}`,
      icon: '🛡️',
      location: { latitude: 52.52, longitude: 13.405 },
      ...instance,
      lapi: {
        url: 'http://crowdsec:8080',
        ...lapi,
        auth: {
          type: 'none',
          username: 'crowdsec-web-ui',
          password: { file: '/run/secrets/crowdsec_password' },
          certFile: '/certs/agent.pem',
          keyFile: '/certs/agent-key.pem',
          ...lapiAuth,
        },
        tls: { caFile: '/certs/ca.pem', ...lapiTls },
      },
      metrics,
      manualDecisions: { scenarios: manualDecisions.scenarios, ...instanceManualDecisions },
      sync: {
        lookback: sync.lookback,
        refreshInterval: sync.refreshInterval,
        idleRefreshInterval: sync.idleRefreshInterval,
        idleThreshold: sync.idleThreshold,
        requestTimeout: sync.requestTimeout,
        heartbeatInterval: sync.heartbeatInterval,
        alertSyncChunk: sync.alertSyncChunk,
        alertSyncMinChunk: sync.alertSyncMinChunk,
        reconcileWindow: sync.reconcileWindow,
        reconcileRecentAge: sync.reconcileRecentAge,
        reconcileRecentInterval: sync.reconcileRecentInterval,
        reconcileActiveInterval: sync.reconcileActiveInterval,
        reconcileOldInterval: sync.reconcileOldInterval,
        reconcileWindowsPerRefresh: sync.reconcileWindowsPerRefresh,
        bootstrapRetryDelay: sync.bootstrapRetryDelay,
        bootstrapRetryEnabled: sync.bootstrapRetryEnabled,
        bouncerPropagationDelay: sync.bouncerPropagationDelay,
        ...instanceSync,
      },
    };
  });

  return {
    ...document,
    server: {
      ...server,
      hostname: server.hostname ?? 'crowdsec.example.com',
    },
    auth: {
      enabled: 'auto',
      sessionSecret: { env: 'AUTH_SECRET' },
      totpSecret: { file: '/run/secrets/auth_totp_secret' },
      totpSeed: { env: 'AUTH_TOTP_SEED' },
      passwordLogin: { enabled: true },
      ...auth,
      oidc: {
        issuerUrl: 'https://idp.example.com/application/o/crowdsec/',
        clientId: 'crowdsec-web-ui',
        clientSecret: { file: '/run/secrets/oidc_client_secret' },
        endSession: false,
        ...oidc,
      },
    },
    notifications: {
      secretKey: { file: '/run/secrets/notification_secret_key' },
      ...notifications,
    },
    // Commented out unless set, so Settings can change it.
    discord: {
      botToken: { file: '/run/secrets/discord_bot_token' },
      ...section(document, 'discord'),
    },
    telegram: {
      botToken: { file: '/run/secrets/telegram_bot_token' },
      serverUrl: TELEGRAM_DEFAULT_SERVER_URL,
      webUiUrl: 'https://crowdsec.example.com',
      ...telegram,
      actions: { view: false, deleteDecisions: false, addDecisions: false, deleteAlerts: false, ...telegramActions },
      linkExpiry: { localDays: TELEGRAM_DEFAULT_EXPIRY_DAYS, ssoDays: TELEGRAM_DEFAULT_EXPIRY_DAYS, ...telegramExpiry },
    },
    cti: {
      apiKey: { file: '/run/secrets/cti_api_key' },
      ...section(document, 'cti'),
    },
    audit: {
      logFile: '/app/data/audit.log',
      ...audit,
    },
    crowdsec: {
      ...crowdsec,
      // Commented out unless set, so Settings can change it.
      manualDecisions: { defaultDuration: DEFAULT_MANUAL_DECISION_DURATION, ...manualDecisions },
      alertFilters: {
        includeOrigins: [],
        excludeOrigins: [],
        includeCapi: false,
        includeOriginEmpty: false,
        excludeOriginEmpty: false,
        ...filters,
      },
      sync,
    },
    instances,
  };
}

function indentYaml(yaml: string, indentation: number): string[] {
  const prefix = ' '.repeat(indentation);
  return yaml.trimEnd().split('\n').map((line) => `${prefix}${line}`);
}

function commentYaml(yaml: string, indentation: number): string[] {
  const prefix = ' '.repeat(indentation);
  return yaml.trimEnd().split('\n').map((line) => `${prefix}#${line ? ` ${line}` : ''}`);
}

function stringifyConfigEntry(key: string, value: unknown): string {
  return stringifyYaml({ [key]: value }, { lineWidth: 0 });
}

function renderInitialConfigMap(
  reference: UnknownRecord,
  actual: UnknownRecord,
  path: ConfigPath,
  indentation: number,
  explicitPaths: readonly ConfigPath[],
  inheritedExplicit = false,
): { lines: string[]; active: boolean } {
  const lines: string[] = [];
  let active = false;
  for (const [key, childReference] of Object.entries(reference)) {
    const childPath: ConfigPath = [...path, key];
    const hasActual = Object.prototype.hasOwnProperty.call(actual, key);
    const childActual = actual[key];
    const explicitlyActive = hasActual && (inheritedExplicit
      || explicitPaths.some((explicitPath) => configPathStartsWith(childPath, explicitPath)));
    const hasExplicitDescendant = explicitPaths.some((explicitPath) => configPathStartsWith(explicitPath, childPath));

    if (explicitlyActive) {
      if (Array.isArray(childActual) && childActual.length > 0) {
        const rendered = renderInitialConfigArray(
          childReference as unknown[], childActual, childPath, indentation + 2, explicitPaths, true,
        );
        lines.push(`${' '.repeat(indentation)}${key}:`, ...rendered.lines);
      } else if (childActual && typeof childActual === 'object' && !Array.isArray(childActual)
        && Object.keys(childActual as UnknownRecord).length > 0) {
        const rendered = renderInitialConfigMap(
          childReference as UnknownRecord,
          childActual as UnknownRecord,
          childPath,
          indentation + 2,
          explicitPaths,
          true,
        );
        lines.push(`${' '.repeat(indentation)}${key}:`, ...rendered.lines);
      } else {
        lines.push(...indentYaml(stringifyConfigEntry(key, childActual), indentation));
      }
      active = true;
      continue;
    }

    if (hasExplicitDescendant && childReference && typeof childReference === 'object') {
      const rendered = Array.isArray(childReference)
        ? renderInitialConfigArray(
          childReference,
          Array.isArray(childActual) ? childActual : [],
          childPath,
          indentation + 2,
          explicitPaths,
        )
        : renderInitialConfigMap(
          childReference as UnknownRecord,
          childActual && typeof childActual === 'object' && !Array.isArray(childActual)
            ? childActual as UnknownRecord
            : {},
          childPath,
          indentation + 2,
          explicitPaths,
        );
      if (rendered.active) {
        lines.push(`${' '.repeat(indentation)}${key}:`, ...rendered.lines);
        active = true;
        continue;
      }
    }

    lines.push(...commentYaml(stringifyConfigEntry(key, childReference), indentation));
  }
  return { lines, active };
}

function renderInitialConfigArray(
  reference: unknown[],
  actual: unknown[],
  path: ConfigPath,
  indentation: number,
  explicitPaths: readonly ConfigPath[],
  inheritedExplicit = false,
): { lines: string[]; active: boolean } {
  const lines: string[] = [];
  let active = false;
  const length = Math.max(reference.length, actual.length);
  for (let index = 0; index < length; index += 1) {
    const childReference = reference[index] ?? actual[index];
    const childActual = actual[index];
    const childPath: ConfigPath = [...path, index];
    const explicitlyActive = index < actual.length && (inheritedExplicit
      || explicitPaths.some((explicitPath) => configPathStartsWith(childPath, explicitPath)));
    const hasExplicitDescendant = explicitPaths.some((explicitPath) => configPathStartsWith(explicitPath, childPath));

    if (explicitlyActive) {
      if (childActual && typeof childActual === 'object' && !Array.isArray(childActual)) {
        const rendered = renderInitialConfigMap(
          childReference as UnknownRecord,
          childActual as UnknownRecord,
          childPath,
          indentation + 2,
          explicitPaths,
          true,
        );
        lines.push(`${' '.repeat(indentation)}-`, ...rendered.lines);
      } else {
        lines.push(...indentYaml(stringifyYaml([childActual], { lineWidth: 0 }), indentation));
      }
      active = true;
      continue;
    }

    if (hasExplicitDescendant && childReference && typeof childReference === 'object' && !Array.isArray(childReference)) {
      const rendered = renderInitialConfigMap(
        childReference as UnknownRecord,
        childActual && typeof childActual === 'object' && !Array.isArray(childActual)
          ? childActual as UnknownRecord
          : {},
        childPath,
        indentation + 2,
        explicitPaths,
      );
      if (rendered.active) {
        lines.push(`${' '.repeat(indentation)}-`, ...rendered.lines);
        active = true;
        continue;
      }
    }

    lines.push(...commentYaml(stringifyYaml([childReference], { lineWidth: 0 }), indentation));
  }
  return { lines, active };
}

function stringifyInitialApplicationConfig(document: UnknownRecord, env: NodeJS.ProcessEnv): string {
  const explicitPaths = initialExplicitConfigPaths(env, document);
  const actual = canonicalizeConfig(document) as UnknownRecord;
  const reference = canonicalizeConfig(initialConfigReference(document)) as UnknownRecord;
  const rendered = renderInitialConfigMap(reference, actual, [], 0, explicitPaths);
  if (!rendered.active) throw new Error('Configuration error: generated configuration has no active settings.');
  const header = INITIAL_CONFIG_HEADER.map((line) => `# ${line}`).join('\n');
  return `${header}\n\n${rendered.lines.join('\n')}\n`;
}

export function saveApplicationConfig(
  file: string,
  document: UnknownRecord,
  initialEnvironment?: NodeJS.ProcessEnv,
): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const yaml = initialEnvironment
      ? stringifyInitialApplicationConfig(document, initialEnvironment)
      : stringifyYaml(document, { lineWidth: 0 });
    fs.writeFileSync(file, yaml, {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
    return true;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    if (code === 'EEXIST') return false;
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Configuration error: failed to save generated configuration at "${file}": ${message}`);
  }
}

export function persistApplicationConfig(file: string, yaml: string): void {
  try {
    fs.writeFileSync(file, yaml, { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Configuration error: failed to persist CONFIG_ overrides at "${file}": ${message}`);
  }
}
