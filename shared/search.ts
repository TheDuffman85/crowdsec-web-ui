import type { DecisionListItem, SlimAlert } from './contracts';
import { resolveMachineName } from './machine';
import { collectDistinctOrigins } from './origin';
import { isUnspecifiedSourceAddress } from './source';

export type SearchPage = 'alerts' | 'decisions';
export type SearchBooleanOperator = 'AND' | 'OR';
export type SearchComparisonOperator = '=' | '<>' | '<' | '>' | '<=' | '>=';
type SearchFieldValueType = 'text' | 'date';

export interface SearchFeatureFlags {
  machineEnabled?: boolean;
  originEnabled?: boolean;
}

export interface SearchDateOptions {
  timezoneOffsetMinutes?: number;
  timeZone?: string | null;
}

export interface SearchFieldDefinition {
  name: string;
  aliases: string[];
  description: string;
  descriptionKey?: string;
  availability?: 'always' | 'machine' | 'origin';
  valueType?: SearchFieldValueType;
}

export interface SearchHelpExample {
  query: string;
  description: string;
  descriptionKey?: string;
}

export interface SearchHelpOperatorDefinition {
  label: string;
  insertText: string;
  description: string;
  descriptionKey?: string;
}

export interface SearchHelpTip {
  text: string;
  translationKey: string;
}

export interface SearchHelpDefinition {
  page: SearchPage;
  title: string;
  titleKey: string;
  summary: string;
  summaryKey: string;
  tips: SearchHelpTip[];
  operators: SearchHelpOperatorDefinition[];
  examples: SearchHelpExample[];
  fields: SearchFieldDefinition[];
}

export interface SearchHelpSampleData {
  alerts?: SlimAlert[];
  decisions?: DecisionListItem[];
}

export interface SearchParseError {
  message: string;
  position: number;
  length: number;
  query: string;
  token?: string;
}

export type SearchHighlightTokenKind =
  | 'term'
  | 'string'
  | 'field'
  | 'booleanOperator'
  | 'comparator'
  | 'paren'
  | 'negation';

export interface SearchHighlightToken {
  kind: SearchHighlightTokenKind;
  start: number;
  end: number;
  value: string;
  normalizedValue?: string;
}

export interface SearchQueryAnalysis {
  tokens: SearchHighlightToken[];
  error: SearchParseError | null;
}

export interface SearchFacetSelection {
  included: string[];
  excluded: string[];
}

export interface SearchDateRange {
  start: string;
  end: string;
}

export type SearchNode =
  | { kind: 'term'; value: string; quoted: boolean }
  | { kind: 'not'; expression: SearchNode }
  | { kind: 'binary'; operator: SearchBooleanOperator; left: SearchNode; right: SearchNode }
  | { kind: 'field'; field: string; expression: SearchNode }
  | { kind: 'comparison'; field: string; operator: SearchComparisonOperator; value: string; quoted: boolean };

type SearchComparatorTokenValue = ':' | '=' | '<>' | '<' | '>' | '<=' | '>=' | '=>';

type SearchToken =
  | { type: 'word'; value: string; start: number; end: number }
  | { type: 'string'; value: string; start: number; end: number }
  | { type: 'operator'; value: 'AND' | 'OR' | 'NOT'; start: number; end: number }
  | { type: 'lparen'; start: number; end: number }
  | { type: 'rparen'; start: number; end: number }
  | { type: 'comparator'; value: SearchComparatorTokenValue; start: number; end: number }
  | { type: 'minus'; start: number; end: number };

type FieldMap = Map<string, SearchFieldDefinition>;
type AlertMatcher = (alert: SlimAlert, value: string) => boolean;
type DecisionMatcher = (decision: DecisionListItem, value: string) => boolean;
type AlertEmptyMatcher = (alert: SlimAlert) => boolean;
type DecisionEmptyMatcher = (decision: DecisionListItem) => boolean;

type AlertFieldMatcherMap = Record<string, AlertMatcher>;
type DecisionFieldMatcherMap = Record<string, DecisionMatcher>;
type AlertFieldEmptyMatcherMap = Record<string, AlertEmptyMatcher>;
type DecisionFieldEmptyMatcherMap = Record<string, DecisionEmptyMatcher>;

type SearchCompileSuccess<T> = {
  ok: true;
  ast: SearchNode | null;
  help: SearchHelpDefinition;
  predicate: (item: T) => boolean;
};

type SearchCompileFailure = {
  ok: false;
  error: SearchParseError;
  help: SearchHelpDefinition;
};

export type AlertSearchCompileResult = SearchCompileSuccess<SlimAlert> | SearchCompileFailure;
export type DecisionSearchCompileResult = SearchCompileSuccess<DecisionListItem> | SearchCompileFailure;

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });
// A search asks for the name of every record's country, and Intl looks it up anew each time.
const countryNames = new Map<string, string>();
const MAX_CACHED_COUNTRY_NAMES = 1_000;

const alertFieldDefinitions: SearchFieldDefinition[] = [
  { name: 'id', aliases: [], description: 'Exact alert ID', descriptionKey: 'components.searchSyntax.fields.alerts.id' },
  { name: 'instance', aliases: [], description: 'CrowdSec instance name or ID' },
  { name: 'scenario', aliases: [], description: 'Scenario name', descriptionKey: 'components.searchSyntax.fields.alerts.scenario' },
  { name: 'kind', aliases: [], description: 'Alert kind', descriptionKey: 'components.searchSyntax.fields.alerts.kind' },
  { name: 'message', aliases: [], description: 'Alert message text', descriptionKey: 'components.searchSyntax.fields.alerts.message' },
  { name: 'ip', aliases: ['source'], description: 'Source IP, value, or range', descriptionKey: 'components.searchSyntax.fields.alerts.ip' },
  { name: 'country', aliases: [], description: 'Country code or name', descriptionKey: 'components.searchSyntax.fields.country' },
  { name: 'region', aliases: [], description: 'Region name', descriptionKey: 'components.searchSyntax.fields.region' },
  { name: 'city', aliases: [], description: 'City name', descriptionKey: 'components.searchSyntax.fields.city' },
  { name: 'as', aliases: [], description: 'Autonomous system / provider name', descriptionKey: 'components.searchSyntax.fields.as' },
  { name: 'target', aliases: [], description: 'Alert target', descriptionKey: 'components.searchSyntax.fields.alerts.target' },
  { name: 'date', aliases: ['created', 'created_at', 'time'], description: 'Alert creation date or ISO timestamp', descriptionKey: 'components.searchSyntax.fields.alerts.date', valueType: 'date' },
  { name: 'sim', aliases: ['simulation'], description: 'Simulation state (`live` or `simulated`)', descriptionKey: 'components.searchSyntax.fields.sim' },
  { name: 'machine', aliases: [], description: 'Machine alias or ID', descriptionKey: 'components.searchSyntax.fields.machine', availability: 'machine' },
  { name: 'origin', aliases: [], description: 'Decision origin', descriptionKey: 'components.searchSyntax.fields.origin', availability: 'origin' },
  { name: 'decision', aliases: ['decisions'], description: 'Related decision state (`active`, `expired`, or empty)', descriptionKey: 'components.searchSyntax.fields.alerts.decision' },
];

const decisionFieldDefinitions: SearchFieldDefinition[] = [
  { name: 'id', aliases: [], description: 'Exact decision ID', descriptionKey: 'components.searchSyntax.fields.decisions.id' },
  { name: 'instance', aliases: [], description: 'CrowdSec instance name or ID' },
  { name: 'alert', aliases: ['alert_id'], description: 'Linked alert ID', descriptionKey: 'components.searchSyntax.fields.decisions.alert' },
  { name: 'scenario', aliases: ['reason'], description: 'Decision scenario / reason', descriptionKey: 'components.searchSyntax.fields.decisions.scenario' },
  { name: 'kind', aliases: [], description: 'Linked alert kind', descriptionKey: 'components.searchSyntax.fields.alerts.kind' },
  { name: 'message', aliases: [], description: 'Linked alert message text', descriptionKey: 'components.searchSyntax.fields.alerts.message' },
  { name: 'ip', aliases: ['value'], description: 'Decision IP or range', descriptionKey: 'components.searchSyntax.fields.decisions.ip' },
  { name: 'country', aliases: [], description: 'Country code or name', descriptionKey: 'components.searchSyntax.fields.country' },
  { name: 'region', aliases: [], description: 'Region name', descriptionKey: 'components.searchSyntax.fields.region' },
  { name: 'city', aliases: [], description: 'City name', descriptionKey: 'components.searchSyntax.fields.city' },
  { name: 'as', aliases: [], description: 'Autonomous system / provider name', descriptionKey: 'components.searchSyntax.fields.as' },
  { name: 'target', aliases: [], description: 'Decision target', descriptionKey: 'components.searchSyntax.fields.decisions.target' },
  { name: 'date', aliases: ['created', 'created_at', 'time'], description: 'Decision creation date or ISO timestamp', descriptionKey: 'components.searchSyntax.fields.decisions.date', valueType: 'date' },
  { name: 'action', aliases: [], description: 'Decision action', descriptionKey: 'components.searchSyntax.fields.decisions.action' },
  { name: 'type', aliases: [], description: 'Decision type', descriptionKey: 'components.searchSyntax.fields.decisions.type' },
  { name: 'status', aliases: [], description: 'Decision status (`active` or `expired`)', descriptionKey: 'components.searchSyntax.fields.decisions.status' },
  { name: 'duplicate', aliases: [], description: 'Duplicate state (`true` or `false`)', descriptionKey: 'components.searchSyntax.fields.decisions.duplicate' },
  { name: 'sim', aliases: ['simulation'], description: 'Simulation state (`live` or `simulated`)', descriptionKey: 'components.searchSyntax.fields.sim' },
  { name: 'machine', aliases: [], description: 'Machine alias or ID', descriptionKey: 'components.searchSyntax.fields.machine', availability: 'machine' },
  { name: 'origin', aliases: [], description: 'Decision origin', descriptionKey: 'components.searchSyntax.fields.origin', availability: 'origin' },
];

const fallbackAlertExamples: SearchHelpExample[] = [
  { query: 'ssh hetzner', description: 'Normal free-text search across the existing alert fields', descriptionKey: 'components.searchSyntax.examples.alerts.freeText' },
  { query: '"nginx bf"', description: 'Find an exact phrase', descriptionKey: 'components.searchSyntax.examples.alerts.phrase' },
  { query: 'country:germany ssh', description: 'Mix fielded search with normal free-text terms', descriptionKey: 'components.searchSyntax.examples.alerts.mixedField' },
  { query: 'date>=2026-03-24 AND date<2026-03-25', description: 'Filter alerts by date or timestamp ranges', descriptionKey: 'components.searchSyntax.examples.alerts.dateRange' },
  { query: 'country:(germany OR france) AND -sim:simulated', description: 'Use grouping, boolean logic, and negation', descriptionKey: 'components.searchSyntax.examples.alerts.boolean' },
  { query: 'ip:1.2.3.4 AND target:ssh', description: 'Match a specific IP and target', descriptionKey: 'components.searchSyntax.examples.alerts.specificField' },
  { query: 'origin:""', description: 'Find alerts whose origin is empty', descriptionKey: 'components.searchSyntax.examples.alerts.emptyOrigin' },
];

const fallbackDecisionExamples: SearchHelpExample[] = [
  { query: 'ssh ban', description: 'Normal free-text search across the existing decision fields', descriptionKey: 'components.searchSyntax.examples.decisions.freeText' },
  { query: 'status:active AND action:ban', description: 'Filter semantic decision fields', descriptionKey: 'components.searchSyntax.examples.decisions.semantic' },
  { query: 'date>=2026-03-24 AND action:ban', description: 'Combine date filters with semantic decision fields', descriptionKey: 'components.searchSyntax.examples.decisions.dateAction' },
  { query: 'alert:123 OR ip:"192.168.5.0/24"', description: 'Search by linked alert or a quoted IP/range', descriptionKey: 'components.searchSyntax.examples.decisions.linkedRecord' },
  { query: 'country:(germany OR france) AND -duplicate:true', description: 'Exclude duplicates while grouping countries', descriptionKey: 'components.searchSyntax.examples.decisions.boolean' },
  { query: 'target:ssh AND sim:live', description: 'Limit results to one target and simulation state', descriptionKey: 'components.searchSyntax.examples.decisions.simulation' },
  { query: 'origin:""', description: 'Find decisions whose origin is empty', descriptionKey: 'components.searchSyntax.examples.decisions.emptyOrigin' },
];

const searchHelpOperators: SearchHelpOperatorDefinition[] = [
  { label: 'AND', insertText: ' AND ', description: 'Both expressions must match', descriptionKey: 'components.searchSyntax.operators.and' },
  { label: 'OR', insertText: ' OR ', description: 'Either expression may match', descriptionKey: 'components.searchSyntax.operators.or' },
  { label: 'NOT', insertText: 'NOT ', description: 'Negate the next expression', descriptionKey: 'components.searchSyntax.operators.not' },
  { label: '-', insertText: '-', description: 'Short negation for a single term or field', descriptionKey: 'components.searchSyntax.operators.minus' },
  { label: ':', insertText: ':', description: 'Broad field match', descriptionKey: 'components.searchSyntax.operators.contains' },
  { label: '=', insertText: '=', description: 'Exact field match', descriptionKey: 'components.searchSyntax.operators.equals' },
  { label: '<>', insertText: '<>', description: 'Exclude an exact field value', descriptionKey: 'components.searchSyntax.operators.notEquals' },
  { label: '>', insertText: '>', description: 'Date is after the supplied value', descriptionKey: 'components.searchSyntax.operators.greaterThan' },
  { label: '>=', insertText: '>=', description: 'Date is on or after the supplied value', descriptionKey: 'components.searchSyntax.operators.greaterOrEqual' },
  { label: '<', insertText: '<', description: 'Date is before the supplied value', descriptionKey: 'components.searchSyntax.operators.lessThan' },
  { label: '<=', insertText: '<=', description: 'Date is on or before the supplied value', descriptionKey: 'components.searchSyntax.operators.lessOrEqual' },
];

const EXAMPLE_STOP_WORDS = new Set(['crowdsecurity', 'crowdsec', 'manual', 'web', 'ui']);

function getSearchHelpExamples(
  page: SearchPage,
  samples: SearchHelpSampleData | undefined,
  features: SearchFeatureFlags,
): SearchHelpExample[] {
  return page === 'alerts'
    ? buildAlertExamples(samples?.alerts, features.originEnabled === true)
    : buildDecisionExamples(samples?.decisions, features.originEnabled === true);
}

function buildAlertExamples(alerts: SlimAlert[] | undefined, includeOriginExample: boolean): SearchHelpExample[] {
  const examples = [
    buildSearchHelpExample(fallbackAlertExamples[0], findAlertFreeTextExample(alerts)),
    buildSearchHelpExample(fallbackAlertExamples[1], findAlertPhraseExample(alerts)),
    buildSearchHelpExample(fallbackAlertExamples[2], findAlertMixedFieldExample(alerts)),
    buildSearchHelpExample(fallbackAlertExamples[3], findAlertDateExample(alerts)),
    buildSearchHelpExample(fallbackAlertExamples[4], findAlertBooleanExample(alerts)),
    buildSearchHelpExample(fallbackAlertExamples[5], findAlertSpecificFieldExample(alerts)),
  ];
  return includeOriginExample ? [...examples, fallbackAlertExamples[6]] : examples;
}

function buildDecisionExamples(decisions: DecisionListItem[] | undefined, includeOriginExample: boolean): SearchHelpExample[] {
  const examples = [
    buildSearchHelpExample(fallbackDecisionExamples[0], findDecisionFreeTextExample(decisions)),
    buildSearchHelpExample(fallbackDecisionExamples[1], findDecisionSemanticExample(decisions)),
    buildSearchHelpExample(fallbackDecisionExamples[2], findDecisionDateExample(decisions)),
    buildSearchHelpExample(fallbackDecisionExamples[3], findDecisionLinkedRecordExample(decisions)),
    buildSearchHelpExample(fallbackDecisionExamples[4], findDecisionBooleanExample(decisions)),
    buildSearchHelpExample(fallbackDecisionExamples[5], findDecisionSimulationExample(decisions)),
  ];
  return includeOriginExample ? [...examples, fallbackDecisionExamples[6]] : examples;
}

function buildSearchHelpExample(fallbackExample: SearchHelpExample, query: string | null): SearchHelpExample {
  return {
    ...fallbackExample,
    query: query ?? fallbackExample.query,
  };
}

function findAlertFreeTextExample(alerts?: SlimAlert[]): string | null {
  for (const alert of alerts ?? []) {
    const terms = uniqueTerms(
      extractExampleTerms(alert.target),
      extractExampleTerms(alert.source?.as_name),
      extractExampleTerms(alert.scenario),
      extractExampleTerms(alert.meta_search),
    );
    if (terms.length >= 2) {
      return `${terms[0]} ${terms[1]}`;
    }
  }
  return null;
}

function findAlertPhraseExample(alerts?: SlimAlert[]): string | null {
  for (const alert of alerts ?? []) {
    const messagePhrase = extractQuotedPhrase(alert.message);
    if (messagePhrase) {
      return messagePhrase;
    }

    const scenario = sanitizeExampleValue(alert.scenario);
    if (scenario) {
      return quoteSearchValue(scenario);
    }
  }
  return null;
}

function findAlertMixedFieldExample(alerts?: SlimAlert[]): string | null {
  for (const alert of alerts ?? []) {
    const country = getAlertCountryExampleValue(alert);
    const term = getAlertTargetOrScenarioTerm(alert);
    if (country && term) {
      return `country:${formatSearchExampleValue(country)} ${term}`;
    }
  }
  return null;
}

function findAlertDateExample(alerts?: SlimAlert[]): string | null {
  for (const alert of alerts ?? []) {
    const dateRange = getUtcDateRangeQuery(alert.created_at);
    if (dateRange) {
      return dateRange;
    }
  }
  return null;
}

function findAlertBooleanExample(alerts?: SlimAlert[]): string | null {
  const countries = collectDistinctValues((alerts ?? []).map(getAlertCountryExampleValue));
  if (countries.length < 2) {
    return null;
  }
  return `country:(${formatSearchExampleValue(countries[0])} OR ${formatSearchExampleValue(countries[1])}) AND -sim:simulated`;
}

function findAlertSpecificFieldExample(alerts?: SlimAlert[]): string | null {
  for (const alert of alerts ?? []) {
    const sourceValue = getAlertSourceExampleValue(alert);
    const target = sanitizeExampleValue(alert.target);
    if (sourceValue && target) {
      return `ip:${formatSearchExampleValue(sourceValue)} AND target:${formatSearchExampleValue(target)}`;
    }
  }
  return null;
}

function findDecisionFreeTextExample(decisions?: DecisionListItem[]): string | null {
  for (const decision of decisions ?? []) {
    const terms = uniqueTerms(
      extractExampleTerms(decision.detail.reason || decision.scenario),
      extractExampleTerms(decision.detail.action),
      extractExampleTerms(decision.detail.type),
    );
    if (terms.length >= 2) {
      return `${terms[0]} ${terms[1]}`;
    }
  }
  return null;
}

function findDecisionSemanticExample(decisions?: DecisionListItem[]): string | null {
  for (const decision of decisions ?? []) {
    const action = sanitizeExampleValue(decision.detail.action);
    if (action) {
      return `status:${isDecisionExpired(decision) ? 'expired' : 'active'} AND action:${formatSearchExampleValue(action)}`;
    }
  }
  return null;
}

function findDecisionDateExample(decisions?: DecisionListItem[]): string | null {
  for (const decision of decisions ?? []) {
    const day = getUtcDateString(decision.created_at);
    const action = sanitizeExampleValue(decision.detail.action);
    if (day && action) {
      return `date>=${day} AND action:${formatSearchExampleValue(action)}`;
    }
  }
  return null;
}

function findDecisionLinkedRecordExample(decisions?: DecisionListItem[]): string | null {
  for (const decision of decisions ?? []) {
    const alertId = decision.detail.alert_id;
    const value = sanitizeExampleValue(decision.value);
    if (alertId !== undefined && alertId !== null && value) {
      return `alert:${String(alertId)} OR ip:${quoteSearchValue(value)}`;
    }
  }
  return null;
}

function findDecisionBooleanExample(decisions?: DecisionListItem[]): string | null {
  const countries = collectDistinctValues((decisions ?? []).map(getDecisionCountryExampleValue));
  if (countries.length < 2) {
    return null;
  }
  return `country:(${formatSearchExampleValue(countries[0])} OR ${formatSearchExampleValue(countries[1])}) AND -duplicate:true`;
}

function findDecisionSimulationExample(decisions?: DecisionListItem[]): string | null {
  for (const decision of decisions ?? []) {
    const target = sanitizeExampleValue(decision.detail.target || undefined);
    if (target) {
      return `target:${formatSearchExampleValue(target)} AND sim:${decision.simulated === true ? 'simulated' : 'live'}`;
    }
  }
  return null;
}

function getAlertCountryExampleValue(alert: SlimAlert): string | null {
  return getCountryExampleValue(alert.source?.cn);
}

function getDecisionCountryExampleValue(decision: DecisionListItem): string | null {
  return getCountryExampleValue(decision.detail.country);
}

function getCountryExampleValue(countryCode: string | undefined): string | null {
  const countryName = sanitizeExampleValue(getCountryName(countryCode));
  if (countryName) {
    return countryName;
  }

  return sanitizeExampleValue(countryCode);
}

function getAlertTargetOrScenarioTerm(alert: SlimAlert): string | null {
  const terms = uniqueTerms(extractExampleTerms(alert.target), extractExampleTerms(alert.scenario));
  return terms[0] ?? null;
}

function getAlertSourceExampleValue(alert: SlimAlert): string | null {
  const value = sanitizeExampleValue(alert.source?.ip) ||
    sanitizeExampleValue(alert.source?.value) ||
    sanitizeExampleValue(alert.source?.range);
  // Blocklist placeholders (0.0.0.0) make a misleading example.
  return value && !isUnspecifiedSourceAddress(value) ? value : null;
}

function uniqueTerms(...groups: string[][]): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];

  for (const group of groups) {
    for (const term of group) {
      if (!seen.has(term)) {
        seen.add(term);
        terms.push(term);
      }
    }
  }

  return terms;
}

function extractExampleTerms(value: string | null | undefined): string[] {
  const normalized = sanitizeExampleValue(value)?.toLowerCase() ?? '';
  if (!normalized) {
    return [];
  }

  return normalized
    .split(/[^a-z0-9]+/i)
    .map((term) => term.trim())
    .filter((term) => term.length >= 2 && /[a-z]/i.test(term) && !EXAMPLE_STOP_WORDS.has(term));
}

function extractQuotedPhrase(value: string | null | undefined): string | null {
  const sanitized = sanitizeExampleValue(value);
  if (!sanitized) {
    return null;
  }

  const words = sanitized.split(/\s+/).filter(Boolean);
  if (words.length < 2) {
    return null;
  }

  return quoteSearchValue(words.slice(0, Math.min(words.length, 4)).join(' '));
}

function sanitizeExampleValue(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }

  const sanitized = value.replace(/"/g, '').replace(/\s+/g, ' ').trim();
  return sanitized || null;
}

function formatSearchExampleValue(value: string): string {
  return /^[A-Za-z0-9._-]+$/.test(value) ? value : quoteSearchValue(value);
}

function quoteSearchValue(value: string): string {
  return `"${value}"`;
}

function collectDistinctValues(values: Array<string | null>): string[] {
  const distinct: string[] = [];
  const seen = new Set<string>();

  for (const value of values) {
    if (!value) {
      continue;
    }

    const normalized = normalizeValue(value);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      distinct.push(value);
    }
  }

  return distinct;
}

function getUtcDateRangeQuery(value: string | undefined): string | null {
  const start = getUtcDateString(value);
  if (!start) {
    return null;
  }

  const end = getNextUtcDateString(start);
  if (!end) {
    return null;
  }

  return `date>=${start} AND date<${end}`;
}

function getUtcDateString(value: string | undefined): string | null {
  const timestamp = parseIsoTimestamp(value);
  if (timestamp === null) {
    return null;
  }

  return new Date(timestamp).toISOString().slice(0, 10);
}

function getNextUtcDateString(day: string): string | null {
  const timestamp = Date.parse(`${day}T00:00:00.000Z`);
  if (Number.isNaN(timestamp)) {
    return null;
  }

  return new Date(timestamp + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

const alertFieldMatchers: AlertFieldMatcherMap = {
  id: (alert, value) => normalizeValue(alert.id) === normalizeValue(value),
  instance: (alert, value) => includesNormalized(`${alert.instance_id || ''} ${alert.instance_name || ''}`, value),
  scenario: (alert, value) => includesNormalized(alert.scenario, value),
  kind: (alert, value) => includesNormalized(alert.kind, value),
  message: (alert, value) => includesNormalized(alert.message, value),
  ip: (alert, value) => getAlertSourceValues(alert).some((candidate) => matchesIpSearchValue(candidate, value)),
  country: (alert, value) => matchesCountryField(alert.source?.cn || '', value),
  region: (alert, value) => includesNormalized(alert.source?.region, value),
  city: (alert, value) => includesNormalized(alert.source?.city, value),
  as: (alert, value) => includesNormalized(alert.source?.as_name, value),
  target: (alert, value) => getAlertTargetValues(alert).some((target) => includesNormalized(target, value)),
  date: (alert, value) => includesNormalized(alert.created_at, value),
  sim: (alert, value) => matchesSimulationTerm(alert.simulated === true, value),
  machine: (alert, value) => getAlertMachineValues(alert).some((machine) => includesNormalized(machine, value)),
  origin: (alert, value) => collectDistinctOrigins(alert.decisions).some((origin) => includesNormalized(origin, value)),
  decision: (alert, value) => getAlertDecisionStates(alert).some((state) => includesNormalized(state, value)),
};

const decisionFieldMatchers: DecisionFieldMatcherMap = {
  id: (decision, value) => normalizeValue(decision.id) === normalizeValue(value),
  instance: (decision, value) => includesNormalized(`${decision.instance_id || ''} ${decision.instance_name || ''}`, value),
  alert: (decision, value) => normalizeValue(decision.detail.alert_id) === normalizeValue(value),
  scenario: (decision, value) => includesNormalized(decision.detail.reason || decision.scenario, value),
  kind: (decision, value) => includesNormalized(decision.kind, value),
  message: (decision, value) => includesNormalized(decision.message, value),
  ip: (decision, value) => matchesIpSearchValue(decision.value, value),
  country: (decision, value) => matchesCountryField(decision.detail.country || '', value),
  region: (decision, value) => includesNormalized(decision.detail.region, value),
  city: (decision, value) => includesNormalized(decision.detail.city, value),
  as: (decision, value) => includesNormalized(decision.detail.as, value),
  target: (decision, value) => getDecisionTargetValues(decision).some((target) => includesNormalized(target, value)),
  date: (decision, value) => includesNormalized(decision.created_at, value),
  action: (decision, value) => includesNormalized(decision.detail.action, value),
  type: (decision, value) => includesNormalized(decision.detail.type, value),
  status: (decision, value) => matchesDecisionStatus(decision, value),
  duplicate: (decision, value) => matchesBoolean(decision.is_duplicate, value),
  sim: (decision, value) => matchesSimulationTerm(decision.simulated === true, value),
  machine: (decision, value) => getDecisionMachineValues(decision).some((machine) => includesNormalized(machine, value)),
  origin: (decision, value) => includesNormalized(decision.detail.origin, value),
};

const alertExactFieldMatchers: AlertFieldMatcherMap = {
  id: (alert, value) => equalsNormalized(alert.id, value),
  instance: (alert, value) => [alert.instance_id, alert.instance_name].some((candidate) => equalsNormalized(candidate, value)),
  scenario: (alert, value) => equalsNormalized(alert.scenario, value),
  kind: (alert, value) => equalsNormalized(alert.kind, value),
  message: (alert, value) => equalsNormalized(alert.message, value),
  ip: (alert, value) => getAlertSourceValues(alert).some((candidate) => equalsNormalized(candidate, value)),
  country: (alert, value) => matchesCountryFieldExact(alert.source?.cn || '', value),
  region: (alert, value) => equalsNormalized(alert.source?.region, value),
  city: (alert, value) => equalsNormalized(alert.source?.city, value),
  as: (alert, value) => equalsNormalized(alert.source?.as_name, value),
  target: (alert, value) => getAlertTargetValues(alert).some((target) => equalsNormalized(target, value)),
  date: (alert, value) => equalsNormalized(alert.created_at, value),
  sim: alertFieldMatchers.sim,
  machine: (alert, value) => getAlertMachineValues(alert).some((machine) => equalsNormalized(machine, value)),
  origin: (alert, value) => collectDistinctOrigins(alert.decisions).some((origin) => equalsNormalized(origin, value)),
  decision: (alert, value) => getAlertDecisionStates(alert).some((state) => equalsNormalized(state, value)),
};

const decisionExactFieldMatchers: DecisionFieldMatcherMap = {
  id: (decision, value) => equalsNormalized(decision.id, value),
  instance: (decision, value) => [decision.instance_id, decision.instance_name].some((candidate) => equalsNormalized(candidate, value)),
  alert: (decision, value) => equalsNormalized(decision.detail.alert_id, value),
  scenario: (decision, value) => equalsNormalized(decision.detail.reason || decision.scenario, value),
  kind: (decision, value) => equalsNormalized(decision.kind, value),
  message: (decision, value) => equalsNormalized(decision.message, value),
  ip: (decision, value) => equalsNormalized(decision.value, value),
  country: (decision, value) => matchesCountryFieldExact(decision.detail.country || '', value),
  region: (decision, value) => equalsNormalized(decision.detail.region, value),
  city: (decision, value) => equalsNormalized(decision.detail.city, value),
  as: (decision, value) => equalsNormalized(decision.detail.as, value),
  target: (decision, value) => getDecisionTargetValues(decision).some((target) => equalsNormalized(target, value)),
  date: (decision, value) => equalsNormalized(decision.created_at, value),
  action: (decision, value) => equalsNormalized(decision.detail.action, value),
  type: (decision, value) => equalsNormalized(decision.detail.type, value),
  status: decisionFieldMatchers.status,
  duplicate: decisionFieldMatchers.duplicate,
  sim: decisionFieldMatchers.sim,
  machine: (decision, value) => getDecisionMachineValues(decision).some((machine) => equalsNormalized(machine, value)),
  origin: (decision, value) => equalsNormalized(decision.detail.origin, value),
};

const alertFieldEmptyMatchers: AlertFieldEmptyMatcherMap = {
  id: () => false,
  instance: (alert) => isEmptyValue(alert.instance_id),
  scenario: (alert) => isEmptyValue(alert.scenario),
  kind: (alert) => isEmptyValue(alert.kind),
  message: (alert) => isEmptyValue(alert.message),
  // Blocklist placeholders (0.0.0.0) name no source, like a missing one.
  ip: (alert) => [alert.source?.ip, alert.source?.value, alert.source?.range]
    .every((value) => isEmptyValue(value) || isUnspecifiedSourceAddress(value)),
  country: (alert) => isEmptyValue(alert.source?.cn),
  region: (alert) => isEmptyValue(alert.source?.region),
  city: (alert) => isEmptyValue(alert.source?.city),
  as: (alert) => isEmptyValue(alert.source?.as_name),
  target: (alert) => getAlertTargetValues(alert).length === 0,
  date: (alert) => isEmptyValue(alert.created_at),
  sim: () => false,
  machine: (alert) => getAlertMachineValues(alert).length === 0,
  origin: (alert) => collectDistinctOrigins(alert.decisions).length === 0,
  decision: (alert) => getAlertDecisionStates(alert).length === 0,
};

const decisionFieldEmptyMatchers: DecisionFieldEmptyMatcherMap = {
  id: () => false,
  instance: (decision) => isEmptyValue(decision.instance_id),
  alert: (decision) => isEmptyValue(decision.detail.alert_id),
  scenario: (decision) => isEmptyValue(decision.detail.reason || decision.scenario),
  kind: (decision) => isEmptyValue(decision.kind),
  message: (decision) => isEmptyValue(decision.message),
  ip: (decision) => isEmptyValue(decision.value),
  country: (decision) => isEmptyValue(decision.detail.country),
  region: (decision) => isEmptyValue(decision.detail.region),
  city: (decision) => isEmptyValue(decision.detail.city),
  as: (decision) => isEmptyValue(decision.detail.as),
  target: (decision) => getDecisionTargetValues(decision).length === 0,
  date: (decision) => isEmptyValue(decision.created_at),
  action: (decision) => isEmptyValue(decision.detail.action),
  type: (decision) => isEmptyValue(decision.detail.type),
  status: () => false,
  duplicate: () => false,
  sim: () => false,
  machine: (decision) => getDecisionMachineValues(decision).length === 0,
  origin: (decision) => isEmptyValue(decision.detail.origin),
};

export function getSearchHelpDefinition(
  page: SearchPage,
  features: SearchFeatureFlags = {},
  samples?: SearchHelpSampleData,
): SearchHelpDefinition {
  return {
    page,
    title: page === 'alerts' ? 'Alert Search Syntax' : 'Decision Search Syntax',
    titleKey: page === 'alerts' ? 'components.searchSyntax.alerts.title' : 'components.searchSyntax.decisions.title',
    summary: 'Start with normal free-text search, then add exact phrases, field filters, and date comparisons only when you need them. Use `field:value` for broad matches, `=` / `<>` for exact field checks, and `date>=2026-03-24` style comparisons for time-based filters.',
    summaryKey: 'components.searchSyntax.summary',
    tips: [
      {
        text: 'Click any field or operator below to insert it into the search box.',
        translationKey: 'components.searchSyntax.tips.insert',
      },
      {
        text: 'Use the `date` field with `YYYY-MM-DD` or a full ISO timestamp such as `2026-03-24T10:00:00Z`.',
        translationKey: 'components.searchSyntax.tips.date',
      },
      {
        text: 'If you want literal text such as `AND`, `OR`, `NOT`, or `date`, wrap it in double quotes like `"AND"`.',
        translationKey: 'components.searchSyntax.tips.literal',
      },
      {
        text: 'Boolean operators, unary `-`, and parentheses can be combined with fielded and date searches.',
        translationKey: 'components.searchSyntax.tips.boolean',
      },
    ],
    operators: searchHelpOperators,
    fields: getFieldDefinitions(page, features),
    examples: getSearchHelpExamples(page, samples, features),
  };
}

export function compileAlertSearch(
  query: string,
  features: SearchFeatureFlags = {},
  dateOptions: SearchDateOptions = {},
): AlertSearchCompileResult {
  const help = getSearchHelpDefinition('alerts', features);
  const fieldMap = getFieldMap('alerts', features);
  const parsed = parseQuery(query, fieldMap, dateOptions);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error, help };
  }

  return {
    ok: true,
    ast: parsed.ast,
    help,
    predicate: (alert) => parsed.ast === null || evaluateNode(
      parsed.ast,
      alert,
      alertFieldMatchers,
      alertExactFieldMatchers,
      alertFieldEmptyMatchers,
      matchAlertFreeText,
      undefined,
      parsed.dateRanges,
    ),
  };
}

export function compileDecisionSearch(
  query: string,
  features: SearchFeatureFlags = {},
  dateOptions: SearchDateOptions = {},
): DecisionSearchCompileResult {
  const help = getSearchHelpDefinition('decisions', features);
  const fieldMap = getFieldMap('decisions', features);
  const parsed = parseQuery(query, fieldMap, dateOptions);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error, help };
  }

  return {
    ok: true,
    ast: parsed.ast,
    help,
    predicate: (decision) => parsed.ast === null || evaluateNode(
      parsed.ast,
      decision,
      decisionFieldMatchers,
      decisionExactFieldMatchers,
      decisionFieldEmptyMatchers,
      matchDecisionFreeText,
      undefined,
      parsed.dateRanges,
    ),
  };
}

export function serializeSearchNode(node: SearchNode | null): string {
  return node ? serializeNode(node, 0) : '';
}

export function removeSearchField(node: SearchNode | null, field: string): SearchNode | null {
  if (!node) return null;
  const normalizedField = field.toLowerCase();

  if (
    (node.kind === 'field' || node.kind === 'comparison')
    && node.field.toLowerCase() === normalizedField
  ) {
    return null;
  }

  if (node.kind === 'not') {
    const expression = removeSearchField(node.expression, normalizedField);
    return expression ? { ...node, expression } : null;
  }

  if (node.kind === 'binary') {
    const left = removeSearchField(node.left, normalizedField);
    const right = removeSearchField(node.right, normalizedField);
    if (!left) return right;
    if (!right) return left;
    return { ...node, left, right };
  }

  return node;
}

export function getSearchFacetSelection(node: SearchNode | null, field: string): SearchFacetSelection {
  const included = new Set<string>();
  const excluded = new Set<string>();
  collectFacetValues(node, field.toLowerCase(), false, included, excluded);
  return { included: [...included], excluded: [...excluded] };
}

export function replaceSearchFacetSelection(
  node: SearchNode | null,
  field: string,
  selection: SearchFacetSelection,
): SearchNode | null {
  const base = removeSearchField(node, field);
  const facet = buildFacetSelectionNode(field, selection);
  if (!base) return facet;
  if (!facet) return base;
  return { kind: 'binary', operator: 'AND', left: base, right: facet };
}

export function getSearchDateRange(node: SearchNode | null): SearchDateRange {
  const range: SearchDateRange = { start: '', end: '' };
  collectSearchDateRange(node, range, false);
  return range;
}

export function replaceSearchDateRange(
  node: SearchNode | null,
  range: SearchDateRange,
): SearchNode | null {
  const base = removeSearchField(node, 'date');
  let dateRange: SearchNode | null = null;

  if (range.start) {
    dateRange = {
      kind: 'comparison',
      field: 'date',
      operator: '>=',
      value: range.start,
      quoted: false,
    };
  }
  if (range.end) {
    const end: SearchNode = {
      kind: 'comparison',
      field: 'date',
      operator: '<=',
      value: range.end,
      quoted: false,
    };
    dateRange = dateRange
      ? { kind: 'binary', operator: 'AND', left: dateRange, right: end }
      : end;
  }

  if (!base) return dateRange;
  if (!dateRange) return base;
  return { kind: 'binary', operator: 'AND', left: base, right: dateRange };
}

function collectSearchDateRange(node: SearchNode | null, range: SearchDateRange, negated: boolean): void {
  if (!node) return;
  if (!negated && node.kind === 'comparison' && node.field.toLowerCase() === 'date') {
    if (node.operator === '>=' || node.operator === '>') {
      if (!range.start || node.value > range.start) range.start = node.value;
    }
    if (node.operator === '<=' || node.operator === '<') {
      if (!range.end || node.value < range.end) range.end = node.value;
    }
    return;
  }
  if (node.kind === 'not') {
    collectSearchDateRange(node.expression, range, !negated);
    return;
  }
  if (node.kind === 'field') {
    return;
  }
  if (node.kind === 'binary') {
    collectSearchDateRange(node.left, range, negated);
    collectSearchDateRange(node.right, range, negated);
  }
}

function serializeNode(node: SearchNode, parentPrecedence: number): string {
  const precedence = searchNodePrecedence(node);
  let serialized: string;

  if (node.kind === 'term') {
    serialized = formatSearchValue(node.value, node.quoted);
  } else if (node.kind === 'comparison') {
    serialized = `${node.field}${node.operator}${formatSearchValue(
      node.value,
      node.quoted,
      node.field.toLowerCase() === 'date',
    )}`;
  } else if (node.kind === 'field') {
    const expression = node.expression.kind === 'binary'
      ? `(${serializeNode(node.expression, 0)})`
      : serializeNode(node.expression, precedence);
    serialized = `${node.field}:${expression}`;
  } else if (node.kind === 'not') {
    serialized = `NOT ${serializeNode(node.expression, precedence)}`;
  } else {
    serialized = `${serializeNode(node.left, precedence)} ${node.operator} ${serializeNode(node.right, precedence)}`;
  }

  return precedence < parentPrecedence ? `(${serialized})` : serialized;
}

function searchNodePrecedence(node: SearchNode): number {
  if (node.kind === 'binary') return node.operator === 'OR' ? 1 : 2;
  if (node.kind === 'not') return 3;
  return 4;
}

export function formatSearchValue(value: string, forceQuote = false, allowColon = false): string {
  if (
    forceQuote
    || value.length === 0
    || (allowColon ? /[\s"\\()<>=]/ : /[\s"\\():<>=]/).test(value)
    || /^(?:AND|OR|NOT)$/i.test(value)
  ) {
    return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  }
  return value;
}

function collectFacetValues(
  node: SearchNode | null,
  field: string,
  negated: boolean,
  included: Set<string>,
  excluded: Set<string>,
  scoped = false,
): void {
  if (!node) return;

  if (node.kind === 'term') {
    if (scoped) {
      (negated ? excluded : included).add(node.value);
    }
    return;
  }

  if (node.kind === 'comparison') {
    if (node.field === field && (node.operator === '=' || node.operator === '<>')) {
      const isExcluded = negated !== (node.operator === '<>');
      (isExcluded ? excluded : included).add(node.value);
    }
    return;
  }

  if (node.kind === 'not') {
    collectFacetValues(node.expression, field, !negated, included, excluded, scoped);
    return;
  }

  if (node.kind === 'field') {
    collectFacetValues(
      node.expression,
      field,
      negated,
      included,
      excluded,
      node.field === field,
    );
    return;
  }

  collectFacetValues(node.left, field, negated, included, excluded, scoped);
  collectFacetValues(node.right, field, negated, included, excluded, scoped);
}

function buildFacetSelectionNode(field: string, selection: SearchFacetSelection): SearchNode | null {
  const included = [...new Set(selection.included)];
  const excluded = [...new Set(selection.excluded)].filter((value) => !included.includes(value));
  let result: SearchNode | null = null;

  if (included.length > 0) {
    let expression: SearchNode = {
      kind: 'comparison',
      field,
      operator: '=',
      value: included[0],
      quoted: false,
    };
    for (const value of included.slice(1)) {
      expression = {
        kind: 'binary',
        operator: 'OR',
        left: expression,
        right: {
          kind: 'comparison',
          field,
          operator: '=',
          value,
          quoted: false,
        },
      };
    }
    result = expression;
  }

  for (const value of excluded) {
    const exclusion: SearchNode = {
      kind: 'comparison',
      field,
      operator: '<>',
      value,
      quoted: false,
    };
    result = result
      ? { kind: 'binary', operator: 'AND', left: result, right: exclusion }
      : exclusion;
  }

  return result;
}

export function analyzeSearchQuery(
  query: string,
  page: SearchPage,
  features: SearchFeatureFlags = {},
): SearchQueryAnalysis {
  const fieldMap = getFieldMap(page, features);
  const { trimmedQuery, trimOffset } = normalizeSearchQuery(query);

  if (!trimmedQuery) {
    return { tokens: [], error: null };
  }

  const tokenResult = tokenizeQuery(trimmedQuery, fieldMap);
  if (!tokenResult.ok) {
    return {
      tokens: [],
      error: shiftParseError(tokenResult.error, query, trimOffset),
    };
  }

  const tokens = classifyHighlightTokens(tokenResult.tokens, fieldMap).map((token) => ({
    ...token,
    start: token.start + trimOffset,
    end: token.end + trimOffset,
  }));
  const parser = new SearchParser(trimmedQuery, tokenResult.tokens, fieldMap, {});
  const parsed = parser.parse();

  return {
    tokens,
    error: parsed.ok ? null : shiftParseError(parsed.error, query, trimOffset),
  };
}

function getFieldDefinitions(page: SearchPage, features: SearchFeatureFlags): SearchFieldDefinition[] {
  const definitions = page === 'alerts' ? alertFieldDefinitions : decisionFieldDefinitions;
  return definitions.filter((definition) => isFieldAvailable(definition, features));
}

function getFieldMap(page: SearchPage, features: SearchFeatureFlags): FieldMap {
  const map: FieldMap = new Map();
  for (const definition of getFieldDefinitions(page, features)) {
    map.set(definition.name.toLowerCase(), definition);
    for (const alias of definition.aliases) {
      map.set(alias.toLowerCase(), definition);
    }
  }
  return map;
}

function isFieldAvailable(definition: SearchFieldDefinition, features: SearchFeatureFlags): boolean {
  void definition;
  void features;
  return true;
}

type ParsedDateRange = { start: number; end: number; precision: 'day' | 'hour' | 'instant' };
type ParsedQuery =
  | { ok: true; ast: SearchNode | null; dateRanges?: ReadonlyMap<string, ParsedDateRange> }
  | { ok: false; error: SearchParseError };

function parseQuery(
  query: string,
  fieldMap: FieldMap,
  dateOptions: SearchDateOptions,
): ParsedQuery {
  const { trimmedQuery, trimOffset } = normalizeSearchQuery(query);
  if (!trimmedQuery) {
    return { ok: true, ast: null };
  }

  const tokenResult = tokenizeQuery(trimmedQuery, fieldMap);
  if (!tokenResult.ok) {
    return {
      ok: false,
      error: shiftParseError(tokenResult.error, query, trimOffset),
    };
  }

  const parser = new SearchParser(trimmedQuery, tokenResult.tokens, fieldMap, dateOptions);
  const parsed = parser.parse();
  if (!parsed.ok) {
    return {
      ok: false,
      error: shiftParseError(parsed.error, query, trimOffset),
    };
  }

  return parsed;
}

function tokenizeQuery(query: string, fieldMap: FieldMap): { ok: true; tokens: SearchToken[] } | { ok: false; error: SearchParseError } {
  const tokens: SearchToken[] = [];
  let index = 0;
  const lowercaseBooleanMode = enableLowercaseBooleanMode(query);

  while (index < query.length) {
    const char = query[index];

    if (isWhitespace(char)) {
      index += 1;
      continue;
    }

    if (char === '(') {
      tokens.push({ type: 'lparen', start: index, end: index + 1 });
      index += 1;
      continue;
    }

    if (char === ')') {
      tokens.push({ type: 'rparen', start: index, end: index + 1 });
      index += 1;
      continue;
    }

    if (char === '"') {
      const quoted = readQuotedString(query, index + 1);
      if (!quoted) {
        return {
          ok: false,
          error: createParseError(query, 'Unterminated quoted phrase', index, 1),
        };
      }
      tokens.push({
        type: 'string',
        value: quoted.value,
        start: index,
        end: quoted.end + 1,
      });
      index = quoted.end + 1;
      continue;
    }

    if (char === '-' && isUnaryMinusBoundary(query, index)) {
      tokens.push({ type: 'minus', start: index, end: index + 1 });
      index += 1;
      continue;
    }

    const start = index;
    let value = '';
    while (index < query.length) {
      const current = query[index];
      if (isWhitespace(current) || current === '(' || current === ')' || current === '"') {
        break;
      }

      if (shouldSplitComparator(value, query, index, fieldMap)) {
        break;
      }

      value += current;
      index += 1;
    }

    if (!value) {
      const comparator = readComparatorToken(query, index);
      if (comparator) {
        tokens.push({
          type: 'comparator',
          value: comparator.value,
          start: index,
          end: index + comparator.length,
        });
        index += comparator.length;
        continue;
      }

      return {
        ok: false,
        error: createParseError(query, `Unexpected character \`${query[index]}\``, index, 1),
      };
    }

    const operator = toOperatorToken(value, lowercaseBooleanMode);
    if (operator) {
      tokens.push({
        type: 'operator',
        value: operator,
        start,
        end: start + value.length,
      });
    } else {
      tokens.push({
        type: 'word',
        value,
        start,
        end: start + value.length,
      });
    }

    const comparator = readComparatorToken(query, index);
    if (comparator && shouldSplitComparator(value, query, index, fieldMap)) {
      tokens.push({
        type: 'comparator',
        value: comparator.value,
        start: index,
        end: index + comparator.length,
      });
      index += comparator.length;
    }
  }

  return { ok: true, tokens };
}

function normalizeSearchQuery(query: string): { trimmedQuery: string; trimOffset: number } {
  const trimmedQuery = query.trim();
  return {
    trimmedQuery,
    trimOffset: query.indexOf(trimmedQuery),
  };
}

function shiftParseError(error: SearchParseError, originalQuery: string, offset: number): SearchParseError {
  return {
    ...error,
    query: originalQuery,
    position: error.position + offset,
  };
}

function classifyHighlightTokens(tokens: SearchToken[], fieldMap: FieldMap): SearchHighlightToken[] {
  return tokens.map((token, index) => {
    if (token.type === 'word') {
      const nextToken = tokens[index + 1];
      const definition = fieldMap.get(token.value.toLowerCase());
      if (definition && nextToken?.type === 'comparator') {
        return {
          kind: 'field',
          start: token.start,
          end: token.end,
          value: token.value,
          normalizedValue: definition.name,
        };
      }

      return {
        kind: 'term',
        start: token.start,
        end: token.end,
        value: token.value,
      };
    }

    if (token.type === 'string') {
      return {
        kind: 'string',
        start: token.start,
        end: token.end,
        value: token.value,
      };
    }

    if (token.type === 'operator') {
      return {
        kind: 'booleanOperator',
        start: token.start,
        end: token.end,
        value: token.value,
        normalizedValue: token.value,
      };
    }

    if (token.type === 'comparator') {
      return {
        kind: 'comparator',
        start: token.start,
        end: token.end,
        value: token.value,
        normalizedValue: token.value === ':' ? ':' : normalizeComparisonOperator(token.value),
      };
    }

    if (token.type === 'minus') {
      return {
        kind: 'negation',
        start: token.start,
        end: token.end,
        value: '-',
      };
    }

    return {
      kind: 'paren',
      start: token.start,
      end: token.end,
      value: token.type === 'lparen' ? '(' : ')',
    };
  });
}

function shouldSplitComparator(currentValue: string, query: string, index: number, fieldMap: FieldMap): boolean {
  const comparator = readComparatorToken(query, index);
  if (!comparator) {
    return false;
  }

  const nextChar = query[index + comparator.length] || '';
  if (!currentValue) {
    return false;
  }

  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(currentValue)) {
    return false;
  }

  if (comparator.value === ':' && (nextChar === ':' || nextChar === '/')) {
    return false;
  }

  if (fieldMap.has(currentValue.toLowerCase())) {
    return true;
  }

  if (comparator.value === ':') {
    return nextChar === '"' || nextChar === '(' || /[A-Za-z_]/.test(nextChar) || isWhitespace(nextChar);
  }

  return nextChar === '"' || /[A-Za-z0-9_-]/.test(nextChar);
}

function readComparatorToken(query: string, index: number): { value: SearchComparatorTokenValue; length: number } | null {
  for (const value of ['<=', '>=', '=>', '<>', ':', '<', '>', '='] as const) {
    if (query.startsWith(value, index)) {
      return { value, length: value.length };
    }
  }
  return null;
}

function enableLowercaseBooleanMode(query: string): boolean {
  return /(^|\s)-(?=\S)|[()"]|[A-Za-z_][A-Za-z0-9_-]*\s*(?::|<=|>=|=>|<>|=|<|>)|\b(?:AND|OR|NOT)\b/.test(query);
}

function toOperatorToken(value: string, lowercaseBooleanMode: boolean): 'AND' | 'OR' | 'NOT' | null {
  const normalized = value.toUpperCase();
  if (!['AND', 'OR', 'NOT'].includes(normalized)) {
    return null;
  }

  if (value === normalized || lowercaseBooleanMode) {
    return normalized as 'AND' | 'OR' | 'NOT';
  }

  return null;
}

function readQuotedString(query: string, startIndex: number): { value: string; end: number } | null {
  let value = '';
  for (let index = startIndex; index < query.length; index += 1) {
    if (query[index] === '"') {
      return { value, end: index };
    }
    if (query[index] === '\\' && index + 1 < query.length) {
      const escaped = query[index + 1];
      if (escaped === '"' || escaped === '\\') {
        value += escaped;
        index += 1;
        continue;
      }
    }
    value += query[index];
  }
  return null;
}

function isUnaryMinusBoundary(query: string, index: number): boolean {
  const previous = query[index - 1];
  const next = query[index + 1];
  const previousAllowsUnary = previous === undefined || isWhitespace(previous) || previous === '(' || previous === ':' || previous === '=' || previous === '<' || previous === '>';
  return previousAllowsUnary && Boolean(next) && !isWhitespace(next);
}

class SearchParser {
  private index = 0;
  // Keep the validated boundaries local to this query and its time zone.
  private dateRanges?: Map<string, ParsedDateRange>;

  constructor(
    private readonly query: string,
    private readonly tokens: SearchToken[],
    private readonly fieldMap: FieldMap,
    private readonly dateOptions: SearchDateOptions,
  ) {}

  parse(): ParsedQuery {
    if (this.tokens.length === 0) {
      return { ok: true, ast: null };
    }

    try {
      const ast = this.parseOr();
      if (this.current()) {
        const token = this.current()!;
        throw this.error(`Unexpected token \`${tokenToText(token)}\``, token.start, token.end - token.start, tokenToText(token));
      }
      return { ok: true, ast, dateRanges: this.dateRanges };
    } catch (error) {
      return { ok: false, error: error as SearchParseError };
    }
  }

  private parseOr(): SearchNode {
    let left = this.parseAnd();
    while (this.isOperator('OR')) {
      this.index += 1;
      left = {
        kind: 'binary',
        operator: 'OR',
        left,
        right: this.parseAnd(),
      };
    }
    return left;
  }

  private parseAnd(): SearchNode {
    let left = this.parseUnary();
    while (true) {
      if (this.isOperator('AND')) {
        this.index += 1;
      } else if (!this.isImplicitAndStart()) {
        break;
      }

      left = {
        kind: 'binary',
        operator: 'AND',
        left,
        right: this.parseUnary(),
      };
    }
    return left;
  }

  private parseUnary(): SearchNode {
    const token = this.current();
    if (!token) {
      throw this.error('Unexpected end of query', this.query.length, 0);
    }

    if (token.type === 'minus' || this.isOperator('NOT')) {
      this.index += 1;
      return {
        kind: 'not',
        expression: this.parseUnary(),
      };
    }

    if (this.isFieldPrefix()) {
      const fieldToken = this.current() as SearchToken & { type: 'word' };
      const comparatorToken = this.peek(1) as SearchToken & { type: 'comparator' };
      const definition = this.fieldMap.get(fieldToken.value.toLowerCase());
      if (!definition) {
        throw this.error(`Unknown field \`${fieldToken.value}\``, fieldToken.start, fieldToken.end - fieldToken.start, fieldToken.value);
      }

      this.index += 2;
      if (!this.current()) {
        throw this.error(`Missing search value after \`${fieldToken.value}${comparatorToken.value}\``, comparatorToken.end, 0, fieldToken.value);
      }

      if (comparatorToken.value === ':') {
        return {
          kind: 'field',
          field: definition.name,
          expression: this.parseUnary(),
        };
      }

      const operator = normalizeComparisonOperator(comparatorToken.value);
      if (!supportsComparisonOperator(definition, operator)) {
        throw this.error(
          `Operator \`${comparatorToken.value}\` is only supported for date fields`,
          comparatorToken.start,
          comparatorToken.end - comparatorToken.start,
          comparatorToken.value,
        );
      }

      const valueToken = this.current();
      if (!valueToken) {
        throw this.error(`Missing search value after \`${fieldToken.value}${comparatorToken.value}\``, comparatorToken.end, 0, fieldToken.value);
      }
      if (valueToken.type !== 'word' && valueToken.type !== 'string') {
        throw this.error(
          `Expected a value after \`${fieldToken.value}${comparatorToken.value}\``,
          valueToken.start,
          valueToken.end - valueToken.start,
          tokenToText(valueToken),
        );
      }

      if (definition.valueType === 'date') {
        const range = parseSearchDateValue(valueToken.value, this.dateOptions);
        if (!range) {
          throw this.error(
            'Invalid date value. Use `YYYY-MM-DD` or an ISO timestamp',
            valueToken.start,
            valueToken.end - valueToken.start,
            valueToken.value,
          );
        }
        this.dateRanges ??= new Map();
        this.dateRanges.set(valueToken.value, range);
      }

      this.index += 1;
      return {
        kind: 'comparison',
        field: definition.name,
        operator,
        value: valueToken.value,
        quoted: valueToken.type === 'string',
      };
    }

    return this.parsePrimary();
  }

  private parsePrimary(): SearchNode {
    const token = this.current();
    if (!token) {
      throw this.error('Unexpected end of query', this.query.length, 0);
    }

    if (token.type === 'word' || token.type === 'string') {
      this.index += 1;
      return {
        kind: 'term',
        value: token.value,
        quoted: token.type === 'string',
      };
    }

    if (token.type === 'lparen') {
      this.index += 1;
      let expression: SearchNode;
      try {
        expression = this.parseOr();
      } catch (error) {
        const parseError = error as SearchParseError;
        if (parseError.message === 'Unexpected end of query') {
          throw this.error('Missing closing parenthesis', token.start, 1);
        }
        throw error;
      }
      const closing = this.current();
      if (!closing || closing.type !== 'rparen') {
        throw this.error('Missing closing parenthesis', token.start, 1);
      }
      this.index += 1;
      return expression;
    }

    throw this.error(`Unexpected token \`${tokenToText(token)}\``, token.start, token.end - token.start, tokenToText(token));
  }

  private isFieldPrefix(): boolean {
    const current = this.current();
    const next = this.peek(1);
    return current?.type === 'word' && next?.type === 'comparator';
  }

  private isImplicitAndStart(): boolean {
    const token = this.current();
    if (!token) {
      return false;
    }
    if (token.type === 'rparen' || (token.type === 'operator' && token.value === 'OR')) {
      return false;
    }
    return true;
  }

  private isOperator(operator: 'AND' | 'OR' | 'NOT'): boolean {
    const token = this.current();
    return token?.type === 'operator' && token.value === operator;
  }

  private current(): SearchToken | undefined {
    return this.tokens[this.index];
  }

  private peek(offset: number): SearchToken | undefined {
    return this.tokens[this.index + offset];
  }

  private error(message: string, position: number, length: number, token?: string): SearchParseError {
    return createParseError(this.query, message, position, length, token);
  }
}

function createParseError(query: string, message: string, position: number, length: number, token?: string): SearchParseError {
  return {
    message,
    position,
    length,
    query,
    token,
  };
}

function tokenToText(token: SearchToken): string {
  if (token.type === 'lparen') return '(';
  if (token.type === 'rparen') return ')';
  if (token.type === 'comparator') return token.value;
  if ('value' in token) {
    return token.value;
  }
  return '-';
}

function evaluateNode<T>(
  node: SearchNode,
  item: T,
  fieldMatchers: Record<string, (item: T, value: string) => boolean>,
  exactFieldMatchers: Record<string, (item: T, value: string) => boolean>,
  fieldEmptyMatchers: Record<string, (item: T) => boolean>,
  freeTextMatcher: (item: T, value: string) => boolean,
  scopedField?: string,
  dateRanges?: ReadonlyMap<string, ParsedDateRange>,
): boolean {
  switch (node.kind) {
    case 'term':
      if (scopedField) {
        if (isEmptyValue(node.value)) {
          return fieldEmptyMatchers[scopedField]?.(item) === true;
        }
        return fieldMatchers[scopedField]?.(item, node.value) === true;
      }
      return freeTextMatcher(item, node.value);
    case 'comparison':
      return compareFieldValue(item, node.field, node.operator, node.value, exactFieldMatchers, fieldEmptyMatchers, dateRanges);
    case 'field':
      return evaluateNode(node.expression, item, fieldMatchers, exactFieldMatchers, fieldEmptyMatchers, freeTextMatcher, node.field, dateRanges);
    case 'not':
      return !evaluateNode(node.expression, item, fieldMatchers, exactFieldMatchers, fieldEmptyMatchers, freeTextMatcher, scopedField, dateRanges);
    case 'binary':
      if (node.operator === 'AND') {
        return evaluateNode(node.left, item, fieldMatchers, exactFieldMatchers, fieldEmptyMatchers, freeTextMatcher, scopedField, dateRanges) &&
          evaluateNode(node.right, item, fieldMatchers, exactFieldMatchers, fieldEmptyMatchers, freeTextMatcher, scopedField, dateRanges);
      }
      return evaluateNode(node.left, item, fieldMatchers, exactFieldMatchers, fieldEmptyMatchers, freeTextMatcher, scopedField, dateRanges) ||
        evaluateNode(node.right, item, fieldMatchers, exactFieldMatchers, fieldEmptyMatchers, freeTextMatcher, scopedField, dateRanges);
    default:
      return false;
  }
}

// Free text only needs one match. Check fields lazily so common hits skip
// country lookups and avoid building distinct target, machine and origin lists.
function matchAlertFreeText(alert: SlimAlert, value: string): boolean {
  const term = normalizeValue(value);
  const source = alert.source;
  return normalizeValue(alert.scenario).includes(term)
    || normalizeValue(alert.kind).includes(term)
    || normalizeValue(alert.message).includes(term)
    || matchesIpSearchValue(source?.ip, term)
    || matchesIpSearchValue(source?.value, term)
    || matchesIpSearchValue(source?.range, term)
    || normalizeValue(source?.as_name).includes(term)
    || normalizeValue(source?.cn).includes(term)
    || normalizeValue(getCountryName(source?.cn)).includes(term)
    || normalizeValue(alert.meta_search).includes(term)
    || normalizeValue(alert.simulated === true ? 'simulation simulated' : 'live').includes(term)
    || normalizeValue(alert.target).includes(term)
    || alert.targets?.some((target) => normalizeValue(target).includes(term)) === true
    || normalizeValue(alert.machine_id).includes(term)
    || normalizeValue(alert.machine_alias).includes(term)
    || alert.decisions?.some((decision) => normalizeValue(decision?.origin).includes(term)) === true;
}

function matchDecisionFreeText(decision: DecisionListItem, value: string): boolean {
  const term = normalizeValue(value);
  const detail = decision.detail;
  return normalizeValue(detail.reason || decision.scenario).includes(term)
    || normalizeValue(decision.message).includes(term)
    || matchesIpSearchValue(decision.value, term)
    || normalizeValue(detail.country).includes(term)
    || normalizeValue(getCountryName(detail.country)).includes(term)
    || normalizeValue(detail.as).includes(term)
    || normalizeValue(detail.action).includes(term)
    || normalizeValue(detail.type).includes(term)
    || normalizeValue(detail.origin).includes(term)
    || normalizeValue(decision.simulated === true ? 'simulation simulated' : 'live').includes(term)
    || normalizeValue(detail.target).includes(term)
    || detail.targets?.some((target) => normalizeValue(target).includes(term)) === true
    || normalizeValue(decision.machine_id).includes(term)
    || normalizeValue(decision.machine_alias).includes(term)
    || normalizeValue(decision.machine).includes(term);
}

function distinctSearchValues(values: Array<string | null | undefined>): string[] {
  const distinct = new Map<string, string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const normalized = trimmed.toLowerCase();
    if (!distinct.has(normalized)) distinct.set(normalized, trimmed);
  }
  return [...distinct.values()];
}

function getAlertTargetValues(alert: SlimAlert): string[] {
  return distinctSearchValues([...(alert.targets || []), alert.target]);
}

function getDecisionTargetValues(decision: DecisionListItem): string[] {
  return distinctSearchValues([...(decision.detail.targets || []), decision.detail.target]);
}

function getAlertMachineValues(alert: SlimAlert): string[] {
  return distinctSearchValues([alert.machine_id, alert.machine_alias, resolveMachineName(alert)]);
}

function getDecisionMachineValues(decision: DecisionListItem): string[] {
  return distinctSearchValues([
    decision.machine_id,
    decision.machine_alias,
    decision.machine,
  ]);
}

function normalizeComparisonOperator(value: Exclude<SearchComparatorTokenValue, ':'>): SearchComparisonOperator {
  return value === '=>' ? '>=' : value;
}

function supportsComparisonOperator(definition: SearchFieldDefinition, operator: SearchComparisonOperator): boolean {
  if (operator === '=' || operator === '<>') {
    return true;
  }
  return definition.valueType === 'date';
}

function compareFieldValue<T>(
  item: T,
  field: string,
  operator: SearchComparisonOperator,
  value: string,
  fieldMatchers: Record<string, (item: T, value: string) => boolean>,
  fieldEmptyMatchers: Record<string, (item: T) => boolean>,
  dateRanges?: ReadonlyMap<string, ParsedDateRange>,
): boolean {
  if (field === 'date') {
    return compareDateValue((item as { created_at?: string }).created_at, operator, dateRanges?.get(value));
  }

  const matcher = fieldMatchers[field];
  if (!matcher) {
    return false;
  }

  if (isEmptyValue(value)) {
    const matchesEmpty = fieldEmptyMatchers[field]?.(item) === true;
    return operator === '=' ? matchesEmpty : !matchesEmpty;
  }

  if (field === 'sim') {
    const parsed = parseSimulationSearchValue(value);
    if (parsed === null) {
      return false;
    }
    return operator === '=' ? matcher(item, value) : !matcher(item, value);
  }

  if (operator === '=') {
    return matcher(item, value);
  }

  if (operator === '<>') {
    return !matcher(item, value);
  }

  return false;
}

function getAlertSourceValues(alert: SlimAlert): string[] {
  return [alert.source?.ip, alert.source?.value, alert.source?.range].filter((value): value is string => Boolean(value));
}

export function matchesIpSearchValue(candidate: string | number | null | undefined, value: string): boolean {
  const normalizedCandidate = normalizeValue(candidate);
  const normalizedValue = normalizeValue(value);
  if (!normalizedCandidate || !normalizedValue) {
    return false;
  }

  if (normalizedCandidate === normalizedValue) {
    return true;
  }

  if (!normalizedValue.includes('/')) return normalizedCandidate.includes(normalizedValue);
  const filterCidr = parseCidrRange(normalizedValue);
  if (filterCidr) {
    const candidateIp = parseIpAddress(normalizedCandidate);
    if (candidateIp && candidateIp.version === filterCidr.version) {
      return cidrContainsIp(filterCidr, candidateIp);
    }

    const candidateCidr = parseCidrRange(normalizedCandidate);
    if (candidateCidr && candidateCidr.version === filterCidr.version) {
      return cidrContainsCidr(filterCidr, candidateCidr);
    }
  }

  return normalizedCandidate.includes(normalizedValue);
}

function includesNormalized(candidate: string | number | null | undefined, value: string): boolean {
  return normalizeValue(candidate).includes(normalizeValue(value));
}

function equalsNormalized(candidate: string | number | null | undefined, value: string): boolean {
  return normalizeValue(candidate) === normalizeValue(value);
}

function normalizeValue(value: string | number | null | undefined): string {
  if (value === undefined || value === null) {
    return '';
  }
  return String(value).trim().toLowerCase();
}

function isEmptyValue(value: string | number | null | undefined): boolean {
  return normalizeValue(value) === '';
}

function matchesCountryField(countryCode: string, value: string): boolean {
  const normalizedValue = normalizeValue(value);
  if (!normalizedValue) {
    return false;
  }

  const normalizedCode = normalizeValue(countryCode);
  const normalizedName = normalizeValue(getCountryName(countryCode));

  // Treat short alphabetic searches as ISO country-code lookups so `DE`
  // does not accidentally match the `de` in names like `Sweden`.
  if (/^[a-z]{2}$/.test(normalizedValue)) {
    return normalizedCode === normalizedValue;
  }

  return normalizedName.includes(normalizedValue) || normalizedCode === normalizedValue;
}

function matchesCountryFieldExact(countryCode: string, value: string): boolean {
  const normalizedValue = normalizeValue(value);
  if (!normalizedValue) {
    return false;
  }
  return normalizeValue(countryCode) === normalizedValue || normalizeValue(getCountryName(countryCode)) === normalizedValue;
}

function getCountryName(code?: string | null): string {
  if (!code) {
    return '';
  }
  const cached = countryNames.get(code);
  if (cached !== undefined) {
    return cached;
  }
  let name = code;
  try {
    name = regionNames.of(code.toUpperCase()) || code;
  } catch {
    // Not a region code.
  }
  if (countryNames.size < MAX_CACHED_COUNTRY_NAMES) {
    countryNames.set(code, name);
  }
  return name;
}

function matchesSimulationTerm(isSimulated: boolean, value: string): boolean {
  const parsed = parseSimulationSearchValue(value);
  if (parsed === true) {
    return isSimulated;
  }
  if (parsed === false) {
    return !isSimulated;
  }
  return false;
}

function parseSimulationSearchValue(value: string): boolean | null {
  const normalized = normalizeValue(value);
  if (['sim', 'simulated', 'simulation', 'true', 'yes', '1'].includes(normalized)) {
    return true;
  }
  if (['live', 'false', 'no', '0'].includes(normalized)) {
    return false;
  }
  return null;
}

function isDecisionExpired(decision: DecisionListItem): boolean {
  return decision.expired === true;
}

function getAlertDecisionStates(alert: SlimAlert): string[] {
  const states: string[] = [];
  const summary = alert.decision_summary;
  if (summary) {
    if (summary.active_count > 0) states.push('active');
    if (summary.expired_count > 0) states.push('expired');
    return states;
  }

  if (alert.decisions.some((decision) => decision.expired !== true)) states.push('active');
  if (alert.decisions.some((decision) => decision.expired === true)) states.push('expired');
  return states;
}

function matchesDecisionStatus(decision: DecisionListItem, value: string): boolean {
  const normalized = normalizeValue(value);
  const isExpired = isDecisionExpired(decision);
  if (['expired', 'inactive'].includes(normalized)) {
    return isExpired;
  }
  if (['active', 'live'].includes(normalized)) {
    return !isExpired;
  }
  return false;
}

function matchesBoolean(candidate: boolean, value: string): boolean {
  const normalized = normalizeValue(value);
  if (['true', 'yes', '1'].includes(normalized)) {
    return candidate;
  }
  if (['false', 'no', '0'].includes(normalized)) {
    return !candidate;
  }
  return false;
}

type ParsedIpAddress = { version: 4 | 6; bits: 32 | 128; value: bigint };
type ParsedCidrRange = ParsedIpAddress & { prefix: number };

function parseCidrRange(value: string): ParsedCidrRange | null {
  const [addressText, prefixText, extraText] = value.split('/');
  if (extraText !== undefined || prefixText === undefined || !/^\d+$/.test(prefixText)) {
    return null;
  }

  const address = parseIpAddress(addressText);
  if (!address) {
    return null;
  }

  const prefix = Number(prefixText);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > address.bits) {
    return null;
  }

  return { ...address, prefix };
}

function cidrContainsIp(cidr: ParsedCidrRange, address: ParsedIpAddress): boolean {
  if (cidr.version !== address.version) {
    return false;
  }

  const mask = getCidrMask(cidr.bits, cidr.prefix);
  return (cidr.value & mask) === (address.value & mask);
}

function cidrContainsCidr(filter: ParsedCidrRange, candidate: ParsedCidrRange): boolean {
  return filter.version === candidate.version &&
    candidate.prefix >= filter.prefix &&
    cidrContainsIp(filter, candidate);
}

function getCidrMask(bits: 32 | 128, prefix: number): bigint {
  if (prefix === 0) {
    return 0n;
  }

  return ((1n << BigInt(bits)) - 1n) ^ ((1n << BigInt(bits - prefix)) - 1n);
}

function parseIpAddress(value: string): ParsedIpAddress | null {
  if (value.includes(':')) {
    const parsed = parseIpv6Address(value);
    return parsed === null ? null : { version: 6, bits: 128, value: parsed };
  }

  const parsed = parseIpv4Address(value);
  return parsed === null ? null : { version: 4, bits: 32, value: parsed };
}

// Inspector lookups are strict: unlike free-text search, an address can never
// match a substring. Convert a dotted IPv6 tail into its two 16-bit groups.
function inspectorAddress(value: string): ParsedIpAddress | null {
  if (!value || value.length > 45) return null;
  if (value.includes('.')) {
    const start = value.lastIndexOf(':') + 1;
    const tail = value.slice(start);
    if (!/^(?:0|[1-9]\d{0,2})(?:\.(?:0|[1-9]\d{0,2})){3}$/.test(tail)) return null;
    if (start) {
      const ip = parseIpv4Address(tail);
      if (ip === null) return null;
      value = value.slice(0, start) + (ip >> 16n).toString(16) + ':' + (ip & 65535n).toString(16);
    }
  }
  return parseIpAddress(value);
}

export function isInspectorIp(value: string): boolean {
  return inspectorAddress(value) !== null;
}

/** SQLite visits many decisions for one address. Parse that address only once per lookup. */
export function createDecisionIpMatcher() {
  let previous = '';
  let ip: ParsedIpAddress | null = null;
  return (value: unknown, address: unknown): number => {
    if (typeof value !== 'string' || typeof address !== 'string') return 0;
    if (previous !== address) {
      previous = address;
      ip = inspectorAddress(address);
    }
    if (!ip || !value) return 0;
    const slash = value.indexOf('/');
    const base = inspectorAddress(slash < 0 ? value : value.slice(0, slash));
    if (!base || base.version !== ip.version) return 0;
    if (slash < 0) return Number(base.value === ip.value);
    const prefix = value.slice(slash + 1);
    if (!/^\d{1,3}$/.test(prefix) || Number(prefix) > base.bits) return 0;
    return Number(cidrContainsIp({ ...base, prefix: Number(prefix) }, ip));
  };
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

function compareDateValue(
  candidate: string | undefined,
  operator: SearchComparisonOperator,
  filterRange: ParsedDateRange | undefined,
): boolean {
  const candidateTimestamp = parseIsoTimestamp(candidate);
  if (candidateTimestamp === null || !filterRange) {
    return false;
  }

  if (filterRange.precision === 'day' || filterRange.precision === 'hour') {
    switch (operator) {
      case '=':
        return candidateTimestamp >= filterRange.start && candidateTimestamp < filterRange.end;
      case '<>':
        return candidateTimestamp < filterRange.start || candidateTimestamp >= filterRange.end;
      case '<':
        return candidateTimestamp < filterRange.start;
      case '<=':
        return candidateTimestamp < filterRange.end;
      case '>':
        return candidateTimestamp >= filterRange.end;
      case '>=':
        return candidateTimestamp >= filterRange.start;
      default:
        return false;
    }
  }

  switch (operator) {
    case '=':
      return candidateTimestamp === filterRange.start;
    case '<>':
      return candidateTimestamp !== filterRange.start;
    case '<':
      return candidateTimestamp < filterRange.start;
    case '<=':
      return candidateTimestamp <= filterRange.start;
    case '>':
      return candidateTimestamp > filterRange.start;
    case '>=':
      return candidateTimestamp >= filterRange.start;
    default:
      return false;
  }
}

export function parseSearchDateValue(
  value: string,
  dateOptions: SearchDateOptions = {},
): ParsedDateRange | null {
  const trimmedValue = value.trim();
  if (!trimmedValue) {
    return null;
  }

  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmedValue)) {
    const parts = parseDateOnlyParts(trimmedValue);
    if (!parts) {
      return null;
    }
    const nextParts = addDaysToDateOnlyParts(parts, 1);

    return {
      start: getDateOnlyBoundaryTimestamp(parts, dateOptions),
      end: getDateOnlyBoundaryTimestamp(nextParts, dateOptions),
      precision: 'day',
    };
  }

  if (/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(trimmedValue)) {
    const parts = parseDateHourParts(trimmedValue);
    if (!parts) {
      return null;
    }
    const nextParts = addHoursToDateHourParts(parts, 1);

    return {
      start: getDateHourBoundaryTimestamp(parts, dateOptions),
      end: getDateHourBoundaryTimestamp(nextParts, dateOptions),
      precision: 'hour',
    };
  }

  // datetime-local supplies wall time without an offset. An explicit offset
  // or Z already identifies an instant and must not be adjusted again.
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(trimmedValue)) {
    const wallTime = Date.parse(`${trimmedValue}Z`);
    if (!Number.isFinite(wallTime)) return null;
    const timestamp = resolveWallTime(wallTime, dateOptions);
    return { start: timestamp, end: timestamp, precision: 'instant' };
  }

  const timestamp = Date.parse(trimmedValue);
  if (Number.isNaN(timestamp)) {
    return null;
  }

  return {
    start: timestamp,
    end: timestamp,
    precision: 'instant',
  };
}

function parseDateOnlyParts(value: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return null;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const timestamp = Date.UTC(year, month - 1, day);
  const normalized = new Date(timestamp);
  if (
    normalized.getUTCFullYear() !== year ||
    normalized.getUTCMonth() !== month - 1 ||
    normalized.getUTCDate() !== day
  ) {
    return null;
  }

  return { year, month, day };
}

function parseDateHourParts(value: string): { year: number; month: number; day: number; hour: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})$/.exec(value);
  if (!match) {
    return null;
  }

  const dateParts = parseDateOnlyParts(`${match[1]}-${match[2]}-${match[3]}`);
  const hour = Number(match[4]);
  if (!dateParts || !Number.isInteger(hour) || hour < 0 || hour > 23) {
    return null;
  }

  return { ...dateParts, hour };
}

function addDaysToDateOnlyParts(
  parts: { year: number; month: number; day: number },
  days: number,
): { year: number; month: number; day: number } {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

function addHoursToDateHourParts(
  parts: { year: number; month: number; day: number; hour: number },
  hours: number,
): { year: number; month: number; day: number; hour: number } {
  const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour + hours));
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
  };
}

function getDateOnlyBoundaryTimestamp(
  parts: { year: number; month: number; day: number },
  dateOptions: SearchDateOptions,
): number {
  const wallTime = Date.UTC(parts.year, parts.month - 1, parts.day, 0, 0, 0, 0);
  return resolveWallTime(wallTime, dateOptions);
}

function getDateHourBoundaryTimestamp(
  parts: { year: number; month: number; day: number; hour: number },
  dateOptions: SearchDateOptions,
): number {
  const wallTime = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, 0, 0, 0);
  return resolveWallTime(wallTime, dateOptions);
}

function resolveWallTime(wallTime: number, dateOptions: SearchDateOptions): number {
  if (dateOptions.timeZone && isUsableTimeZone(dateOptions.timeZone)) {
    return zonedWallTimeToTimestamp(wallTime, dateOptions.timeZone);
  }

  if (Number.isFinite(dateOptions.timezoneOffsetMinutes)) {
    return wallTime + Number(dateOptions.timezoneOffsetMinutes) * 60_000;
  }

  return wallTime;
}

function zonedWallTimeToTimestamp(wallTime: number, timeZone: string): number {
  let instant = new Date(wallTime);
  for (let iteration = 0; iteration < 3; iteration += 1) {
    instant = new Date(wallTime - getTimeZoneOffsetMs(instant, timeZone));
  }
  return instant.getTime();
}

function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((entry) => entry.type === type)?.value || 0);
  const representedAsUtc = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
  return representedAsUtc - Math.floor(date.getTime() / 1_000) * 1_000;
}

function isUsableTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function parseIsoTimestamp(value: string | undefined): number | null {
  if (!value) {
    return null;
  }

  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? null : timestamp;
}

function isWhitespace(value: string): boolean {
  return /\s/.test(value);
}
