// Synthetic attack patterns and a pre-built long-term archive for the
// `statistics` load-test profile. The same shape generates the cached alerts
// (imported through the normal sync and statistics capture) and the archive
// history before the cache window, so the two join without a visible seam.
import { copyFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StatisticsStore } from '../server/statistics-store';
import type { AlertRecord } from '../shared/contracts';
import { statisticsCutoff } from '../shared/statistics';
import { UNSPECIFIED_SOURCE_ADDRESS_LIST } from '../shared/source';
import { LOAD_TEST_PLACEHOLDER_MACHINE, getLoadTestPlaceholderAlert, isLoadTestPlaceholderAlert } from './load-test-shape';

const DAY_MS = 86_400_000;
export const STATISTICS_DATABASE_FILE = 'statistics.db';

/** A challenge submission that AppSec bot detection rejected, or accepted but flagged. */
type BotDetectionOutcome = 'rejected' | 'flagged';

/**
 * Scenario mix with relative weights. `bans: false` scenarios never receive a
 * decision: AppSec virtual patches block in-band, bot detection alerts on
 * challenge submissions, and the custom scenario is deliberately not covered
 * by a profile (a remediation gap). HTTP scenarios request some of their `paths`.
 */
const SCENARIOS: Array<{ name: string; reason: string; target: string; paths?: string[]; weight: number; bans: boolean; newWithinDays?: number; botDetection?: BotDetectionOutcome }> = [
  { name: 'crowdsecurity/ssh-bf', reason: 'SSH brute force', target: 'ssh', weight: 22, bans: true },
  { name: 'crowdsecurity/http-probing', reason: 'HTTP probing', target: 'reverse-proxy', paths: ['/admin', '/login', '/.env', '/phpmyadmin/', '/server-status', '/backup.zip', '/api/v1/users'], weight: 16, bans: true },
  { name: 'crowdsecurity/iptables-scan-multi_ports', reason: 'Port scan', target: 'firewall', weight: 8, bans: true },
  { name: 'crowdsecurity/http-crawl-non_statics', reason: 'Aggressive crawl', target: 'reverse-proxy', paths: ['/', '/products', '/search', '/sitemap.xml', '/blog/archive'], weight: 7, bans: true },
  { name: 'crowdsecurity/vpatch-env-access', reason: 'AppSec: .env access', target: 'appsec', paths: ['/.env', '/.env.production', '/api/.env'], weight: 8, bans: false },
  { name: 'crowdsecurity/vpatch-git-config', reason: 'AppSec: .git/config access', target: 'appsec', paths: ['/.git/config'], weight: 4, bans: false },
  { name: 'custom/http-admin-probing', reason: 'Admin panel probing (no profile)', target: 'reverse-proxy', paths: ['/admin', '/wp-admin/', '/administrator/index.php'], weight: 5, bans: false },
  { name: 'crowdsecurity/http-cve-probing', reason: 'HTTP CVE probing', target: 'app', paths: ['/cgi-bin/luci', '/vendor/phpunit/phpunit/src/Util/PHP/eval-stdin.php', '/solr/admin/info/system'], weight: 6, bans: true },
  { name: 'crowdsecurity/http-bad-user-agent', reason: 'Bad user agent', target: 'reverse-proxy', paths: ['/', '/robots.txt', '/login'], weight: 6, bans: true },
  { name: 'crowdsecurity/nginx-req-limit-exceeded', reason: 'HTTP rate limit exceeded', target: 'reverse-proxy', paths: ['/api/v1/search', '/login'], weight: 6, bans: true },
  { name: 'crowdsecurity/mysql-bf', reason: 'MySQL brute force', target: 'database', weight: 4, bans: true },
  { name: 'crowdsecurity/postfix-spam', reason: 'Postfix spam attempt', target: 'mail', weight: 4, bans: true },
  // New attack types that only appear in the last days.
  { name: 'crowdsecurity/http-generic-bf', reason: 'HTTP login brute force', target: 'app', paths: ['/login', '/wp-login.php'], weight: 10, bans: true, newWithinDays: 5 },
  { name: 'crowdsecurity/vpatch-CVE-2025-29927', reason: 'AppSec: Next.js middleware bypass', target: 'appsec', paths: ['/dashboard', '/admin'], weight: 6, bans: false, newWithinDays: 5 },
  // AppSec bot detection, enabled two weeks ago: rejected and flagged submissions raise
  // alerts without a decision, and the too-many scenarios ban repeat offenders.
  { name: 'crowdsecurity/rejected-browser-submission', reason: 'AppSec bot detection: rejected challenge', target: 'appsec', paths: ['/crowdsec-internal/challenge/submit'], weight: 5, bans: false, newWithinDays: 14, botDetection: 'rejected' },
  { name: 'crowdsecurity/suspicious-browser-submission', reason: 'AppSec bot detection: flagged challenge', target: 'appsec', paths: ['/crowdsec-internal/challenge/submit'], weight: 2, bans: false, newWithinDays: 14, botDetection: 'flagged' },
  { name: 'crowdsecurity/appsec-bot-challenge-too-many-submissions', reason: 'Too many challenge submissions', target: 'appsec', weight: 2, bans: true, newWithinDays: 14 },
  { name: 'crowdsecurity/appsec-bot-challenge-too-many-requests', reason: 'Challenge served but never submitted', target: 'appsec', weight: 2, bans: true, newWithinDays: 14 },
];

// Signals of the hub's bot-challenge scoring and detection configs, with their weights.
const BOT_SIGNALS: ReadonlyArray<readonly [string, number]> = [['cdp', 100], ['webdriver', 100], ['playwright', 100], ['bot_user_agent', 100]];
const HEADLESS_SIGNALS: ReadonlyArray<readonly [string, number]> = [['headless_screen_resolution', 50], ['missing_chrome_object', 50]];
const MINOR_BOT_SIGNALS: ReadonlyArray<readonly [string, number]> = [['utc_timezone', 15], ['accept_language', 15], ['timezone_country', 5]];
// Experimental signals score 0 under their config's category; warn-experimental flags them.
const EXPERIMENTAL_SIGNALS = ['detect-experimental-fonts:os_font_missing_windows', 'detect-experimental-engine:chrome_without_webusb', 'detect-experimental-form-factor:no_pointer_desktop'] as const;
const BOT_PLATFORMS: ReadonlyArray<readonly [string, string]> = [
  ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'],
  ['Linux', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0.0.0 Safari/537.36'],
  ['macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'],
];

const MACHINES = ['edge-gateway-01', 'edge-gateway-02', 'proxy-01', 'proxy-02', 'appsec-01', 'mail-01', 'database-01', 'dev-bastion'] as const;
/** Stops reporting this many days before the seed, like a stopped agent. */
const QUIET_MACHINE = 'dev-bastion';
const QUIET_DAYS = 12;
/** Receives a growing share of attacks in the last week. */
const SPIKE_MACHINE = 'proxy-02';
const SPIKE_DAYS = 7;

const OTHER_NETWORKS: ReadonlyArray<readonly [string, number]> = [
  ['DigitalOcean LLC', 14061], ['OVH SAS', 16276], ['Amazon.com, Inc.', 16509], ['Microsoft Corporation', 8075],
  ['Akamai Technologies', 20940], ['Comcast Cable', 7922], ['Telecom Italia', 3269], ['NTT Communications', 2914],
  ['Chinanet', 4134], ['Contabo GmbH', 51167],
];
const COUNTRIES = ['US', 'DE', 'NL', 'FR', 'GB', 'BR', 'IN', 'JP', 'SG', 'AU'] as const;

export interface StatisticsAlertShape {
  scenario: string;
  reason: string;
  target: string;
  /** Requested paths of an HTTP alert. */
  paths?: string[];
  machine: string;
  ip: string;
  country: string;
  asName: string;
  asNumber: number;
  simulated: boolean;
  /** Whether CrowdSec would issue a decision for this alert. */
  bans: boolean;
  botDetection?: BotDetectionOutcome;
  decisionType: 'ban' | 'captcha';
  eventsCount: number;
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

function weighted<T extends { weight: number }>(items: T[], value: number): T {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  let remaining = value * total;
  for (const item of items) {
    remaining -= item.weight;
    if (remaining < 0) return item;
  }
  return items[items.length - 1];
}

/** One to three neighbouring paths, the first ones most often. */
function requestedPaths(paths: string[], index: number, seed: number): string[] {
  const first = Math.floor(fraction(index, seed, 151) ** 2 * paths.length);
  return paths.slice(first, first + 1 + Math.floor(fraction(index, seed, 157) * 3));
}

function ipv4(value: number): string {
  const first = [45, 62, 77, 91, 103, 185, 193, 212][value % 8];
  return `${first}.${1 + ((value >>> 8) % 254)}.${1 + ((value >>> 16) % 254)}.${1 + ((value >>> 24) % 254)}`;
}

/**
 * Sources mix four populations: a cloud provider with many IPs in a few /24s
 * (an AS worth blocking), a skewed pool of repeat attackers (recurring and
 * returning IPs, wide scanners), one-off addresses (high cardinality) and IPv6
 * hosts in a few /64s.
 */
function source(index: number, seed: number): Pick<StatisticsAlertShape, 'ip' | 'country' | 'asName' | 'asNumber'> {
  const population = fraction(index, seed, 101);
  if (population < 0.35) {
    const range = hash32(index, seed + 7) % 60;
    const host = 1 + (hash32(index, seed + 11) % 40);
    return { ip: `34.${64 + (range % 40)}.${1 + ((range * 37) % 250)}.${host}`, country: 'US', asName: 'Google LLC', asNumber: 15169 };
  }
  const network = (value: number) => OTHER_NETWORKS[value % OTHER_NETWORKS.length];
  const country = (value: number) => COUNTRIES[value % COUNTRIES.length];
  if (population < 0.65) {
    // Cubic skew: a few attackers produce most of the pool's alerts.
    const attacker = Math.floor(15_000 * fraction(index, seed, 103) ** 3);
    const value = hash32(attacker, seed + 13);
    const [asName, asNumber] = network(value);
    return { ip: ipv4(value), country: country(value >>> 4), asName, asNumber };
  }
  if (population < 0.95) {
    const value = hash32(index, seed + 17);
    const [asName, asNumber] = network(value);
    return { ip: ipv4(value ^ 0x5bd1e995), country: country(value >>> 4), asName, asNumber };
  }
  const range = hash32(index, seed + 19) % 20;
  const host = 1 + (hash32(index, seed + 23) % 30);
  return { ip: `2a01:4f8:${(0x1000 + range).toString(16)}:${((range * 13) % 0xffff).toString(16)}::${host.toString(16)}`, country: 'DE', asName: 'Hetzner Online GmbH', asNumber: 24940 };
}

/** Whether CrowdSec issues a decision for alerts of this statistics-profile scenario. */
export function statisticsScenarioBans(scenario: string | undefined): boolean {
  return SCENARIOS.find((item) => item.name === scenario)?.bans ?? true;
}

/**
 * Deterministic alert attributes for alert `index` created at `atMs`. Instances
 * share `sourceSeed`, so their attacker pools overlap like real attackers that
 * reach several sites.
 */
export function statisticsAlertShape(index: number, atMs: number, nowMs: number, seed: number, sourceSeed = seed): StatisticsAlertShape {
  const daysAgo = (nowMs - atMs) / DAY_MS;
  const scenario = weighted(SCENARIOS.filter((item) => item.newWithinDays === undefined || daysAgo < item.newWithinDays), fraction(index, seed, 107));
  let machine: string = MACHINES[hash32(index, seed + 29) % MACHINES.length];
  if (machine === QUIET_MACHINE && daysAgo < QUIET_DAYS) machine = 'edge-gateway-01';
  if (daysAgo < SPIKE_DAYS && fraction(index, seed, 109) < 0.3) machine = SPIKE_MACHINE;
  return {
    scenario: scenario.name,
    reason: scenario.reason,
    target: scenario.target,
    ...(scenario.paths ? { paths: requestedPaths(scenario.paths, index, seed) } : {}),
    machine,
    ...source(index, sourceSeed),
    simulated: fraction(index, seed, 113) < 0.05,
    bans: scenario.bans,
    ...(scenario.botDetection ? { botDetection: scenario.botDetection } : {}),
    decisionType: fraction(index, seed, 127) < 0.05 ? 'captcha' : 'ban',
    // A bot-detection alert carries the one submission it was raised for.
    eventsCount: scenario.botDetection ? 1 : 1 + Math.floor(fraction(index, seed, 131) * 60),
  };
}

/**
 * The alert fields CrowdSec builds for a rejected or flagged challenge
 * submission (pkg/appsec/challenge_alert.go): kind, message, the event meta and
 * the crowdsecurity/appsec-bot-detection alert context. Undefined for other alerts.
 */
export function statisticsBotDetectionAlert(shape: StatisticsAlertShape, index: number, createdAt: string, seed: number): Pick<AlertRecord, 'kind' | 'message' | 'events' | 'meta'> | undefined {
  if (!shape.botDetection) return undefined;
  const value = hash32(index, seed + 31);
  const [platform, userAgent] = BOT_PLATFORMS[value % BOT_PLATFORMS.length];
  const fsid = `${value.toString(16).padStart(8, '0')}${hash32(index, seed + 37).toString(16).padStart(8, '0')}`;
  const minor = MINOR_BOT_SIGNALS[(value >>> 8) % MINOR_BOT_SIGNALS.length];
  const rejected = shape.botDetection === 'rejected';
  // A rejected submission scored at least the balanced threshold of 75; a flagged one stayed below it.
  const signals = rejected
    ? [BOT_SIGNALS[(value >>> 4) % BOT_SIGNALS.length], ...((value >>> 16) % 2 === 0 ? [HEADLESS_SIGNALS[(value >>> 20) % HEADLESS_SIGNALS.length]] : []), minor]
    : [minor];
  const score = signals.reduce((sum, [, weight]) => sum + weight, 0);
  const detail = signals.map(([name, weight]) => `${name}=${weight}`).join(',');
  const flagReason = rejected ? '' : `${detail},${EXPERIMENTAL_SIGNALS[(value >>> 12) % EXPERIMENTAL_SIGNALS.length]}=0`;
  const failReason = rejected ? `request score ${score}` : '';
  const challengeEvent = rejected ? 'rejected' : 'solved';
  const fingerprintBot = String(rejected);
  const eventMeta: Record<string, string> = {
    bot_signals: fingerprintBot === 'true' ? signals[0][0] : '',
    challenge_event: challengeEvent,
    challenge_fail_reason: failReason,
    challenge_flag_reason: flagReason,
    fingerprint_bot: fingerprintBot,
    fsid,
    http_user_agent: userAgent,
    log_type: 'appsec-challenge',
    method: 'POST',
    os: platform,
    request_score: String(score),
    request_score_reasons: detail,
    request_uuid: `loadtest-challenge-${index}`,
    service: 'appsec',
    source_ip: shape.ip,
    target_host: 'www.example.com',
    target_uri: '/crowdsec-internal/challenge/submit',
  };
  const context: Record<string, string> = {
    bot_detected: fingerprintBot,
    challenge_event: challengeEvent,
    fail_reason: failReason,
    fingerprint_id: fsid,
    operating_system: platform,
    request_score: String(score),
    score_reasons: detail,
    user_agent: userAgent,
  };
  // CrowdSec drops empty meta and stores each context value as a JSON list.
  return {
    kind: 'bot-detection',
    message: rejected
      ? `WAF bot-detection: ${shape.ip} rejected by ${shape.scenario} (${failReason})`
      : `WAF bot-detection: ${shape.ip} flagged by ${shape.scenario} (${flagReason})`,
    events: [{ timestamp: createdAt, meta: Object.entries(eventMeta).filter(([, item]) => item).map(([key, item]) => ({ key, value: item })) }],
    meta: Object.entries(context).filter(([, item]) => item).map(([key, item]) => ({ key, value: JSON.stringify([item]) })),
  };
}

export function removeStatisticsDatabase(dbDir: string): void {
  for (const suffix of ['', '-shm', '-wal', '-journal']) rmSync(path.join(dbDir, `${STATISTICS_DATABASE_FILE}${suffix}`), { force: true });
}

/**
 * Builds the archive for history older than the cache window through the real
 * consolidation code, then records it as covered. Coverage overlaps the start
 * of the cache window by one day, so the first collection job joins both spans.
 */
export function seedStatisticsArchive(options: {
  dbDir: string; instanceId: string; seed: number; sourceSeed?: number; nowMs: number;
  historyDays: number; cacheStartMs: number; dailyAlerts: number; retentionDays: number;
  /** Fraction of archived alerts posted by a blocklist importer with a placeholder source. */
  placeholderAlertRatio?: number;
  log: (message: string) => void;
}): { alerts: number; decisions: number; placeholderAlerts: number } {
  const { dbDir, instanceId, seed, sourceSeed = seed, nowMs, historyDays, cacheStartMs, dailyAlerts, retentionDays, placeholderAlertRatio = 0, log } = options;
  const store = new StatisticsStore(path.join(dbDir, STATISTICS_DATABASE_FILE));
  const nowIso = new Date(nowMs).toISOString();
  const cutoff = statisticsCutoff(retentionDays, nowMs);
  const historyStartMs = Math.max(Date.parse(`${cutoff}T00:00:00.000Z`), nowMs - historyDays * DAY_MS);
  const context = { cutoff, epoch: 'loadtest-archive', enabled: false, caughtUp: false, coverageFrom: {}, instances: [instanceId], now: nowIso };
  let rows: Array<{ seq: number; identity: string; day: string; payload: string }> = [];
  let sequence = 0;
  let alerts = 0;
  let decisions = 0;
  let placeholderAlerts = 0;
  const flush = () => { if (rows.length) store.consolidate(rows, context); rows = []; };
  try {
    const totalDays = Math.max(0, Math.ceil((cacheStartMs - historyStartMs) / DAY_MS));
    for (let dayIndex = 0; dayIndex < totalDays; dayIndex += 1) {
      const dayStartMs = historyStartMs + dayIndex * DAY_MS;
      const dayEndMs = Math.min(cacheStartMs, dayStartMs + DAY_MS);
      const weekday = new Date(dayStartMs).getUTCDay();
      // Day-to-day noise plus slightly busier weekends.
      const count = Math.round(dailyAlerts * (dayEndMs - dayStartMs) / DAY_MS * (0.8 + 0.4 * fraction(dayIndex, seed, 137)) * (weekday === 0 || weekday === 6 ? 1.1 : 1));
      for (let item = 0; item < count; item += 1) {
        // Archive indexes stay clear of the cached alert indexes.
        const index = 50_000_000 + alerts;
        const atMs = dayStartMs + Math.floor(fraction(index, seed, 139) * (dayEndMs - dayStartMs));
        const at = new Date(atMs).toISOString();
        if (isLoadTestPlaceholderAlert(index, seed, placeholderAlertRatio)) {
          // Capture records the alert's source on its decisions too, so every
          // row of an importer batch carries the placeholder.
          const placeholder = getLoadTestPlaceholderAlert(index, seed);
          const identity = ['loadtest-archive', instanceId, index];
          rows.push({ seq: ++sequence, identity: JSON.stringify(identity), day: at.slice(0, 10), payload: JSON.stringify([1, 'a', at, instanceId, placeholder.address,
            '', null, '', placeholder.machine, placeholder.machine, placeholder.scenario, 0, 0, '']) });
          const batch = 1 + Math.floor(fraction(index, seed, 149) * 5);
          for (let decision = 0; decision < batch; decision += 1) {
            rows.push({ seq: ++sequence, identity: JSON.stringify(['loadtest-archive-decision', instanceId, index, decision]), day: at.slice(0, 10), payload: JSON.stringify([1, 'd', at, instanceId,
              placeholder.address, '', null, '', placeholder.machine, placeholder.machine, placeholder.scenario, 0,
              at, 0, 'ban', placeholder.origin, identity, '']) });
          }
          alerts += 1;
          placeholderAlerts += 1;
          decisions += batch;
          if (rows.length >= 20_000) flush();
          continue;
        }
        const shape = statisticsAlertShape(index, atMs, nowMs, seed, sourceSeed);
        const identity = ['loadtest-archive', instanceId, index];
        rows.push({ seq: ++sequence, identity: JSON.stringify(identity), day: at.slice(0, 10), payload: JSON.stringify([1, 'a', at, instanceId, shape.ip,
          shape.country, shape.asNumber, shape.asName, shape.machine, shape.machine, shape.scenario, shape.simulated ? 1 : 0, shape.eventsCount, shape.target, null, shape.paths ?? []]) });
        alerts += 1;
        if (shape.bans) {
          rows.push({ seq: ++sequence, identity: JSON.stringify(['loadtest-archive-decision', instanceId, index]), day: at.slice(0, 10), payload: JSON.stringify([1, 'd', at, instanceId,
            shape.ip, shape.country, shape.asNumber, shape.asName, shape.machine, shape.machine, shape.scenario, shape.simulated ? 1 : 0,
            at, shape.simulated ? 1 : 0, shape.decisionType, 'crowdsec', identity, shape.target]) });
          decisions += 1;
        }
        if (rows.length >= 20_000) flush();
      }
      if (dayIndex % 30 === 29 || dayIndex === totalDays - 1) log(`statistics archive: ${dayIndex + 1}/${totalDays} days, ${alerts.toLocaleString('en-US')} alerts`);
    }
    flush();
    if (alerts > 0) {
      store.db.prepare('INSERT OR REPLACE INTO coverage(epoch, instance, start, through) VALUES (?, ?, ?, ?)')
        .run('loadtest-archive', instanceId, new Date(historyStartMs).toISOString(), new Date(Math.min(nowMs, cacheStartMs + DAY_MS)).toISOString());
    }
  } finally {
    store.close();
  }
  return { alerts, decisions, placeholderAlerts };
}

/**
 * Stores the archived placeholder cells of blocklist importers under 0.0.0.0,
 * like versions before the placeholder migration did, and clears its marker so
 * the next StatisticsStore open migrates them.
 */
export function simulateLegacyPlaceholderArchive(dbDir: string): { cells: number; hours: number } {
  const store = new StatisticsStore(path.join(dbDir, STATISTICS_DATABASE_FILE));
  try {
    return store.db.transaction(() => {
      const legacy = (table: string) => store.db.prepare(`UPDATE ${table} SET ip = '0.0.0.0' WHERE ip = '' AND machine LIKE ?`)
        .run(`%${LOAD_TEST_PLACEHOLDER_MACHINE}%`).changes;
      const result = { cells: legacy('cells'), hours: legacy('hours') };
      store.db.prepare("DELETE FROM metadata WHERE key = 'placeholderSources'").run();
      return result;
    })();
  } finally {
    store.close();
  }
}

/** Times the one-time placeholder migration on a copy of the archive. */
export function measureLegacyPlaceholderMigration(dbDir: string): { elapsedMs: number; remaining: number } {
  const source = path.join(dbDir, STATISTICS_DATABASE_FILE);
  const copy = path.join(dbDir, 'statistics-migration-check.db');
  const removeCopy = () => { for (const suffix of ['', '-shm', '-wal', '-journal']) rmSync(`${copy}${suffix}`, { force: true }); };
  removeCopy();
  copyFileSync(source, copy);
  if (existsSync(`${source}-wal`)) copyFileSync(`${source}-wal`, `${copy}-wal`);
  try {
    const startedAt = performance.now();
    const store = new StatisticsStore(copy);
    const elapsedMs = Math.round(performance.now() - startedAt);
    try {
      const placeholders = UNSPECIFIED_SOURCE_ADDRESS_LIST.map(() => '?').join(', ');
      const count = (table: string) => (store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ip IN (${placeholders})`)
        .get(...UNSPECIFIED_SOURCE_ADDRESS_LIST) as { n: number }).n;
      return { elapsedMs, remaining: count('cells') + count('hours') };
    } finally {
      store.close();
    }
  } finally {
    removeCopy();
  }
}
