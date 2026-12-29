import { describe, expect, test } from 'vitest';
import { parsePrometheusText, summarizeCrowdsecMetrics } from '../../metrics';

describe('CrowdSec Prometheus metrics parsing', () => {
  test('summarizes bouncer, machine, and parser metrics', () => {
    const samples = parsePrometheusText(`
# HELP cs_lapi_bouncer_requests_total number of calls
# TYPE cs_lapi_bouncer_requests_total counter
cs_lapi_bouncer_requests_total{bouncer="firewall",route="/v1/decisions",method="GET"} 12
cs_lapi_bouncer_requests_total{bouncer="firewall",route="/v1/decisions/stream",method="GET"} 4
cs_lapi_bouncer_requests_total{bouncer="nginx",route="/v1/decisions",method="GET"} 6
cs_lapi_decisions_ok_total{bouncer="firewall"} 10
cs_lapi_decisions_ko_total{bouncer="firewall"} 2
cs_lapi_machine_requests_total{machine="edge-1",route="/v1/alerts",method="POST"} 5
cs_lapi_machine_requests_total{machine="edge-1",route="/v1/watchers/login",method="POST"} 1
cs_lapi_request_duration_seconds_count{endpoint="/v1/alerts",method="POST"} 4
cs_lapi_request_duration_seconds_sum{endpoint="/v1/alerts",method="POST"} 0.8
cs_appsec_reqs_total{source="0.0.0.0:7422",appsec_engine="appsec"} 100
cs_appsec_block_total{source="0.0.0.0:7422",appsec_engine="appsec"} 7
cs_filesource_hits_total{source="/var/log/auth.log"} 110
cs_parser_hits_total{source="/var/log/auth.log",type="syslog"} 100
cs_parser_hits_ok_total{source="/var/log/auth.log",type="syslog",acquis_type="file"} 95
cs_parser_hits_ko_total{source="/var/log/auth.log",type="syslog",acquis_type="file"} 5
cs_bucket_poured_total{name="crowdsecurity/ssh-bf",source="/var/log/auth.log",type="syslog"} 40
cs_node_wl_hits_ok_total{name="crowdsecurity/whitelists",source="/var/log/auth.log",type="syslog",reason="private",stage="s02-enrich",acquis_type="file"} 3
cs_node_wl_hits_total{name="crowdsecurity/whitelists",source="/var/log/auth.log",type="syslog",reason="private",stage="s02-enrich",acquis_type="file"} 12
cs_node_hits_total{name="crowdsecurity/sshd-logs",source="/var/log/auth.log",type="syslog",stage="s01-parse",acquis_type="file"} 80
cs_node_hits_ok_total{name="crowdsecurity/sshd-logs",source="/var/log/auth.log",type="syslog",stage="s01-parse",acquis_type="file"} 78
cs_node_hits_ko_total{name="crowdsecurity/sshd-logs",source="/var/log/auth.log",type="syslog",stage="s01-parse",acquis_type="file"} 2
cs_node_hits_total{name="child-crowdsecurity/sshd-logs",source="/var/log/auth.log",type="syslog",stage="s01-parse",acquis_type="file"} 30
cs_node_hits_ok_total{name="child-crowdsecurity/sshd-logs",source="/var/log/auth.log",type="syslog",stage="s01-parse",acquis_type="file"} 10
cs_node_hits_ko_total{name="child-crowdsecurity/sshd-logs",source="/var/log/auth.log",type="syslog",stage="s01-parse",acquis_type="file"} 20
cs_parsing_time_seconds_count{source="/var/log/auth.log",type="syslog"} 100
cs_parsing_time_seconds_sum{source="/var/log/auth.log",type="syslog"} 0.25
`);

    const summary = summarizeCrowdsecMetrics(samples);

    expect(summary.totals).toMatchObject({
      bouncerRequests: 22,
      machineRequests: 6,
      appsecRequests: 100,
      appsecBlocked: 7,
      parserProcessed: 100,
      parserOk: 95,
      parserKo: 5,
      parserSuccessRate: 0.95,
      parserAverageSeconds: 0.0025,
      whitelistHits: 12,
      whitelisted: 3,
    });
    expect(summary.bouncers[0]).toMatchObject({
      name: 'firewall',
      requests: 16,
      topRoute: '/v1/decisions',
      topMethod: 'GET',
      decisionsOk: 10,
      decisionsKo: 2,
    });
    expect(summary.machines[0]).toMatchObject({
      name: 'edge-1',
      requests: 6,
      topRoute: '/v1/alerts',
      topMethod: 'POST',
    });
    expect(summary.parserSources[0]).toMatchObject({
      source: '/var/log/auth.log',
      type: 'syslog',
      acquisTypes: ['file'],
      linesRead: 110,
      processed: 100,
      parsedOk: 95,
      parsedKo: 5,
      pouredToBucket: 40,
      whitelisted: 3,
      successRate: 0.95,
    });
    expect(summary.whitelists[0]).toMatchObject({
      name: 'crowdsecurity/whitelists',
      reason: 'private',
      hits: 12,
      whitelisted: 3,
    });
    expect(summary.parserNodes[0]).toMatchObject({
      name: 'crowdsecurity/sshd-logs',
      stage: 's01-parse',
      processed: 80,
      parsedOk: 78,
      parsedKo: 2,
      isChild: false,
      successRate: 0.975,
    });
    expect(summary.parserNodes.find((node) => node.name === 'child-crowdsecurity/sshd-logs')).toMatchObject({
      isChild: true,
      processed: 30,
      parsedOk: 10,
      parsedKo: 20,
      successRate: 10 / 30,
    });
    expect(summary.parserTimings[0]).toMatchObject({
      source: '/var/log/auth.log',
      type: 'syslog',
      count: 100,
      averageSeconds: 0.0025,
    });
    expect(summary.lapiRoutes?.[0]).toMatchObject({
      method: 'POST',
      route: '/v1/alerts',
      requests: 4,
      averageSeconds: 0.2,
    });
    expect(summary.appsecEngines?.[0]).toMatchObject({
      engine: 'appsec',
      source: '0.0.0.0:7422',
      requests: 100,
      blocked: 7,
      blockRate: 0.07,
    });
    // Without bot detection CrowdSec exposes no challenge counters.
    expect(summary.appsecChallenges).toEqual([]);
  });

  test('merges parser node counters that CrowdSec splits across stages', () => {
    // Captured from CrowdSec v1.8.3. A nested node with `onsuccess: next_stage` advances the event,
    // so the parent's success is labelled with the following stage.
    const { parserNodes } = summarizeCrowdsecMetrics(parsePrometheusText(`
cs_node_hits_ko_total{acquis_type="apache2",name="child-crowdsecurity/apache2-logs",source="/logs/apache2.log",stage="s01-parse",type="file"} 60
cs_node_hits_ko_total{acquis_type="apache2",name="crowdsecurity/apache2-logs",source="/logs/apache2.log",stage="s01-parse",type="file"} 10
cs_node_hits_ko_total{acquis_type="nginx",name="child-crowdsecurity/nginx-logs",source="/logs/nginx.log",stage="s01-parse",type="file"} 90
cs_node_hits_ko_total{acquis_type="nginx",name="crowdsecurity/nginx-logs",source="/logs/nginx.log",stage="s01-parse",type="file"} 10
cs_node_hits_ko_total{acquis_type="npmplus",name="ZoeyVid/npmplus-logs",source="/logs/npmplus.log",stage="s01-parse",type="file"} 20
cs_node_hits_ko_total{acquis_type="npmplus",name="child-ZoeyVid/npmplus-logs",source="/logs/npmplus.log",stage="s01-parse",type="file"} 100
cs_node_hits_ok_total{acquis_type="apache2",name="child-child-crowdsecurity/apache2-logs",source="/logs/apache2.log",stage="s01-parse",type="file"} 40
cs_node_hits_ok_total{acquis_type="apache2",name="child-crowdsecurity/apache2-logs",source="/logs/apache2.log",stage="s01-parse",type="file"} 90
cs_node_hits_ok_total{acquis_type="apache2",name="child-crowdsecurity/apache2-logs",source="/logs/apache2.log",stage="s02-enrich",type="file"} 40
cs_node_hits_ok_total{acquis_type="apache2",name="crowdsecurity/apache2-logs",source="/logs/apache2.log",stage="s02-enrich",type="file"} 130
cs_node_hits_ok_total{acquis_type="nginx",name="child-child-crowdsecurity/nginx-logs",source="/logs/nginx.log",stage="s01-parse",type="file"} 30
cs_node_hits_ok_total{acquis_type="nginx",name="child-crowdsecurity/nginx-logs",source="/logs/nginx.log",stage="s01-parse",type="file"} 90
cs_node_hits_ok_total{acquis_type="nginx",name="crowdsecurity/nginx-logs",source="/logs/nginx.log",stage="s01-parse",type="file"} 60
cs_node_hits_ok_total{acquis_type="nginx",name="crowdsecurity/nginx-logs",source="/logs/nginx.log",stage="s02-enrich",type="file"} 30
cs_node_hits_ok_total{acquis_type="npmplus",name="ZoeyVid/npmplus-logs",source="/logs/npmplus.log",stage="s02-enrich",type="file"} 80
cs_node_hits_ok_total{acquis_type="npmplus",name="child-ZoeyVid/npmplus-logs",source="/logs/npmplus.log",stage="s01-parse",type="file"} 80
cs_node_hits_total{acquis_type="apache2",name="child-child-crowdsecurity/apache2-logs",source="/logs/apache2.log",stage="s01-parse",type="file"} 40
cs_node_hits_total{acquis_type="apache2",name="child-crowdsecurity/apache2-logs",source="/logs/apache2.log",stage="s01-parse",type="file"} 190
cs_node_hits_total{acquis_type="apache2",name="crowdsecurity/apache2-logs",source="/logs/apache2.log",stage="s01-parse",type="file"} 140
cs_node_hits_total{acquis_type="nginx",name="child-child-crowdsecurity/nginx-logs",source="/logs/nginx.log",stage="s01-parse",type="file"} 30
cs_node_hits_total{acquis_type="nginx",name="child-crowdsecurity/nginx-logs",source="/logs/nginx.log",stage="s01-parse",type="file"} 180
cs_node_hits_total{acquis_type="nginx",name="crowdsecurity/nginx-logs",source="/logs/nginx.log",stage="s01-parse",type="file"} 100
cs_node_hits_total{acquis_type="npmplus",name="ZoeyVid/npmplus-logs",source="/logs/npmplus.log",stage="s01-parse",type="file"} 100
cs_node_hits_total{acquis_type="npmplus",name="child-ZoeyVid/npmplus-logs",source="/logs/npmplus.log",stage="s01-parse",type="file"} 180
`));

    // Expected counts are the ones `cscli metrics show parsers` reports for the same run.
    const rows = parserNodes.map((node) => [node.name, node.stage, node.processed, node.parsedOk, node.parsedKo, node.successRate]);
    expect(rows).toHaveLength(8);
    expect(rows).toEqual(expect.arrayContaining([
      ['ZoeyVid/npmplus-logs', 's01-parse', 100, 80, 20, 80 / 100],
      ['child-ZoeyVid/npmplus-logs', 's01-parse', 180, 80, 100, 80 / 180],
      ['crowdsecurity/nginx-logs', 's01-parse', 100, 90, 10, 90 / 100],
      ['child-crowdsecurity/nginx-logs', 's01-parse', 180, 90, 90, 90 / 180],
      ['child-child-crowdsecurity/nginx-logs', 's01-parse', 30, 30, 0, 1],
      ['crowdsecurity/apache2-logs', 's01-parse', 140, 130, 10, 130 / 140],
      ['child-crowdsecurity/apache2-logs', 's01-parse', 190, 130, 60, 130 / 190],
      ['child-child-crowdsecurity/apache2-logs', 's01-parse', 40, 40, 0, 1],
    ]));
  });

  test('keeps parser nodes of different endpoints, sources, and acquisition types separate when merging stages', () => {
    const nodeSamples = (sourceId: string, source: string, acquisType: string, processed: number, ok: number) => parsePrometheusText(`
cs_node_hits_ok_total{acquis_type="${acquisType}",name="ZoeyVid/npmplus-logs",source="${source}",stage="s02-enrich",type="file"} ${ok}
cs_node_hits_total{acquis_type="${acquisType}",name="ZoeyVid/npmplus-logs",source="${source}",stage="s01-parse",type="file"} ${processed}
`).map((sample) => ({ ...sample, source_id: sourceId }));

    const { parserNodes } = summarizeCrowdsecMetrics([
      ...nodeSamples('agent-1', '/logs/a.log', 'npmplus', 40, 40),
      ...nodeSamples('agent-2', '/logs/a.log', 'npmplus', 30, 15),
      ...nodeSamples('agent-1', '/logs/b.log', 'npmplus', 20, 5),
      ...nodeSamples('agent-1', '/logs/a.log', 'npmplus-custom', 10, 1),
    ]);

    expect(parserNodes.map((node) => [node.source_id, node.source, node.acquisType, node.stage, node.processed, node.parsedOk])).toEqual([
      ['agent-1', '/logs/a.log', 'npmplus', 's01-parse', 40, 40],
      ['agent-2', '/logs/a.log', 'npmplus', 's01-parse', 30, 15],
      ['agent-1', '/logs/b.log', 'npmplus', 's01-parse', 20, 5],
      ['agent-1', '/logs/a.log', 'npmplus-custom', 's01-parse', 10, 1],
    ]);
  });

  test('reports the earliest stage when a later stage is aggregated first', () => {
    // Without a hits sample, the s02-enrich success creates the node before the s01-parse failure is read.
    const { parserNodes } = summarizeCrowdsecMetrics(parsePrometheusText(`
cs_node_hits_ok_total{acquis_type="npmplus",name="ZoeyVid/npmplus-logs",source="/logs/npmplus.log",stage="s02-enrich",type="file"} 3
cs_node_hits_ko_total{acquis_type="npmplus",name="ZoeyVid/npmplus-logs",source="/logs/npmplus.log",stage="s01-parse",type="file"} 1
`));

    expect(parserNodes).toHaveLength(1);
    expect(parserNodes[0]).toMatchObject({ stage: 's01-parse', processed: 0, parsedOk: 3, parsedKo: 1, successRate: 0.75 });
  });

  test('summarizes the AppSec bot-detection challenge funnel per engine', () => {
    const summary = summarizeCrowdsecMetrics(parsePrometheusText(`
cs_appsec_challenge_requested_total{source="10.0.0.2",appsec_engine="web"} 120
cs_appsec_challenge_submitted_total{source="10.0.0.2",appsec_engine="web"} 90
cs_appsec_challenge_accepted_total{source="10.0.0.2",appsec_engine="web",kind="solved",reason=""} 70
cs_appsec_challenge_accepted_total{source="10.0.0.2",appsec_engine="web",kind="granted",reason="trusted-partner"} 3
cs_appsec_challenge_rejected_total{source="10.0.0.2",appsec_engine="web",kind="protocol",reason="pow_invalid"} 4
cs_appsec_challenge_rejected_total{source="10.0.0.2",appsec_engine="web",kind="submission",reason="request score 115"} 15
cs_appsec_challenge_rejected_total{source="10.0.0.2",appsec_engine="web",kind="submission",reason="webdriver"} 1
cs_appsec_challenge_rejected_total{source="10.0.0.2",appsec_engine="web",kind="cookie",reason="expired"} 2
cs_appsec_challenge_rejected_total{source="10.0.0.2",appsec_engine="web",kind="other",reason="ignored"} 9
cs_appsec_challenge_exempt_total{source="10.0.0.2",appsec_engine="web",reason="static"} 40
cs_appsec_challenge_requested_total{source="10.0.0.3",appsec_engine="api"} 5
cs_appsec_challenge_kepoch_generated_total 12
`));

    expect(summary.appsecChallenges).toEqual([
      {
        engine: 'web',
        source: '10.0.0.2',
        requested: 120,
        submitted: 90,
        solved: 70,
        granted: 3,
        exempt: 40,
        rejectedProtocol: 4,
        rejectedSubmission: 16,
        rejectedCookie: 2,
        reasons: [
          { kind: 'exempt', reason: 'static', count: 40 },
          { kind: 'submission', reason: 'request score 115', count: 15 },
          { kind: 'protocol', reason: 'pow_invalid', count: 4 },
          { kind: 'granted', reason: 'trusted-partner', count: 3 },
          { kind: 'cookie', reason: 'expired', count: 2 },
          { kind: 'submission', reason: 'webdriver', count: 1 },
        ],
      },
      expect.objectContaining({ engine: 'api', source: '10.0.0.3', requested: 5, reasons: [] }),
    ]);
    // Challenges are not blocks: the AppSec engine counters stay untouched.
    expect(summary.totals).toMatchObject({ appsecRequests: 0, appsecBlocked: 0 });
  });

  test('separates log processor activity, identifies bouncer mode, and includes scenarios', () => {
    const summary = summarizeCrowdsecMetrics(parsePrometheusText(`
cs_info{version="v1.7.8"} 1
process_start_time_seconds 1782813600
cs_active_decisions{reason="ssh",origin="crowdsec",action="ban"} 4
cs_alerts{reason="ssh"} 3
cs_lapi_bouncer_requests_total{bouncer="stream-firewall",route="/v1/decisions/stream",method="GET"} 20
cs_lapi_machine_requests_total{machine="processor-1",route="/v1/alerts",method="POST"} 7
cs_lapi_machine_requests_total{machine="processor-1",route="/v1/heartbeat",method="GET"} 5
cs_lapi_machine_requests_total{machine="processor-1",route="/v1/watchers/login",method="POST"} 1
cs_machines_last_heartbeat_timestamp{machine="processor-1"} 1782813660
cs_lapi_route_requests_total{route="/v1/alerts",method="POST"} 7
cs_lapi_request_duration_seconds_count{endpoint="/v1/alerts",method="POST"} 7
cs_lapi_request_duration_seconds_sum{endpoint="/v1/alerts",method="POST"} 0.7
cs_buckets{name="crowdsecurity/ssh-bf"} 2
cs_bucket_instantiation_total{name="crowdsecurity/ssh-bf"} 8
cs_bucket_overflowed_total{name="crowdsecurity/ssh-bf"} 3
cs_bucket_underflowed_total{name="crowdsecurity/ssh-bf"} 1
cs_bucket_canceled_total{name="crowdsecurity/ssh-bf"} 1
cs_bucket_poured_total{name="crowdsecurity/ssh-bf",source="/var/log/auth.log",type="syslog"} 12
`));

    expect(summary.crowdsecVersion).toBe('v1.7.8');
    expect(summary.crowdsecStartedAt).toBe(new Date(1782813600 * 1000).toISOString());
    expect(summary.totals).toMatchObject({
      machineRequests: 13,
      machineAlertRequests: 7,
      machineHeartbeatRequests: 5,
      activeDecisions: 4,
      alerts: 3,
    });
    expect(summary.bouncers[0]).toMatchObject({
      name: 'stream-firewall',
      mode: 'stream',
      requests: 20,
    });
    expect(summary.machines[0]).toMatchObject({
      name: 'processor-1',
      requests: 13,
      alertRequests: 7,
      heartbeatRequests: 5,
      lastHeartbeatAt: new Date(1782813660 * 1000).toISOString(),
      otherRequests: 1,
    });
    expect(summary.lapiRoutes?.[0]).toMatchObject({
      method: 'POST',
      route: '/v1/alerts',
      requests: 7,
    });
    expect(summary.lapiRoutes?.[0].averageSeconds).toBeCloseTo(0.1);
    expect(summary.scenarios?.[0]).toMatchObject({
      name: 'crowdsecurity/ssh-bf',
      current: 2,
      instantiations: 8,
      overflows: 3,
      underflows: 1,
      canceled: 1,
      poured: 12,
    });
  });

  test('supports legacy scenario metrics, returns every machine beyond the row limit, and joins invalid routes', () => {
    const machineSamples = Array.from({ length: 13 }, (_, index) => {
      const requests = index + 1;
      return `cs_lapi_machine_requests_total{machine="machine-${index}",route="/v1/alerts",method="POST"} ${requests}`;
    });
    const summary = summarizeCrowdsecMetrics(parsePrometheusText(`
cs_bucket_created_total{name="crowdsecurity/ssh-bf"} 8
${machineSamples.join('\n')}
cs_lapi_route_requests_total{route="invalid-endpoint",method="GET"} 1
cs_lapi_request_duration_seconds_count{endpoint="",method="GET"} 1
cs_lapi_request_duration_seconds_sum{endpoint="",method="GET"} 0.1
`));

    expect(summary.scenarios).toEqual([expect.objectContaining({
      name: 'crowdsecurity/ssh-bf',
      instantiations: 8,
    })]);
    expect(summary.machines).toHaveLength(13);
    expect(summary.machines[0].name).toBe('machine-12');
    expect(summary.machines[12].name).toBe('machine-0');
    expect(summary.totals).toMatchObject({
      machineRequests: 91,
      machineAlertRequests: 91,
      machineHeartbeatRequests: 0,
    });
    expect(summary.lapiRoutes).toEqual([{
      method: 'GET',
      route: 'invalid-endpoint',
      requests: 1,
      averageSeconds: 0.1,
    }]);
  });

  test('returns every bouncer and machine of a large fleet ordered by activity, then name', () => {
    const bouncerSamples = Array.from({ length: 40 }, (_, index) => (
      `cs_lapi_bouncer_requests_total{bouncer="bouncer-${String(index).padStart(2, '0')}",route="/v1/decisions/stream",method="GET"} ${index < 20 ? 10 : 5}`
    ));
    const machineSamples = Array.from({ length: 45 }, (_, index) => (
      `cs_lapi_machine_requests_total{machine="agent-${String(44 - index).padStart(2, '0')}",route="/v1/heartbeat",method="GET"} 3`
    ));
    const summary = summarizeCrowdsecMetrics(parsePrometheusText(`${bouncerSamples.join('\n')}\n${machineSamples.join('\n')}\n`));

    expect(summary.bouncers).toHaveLength(40);
    expect(summary.bouncers.slice(0, 2).map((bouncer) => bouncer.name)).toEqual(['bouncer-00', 'bouncer-01']);
    expect(summary.bouncers[20].name).toBe('bouncer-20');
    expect(summary.machines).toHaveLength(45);
    expect(summary.machines.map((machine) => machine.name)).toEqual(
      Array.from({ length: 45 }, (_, index) => `agent-${String(index).padStart(2, '0')}`),
    );
    expect(summary.totals.bouncerRequests).toBe(20 * 10 + 20 * 5);
  });

  test('returns every list row and computes totals from all rows', () => {
    const lines = Array.from({ length: 20 }, (_, index) => [
      `cs_appsec_reqs_total{source="10.0.0.${index}:7422",appsec_engine="appsec"} 10`,
      `cs_appsec_block_total{source="10.0.0.${index}:7422",appsec_engine="appsec"} 1`,
      `cs_node_wl_hits_total{name="wl-${index}",reason="trusted",source="/var/log/app-${index}.log",type="file"} 10`,
      `cs_node_wl_hits_ok_total{name="wl-${index}",reason="trusted",source="/var/log/app-${index}.log",type="file"} 2`,
      `cs_bucket_instantiation_total{name="scenario-${index}"} 5`,
      `cs_node_hits_total{name="parser-${index}",stage="s01-parse",source="/var/log/auth.log",type="file"} 7`,
      `cs_parser_hits_total{source="/var/log/app-${index}.log",type="file"} 3`,
      `cs_parsing_time_seconds_count{source="/var/log/app-${index}.log",type="file"} 3`,
      `cs_parsing_time_seconds_sum{source="/var/log/app-${index}.log",type="file"} 0.003`,
      `cs_lapi_route_requests_total{route="/v1/route-${index}",method="GET"} 4`,
    ]).flat();
    const summary = summarizeCrowdsecMetrics(parsePrometheusText(`${lines.join('\n')}\n`));

    expect(summary.appsecEngines).toHaveLength(20);
    expect(summary.whitelists).toHaveLength(20);
    expect(summary.scenarios).toHaveLength(20);
    expect(summary.parserNodes).toHaveLength(20);
    expect(summary.parserSources).toHaveLength(20);
    expect(summary.parserTimings).toHaveLength(20);
    expect(summary.lapiRoutes).toHaveLength(20);
    expect(summary.totals).toMatchObject({
      appsecRequests: 200,
      appsecBlocked: 20,
      whitelistHits: 200,
      whitelisted: 40,
    });
  });

  test('aggregates totals while preserving source identity and source-local fallbacks', () => {
    const sourceOne = parsePrometheusText(`
cs_parser_hits_total{source="journalctl",type="syslog"} 10
cs_parser_hits_ok_total{source="journalctl",type="syslog"} 9
cs_parsing_time_seconds_count{source="journalctl",type="syslog"} 10
cs_parsing_time_seconds_sum{source="journalctl",type="syslog"} 0.1
cs_bucket_instantiation_total{name="crowdsecurity/ssh-bf"} 3
cs_active_decisions{reason="ssh"} 2
`).map((sample) => ({ ...sample, source_id: 'primary:agent-1' }));
    const sourceTwo = parsePrometheusText(`
cs_parser_hits_total{source="journalctl",type="syslog"} 30
cs_parser_hits_ok_total{source="journalctl",type="syslog"} 24
cs_parsing_time_seconds_count{source="journalctl",type="syslog"} 30
cs_parsing_time_seconds_sum{source="journalctl",type="syslog"} 0.6
cs_bucket_created_total{name="crowdsecurity/ssh-bf"} 7
cs_active_decisions{reason="ssh"} 5
`).map((sample) => ({ ...sample, source_id: 'secondary:agent-2' }));

    const summary = summarizeCrowdsecMetrics([...sourceOne, ...sourceTwo]);

    expect(summary.totals).toMatchObject({
      activeDecisions: 7,
      parserProcessed: 40,
      parserOk: 33,
    });
    expect(summary.totals.parserAverageSeconds).toBeCloseTo(0.0175);
    expect(summary.parserSources).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_id: 'primary:agent-1', source: 'journalctl', processed: 10 }),
      expect.objectContaining({ source_id: 'secondary:agent-2', source: 'journalctl', processed: 30 }),
    ]));
    expect(summary.scenarios).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_id: 'primary:agent-1', instantiations: 3 }),
      expect.objectContaining({ source_id: 'secondary:agent-2', instantiations: 7 }),
    ]));
  });

});
