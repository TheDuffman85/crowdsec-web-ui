import type {
  CrowdsecMetricsAppsecChallenge,
  CrowdsecMetricsAppsecChallengeReasonKind,
  CrowdsecMetricsAppsecEngine,
  CrowdsecMetricsApiEntity,
  CrowdsecMetricsBouncerMode,
  CrowdsecMetricsLapiRoute,
  CrowdsecMetricsParserNode,
  CrowdsecMetricsParserSource,
  CrowdsecMetricsResponse,
  CrowdsecMetricsScenario,
  CrowdsecMetricsTiming,
  CrowdsecMetricsWhitelist,
} from '../shared/contracts';
import fs from 'node:fs';
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';
import type { EndpointTlsConfig, PrometheusAuthConfig } from './instances-config';

type MetricsRequestInit = RequestInit & { dispatcher?: Dispatcher };
type FetchLike = (input: string | URL | Request, init?: MetricsRequestInit) => Promise<Response>;

export interface PrometheusSample {
  source_id?: string;
  name: string;
  labels: Record<string, string>;
  value: number;
}

export interface FetchCrowdsecMetricsOptions {
  url: string;
  timeoutMs: number;
  fetchImpl?: FetchLike;
  auth?: PrometheusAuthConfig;
  tls?: EndpointTlsConfig;
}

interface ApiEntityAccumulator {
  source_id?: string;
  name: string;
  requests: number;
  routes: Map<string, number>;
  decisionsOk: number;
  decisionsKo: number;
  lastHeartbeatAt: string | null;
}

interface ParserSourceAccumulator {
  source_id?: string;
  source: string;
  type: string;
  acquisTypes: Set<string>;
  linesRead: number | null;
  processed: number;
  parsedOk: number;
  parsedKo: number;
  pouredToBucket: number;
  whitelisted: number;
}

interface ParserNodeAccumulator {
  source_id?: string;
  name: string;
  stage: string;
  source: string;
  type: string;
  acquisType: string | null;
  processed: number;
  parsedOk: number;
  parsedKo: number;
}

interface TimingAccumulator {
  source_id?: string;
  source: string;
  type: string;
  count: number;
  sum: number;
}

interface AppsecEngineAccumulator {
  source_id?: string;
  engine: string;
  source: string;
  requests: number;
  blocked: number;
}

interface LapiRouteAccumulator {
  source_id?: string;
  method: string;
  route: string;
  requestCount: number;
  durationCount: number;
  sum: number;
}

interface ScenarioAccumulator {
  source_id?: string;
  name: string;
  current: number;
  instantiations: number;
  overflows: number;
  underflows: number;
  canceled: number;
  poured: number;
}

interface WhitelistAccumulator {
  source_id?: string;
  name: string;
  reason: string;
  hits: number;
  whitelisted: number;
}

const MAX_ENTITY_ROUTES = 12;
const ACQUISITION_SOURCE_METRICS: Array<{ name: string; label: string }> = [
  { name: 'cs_appsec_reqs_total', label: 'source' },
  { name: 'cs_cloudwatch_stream_hits_total', label: 'stream' },
  { name: 'cs_dockersource_hits_total', label: 'source' },
  { name: 'cs_filesource_hits_total', label: 'source' },
  { name: 'cs_httpsource_hits_total', label: 'path' },
  { name: 'cs_journalctlsource_hits_total', label: 'source' },
  { name: 'cs_kafkasource_hits_total', label: 'topic' },
  { name: 'cs_kinesis_stream_hits_total', label: 'stream' },
  { name: 'cs_k8sauditsource_hits_total', label: 'source' },
  { name: 'cs_lokisource_hits_total', label: 'source' },
  { name: 'cs_s3_hits_total', label: 'bucket' },
  { name: 'cs_syslogsource_hits_total', label: 'source' },
  { name: 'cs_victorialogssource_hits_total', label: 'source' },
  { name: 'cs_winevtlogsource_hits_total', label: 'source' },
];

function parsePrometheusLabels(input: string): Record<string, string> {
  const labels: Record<string, string> = {};
  let index = 0;

  while (index < input.length) {
    while (input[index] === ',' || /\s/.test(input[index] || '')) index += 1;
    if (index >= input.length) break;

    const keyStart = index;
    while (index < input.length && input[index] !== '=') index += 1;
    const key = input.slice(keyStart, index).trim();
    index += 1;

    if (input[index] !== '"') break;
    index += 1;

    let value = '';
    while (index < input.length) {
      const char = input[index];
      if (char === '\\') {
        const next = input[index + 1];
        if (next === 'n') value += '\n';
        else if (next) value += next;
        index += 2;
        continue;
      }
      if (char === '"') {
        index += 1;
        break;
      }
      value += char;
      index += 1;
    }

    if (key) labels[key] = value;
  }

  return labels;
}

export function parsePrometheusText(text: string): PrometheusSample[] {
  const samples: PrometheusSample[] = [];

  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const match = trimmed.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{(.*)\})?\s+([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?|NaN|\+?Inf|-Inf)(?:\s+\d+)?$/);
    if (!match) continue;

    const value = Number(match[3]);
    if (!Number.isFinite(value)) continue;

    samples.push({
      name: match[1],
      labels: match[2] ? parsePrometheusLabels(match[2]) : {},
      value,
    });
  }

  return samples;
}

function metric(samples: PrometheusSample[], name: string): PrometheusSample[] {
  return samples.filter((sample) => sample.name === name);
}

function mapValue(map: Map<string, number>, key: string, increment: number): void {
  map.set(key, (map.get(key) || 0) + increment);
}

// Lists are bounded by the CrowdSec configuration (registered components,
// sources, parsers, scenarios), so they are returned in full and the page
// decides how many rows to show.
function sortedByValue<T>(items: T[], getValue: (item: T) => number): T[] {
  return [...items].sort((left, right) => getValue(right) - getValue(left));
}

function sortedEntities(items: CrowdsecMetricsApiEntity[], getValue: (item: CrowdsecMetricsApiEntity) => number): CrowdsecMetricsApiEntity[] {
  return [...items].sort((left, right) => getValue(right) - getValue(left)
    || left.name.localeCompare(right.name)
    || (left.source_id || '').localeCompare(right.source_id || ''));
}

function routeKey(labels: Record<string, string>): string {
  return `${labels.method || 'GET'} ${labels.route || labels.endpoint || 'unknown'}`;
}

function splitRouteKey(key: string): { method: string; route: string } {
  const separator = key.indexOf(' ');
  return separator < 0
    ? { method: 'GET', route: key }
    : { method: key.slice(0, separator), route: key.slice(separator + 1) };
}

function successRate(successful: number, failed: number, processed: number): number | null {
  const denominator = successful + failed || processed;
  if (denominator <= 0) return null;
  return successful / denominator;
}

function prometheusTimestampToIso(sample: PrometheusSample | undefined): string | null {
  if (!sample || sample.value <= 0) return null;
  const date = new Date(sample.value * 1_000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function ratio(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return numerator / denominator;
}

function sourceKey(sourceId: string | undefined, source: string, type: string): string {
  return `${sourceId || ''}\u0000${source}\u0000${type}`;
}

function sourceMatches(sample: PrometheusSample, sampleSource: string, source: ParserSourceAccumulator): boolean {
  return sample.source_id === source.source_id
    && (sampleSource === source.source || `${source.type}:${sampleSource}` === source.source);
}

function aggregateApiEntities(
  requestSamples: PrometheusSample[],
  entityLabel: 'bouncer' | 'machine',
  decisionOkSamples: PrometheusSample[] = [],
  decisionKoSamples: PrometheusSample[] = [],
  heartbeatSamples: PrometheusSample[] = [],
): CrowdsecMetricsApiEntity[] {
  const entities = new Map<string, ApiEntityAccumulator>();

  const getEntity = (name: string, sourceId?: string): ApiEntityAccumulator => {
    const normalizedName = name || 'unknown';
    const key = `${sourceId || ''}\u0000${normalizedName}`;
    let entity = entities.get(key);
    if (!entity) {
      entity = {
        source_id: sourceId,
        name: normalizedName,
        requests: 0,
        routes: new Map(),
        decisionsOk: 0,
        decisionsKo: 0,
        lastHeartbeatAt: null,
      };
      entities.set(key, entity);
    }
    return entity;
  };

  for (const sample of requestSamples) {
    const entity = getEntity(sample.labels[entityLabel], sample.source_id);
    entity.requests += sample.value;
    mapValue(entity.routes, routeKey(sample.labels), sample.value);
  }

  for (const sample of decisionOkSamples) {
    getEntity(sample.labels.bouncer, sample.source_id).decisionsOk += sample.value;
  }

  for (const sample of decisionKoSamples) {
    getEntity(sample.labels.bouncer, sample.source_id).decisionsKo += sample.value;
  }

  if (entityLabel === 'machine') {
    for (const sample of heartbeatSamples) {
      const lastHeartbeatAt = prometheusTimestampToIso(sample);
      if (!lastHeartbeatAt) continue;
      const entity = getEntity(sample.labels.machine, sample.source_id);
      if (!entity.lastHeartbeatAt || lastHeartbeatAt > entity.lastHeartbeatAt) {
        entity.lastHeartbeatAt = lastHeartbeatAt;
      }
    }
  }

  return Array.from(entities.values())
    .map((entity) => {
      const topRouteEntry = Array.from(entity.routes.entries()).sort((left, right) => right[1] - left[1])[0];
      const topRoute = topRouteEntry ? splitRouteKey(topRouteEntry[0]) : null;
      const allRouteActivity = Array.from(entity.routes.entries())
        .sort((left, right) => right[1] - left[1])
        .map(([key, requests]) => ({ ...splitRouteKey(key), requests }));
      const routeActivity = allRouteActivity.slice(0, MAX_ENTITY_ROUTES);
      const alertRequests = entityLabel === 'machine'
        ? allRouteActivity
          .filter((route) => route.method === 'POST' && route.route === '/v1/alerts')
          .reduce((sum, route) => sum + route.requests, 0)
        : undefined;
      const heartbeatRequests = entityLabel === 'machine'
        ? allRouteActivity
          .filter((route) => route.route === '/v1/heartbeat')
          .reduce((sum, route) => sum + route.requests, 0)
        : undefined;
      const otherRequests = entityLabel === 'machine'
        ? Math.max(entity.requests - (alertRequests || 0) - (heartbeatRequests || 0), 0)
        : undefined;
      const hasLiveDecisionRoute = entityLabel === 'bouncer'
        && Array.from(entity.routes.keys()).some((key) => splitRouteKey(key).route === '/v1/decisions');
      const hasStreamDecisionRoute = entityLabel === 'bouncer'
        && Array.from(entity.routes.keys()).some((key) => splitRouteKey(key).route === '/v1/decisions/stream');
      const mode: CrowdsecMetricsBouncerMode | undefined = entityLabel === 'bouncer'
        ? hasLiveDecisionRoute && hasStreamDecisionRoute
          ? 'mixed'
          : hasStreamDecisionRoute
            ? 'stream'
            : hasLiveDecisionRoute
              ? 'live'
              : 'unknown'
        : undefined;
      return {
        ...(entity.source_id ? { source_id: entity.source_id } : {}),
        name: entity.name,
        requests: entity.requests,
        topRoute: topRoute?.route || null,
        topMethod: topRoute?.method || null,
        decisionsOk: entity.decisionsOk || undefined,
        decisionsKo: entity.decisionsKo || undefined,
        routes: routeActivity,
        ...(entityLabel === 'machine'
          ? { alertRequests, heartbeatRequests, lastHeartbeatAt: entity.lastHeartbeatAt, otherRequests }
          : { mode }),
      };
    });
}

function aggregateParserSources(samples: PrometheusSample[]): CrowdsecMetricsParserSource[] {
  const sources = new Map<string, ParserSourceAccumulator>();

  const getSource = (sample: PrometheusSample): ParserSourceAccumulator => {
    const source = sample.labels.source || 'unknown';
    const type = sample.labels.type || 'unknown';
    const key = sourceKey(sample.source_id, source, type);
    let accumulator = sources.get(key);
    if (!accumulator) {
      accumulator = {
        source_id: sample.source_id,
        source,
        type,
        acquisTypes: new Set(),
        linesRead: null,
        processed: 0,
        parsedOk: 0,
        parsedKo: 0,
        pouredToBucket: 0,
        whitelisted: 0,
      };
      sources.set(key, accumulator);
    }
    if (sample.labels.acquis_type) accumulator.acquisTypes.add(sample.labels.acquis_type);
    return accumulator;
  };

  for (const sample of metric(samples, 'cs_parser_hits_total')) {
    getSource(sample).processed += sample.value;
  }

  for (const sample of metric(samples, 'cs_parser_hits_ok_total')) {
    getSource(sample).parsedOk += sample.value;
  }

  for (const sample of metric(samples, 'cs_parser_hits_ko_total')) {
    getSource(sample).parsedKo += sample.value;
  }

  for (const acquisitionMetric of ACQUISITION_SOURCE_METRICS) {
    for (const sample of metric(samples, acquisitionMetric.name)) {
      const sampleSource = sample.labels[acquisitionMetric.label];
      if (!sampleSource) continue;

      for (const source of sources.values()) {
        if (sourceMatches(sample, sampleSource, source)) {
          source.linesRead = (source.linesRead || 0) + sample.value;
        }
      }
    }
  }

  for (const sample of metric(samples, 'cs_bucket_poured_total')) {
    getSource(sample).pouredToBucket += sample.value;
  }

  for (const sample of metric(samples, 'cs_node_wl_hits_ok_total')) {
    getSource(sample).whitelisted += sample.value;
  }

  return sortedByValue(Array.from(sources.values()), (source) => source.linesRead ?? (source.processed || source.parsedOk + source.parsedKo))
    .map((source) => ({
      ...(source.source_id ? { source_id: source.source_id } : {}),
      source: source.source,
      type: source.type,
      acquisTypes: Array.from(source.acquisTypes).sort(),
      linesRead: source.linesRead,
      processed: source.processed,
      parsedOk: source.parsedOk,
      parsedKo: source.parsedKo,
      pouredToBucket: source.pouredToBucket,
      whitelisted: source.whitelisted,
      successRate: successRate(source.parsedOk, source.parsedKo, source.processed),
    }));
}

function aggregateParserNodes(samples: PrometheusSample[]): CrowdsecMetricsParserNode[] {
  const nodes = new Map<string, ParserNodeAccumulator>();

  const getNode = (sample: PrometheusSample): ParserNodeAccumulator => {
    const name = sample.labels.name || 'unknown';
    const stage = sample.labels.stage || 'unknown';
    const source = sample.labels.source || 'unknown';
    const type = sample.labels.type || 'unknown';
    const acquisType = sample.labels.acquis_type || null;
    // CrowdSec labels each counter with the event's current stage, not the node's. When a nested node
    // has `onsuccess: next_stage`, the parent's hit and its result end up under different stages, so
    // stages are merged (as cscli does) and the earliest one is reported.
    const key = `${sample.source_id || ''}\u0000${name}\u0000${source}\u0000${type}\u0000${acquisType || ''}`;
    let accumulator = nodes.get(key);
    if (!accumulator) {
      accumulator = { source_id: sample.source_id, name, stage, source, type, acquisType, processed: 0, parsedOk: 0, parsedKo: 0 };
      nodes.set(key, accumulator);
    } else if (stage < accumulator.stage) {
      accumulator.stage = stage;
    }
    return accumulator;
  };

  for (const sample of metric(samples, 'cs_node_hits_total')) {
    getNode(sample).processed += sample.value;
  }

  for (const sample of metric(samples, 'cs_node_hits_ok_total')) {
    getNode(sample).parsedOk += sample.value;
  }

  for (const sample of metric(samples, 'cs_node_hits_ko_total')) {
    getNode(sample).parsedKo += sample.value;
  }

  return sortedByValue(Array.from(nodes.values()), (node) => node.processed || node.parsedOk + node.parsedKo)
    .map((node) => ({
      ...(node.source_id ? { source_id: node.source_id } : {}),
      name: node.name,
      stage: node.stage,
      source: node.source,
      type: node.type,
      acquisType: node.acquisType,
      isChild: isChildParserNodeName(node.name),
      processed: node.processed,
      parsedOk: node.parsedOk,
      parsedKo: node.parsedKo,
      successRate: successRate(node.parsedOk, node.parsedKo, node.processed),
    }));
}

function isChildParserNodeName(name: string): boolean {
  return name.startsWith('child-');
}

function aggregateParserTimings(samples: PrometheusSample[]): CrowdsecMetricsTiming[] {
  const timings = new Map<string, TimingAccumulator>();

  const getTiming = (sample: PrometheusSample): TimingAccumulator => {
    const source = sample.labels.source || 'unknown';
    const type = sample.labels.type || 'unknown';
    const key = sourceKey(sample.source_id, source, type);
    let accumulator = timings.get(key);
    if (!accumulator) {
      accumulator = { source_id: sample.source_id, source, type, count: 0, sum: 0 };
      timings.set(key, accumulator);
    }
    return accumulator;
  };

  for (const sample of metric(samples, 'cs_parsing_time_seconds_count')) {
    getTiming(sample).count += sample.value;
  }

  for (const sample of metric(samples, 'cs_parsing_time_seconds_sum')) {
    getTiming(sample).sum += sample.value;
  }

  return sortedByValue(Array.from(timings.values()), (timing) => timing.count)
    .map((timing) => ({
      ...(timing.source_id ? { source_id: timing.source_id } : {}),
      source: timing.source,
      type: timing.type,
      count: timing.count,
      averageSeconds: timing.count > 0 ? timing.sum / timing.count : null,
    }));
}

function aggregateAppsecEngines(samples: PrometheusSample[]): AppsecEngineAccumulator[] {
  const engines = new Map<string, AppsecEngineAccumulator>();

  const getEngine = (sample: PrometheusSample): AppsecEngineAccumulator => {
    const engine = sample.labels.appsec_engine || 'unknown';
    const source = sample.labels.source || 'unknown';
    const key = `${sample.source_id || ''}\u0000${engine}\u0000${source}`;
    let accumulator = engines.get(key);
    if (!accumulator) {
      accumulator = { source_id: sample.source_id, engine, source, requests: 0, blocked: 0 };
      engines.set(key, accumulator);
    }
    return accumulator;
  };

  for (const sample of metric(samples, 'cs_appsec_reqs_total')) {
    getEngine(sample).requests += sample.value;
  }

  for (const sample of metric(samples, 'cs_appsec_block_total')) {
    getEngine(sample).blocked += sample.value;
  }

  return sortedByValue(Array.from(engines.values()), (engine) => engine.requests || engine.blocked);
}

// Bot detection, CrowdSec 1.8.2+: the challenge funnel is requested -> submitted ->
// accepted (solved or granted) or rejected (protocol, submission or cookie).
const CHALLENGE_REJECTED_KINDS = {
  protocol: 'rejectedProtocol',
  submission: 'rejectedSubmission',
  cookie: 'rejectedCookie',
} as const;

function aggregateAppsecChallenges(samples: PrometheusSample[]): CrowdsecMetricsAppsecChallenge[] {
  const engines = new Map<string, { challenge: CrowdsecMetricsAppsecChallenge; reasons: Map<string, number> }>();

  const getEngine = (sample: PrometheusSample) => {
    const engine = sample.labels.appsec_engine || 'unknown';
    const source = sample.labels.source || 'unknown';
    const key = `${sample.source_id || ''}\u0000${engine}\u0000${source}`;
    let accumulator = engines.get(key);
    if (!accumulator) {
      accumulator = {
        challenge: {
          ...(sample.source_id ? { source_id: sample.source_id } : {}),
          engine,
          source,
          requested: 0,
          submitted: 0,
          solved: 0,
          granted: 0,
          exempt: 0,
          rejectedProtocol: 0,
          rejectedSubmission: 0,
          rejectedCookie: 0,
          reasons: [],
        },
        reasons: new Map(),
      };
      engines.set(key, accumulator);
    }
    return accumulator;
  };
  // Only granted, exempt and rejected counters carry a reason; solved never does.
  const addReason = (accumulator: ReturnType<typeof getEngine>, kind: CrowdsecMetricsAppsecChallengeReasonKind, sample: PrometheusSample) => {
    if (sample.labels.reason) mapValue(accumulator.reasons, `${kind}\u0000${sample.labels.reason}`, sample.value);
  };

  for (const sample of metric(samples, 'cs_appsec_challenge_requested_total')) {
    getEngine(sample).challenge.requested += sample.value;
  }
  for (const sample of metric(samples, 'cs_appsec_challenge_submitted_total')) {
    getEngine(sample).challenge.submitted += sample.value;
  }
  for (const sample of metric(samples, 'cs_appsec_challenge_accepted_total')) {
    const accumulator = getEngine(sample);
    if (sample.labels.kind === 'solved') {
      accumulator.challenge.solved += sample.value;
    } else if (sample.labels.kind === 'granted') {
      accumulator.challenge.granted += sample.value;
      addReason(accumulator, 'granted', sample);
    }
  }
  for (const sample of metric(samples, 'cs_appsec_challenge_rejected_total')) {
    const kind = sample.labels.kind;
    if (kind !== 'protocol' && kind !== 'submission' && kind !== 'cookie') continue;
    const accumulator = getEngine(sample);
    accumulator.challenge[CHALLENGE_REJECTED_KINDS[kind]] += sample.value;
    addReason(accumulator, kind, sample);
  }
  for (const sample of metric(samples, 'cs_appsec_challenge_exempt_total')) {
    const accumulator = getEngine(sample);
    accumulator.challenge.exempt += sample.value;
    addReason(accumulator, 'exempt', sample);
  }

  return sortedByValue(Array.from(engines.values()).map(({ challenge, reasons }) => ({
    ...challenge,
    reasons: sortedByValue(Array.from(reasons.entries()), ([, count]) => count).map(([key, count]) => {
      const [kind, reason] = key.split('\u0000') as [CrowdsecMetricsAppsecChallengeReasonKind, string];
      return { kind, reason, count };
    }),
  })), (challenge) => challenge.requested || challenge.submitted || challenge.exempt);
}

function aggregateLapiRoutes(samples: PrometheusSample[]): CrowdsecMetricsLapiRoute[] {
  const routes = new Map<string, LapiRouteAccumulator>();

  const getRoute = (sample: PrometheusSample): LapiRouteAccumulator => {
    const method = sample.labels.method || 'GET';
    const rawRoute = sample.labels.route ?? sample.labels.endpoint;
    const route = rawRoute === '' ? 'invalid-endpoint' : rawRoute || 'unknown';
    const key = `${sample.source_id || ''}\u0000${method}\u0000${route}`;
    let accumulator = routes.get(key);
    if (!accumulator) {
      accumulator = { source_id: sample.source_id, method, route, requestCount: 0, durationCount: 0, sum: 0 };
      routes.set(key, accumulator);
    }
    return accumulator;
  };

  for (const sample of metric(samples, 'cs_lapi_route_requests_total')) {
    getRoute(sample).requestCount += sample.value;
  }

  for (const sample of metric(samples, 'cs_lapi_request_duration_seconds_count')) {
    getRoute(sample).durationCount += sample.value;
  }

  for (const sample of metric(samples, 'cs_lapi_request_duration_seconds_sum')) {
    getRoute(sample).sum += sample.value;
  }

  return sortedByValue(Array.from(routes.values()), (route) => route.requestCount || route.durationCount)
    .map((route) => ({
      ...(route.source_id ? { source_id: route.source_id } : {}),
      method: route.method,
      route: route.route,
      requests: route.requestCount || route.durationCount,
      averageSeconds: route.durationCount > 0 ? route.sum / route.durationCount : null,
    }));
}

function mapAppsecEngines(engines: AppsecEngineAccumulator[]): CrowdsecMetricsAppsecEngine[] {
  return engines.map((engine) => ({
    ...(engine.source_id ? { source_id: engine.source_id } : {}),
    engine: engine.engine,
    source: engine.source,
    requests: engine.requests,
    blocked: engine.blocked,
    blockRate: ratio(engine.blocked, engine.requests),
  }));
}

function aggregateScenarios(samples: PrometheusSample[]): CrowdsecMetricsScenario[] {
  const scenarios = new Map<string, ScenarioAccumulator>();

  const getScenario = (sample: PrometheusSample): ScenarioAccumulator => {
    const name = sample.labels.name || sample.labels.scenario || 'unknown';
    const key = `${sample.source_id || ''}\u0000${name}`;
    let accumulator = scenarios.get(key);
    if (!accumulator) {
      accumulator = {
        source_id: sample.source_id,
        name,
        current: 0,
        instantiations: 0,
        overflows: 0,
        underflows: 0,
        canceled: 0,
        poured: 0,
      };
      scenarios.set(key, accumulator);
    }
    return accumulator;
  };

  for (const sample of metric(samples, 'cs_buckets')) {
    getScenario(sample).current += sample.value;
  }
  const instantiationSamples = metric(samples, 'cs_bucket_instantiation_total');
  const currentInstantiationSources = new Set(instantiationSamples.map((sample) => sample.source_id || ''));
  const legacyInstantiationSamples = metric(samples, 'cs_bucket_created_total')
    .filter((sample) => !currentInstantiationSources.has(sample.source_id || ''));
  for (const sample of [...instantiationSamples, ...legacyInstantiationSamples]) {
    getScenario(sample).instantiations += sample.value;
  }
  for (const sample of metric(samples, 'cs_bucket_overflowed_total')) {
    getScenario(sample).overflows += sample.value;
  }
  for (const sample of metric(samples, 'cs_bucket_underflowed_total')) {
    getScenario(sample).underflows += sample.value;
  }
  for (const sample of metric(samples, 'cs_bucket_canceled_total')) {
    getScenario(sample).canceled += sample.value;
  }
  for (const sample of metric(samples, 'cs_bucket_poured_total')) {
    getScenario(sample).poured += sample.value;
  }

  return sortedByValue(
    Array.from(scenarios.values()),
    (scenario) => scenario.current + scenario.instantiations + scenario.overflows + scenario.underflows + scenario.canceled + scenario.poured,
  ).map((scenario) => ({
    ...(scenario.source_id ? { source_id: scenario.source_id } : {}),
    name: scenario.name,
    current: scenario.current,
    instantiations: scenario.instantiations,
    overflows: scenario.overflows,
    underflows: scenario.underflows,
    canceled: scenario.canceled,
    poured: scenario.poured,
  }));
}

function aggregateWhitelists(samples: PrometheusSample[]): CrowdsecMetricsWhitelist[] {
  const whitelists = new Map<string, WhitelistAccumulator>();

  const getWhitelist = (sample: PrometheusSample): WhitelistAccumulator => {
    const name = sample.labels.name || 'unknown';
    const reason = sample.labels.reason || 'unknown';
    const key = `${sample.source_id || ''}\u0000${name}\u0000${reason}`;
    let accumulator = whitelists.get(key);
    if (!accumulator) {
      accumulator = { source_id: sample.source_id, name, reason, hits: 0, whitelisted: 0 };
      whitelists.set(key, accumulator);
    }
    return accumulator;
  };

  for (const sample of metric(samples, 'cs_node_wl_hits_total')) {
    getWhitelist(sample).hits += sample.value;
  }

  for (const sample of metric(samples, 'cs_node_wl_hits_ok_total')) {
    getWhitelist(sample).whitelisted += sample.value;
  }

  return sortedByValue(Array.from(whitelists.values()), (whitelist) => whitelist.hits || whitelist.whitelisted)
    .map((whitelist) => ({
      ...(whitelist.source_id ? { source_id: whitelist.source_id } : {}),
      name: whitelist.name,
      reason: whitelist.reason,
      hits: whitelist.hits,
      whitelisted: whitelist.whitelisted,
    }));
}

export function summarizeCrowdsecMetrics(samples: PrometheusSample[]): CrowdsecMetricsResponse {
  const parserOk = metric(samples, 'cs_parser_hits_ok_total').reduce((sum, sample) => sum + sample.value, 0);
  const parserKo = metric(samples, 'cs_parser_hits_ko_total').reduce((sum, sample) => sum + sample.value, 0);
  const parserProcessed = metric(samples, 'cs_parser_hits_total').reduce((sum, sample) => sum + sample.value, 0);
  const parserTimingCount = metric(samples, 'cs_parsing_time_seconds_count').reduce((sum, sample) => sum + sample.value, 0);
  const parserTimingSum = metric(samples, 'cs_parsing_time_seconds_sum').reduce((sum, sample) => sum + sample.value, 0);
  const activeDecisionSamples = metric(samples, 'cs_active_decisions');
  const alertSamples = metric(samples, 'cs_alerts');
  const activeDecisions = activeDecisionSamples.length > 0
    ? activeDecisionSamples.reduce((sum, sample) => sum + sample.value, 0)
    : undefined;
  const alerts = alertSamples.length > 0
    ? alertSamples.reduce((sum, sample) => sum + sample.value, 0)
    : undefined;
  const versionSample = metric(samples, 'cs_info')[0];
  const crowdsecStartedAt = prometheusTimestampToIso(metric(samples, 'process_start_time_seconds')[0]);

  const allBouncers = aggregateApiEntities(
    metric(samples, 'cs_lapi_bouncer_requests_total'),
    'bouncer',
    metric(samples, 'cs_lapi_decisions_ok_total'),
    metric(samples, 'cs_lapi_decisions_ko_total'),
  );
  const allMachines = aggregateApiEntities(
    metric(samples, 'cs_lapi_machine_requests_total'),
    'machine',
    [],
    [],
    metric(samples, 'cs_machines_last_heartbeat_timestamp'),
  );
  const bouncers = sortedEntities(
    allBouncers,
    (entity) => entity.requests + (entity.decisionsOk || 0) + (entity.decisionsKo || 0),
  );
  const machines = sortedEntities(allMachines, (entity) => entity.requests);
  const appsecEngines = aggregateAppsecEngines(samples);
  const whitelists = aggregateWhitelists(samples);
  const scenarios = aggregateScenarios(samples);
  const machineAlertRequests = allMachines.reduce((sum, machine) => sum + (machine.alertRequests || 0), 0);
  const machineHeartbeatRequests = allMachines.reduce((sum, machine) => sum + (machine.heartbeatRequests || 0), 0);

  return {
    fetched_at: new Date().toISOString(),
    crowdsecVersion: versionSample?.labels.version || versionSample?.labels.Version || null,
    crowdsecStartedAt,
    totals: {
      bouncerRequests: allBouncers.reduce((sum, entity) => sum + entity.requests, 0),
      machineRequests: allMachines.reduce((sum, entity) => sum + entity.requests, 0),
      machineAlertRequests,
      machineHeartbeatRequests,
      appsecRequests: appsecEngines.reduce((sum, engine) => sum + engine.requests, 0),
      appsecBlocked: appsecEngines.reduce((sum, engine) => sum + engine.blocked, 0),
      activeDecisions,
      alerts,
      parserProcessed,
      parserOk,
      parserKo,
      parserSuccessRate: successRate(parserOk, parserKo, parserProcessed),
      parserAverageSeconds: parserTimingCount > 0 ? parserTimingSum / parserTimingCount : null,
      whitelistHits: whitelists.reduce((sum, whitelist) => sum + whitelist.hits, 0),
      whitelisted: whitelists.reduce((sum, whitelist) => sum + whitelist.whitelisted, 0),
    },
    bouncers,
    machines,
    parserSources: aggregateParserSources(samples),
    parserNodes: aggregateParserNodes(samples),
    whitelists,
    scenarios,
    parserTimings: aggregateParserTimings(samples),
    lapiRoutes: aggregateLapiRoutes(samples),
    appsecEngines: mapAppsecEngines(appsecEngines),
    appsecChallenges: aggregateAppsecChallenges(samples),
  };
}

export async function fetchCrowdsecMetricsSamples(options: FetchCrowdsecMetricsOptions): Promise<PrometheusSample[]> {
  const fetchImpl = options.fetchImpl || ((input, init) => undiciFetch(
    input as Parameters<typeof undiciFetch>[0],
    init as Parameters<typeof undiciFetch>[1],
  ) as unknown as Promise<Response>);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  const headers: Record<string, string> = { Accept: 'text/plain' };
  if (options.auth?.type === 'basic') {
    headers.Authorization = `Basic ${Buffer.from(`${options.auth.username}:${options.auth.password}`).toString('base64')}`;
  } else if (options.auth?.type === 'bearer') {
    headers.Authorization = `Bearer ${options.auth.token}`;
  }
  const tls = options.tls;
  const dispatcher = tls && (tls.caFile || tls.certFile || tls.keyFile)
    ? new Agent({
        connect: {
          ...(tls.caFile ? { ca: fs.readFileSync(tls.caFile) } : {}),
          ...(tls.certFile ? { cert: fs.readFileSync(tls.certFile) } : {}),
          ...(tls.keyFile ? { key: fs.readFileSync(tls.keyFile) } : {}),
        },
      })
    : undefined;

  try {
    const response = await fetchImpl(options.url, {
      headers,
      signal: controller.signal,
      ...(dispatcher ? { dispatcher } : {}),
    });
    if (!response.ok) {
      throw new Error(`Prometheus endpoint returned HTTP ${response.status}`);
    }

    const text = await response.text();
    return parsePrometheusText(text);
  } catch (error: any) {
    if (error?.name === 'AbortError') {
      throw new Error(`Prometheus endpoint timed out after ${options.timeoutMs}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    // Closing would wait for the body of an error response, which nobody reads.
    await dispatcher?.destroy();
  }
}

export async function fetchCrowdsecMetrics(options: FetchCrowdsecMetricsOptions): Promise<CrowdsecMetricsResponse> {
  return summarizeCrowdsecMetrics(await fetchCrowdsecMetricsSamples(options));
}
