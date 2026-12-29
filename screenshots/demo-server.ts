import { serve } from '@hono/node-server';
import path from 'node:path';
import { createApp } from '../server/app';
import { createRuntimeConfig } from '../server/config';
import { CrowdsecDatabase } from '../server/database';

const dbDir = process.env.DB_DIR || path.join(process.env.TMPDIR || '/tmp', 'crowdsec-web-ui-screenshots');
const configFile = path.join(dbDir, 'screenshot-config.yaml');
const port = Number(process.env.CROWDSEC_SCREENSHOT_BACKEND_PORT || process.env.PORT || 3001);
const demoHeartbeatTimestamp = Math.floor(Date.now() / 1_000);
const demoPrometheusMetrics = `
# HELP cs_info Information about CrowdSec
cs_info{version="v1.7.8"} 1
process_start_time_seconds ${demoHeartbeatTimestamp - 3_600}
# HELP cs_lapi_bouncer_requests_total number of calls
# TYPE cs_lapi_bouncer_requests_total counter
cs_lapi_bouncer_requests_total{bouncer="edge-firewall",route="/v1/decisions",method="GET"} 1842
cs_lapi_bouncer_requests_total{bouncer="edge-firewall",route="/v1/decisions/stream",method="GET"} 428
cs_lapi_bouncer_requests_total{bouncer="nginx-bouncer",route="/v1/decisions",method="GET"} 936
cs_lapi_decisions_ok_total{bouncer="edge-firewall"} 721
cs_lapi_decisions_ko_total{bouncer="edge-firewall"} 38
cs_lapi_decisions_ok_total{bouncer="nginx-bouncer"} 318
cs_lapi_decisions_ko_total{bouncer="nginx-bouncer"} 14
cs_lapi_machine_requests_total{machine="edge-gateway-01",route="/v1/alerts",method="POST"} 312
cs_lapi_machine_requests_total{machine="edge-gateway-01",route="/v1/heartbeat",method="GET"} 120
cs_lapi_machine_requests_total{machine="edge-gateway-01",route="/v1/watchers/login",method="POST"} 18
cs_lapi_machine_requests_total{machine="proxy-01",route="/v1/alerts",method="POST"} 244
cs_lapi_machine_requests_total{machine="proxy-01",route="/v1/heartbeat",method="GET"} 118
cs_lapi_machine_requests_total{machine="appsec-01",route="/v1/alerts",method="POST"} 126
cs_lapi_machine_requests_total{machine="appsec-01",route="/v1/heartbeat",method="GET"} 116
cs_machines_last_heartbeat_timestamp{machine="edge-gateway-01"} ${demoHeartbeatTimestamp}
cs_machines_last_heartbeat_timestamp{machine="proxy-01"} ${demoHeartbeatTimestamp - 20}
cs_machines_last_heartbeat_timestamp{machine="appsec-01"} ${demoHeartbeatTimestamp - 45}
cs_appsec_reqs_total{source="0.0.0.0:7422",appsec_engine="public-web"} 4821
cs_appsec_block_total{source="0.0.0.0:7422",appsec_engine="public-web"} 143
cs_filesource_hits_total{source="/var/log/auth.log"} 12844
cs_filesource_hits_total{source="/var/log/nginx/access.log"} 9142
cs_parser_hits_total{source="/var/log/auth.log",type="syslog"} 12780
cs_parser_hits_ok_total{source="/var/log/auth.log",type="syslog",acquis_type="file"} 12631
cs_parser_hits_ko_total{source="/var/log/auth.log",type="syslog",acquis_type="file"} 149
cs_parser_hits_total{source="/var/log/nginx/access.log",type="nginx"} 9087
cs_parser_hits_ok_total{source="/var/log/nginx/access.log",type="nginx",acquis_type="file"} 8998
cs_parser_hits_ko_total{source="/var/log/nginx/access.log",type="nginx",acquis_type="file"} 89
cs_bucket_poured_total{name="crowdsecurity/ssh-bf",source="/var/log/auth.log",type="syslog"} 612
cs_bucket_poured_total{name="crowdsecurity/http-probing",source="/var/log/nginx/access.log",type="nginx"} 418
cs_node_wl_hits_ok_total{name="crowdsecurity/whitelists",source="/var/log/auth.log",type="syslog",reason="private",stage="s02-enrich",acquis_type="file"} 74
cs_node_wl_hits_total{name="crowdsecurity/whitelists",source="/var/log/auth.log",type="syslog",reason="private",stage="s02-enrich",acquis_type="file"} 226
cs_node_hits_total{name="crowdsecurity/sshd-logs",source="/var/log/auth.log",type="syslog",stage="s01-parse",acquis_type="file"} 12780
cs_node_hits_ok_total{name="crowdsecurity/sshd-logs",source="/var/log/auth.log",type="syslog",stage="s01-parse",acquis_type="file"} 12631
cs_node_hits_ko_total{name="crowdsecurity/sshd-logs",source="/var/log/auth.log",type="syslog",stage="s01-parse",acquis_type="file"} 149
cs_node_hits_total{name="crowdsecurity/nginx-logs",source="/var/log/nginx/access.log",type="nginx",stage="s01-parse",acquis_type="file"} 9087
cs_node_hits_ok_total{name="crowdsecurity/nginx-logs",source="/var/log/nginx/access.log",type="nginx",stage="s01-parse",acquis_type="file"} 8998
cs_node_hits_ko_total{name="crowdsecurity/nginx-logs",source="/var/log/nginx/access.log",type="nginx",stage="s01-parse",acquis_type="file"} 89
cs_parsing_time_seconds_count{source="/var/log/auth.log",type="syslog"} 12780
cs_parsing_time_seconds_sum{source="/var/log/auth.log",type="syslog"} 24.921
cs_parsing_time_seconds_count{source="/var/log/nginx/access.log",type="nginx"} 9087
cs_parsing_time_seconds_sum{source="/var/log/nginx/access.log",type="nginx"} 13.812
`;

// Synthetic CrowdSec CTI report for the IP Inspector. The demo never contacts CrowdSec.
const demoCtiPrefix = 'https://cti.api.crowdsec.net/v2/smoke/';
function createDemoCtiReport(ip: string) {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1_000).toISOString();
  return {
    ip,
    reputation: 'malicious',
    background_noise_score: 7,
    reverse_dns: 'scanner.example.net',
    behaviors: [
      { name: 'ssh:bruteforce', label: 'SSH Bruteforce', description: 'IP has been reported for performing brute force on ssh services.' },
      { name: 'http:scan', label: 'HTTP Scan', description: 'IP has been reported for performing actions related to HTTP vulnerability scanning and discovery.' },
      { name: 'http:crawl', label: 'HTTP Crawl', description: 'IP has been reported for performing aggressive crawling of web applications.' },
    ],
    classifications: {
      false_positives: [],
      classifications: [
        { name: 'profile:insecure_services', label: 'Dangerous Services Exposed', description: 'IP exposes dangerous services.' },
        { name: 'proxy:vpn', label: 'VPN', description: 'IP exposes a VPN service or is being flagged as one.' },
      ],
    },
    history: { first_seen: daysAgo(214), last_seen: daysAgo(0.1) },
    scores: { overall: { total: 4 } },
    cves: ['CVE-2021-41773'],
  };
}

const config = createRuntimeConfig({
  ...process.env,
  CONFIG_CTI_API_KEY: 'screenshot-cti-key',
  PORT: String(port),
  CROWDSEC_USER: 'screenshot-machine',
  CROWDSEC_PASSWORD: 'screenshot-password',
  CROWDSEC_REFRESH_INTERVAL: process.env.CROWDSEC_REFRESH_INTERVAL || '5m',
  CROWDSEC_LOOKBACK_PERIOD: process.env.CROWDSEC_LOOKBACK_PERIOD || '6h',
  CROWDSEC_HEARTBEAT_INTERVAL: '0',
  CROWDSEC_BOOTSTRAP_RETRY_ENABLED: 'false',
  CROWDSEC_SIMULATIONS_ENABLED: 'true',
  CROWDSEC_MANUAL_REFRESH_ENABLED: 'true',
  CROWDSEC_PROMETHEUS_URL: process.env.CROWDSEC_PROMETHEUS_URL || 'http://screenshot-demo.local/metrics',
  VITE_VERSION: process.env.VITE_VERSION || '2026.12.4',
  VITE_BRANCH: process.env.VITE_BRANCH || 'main',
  VITE_COMMIT_HASH: process.env.VITE_COMMIT_HASH || 'screenshot',
}, { defaultConfigFile: configFile });
const database = new CrowdsecDatabase({
  dataDir: dbDir,
  walEnabled: config.sqliteWalEnabled,
  incrementalVacuumEnabled: config.sqliteIncrementalVacuumEnabled,
  journalSizeLimitBytes: config.sqliteJournalSizeLimitBytes,
});

const primaryInstance = config.instances[0];
config.instances = [
  {
    ...primaryInstance,
    id: 'primary',
    name: 'Primary',
    icon: '🏢',
    lapiUrl: 'http://primary.screenshot-demo.local:8080',
  },
  {
    ...primaryInstance,
    id: 'branch',
    name: 'Branch Office',
    icon: '🏪',
    lapiUrl: 'http://branch.screenshot-demo.local:8080',
    prometheus: [],
  },
  {
    ...primaryInstance,
    id: 'edge',
    name: 'Edge',
    icon: '🛰️',
    lapiUrl: 'http://edge.screenshot-demo.local:8080',
    prometheus: [],
  },
];

function createDemoAllowlists(instanceId: string) {
  const createdAt = new Date(Date.now() - 30 * 24 * 60 * 60 * 1_000).toISOString();
  const allowlists = [
    {
      name: 'office-network',
      description: 'Office and VPN egress addresses',
      created_at: createdAt,
      updated_at: createdAt,
      console_managed: false,
      items: [
        { value: '198.51.100.0/24', description: 'Head office', created_at: createdAt },
        { value: '203.0.113.17', description: 'VPN gateway', created_at: createdAt },
        ...(instanceId === 'edge' ? [] : [{
          value: '192.0.2.44',
          description: 'Contractor access',
          created_at: createdAt,
          expiration: new Date(Date.now() + 14 * 24 * 60 * 60 * 1_000).toISOString(),
        }]),
      ],
    },
  ];
  if (instanceId === config.instances[0]?.id) {
    allowlists.push({
      name: 'uptime-monitors',
      description: 'External monitoring probes',
      created_at: createdAt,
      updated_at: createdAt,
      console_managed: true,
      items: [{ value: '2001:db8:4::/48', description: 'Monitoring provider', created_at: createdAt }],
    });
  }
  return allowlists;
}

// The cache stores decisions apart from their alerts. LAPI returns them together, and a refresh
// deletes the decisions missing from its response.
function readDemoAlerts(instanceId: string) {
  const decisions = database.getAllDecisions().filter((decision) => decision.instance_id === instanceId);
  return database.getAllAlerts()
    .map((row) => JSON.parse(row.raw_data) as { id: string | number; instance_id?: string })
    .filter((alert) => alert.instance_id === instanceId)
    .map((alert) => ({
      ...alert,
      decisions: decisions.filter((decision) => String(decision.alert_id) === String(alert.id)),
    }));
}

function createFakeLapiClient(instanceId: string) {
  return {
    hasAuthConfig: () => true,
    hasToken: () => true,
    login: async () => true,
    updateStatus: () => {},
    getStatus: () => ({
      isConnected: true,
      lastCheck: new Date().toISOString(),
      lastError: null,
      offline_since: null,
    }),
    heartbeat: async () => {},
    sendUsageMetrics: async () => {},
    fetchAlerts: async () => readDemoAlerts(instanceId),
    getAlertById: async (alertId: string | number) => readDemoAlerts(instanceId)
      .find((alert) => String(alert.id) === String(alertId)) || null,
    addDecision: async () => ({ message: 'Decision added for screenshot demo' }),
    fetchAllowlists: async () => createDemoAllowlists(instanceId),
    // Exact matches are enough for the demo; LAPI also matches addresses inside ranges.
    checkAllowlist: async (value: string) => {
      const reasons = createDemoAllowlists(instanceId).flatMap((allowlist) => allowlist.items
        .filter((item) => item.value === value)
        .map((item) => `${item.value} from ${allowlist.name} (${item.description})`));
      return reasons.length > 0 ? { allowlisted: true, reason: reasons.join(', ') } : { allowlisted: false };
    },
    deleteDecision: async () => ({ message: 'Decision deleted for screenshot demo' }),
    deleteAlert: async () => ({ message: 'Alert deleted for screenshot demo' }),
  };
};

const fakeLapiClients = new Map(config.instances.map((instance) => [
  instance.id,
  createFakeLapiClient(instance.id),
]));

const updateChecker = async () => ({
  update_available: true,
  local_version: '2026.12.4',
  remote_version: '2026.12.5',
  tag: 'latest',
  release_url: 'https://github.com/TheDuffman85/crowdsec-web-ui/releases/tag/2026.12.5',
  checked_at: new Date().toISOString(),
});

const controller = createApp({
  config,
  database,
  lapiClients: fakeLapiClients as never,
  initialCacheState: {
    isInitialized: true,
    isComplete: true,
    lastUpdate: new Date().toISOString(),
  },
  startBackgroundTasks: false,
  updateChecker,
  metricsFetchImpl: async () => new Response(demoPrometheusMetrics, {
    headers: { 'content-type': 'text/plain; version=0.0.4' },
  }),
  notificationFetchImpl: async (url) => String(url).startsWith(demoCtiPrefix)
    ? Response.json(createDemoCtiReport(decodeURIComponent(String(url).slice(demoCtiPrefix.length))))
    : new Response('ok', { status: 200 }),
  mqttOpen: async () => ({
    publish: async () => {}, subscribe: async () => () => {}, closed: new Promise(() => {}), close: async () => {},
  }),
});

await controller.statistics.run();
const { error, backlog, backfillPending } = controller.statistics.configuration().status;
if (error || backlog || backfillPending) {
  throw new Error(error || 'Screenshot statistics backfill did not finish');
}

const server = serve({
  fetch: controller.fetch,
  hostname: '127.0.0.1',
  port: controller.config.port,
});

console.log(`Screenshot demo backend running at http://127.0.0.1:${controller.config.port}/`);

function shutdown() {
  controller.stopBackgroundTasks();
  server.close(() => {
    database.close();
  });
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
