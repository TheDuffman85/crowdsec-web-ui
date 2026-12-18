import { describe, expect, test, vi } from 'vitest';
import type { AlertRecord } from '../../../shared/contracts';
import type { AttackLocationResolver } from '../../attack-location-geocoder';
import { createGeoEnricher, GEO_ENRICHMENT_KEY, GEO_SOURCE_KEY } from '../../geo-enrichment';
import type { CrowdsecInstanceConfig } from '../../instances-config';
import type { IpGeolocation, IpGeolocator } from '../../ip-geolocation';
import { createDisabledIpGeolocator, parseIpValue } from '../../ip-geolocation';

const database: Record<string, IpGeolocation> = {
  '203.0.113.5': { countryCode: 'NL', latitude: 52.37, longitude: 4.89, city: 'Amsterdam', region: 'North Holland', asName: 'Example NL', asNumber: '64501' },
  '198.51.100.0': { countryCode: 'US', latitude: 40.71, longitude: -74.0, city: 'New York', asName: 'Example US', asNumber: '64502' },
  '198.51.100.7': { countryCode: 'US', latitude: 40.71, longitude: -74.0, city: 'New York', asName: 'Example US', asNumber: '64502' },
};

function fakeGeolocator(version = 'test-db'): IpGeolocator {
  return {
    lookup: vi.fn((value: string) => database[parseIpValue(value)?.address || ''] ?? null),
    status: () => ({ available: true, databases: [] }),
    version: () => version,
  };
}

type Coordinates = { latitude: number; longitude: number };

const resolver = {
  resolve: async (locations: Coordinates[]) => locations.map((location) => ({
    ...location,
    countryCode: 'DE',
    city: 'Berlin',
    region: 'State of Berlin',
  })),
} as AttackLocationResolver;

function instances(location?: { latitude: number; longitude: number }): CrowdsecInstanceConfig[] {
  return [{ id: 'home', name: 'Home', location } as CrowdsecInstanceConfig];
}

const alert = (source: AlertRecord['source'], decisions: AlertRecord['decisions'] = []): AlertRecord => ({
  id: 1,
  created_at: '2026-12-01T00:00:00.000Z',
  source,
  decisions,
});

describe('geolocation enrichment', () => {
  test('fills missing source fields from the IP database and keeps CrowdSec data', async () => {
    const enricher = createGeoEnricher({ instances: instances(), geolocator: fakeGeolocator(), locationResolver: resolver });
    const [manual, enriched, partial] = await enricher.enrichAlerts([
      alert({ scope: 'Ip', value: '203.0.113.5', ip: '203.0.113.5', latitude: 0, longitude: 0 }),
      alert({ scope: 'Ip', value: '203.0.113.5', cn: 'FR', as_name: 'CrowdSec AS', latitude: 48.85, longitude: 2.35 }),
      alert({ scope: 'Ip', value: '203.0.113.5', cn: 'FR', latitude: 48.85, longitude: 2.35 }),
    ], 'home');

    expect(manual.source).toEqual({
      scope: 'Ip', value: '203.0.113.5', ip: '203.0.113.5', cn: 'NL', as_name: 'Example NL', as_number: '64501',
      latitude: 52.37, longitude: 4.89, city: 'Amsterdam', region: 'North Holland',
      [GEO_SOURCE_KEY]: {
        cn: 'ip-database', as_name: 'ip-database', as_number: 'ip-database', latitude: 'ip-database',
        longitude: 'ip-database', city: 'ip-database', region: 'ip-database',
      },
    });
    expect(enriched.source).toEqual({ scope: 'Ip', value: '203.0.113.5', cn: 'FR', as_name: 'CrowdSec AS', latitude: 48.85, longitude: 2.35 });
    // Only the missing AS fields are filled; city labels never mix with CrowdSec's coordinates.
    expect(partial.source).toEqual({
      scope: 'Ip', value: '203.0.113.5', cn: 'FR', latitude: 48.85, longitude: 2.35,
      as_name: 'Example NL', as_number: '64501', [GEO_SOURCE_KEY]: { as_name: 'ip-database', as_number: 'ip-database' },
    });
  });

  test('prepares idle databases before the first lookup, and only when one is needed', async () => {
    const order: string[] = [];
    const geolocator: IpGeolocator = {
      ...fakeGeolocator(),
      lookup: vi.fn((value: string) => {
        order.push('lookup');
        return database[parseIpValue(value)?.address || ''] ?? null;
      }),
      prepare: vi.fn(async (options?: { metadataOnly?: boolean }) => { order.push(options?.metadataOnly ? 'metadata' : 'prepare'); }),
    };
    const enricher = createGeoEnricher({
      instances: instances({ latitude: 52.52, longitude: 13.405 }),
      geolocator,
      locationResolver: resolver,
    });

    // CrowdSec located the first alert and the second is local: no reader is needed.
    await enricher.enrichAlerts([
      alert({ scope: 'Ip', value: '203.0.113.5', cn: 'FR', as_name: 'AS', latitude: 48.85, longitude: 2.35 }),
      alert({ scope: 'Ip', value: '10.0.0.1', ip: '10.0.0.1' }),
    ], 'home');
    expect(geolocator.prepare).not.toHaveBeenCalledWith();

    await enricher.enrichAlerts([
      alert({ scope: 'Ip', value: '203.0.113.5', ip: '203.0.113.5' }),
      alert({ scope: 'Ip', value: '198.51.100.7', ip: '198.51.100.7' }),
    ], 'home');
    expect(order).toEqual(['metadata', 'metadata', 'prepare', 'lookup', 'lookup']);
  });

  test('places local addresses at the instance location with its country', async () => {
    const enricher = createGeoEnricher({
      instances: instances({ latitude: 52.52, longitude: 13.405 }),
      geolocator: fakeGeolocator(),
      locationResolver: resolver,
    });
    const [local] = await enricher.enrichAlerts([alert({ scope: 'Ip', value: '192.168.1.20' })], 'home');
    expect(local.source).toEqual({
      scope: 'Ip', value: '192.168.1.20', cn: 'DE', latitude: 52.52, longitude: 13.405,
      city: 'Berlin', region: 'State of Berlin',
      [GEO_SOURCE_KEY]: { cn: 'instance', latitude: 'instance', longitude: 'instance', city: 'instance', region: 'instance' },
    });

    const withoutLocation = createGeoEnricher({ instances: instances(), geolocator: fakeGeolocator(), locationResolver: resolver });
    const unchanged = alert({ scope: 'Ip', value: '192.168.1.20' });
    expect((await withoutLocation.enrichAlerts([unchanged], 'home'))[0]).toBe(unchanged);
  });

  test('locates decisions for other addresses than the source and marks the alert', async () => {
    const enricher = createGeoEnricher({
      instances: instances({ latitude: 52.52, longitude: 13.405 }),
      geolocator: fakeGeolocator('db-1'),
      locationResolver: resolver,
    });
    const blocklist = alert({ scope: 'Ip', value: '0.0.0.0' }, [
      { id: 'a', scope: 'Ip', value: '203.0.113.5' },
      { id: 'b', scope: 'Range', value: '198.51.100.0/24' },
      { id: 'c', scope: 'Ip', value: '10.0.0.8' },
      { id: 'd', scope: 'Country', value: 'CN' },
      { id: 'e', scope: 'Ip', value: '192.0.2.200' },
    ]);
    const [first] = await enricher.enrichAlerts([blocklist], 'home');
    expect(first.source).toEqual({ scope: 'Ip', value: '0.0.0.0' });
    expect(first.decisions).toEqual([
      { id: 'a', scope: 'Ip', value: '203.0.113.5', country: 'NL', region: 'North Holland', city: 'Amsterdam', as: 'Example NL',
        [GEO_SOURCE_KEY]: { country: 'ip-database', region: 'ip-database', city: 'ip-database', as: 'ip-database' } },
      { id: 'b', scope: 'Range', value: '198.51.100.0/24', country: 'US', city: 'New York', as: 'Example US',
        [GEO_SOURCE_KEY]: { country: 'ip-database', city: 'ip-database', as: 'ip-database' } },
      { id: 'c', scope: 'Ip', value: '10.0.0.8', country: 'DE', region: 'State of Berlin', city: 'Berlin',
        [GEO_SOURCE_KEY]: { country: 'instance', region: 'instance', city: 'instance' } },
      { id: 'd', scope: 'Country', value: 'CN' },
      { id: 'e', scope: 'Ip', value: '192.0.2.200' },
    ]);
    expect(first[GEO_ENRICHMENT_KEY]).toBe('db-1|52.52,13.405,DE');

    // The same input yields the same output, so the alert fingerprint stays stable.
    const [second] = await enricher.enrichAlerts([blocklist], 'home');
    expect(second).toEqual(first);
  });

  test('fingerprints the database version loaded by the first decision lookup', async () => {
    const geolocator = fakeGeolocator('before-idle');
    geolocator.lookup = () => {
      geolocator.version = () => 'after-reload';
      return { countryCode: 'US' };
    };
    const enricher = createGeoEnricher({ instances: instances(), geolocator, locationResolver: resolver });
    const [result] = await enricher.enrichAlerts([
      alert({ scope: 'Ip', value: '0.0.0.0' }, [{ id: 'a', scope: 'Ip', value: '198.51.100.7' }]),
    ], 'home');
    expect(result[GEO_ENRICHMENT_KEY]).toBe('after-reload|none');
  });

  test('keeps the upstream alert if the database changes on every attempt', async () => {
    const geolocator = fakeGeolocator();
    let version = 0;
    geolocator.version = () => String(version);
    geolocator.lookup = () => {
      version += 1;
      return { countryCode: 'NL' };
    };
    const enricher = createGeoEnricher({ instances: instances(), geolocator, locationResolver: resolver });
    const blocklist = alert({ scope: 'Ip', value: '0.0.0.0' }, [{ id: 'a', scope: 'Ip', value: '203.0.113.5' }]);
    const [result] = await enricher.enrichAlerts([blocklist], 'home');
    expect(result).toBe(blocklist);
    expect(version).toBe(3);
  });

  test('leaves decisions for the alert source to inherit its location', async () => {
    const enricher = createGeoEnricher({ instances: instances(), geolocator: fakeGeolocator(), locationResolver: resolver });
    const source = alert({ scope: 'Ip', value: '198.51.100.7' }, [{ id: 'a', scope: 'Ip', value: '198.51.100.7' }]);
    const [result] = await enricher.enrichAlerts([source], 'home');
    expect(result.source).toMatchObject({ cn: 'US', [GEO_SOURCE_KEY]: expect.objectContaining({ cn: 'ip-database' }) });
    expect(result.decisions).toEqual([{ id: 'a', scope: 'Ip', value: '198.51.100.7' }]);
    expect(result).not.toHaveProperty(GEO_ENRICHMENT_KEY);
  });

  test('keeps CrowdSec locations ahead of the IP database', async () => {
    const enricher = createGeoEnricher({ instances: instances(), geolocator: fakeGeolocator(), locationResolver: resolver });
    const [rangeRemediation, otherCountry, sameCountry] = await enricher.enrichAlerts([
      // CrowdSec located the source; its range decision inherits that, although the database knows the range.
      alert(
        { scope: 'Ip', value: '198.51.100.7', cn: 'CA', as_name: 'CrowdSec AS', latitude: 43.65, longitude: -79.38 },
        [{ id: 'a', scope: 'Range', value: '198.51.100.0/24' }],
      ),
      // CrowdSec named another country than the database: no database coordinates.
      alert({ scope: 'Ip', value: '203.0.113.5', cn: 'FR', latitude: 0, longitude: 0 }),
      alert({ scope: 'Ip', value: '203.0.113.5', cn: 'nl' }),
    ], 'home');

    expect(rangeRemediation.decisions).toEqual([{ id: 'a', scope: 'Range', value: '198.51.100.0/24' }]);
    expect(rangeRemediation).not.toHaveProperty(GEO_ENRICHMENT_KEY);
    expect(otherCountry.source).toEqual({
      scope: 'Ip', value: '203.0.113.5', cn: 'FR', latitude: 0, longitude: 0, as_name: 'Example NL', as_number: '64501',
      [GEO_SOURCE_KEY]: { as_name: 'ip-database', as_number: 'ip-database' },
    });
    expect(sameCountry.source).toMatchObject({ cn: 'nl', latitude: 52.37, longitude: 4.89, city: 'Amsterdam' });
  });

  test('returns alerts unchanged without databases or instance locations', async () => {
    const enricher = createGeoEnricher({ instances: instances(), geolocator: createDisabledIpGeolocator(), locationResolver: resolver });
    const alerts = [alert({ scope: 'Ip', value: '203.0.113.5' })];
    expect(await enricher.enrichAlerts(alerts, 'home')).toBe(alerts);
  });

  test('retries the instance label while GeoNames cannot name the location', async () => {
    let now = 0;
    const resolve = vi.fn(async (locations: Coordinates[]): Promise<Array<Coordinates & { countryCode?: string }>> => locations)
      .mockImplementationOnce(async (locations) => locations)
      .mockImplementation(async (locations) => locations.map((location) => ({ ...location, countryCode: 'DE' })));
    const enricher = createGeoEnricher({
      instances: instances({ latitude: 52.52, longitude: 13.405 }),
      geolocator: createDisabledIpGeolocator(),
      locationResolver: { resolve } as unknown as AttackLocationResolver,
      now: () => now,
    });
    expect(await enricher.instanceLocation('home')).toEqual({ instanceId: 'home', latitude: 52.52, longitude: 13.405 });
    expect(await enricher.instanceLocation('home')).not.toHaveProperty('countryCode');
    now = 10 * 60_000;
    expect(await enricher.instanceLocation('home')).toMatchObject({ countryCode: 'DE' });
    expect(await enricher.instanceLocation('home')).toMatchObject({ countryCode: 'DE' });
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(await enricher.instanceLocation('unknown')).toBeNull();
    expect(await enricher.instanceLocations()).toHaveLength(1);
  });

  test('lets other tasks run while it locates a large blocklist', async () => {
    const geolocator = fakeGeolocator();
    // Each lookup takes a while, so all of them together far exceed one slice of the event loop.
    vi.mocked(geolocator.lookup).mockImplementation((value: string) => {
      const until = performance.now() + 0.05;
      while (performance.now() < until) { /* busy */ }
      return database[parseIpValue(value)?.address || ''] ?? null;
    });
    const enricher = createGeoEnricher({ instances: instances(), geolocator, locationResolver: resolver });
    const decisions = Array.from({ length: 2_000 }, (_, index) => ({
      id: index, type: 'ban', scope: 'Ip', value: index === 0 ? '203.0.113.5' : `198.51.${index >> 8}.${index & 255}`,
    }));
    let ranMeanwhile = 0;
    const ticker = setInterval(() => { ranMeanwhile += 1; }, 0);
    try {
      const [blocklist] = await enricher.enrichAlerts([alert({ scope: 'lists:example', value: '0.0.0.0' }, decisions)], 'home');
      expect(ranMeanwhile).toBeGreaterThan(0);
      expect(blocklist.decisions?.[0]).toMatchObject({ value: '203.0.113.5', country: 'NL' });
      expect(blocklist.decisions).toHaveLength(2_000);
    } finally {
      clearInterval(ticker);
    }
  });
});
