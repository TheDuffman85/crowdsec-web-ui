import { BlockList } from 'node:net';
import type { Hono } from 'hono';
import type {
  DashboardAllowlistLocationDatum,
  DashboardAllowlistLocationEntry,
  DashboardInstanceLocationDatum,
  DashboardMapLayersResponse,
} from '../../shared/contracts';
import { isUnspecifiedAddress } from '../../shared/source';
import type { RuntimeConfig } from '../config';
import type { GeoEnricher, LocatedIpValue, ResolvedInstanceLocation } from '../geo-enrichment';
import {
  latestSourceEnrichmentSql,
  SOURCE_ENRICHMENT_LOOKUP_CHUNK_SIZE,
  sourceEnrichmentFromRow,
  type SourceEnrichmentRow,
} from '../source-enrichment';
import { canonicalIpValue, isLocalIpValue, parseIpValue, type IpGeolocator, type ParsedIpValue } from '../ip-geolocation';
import type { DatabaseQueryWorker } from '../query-worker-client';
import { QueryWorkerTimeoutError } from '../query-worker-client';
import type { InstanceAccess } from './instance-access';

type HonoContext = any;
type HonoMiddleware = (context: HonoContext, next: () => Promise<void>) => Promise<Response | void>;
type ConfiguredInstance = RuntimeConfig['instances'][number];

// Same grid as the attack markers: sub-pixel at the default zoom, and it bounds the payload.
const LOCATION_GRID_DEGREES = 0.25;
export const DASHBOARD_ALLOWLIST_LOCATION_LIMIT = 250;
const ENTRIES_PER_LOCATION = 5;
const LOOKUP_CHUNK_SIZE = 500;
const RESPONSE_CACHE_TTL_MS = 60_000;
const RESPONSE_CACHE_LIMIT = 20;

interface AllowlistItemRow {
  instance_id: string;
  allowlist_name: string;
  value: string;
}

interface ValueCountRow {
  instance_id: string;
  value: string | null;
  count: number;
}

interface LocatedEntry extends DashboardAllowlistLocationEntry {
  range: boolean;
}

/** A cheap SQL prefilter for local addresses; the exact check runs afterwards. */
function localAddressCandidateSql(column: string): string {
  return `(${['0.%', '10.%', '100.%', '127.%', '169.254.%', '172.%', '192.0.0.%', '192.168.%', '198.1%', 'fc%', 'fd%', 'fe%', '::%']
    .map((prefix) => `${column} LIKE '${prefix}'`).join(' OR ')})`;
}

function placeholders(count: number): string {
  return Array(count).fill('?').join(',');
}

const countKey = (instanceId: string, value: string) => `${instanceId}\u0000${value}`;

/**
 * The ways alerts and decisions may spell a single address, for exact SQL lookups: as given,
 * bare, compressed as CrowdSec writes IPv6 addresses, and with a full-length prefix.
 */
function addressSpellings(value: string, parsed: ParsedIpValue): string[] {
  const bare = new Set([value.trim(), value.trim().toLowerCase(), parsed.address]);
  if (parsed.family === 'ipv6') {
    try {
      bare.add(new URL(`http://[${parsed.address}]`).hostname.slice(1, -1));
    } catch {
      // The other spellings still apply.
    }
  }
  const suffix = parsed.family === 'ipv4' ? '/32' : '/128';
  return Array.from(bare).flatMap((address) => (address.includes('/') ? [address] : [address, `${address}${suffix}`]));
}

export function createMapLayerService(options: {
  config: RuntimeConfig;
  queryWorker: DatabaseQueryWorker;
  geoEnricher: GeoEnricher;
  geolocator: IpGeolocator;
  /** Changes whenever cached alerts, decisions or allowlists change. */
  getRevision: () => string | null;
  now?: () => number;
}) {
  const { config, queryWorker, geoEnricher, geolocator } = options;
  const now = options.now || Date.now;
  const responseCache = new Map<string, { at: number; response: Promise<DashboardMapLayersResponse> }>();

  function resolveScope(scope: string | undefined): ConfiguredInstance[] | null {
    if (!scope || scope === 'all') return config.instances;
    const instance = config.instances.find((candidate) => candidate.id === scope);
    return instance ? [instance] : null;
  }

  async function countByValue(
    table: 'alerts' | 'decisions',
    instanceIds: string[],
    filter: { values?: string[]; localOnly?: boolean },
    nowIso: string,
  ): Promise<Map<string, number>> {
    const column = table === 'alerts' ? 'source_ip' : 'value';
    const active = table === 'decisions' ? ' AND stop_at > ?' : '';
    const counts = new Map<string, number>();
    const run = async (condition: string, params: unknown[]) => {
      const rows = await queryWorker.all<ValueCountRow>(
        `SELECT instance_id, ${column} AS value, COUNT(*) AS count FROM ${table}
          WHERE instance_id IN (${placeholders(instanceIds.length)}) AND ${column} IS NOT NULL${active} AND ${condition}
          GROUP BY instance_id, ${column}`,
        [...instanceIds, ...(active ? [nowIso] : []), ...params],
        { label: `dashboard map ${table}` },
      );
      for (const row of rows) {
        if (!row.value) continue;
        const key = countKey(row.instance_id, row.value);
        counts.set(key, (counts.get(key) || 0) + Number(row.count || 0));
      }
    };
    if (filter.values) {
      for (let offset = 0; offset < filter.values.length; offset += LOOKUP_CHUNK_SIZE) {
        const chunk = filter.values.slice(offset, offset + LOOKUP_CHUNK_SIZE);
        await run(`${column} IN (${placeholders(chunk.length)})`, chunk);
      }
    } else if (filter.localOnly) {
      await run(localAddressCandidateSql(column), []);
    } else {
      await run('1 = 1', []);
    }
    return counts;
  }

  /**
   * Counts alerts and active decisions per allowlist entry: by address for a single address,
   * and for a range everything it covers, the same or a narrower range included.
   */
  async function countEntryActivity(
    items: AllowlistItemRow[],
    instanceIds: string[],
    nowIso: string,
  ): Promise<{ alerts: Map<string, number>; decisions: Map<string, number> }> {
    // Counts are kept per instance and canonical value, so a value listed in several allowlists or
    // spelled differently (10.1.2.3 and 10.1.2.3/32) is matched once.
    const canonicalByValue = new Map<string, string>();
    const singles = new Set<string>();
    const spellings = new Set<string>();
    const rangesByInstance = new Map<string, Map<string, { block: BlockList; prefix: number; family: 'ipv4' | 'ipv6' }>>();
    const anyRange = new Map<string, BlockList>();
    for (const item of items) {
      const parsed = parseIpValue(item.value);
      const canonical = canonicalIpValue(item.value);
      if (!parsed || !canonical) continue;
      canonicalByValue.set(item.value, canonical);
      if (!parsed.range) {
        singles.add(canonical);
        for (const spelling of addressSpellings(item.value, parsed)) spellings.add(spelling);
        continue;
      }
      const ranges = rangesByInstance.get(item.instance_id) || new Map();
      rangesByInstance.set(item.instance_id, ranges);
      if (ranges.has(canonical)) continue;
      const block = new BlockList();
      block.addSubnet(parsed.address, parsed.prefix, parsed.family);
      ranges.set(canonical, { block, prefix: parsed.prefix, family: parsed.family });
      const combined = anyRange.get(item.instance_id) || new BlockList();
      combined.addSubnet(parsed.address, parsed.prefix, parsed.family);
      anyRange.set(item.instance_id, combined);
    }

    const alertsByCanonical = new Map<string, number>();
    const decisionsByCanonical = new Map<string, number>();
    const add = (target: Map<string, number>, instanceId: string, canonical: string, count: number) => {
      const key = countKey(instanceId, canonical);
      target.set(key, (target.get(key) || 0) + count);
    };

    if (spellings.size > 0) {
      const values = Array.from(spellings);
      const addAddressHits = (counts: Map<string, number>, target: Map<string, number>) => {
        for (const [key, count] of counts) {
          const [instanceId, value] = key.split('\u0000');
          const canonical = canonicalIpValue(value);
          if (canonical && singles.has(canonical)) add(target, instanceId, canonical, count);
        }
      };
      addAddressHits(await countByValue('alerts', instanceIds, { values }, nowIso), alertsByCanonical);
      addAddressHits(await countByValue('decisions', instanceIds, { values }, nowIso), decisionsByCanonical);
    }

    if (rangesByInstance.size > 0) {
      const rangeInstanceIds = Array.from(rangesByInstance.keys());
      const addRangeHits = (counts: Map<string, number>, target: Map<string, number>) => {
        for (const [key, count] of counts) {
          const [instanceId, value] = key.split('\u0000');
          const parsed = parseIpValue(value);
          if (!parsed || !anyRange.get(instanceId)?.check(parsed.address, parsed.family)) continue;
          for (const [rangeCanonical, range] of rangesByInstance.get(instanceId) || []) {
            // The entry covers an address inside it, and a range only when it holds all of it.
            if (range.family !== parsed.family || parsed.prefix < range.prefix) continue;
            if (!range.block.check(parsed.address, parsed.family)) continue;
            add(target, instanceId, rangeCanonical, count);
          }
        }
      };
      addRangeHits(await countByValue('alerts', rangeInstanceIds, {}, nowIso), alertsByCanonical);
      addRangeHits(await countByValue('decisions', rangeInstanceIds, {}, nowIso), decisionsByCanonical);
    }

    const alerts = new Map<string, number>();
    const decisions = new Map<string, number>();
    for (const item of items) {
      const canonical = canonicalByValue.get(item.value);
      if (!canonical) continue;
      const canonicalKey = countKey(item.instance_id, canonical);
      const entryKey = countKey(item.instance_id, item.value);
      alerts.set(entryKey, alertsByCanonical.get(canonicalKey) || 0);
      decisions.set(entryKey, decisionsByCanonical.get(canonicalKey) || 0);
    }
    return { alerts, decisions };
  }

  async function countLocalActivity(
    locations: ResolvedInstanceLocation[],
    nowIso: string,
  ): Promise<{ alerts: Map<string, number>; decisions: Map<string, number> }> {
    const alerts = new Map<string, number>();
    const decisions = new Map<string, number>();
    if (locations.length === 0) return { alerts, decisions };
    const instanceIds = locations.map((location) => location.instanceId);
    const sum = (counts: Map<string, number>, target: Map<string, number>) => {
      for (const [key, count] of counts) {
        const [instanceId, value] = key.split('\u0000');
        // Blocklist alerts carry 0.0.0.0 or :: as a placeholder source, which is no local address.
        if (isLocalIpValue(value) && !isUnspecifiedAddress(value)) target.set(instanceId, (target.get(instanceId) || 0) + count);
      }
    };
    sum(await countByValue('alerts', instanceIds, { localOnly: true }, nowIso), alerts);
    sum(await countByValue('decisions', instanceIds, { localOnly: true }, nowIso), decisions);
    return { alerts, decisions };
  }

  /**
   * What CrowdSec itself reported about allowlisted addresses in alerts. It takes
   * precedence over the IP database, which only fills what CrowdSec left open.
   */
  async function loadCrowdsecLocations(items: AllowlistItemRow[]): Promise<Map<string, {
    countryCode?: string;
    latitude?: number;
    longitude?: number;
    city?: string;
    region?: string;
  }>> {
    // Keyed by canonical address, so 203.0.113.5/32 finds what CrowdSec reported for 203.0.113.5.
    const spellings = new Set<string>();
    for (const item of items) {
      const parsed = parseIpValue(item.value);
      if (!parsed || parsed.range || isLocalIpValue(item.value)) continue;
      for (const spelling of addressSpellings(item.value, parsed)) spellings.add(spelling);
    }
    const addresses = Array.from(spellings);
    const result = new Map<string, { countryCode?: string; latitude?: number; longitude?: number }>();
    const observedAt = new Map<string, string>();
    for (let offset = 0; offset < addresses.length; offset += SOURCE_ENRICHMENT_LOOKUP_CHUNK_SIZE) {
      const chunk = addresses.slice(offset, offset + SOURCE_ENRICHMENT_LOOKUP_CHUNK_SIZE);
      const rows = await queryWorker.all<SourceEnrichmentRow>(latestSourceEnrichmentSql(chunk.length), chunk, {
        label: 'dashboard map allowlist CrowdSec locations',
      });
      for (const row of rows) {
        const address = canonicalIpValue(row.source_ip);
        if (!address) continue;
        const source = sourceEnrichmentFromRow(row);
        const latitude = source.latitude === undefined ? undefined : Number(source.latitude);
        const longitude = source.longitude === undefined ? undefined : Number(source.longitude);
        const hasLocation = Number.isFinite(latitude) && Number.isFinite(longitude);
        if (!source.cn && !hasLocation) continue;
        // Alerts may spell one address several ways; the latest report wins, as it does per spelling.
        const seenAt = observedAt.get(address);
        if (seenAt !== undefined && String(row.observed_at || '') <= seenAt) continue;
        observedAt.set(address, String(row.observed_at || ''));
        result.set(address, {
          ...(source.cn ? { countryCode: String(source.cn).toUpperCase() } : {}),
          ...(hasLocation ? { latitude, longitude } : {}),
        });
      }
    }
    // CrowdSec reports coordinates only; GeoNames names them like attack locations.
    const withCoordinates = Array.from(result.entries())
      .filter(([, location]) => location.latitude !== undefined && location.longitude !== undefined)
      .map(([address, location]) => ({ address, latitude: location.latitude!, longitude: location.longitude! }));
    for (const label of await geoEnricher.labelCoordinates(withCoordinates)) {
      result.set(label.address, {
        ...result.get(label.address),
        ...(label.city ? { city: label.city } : {}),
        ...(label.region ? { region: label.region } : {}),
        ...(!result.get(label.address)?.countryCode && label.countryCode ? { countryCode: label.countryCode } : {}),
      });
    }
    return result;
  }

  async function build(instances: ConfiguredInstance[]): Promise<DashboardMapLayersResponse> {
    const nowIso = new Date(now()).toISOString();
    const instanceIds = instances.map((instance) => instance.id);
    const locations = (await Promise.all(instances.map((instance) => geoEnricher.instanceLocation(instance.id))))
      .filter((location): location is ResolvedInstanceLocation => location !== null);
    const locationByInstance = new Map(locations.map((location) => [location.instanceId, location]));

    const items = await queryWorker.all<AllowlistItemRow>(
      `SELECT instance_id, allowlist_name, value FROM allowlist_items
        WHERE instance_id IN (${placeholders(instanceIds.length)}) AND (expiration IS NULL OR expiration > ?)`,
      [...instanceIds, nowIso],
      { label: 'dashboard map allowlist entries' },
    );
    const [activity, local, crowdsecLocations] = await Promise.all([
      countEntryActivity(items, instanceIds, nowIso),
      countLocalActivity(locations, nowIso),
      loadCrowdsecLocations(items),
    ]);
    const locateEntry = (item: AllowlistItemRow): Omit<LocatedIpValue, 'source'> | null => {
      const looked = geoEnricher.locate(item.value, locationByInstance.get(item.instance_id) || null);
      const address = canonicalIpValue(item.value);
      const crowdsec = address ? crowdsecLocations.get(address) : undefined;
      if (!crowdsec) return looked;
      if (crowdsec.latitude !== undefined && crowdsec.longitude !== undefined) {
        return { ...crowdsec, range: false, local: false };
      }
      // CrowdSec named only the country: database coordinates may place the entry inside it, never elsewhere.
      if (!looked || (looked.countryCode && looked.countryCode !== crowdsec.countryCode)) return null;
      return { ...looked, countryCode: crowdsec.countryCode };
    };

    // Reload idle IP databases without blocking before the entries are located.
    await geolocator.prepare?.({ metadataOnly: items.length === 0 });
    const groups = new Map<string, DashboardAllowlistLocationDatum & { latitudeSum: number; longitudeSum: number; located: LocatedEntry[] }>();
    const localAllowlistEntries = new Map<string, number>();
    let unlocated = 0;
    for (const item of items) {
      const located = locateEntry(item);
      if (!located || located.latitude === undefined || located.longitude === undefined) {
        unlocated += 1;
        continue;
      }
      if (located.local) {
        localAllowlistEntries.set(item.instance_id, (localAllowlistEntries.get(item.instance_id) || 0) + 1);
      }
      const key = located.local
        ? `local:${item.instance_id}`
        : `${Math.round(located.latitude / LOCATION_GRID_DEGREES)}:${Math.round(located.longitude / LOCATION_GRID_DEGREES)}`;
      const group = groups.get(key) || {
        latitude: 0,
        longitude: 0,
        latitudeSum: 0,
        longitudeSum: 0,
        count: 0,
        rangeCount: 0,
        flaggedCount: 0,
        local: located.local,
        ...(located.city ? { city: located.city } : {}),
        ...(located.region ? { region: located.region } : {}),
        ...(located.countryCode ? { countryCode: located.countryCode } : {}),
        entries: [],
        located: [],
      };
      const entryKey = countKey(item.instance_id, item.value);
      const entry: LocatedEntry = {
        value: item.value,
        allowlist: item.allowlist_name,
        instanceId: item.instance_id,
        alerts: activity.alerts.get(entryKey) || 0,
        activeDecisions: activity.decisions.get(entryKey) || 0,
        range: located.range,
      };
      group.latitudeSum += located.latitude;
      group.longitudeSum += located.longitude;
      group.count += 1;
      if (entry.range) group.rangeCount += 1;
      if (entry.alerts > 0 || entry.activeDecisions > 0) group.flaggedCount += 1;
      group.located.push(entry);
      groups.set(key, group);
    }

    const allowlists = Array.from(groups.entries())
      .sort(([leftKey, left], [rightKey, right]) => (
        right.flaggedCount - left.flaggedCount || right.count - left.count || leftKey.localeCompare(rightKey)
      ))
      .slice(0, DASHBOARD_ALLOWLIST_LOCATION_LIMIT)
      .map(([, { latitudeSum, longitudeSum, located: entries, ...group }]) => ({
        ...group,
        latitude: Number((latitudeSum / group.count).toFixed(4)),
        longitude: Number((longitudeSum / group.count).toFixed(4)),
        entries: entries
          .sort((left, right) => (
            (right.alerts + right.activeDecisions > 0 ? 1 : 0) - (left.alerts + left.activeDecisions > 0 ? 1 : 0)
            || left.value.localeCompare(right.value)
          ))
          .slice(0, ENTRIES_PER_LOCATION)
          .map(({ range: _range, ...entry }) => entry),
      }));

    const instanceData: DashboardInstanceLocationDatum[] = locations.map((location) => {
      const instance = config.instances.find((candidate) => candidate.id === location.instanceId)!;
      return {
        instanceId: instance.id,
        name: instance.name,
        ...(instance.icon ? { icon: instance.icon } : {}),
        latitude: location.latitude,
        longitude: location.longitude,
        ...(location.city ? { city: location.city } : {}),
        ...(location.region ? { region: location.region } : {}),
        ...(location.countryCode ? { countryCode: location.countryCode } : {}),
        localAlerts: local.alerts.get(instance.id) || 0,
        localDecisions: local.decisions.get(instance.id) || 0,
        localAllowlistEntries: localAllowlistEntries.get(instance.id) || 0,
      };
    });

    const status = geolocator.status();
    return {
      instances: instanceData,
      allowlists,
      unlocatedAllowlistEntries: unlocated,
      ipGeolocation: {
        available: status.available,
        ...(status.attributions ? { attributions: status.attributions } : {}),
      },
    };
  }

  return {
    resolveScope,
    getMapLayers(instances: ConfiguredInstance[]): Promise<DashboardMapLayersResponse> {
      const key = `${options.getRevision() || ''}|${instances.map((instance) => instance.id).join(',')}`;
      const cached = responseCache.get(key);
      if (cached && now() - cached.at < RESPONSE_CACHE_TTL_MS) return cached.response;
      const response = build(instances);
      responseCache.set(key, { at: now(), response });
      response.catch(() => responseCache.delete(key));
      if (responseCache.size > RESPONSE_CACHE_LIMIT) responseCache.delete(responseCache.keys().next().value!);
      return response;
    },
  };
}

export type MapLayerService = ReturnType<typeof createMapLayerService>;

export function registerMapLayerRoutes(options: {
  app: Hono;
  basePath: string;
  ensureAuth: HonoMiddleware;
  ensurePublishedRevisionRead: HonoMiddleware;
  mapLayerService: MapLayerService;
  instanceAccess: InstanceAccess;
}): void {
  const { app, basePath, ensureAuth, ensurePublishedRevisionRead, mapLayerService, instanceAccess } = options;
  app.get(`${basePath}/api/dashboard/map-layers`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
    const scope = context.req.query('instance');
    const instances = instanceAccess.resolve(context, scope);
    if (!instances) return context.json({ error: `Unknown CrowdSec instance scope "${scope}"` }, 404);
    try {
      return context.json(await mapLayerService.getMapLayers(instances));
    } catch (error) {
      if (error instanceof QueryWorkerTimeoutError) {
        console.warn('Timed out building dashboard map layers:', error.message);
        return context.json({ error: 'Dashboard map layers query timed out' }, 504);
      }
      console.error('Error building dashboard map layers:', error instanceof Error ? error.message : error);
      return context.json({ error: 'Failed to build dashboard map layers' }, 500);
    }
  });
}
