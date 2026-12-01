// Benchmarks and checks how a running load-test server handles blocklist
// importer alerts whose source is a placeholder address (0.0.0.0 or ::).
// Run it against `./run.sh loadtest blocklist-placeholders` with authentication
// disabled, after bootstrap has finished.
import { performance } from 'node:perf_hooks';

const baseUrl = (process.env.LOADTEST_BASE_URL || `http://127.0.0.1:${process.env.LOADTEST_BACKEND_PORT || 3000}`).replace(/\/$/, '');
const scopeId = process.env.LOADTEST_BENCHMARK_INSTANCE || 'default';
const samples = Number(process.env.LOADTEST_BENCHMARK_SAMPLES || 5);
const coldLimitMs = Number(process.env.LOADTEST_PLACEHOLDER_COLD_LIMIT_MS || 2_000);
const warmLimitMs = Number(process.env.LOADTEST_PLACEHOLDER_WARM_LIMIT_MS || 500);
const statisticsLimitMs = Number(process.env.LOADTEST_PLACEHOLDER_STATISTICS_LIMIT_MS || 5_000);
const PLACEHOLDERS = new Set(['0.0.0.0', '0.0.0.0/0', '0.0.0.0/32', '::', '::/0', '::/128']);
const isPlaceholder = (value) => typeof value === 'string' && PLACEHOLDERS.has(value.trim().toLowerCase());

const scopes = [[`Scoped (${scopeId})`, scopeId], ['Combined', 'all']];
const alertsPath = (instance, query) => `/api/alerts?${new URLSearchParams({
  paginated: 'true', page: '1', page_size: '50', include_decisions: 'false', instance, ...(query === undefined ? {} : { q: query }),
})}`;
const facetPath = (instance) => `/api/alerts/facets?${new URLSearchParams({ field: 'ip', instance, limit: '10' })}`;
const dashboardPath = (instance) => `/api/dashboard/stats?${new URLSearchParams({ instance })}`;
const today = new Date();
const statisticsFrom = new Date(today.getTime() - 89 * 86_400_000).toISOString().slice(0, 10);
const statisticsPath = (instance) => `/api/statistics?${new URLSearchParams({ from: statisticsFrom, to: today.toISOString().slice(0, 10), instance, limit: '50', simulation: 'all' })}`;

const failures = [];
const fail = (message) => { failures.push(message); };

function percentile(values, p) {
  const ordered = [...values].sort((left, right) => left - right);
  return ordered[Math.min(ordered.length - 1, Math.ceil(ordered.length * p) - 1)];
}

async function timed(path) {
  const startedAt = performance.now();
  const response = await fetch(`${baseUrl}${path}`);
  const body = await response.json().catch(() => null);
  const elapsed = performance.now() - startedAt;
  return { elapsed, status: response.status, body };
}

async function request(path) {
  const result = await timed(path);
  if (result.status !== 200) throw new Error(`${path} returned HTTP ${result.status}${result.body?.error ? `: ${result.body.error}` : ''}`);
  return result;
}

const total = (body) => Number(body?.pagination?.total ?? 0);

// Requests whose cost the placeholder handling changed, plus an ordinary
// address search for comparison. Each scope gets its own cold measurement.
const timedRequests = [];
console.log(`Placeholder source benchmark against ${baseUrl}\n`);
console.log('Cold requests and checks');
for (const [scopeName, instance] of scopes) {
  const dashboard = await request(dashboardPath(instance));
  console.log(`${scopeName} dashboard | ${dashboard.elapsed.toFixed(1)} ms`);
  const topIPs = dashboard.body.topIPs || [];
  if (topIPs.some((item) => isPlaceholder(item.label))) fail(`${scopeName} dashboard ranks a placeholder source among the Top IPs`);
  if (topIPs.length === 0) fail(`${scopeName} dashboard has no Top IPs`);

  const facet = await request(facetPath(instance));
  console.log(`${scopeName} alert IP facet | ${facet.elapsed.toFixed(1)} ms`);
  if (facet.elapsed > coldLimitMs) fail(`${scopeName} cold IP facet ${facet.elapsed.toFixed(1)} ms exceeds ${coldLimitMs} ms`);
  const values = facet.body.values || [];
  if (values.some((item) => isPlaceholder(item.value))) fail(`${scopeName} IP facet lists a placeholder source`);
  const emptyFacet = values.find((item) => item.value === '');

  const counts = {};
  for (const [label, query] of [['empty', 'ip:""'], ['IPv4 placeholder', 'ip=0.0.0.0'], ['IPv6 placeholder', 'ip="::"'], ['IPv4 placeholder search', 'ip:0.0.0.0']]) {
    const result = await request(alertsPath(instance, query));
    counts[label] = total(result.body);
    console.log(`${scopeName} alerts ${query} | ${result.elapsed.toFixed(1)} ms | ${counts[label].toLocaleString('en-US')} alerts`);
    if (result.elapsed > coldLimitMs) fail(`${scopeName} cold ${query} search ${result.elapsed.toFixed(1)} ms exceeds ${coldLimitMs} ms`);
    timedRequests.push([`${scopeName} alerts ${query}`, alertsPath(instance, query)]);
  }
  if (counts['IPv4 placeholder'] === 0 || counts['IPv6 placeholder'] === 0) {
    fail(`${scopeName} has no placeholder alerts; run the blocklist-placeholders profile or set LOADTEST_PLACEHOLDER_ALERT_RATIO`);
  }
  if (counts.empty < counts['IPv4 placeholder'] + counts['IPv6 placeholder']) {
    fail(`${scopeName} ip:"" finds ${counts.empty} alerts, fewer than the ${counts['IPv4 placeholder'] + counts['IPv6 placeholder']} placeholder alerts`);
  }
  if (counts['IPv4 placeholder search'] < counts['IPv4 placeholder']) {
    fail(`${scopeName} ip:0.0.0.0 no longer finds every IPv4 placeholder alert`);
  }
  if (!emptyFacet || emptyFacet.count <= 0) fail(`${scopeName} IP facet has no empty value for placeholder sources`);
  else console.log(`${scopeName} IP facet empty value | ${emptyFacet.count.toLocaleString('en-US')} alerts (ip:"" total ${counts.empty.toLocaleString('en-US')})`);

  const attacker = topIPs[0]?.label;
  if (attacker) timedRequests.push([`${scopeName} alerts ip:${attacker} (baseline)`, alertsPath(instance, `ip:${attacker}`)]);
  timedRequests.push([`${scopeName} alerts (baseline)`, alertsPath(instance)]);
  timedRequests.push([`${scopeName} alert IP facet`, facetPath(instance)]);
  timedRequests.push([`${scopeName} dashboard`, dashboardPath(instance)]);

  const statistics = await timed(statisticsPath(instance));
  if (statistics.status !== 200) {
    console.log(`${scopeName} statistics | skipped (HTTP ${statistics.status}${statistics.body?.error ? `: ${statistics.body.error}` : ''})`);
    continue;
  }
  console.log(`${scopeName} statistics (90 days) | ${statistics.elapsed.toFixed(1)} ms`);
  if (statistics.elapsed > statisticsLimitMs) fail(`${scopeName} statistics ${statistics.elapsed.toFixed(1)} ms exceeds ${statisticsLimitMs} ms`);
  const body = statistics.body;
  if ((body.attackers || []).some((row) => isPlaceholder(row.value))) {
    fail(`${scopeName} statistics rank a placeholder source among attackers; the archive migration did not run`);
  }
  const importerScenarios = (body.scenarios || []).filter((row) => row.label?.startsWith('external/blocklist'));
  if (importerScenarios.length === 0) fail(`${scopeName} statistics have no blocklist importer scenarios`);
  for (const row of importerScenarios) {
    if (row.remediations !== 0 || row.remediatedIPs !== 0) {
      fail(`${scopeName} statistics count ${row.remediations} remediations for ${row.label}; placeholder sources must not count`);
    }
  }
  const typeTotal = (body.remediationTypes || []).reduce((sum, row) => sum + row.count, 0);
  if (typeTotal !== body.totals.remediations) fail(`${scopeName} remediation types add up to ${typeTotal}, not ${body.totals.remediations}`);
  const importerOrigin = (body.decisionOrigins || []).find((row) => row.label === 'cscli-import');
  console.log(`${scopeName} statistics | ${body.totals.remediations.toLocaleString('en-US')} remediations, ${body.totals.decisions.toLocaleString('en-US')} decisions, ${(importerOrigin?.count || 0).toLocaleString('en-US')} from importers`);
  timedRequests.push([`${scopeName} statistics (90 days)`, statisticsPath(instance)]);
}

console.log(`\nWarm latency over ${samples} samples`);
console.log('Request | p50 ms | p95 ms');
for (const [name, path] of timedRequests) {
  const times = [];
  for (let sample = 0; sample < samples; sample += 1) times.push((await request(path)).elapsed);
  const p95 = percentile(times, 0.95);
  console.log(`${name} | ${percentile(times, 0.5).toFixed(1)} | ${p95.toFixed(1)}`);
  const limit = name.includes('statistics') ? statisticsLimitMs : name.includes('dashboard') ? coldLimitMs : warmLimitMs;
  if (p95 > limit) fail(`${name} warm p95 ${p95.toFixed(1)} ms exceeds ${limit} ms`);
}

if (failures.length > 0) {
  console.error('\nFailures');
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}
console.log('\nAll placeholder source checks passed.');
