import { serve } from '@hono/node-server';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import path from 'node:path';
import { DEFAULT_MANUAL_DECISION_SCENARIO, type AlertDecision, type AlertRecord } from '../shared/contracts';
import { createApp } from '../server/app';
import { startHeapTrimmer } from '../server/heap-trimmer';
import { CrowdsecDatabase } from '../server/database';
import { attachCacheUpdateWebSocket } from '../server/cache-update-websocket';
import { HEALTHCHECK_PORT_FILE_ENV, writeHealthPortFile } from '../server/container-health';
import { installTimestampedConsole, setLogLevel } from '../server/logging';
import { parseGoDuration } from '../server/utils/duration';
import {
  ensureLoadTestUser,
  LOAD_TEST_PASSWORD,
  LOAD_TEST_USERNAME,
} from './load-test-auth';
import { createLoadTestRuntimeConfig, LOAD_TEST_MULTI_INSTANCE_IDS } from './load-test-config';
import {
  DEFAULT_LOAD_TEST_BLOCKLIST_DECISIONS,
  getLoadTestBatchCreatedAtEnd,
  getLoadTestHeadSyncEnd,
  getLoadTestPlaceholderAlert,
  getLoadTestRefreshDecisionCount,
  getLoadTestSourceAlertIdForDecisionLayout,
  isLoadTestListOrigin,
  isLoadTestPlaceholderAlert,
  isLoadTestPlaceholderScenario,
  LOAD_TEST_ALERT_SOURCE_IP_BASE,
  LOAD_TEST_PLACEHOLDER_ORIGIN,
  normalizeLoadTestBlocklistDecisionCounts,
  withoutLoadTestListAlertAddress,
} from './load-test-shape';
import {
  buildLoadTestAllowlists,
  createLoadTestAllowlistMatcher,
  withoutExpiredLoadTestAllowlistItems,
} from './load-test-allowlists';
import { buildLoadTestFleetMetrics } from './load-test-metrics';
import { statisticsAlertShape, statisticsBotDetectionAlert, statisticsScenarioBans } from './load-test-statistics';

const LOADTEST_SOURCE_TABLE = 'loadtest_alert_source';
installTimestampedConsole();
const dbDir = process.env.LOADTEST_DB_DIR || path.join(process.env.TMPDIR || '/tmp', 'crowdsec-web-ui-load-test');
const port = Number(process.env.LOADTEST_BACKEND_PORT || 3000);
const eventLoopDelay = monitorEventLoopDelay({ resolution: 10 });
eventLoopDelay.enable();
const eventLoopDelayReporter = setInterval(() => {
  const maxDelayMs = eventLoopDelay.max / 1_000_000;
  if (maxDelayMs >= 100) {
    console.warn(`[loadtest event-loop] blocked for up to ${maxDelayMs.toFixed(0)}ms during the last second`);
  }
  eventLoopDelay.reset();
}, 1_000);
const initialAlertCount = parseIntegerEnv('LOADTEST_ALERTS', 300_000);
const initialDecisionCount = parseIntegerEnv('LOADTEST_DECISIONS', 300_000);
const initialBlocklistDecisionCounts = normalizeLoadTestBlocklistDecisionCounts(
  initialAlertCount,
  initialDecisionCount,
  parseIntegerListEnv('LOADTEST_BLOCKLIST_SIZES')
    ?? [parseIntegerEnv('LOADTEST_BLOCKLIST_DECISIONS', DEFAULT_LOAD_TEST_BLOCKLIST_DECISIONS)],
);
const initialEmptyAlertCount = parseIntegerEnv('LOADTEST_EMPTY_ALERTS', 0);
const refreshAlertCount = parseIntegerEnv('LOADTEST_REFRESH_ALERTS', 100);
const alertSourceIps = parseIntegerEnv('LOADTEST_ALERT_SOURCE_IPS', 0);
const refreshDecisionCount = parseIntegerEnv('LOADTEST_REFRESH_DECISIONS', 100);
const refreshDecisionMinPerAlert = parseIntegerEnv('LOADTEST_REFRESH_DECISIONS_MIN_PER_ALERT', 0);
const refreshDecisionMaxPerAlert = parseIntegerEnv('LOADTEST_REFRESH_DECISIONS_MAX_PER_ALERT', 0);
if (refreshDecisionMaxPerAlert > 0 && refreshDecisionMaxPerAlert < refreshDecisionMinPerAlert) {
  throw new Error('LOADTEST_REFRESH_DECISIONS_MAX_PER_ALERT must be greater than or equal to LOADTEST_REFRESH_DECISIONS_MIN_PER_ALERT.');
}
const useVariableRefreshDecisions = refreshDecisionMaxPerAlert > 0;
const refreshDecisionOrigins = parseOriginListEnv('LOADTEST_REFRESH_DECISION_ORIGINS');
const loadTestSeed = parseIntegerEnv('LOADTEST_SEED', 1337);
const allowlistSizes = parseIntegerListEnv('LOADTEST_ALLOWLIST_SIZES') ?? [];
const activeDecisionRatio = parseRatioEnv('LOADTEST_ACTIVE_DECISION_RATIO', 0.7);
const simulationRatio = parseRatioEnv('LOADTEST_SIMULATION_RATIO', 0.1);
const placeholderAlertRatio = parseRatioEnv('LOADTEST_PLACEHOLDER_ALERT_RATIO', 0);
const metricsFleetBouncers = parseIntegerEnv('LOADTEST_METRICS_BOUNCERS', 0);
const metricsFleetMachines = parseIntegerEnv('LOADTEST_METRICS_MACHINES', 0);
const metricsFleetEnabled = metricsFleetBouncers > 0 || metricsFleetMachines > 0;
const statisticsProfile = process.env.LOADTEST_STATISTICS === 'true';
/** Simulated LAPI response time for alert lists, like a LAPI reached over the network. */
const lapiAlertLatencyMs = parseIntegerEnv('LOADTEST_LAPI_LATENCY_MS', 0);
/** Statistics profiles: CrowdSec issues no decision for in-band AppSec blocks or unprofiled scenarios. */
const receivesDecisions = (alert: AlertRecord) => !statisticsProfile || statisticsScenarioBans(alert.scenario);

const config = createLoadTestRuntimeConfig(process.env, dbDir, {
  CONFIG_SERVER_PORT: String(port),
  VITE_VERSION: process.env.VITE_VERSION || 'loadtest',
  VITE_BRANCH: process.env.VITE_BRANCH || 'loadtest',
  VITE_COMMIT_HASH: process.env.VITE_COMMIT_HASH || 'loadtest',
});
setLogLevel(config.logLevel);
const database = new CrowdsecDatabase({
  dataDir: dbDir,
  walEnabled: config.sqliteWalEnabled,
  incrementalVacuumEnabled: config.sqliteIncrementalVacuumEnabled,
  journalSizeLimitBytes: config.sqliteJournalSizeLimitBytes,
});
const multiInstanceProfile = process.env.LOADTEST_MULTI_INSTANCE === 'true';
if (multiInstanceProfile) {
  const common = config.instances[0];
  config.instances = [
    {
      ...common,
      id: 'primary',
      name: 'Primary',
      icon: '🟦',
      lapiUrl: 'http://loadtest-primary.invalid:8080',
      prometheus: [
        { id: 'lapi', name: 'Primary LAPI', url: 'http://loadtest-primary.invalid:6060/metrics', auth: { type: 'none' }, tls: {} },
        { id: 'engine', name: 'Primary Engine', url: 'http://loadtest-primary.invalid:6061/metrics', auth: { type: 'none' }, tls: {} },
      ],
    },
    {
      ...common,
      id: 'secondary',
      name: 'Secondary',
      icon: '🟩',
      lapiUrl: 'http://loadtest-secondary.invalid:8080',
      prometheus: [
        { id: 'lapi', name: 'Secondary LAPI', url: 'http://loadtest-secondary.invalid:6060/metrics', auth: { type: 'none' }, tls: {} },
      ],
    },
    {
      ...common,
      id: 'edge',
      name: 'Edge',
      icon: '🟧',
      lapiUrl: 'http://loadtest-edge.invalid:8080',
      prometheus: [],
    },
  ];
}
if (!multiInstanceProfile && metricsFleetEnabled) {
  config.instances[0].prometheus = [
    { id: 'central', name: 'Central LAPI', url: 'http://loadtest-central.invalid:6060/metrics', auth: { type: 'none' }, tls: {} },
  ];
}
const authEnabled = config.dashboardAuth.enabled ?? !database.isAuthMigrationDefaultDisabled();
await ensureLoadTestUser(database, authEnabled);

ensureLoadTestSourceTable(database);

const dynamicAlerts = new Map<string, AlertRecord>();
const loadTestStartedAt = Date.now();
const loadTestAllowlists = createLoadTestAllowlistSources();

// This is a raw Prometheus scrape reconstructed from a representative
// /api/metrics/crowdsec response. Keep the fixture complete so every metrics
// card is populated when the multi-instance loadtest is used.
const loadTestPrometheusMetrics = `
# HELP cs_info Information about CrowdSec
cs_info{version="v1.7.8-63227459"} 1
process_start_time_seconds 1787773549.790
cs_active_decisions{reason="ssh-bf",origin="crowdsecurity",action="ban"} 22760
cs_alerts{reason="ssh-bf"} 1664
cs_lapi_bouncer_requests_total{bouncer="firewall",route="/v1/decisions/stream",method="GET"} 9176
cs_lapi_bouncer_requests_total{bouncer="traefik",route="/v1/decisions",method="GET"} 734
cs_lapi_bouncer_requests_total{bouncer="traefik",route="/v1/decisions/stream",method="HEAD"} 329
cs_lapi_decisions_ok_total{bouncer="traefik"} 9
cs_lapi_decisions_ko_total{bouncer="traefik"} 725
cs_lapi_machine_requests_total{machine="crowdsec-web-ui",route="/v1/alerts",method="GET"} 5782
cs_lapi_machine_requests_total{machine="crowdsec-web-ui",route="/v1/heartbeat",method="GET"} 3113
cs_lapi_machine_requests_total{machine="crowdsec-web-ui",route="/v1/alerts/:alert_id",method="DELETE"} 2
cs_lapi_machine_requests_total{machine="crowdsec-web-ui",route="/v1/alerts/:alert_id",method="GET"} 2
cs_lapi_machine_requests_total{machine="crowdsec-web-ui",route="/v1/alerts",method="POST"} 1
cs_lapi_machine_requests_total{machine="localhost",route="/v1/allowlists",method="GET"} 1530
cs_lapi_machine_requests_total{machine="localhost",route="/v1/heartbeat",method="GET"} 1529
cs_lapi_machine_requests_total{machine="localhost",route="/v1/alerts",method="POST"} 142
cs_lapi_route_requests_total{route="/v1/decisions/stream",method="GET"} 9176
cs_lapi_route_requests_total{route="/v1/watchers/login",method="POST"} 9040
cs_lapi_route_requests_total{route="/v1/alerts",method="GET"} 5790
cs_lapi_route_requests_total{route="/v1/heartbeat",method="GET"} 4666
cs_lapi_route_requests_total{route="/v1/usage-metrics",method="POST"} 3418
cs_lapi_route_requests_total{route="/v1/allowlists",method="GET"} 1530
cs_lapi_route_requests_total{route="/v1/decisions",method="GET"} 734
cs_lapi_route_requests_total{route="/v1/decisions/stream",method="HEAD"} 329
cs_lapi_route_requests_total{route="/v1/alerts",method="POST"} 143
cs_lapi_route_requests_total{route="/v1/alerts/:alert_id",method="DELETE"} 2
cs_lapi_route_requests_total{route="/v1/alerts/:alert_id",method="GET"} 2
cs_lapi_request_duration_seconds_count{endpoint="/v1/decisions/stream",method="GET"} 9176
cs_lapi_request_duration_seconds_sum{endpoint="/v1/decisions/stream",method="GET"} 121.308714354
cs_lapi_request_duration_seconds_count{endpoint="/v1/watchers/login",method="POST"} 9040
cs_lapi_request_duration_seconds_sum{endpoint="/v1/watchers/login",method="POST"} 582.58310527000106
cs_lapi_request_duration_seconds_count{endpoint="/v1/alerts",method="GET"} 5790
cs_lapi_request_duration_seconds_sum{endpoint="/v1/alerts",method="GET"} 42.308836045999996
cs_lapi_request_duration_seconds_count{endpoint="/v1/heartbeat",method="GET"} 4666
cs_lapi_request_duration_seconds_sum{endpoint="/v1/heartbeat",method="GET"} 8.7932330399999863
cs_lapi_request_duration_seconds_count{endpoint="/v1/usage-metrics",method="POST"} 3418
cs_lapi_request_duration_seconds_sum{endpoint="/v1/usage-metrics",method="POST"} 10.615660191000003
cs_lapi_request_duration_seconds_count{endpoint="/v1/allowlists",method="GET"} 1530
cs_lapi_request_duration_seconds_sum{endpoint="/v1/allowlists",method="GET"} 1.2220103250000007
cs_lapi_request_duration_seconds_count{endpoint="/v1/decisions",method="GET"} 734
cs_lapi_request_duration_seconds_sum{endpoint="/v1/decisions",method="GET"} 83.701690631000005
cs_lapi_request_duration_seconds_count{endpoint="/v1/decisions/stream",method="HEAD"} 329
cs_lapi_request_duration_seconds_sum{endpoint="/v1/decisions/stream",method="HEAD"} 0.34036777500000009
cs_lapi_request_duration_seconds_count{endpoint="/v1/alerts",method="POST"} 143
cs_lapi_request_duration_seconds_sum{endpoint="/v1/alerts",method="POST"} 1.7635086800000006
cs_lapi_request_duration_seconds_count{endpoint="/v1/alerts/:alert_id",method="DELETE"} 2
cs_lapi_request_duration_seconds_sum{endpoint="/v1/alerts/:alert_id",method="DELETE"} 0.068242130999999998
cs_lapi_request_duration_seconds_count{endpoint="/v1/alerts/:alert_id",method="GET"} 2
cs_lapi_request_duration_seconds_sum{endpoint="/v1/alerts/:alert_id",method="GET"} 0.0056899819999999997
cs_appsec_reqs_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/"} 6074
cs_appsec_block_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/"} 217
cs_appsec_challenge_requested_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/"} 1843
cs_appsec_challenge_submitted_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/"} 1490
cs_appsec_challenge_accepted_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/",kind="solved",reason=""} 1402
cs_appsec_challenge_rejected_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/",kind="submission",reason="request score 115"} 61
cs_appsec_challenge_rejected_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/",kind="submission",reason="request score 80"} 19
cs_appsec_challenge_rejected_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/",kind="protocol",reason="pow"} 8
cs_appsec_challenge_rejected_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/",kind="cookie",reason="epoch"} 23
cs_appsec_challenge_exempt_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/",reason="static"} 3912
cs_appsec_challenge_exempt_total{source="172.18.0.1",appsec_engine="0.0.0.0:7422/",reason="googlebot"} 144
cs_journalctlsource_hits_total{source="journalctl-_TRANSPORT=kernel"} 30095
cs_parser_hits_total{source="journalctl-_TRANSPORT=kernel",type="journalctl"} 30095
cs_parser_hits_ok_total{source="journalctl-_TRANSPORT=kernel",type="journalctl",acquis_type="syslog"} 8507
cs_parser_hits_ko_total{source="journalctl-_TRANSPORT=kernel",type="journalctl",acquis_type="syslog"} 21588
cs_filesource_hits_total{source="/var/log/traefik/access.log"} 6261
cs_parser_hits_total{source="/var/log/traefik/access.log",type="file"} 6261
cs_parser_hits_ok_total{source="/var/log/traefik/access.log",type="file",acquis_type="traefik"} 6261
cs_parser_hits_ko_total{source="/var/log/traefik/access.log",type="file",acquis_type="traefik"} 0
cs_parser_hits_total{source="appsec",type="appsec"} 4707
cs_parser_hits_ok_total{source="appsec",type="appsec",acquis_type="appsec"} 4707
cs_parser_hits_ko_total{source="appsec",type="appsec",acquis_type="appsec"} 0
cs_filesource_hits_total{source="/var/log/postfix.log"} 605
cs_parser_hits_total{source="/var/log/postfix.log",type="file"} 605
cs_parser_hits_ok_total{source="/var/log/postfix.log",type="file",acquis_type="syslog"} 135
cs_parser_hits_ko_total{source="/var/log/postfix.log",type="file",acquis_type="syslog"} 470
cs_journalctlsource_hits_total{source="journalctl-_SYSTEMD_UNIT=ssh.service"} 12
cs_parser_hits_total{source="journalctl-_SYSTEMD_UNIT=ssh.service",type="journalctl"} 12
cs_parser_hits_ok_total{source="journalctl-_SYSTEMD_UNIT=ssh.service",type="journalctl",acquis_type="syslog"} 2
cs_parser_hits_ko_total{source="journalctl-_SYSTEMD_UNIT=ssh.service",type="journalctl",acquis_type="syslog"} 10
cs_bucket_poured_total{name="crowdsecurity/iptables-scan-multi_ports",source="journalctl-_TRANSPORT=kernel",type="journalctl"} 16
cs_bucket_poured_total{name="crowdsecurity/http-crawl-non_statics",source="/var/log/traefik/access.log",type="file"} 3863
cs_bucket_poured_total{name="crowdsecurity/http-probing",source="/var/log/traefik/access.log",type="file"} 1329
cs_bucket_poured_total{name="crowdsecurity/http-sensitive-files",source="/var/log/traefik/access.log",type="file"} 300
cs_bucket_poured_total{name="crowdsecurity/http-wordpress-scan",source="/var/log/traefik/access.log",type="file"} 152
cs_bucket_poured_total{name="crowdsecurity/http-admin-interface-probing",source="/var/log/traefik/access.log",type="file"} 85
cs_bucket_poured_total{name="crowdsecurity/http-backdoors-attempts",source="/var/log/traefik/access.log",type="file"} 65
cs_bucket_poured_total{name="crowdsecurity/http-bad-user-agent",source="/var/log/traefik/access.log",type="file"} 13
cs_bucket_poured_total{name="crowdsecurity/http-path-traversal-probing",source="/var/log/traefik/access.log",type="file"} 12
cs_bucket_poured_total{name="loadtest/low-volume-traefik",source="/var/log/traefik/access.log",type="file"} 1
cs_bucket_poured_total{name="crowdsecurity/appsec-vpatch",source="appsec",type="appsec"} 56
cs_bucket_poured_total{name="crowdsecurity/postfix-spam",source="/var/log/postfix.log",type="file"} 132
cs_bucket_poured_total{name="crowdsecurity/postfix-relay-denied",source="/var/log/postfix.log",type="file"} 39
cs_bucket_poured_total{name="loadtest/low-volume-ssh",source="journalctl-_SYSTEMD_UNIT=ssh.service",type="journalctl"} 9
cs_node_wl_hits_total{name="crowdsecurity/public-dns-allowlist",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="public DNS server",stage="s02-enrich",acquis_type="syslog"} 19612
cs_node_wl_hits_ok_total{name="crowdsecurity/public-dns-allowlist",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="public DNS server",stage="s02-enrich",acquis_type="syslog"} 0
cs_node_wl_hits_total{name="crowdsecurity/whitelists",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="private ipv4/ipv6 ip/ranges",stage="s02-enrich",acquis_type="syslog"} 19612
cs_node_wl_hits_ok_total{name="crowdsecurity/whitelists",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="private ipv4/ipv6 ip/ranges",stage="s02-enrich",acquis_type="syslog"} 3117
cs_node_wl_hits_total{name="crowdsecurity/cdn-whitelist",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="CDN provider",stage="s02-enrich",acquis_type="syslog"} 322
cs_node_wl_hits_ok_total{name="crowdsecurity/cdn-whitelist",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="CDN provider",stage="s02-enrich",acquis_type="syslog"} 0
cs_node_wl_hits_total{name="crowdsecurity/google-special-crawlers-whitelist",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="Google special crawlers ip range",stage="s02-enrich",acquis_type="syslog"} 322
cs_node_wl_hits_ok_total{name="crowdsecurity/google-special-crawlers-whitelist",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="Google special crawlers ip range",stage="s02-enrich",acquis_type="syslog"} 0
cs_node_wl_hits_total{name="crowdsecurity/seo-bots-whitelist",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="good bots (search engine crawlers)",stage="s02-enrich",acquis_type="syslog"} 322
cs_node_wl_hits_ok_total{name="crowdsecurity/seo-bots-whitelist",source="journalctl-_TRANSPORT=kernel",type="journalctl",reason="good bots (search engine crawlers)",stage="s02-enrich",acquis_type="syslog"} 0
cs_node_hits_total{name="child-crowdsecurity/syslog-logs",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s00-raw",acquis_type="syslog"} 30095
cs_node_hits_ok_total{name="child-crowdsecurity/syslog-logs",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s00-raw",acquis_type="syslog"} 30095
cs_node_hits_ko_total{name="child-crowdsecurity/syslog-logs",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s00-raw",acquis_type="syslog"} 0
cs_node_hits_total{name="crowdsecurity/syslog-logs",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s00-raw",acquis_type="syslog"} 30095
cs_node_hits_ok_total{name="crowdsecurity/syslog-logs",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s00-raw",acquis_type="syslog"} 30095
cs_node_hits_ko_total{name="crowdsecurity/syslog-logs",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s00-raw",acquis_type="syslog"} 0
cs_node_hits_total{name="child-crowdsecurity/http-logs",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 18783
cs_node_hits_ok_total{name="child-crowdsecurity/http-logs",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 13412
cs_node_hits_ko_total{name="child-crowdsecurity/http-logs",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 5371
cs_node_hits_total{name="child-child-crowdsecurity/traefik-logs",source="/var/log/traefik/access.log",type="file",stage="s01-parse",acquis_type="traefik"} 12522
cs_node_hits_ok_total{name="child-child-crowdsecurity/traefik-logs",source="/var/log/traefik/access.log",type="file",stage="s01-parse",acquis_type="traefik"} 6261
cs_node_hits_ko_total{name="child-child-crowdsecurity/traefik-logs",source="/var/log/traefik/access.log",type="file",stage="s01-parse",acquis_type="traefik"} 6261
cs_node_hits_total{name="child-crowdsecurity/traefik-logs",source="/var/log/traefik/access.log",type="file",stage="s01-parse",acquis_type="traefik"} 12522
cs_node_hits_ok_total{name="child-crowdsecurity/traefik-logs",source="/var/log/traefik/access.log",type="file",stage="s01-parse",acquis_type="traefik"} 6261
cs_node_hits_ko_total{name="child-crowdsecurity/traefik-logs",source="/var/log/traefik/access.log",type="file",stage="s01-parse",acquis_type="traefik"} 6261
cs_node_hits_total{name="crowdsecurity/dateparse-enrich",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s02-enrich",acquis_type="syslog"} 8507
cs_node_hits_ok_total{name="crowdsecurity/dateparse-enrich",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s02-enrich",acquis_type="syslog"} 8507
cs_node_hits_ko_total{name="crowdsecurity/dateparse-enrich",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s02-enrich",acquis_type="syslog"} 0
cs_node_hits_total{name="crowdsecurity/iptables-logs",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s01-parse",acquis_type="syslog"} 8507
cs_node_hits_ok_total{name="crowdsecurity/iptables-logs",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s01-parse",acquis_type="syslog"} 8507
cs_node_hits_ko_total{name="crowdsecurity/iptables-logs",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s01-parse",acquis_type="syslog"} 0
cs_node_hits_total{name="crowdsecurity/public-dns-allowlist",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s02-enrich",acquis_type="syslog"} 8507
cs_node_hits_ok_total{name="crowdsecurity/public-dns-allowlist",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s02-enrich",acquis_type="syslog"} 8507
cs_node_hits_ko_total{name="crowdsecurity/public-dns-allowlist",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s02-enrich",acquis_type="syslog"} 0
cs_node_hits_total{name="crowdsecurity/whitelists",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s02-enrich",acquis_type="syslog"} 8507
cs_node_hits_ok_total{name="crowdsecurity/whitelists",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s02-enrich",acquis_type="syslog"} 8507
cs_node_hits_ko_total{name="crowdsecurity/whitelists",source="journalctl-_TRANSPORT=kernel",type="journalctl",stage="s02-enrich",acquis_type="syslog"} 0
cs_node_hits_total{name="crowdsecurity/dateparse-enrich",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 6261
cs_node_hits_ok_total{name="crowdsecurity/dateparse-enrich",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 6261
cs_node_hits_ko_total{name="crowdsecurity/dateparse-enrich",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 0
cs_node_hits_total{name="crowdsecurity/geoip-enrich",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 6261
cs_node_hits_ok_total{name="crowdsecurity/geoip-enrich",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 6261
cs_node_hits_ko_total{name="crowdsecurity/geoip-enrich",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 0
cs_node_hits_total{name="crowdsecurity/http-logs",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 6261
cs_node_hits_ok_total{name="crowdsecurity/http-logs",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 6261
cs_node_hits_ko_total{name="crowdsecurity/http-logs",source="/var/log/traefik/access.log",type="file",stage="s02-enrich",acquis_type="traefik"} 0
cs_parsing_time_seconds_count{source="journalctl-_TRANSPORT=kernel",type="journalctl"} 30095
cs_parsing_time_seconds_sum{source="journalctl-_TRANSPORT=kernel",type="journalctl"} 10.372560402000003
cs_parsing_time_seconds_count{source="/var/log/traefik/access.log",type="file"} 6261
cs_parsing_time_seconds_sum{source="/var/log/traefik/access.log",type="file"} 9.2090642240000058
cs_parsing_time_seconds_count{source="appsec",type="appsec"} 4707
cs_parsing_time_seconds_sum{source="appsec",type="appsec"} 1.4326255349999977
cs_parsing_time_seconds_count{source="/var/log/postfix.log",type="file"} 605
cs_parsing_time_seconds_sum{source="/var/log/postfix.log",type="file"} 0.51925000399999977
cs_parsing_time_seconds_count{source="journalctl-_SYSTEMD_UNIT=ssh.service",type="journalctl"} 12
cs_parsing_time_seconds_sum{source="journalctl-_SYSTEMD_UNIT=ssh.service",type="journalctl"} 0.12569829200000002
cs_buckets{name="crowdsecurity/http-crawl-non_statics"} 1
cs_bucket_instantiation_total{name="crowdsecurity/http-crawl-non_statics"} 404
cs_bucket_overflowed_total{name="crowdsecurity/http-crawl-non_statics"} 12
cs_bucket_underflowed_total{name="crowdsecurity/http-crawl-non_statics"} 391
cs_bucket_canceled_total{name="crowdsecurity/http-crawl-non_statics"} 0
cs_bucket_poured_total{name="crowdsecurity/http-crawl-non_statics",source="/var/log/traefik/access.log",type="file"} 3863
cs_buckets{name="crowdsecurity/http-probing"} 1
cs_bucket_instantiation_total{name="crowdsecurity/http-probing"} 225
cs_bucket_overflowed_total{name="crowdsecurity/http-probing"} 88
cs_bucket_underflowed_total{name="crowdsecurity/http-probing"} 136
cs_bucket_canceled_total{name="crowdsecurity/http-probing"} 0
cs_bucket_poured_total{name="crowdsecurity/http-probing",source="/var/log/traefik/access.log",type="file"} 1329
cs_buckets{name="crowdsecurity/http-sensitive-files"} 0
cs_bucket_instantiation_total{name="crowdsecurity/http-sensitive-files"} 79
cs_bucket_overflowed_total{name="crowdsecurity/http-sensitive-files"} 49
cs_bucket_underflowed_total{name="crowdsecurity/http-sensitive-files"} 30
cs_bucket_canceled_total{name="crowdsecurity/http-sensitive-files"} 0
cs_bucket_poured_total{name="crowdsecurity/http-sensitive-files",source="/var/log/traefik/access.log",type="file"} 300
cs_buckets{name="crowdsecurity/http-wordpress-scan"} 1
cs_bucket_instantiation_total{name="crowdsecurity/http-wordpress-scan"} 68
cs_bucket_overflowed_total{name="crowdsecurity/http-wordpress-scan"} 15
cs_bucket_underflowed_total{name="crowdsecurity/http-wordpress-scan"} 52
cs_bucket_canceled_total{name="crowdsecurity/http-wordpress-scan"} 0
cs_bucket_poured_total{name="crowdsecurity/http-wordpress-scan",source="/var/log/traefik/access.log",type="file"} 152
cs_buckets{name="crowdsecurity/postfix-spam"} 0
cs_bucket_instantiation_total{name="crowdsecurity/postfix-spam"} 49
cs_bucket_overflowed_total{name="crowdsecurity/postfix-spam"} 8
cs_bucket_underflowed_total{name="crowdsecurity/postfix-spam"} 41
cs_bucket_canceled_total{name="crowdsecurity/postfix-spam"} 0
cs_bucket_poured_total{name="crowdsecurity/postfix-spam",source="/var/log/postfix.log",type="file"} 132
cs_buckets{name="crowdsecurity/http-admin-interface-probing"} 1
cs_bucket_instantiation_total{name="crowdsecurity/http-admin-interface-probing"} 53
cs_bucket_overflowed_total{name="crowdsecurity/http-admin-interface-probing"} 12
cs_bucket_underflowed_total{name="crowdsecurity/http-admin-interface-probing"} 40
cs_bucket_canceled_total{name="crowdsecurity/http-admin-interface-probing"} 0
cs_bucket_poured_total{name="crowdsecurity/http-admin-interface-probing",source="/var/log/traefik/access.log",type="file"} 85
cs_buckets{name="crowdsecurity/http-backdoors-attempts"} 0
cs_bucket_instantiation_total{name="crowdsecurity/http-backdoors-attempts"} 54
cs_bucket_overflowed_total{name="crowdsecurity/http-backdoors-attempts"} 7
cs_bucket_underflowed_total{name="crowdsecurity/http-backdoors-attempts"} 47
cs_bucket_canceled_total{name="crowdsecurity/http-backdoors-attempts"} 0
cs_bucket_poured_total{name="crowdsecurity/http-backdoors-attempts",source="/var/log/traefik/access.log",type="file"} 65
cs_buckets{name="crowdsecurity/appsec-vpatch"} 1
cs_bucket_instantiation_total{name="crowdsecurity/appsec-vpatch"} 48
cs_bucket_overflowed_total{name="crowdsecurity/appsec-vpatch"} 7
cs_bucket_underflowed_total{name="crowdsecurity/appsec-vpatch"} 40
cs_bucket_canceled_total{name="crowdsecurity/appsec-vpatch"} 0
cs_bucket_poured_total{name="crowdsecurity/appsec-vpatch",source="appsec",type="appsec"} 56
cs_buckets{name="crowdsecurity/postfix-relay-denied"} 0
cs_bucket_instantiation_total{name="crowdsecurity/postfix-relay-denied"} 27
cs_bucket_overflowed_total{name="crowdsecurity/postfix-relay-denied"} 12
cs_bucket_underflowed_total{name="crowdsecurity/postfix-relay-denied"} 15
cs_bucket_canceled_total{name="crowdsecurity/postfix-relay-denied"} 0
cs_bucket_poured_total{name="crowdsecurity/postfix-relay-denied",source="/var/log/postfix.log",type="file"} 39
cs_buckets{name="crowdsecurity/iptables-scan-multi_ports"} 0
cs_bucket_instantiation_total{name="crowdsecurity/iptables-scan-multi_ports"} 16
cs_bucket_overflowed_total{name="crowdsecurity/iptables-scan-multi_ports"} 0
cs_bucket_underflowed_total{name="crowdsecurity/iptables-scan-multi_ports"} 16
cs_bucket_canceled_total{name="crowdsecurity/iptables-scan-multi_ports"} 0
cs_bucket_poured_total{name="crowdsecurity/iptables-scan-multi_ports",source="journalctl-_TRANSPORT=kernel",type="journalctl"} 16
cs_buckets{name="crowdsecurity/http-bad-user-agent"} 0
cs_bucket_instantiation_total{name="crowdsecurity/http-bad-user-agent"} 11
cs_bucket_overflowed_total{name="crowdsecurity/http-bad-user-agent"} 2
cs_bucket_underflowed_total{name="crowdsecurity/http-bad-user-agent"} 9
cs_bucket_canceled_total{name="crowdsecurity/http-bad-user-agent"} 0
cs_bucket_poured_total{name="crowdsecurity/http-bad-user-agent",source="/var/log/traefik/access.log",type="file"} 13
cs_buckets{name="crowdsecurity/http-path-traversal-probing"} 0
cs_bucket_instantiation_total{name="crowdsecurity/http-path-traversal-probing"} 5
cs_bucket_overflowed_total{name="crowdsecurity/http-path-traversal-probing"} 2
cs_bucket_underflowed_total{name="crowdsecurity/http-path-traversal-probing"} 3
cs_bucket_canceled_total{name="crowdsecurity/http-path-traversal-probing"} 0
cs_bucket_poured_total{name="crowdsecurity/http-path-traversal-probing",source="/var/log/traefik/access.log",type="file"} 12
cs_bucket_poured_total{name="loadtest/low-volume-traefik",source="/var/log/traefik/access.log",type="file"} 1
cs_bucket_poured_total{name="loadtest/low-volume-ssh",source="journalctl-_SYSTEMD_UNIT=ssh.service",type="journalctl"} 9
`;

let generatedBatches = 0;
let nextGeneratedAlertId = initialAlertCount + 1;
let nextGeneratedDecisionId = initialDecisionCount + 1;
type NamedDynamicState = {
  alerts: Map<string, AlertRecord>;
  generatedBatches: number;
  initialAlerts: number;
  nextAlertId: number;
  nextDecisionId: number;
};
const namedDynamicStates = new Map<string, NamedDynamicState>([
  ['secondary', {
    alerts: new Map(),
    generatedBatches: 0,
    initialAlerts: parseIntegerEnv('LOADTEST_SECONDARY_ALERTS', 100_000),
    nextAlertId: parseIntegerEnv('LOADTEST_SECONDARY_ALERTS', 100_000) + 1,
    nextDecisionId: parseIntegerEnv('LOADTEST_SECONDARY_DECISIONS', 100_000) + 1,
  }],
  ['edge', {
    alerts: new Map(),
    generatedBatches: 0,
    initialAlerts: parseIntegerEnv('LOADTEST_EDGE_ALERTS', 25_000),
    nextAlertId: parseIntegerEnv('LOADTEST_EDGE_ALERTS', 25_000) + 1,
    nextDecisionId: parseIntegerEnv('LOADTEST_EDGE_DECISIONS', 50_000) + 1,
  }],
]);
const getSourceAlertStatement = database.db.prepare(`SELECT raw_data FROM ${LOADTEST_SOURCE_TABLE} WHERE id = ?`);
const updateSourceAlertStatement = database.db.prepare(`
  UPDATE ${LOADTEST_SOURCE_TABLE}
  SET scenario = ?, origins = ?, raw_data = ?
  WHERE id = ?
`);
const deleteSourceAlertStatement = database.db.prepare(`DELETE FROM ${LOADTEST_SOURCE_TABLE} WHERE id = ?`);

const lapiStatus = {
  isConnected: true,
  lastCheck: new Date().toISOString(),
  lastError: null as string | null,
  offline_since: null as string | null,
};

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

const refreshOrigins = ['crowdsec', 'manual', 'cscli-import', 'lists'] as const;
const REFRESH_ATTACKER_IPS = 5;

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

function parseOriginListEnv(name: string): string[] {
  const origins = (process.env[name] || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  return origins;
}

function createLoadTestAllowlistSources() {
  const instanceIds = multiInstanceProfile ? [...LOAD_TEST_MULTI_INSTANCE_IDS] : [config.instances[0].id];
  const startedAt = Date.now();
  const sources = new Map(instanceIds.map((instanceId, instanceIndex) => {
    const allowlists = buildLoadTestAllowlists({ sizes: allowlistSizes, seed: loadTestSeed, nowMs: loadTestStartedAt, instanceIndex });
    return [instanceId, { allowlists, check: createLoadTestAllowlistMatcher(allowlists) }];
  }));
  if (allowlistSizes.length > 0) {
    const entryCount = Array.from(sources.values()).reduce((sum, source) => (
      sum + source.allowlists.reduce((listSum, allowlist) => listSum + (allowlist.items?.length || 0), 0)
    ), 0);
    console.log(`[loadtest] Generated ${allowlistSizes.length} allowlists per instance with ${entryCount.toLocaleString('en-US')} entries in total in ${formatElapsed(Date.now() - startedAt)}.`);
  }
  return sources;
}

function fetchLoadTestAllowlists(instanceId: string) {
  return withoutExpiredLoadTestAllowlistItems(loadTestAllowlists.get(instanceId)?.allowlists || [], Date.now());
}

function checkLoadTestAllowlist(instanceId: string, value: string) {
  return loadTestAllowlists.get(instanceId)?.check(value) || { allowlisted: false };
}

function ensureLoadTestSourceTable(database: CrowdsecDatabase): void {
  database.db.exec(`
    CREATE TABLE IF NOT EXISTS ${LOADTEST_SOURCE_TABLE} (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      scenario TEXT,
      origins TEXT,
      raw_data TEXT NOT NULL
    );
  `);

  const columns = database.db.prepare(`PRAGMA table_info(${LOADTEST_SOURCE_TABLE})`).all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (!names.has('scenario')) {
    database.db.exec(`ALTER TABLE ${LOADTEST_SOURCE_TABLE} ADD COLUMN scenario TEXT`);
  }
  if (!names.has('origins')) {
    database.db.exec(`ALTER TABLE ${LOADTEST_SOURCE_TABLE} ADD COLUMN origins TEXT`);
  }

  database.db.exec(`
    CREATE INDEX IF NOT EXISTS idx_${LOADTEST_SOURCE_TABLE}_created_at
      ON ${LOADTEST_SOURCE_TABLE}(created_at);
    DROP INDEX IF EXISTS idx_${LOADTEST_SOURCE_TABLE}_active_created_at;
  `);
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

function decisionSummary(decision: AlertDecision & { duration: string }) {
  return {
    id: decision.id,
    type: decision.type,
    value: decision.value,
    duration: decision.duration,
    stop_at: decision.stop_at,
    created_at: decision.created_at,
    origin: decision.origin,
    scenario: decision.scenario,
    simulated: decision.simulated,
  };
}

function buildEvents(createdAt: string, target: string, paths: Array<string | undefined> = [undefined]) {
  return paths.map((path) => ({
    timestamp: createdAt,
    meta: [
      { key: 'target_fqdn', value: target },
      { key: 'service', value: target },
      { key: 'log_type', value: target === 'ssh' ? 'auth' : 'access' },
      { key: 'method', value: target === 'ssh' ? 'password' : 'GET' },
      { key: 'status', value: target === 'ssh' ? 'failed' : '403' },
      ...(path ? [{ key: 'http_path', value: path }] : []),
    ],
  }));
}

// Refresh alerts return to a few attackers, so their sessions grow while the
// test runs instead of the grouped list filling with one-alert sessions.
function generatedAlertIp(alertId: number): string {
  if (alertSourceIps <= 0) return ipFor(alertId, loadTestSeed);
  const attacker = hash32(alertId, loadTestSeed) % Math.min(alertSourceIps, REFRESH_ATTACKER_IPS);
  return ipFor(LOAD_TEST_ALERT_SOURCE_IP_BASE + attacker, loadTestSeed);
}

function buildGeneratedAlert(alertId: number, createdAt: string, decisions: AlertDecision[] = []): AlertRecord {
  if (isLoadTestPlaceholderAlert(alertId, loadTestSeed, placeholderAlertRatio)) return buildPlaceholderAlert(alertId, createdAt, decisions);
  if (statisticsProfile) return buildStatisticsAlert(alertId, createdAt, decisions);
  const scenarioTuple = pick(scenarios, alertId, loadTestSeed, 11);
  const countryTuple = pick(countries, alertId, loadTestSeed, 17);
  const asTuple = pick(asNames, alertId, loadTestSeed, 23);
  const ip = generatedAlertIp(alertId);
  const target = scenarioTuple[2];
  const machine = pick(machines, alertId, loadTestSeed, 31);
  const simulated = fraction(alertId, loadTestSeed, 47) < simulationRatio || decisions.some((decision) => decision.simulated === true);
  const eventsCount = 1 + Math.floor(fraction(alertId, loadTestSeed, 53) * 120);

  return {
    id: alertId,
    uuid: `loadtest-alert-${alertId}`,
    created_at: createdAt,
    scenario: scenarioTuple[0],
    reason: scenarioTuple[1],
    message: `${eventsCount} events matched ${scenarioTuple[0]} from ${ip}`,
    machine_id: machine,
    machine_alias: machine,
    events_count: eventsCount,
    events: buildEvents(createdAt, target),
    decisions,
    target,
    simulated,
    source: {
      scope: 'ip',
      value: ip,
      ip,
      cn: countryTuple[0],
      city: countryTuple[3],
      region: countryTuple[4],
      as_name: asTuple[0],
      as_number: asTuple[1],
      latitude: Number((countryTuple[1] + (fraction(alertId, loadTestSeed, 41) - 0.5) * 4).toFixed(4)),
      longitude: Number((countryTuple[2] + (fraction(alertId, loadTestSeed, 43) - 0.5) * 4).toFixed(4)),
    },
  };
}

// A blocklist importer batch: the source is only a placeholder address and the
// listed IPs are on the decisions.
function buildPlaceholderAlert(alertId: number, createdAt: string, decisions: AlertDecision[]): AlertRecord {
  const placeholder = getLoadTestPlaceholderAlert(alertId, loadTestSeed);
  return {
    id: alertId,
    uuid: `loadtest-alert-${alertId}`,
    created_at: createdAt,
    scenario: placeholder.scenario,
    reason: 'Blocklist import',
    message: `${decisions.length} IPs imported by ${placeholder.scenario}`,
    machine_id: placeholder.machine,
    machine_alias: placeholder.machine,
    events_count: decisions.length,
    events: [],
    decisions,
    target: '',
    simulated: false,
    source: { scope: 'Ip', value: placeholder.address, ip: placeholder.address },
  };
}

function finishPlaceholderAlert(alert: AlertRecord): void {
  if (!isLoadTestPlaceholderScenario(alert.scenario)) return;
  const count = alert.decisions?.length || 0;
  alert.events_count = count;
  alert.message = `${count} IPs imported by ${alert.scenario}`;
}

// Refresh alerts continue the statistics profile's attack patterns.
function buildStatisticsAlert(alertId: number, createdAt: string, decisions: AlertDecision[]): AlertRecord {
  const shape = statisticsAlertShape(alertId, Date.parse(createdAt), Date.now(), loadTestSeed);
  const countryTuple = countries.find((entry) => entry[0] === shape.country) || pick(countries, alertId, loadTestSeed, 17);
  return {
    id: alertId,
    uuid: `loadtest-alert-${alertId}`,
    created_at: createdAt,
    scenario: shape.scenario,
    reason: shape.reason,
    message: `${shape.eventsCount} events matched ${shape.scenario} from ${shape.ip}`,
    machine_id: shape.machine,
    machine_alias: shape.machine,
    events_count: shape.eventsCount,
    events: buildEvents(createdAt, shape.target, shape.paths),
    decisions,
    target: shape.target,
    simulated: shape.simulated,
    source: {
      scope: 'ip', value: shape.ip, ip: shape.ip, cn: shape.country, city: countryTuple[3], region: countryTuple[4],
      as_name: shape.asName, as_number: shape.asNumber,
      latitude: Number((countryTuple[1] + (fraction(alertId, loadTestSeed, 41) - 0.5) * 4).toFixed(4)),
      longitude: Number((countryTuple[2] + (fraction(alertId, loadTestSeed, 43) - 0.5) * 4).toFixed(4)),
    },
    ...statisticsBotDetectionAlert(shape, alertId, createdAt, loadTestSeed),
  };
}

function buildGeneratedDecision(
  decisionId: number,
  alert: AlertRecord,
  createdAt: string,
  initialAlertBase = initialAlertCount,
): AlertDecision & { duration: string } {
  const active = fraction(decisionId, loadTestSeed, 59) < activeDecisionRatio;
  const hours = 1 + Math.floor(fraction(decisionId, loadTestSeed, 71) * 168);
  const stopAt = new Date(Date.now() + (active ? hours : -hours) * 3_600_000).toISOString();
  const generatedAlertOffset = Math.max(0, Number(alert.id) - initialAlertBase - 1);
  const placeholder = isLoadTestPlaceholderScenario(alert.scenario);
  const origin = placeholder
    ? LOAD_TEST_PLACEHOLDER_ORIGIN
    : refreshDecisionOrigins.length > 0
    ? refreshDecisionOrigins[generatedAlertOffset % refreshDecisionOrigins.length]
    : pick(refreshOrigins, decisionId, loadTestSeed, 37);

  return {
    id: decisionId,
    type: !placeholder && fraction(decisionId, loadTestSeed, 73) < 0.08 ? 'captcha' : 'ban',
    // Blocklist decisions carry the listed IPs, not the alert's source.
    value: alert.scenario === 'crowdsecurity/blocklist-import' || placeholder
      ? ipFor(20_000_000 + decisionId, loadTestSeed)
      : alert.source?.value || ipFor(decisionId, loadTestSeed),
    duration: `${hours}h`,
    stop_at: stopAt,
    created_at: createdAt,
    origin,
    scenario: alert.scenario,
    simulated: !placeholder && (alert.simulated === true || fraction(decisionId, loadTestSeed, 67) < simulationRatio),
  };
}

function removeListOriginAddressFromAlert(alert: AlertRecord): void {
  const listOrigin = (alert.decisions || [])
    .map((decision) => decision.origin)
    .find(isLoadTestListOrigin);
  if (!listOrigin) return;

  const scope = alert.source?.scope?.startsWith('lists:')
    ? alert.source.scope
    : `lists:load-test-${listOrigin.toLowerCase()}-${alert.id}`;
  alert.source = withoutLoadTestListAlertAddress({ ...(alert.source || {}), scope }, [listOrigin]);
  if (alert.scenario !== 'crowdsecurity/blocklist-import') {
    alert.message = `${alert.events_count || 0} events matched ${alert.scenario || 'synthetic scenario'}`;
  }
}

type LoadTestFetchFilters = {
  origin?: string;
  scenario?: string;
  includeCapi?: boolean;
  relativeWindow?: {
    startMs: number;
    endMs: number;
    paddingMs: number;
  };
};

function multiInstanceBatchBase(createdAtEndMs: number, batchIndex: number): number {
  const safeRequestBase = getLoadTestBatchCreatedAtEnd(createdAtEndMs, Date.now());
  if (!multiInstanceProfile || config.refreshIntervalMs <= 0) return safeRequestBase;
  return Math.min(safeRequestBase, loadTestStartedAt + ((batchIndex + 1) * config.refreshIntervalMs) - 1_000);
}

function generateLoadTestBatch(createdAtEndMs: number, batchIndex = generatedBatches): void {
  const alertSlots = useVariableRefreshDecisions
    ? refreshAlertCount
    : Math.max(refreshAlertCount, refreshDecisionCount > 0 && refreshAlertCount === 0 ? refreshDecisionCount : 0);
  if (alertSlots === 0 && refreshDecisionCount === 0) return;

  // The application constrains the padded LAPI response back to its exact
  // authoritative window. Anchor generated records immediately before that
  // window's end so time spent planning the delta cannot make them too new for
  // the refresh that caused the fake LAPI to expose them.
  const createdAtBase = multiInstanceBatchBase(createdAtEndMs, batchIndex);
  const instanceStride = multiInstanceProfile ? config.instances.length : 1;
  const generated: AlertRecord[] = [];
  for (let index = 0; index < alertSlots; index += 1) {
    const alertId = nextGeneratedAlertId++;
    const createdAt = new Date(createdAtBase - (index * instanceStride)).toISOString();
    const alert = buildGeneratedAlert(alertId, createdAt);
    if (useVariableRefreshDecisions) {
      alert.scenario = 'crowdsecurity/blocklist-import';
      alert.reason = 'Synthetic delta blocklist import';
      alert.target = 'blocklist';
      alert.source = { scope: `lists:load-test-delta-blocklist-${alertId}` };
    }
    generated.push(alert);
  }

  let generatedDecisionCount = 0;
  if (useVariableRefreshDecisions) {
    for (const alert of generated) {
      const decisionsForAlert = getLoadTestRefreshDecisionCount(
        Number(alert.id),
        loadTestSeed,
        refreshDecisionMinPerAlert,
        refreshDecisionMaxPerAlert,
      );
      for (let index = 0; index < decisionsForAlert; index += 1) {
        const decision = buildGeneratedDecision(nextGeneratedDecisionId++, alert, alert.created_at);
        (alert.decisions ||= []).push(decisionSummary(decision));
        alert.simulated = alert.simulated === true || decision.simulated === true;
      }
      alert.events_count = decisionsForAlert;
      alert.message = `${decisionsForAlert} decisions imported from the synthetic delta blocklist`;
      generatedDecisionCount += decisionsForAlert;
    }
  } else {
    const decisionAlerts = generated.filter(receivesDecisions);
    for (let index = 0; index < refreshDecisionCount; index += 1) {
      if (decisionAlerts.length === 0) break;
      const alert = decisionAlerts[index % decisionAlerts.length];
      const decision = buildGeneratedDecision(nextGeneratedDecisionId++, alert, alert.created_at);
      (alert.decisions ||= []).push(decisionSummary(decision));
      alert.simulated = alert.simulated === true || decision.simulated === true;
      generatedDecisionCount += 1;
    }
  }

  for (const alert of generated) {
    removeListOriginAddressFromAlert(alert);
    finishPlaceholderAlert(alert);
    dynamicAlerts.set(String(alert.id), alert);
  }

  if (generated.length > 0 || generatedDecisionCount > 0) {
    console.log(`[loadtest sync] added ${generated.length} alerts and ${generatedDecisionCount} decisions to fake LAPI`);
  }
}

function generateDueLoadTestData(createdAtEndMs: number, forceBatch = false): void {
  if (config.refreshIntervalMs <= 0) {
    if (forceBatch) {
      generateLoadTestBatch(createdAtEndMs);
    }
    return;
  }

  const dueBatches = Math.floor((Date.now() - loadTestStartedAt) / config.refreshIntervalMs);
  while (generatedBatches < dueBatches) {
    generateLoadTestBatch(createdAtEndMs, generatedBatches);
    generatedBatches += 1;
  }
}

function generateNamedLoadTestBatch(instanceId: string, createdAtEndMs: number, batchIndex: number): void {
  const state = namedDynamicStates.get(instanceId);
  if (!state) return;
  const alertSlots = useVariableRefreshDecisions
    ? refreshAlertCount
    : Math.max(refreshAlertCount, refreshDecisionCount > 0 && refreshAlertCount === 0 ? refreshDecisionCount : 0);
  if (alertSlots === 0 && refreshDecisionCount === 0) return;

  const instanceRank = Math.max(1, config.instances.findIndex((instance) => instance.id === instanceId));
  const createdAtBase = multiInstanceBatchBase(createdAtEndMs, batchIndex);
  const generated: AlertRecord[] = [];
  for (let index = 0; index < alertSlots; index += 1) {
    const alertId = state.nextAlertId++;
    const createdAt = new Date(createdAtBase - (index * config.instances.length) - instanceRank).toISOString();
    const alert = buildGeneratedAlert(alertId, createdAt);
    if (useVariableRefreshDecisions) {
      alert.scenario = 'crowdsecurity/blocklist-import';
      alert.reason = 'Synthetic delta blocklist import';
      alert.target = 'blocklist';
      alert.source = { scope: `lists:load-test-delta-blocklist-${alertId}` };
    }
    generated.push(alert);
  }

  if (useVariableRefreshDecisions) {
    for (const alert of generated) {
      const decisionsForAlert = getLoadTestRefreshDecisionCount(
        Number(alert.id),
        loadTestSeed,
        refreshDecisionMinPerAlert,
        refreshDecisionMaxPerAlert,
      );
      for (let index = 0; index < decisionsForAlert; index += 1) {
        const decision = buildGeneratedDecision(state.nextDecisionId++, alert, alert.created_at, state.initialAlerts);
        (alert.decisions ||= []).push(decisionSummary(decision));
        alert.simulated = alert.simulated === true || decision.simulated === true;
      }
      alert.events_count = decisionsForAlert;
    }
  } else {
    const decisionAlerts = generated.filter(receivesDecisions);
    for (let index = 0; index < refreshDecisionCount; index += 1) {
      if (decisionAlerts.length === 0) break;
      const alert = decisionAlerts[index % decisionAlerts.length];
      const decision = buildGeneratedDecision(state.nextDecisionId++, alert, alert.created_at, state.initialAlerts);
      (alert.decisions ||= []).push(decisionSummary(decision));
      alert.simulated = alert.simulated === true || decision.simulated === true;
    }
  }

  for (const alert of generated) {
    removeListOriginAddressFromAlert(alert);
    finishPlaceholderAlert(alert);
    state.alerts.set(String(alert.id), alert);
  }
  console.log(`[loadtest sync:${instanceId}] added ${generated.length} alerts to fake LAPI`);
}

function generateDueNamedLoadTestData(instanceId: string, createdAtEndMs: number): void {
  const state = namedDynamicStates.get(instanceId);
  if (!state || config.refreshIntervalMs <= 0) return;
  const dueBatches = Math.floor((Date.now() - loadTestStartedAt) / config.refreshIntervalMs);
  while (state.generatedBatches < dueBatches) {
    generateNamedLoadTestBatch(instanceId, createdAtEndMs, state.generatedBatches);
    state.generatedBatches += 1;
  }
}

function parseSyncBoundary(value: string | null, fallbackMs: number, nowMs: number): number {
  if (!value) return fallbackMs;
  const parsedDate = Date.parse(value);
  if (Number.isFinite(parsedDate)) return parsedDate;
  const durationMs = parseGoDuration(value);
  if (durationMs > 0) return nowMs - durationMs;
  return fallbackMs;
}

function getSyncWindow(since: string | null, until: string | null): { start: string; end: string } {
  const nowMs = Date.now();
  const startMs = parseSyncBoundary(since, nowMs - config.lookbackMs, nowMs);
  const endMs = parseSyncBoundary(until, nowMs + 1_000, nowMs);
  return {
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
  };
}

function alertOrigins(alert: AlertRecord): string[] {
  return (alert.decisions || [])
    .map((decision) => typeof decision.origin === 'string' ? decision.origin : '')
    .filter((origin) => origin.length > 0);
}

function matchesLoadTestFilters(alert: AlertRecord, filters: { origin?: string; scenario?: string; includeCapi?: boolean }): boolean {
  if (filters.scenario && alert.scenario !== filters.scenario) return false;

  const originsForAlert = alertOrigins(alert);
  if (filters.origin) {
    return originsForAlert.some((origin) => origin.toLowerCase() === filters.origin?.toLowerCase());
  }

  if (filters.includeCapi === false && originsForAlert.some((origin) => origin.toUpperCase() === 'CAPI')) {
    return false;
  }

  return true;
}

function parseSourceAlertRow(row: { raw_data?: string } | undefined | null): AlertRecord | null {
  if (!row?.raw_data) return null;
  try {
    return JSON.parse(row.raw_data) as AlertRecord;
  } catch {
    return null;
  }
}

function getSourceAlert(alertId: string | number): AlertRecord | null {
  return parseSourceAlertRow(getSourceAlertStatement.get(String(alertId)) as { raw_data?: string } | undefined);
}

function updateSourceAlert(alert: AlertRecord): void {
  updateSourceAlertStatement.run(
    alert.scenario || null,
    sourceOrigins(alert),
    JSON.stringify(alert),
    String(alert.id),
  );
}

function deleteSourceAlert(alertId: string | number): void {
  deleteSourceAlertStatement.run(String(alertId));
}

function getSourceAlertIdForDecision(decisionId: string | number): string | null {
  const parsed = Number.parseInt(String(decisionId), 10);
  if (!Number.isFinite(parsed)) return null;
  const alertId = getLoadTestSourceAlertIdForDecisionLayout(parsed, {
    alertCount: initialAlertCount,
    decisionCount: initialDecisionCount,
    blocklistDecisionCounts: initialBlocklistDecisionCounts,
    emptyAlertCount: initialEmptyAlertCount,
  });
  return alertId === null ? null : String(alertId);
}

function deleteSourceDecision(decisionId: string | number): void {
  const sourceAlertId = getSourceAlertIdForDecision(decisionId);
  if (!sourceAlertId) return;

  const alert = getSourceAlert(sourceAlertId);
  if (!alert) return;

  const decisions = alert.decisions || [];
  const nextDecisions = decisions.filter((decision) => String(decision.id) !== String(decisionId));
  if (nextDecisions.length === decisions.length) return;

  updateSourceAlert({
    ...alert,
    decisions: nextDecisions,
    simulated: alert.simulated === true || nextDecisions.some((decision) => decision.simulated === true),
  });
}

function loadAlertsFromSource(start: string, end: string): AlertRecord[] {
  const rows = database.db.prepare(`
    SELECT raw_data
    FROM ${LOADTEST_SOURCE_TABLE}
    WHERE created_at >= ? AND created_at < ?
    ORDER BY created_at DESC
  `).all(start, end) as Array<{ raw_data: string }>;

  return rows.flatMap((row) => {
    const alert = parseSourceAlertRow(row);
    return alert ? [alert] : [];
  });
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

function sourceOrigins(alert: AlertRecord): string {
  const origins = new Set<string>();
  for (const decision of alert.decisions || []) {
    if (decision.origin) origins.add(String(decision.origin));
  }
  return `\n${Array.from(origins).join('\n')}\n`;
}

function loadAlertsFromSourceWithFilters(
  start: string,
  end: string,
  filters: { origin?: string; scenario?: string; includeCapi?: boolean },
): AlertRecord[] {
  const conditions = ['created_at >= ?', 'created_at < ?'];
  const params: unknown[] = [start, end];

  if (filters.scenario) {
    conditions.push('scenario = ?');
    params.push(filters.scenario);
  }
  if (filters.origin) {
    conditions.push("origins LIKE ? ESCAPE '\\'");
    params.push(`%\n${escapeLike(filters.origin)}\n%`);
  } else if (filters.includeCapi === false) {
    conditions.push("origins NOT LIKE '%\nCAPI\n%'");
  }

  const rows = database.db.prepare(`
    SELECT raw_data
    FROM ${LOADTEST_SOURCE_TABLE}
    WHERE ${conditions.join(' AND ')}
    ORDER BY created_at DESC
  `).all(...params) as Array<{ raw_data: string }>;

  return rows.flatMap((row) => {
    const alert = parseSourceAlertRow(row);
    return alert ? [alert] : [];
  });
}

function loadAlertsFromNamedSource(
  tableName: string,
  since: string | null,
  until: string | null,
  filters: LoadTestFetchFilters,
): AlertRecord[] {
  const window = getSyncWindow(since, until);
  const conditions = ['created_at >= ?', 'created_at < ?'];
  const params: unknown[] = [window.start, window.end];
  if (filters.scenario) {
    conditions.push('scenario = ?');
    params.push(filters.scenario);
  }
  if (filters.origin) {
    conditions.push("origins LIKE ? ESCAPE '\\'");
    params.push(`%\n${escapeLike(filters.origin)}\n%`);
  } else if (filters.includeCapi === false) {
    conditions.push("origins NOT LIKE '%\nCAPI\n%'");
  }
  const rows = database.db.prepare(`
    SELECT raw_data FROM ${tableName}
    WHERE ${conditions.join(' AND ')}
    ORDER BY created_at DESC
  `).all(...params) as Array<{ raw_data: string }>;
  return rows.flatMap((row) => {
    const alert = parseSourceAlertRow(row);
    return alert ? [alert] : [];
  });
}

function loadNamedSyntheticAlerts(
  instanceId: string,
  tableName: string,
  since: string | null,
  until: string | null,
  filters: LoadTestFetchFilters,
): AlertRecord[] {
  const window = getSyncWindow(since, until);
  const headSyncEnd = getLoadTestHeadSyncEnd(
    filters.relativeWindow?.endMs,
    Date.now(),
    config.lapiRequestTimeoutMs,
  );
  generateDueNamedLoadTestData(instanceId, headSyncEnd ?? Date.now());

  const merged = new Map<string, AlertRecord>();
  for (const alert of loadAlertsFromNamedSource(tableName, window.start, window.end, filters)) {
    merged.set(String(alert.id), alert);
  }
  for (const alert of namedDynamicStates.get(instanceId)?.alerts.values() || []) {
    if (alert.created_at >= window.start && alert.created_at < window.end && matchesLoadTestFilters(alert, filters)) {
      merged.set(String(alert.id), alert);
    }
  }
  return Array.from(merged.values()).sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
}

function createNamedFakeLapiClient(instanceId: string, tableName: string) {
  const status = { ...lapiStatus };
  const shouldFail = instanceId === 'edge' && process.env.LOADTEST_FAILING_LAPI === 'true';
  return {
    hasAuthConfig: () => true,
    hasToken: () => true,
    login: async () => !shouldFail,
    updateStatus: (isConnected = true, error: { message?: string } | null = null) => {
      status.isConnected = isConnected;
      status.lastCheck = new Date().toISOString();
      status.lastError = error?.message || null;
      status.offline_since = isConnected ? null : (status.offline_since || status.lastCheck);
    },
    getStatus: () => ({ ...status }),
    heartbeat: async () => {},
    sendUsageMetrics: async () => {},
    fetchAlerts: async (since: string | null = null, until: string | null = null, filters: LoadTestFetchFilters = {}) => {
      if (shouldFail) throw new Error('Synthetic failing LAPI');
      return loadNamedSyntheticAlerts(instanceId, tableName, since, until, filters);
    },
    getAlertById: async (alertId: string | number) => {
      const dynamicAlert = namedDynamicStates.get(instanceId)?.alerts.get(String(alertId));
      if (dynamicAlert) return dynamicAlert;
      const row = database.db.prepare(`SELECT raw_data FROM ${tableName} WHERE id = ?`).get(String(alertId)) as { raw_data: string } | undefined;
      return row ? JSON.parse(row.raw_data) : null;
    },
    addDecision: async () => {
      if (shouldFail) throw new Error('Synthetic failing LAPI');
      return { message: `Decision added on ${instanceId}` };
    },
    addDecisions: async (values: string[]) => {
      if (shouldFail) throw new Error('Synthetic failing LAPI');
      return { message: `${values.length} decisions added on ${instanceId}` };
    },
    fetchAllowlists: async () => {
      if (shouldFail) throw new Error('Synthetic failing LAPI');
      return fetchLoadTestAllowlists(instanceId);
    },
    checkAllowlist: async (value: string) => {
      if (shouldFail) throw new Error('Synthetic failing LAPI');
      return checkLoadTestAllowlist(instanceId, value);
    },
    deleteDecision: async () => {
      if (shouldFail) throw new Error('Synthetic failing LAPI');
      return { message: `Decision deleted on ${instanceId}` };
    },
    deleteAlert: async (alertId: string | number) => {
      if (shouldFail) throw new Error('Synthetic failing LAPI');
      namedDynamicStates.get(instanceId)?.alerts.delete(String(alertId));
      database.db.prepare(`DELETE FROM ${tableName} WHERE id = ?`).run(String(alertId));
      return { message: `Alert deleted on ${instanceId}` };
    },
  };
}

function loadSyntheticAlerts(since: string | null, until: string | null, filters: LoadTestFetchFilters): AlertRecord[] {
  const window = getSyncWindow(since, until);
  const headSyncEnd = getLoadTestHeadSyncEnd(
    filters.relativeWindow?.endMs,
    Date.now(),
    config.lapiRequestTimeoutMs,
  );
  if (headSyncEnd !== null) {
    generateDueLoadTestData(headSyncEnd, config.refreshIntervalMs <= 0);
  }
  const merged = new Map<string, AlertRecord>();

  for (const alert of loadAlertsFromSourceWithFilters(window.start, window.end, filters)) {
    merged.set(String(alert.id), alert);
  }

  for (const alert of dynamicAlerts.values()) {
    if (alert.created_at >= window.start && alert.created_at < window.end && matchesLoadTestFilters(alert, filters)) {
      merged.set(String(alert.id), alert);
    }
  }

  return Array.from(merged.values()).sort((left, right) => Date.parse(right.created_at) - Date.parse(left.created_at));
}

const fakeLapiClient = {
  hasAuthConfig: () => true,
  hasToken: () => true,
  login: async () => {
    lapiStatus.isConnected = true;
    lapiStatus.lastCheck = new Date().toISOString();
    lapiStatus.lastError = null;
    lapiStatus.offline_since = null;
    return true;
  },
  updateStatus: (isConnected = true, error: { message?: string } | null = null) => {
    lapiStatus.isConnected = isConnected;
    lapiStatus.lastCheck = new Date().toISOString();
    lapiStatus.lastError = error?.message || null;
    lapiStatus.offline_since = isConnected ? null : (lapiStatus.offline_since || lapiStatus.lastCheck);
  },
  getStatus: () => ({ ...lapiStatus }),
  heartbeat: async () => {},
  sendUsageMetrics: async () => {},
  fetchAlerts: async (
    since: string | null = null,
    until: string | null = null,
    filters: LoadTestFetchFilters = {},
  ) => {
    if (lapiAlertLatencyMs > 0) await new Promise((resolve) => setTimeout(resolve, lapiAlertLatencyMs));
    return loadSyntheticAlerts(since, until, filters);
  },
  getAlertById: async (alertId: string | number) => {
    const dynamicAlert = dynamicAlerts.get(String(alertId));
    if (dynamicAlert) return dynamicAlert;
    const sourceAlert = getSourceAlert(alertId);
    if (sourceAlert) return sourceAlert;
    const snapshot = database.getAlertDecisionSnapshot(alertId);
    return snapshot ? JSON.parse(snapshot.raw_data) : null;
  },
  fetchAllowlists: async () => fetchLoadTestAllowlists(config.instances[0].id),
  checkAllowlist: async (value: string) => checkLoadTestAllowlist(config.instances[0].id, value),
  addDecision: async (
    ip: string,
    type: string,
    duration: string,
    reason = 'Manual decision from Web UI',
    scenario = DEFAULT_MANUAL_DECISION_SCENARIO,
  ) => {
    const createdAt = new Date(Date.now() - 1_000).toISOString();
    const alertId = nextGeneratedAlertId++;
    const alert = buildGeneratedAlert(alertId, createdAt);
    alert.source = { ...(alert.source || {}), scope: 'ip', value: ip, ip };
    alert.scenario = scenario;
    alert.reason = reason;
    const stopAt = new Date(Date.now() + parseGoDuration(duration)).toISOString();
    alert.decisions = [{
      id: nextGeneratedDecisionId++,
      type,
      value: ip,
      duration,
      stop_at: stopAt,
      created_at: createdAt,
      origin: 'cscli',
      scenario,
      simulated: false,
    }];
    dynamicAlerts.set(String(alert.id), alert);
    return { message: 'Decision added for load-test demo' };
  },
  async addDecisions(values: string[], type: string, duration: string, reason?: string, scenario?: string) {
    for (const value of values) await this.addDecision(value, type, duration, reason, scenario);
    return { message: `${values.length} decisions added for load-test demo` };
  },
  deleteDecision: async (decisionId: string | number) => {
    for (const alert of dynamicAlerts.values()) {
      alert.decisions = (alert.decisions || []).filter((decision) => String(decision.id) !== String(decisionId));
    }
    deleteSourceDecision(decisionId);
    return { message: 'Decision deleted for load-test demo' };
  },
  deleteAlert: async (alertId: string | number) => {
    dynamicAlerts.delete(String(alertId));
    deleteSourceAlert(alertId);
    return { message: 'Alert deleted for load-test demo' };
  },
};

const updateChecker = async () => ({
  update_available: false,
  current_version: 'loadtest',
  remote_version: 'loadtest',
  tag: 'loadtest',
  release_url: '',
  checked_at: new Date().toISOString(),
});

const loadTestLapiClients = multiInstanceProfile
  ? new Map([
      ['primary', fakeLapiClient as never],
      ['secondary', createNamedFakeLapiClient('secondary', `${LOADTEST_SOURCE_TABLE}_secondary`) as never],
      ['edge', createNamedFakeLapiClient('edge', `${LOADTEST_SOURCE_TABLE}_edge`) as never],
    ])
  : undefined;

// As in server/index.ts, so that measured memory matches the real server.
startHeapTrimmer();

const controller = createApp({
  config,
  database,
  ...(loadTestLapiClients ? { lapiClients: loadTestLapiClients } : { lapiClient: fakeLapiClient as never }),
  startBackgroundTasks: true,
  updateChecker,
  initialCacheState: {
    isInitialized: false,
    isComplete: false,
    lastUpdate: null,
  },
  notificationFetchImpl: async () => new Response('ok', { status: 200 }),
  metricsFetchImpl: async () => {
    if (!multiInstanceProfile && !metricsFleetEnabled) {
      return new Response('cs_lapi_requests_total{route="/v1/alerts",method="GET"} 100\n', { status: 200 });
    }

    const fleetMetrics = buildLoadTestFleetMetrics({
      bouncers: metricsFleetBouncers,
      machines: metricsFleetMachines,
      seed: loadTestSeed,
      now: Date.now(),
    });
    return new Response(loadTestPrometheusMetrics + fleetMetrics, {
      status: 200,
      headers: { 'content-type': 'text/plain; version=0.0.4' },
    });
  },
  mqttOpen: async () => ({
    publish: async () => {}, subscribe: async () => () => {}, closed: new Promise(() => {}), close: async () => {},
  }),
});

function formatElapsed(ms: number): string {
  if (ms < 1_000) return `${ms}ms`;
  return `${(ms / 1_000).toFixed(2)}s`;
}

function isApiRequest(pathname: string): boolean {
  const basePath = controller.config.basePath;
  const apiPrefix = basePath ? `${basePath}/api` : '/api';
  return pathname === apiPrefix || pathname.startsWith(`${apiPrefix}/`);
}

async function fetchWithApiLogging(...args: Parameters<typeof controller.fetch>): Promise<Response> {
  const [request] = args;
  const url = new URL(request.url);
  const startedAt = Date.now();

  try {
    const response = await controller.fetch(...args);
    if (isApiRequest(url.pathname)) {
      console.log(`[loadtest api] ${request.method} ${url.pathname}${url.search} -> ${response.status} ${formatElapsed(Date.now() - startedAt)}`);
    }
    return response;
  } catch (error) {
    if (isApiRequest(url.pathname)) {
      console.log(`[loadtest api] ${request.method} ${url.pathname}${url.search} -> error ${formatElapsed(Date.now() - startedAt)}`);
    }
    throw error;
  }
}

const server = serve({
  fetch: fetchWithApiLogging,
  port: controller.config.port,
}, (info) => writeHealthPortFile(info.port, process.env[HEALTHCHECK_PORT_FILE_ENV]));
const cacheUpdateWebSocket = attachCacheUpdateWebSocket(server, controller);

console.log(`Load-test backend running at http://127.0.0.1:${controller.config.port}/`);
if (authEnabled) {
  console.log(`Auth is enabled for load-test mode. Default login: ${LOAD_TEST_USERNAME} / ${LOAD_TEST_PASSWORD}`);
  console.log('A dummy passkey is attached to the load-test user so the passkey login flow can be exercised. Authentication is expected to fail.');
} else {
  console.log(`Auth is disabled for load-test mode.`);
}

let shutdownInProgress = false;

function shutdown() {
  if (shutdownInProgress) return;
  shutdownInProgress = true;
  process.exitCode = 0;
  clearInterval(eventLoopDelayReporter);
  eventLoopDelay.disable();
  cacheUpdateWebSocket.close();
  controller.stopBackgroundTasks();
  server.close(() => {
    database.close();
    process.exit(0);
  });
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
