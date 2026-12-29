import { DEFAULT_MANUAL_DECISION_SCENARIO } from './contracts';
import { BOT_DETECTION_SCENARIOS } from './statistics';

/**
 * External links: URL templates an administrator manages in Settings, offered on alerts, decisions
 * and single values such as a source address to open them in another tool, such as a Grafana
 * dashboard or a threat-intelligence lookup. Their {{placeholders}} take the values of the record
 * they are offered on. Shared by the server, which checks and stores them, and the client, which
 * checks a link while it is edited and fills it for each row.
 */

export const EXTERNAL_LINK_PLACEHOLDERS = [
  'ip',
  'range',
  'value',
  'scope',
  'country',
  'as_number',
  'as_name',
  'latitude',
  'longitude',
  'scenario',
  'scenario_author',
  'scenario_name',
  'hub_type',
  'target',
  'machine',
  'instance',
  'instance_name',
  'alert_id',
  'decision_id',
  'from_ms',
  'to_ms',
  'from_s',
  'to_s',
  'from_iso',
  'to_iso',
] as const;
export type ExternalLinkPlaceholder = (typeof EXTERNAL_LINK_PLACEHOLDERS)[number];

/** The values a link URL can use. An empty value leaves the link out. */
export type ExternalLinkValues = Partial<Record<ExternalLinkPlaceholder, string | number | null | undefined>>;

/**
 * Where a link is offered: as an action on alerts, decisions or an inspected IP address, or
 * attached to a source, location, AS or scenario wherever that value is shown with links.
 */
export const EXTERNAL_LINK_PLACES = ['alerts', 'decisions', 'ip_inspector', 'source', 'location', 'as', 'scenario'] as const;
export type ExternalLinkPlace = (typeof EXTERNAL_LINK_PLACES)[number];

const DEFAULT_EXTERNAL_LINK_PLACES: readonly ExternalLinkPlace[] = ['alerts', 'decisions'];
// What `applies_to` meant before links had places; API clients may still send it.
const LEGACY_APPLIES_TO_PLACES: Record<string, readonly ExternalLinkPlace[]> = {
  all: ['alerts', 'decisions'],
  alerts: ['alerts'],
  decisions: ['decisions'],
};

export const MAX_EXTERNAL_LINKS = 50;
export const MAX_EXTERNAL_LINK_NAME_LENGTH = 60;
export const MAX_EXTERNAL_LINK_URL_LENGTH = 2000;
export const MAX_EXTERNAL_LINK_DESCRIPTION_LENGTH = 200;
export const MAX_EXTERNAL_LINK_TIME_PADDING_MINUTES = 7 * 24 * 60;
export const DEFAULT_EXTERNAL_LINK_TIME_PADDING_MINUTES = 15;

/** A stored link, as the API returns it. */
export interface ExternalLink {
  id: string;
  name: string;
  url: string;
  description: string | null;
  /** Whether the link is offered at all. */
  enabled: boolean;
  /** Where the link is offered; never empty. */
  places: ExternalLinkPlace[];
  /** Minutes added before the start and after the end of the time range placeholders. */
  time_padding_minutes: number;
  /** The instances whose alerts and decisions offer the link; null for every instance. */
  instance_ids: string[] | null;
  created_at: string;
  updated_at: string;
}

/** What an administrator enters for a link. */
export interface ExternalLinkInput {
  name: string;
  url: string;
  description: string | null;
  places: ExternalLinkPlace[];
  time_padding_minutes: number;
  instance_ids: string[] | null;
}

/**
 * The links every installation has. They are stored under these fixed IDs and can be edited,
 * disabled and reset, but not deleted.
 */
export const DEFAULT_EXTERNAL_LINKS: ReadonlyArray<Pick<ExternalLink, 'id' | 'name' | 'url' | 'places'>> = [
  {
    id: 'default-crowdsec-cti',
    name: 'CrowdSec CTI',
    url: 'https://app.crowdsec.net/cti/{{ip}}',
    places: ['ip_inspector', 'source'],
  },
  {
    id: 'default-google-maps',
    name: 'Map',
    url: 'https://www.google.com/maps?q={{latitude}},{{longitude}}',
    places: ['location'],
  },
  {
    id: 'default-hurricane-electric',
    name: 'AS Lookup',
    url: 'https://bgp.he.net/AS{{as_number}}',
    places: ['as'],
  },
  {
    id: 'default-crowdsec-hub',
    name: 'CrowdSec Hub',
    url: 'https://app.crowdsec.net/hub/author/{{scenario_author}}/{{hub_type}}/{{scenario_name}}',
    places: ['scenario'],
  },
];

/** What a default link says unless it was edited; null for the links administrators added. */
export function defaultExternalLinkInput(id: string): ExternalLinkInput | null {
  const link = DEFAULT_EXTERNAL_LINKS.find((candidate) => candidate.id === id);
  if (!link) return null;
  return {
    name: link.name,
    url: link.url,
    description: null,
    places: link.places,
    time_padding_minutes: DEFAULT_EXTERNAL_LINK_TIME_PADDING_MINUTES,
    instance_ids: null,
  };
}

/** Whether a default link was edited. Its order and whether it is enabled do not count. */
export function isDefaultExternalLinkEdited(link: ExternalLink): boolean {
  const original = defaultExternalLinkInput(link.id);
  if (!original) return false;
  return link.name !== original.name
    || link.url !== original.url
    || link.description !== original.description
    || link.time_padding_minutes !== original.time_padding_minutes
    || link.instance_ids !== original.instance_ids
    || EXTERNAL_LINK_PLACES.some((place) => link.places.includes(place) !== original.places.includes(place));
}

/** A link filled in for one record. */
export interface ResolvedExternalLink {
  id: string;
  name: string;
  description: string | null;
  url: string;
}

// The scheme has to be written out: a placeholder cannot start the URL, so no alert value can
// turn a link into script.
const SCHEME_PATTERN = /^([a-z][a-z0-9+.-]*):/i;
const BLOCKED_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'file', 'blob']);
const PLACEHOLDER_PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;
// What precedes a placeholder in the host part of a URL: `scheme://` and maybe `user@`.
const AUTHORITY_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?$/i;
const BRACKETED_AUTHORITY_PREFIX = /^[a-z][a-z0-9+.-]*:\/\/(?:[^/?#@]*@)?\[$/i;
const IPV4_PATTERN = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IPV6_PATTERN = /^[0-9a-f:.]+(?:%[\w.~-]+)?$/i;
// Placeholders that hold an address, bracketed when they fill the host part of a URL.
const ADDRESS_PLACEHOLDERS = new Set<ExternalLinkPlaceholder>(['ip', 'value']);

/** Values used to check that a link makes a URL at all, and to preview it while editing. */
export const EXTERNAL_LINK_SAMPLE_VALUES: Record<ExternalLinkPlaceholder, string | number> = {
  ip: '192.0.2.10',
  range: '192.0.2.0/24',
  value: '192.0.2.10',
  scope: 'Ip',
  country: 'DE',
  as_number: 64496,
  as_name: 'Example AS',
  latitude: 52.52,
  longitude: 13.405,
  scenario: 'crowdsecurity/http-probing',
  scenario_author: 'crowdsecurity',
  scenario_name: 'http-probing',
  hub_type: 'scenarios',
  target: 'www.example.com',
  machine: 'web-1',
  instance: 'default',
  instance_name: 'Default',
  alert_id: 1234,
  decision_id: 5678,
  from_ms: 1767225600000,
  to_ms: 1767227400000,
  from_s: 1767225600,
  to_s: 1767227400,
  from_iso: '2026-01-01T00:00:00.000Z',
  to_iso: '2026-01-01T00:30:00.000Z',
};

export type ExternalLinkErrorCode =
  | 'nameRequired'
  | 'nameTooLong'
  | 'urlRequired'
  | 'urlTooLong'
  | 'schemeRequired'
  | 'schemeNotAllowed'
  | 'unknownPlaceholder'
  | 'invalidUrl'
  | 'descriptionTooLong'
  | 'invalidPlaces'
  | 'invalidTimePadding'
  | 'instancesRequired'
  | 'unknownInstance';

const ERROR_MESSAGES: Record<ExternalLinkErrorCode, (values: Record<string, string | number>) => string> = {
  nameRequired: () => 'Enter a name',
  nameTooLong: ({ max }) => `The name can be at most ${max} characters`,
  urlRequired: () => 'Enter a URL',
  urlTooLong: ({ max }) => `The URL can be at most ${max} characters`,
  schemeRequired: () => 'The URL must start with a scheme, such as https://',
  schemeNotAllowed: ({ scheme }) => `${scheme}: links are not allowed`,
  unknownPlaceholder: ({ placeholder }) => `Unknown placeholder {{${placeholder}}}`,
  invalidUrl: () => 'The URL is not valid',
  descriptionTooLong: ({ max }) => `The description can be at most ${max} characters`,
  invalidPlaces: () => 'Choose at least one place where the link is offered',
  invalidTimePadding: ({ max }) => `The time padding must be a whole number of minutes from 0 to ${max}`,
  instancesRequired: () => 'Choose at least one instance',
  unknownInstance: ({ instance }) => `Unknown instance ${instance}`,
};

/** A link that cannot be saved. `code` and `values` let the client translate it. */
export class ExternalLinkValidationError extends Error {
  constructor(
    public readonly code: ExternalLinkErrorCode,
    public readonly values: Record<string, string | number> = {},
  ) {
    super(ERROR_MESSAGES[code](values));
    this.name = 'ExternalLinkValidationError';
  }
}

export function isExternalLinkErrorCode(value: unknown): value is ExternalLinkErrorCode {
  return typeof value === 'string' && value in ERROR_MESSAGES;
}

function canParseUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function schemeOf(url: string): string | null {
  return SCHEME_PATTERN.exec(url)?.[1]?.toLowerCase() ?? null;
}

function isAllowedScheme(url: string): boolean {
  const scheme = schemeOf(url);
  return scheme !== null && !BLOCKED_SCHEMES.has(scheme);
}

export function isExternalLinkPlaceholder(name: string): name is ExternalLinkPlaceholder {
  return (EXTERNAL_LINK_PLACEHOLDERS as readonly string[]).includes(name);
}

/** The placeholders a link URL uses, each once, in order of appearance. */
export function externalLinkPlaceholders(url: string): ExternalLinkPlaceholder[] {
  const found = new Set<ExternalLinkPlaceholder>();
  for (const match of url.matchAll(PLACEHOLDER_PATTERN)) {
    if (isExternalLinkPlaceholder(match[1])) found.add(match[1]);
  }
  return [...found];
}

export function isExternalLinkPlace(value: unknown): value is ExternalLinkPlace {
  return (EXTERNAL_LINK_PLACES as readonly unknown[]).includes(value);
}

/** Checks where a link is offered; places come back once each, in a fixed order. */
function validatePlaces(places: unknown, appliesTo: unknown): ExternalLinkPlace[] {
  let chosen = places;
  if (chosen === undefined) {
    chosen = appliesTo === undefined
      ? DEFAULT_EXTERNAL_LINK_PLACES
      : typeof appliesTo === 'string' && Object.hasOwn(LEGACY_APPLIES_TO_PLACES, appliesTo) ? LEGACY_APPLIES_TO_PLACES[appliesTo] : null;
  }
  if (!Array.isArray(chosen) || chosen.length === 0 || !chosen.every(isExternalLinkPlace)) {
    throw new ExternalLinkValidationError('invalidPlaces');
  }
  return EXTERNAL_LINK_PLACES.filter((place) => chosen.includes(place));
}

/**
 * Checks a link and returns it trimmed, with an empty description as null. `instanceIds` lists the
 * configured instances a link may name; leave it out to skip that check. Throws an
 * ExternalLinkValidationError for the first problem found.
 */
export function validateExternalLink(
  input: {
    name?: unknown;
    url?: unknown;
    description?: unknown;
    places?: unknown;
    /** Superseded by `places` and only read without it. */
    applies_to?: unknown;
    time_padding_minutes?: unknown;
    instance_ids?: unknown;
  },
  instanceIds?: readonly string[],
): ExternalLinkInput {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  const url = typeof input.url === 'string' ? input.url.trim() : '';
  const description = typeof input.description === 'string' ? input.description.trim() : '';

  if (!name) throw new ExternalLinkValidationError('nameRequired');
  if (name.length > MAX_EXTERNAL_LINK_NAME_LENGTH) {
    throw new ExternalLinkValidationError('nameTooLong', { max: MAX_EXTERNAL_LINK_NAME_LENGTH });
  }
  if (!url) throw new ExternalLinkValidationError('urlRequired');
  if (url.length > MAX_EXTERNAL_LINK_URL_LENGTH) {
    throw new ExternalLinkValidationError('urlTooLong', { max: MAX_EXTERNAL_LINK_URL_LENGTH });
  }
  const scheme = schemeOf(url);
  if (scheme === null) throw new ExternalLinkValidationError('schemeRequired');
  if (BLOCKED_SCHEMES.has(scheme)) {
    throw new ExternalLinkValidationError('schemeNotAllowed', { scheme });
  }
  for (const match of url.matchAll(PLACEHOLDER_PATTERN)) {
    if (!isExternalLinkPlaceholder(match[1])) {
      throw new ExternalLinkValidationError('unknownPlaceholder', { placeholder: match[1] });
    }
  }
  if (expandExternalLinkUrl(url, EXTERNAL_LINK_SAMPLE_VALUES) === null) {
    throw new ExternalLinkValidationError('invalidUrl');
  }
  if (description.length > MAX_EXTERNAL_LINK_DESCRIPTION_LENGTH) {
    throw new ExternalLinkValidationError('descriptionTooLong', { max: MAX_EXTERNAL_LINK_DESCRIPTION_LENGTH });
  }

  const places = validatePlaces(input.places, input.applies_to);

  const padding = input.time_padding_minutes === undefined
    ? DEFAULT_EXTERNAL_LINK_TIME_PADDING_MINUTES
    : input.time_padding_minutes;
  if (
    typeof padding !== 'number'
    || !Number.isInteger(padding)
    || padding < 0
    || padding > MAX_EXTERNAL_LINK_TIME_PADDING_MINUTES
  ) {
    throw new ExternalLinkValidationError('invalidTimePadding', { max: MAX_EXTERNAL_LINK_TIME_PADDING_MINUTES });
  }

  let instances: string[] | null = null;
  if (input.instance_ids !== undefined && input.instance_ids !== null) {
    if (!Array.isArray(input.instance_ids) || input.instance_ids.some((id) => typeof id !== 'string')) {
      throw new ExternalLinkValidationError('instancesRequired');
    }
    instances = [...new Set(input.instance_ids as string[])];
    if (instances.length === 0) throw new ExternalLinkValidationError('instancesRequired');
    const unknown = instanceIds ? instances.find((id) => !instanceIds.includes(id)) : undefined;
    if (unknown !== undefined) throw new ExternalLinkValidationError('unknownInstance', { instance: unknown });
  }

  return {
    name,
    url,
    description: description || null,
    places,
    time_padding_minutes: padding,
    instance_ids: instances,
  };
}

/** The first problem with a link, or null when it can be saved. */
export function getExternalLinkError(
  input: Parameters<typeof validateExternalLink>[0],
  instanceIds?: readonly string[],
): ExternalLinkValidationError | null {
  try {
    validateExternalLink(input, instanceIds);
    return null;
  } catch (error) {
    if (error instanceof ExternalLinkValidationError) return error;
    throw error;
  }
}

function isIpv6(value: string): boolean {
  return value.includes(':') && IPV6_PATTERN.test(value);
}

function fillAddress(address: string, prefix: string): string {
  if (isIpv6(address)) {
    // An IPv6 address in the host part goes in brackets, with its zone's % escaped.
    const escaped = address.replace(/%/g, '%25');
    if (BRACKETED_AUTHORITY_PREFIX.test(prefix)) return escaped;
    if (AUTHORITY_PREFIX.test(prefix)) return `[${escaped}]`;
  }
  return encodeURIComponent(address);
}

function placeholderValue(values: ExternalLinkValues, name: ExternalLinkPlaceholder): string {
  const value = values[name];
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/**
 * Fills a link's placeholders with an alert's or decision's values, URL-encoded. An IPv6 address
 * in the host part of the URL is bracketed instead. Null when a placeholder it uses has no value,
 * or when the result is not a link that may be opened or does not parse as a URL.
 */
export function expandExternalLinkUrl(url: string, values: ExternalLinkValues): string | null {
  let missing = false;
  const expanded = url.replace(PLACEHOLDER_PATTERN, (match, name: string, offset: number) => {
    if (!isExternalLinkPlaceholder(name)) return match;
    const value = placeholderValue(values, name);
    if (!value) {
      missing = true;
      return '';
    }
    return ADDRESS_PLACEHOLDERS.has(name) ? fillAddress(value, url.slice(0, offset)) : encodeURIComponent(value);
  });
  if (missing) return null;
  // A value can make the link unparsable, such as an address that is no host.
  return isAllowedScheme(expanded) && canParseUrl(expanded) ? expanded : null;
}

/** Whether a link is offered for records of an instance; undefined for values of several instances. */
export function externalLinkAppliesToInstance(link: Pick<ExternalLink, 'instance_ids'>, instanceId: string | undefined): boolean {
  if (!link.instance_ids) return true;
  return instanceId !== undefined && link.instance_ids.includes(instanceId);
}

// AppSec bot detection and decisions added in this app stamp these fixed names on their alerts.
// They read like hub scenarios but are no hub items, so a hub link would lead nowhere.
const NON_HUB_SCENARIOS = new Set<string>([
  BOT_DETECTION_SCENARIOS.rejected,
  BOT_DETECTION_SCENARIOS.flagged,
  DEFAULT_MANUAL_DECISION_SCENARIO,
]);

/**
 * The placeholders a scenario name fills. Only `author/name` has an author and a name, and
 * `hub_type`, the section of the CrowdSec Hub that lists it, stays empty for names that are no hub items.
 */
export function scenarioLinkValues(
  scenario: string | null | undefined,
): Pick<ExternalLinkValues, 'scenario' | 'scenario_author' | 'scenario_name' | 'hub_type'> {
  const values = { scenario: scenario?.trim() || undefined, scenario_author: undefined, scenario_name: undefined, hub_type: undefined };
  const parts = values.scenario?.split('/') ?? [];
  if (parts.length !== 2 || !parts[0] || !parts[1]) return values;
  const [author, name] = parts;
  // AppSec (WAF) rules are virtual patches and CRS rules. Hub items named
  // appsec-*, such as appsec-vpatch or appsec-bot-challenge-too-many-requests,
  // are scenarios.
  const hubType = name.startsWith('vpatch-') || name.startsWith('crs-') ? 'waf-rules' : 'scenarios';
  return {
    ...values,
    scenario_author: author,
    scenario_name: name,
    hub_type: NON_HUB_SCENARIOS.has(`${author}/${name}`) ? undefined : hubType,
  };
}

/** Splits a source value into an address or a range, for decisions that only carry their value. */
export function classifySourceValue(value: string | undefined): { ip?: string; range?: string; scope?: string } {
  const trimmed = value?.trim();
  if (!trimmed) return {};
  const slash = trimmed.indexOf('/');
  if (slash > 0) {
    const address = trimmed.slice(0, slash);
    const prefix = trimmed.slice(slash + 1);
    if (/^\d{1,3}$/.test(prefix) && (IPV4_PATTERN.test(address) || isIpv6(address))) {
      return { range: trimmed, scope: 'Range' };
    }
    return {};
  }
  if (IPV4_PATTERN.test(trimmed) || isIpv6(trimmed)) return { ip: trimmed, scope: 'Ip' };
  return {};
}

function toTime(value: string | undefined): number | null {
  if (typeof value !== 'string' || !value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

/**
 * The time range placeholders for a record seen from `start` to `stop`, widened by the link's
 * padding. Each of them is left empty when the record has no usable time.
 */
export function externalLinkTimeValues(
  start: string | undefined,
  stop: string | undefined,
  paddingMinutes: number,
): Pick<ExternalLinkValues, 'from_ms' | 'to_ms' | 'from_s' | 'to_s' | 'from_iso' | 'to_iso'> {
  const startMs = toTime(start) ?? toTime(stop);
  if (startMs === null) return {};
  const stopMs = Math.max(toTime(stop) ?? startMs, startMs);
  const padding = Math.max(0, paddingMinutes) * 60_000;
  const from = startMs - padding;
  const to = stopMs + padding;
  return {
    from_ms: from,
    to_ms: to,
    from_s: Math.floor(from / 1000),
    to_s: Math.ceil(to / 1000),
    from_iso: new Date(from).toISOString(),
    to_iso: new Date(to).toISOString(),
  };
}

/** What a record contributes to its links, besides its time range. */
export interface ExternalLinkRecord {
  /** Left out for values of several instances, which only get links offered for every instance. */
  instanceId?: string;
  values: Omit<ExternalLinkValues, 'from_ms' | 'to_ms' | 'from_s' | 'to_s' | 'from_iso' | 'to_iso'>;
  start?: string;
  stop?: string;
}

/** The links offered on a record in one place, in the configured order, filled with its values. */
export function resolveExternalLinks(links: readonly ExternalLink[], place: ExternalLinkPlace, record: ExternalLinkRecord): ResolvedExternalLink[] {
  const resolved: ResolvedExternalLink[] = [];
  for (const link of links) {
    if (!link.enabled || !link.places.includes(place)) continue;
    if (!externalLinkAppliesToInstance(link, record.instanceId)) continue;
    const url = expandExternalLinkUrl(link.url, {
      ...record.values,
      ...externalLinkTimeValues(record.start, record.stop, link.time_padding_minutes),
    });
    if (url) resolved.push({ id: link.id, name: link.name, description: link.description, url });
  }
  return resolved;
}
