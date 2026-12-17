import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import type { DashboardAttackLocationDatum } from '../../../shared/contracts';
import {
  createAttackLocationResolver,
  hasGeoNamesAttackLocationData,
} from '../../attack-location-geocoder';
import type { GeoNamesIndex, NearbyPlace } from '../../geonames-index';

const berlinLocation: DashboardAttackLocationDatum = {
  latitude: 52.52,
  longitude: 13.405,
  count: 3,
  liveCount: 2,
  simulatedCount: 1,
};

function createPlace(overrides: Partial<NearbyPlace>): NearbyPlace {
  return {
    latitude: 52.52,
    longitude: 13.405,
    name: 'Berlin',
    region: 'State of Berlin',
    countryCode: 'DE',
    featureCode: 'PPLC',
    distanceKm: 0.4,
    ...overrides,
  };
}

function createLoader(places: NearbyPlace[]) {
  const findNearby = vi.fn<GeoNamesIndex['findNearby']>(() => places);
  return { findNearby, loadIndex: vi.fn(async (): Promise<GeoNamesIndex> => ({ findNearby })) };
}

describe('attack location geocoder', () => {
  test('promotes dated files before loading and reuses stable snapshots after restart', async () => {
    const dumpDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'crowdsec-geonames-'));
    const citiesDirectory = path.join(dumpDirectory, 'cities5000');
    const admin1Directory = path.join(dumpDirectory, 'admin1_codes');

    try {
      fs.mkdirSync(citiesDirectory);
      fs.mkdirSync(admin1Directory);
      fs.writeFileSync(
        path.join(citiesDirectory, 'cities5000_2026-07-15.txt'),
        ['2950159', 'Berlin', 'Berlin', '', '52.52437', '13.41053', 'P', 'PPLC', 'DE', '', '16'].join('\t') + '\n',
      );
      fs.writeFileSync(
        path.join(admin1Directory, 'admin1CodesASCII_2026-07-15.txt'),
        ['DE.16', 'State of Berlin', 'State of Berlin', '2950157'].join('\t') + '\n',
      );
      const resolved = [{ ...berlinLocation, city: 'Berlin', region: 'State of Berlin', countryCode: 'DE' }];

      expect(hasGeoNamesAttackLocationData(dumpDirectory)).toBe(false);
      await expect(createAttackLocationResolver({ dumpDirectory }).resolve([berlinLocation])).resolves.toEqual(resolved);
      expect(hasGeoNamesAttackLocationData(dumpDirectory)).toBe(true);
      expect(fs.existsSync(path.join(citiesDirectory, 'cities5000_2026-07-15.txt'))).toBe(false);
      expect(fs.existsSync(path.join(admin1Directory, 'admin1CodesASCII_2026-07-15.txt'))).toBe(false);

      await expect(createAttackLocationResolver({ dumpDirectory }).resolve([berlinLocation])).resolves.toEqual(resolved);
    } finally {
      fs.rmSync(dumpDirectory, { recursive: true, force: true });
    }
  });

  test('resolves a nearby city, admin region, and country', async () => {
    const { findNearby, loadIndex } = createLoader([createPlace({ countryCode: 'de' })]);
    const resolver = createAttackLocationResolver({ dumpDirectory: '/geonames', loadIndex, dataAvailable: () => true });

    await expect(resolver.resolve([berlinLocation])).resolves.toEqual([{
      ...berlinLocation,
      city: 'Berlin',
      region: 'State of Berlin',
      countryCode: 'DE',
    }]);
    await resolver.resolve([berlinLocation]);
    expect(loadIndex).toHaveBeenCalledExactlyOnceWith('/geonames');
    expect(findNearby).toHaveBeenCalledWith(52.52, 13.405, 100, 10);
  });

  test('prefers a city over a nearer neighborhood record', async () => {
    const { loadIndex } = createLoader([
      createPlace({ name: 'Mitte', featureCode: 'PPLX', distanceKm: 0.01 }),
      createPlace({ distanceKm: 0.61 }),
    ]);
    const resolver = createAttackLocationResolver({ dumpDirectory: '/geonames', loadIndex, dataAvailable: () => true });

    await expect(resolver.resolve([berlinLocation])).resolves.toEqual([expect.objectContaining({ city: 'Berlin' })]);
  });

  test('keeps coordinates only when no place is close enough', async () => {
    const { loadIndex } = createLoader([]);
    const resolver = createAttackLocationResolver({ dumpDirectory: '/geonames', loadIndex, dataAvailable: () => true });

    await expect(resolver.resolve([berlinLocation])).resolves.toEqual([berlinLocation]);
  });

  test('falls back to coordinates and warns once when local data is unavailable', async () => {
    const { loadIndex } = createLoader([]);
    const warn = vi.fn();
    const resolver = createAttackLocationResolver({
      dumpDirectory: '/missing-geonames',
      loadIndex,
      dataAvailable: () => false,
      warn,
    });

    await expect(resolver.resolve([berlinLocation])).resolves.toEqual([berlinLocation]);
    await expect(resolver.resolve([berlinLocation])).resolves.toEqual([berlinLocation]);
    expect(loadIndex).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('coordinates only'));
  });

  test('falls back to coordinates when loading fails', async () => {
    const warn = vi.fn();
    const resolver = createAttackLocationResolver({
      dumpDirectory: '/geonames',
      loadIndex: async () => { throw new Error('load failed'); },
      dataAvailable: () => true,
      warn,
    });

    await expect(resolver.resolve([berlinLocation])).resolves.toEqual([berlinLocation]);
    expect(warn).toHaveBeenCalledWith('GeoNames attack-location lookup failed: load failed');
  });
});

test('bounds a stalled load and uses it once it finishes', async () => {
  vi.useFakeTimers();
  const { findNearby } = createLoader([createPlace({ region: undefined })]);
  let finishLoad!: (index: GeoNamesIndex) => void;
  const loadIndex = vi.fn(() => new Promise<GeoNamesIndex>((resolve) => { finishLoad = resolve; }));
  const warn = vi.fn();
  const resolver = createAttackLocationResolver({ dumpDirectory: '/geonames', loadIndex, dataAvailable: () => true, timeoutMs: 1000, warn });
  try {
    const stalled = resolver.resolve([berlinLocation]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await stalled).toEqual([berlinLocation]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('1000ms timeout'));
    // Further requests fail promptly without starting a second load.
    expect(await resolver.resolve([berlinLocation])).toEqual([berlinLocation]);
    finishLoad({ findNearby });
    await vi.advanceTimersByTimeAsync(0);
    expect(await resolver.resolve([berlinLocation])).toEqual([{ ...berlinLocation, city: 'Berlin', region: undefined, countryCode: 'DE' }]);
    expect(loadIndex).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
