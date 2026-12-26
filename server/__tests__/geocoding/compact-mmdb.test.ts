import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Reader } from 'mmdb-lib';
import { assertSameLookups, compactMmdb } from '../../../scripts/compact-mmdb.mjs';
import { createIpGeolocator } from '../../ip-geolocation';
import { buildDatabase, encode, ipv4Bits, type Entry } from './mmdb-fixture';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'compact-mmdb-'));
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

function cityRecord(city: string, extra: object = {}): object {
  return {
    city: { geoname_id: 1, names: { en: city, de: `${city} (de)` } },
    continent: { code: 'EU', names: { en: 'Europe' } },
    country: { iso_code: 'DE', is_in_european_union: true, names: { en: 'Germany' } },
    // Whole numbers, negative ones and fractions all have to survive.
    location: { latitude: -52.5, longitude: 13, time_zone: 'Europe/Berlin' },
    subdivisions: [{ iso_code: 'BE', names: { en: 'State of Berlin', de: 'Berlin' } }, { names: { en: 'Second level' } }],
    ...extra,
  };
}

function lookupAll(city: Buffer, asn: Buffer, addresses: string[]) {
  writeFileSync(path.join(directory, 'dbip-city-lite.mmdb'), city);
  writeFileSync(path.join(directory, 'dbip-asn-lite.mmdb'), asn);
  const geolocator = createIpGeolocator({ directory, idleTimeoutMs: 0 });
  return { results: addresses.map((address) => geolocator.lookup(address)), version: geolocator.version() };
}

describe('MMDB compaction', () => {
  test.each([[24, 4], [28, 6], [32, 6]])('keeps every lookup result of a %i-bit IPv%i database', (recordSize, ipVersion) => {
    const bits = (address: string, prefix: number) => ipv4Bits(address, prefix, ipVersion);
    const long = 'x'.repeat(400);
    const cities: Entry[] = [
      { bits: bits('1.2.2.0', 24), data: encode(cityRecord('Berlin')) },
      { bits: bits('1.2.3.0', 24), data: encode(cityRecord('Berlin', { continent: { code: 'XX' } })) },
      { bits: bits('9.9.9.9', 32), data: encode(cityRecord('Köln')) },
      { bits: bits('20.0.0.0', 8), data: encode({ registered_country: { iso_code: 'US' }, city: { names: { de: 'Nur Deutsch' } } }) },
      { bits: bits('30.0.0.0', 8), data: encode({ continent: { code: 'EU' } }) },
      { bits: bits('40.0.0.0', 8), data: encode({ city: { names: { en: long } } }) },
      { bits: bits('50.0.0.0', 8), data: encode({ city: { names: { en: 'a'.repeat(70_000) } } }) },
      // Enough distinct names to need pointers of every size up to 3 bytes.
      ...Array.from({ length: 200 }, (_, index) => ({
        bits: bits(`60.0.${index}.0`, 24),
        data: encode(cityRecord(`${long.repeat(8)}${index % 150}`, { country: { iso_code: index % 2 ? 'FR' : 'DE' } })),
      })),
    ];
    const networks: Entry[] = [
      { bits: bits('1.2.3.0', 24), data: encode({ autonomous_system_number: 3320, autonomous_system_organization: 'Deutsche Telekom AG' }) },
      { bits: bits('9.0.0.0', 8), data: encode({ autonomous_system_number: 4_200_000_000 }) },
    ];
    const addresses = [
      '1.2.1.255', '1.2.2.0', '1.2.3.4', '1.2.4.0', '9.9.9.8', '9.9.9.9', '20.1.1.1', '30.1.1.1', '40.1.1.1', '50.1.1.1',
      ...Array.from({ length: 201 }, (_, index) => `60.0.${index}.7`),
      ...(ipVersion === 6 ? ['2001:4860::1'] : []),
    ];
    if (ipVersion === 6) cities.push({ bits: `001${'0'.repeat(9)}`, data: encode(cityRecord('IPv6')) });

    const city = buildDatabase(cities, recordSize, ipVersion, undefined, { database_type: 'DBIP-City-Lite' });
    const asn = buildDatabase(networks, recordSize, ipVersion, undefined, { database_type: 'DBIP-ASN-Lite' });
    const before = lookupAll(city, asn, addresses);
    const [smallCity, smallAsn] = [compactMmdb(city), compactMmdb(asn)];
    const after = lookupAll(smallCity, smallAsn, addresses);

    expect(before.results[2]).toEqual({
      countryCode: 'DE', latitude: -52.5, longitude: 13, city: 'Berlin', region: 'State of Berlin',
      asName: 'Deutsche Telekom AG', asNumber: '3320',
    });
    expect(after).toEqual(before);
    expect(smallCity.length).toBeLessThan(city.length);
    expect(() => assertSameLookups(city, smallCity)).not.toThrow();
    expect(() => assertSameLookups(asn, smallAsn)).not.toThrow();
    // Other readers of the format understand it too, and compacting it again changes nothing.
    expect(new Reader<any>(smallCity).get('9.9.9.9')).toEqual({
      country: { iso_code: 'DE' }, location: { latitude: -52.5, longitude: 13 },
      city: { names: { en: 'Köln' } }, subdivisions: [{ names: { en: 'State of Berlin' } }],
    });
    expect(compactMmdb(smallCity).equals(smallCity)).toBe(true);
  });

  test('merges networks that no longer differ and stores equal parts of the tree once', () => {
    const berlin = cityRecord('Berlin');
    const networks = (entries: Array<[string, number, object]>) => new Reader<any>(compactMmdb(buildDatabase(
      entries.map(([address, prefix, record]) => ({ bits: ipv4Bits(address, prefix, 4), data: encode(record) })), 24, 4,
    )));

    const merged = networks([['1.0.0.0', 9, berlin], ['1.128.0.0', 9, { ...berlin, continent: { code: 'XX' } }]]);
    expect(merged.getWithPrefixLength('1.2.3.4')[1]).toBe(8);

    const one = networks([['1.1.1.0', 24, berlin]]);
    const two = networks([['1.1.1.0', 24, berlin], ['129.1.1.0', 24, berlin]]);
    expect(two.metadata.nodeCount).toBe(one.metadata.nodeCount);
    expect(two.get('129.1.1.1')).toEqual(one.get('1.1.1.1'));
  });

  test('reports any lookup that the compacted database would answer differently', () => {
    const database = (entries: Array<[string, number, object]>, ipVersion = 4, metadata = {}) => buildDatabase(
      entries.map(([address, prefix, record]) => ({ bits: ipv4Bits(address, prefix, ipVersion), data: encode(record) })), 24, ipVersion, undefined, metadata,
    );
    const berlin = cityRecord('Berlin');
    const source = database([['1.2.3.0', 24, berlin], ['9.0.0.0', 8, berlin]]);
    const compare = (entries: Array<[string, number, object]>, metadata = {}) => (
      () => assertSameLookups(source, compactMmdb(database(entries, 4, metadata)))
    );

    expect(compare([['1.2.3.0', 24, berlin], ['9.0.0.0', 8, berlin]])).not.toThrow();
    for (const changed of [
      cityRecord('Hamburg'),
      { ...berlin, country: { iso_code: 'FR' } },
      { ...berlin, location: { latitude: -52.5, longitude: 13.1 } },
      { ...berlin, location: {} },
      { ...berlin, subdivisions: [] },
      { ...berlin, autonomous_system_number: 1 },
      { ...berlin, autonomous_system_organization: 'AS' },
    ]) {
      expect(compare([['1.2.3.0', 24, changed], ['9.0.0.0', 8, berlin]])).toThrow('differs for 1.2.3.0/24');
    }
    expect(compare([['1.2.3.0', 24, berlin]])).toThrow('differs for 9.0.0.0/8: no data instead of');
    expect(compare([['1.2.3.0', 24, berlin], ['8.0.0.0', 7, berlin]])).toThrow('differs for 8.0.0.0/8');
    expect(compare([['1.2.3.0', 24, berlin], ['9.0.0.0', 9, berlin]])).toThrow('several networks');
    expect(compare([['1.2.3.0', 24, berlin], ['9.0.0.0', 8, berlin]], { build_epoch: 1 })).toThrow('another buildEpoch');
    expect(() => assertSameLookups(
      database([['1.2.3.0', 24, berlin]], 6), compactMmdb(database([['1.2.3.0', 24, cityRecord('Hamburg')]], 6)),
    )).toThrow('differs for 0:0:0:0:0:0:102:300/120');
  });

  test('handles databases without useful data or with the same data everywhere', () => {
    const everywhere = (record: object) => new Reader<any>(compactMmdb(buildDatabase(
      [{ bits: '0', data: encode(record) }, { bits: '1', data: encode(record) }], 24, 4,
    )));
    expect(everywhere({ continent: { code: 'EU' } }).get('1.2.3.4')).toBeNull();
    expect(everywhere({ country: { iso_code: 'DE' } }).get('200.2.3.4')).toEqual({ country: { iso_code: 'DE' } });
    expect(() => compactMmdb(Buffer.from('not a database'))).toThrow();
  });
});
