import type { AlertDecision, AlertRecord, AlertSource } from '../shared/contracts';
import { isUnspecifiedAddress } from '../shared/source';
import type { AttackLocationResolver } from './attack-location-geocoder';
import type { CrowdsecInstanceConfig } from './instances-config';
import {
  isLocalParsedIpValue,
  parseIpValue,
  type IpGeolocation,
  type IpGeolocator,
  type ParsedIpValue,
} from './ip-geolocation';

/**
 * Fills geolocation that CrowdSec left empty during sync:
 * - public addresses from the IP geolocation database,
 * - local addresses (private, loopback, link-local, shared) with the location
 *   configured for the instance that reported them.
 * Data that CrowdSec provided always wins; only missing fields are filled, and
 * the result only depends on the alert, the databases and the configuration,
 * so the alert fingerprint stays stable between syncs.
 */

/**
 * Records, per field, which values of a source or decision were filled here and
 * how, e.g. `{ latitude: 'ip-database', longitude: 'ip-database' }`. Fields it
 * does not name came from CrowdSec.
 */
export const GEO_SOURCE_KEY = 'geo_source';
/** Set on alerts whose decisions were located here, so their fingerprint changes with the data. */
export const GEO_ENRICHMENT_KEY = 'geo_enrichment';

export type GeoSource = 'ip-database' | 'instance';
export type GeoSourceFields = Record<string, GeoSource>;

export interface ResolvedInstanceLocation {
  instanceId: string;
  latitude: number;
  longitude: number;
  countryCode?: string;
  city?: string;
  region?: string;
}

export interface LocatedIpValue extends IpGeolocation {
  source: GeoSource;
  /** Whether the value is a range, located by its network address. */
  range: boolean;
  local: boolean;
}

export interface GeoEnricher {
  instanceLocation: (instanceId: string) => Promise<ResolvedInstanceLocation | null>;
  instanceLocations: () => Promise<ResolvedInstanceLocation[]>;
  /** Locates an address or range; local values need the instance's location. */
  locate: (value: string, location: ResolvedInstanceLocation | null) => LocatedIpValue | null;
  enrichAlerts: (alerts: AlertRecord[], instanceId: string) => Promise<AlertRecord[]>;
  /** Names the nearest place of coordinates, e.g. those CrowdSec supplied. */
  labelCoordinates: <T extends { latitude: number; longitude: number }>(points: T[]) => Promise<Array<T & { countryCode?: string; city?: string; region?: string }>>;
}

const INSTANCE_LOCATION_RETRY_MS = 5 * 60_000;
// Blocklist alerts can carry 100,000+ decisions; locating them all in one go would block
// HTTP requests and health checks for seconds, so the work pauses this often for other tasks.
const EVENT_LOOP_SLICE_MS = 15;

/** Hands the event loop to waiting tasks once the current slice of work has run long enough. */
function createEventLoopSlicer(sliceMs = EVENT_LOOP_SLICE_MS) {
  let sliceStart = performance.now();
  return {
    due: () => performance.now() - sliceStart >= sliceMs,
    async pause(): Promise<void> {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = performance.now();
    },
  };
}

const isMissing = (value: unknown): boolean => value === undefined || value === null || value === '';
// LAPI reports unknown coordinates as 0, 0.
const hasKnownLocation = (latitude: unknown, longitude: unknown): boolean => {
  const lat = Number(latitude);
  const lon = Number(longitude);
  return !isMissing(latitude) && !isMissing(longitude) && Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0);
};

/** Whether the source carries a country or coordinates from CrowdSec, before anything was filled here. */
function hasCrowdsecLocation(source: AlertSource | null | undefined): boolean {
  return Boolean(source) && (!isMissing(source!.cn) || hasKnownLocation(source!.latitude, source!.longitude));
}

/** Whether CrowdSec left any field empty that a lookup could fill. */
function sourceNeedsLocation(source: AlertSource): boolean {
  return isMissing(source.cn)
    || !hasKnownLocation(source.latitude, source.longitude)
    || (isMissing(source.as_name) && isMissing(source.as_number));
}

function locatableScope(scope: unknown): boolean {
  if (scope === undefined || scope === null || scope === '') return true;
  if (typeof scope !== 'string') return false;
  const normalized = scope.toLowerCase();
  return normalized === 'ip' || normalized === 'range';
}

function locatableParsedSourceValue(source: AlertSource | null | undefined): ParsedIpValue | null {
  if (!source || !locatableScope(source.scope)) return null;
  for (const candidate of [source.ip, source.value]) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed || isUnspecifiedAddress(trimmed)) continue;
    const parsed = parseIpValue(trimmed);
    if (parsed) return parsed;
  }
  return null;
}

/** The address or range an alert source names, if it can be located. */
export function locatableSourceValue(source: AlertSource | null | undefined): string | undefined {
  if (!source || !locatableScope(source.scope)) return undefined;
  for (const candidate of [source.ip, source.value]) {
    if (typeof candidate !== 'string' || !candidate.trim() || isUnspecifiedAddress(candidate)) continue;
    if (parseIpValue(candidate)) return candidate.trim();
  }
  return undefined;
}

function locatableDecisionValue(decision: AlertDecision): ParsedIpValue | null {
  if (!locatableScope(decision.scope)) return null;
  const value = typeof decision.value === 'string' ? decision.value.trim() : '';
  return value && !isUnspecifiedAddress(value) ? parseIpValue(value) : null;
}

function sameParsedIpValue(left: ParsedIpValue | null, right: ParsedIpValue | null): boolean {
  return Boolean(left && right && left.address === right.address && left.prefix === right.prefix);
}

function locationKey(location: ResolvedInstanceLocation | null): string {
  return location
    ? `${location.latitude},${location.longitude},${location.countryCode || ''}`
    : 'none';
}

export function createGeoEnricher(options: {
  instances: CrowdsecInstanceConfig[];
  geolocator: IpGeolocator;
  locationResolver: AttackLocationResolver;
  now?: () => number;
}): GeoEnricher {
  const { geolocator, locationResolver } = options;
  const now = options.now || Date.now;
  const resolved = new Map<string, { location: ResolvedInstanceLocation; at: number; complete: boolean }>();
  const pending = new Map<string, Promise<ResolvedInstanceLocation | null>>();

  async function instanceLocation(instanceId: string): Promise<ResolvedInstanceLocation | null> {
    const instance = options.instances.find((candidate) => candidate.id === instanceId);
    if (!instance?.location) return null;
    const cached = resolved.get(instanceId);
    // GeoNames may still be unavailable or initializing; retry the label now and then.
    if (cached && (cached.complete || now() - cached.at < INSTANCE_LOCATION_RETRY_MS)) return cached.location;
    const running = pending.get(instanceId);
    if (running) return running;
    const { latitude, longitude } = instance.location;
    const resolution = (async () => {
      let label: { countryCode?: string; city?: string; region?: string } = {};
      try {
        [label] = await locationResolver.resolve([{ latitude, longitude }]);
      } catch {
        label = {};
      }
      const location: ResolvedInstanceLocation = {
        instanceId,
        latitude,
        longitude,
        ...(label?.countryCode ? { countryCode: label.countryCode } : {}),
        ...(label?.city ? { city: label.city } : {}),
        ...(label?.region ? { region: label.region } : {}),
      };
      resolved.set(instanceId, { location, at: now(), complete: Boolean(location.countryCode) });
      return location;
    })().finally(() => pending.delete(instanceId));
    pending.set(instanceId, resolution);
    return resolution;
  }

  function locate(value: string, location: ResolvedInstanceLocation | null): LocatedIpValue | null {
    const parsed = parseIpValue(value);
    return parsed ? locateParsed(parsed, location) : null;
  }

  function locateParsed(parsed: ParsedIpValue, location: ResolvedInstanceLocation | null): LocatedIpValue | null {
    if (isLocalParsedIpValue(parsed)) {
      if (!location) return null;
      return {
        source: 'instance',
        range: parsed.range,
        local: true,
        latitude: location.latitude,
        longitude: location.longitude,
        ...(location.countryCode ? { countryCode: location.countryCode } : {}),
        ...(location.city ? { city: location.city } : {}),
        ...(location.region ? { region: location.region } : {}),
      };
    }
    // A range is looked up by its network address.
    const geolocation = geolocator.lookupParsed
      ? geolocator.lookupParsed(parsed)
      : geolocator.lookup(parsed.address);
    return geolocation ? { ...geolocation, source: 'ip-database', range: parsed.range, local: false } : null;
  }

  function enrichSource(source: AlertSource, located: LocatedIpValue): AlertSource | null {
    const next: AlertSource = { ...source };
    const filled: GeoSourceFields = {};
    const fill = (key: string, value: string | number | undefined) => {
      if (value === undefined || !isMissing(next[key])) return;
      next[key] = value;
      filled[key] = located.source;
    };
    // A location in another country than CrowdSec named would contradict CrowdSec, which takes precedence.
    const contradictsCountry = !isMissing(source.cn) && located.countryCode !== undefined
      && String(source.cn).toUpperCase() !== located.countryCode;
    fill('cn', located.countryCode);
    // The AS name and number belong together, so they are only filled as a pair.
    if (!located.local && isMissing(next.as_name) && isMissing(next.as_number)) {
      fill('as_name', located.asName);
      fill('as_number', located.asNumber);
    }
    if (
      !contradictsCountry
      && !hasKnownLocation(next.latitude, next.longitude)
      && located.latitude !== undefined
      && located.longitude !== undefined
    ) {
      next.latitude = located.latitude;
      next.longitude = located.longitude;
      filled.latitude = located.source;
      filled.longitude = located.source;
      // City and region only belong to coordinates from the same lookup.
      fill('city', located.city);
      fill('region', located.region);
    }
    if (Object.keys(filled).length === 0) return null;
    next[GEO_SOURCE_KEY] = filled;
    return next;
  }

  function enrichDecision(decision: AlertDecision, located: LocatedIpValue): AlertDecision | null {
    const next = { ...decision } as AlertDecision & Record<string, unknown>;
    const filled: GeoSourceFields = {};
    const fill = (key: string, value: string | undefined) => {
      if (value === undefined || !isMissing(next[key])) return;
      next[key] = value;
      filled[key] = located.source;
    };
    fill('country', located.countryCode);
    fill('region', located.region);
    fill('city', located.city);
    if (!located.local) fill('as', located.asName);
    if (Object.keys(filled).length === 0) return null;
    next[GEO_SOURCE_KEY] = filled;
    return next;
  }

  return {
    instanceLocation,
    async instanceLocations() {
      const locations = await Promise.all(options.instances.map((instance) => instanceLocation(instance.id)));
      return locations.filter((location): location is ResolvedInstanceLocation => location !== null);
    },
    locate,
    async labelCoordinates(points) {
      if (points.length === 0) return points;
      try {
        return await locationResolver.resolve(points);
      } catch {
        return points;
      }
    },
    async enrichAlerts(alerts, instanceId) {
      if (alerts.length === 0) return alerts;
      const location = await instanceLocation(instanceId);
      // status() and version() read the files once at startup; do that without blocking.
      await geolocator.prepare?.({ metadataOnly: true });
      if (!location && !geolocator.status().available) return alerts;
      const instanceKey = locationKey(location);
      const slicer = createEventLoopSlicer();
      // Idle readers are reloaded without blocking, but only once a lookup needs them.
      let readersReady = false;
      const prepareReaders = async (parsed: ParsedIpValue): Promise<void> => {
        if (isLocalParsedIpValue(parsed)) return;
        readersReady = true;
        await geolocator.prepare?.();
      };
      const enriched: AlertRecord[] = [];
      for (const alert of alerts) {
        const parsedSource = locatableParsedSourceValue(alert.source);
        const decisions = Array.isArray(alert.decisions) ? alert.decisions : [];
        // When CrowdSec located the alert, all decisions inherit its location.
        const locateDecisions = decisions.length > 0 && !hasCrowdsecLocation(alert.source);
        // Allow one retry per reader (city and ASN). If neither settles, keep the upstream data.
        let result = alert;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          if (slicer.due()) await slicer.pause();
          const version = locateDecisions ? geolocator.version() : undefined;
          let next = alert;
          if (alert.source && parsedSource && sourceNeedsLocation(alert.source)) {
            if (!readersReady) await prepareReaders(parsedSource);
            const located = locateParsed(parsedSource, location);
            const source = located ? enrichSource(alert.source, located) : null;
            if (source) next = { ...next, source };
          }

          if (!locateDecisions) {
            result = next;
            break;
          }
          const sourceHasCountry = !isMissing(next.source?.cn);
          let locatedDecisions: AlertDecision[] | null = null;
          for (let index = 0; index < decisions.length; index += 1) {
            if (slicer.due()) await slicer.pause();
            const decision = decisions[index];
            const parsed = locatableDecisionValue(decision);
            // Decisions for the alert's own source inherit its (now filled) location.
            if (!parsed || (sourceHasCountry && sameParsedIpValue(parsed, parsedSource))) continue;
            if (!readersReady) await prepareReaders(parsed);
            const located = locateParsed(parsed, location);
            const enrichedDecision = located ? enrichDecision(decision, located) : null;
            if (!enrichedDecision) continue;
            locatedDecisions ||= decisions.slice();
            locatedDecisions[index] = enrichedDecision;
          }

          // A reader can recover halfway through a blocklist. The sync fingerprint
          // omits decisions, so never tag a mixed result with the recovered version.
          if (version !== geolocator.version()) continue;
          result = locatedDecisions ? {
            ...next,
            decisions: locatedDecisions,
            [GEO_ENRICHMENT_KEY]: `${version}|${instanceKey}`,
          } : next;
          break;
        }
        enriched.push(result);
      }
      return enriched;
    },
  };
}
