import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { compactGeoNamesSnapshots } from '../../../scripts/geonames-snapshot.mjs';
import { loadGeoNamesIndex, type GeoNamesIndex } from '../../geonames-index';

function city(name: string, latitude: number, longitude: number, admin1Code = '01'): string {
  return ['1', name, name, 'alternate,names', String(latitude), String(longitude), 'P', 'PPL', 'XX', '', admin1Code].join('\t');
}

describe('GeoNames index', () => {
  let dumpDirectory: string;
  let index: GeoNamesIndex;
  const names = (latitude: number, longitude: number, limit = 10) =>
    index.findNearby(latitude, longitude, 100, limit).map((place) => place.name);

  beforeAll(async () => {
    dumpDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'crowdsec-geonames-index-'));
    fs.mkdirSync(path.join(dumpDirectory, 'cities5000'));
    fs.mkdirSync(path.join(dumpDirectory, 'admin1_codes'));
    fs.writeFileSync(path.join(dumpDirectory, 'admin1_codes', 'admin1CodesASCII.txt'), 'XX.01\tSome Region\tSome Region\t2\n');
    fs.writeFileSync(path.join(dumpDirectory, 'cities5000', 'cities5000.txt'), [
      city('Far', 10.8, 20),
      city('Near', 9.99, 19.99, '99'),
      city('Outside', 11, 20),
      city('West of the antimeridian', 0, 179.8),
      city('East of the antimeridian', 0, -179.9),
      city('Across the pole', 89.8, 170),
      city('First twin', -30, -30),
      city('Second twin', -30, -30),
    ].join('\r\n'));
    index = await loadGeoNamesIndex(dumpDirectory);
  });

  afterAll(() => fs.rmSync(dumpDirectory, { recursive: true, force: true }));

  test('returns places within the distance limit, nearest first, across grid cells', () => {
    expect(names(10, 20)).toEqual(['Near', 'Far']);
    expect(names(10, 20, 1)).toEqual(['Near']);
    expect(names(-40, -40)).toEqual([]);
  });

  test('keeps places at the same distance in file order', () => {
    expect(names(-30.1, -30.1)).toEqual(['First twin', 'Second twin']);
    expect(names(-30.1, -30.1, 1)).toEqual(['First twin']);
  });

  test('labels a place with its admin region when the code is known', () => {
    const [near, far] = index.findNearby(10, 20, 100, 10);
    expect(near.region).toBeUndefined();
    expect(far).toMatchObject({ region: 'Some Region', countryCode: 'XX', featureCode: 'PPL' });
  });

  test('searches across the antimeridian and the poles', () => {
    expect(names(0, 179.95)).toEqual(['East of the antimeridian', 'West of the antimeridian']);
    expect(names(0, -180)).toEqual(['East of the antimeridian', 'West of the antimeridian']);
    expect(names(89.8, -10)).toEqual(['Across the pole']);
  });

  test('reads a compacted snapshot like the original', async () => {
    const compacted = fs.mkdtempSync(path.join(os.tmpdir(), 'crowdsec-geonames-compact-'));
    try {
      fs.cpSync(dumpDirectory, compacted, { recursive: true });
      const cities = path.join(compacted, 'cities5000', 'cities5000.txt');
      fs.appendFileSync(cities, `\r\n${city('Köln', 50.9, 6.9)}\t\t\t\t1000000\t\t\tEurope/Berlin\t2026-01-01`);
      const original = await loadGeoNamesIndex(compacted);

      // Running it again must not change the files any further.
      for (let run = 0; run < 2; run += 1) {
        compactGeoNamesSnapshots(compacted);
        const content = fs.readFileSync(cities, 'utf8');
        expect(content).not.toContain('alternate');
        expect(content).not.toContain('Europe/Berlin');
        expect(fs.readFileSync(path.join(compacted, 'admin1_codes', 'admin1CodesASCII.txt'), 'utf8')).toBe('XX.01\tSome Region\n');
        const reduced = await loadGeoNamesIndex(compacted);
        for (const [latitude, longitude] of [[10, 20], [-30, -30], [0, 180], [89.8, 170], [50.9, 6.9]]) {
          const places = reduced.findNearby(latitude, longitude, 100, 10);
          expect(places).not.toHaveLength(0);
          expect(places).toEqual(original.findNearby(latitude, longitude, 100, 10));
        }
      }
    } finally {
      fs.rmSync(compacted, { recursive: true, force: true });
    }
  });

  test('rejects a missing or empty snapshot', async () => {
    await expect(loadGeoNamesIndex(path.join(dumpDirectory, 'missing'))).rejects.toThrow('ENOENT');
    fs.writeFileSync(path.join(dumpDirectory, 'cities5000', 'cities5000.txt'), '');
    await expect(loadGeoNamesIndex(dumpDirectory)).rejects.toThrow('no places');
  });
});
