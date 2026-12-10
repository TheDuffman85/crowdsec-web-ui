export interface LoadTestFleetMetricsOptions {
  bouncers: number;
  machines: number;
  seed: number;
  now: number;
}

const BOUNCER_KINDS = ['firewall', 'nginx', 'traefik', 'haproxy', 'caddy'] as const;
const FLEET_SCENARIO_COUNT = 30;
// Reasons as CrowdSec 1.8.3 and the hub's bot-challenge appsec-configs emit them.
const CHALLENGE_EXEMPT_REASONS = ['static', 'googlebot', 'bingbot', 'feeds', 'uptimerobot'] as const;
const CHALLENGE_PROTOCOL_REASONS = ['pow', 'hmac', 'ticket'] as const;
const CHALLENGE_COOKIE_REASONS = ['epoch', 'signature'] as const;
// RejectSubmission("request score " + string(RequestScore())) yields one reason per score.
const CHALLENGE_REJECTED_SCORES = 8;

function hash32(value: number, seed: number): number {
  let next = Math.imul(value ^ seed, 0x45d9f3b);
  next ^= next >>> 16;
  next = Math.imul(next, 0x45d9f3b);
  next ^= next >>> 16;
  return next >>> 0;
}

function padIndex(index: number, total: number): string {
  return String(index + 1).padStart(String(total).length, '0');
}

/** The bot-detection challenge funnel of one AppSec listener; solved = submitted - rejected. */
function challengeMetrics(labels: string, name: string, value: number, granted: boolean): string[] {
  const lines: string[] = [];
  const requested = 200 + (value % 20_000);
  const submitted = Math.floor(requested * (0.6 + ((value >>> 4) % 30) / 100));
  let rejected = 0;
  for (let index = 0; index < CHALLENGE_REJECTED_SCORES; index += 1) {
    const count = 1 + (hash32(index, value) % Math.max(1, Math.floor(submitted / 40)));
    lines.push(`cs_appsec_challenge_rejected_total{${labels},kind="submission",reason="request score ${75 + index * 15}"} ${count}`);
    rejected += count;
  }
  CHALLENGE_PROTOCOL_REASONS.forEach((reason, index) => {
    const count = hash32(index + 100, value) % Math.max(1, Math.floor(submitted / 100));
    lines.push(`cs_appsec_challenge_rejected_total{${labels},kind="protocol",reason="${reason}"} ${count}`);
    rejected += count;
  });
  CHALLENGE_COOKIE_REASONS.forEach((reason, index) => {
    lines.push(`cs_appsec_challenge_rejected_total{${labels},kind="cookie",reason="${reason}"} ${hash32(index + 200, value) % 50}`);
  });
  CHALLENGE_EXEMPT_REASONS.forEach((reason, index) => {
    lines.push(`cs_appsec_challenge_exempt_total{${labels},reason="${reason}"} ${hash32(index + 300, value) % (requested * 2)}`);
  });
  lines.push(`cs_appsec_challenge_requested_total{${labels}} ${requested}`);
  lines.push(`cs_appsec_challenge_submitted_total{${labels}} ${submitted}`);
  lines.push(`cs_appsec_challenge_accepted_total{${labels},kind="solved",reason=""} ${Math.max(0, submitted - rejected)}`);
  // An operator-supplied GrantChallengeCookie reason, long enough to truncate.
  if (granted) {
    lines.push(`cs_appsec_challenge_accepted_total{${labels},kind="granted",reason="${name} checkout partner integration allowlist"} ${1 + (value >>> 16) % 40}`);
  }
  return lines;
}

// Synthetic per-component LAPI counters for a central LAPI with many remote
// log processors and remediation components (issue #561). Heartbeat
// timestamps are relative to `now`, so the generated fleet always contains
// online, stale, and timestamp-less machines. Each machine also contributes
// a parser source, parser nodes, and parser timing; every third machine an
// AppSec listener with bot detection and every fourth a whitelist, and any
// machines add a fixed set of scenarios, so every list on the Metrics page
// exceeds its collapsed row count.
export function buildLoadTestFleetMetrics(options: LoadTestFleetMetricsOptions): string {
  const lines: string[] = [];
  const nowSeconds = options.now / 1_000;

  for (let index = 0; index < options.bouncers; index += 1) {
    const value = hash32(index, options.seed);
    const kind = BOUNCER_KINDS[value % BOUNCER_KINDS.length];
    const name = `${kind}-node-${padIndex(index, options.bouncers)}`;
    const requests = 50 + (value % 2_000);
    const mode = (value >>> 8) % 3;
    if (mode !== 1) {
      lines.push(`cs_lapi_bouncer_requests_total{bouncer="${name}",route="/v1/decisions/stream",method="GET"} ${requests}`);
    }
    if (mode !== 0) {
      const liveRequests = Math.max(1, Math.floor(requests / 2));
      const nonEmpty = (value >>> 16) % Math.max(1, Math.floor(liveRequests / 10));
      lines.push(`cs_lapi_bouncer_requests_total{bouncer="${name}",route="/v1/decisions",method="GET"} ${liveRequests}`);
      lines.push(`cs_lapi_decisions_ok_total{bouncer="${name}"} ${nonEmpty}`);
      lines.push(`cs_lapi_decisions_ko_total{bouncer="${name}"} ${liveRequests - nonEmpty}`);
    }
  }

  for (let index = 0; index < options.machines; index += 1) {
    const value = hash32(index + 1_000_000, options.seed);
    const name = `agent-${padIndex(index, options.machines)}`;
    const heartbeats = 10 + (value % 3_000);
    const alerts = (value >>> 8) % 200;
    const status = index % 10;
    lines.push(`cs_lapi_machine_requests_total{machine="${name}",route="/v1/heartbeat",method="GET"} ${heartbeats}`);
    if (alerts > 0) {
      lines.push(`cs_lapi_machine_requests_total{machine="${name}",route="/v1/alerts",method="POST"} ${alerts}`);
    }
    lines.push(`cs_lapi_machine_requests_total{machine="${name}",route="/v1/watchers/login",method="POST"} ${1 + (value >>> 16) % 20}`);
    // 70% online, 20% stale, 10% without a heartbeat timestamp.
    if (status < 7) {
      lines.push(`cs_machines_last_heartbeat_timestamp{machine="${name}"} ${(nowSeconds - (value % 60)).toFixed(3)}`);
    } else if (status < 9) {
      lines.push(`cs_machines_last_heartbeat_timestamp{machine="${name}"} ${(nowSeconds - 900 - (value % 86_400)).toFixed(3)}`);
    }

    const source = `/var/log/${name}/auth.log`;
    const sourceLabels = `source="${source}",type="file"`;
    const read = 1_000 + (value % 50_000);
    const unparsed = (value >>> 4) % Math.max(1, Math.floor(read / 20));
    const parsed = read - unparsed;
    lines.push(`cs_filesource_hits_total{source="${source}"} ${read}`);
    lines.push(`cs_parser_hits_total{${sourceLabels}} ${read}`);
    lines.push(`cs_parser_hits_ok_total{${sourceLabels}} ${parsed}`);
    lines.push(`cs_parser_hits_ko_total{${sourceLabels}} ${unparsed}`);
    lines.push(`cs_node_hits_total{name="crowdsecurity/syslog-logs",stage="s00-raw",${sourceLabels}} ${read}`);
    lines.push(`cs_node_hits_ok_total{name="crowdsecurity/syslog-logs",stage="s00-raw",${sourceLabels}} ${read}`);
    lines.push(`cs_node_hits_ko_total{name="crowdsecurity/syslog-logs",stage="s00-raw",${sourceLabels}} 0`);
    lines.push(`cs_node_hits_total{name="crowdsecurity/sshd-logs",stage="s01-parse",${sourceLabels}} ${read}`);
    lines.push(`cs_node_hits_ok_total{name="crowdsecurity/sshd-logs",stage="s01-parse",${sourceLabels}} ${parsed}`);
    lines.push(`cs_node_hits_ko_total{name="crowdsecurity/sshd-logs",stage="s01-parse",${sourceLabels}} ${unparsed}`);
    lines.push(`cs_parsing_time_seconds_count{${sourceLabels}} ${read}`);
    lines.push(`cs_parsing_time_seconds_sum{${sourceLabels}} ${(read * (0.0002 + ((value >>> 12) % 50) / 10_000)).toFixed(6)}`);

    if (index % 3 === 0) {
      const appsecRequests = 100 + ((value >>> 6) % 20_000);
      lines.push(`cs_appsec_reqs_total{source="${name}:7422",appsec_engine="appsec"} ${appsecRequests}`);
      lines.push(`cs_appsec_block_total{source="${name}:7422",appsec_engine="appsec"} ${(value >>> 10) % Math.max(1, Math.floor(appsecRequests / 10))}`);
      // Every other AppSec listener (machines 0, 6, 12, ...) also grants cookies by operator reason.
      lines.push(...challengeMetrics(`source="${name}:7422",appsec_engine="appsec"`, name, hash32(index + 3_000_000, options.seed), index % 2 === 0));
    }

    if (index % 4 === 0) {
      const whitelistLabels = `name="loadtest/${name}-allowlist",reason="${name} trusted ranges",${sourceLabels},stage="s02-enrich"`;
      const hits = 10 + ((value >>> 14) % 5_000);
      lines.push(`cs_node_wl_hits_total{${whitelistLabels}} ${hits}`);
      lines.push(`cs_node_wl_hits_ok_total{${whitelistLabels}} ${Math.floor(hits / 3)}`);
    }
  }

  if (options.machines > 0) {
    for (let index = 0; index < FLEET_SCENARIO_COUNT; index += 1) {
      const value = hash32(index + 2_000_000, options.seed);
      const name = `loadtest/fleet-scenario-${padIndex(index, FLEET_SCENARIO_COUNT)}`;
      const instantiations = 10 + (value % 5_000);
      lines.push(`cs_buckets{name="${name}"} ${value % 20}`);
      lines.push(`cs_bucket_instantiation_total{name="${name}"} ${instantiations}`);
      const pouredFrom = `agent-${padIndex(index % options.machines, options.machines)}`;
      lines.push(`cs_bucket_poured_total{name="${name}",source="/var/log/${pouredFrom}/auth.log",type="file"} ${instantiations * 3}`);
      lines.push(`cs_bucket_overflowed_total{name="${name}"} ${(value >>> 8) % Math.max(1, Math.floor(instantiations / 10))}`);
      lines.push(`cs_bucket_underflowed_total{name="${name}"} ${Math.floor(instantiations / 2)}`);
      lines.push(`cs_bucket_canceled_total{name="${name}"} 0`);
    }
  }

  return lines.length > 0 ? `${lines.join('\n')}\n` : '';
}
