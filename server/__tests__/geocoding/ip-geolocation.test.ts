import { describe, expect, test, vi } from 'vitest';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import {
  createDisabledIpGeolocator,
  createIpGeolocator,
  isLocalIpValue,
  parseIpValue,
  type IpDatabaseReader,
} from '../../ip-geolocation';
import { MmdbFileChangedError } from '../../mmdb-file-reader';

function withDatabaseFiles(files: string[], run: (directory: string) => void): void {
  const directory = mkdtempSync(path.join(tmpdir(), 'ipgeo-'));
  try {
    for (const file of files) writeFileSync(path.join(directory, file), '');
    run(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function fakeReader(type: string, records: Record<string, unknown>): IpDatabaseReader<any> {
  return {
    get: vi.fn((address: string) => (records[address] ?? null) as any),
    metadata: { databaseType: type, buildEpoch: new Date('2026-12-01T00:00:00.000Z') },
  };
}

const cityRecord = {
  country: { iso_code: 'de' },
  city: { names: { en: 'Berlin' } },
  subdivisions: [{ names: { en: 'State of Berlin' } }],
  location: { latitude: 52.52, longitude: 13.405 },
};

describe('IP values', () => {
  test('parses addresses and resolves ranges to their network address', () => {
    expect(parseIpValue('8.8.8.8')).toEqual({ address: '8.8.8.8', family: 'ipv4', prefix: 32, range: false });
    expect(parseIpValue(' 1.2.3.77/24 ')).toEqual({ address: '1.2.3.0', family: 'ipv4', prefix: 24, range: true });
    expect(parseIpValue('2001:db8:1:2::5/48')).toEqual({ address: '2001:db8:1:0:0:0:0:0', family: 'ipv6', prefix: 48, range: true });
    expect(parseIpValue('::ffff:8.8.4.4')).toEqual({ address: '8.8.4.4', family: 'ipv4', prefix: 32, range: false });
    for (const invalid of ['', 'example.com', '1.2.3.4/33', '1.2.3.4/x', '1.2.3.4/8/1', null, undefined]) {
      expect(parseIpValue(invalid)).toBeNull();
    }
  });

  test('recognizes local addresses and ranges that lie entirely in local space', () => {
    for (const local of ['10.1.2.3', '192.168.0.0/16', '172.16.5.4', '127.0.0.1', '169.254.1.1', '100.64.0.1', 'fd00::1', 'fe80::1', '::1']) {
      expect(isLocalIpValue(local)).toBe(true);
    }
    for (const remote of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '10.0.0.0/7', '2001:db8::1', 'not-an-ip']) {
      expect(isLocalIpValue(remote)).toBe(false);
    }
  });
});

describe('IP geolocator', () => {
  test('combines city and ASN data, skips local addresses and caches lookups', () => {
    withDatabaseFiles(['dbip-city-lite.mmdb', 'dbip-asn-lite.mmdb'], (directory) => {
      const city = fakeReader('DBIP-City-Lite', { '1.2.3.4': cityRecord, '1.2.3.0': cityRecord });
      const asn = fakeReader('DBIP-ASN-Lite', { '1.2.3.4': { autonomous_system_number: 64500, autonomous_system_organization: 'Example AS' } });
      const openDatabase = vi.fn((file: string) => (file.includes('city') ? city : asn));
      const geolocator = createIpGeolocator({ directory, openDatabase });

      expect(openDatabase).not.toHaveBeenCalled();
      expect(geolocator.lookup('1.2.3.4')).toEqual({
        countryCode: 'DE', latitude: 52.52, longitude: 13.405, city: 'Berlin', region: 'State of Berlin',
        asName: 'Example AS', asNumber: '64500',
      });
      expect(geolocator.lookup('1.2.3.4')).toEqual(expect.objectContaining({ countryCode: 'DE' }));
      expect(city.get).toHaveBeenCalledTimes(1);
      expect(geolocator.lookup('1.2.3.99/24')).toEqual(expect.objectContaining({ city: 'Berlin' }));
      expect(geolocator.lookup('192.168.1.1')).toBeNull();
      expect(geolocator.lookup('9.9.9.9')).toBeNull();
      expect(geolocator.status()).toEqual({
        available: true,
        attributions: ['db-ip'],
        databases: [
          { type: 'DBIP-City-Lite', file: 'dbip-city-lite.mmdb', buildDate: '2026-12-01T00:00:00.000Z' },
          { type: 'DBIP-ASN-Lite', file: 'dbip-asn-lite.mmdb', buildDate: '2026-12-01T00:00:00.000Z' },
        ],
      });
      expect(geolocator.version()).toBe('DBIP-City-Lite@2026-12-01T00:00:00.000Z+DBIP-ASN-Lite@2026-12-01T00:00:00.000Z');
    });
  });

  test('prefers GeoLite2 databases and needs no attribution for them', () => {
    withDatabaseFiles(['dbip-city-lite.mmdb', 'GeoLite2-City.mmdb'], (directory) => {
      const openDatabase = vi.fn(() => fakeReader('GeoLite2-City', {}));
      const geolocator = createIpGeolocator({ directory, openDatabase });
      expect(geolocator.status()).toMatchObject({ available: true, databases: [{ file: 'GeoLite2-City.mmdb' }] });
      expect(geolocator.status()).not.toHaveProperty('attributions');
      expect(openDatabase).toHaveBeenCalledWith(path.join(directory, 'GeoLite2-City.mmdb'));
    });
  });

  test('reads IP2Location LITE databases ahead of the bundled DB-IP files and credits them', () => {
    withDatabaseFiles(['dbip-city-lite.mmdb', 'dbip-asn-lite.mmdb', 'IP2LOCATION-LITE-DB11.MMDB', 'IP2LOCATION-LITE-ASN.MMDB'], (directory) => {
      const openDatabase = vi.fn((file: string) => (file.includes('ASN')
        ? fakeReader('GeoLite2-ASN', { '8.8.8.8': { autonomous_system_number: 15169, autonomous_system_organization: 'Google LLC' } })
        : fakeReader('GeoLite2-City', { '8.8.8.8': { ...cityRecord, country: { iso_code: 'US' }, city: { names: { en: 'Mountain View' } } } })));
      const geolocator = createIpGeolocator({ directory, openDatabase });
      expect(geolocator.lookup('8.8.8.8')).toEqual(expect.objectContaining({ countryCode: 'US', city: 'Mountain View', asNumber: '15169' }));
      expect(geolocator.status()).toMatchObject({
        available: true,
        attributions: ['ip2location'],
        databases: [{ file: 'IP2LOCATION-LITE-DB11.MMDB' }, { file: 'IP2LOCATION-LITE-ASN.MMDB' }],
      });
    });
  });

  test('keeps GeoLite2 ahead of IP2Location LITE and credits both providers when they are mixed', () => {
    withDatabaseFiles(['GeoLite2-City.mmdb', 'IP2LOCATION-LITE-DB11.MMDB', 'IP2LOCATION-LITE-ASN.MMDB'], (directory) => {
      const openDatabase = vi.fn((file: string) => fakeReader(file.includes('ASN') ? 'GeoLite2-ASN' : 'GeoLite2-City', {}));
      const geolocator = createIpGeolocator({ directory, openDatabase });
      expect(geolocator.status()).toMatchObject({
        attributions: ['ip2location'],
        databases: [{ file: 'GeoLite2-City.mmdb' }, { file: 'IP2LOCATION-LITE-ASN.MMDB' }],
      });
    });
    withDatabaseFiles(['dbip-city-lite.mmdb', 'IP2LOCATION-LITE-ASN.MMDB'], (directory) => {
      const openDatabase = vi.fn((file: string) => fakeReader(file.includes('ASN') ? 'GeoLite2-ASN' : 'DBIP-City-Lite', {}));
      const geolocator = createIpGeolocator({ directory, openDatabase });
      expect(geolocator.status()).toMatchObject({
        attributions: ['db-ip', 'ip2location'],
        databases: [{ file: 'dbip-city-lite.mmdb' }, { file: 'IP2LOCATION-LITE-ASN.MMDB' }],
      });
    });
  });

  test('treats the "-" placeholder of IP2Location as an unknown value', () => {
    withDatabaseFiles(['IP2LOCATION-LITE-DB11.MMDB', 'IP2LOCATION-LITE-ASN.MMDB'], (directory) => {
      const unknown = { names: { en: '-' } };
      const geolocator = createIpGeolocator({
        directory,
        openDatabase: (file) => (file.includes('ASN')
          ? fakeReader('GeoLite2-ASN', { '1.2.3.4': { autonomous_system_number: 0, autonomous_system_organization: '-' } })
          : fakeReader('GeoLite2-City', {
            '1.2.3.4': { country: { iso_code: '-' }, city: unknown, subdivisions: [unknown], location: { latitude: 0, longitude: 0 } },
            '5.6.7.8': { ...cityRecord, city: unknown, subdivisions: [unknown] },
          })),
      });
      expect(geolocator.lookup('1.2.3.4')).toBeNull();
      expect(geolocator.lookup('5.6.7.8')).toEqual({ countryCode: 'DE', latitude: 52.52, longitude: 13.405 });
    });
  });

  test('ignores unknown coordinates and invalid country codes', () => {
    withDatabaseFiles(['dbip-city-lite.mmdb'], (directory) => {
      const geolocator = createIpGeolocator({
        directory,
        openDatabase: () => fakeReader('DBIP-City-Lite', {
          '1.1.1.1': { country: { iso_code: 'EU' }, registered_country: { iso_code: 'XX1' }, location: { latitude: 0, longitude: 0 } },
        }),
      });
      expect(geolocator.lookup('1.1.1.1')).toEqual({ countryCode: 'EU' });
    });
  });

  test('warns once and stays empty without databases', () => {
    withDatabaseFiles([], (directory) => {
      const warn = vi.fn();
      const geolocator = createIpGeolocator({ directory, warn });
      expect(geolocator.lookup('8.8.8.8')).toBeNull();
      expect(geolocator.lookup('8.8.4.4')).toBeNull();
      expect(geolocator.status()).toEqual({ available: false, databases: [] });
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  test('reports a database that cannot be read', () => {
    withDatabaseFiles(['dbip-city-lite.mmdb'], (directory) => {
      const warn = vi.fn();
      const geolocator = createIpGeolocator({
        directory,
        warn,
        openDatabase: () => { throw new Error('bad file'); },
      });
      expect(geolocator.lookup('8.8.8.8')).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('bad file'));
    });
  });

  test('recovers from a failed idle reload through status without retrying every lookup', () => {
    vi.useFakeTimers();
    try {
      withDatabaseFiles(['dbip-city-lite.mmdb'], (directory) => {
        const reader = fakeReader('DBIP-City-Lite', { '1.2.3.4': cityRecord });
        const openDatabase = vi.fn(() => reader);
        const locator = createIpGeolocator({ directory, openDatabase, idleTimeoutMs: 100, warn: vi.fn() });
        expect(locator.lookup('1.2.3.4')?.countryCode).toBe('DE');
        vi.advanceTimersByTime(100);
        openDatabase.mockImplementationOnce(() => { throw new Error('temporarily unavailable'); });
        expect(locator.lookup('1.2.3.4')).toBeNull();
        expect(locator.status().available).toBe(false);
        expect(locator.version()).toBe('none');
        vi.advanceTimersByTime(59_999);
        expect(locator.lookup('1.2.3.4')).toBeNull();
        expect(openDatabase).toHaveBeenCalledTimes(2);

        vi.advanceTimersByTime(1);
        expect(locator.status().available).toBe(true);
        expect(locator.version()).toContain('DBIP-City-Lite');
        expect(locator.lookup('1.2.3.4')?.countryCode).toBe('DE');
        expect(openDatabase).toHaveBeenCalledTimes(3);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('retries only the failed reader and invalidates cached partial results', () => {
    vi.useFakeTimers();
    try {
      withDatabaseFiles(['dbip-city-lite.mmdb', 'dbip-asn-lite.mmdb'], (directory) => {
        const city = fakeReader('DBIP-City-Lite', { '1.2.3.4': cityRecord });
        const asn = fakeReader('DBIP-ASN-Lite', { '1.2.3.4': { autonomous_system_number: 64500 } });
        const openDatabase = vi.fn((file: string) => file.includes('city') ? city : asn);
        openDatabase.mockImplementationOnce(() => { throw new Error('temporarily unavailable'); });
        const locator = createIpGeolocator({ directory, openDatabase, warn: vi.fn() });
        expect(locator.lookup('1.2.3.4')).toEqual({ asNumber: '64500' });
        vi.advanceTimersByTime(60_000);
        expect(locator.lookup('1.2.3.4')).toMatchObject({ countryCode: 'DE', asNumber: '64500' });
        expect(locator.status().databases).toHaveLength(2);
        expect(openDatabase).toHaveBeenCalledTimes(3);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('prepare reloads idle readers once for concurrent callers, so lookups do not open files', async () => {
    vi.useFakeTimers();
    try {
      const directory = mkdtempSync(path.join(tmpdir(), 'ipgeo-'));
      try {
        writeFileSync(path.join(directory, 'dbip-city-lite.mmdb'), '');
        const reader = fakeReader('DBIP-City-Lite', { '1.2.3.4': cityRecord });
        const openDatabase = vi.fn(() => reader);
        const locator = createIpGeolocator({ directory, openDatabase, idleTimeoutMs: 100 });
        expect(locator.lookup('1.2.3.4')?.countryCode).toBe('DE');
        // Already loaded: nothing to read.
        await locator.prepare!();
        expect(openDatabase).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(100);
        // Metadata survives the idle unload, so a metadata-only prepare reads nothing.
        await locator.prepare!({ metadataOnly: true });
        expect(openDatabase).toHaveBeenCalledTimes(1);
        await Promise.all([locator.prepare!(), locator.prepare!()]);
        expect(openDatabase).toHaveBeenCalledTimes(2);
        expect(locator.lookup('8.8.8.8')).toBeNull();
        expect(locator.lookup('1.2.3.4')?.countryCode).toBe('DE');
        expect(openDatabase).toHaveBeenCalledTimes(2);
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  test('an unreadable database is reported without loading files', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'ipgeo-'));
    const readFileSync = vi.spyOn(fs, 'readFileSync');
    const readFile = vi.spyOn(fs.promises, 'readFile');
    try {
      writeFileSync(path.join(directory, 'dbip-city-lite.mmdb'), 'not an mmdb file');
      const warn = vi.fn();
      const locator = createIpGeolocator({ directory, warn });
      // At startup even metadata needs the files.
      await locator.prepare!({ metadataOnly: true });
      expect(readFile).not.toHaveBeenCalled();
      expect(readFileSync).not.toHaveBeenCalledWith(path.join(directory, 'dbip-city-lite.mmdb'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be read'));
      expect(locator.status().available).toBe(false);
    } finally {
      readFileSync.mockRestore();
      readFile.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('prepare warms both databases once until they are closed', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'ipgeo-'));
    try {
      for (const file of ['dbip-city-lite.mmdb', 'dbip-asn-lite.mmdb']) writeFileSync(path.join(directory, file), '');
      const warm = vi.fn(async () => { throw new Error('disk error'); });
      const close = vi.fn();
      const locator = createIpGeolocator({
        directory,
        openDatabase: () => ({ ...fakeReader('DBIP-City-Lite', { '1.2.3.4': cityRecord }), warm, close }),
        idleTimeoutMs: 20,
      });
      await locator.prepare!({ metadataOnly: true });
      expect(warm).not.toHaveBeenCalled();
      // Reading ahead is only an optimization, so its failure does not matter.
      await locator.prepare!();
      await locator.prepare!();
      expect(warm).toHaveBeenCalledTimes(2);
      expect(locator.lookup('1.2.3.4')?.countryCode).toBe('DE');
      await expect.poll(() => close.mock.calls.length).toBe(2);
      await locator.prepare!();
      expect(warm).toHaveBeenCalledTimes(4);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('reopens a database that was rewritten in place', () => {
    withDatabaseFiles(['dbip-city-lite.mmdb'], (directory) => {
      const stale = { ...fakeReader('DBIP-City-Lite', {}), close: vi.fn() };
      stale.get = vi.fn(() => { throw new MmdbFileChangedError('dbip-city-lite.mmdb'); });
      const openDatabase = vi.fn()
        .mockReturnValueOnce(stale)
        .mockReturnValue(fakeReader('DBIP-City-Lite', { '1.2.3.4': cityRecord }));
      const locator = createIpGeolocator({ directory, openDatabase });
      expect(locator.lookup('1.2.3.4')?.countryCode).toBe('DE');
      expect(openDatabase).toHaveBeenCalledTimes(2);
      expect(stale.close).toHaveBeenCalledTimes(1);
    });
    withDatabaseFiles(['dbip-city-lite.mmdb'], (directory) => {
      const openDatabase = vi.fn(() => ({
        ...fakeReader('DBIP-City-Lite', {}),
        get: () => { throw new MmdbFileChangedError('dbip-city-lite.mmdb'); },
      }));
      // Gives up after one retry instead of reopening forever.
      expect(createIpGeolocator({ directory, openDatabase }).lookup('1.2.3.4')).toBeNull();
      expect(openDatabase).toHaveBeenCalledTimes(2);
    });
  });

  test('can be turned off', () => {
    expect(createIpGeolocator({ directory: null }).status().available).toBe(false);
    const disabled = createDisabledIpGeolocator();
    expect(disabled.lookup('8.8.8.8')).toBeNull();
    expect(disabled.version()).toBe('disabled');
  });

  test('cache hits keep the reader alive until a full idle interval has passed', () => {
    vi.useFakeTimers();
    try {
      withDatabaseFiles(['dbip-city-lite.mmdb'], (directory) => {
        const reader = fakeReader('DBIP-City-Lite', { '1.2.3.4': cityRecord });
        const openDatabase = vi.fn(() => reader);
        const locator = createIpGeolocator({ directory, openDatabase, idleTimeoutMs: 100 });
        for (let i = 0; i < 5; i += 1) {
          expect(locator.lookup('1.2.3.4')?.countryCode).toBe('DE');
          vi.advanceTimersByTime(75);
        }
        expect(openDatabase).toHaveBeenCalledTimes(1);
        expect(reader.get).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(25);
        expect(locator.lookup('1.2.3.4')?.countryCode).toBe('DE');
        expect(openDatabase).toHaveBeenCalledTimes(2);
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('keeps metadata while idle and updates it when a different database is loaded', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'ipgeo-'));
    vi.useFakeTimers();
    try {
      writeFileSync(path.join(directory, 'dbip-city-lite.mmdb'), '');
      const openDatabase = vi.fn((file: string) => file.endsWith('GeoLite2-City.mmdb')
        ? fakeReader('GeoLite2-City', { '1.2.3.4': { country: { iso_code: 'US' } } })
        : fakeReader('DBIP-City-Lite', { '1.2.3.4': cityRecord }));
      const geolocator = createIpGeolocator({ directory, openDatabase, idleTimeoutMs: 20 });

      expect(geolocator.lookup('1.2.3.4')).toEqual(expect.objectContaining({ countryCode: 'DE' }));
      expect(openDatabase).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(20);
      writeFileSync(path.join(directory, 'GeoLite2-City.mmdb'), '');

      // Metadata stays cached after the MMDB reader is unloaded.
      expect(geolocator.status()).toMatchObject({ available: true, attributions: ['db-ip'] });
      expect(geolocator.version()).toContain('DBIP-City-Lite');
      expect(openDatabase).toHaveBeenCalledTimes(1);

      // A new lookup reloads the database on demand.
      expect(geolocator.lookup('1.2.3.4')?.countryCode).toBe('US');
      expect(geolocator.version()).toBe('GeoLite2-City@2026-12-01T00:00:00.000Z');
      expect(geolocator.status().databases[0].file).toBe('GeoLite2-City.mmdb');
      expect(geolocator.status()).not.toHaveProperty('attributions');
      expect(openDatabase).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
