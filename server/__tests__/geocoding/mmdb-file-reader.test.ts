import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Reader } from 'mmdb-lib';
import { MmdbFileChangedError, MmdbFileReader } from '../../mmdb-file-reader';
import { buildDatabase, control, encode, ipv4Bits, pointer, Raw, type Entry } from './mmdb-fixture';

let directory: string;
let file: string;

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'mmdb-reader-'));
  file = path.join(directory, 'test.mmdb');
});

afterEach(() => rmSync(directory, { recursive: true, force: true }));

describe('MMDB file reader', () => {
  test.each([[24, 4], [28, 4], [32, 4], [24, 6], [28, 6], [32, 6]])(
    'reads %i-bit records of an IPv%i tree like mmdb-lib',
    (recordSize, ipVersion) => {
      const shared = encode({ en: 'Köln', de: 'x'.repeat(40) });
      const padding = Buffer.alloc(3_000);
      const prefixData = Buffer.concat([shared, padding, shared]);
      const double = Buffer.alloc(9, 0x68);
      double.writeDoubleBE(-13.405, 1);
      const float = Buffer.from([0x04, 0x08, 0x41, 0x48, 0, 0]);
      const values = [
        { country: { iso_code: 'DE' }, location: { latitude: 52.52, longitude: new Raw(double) }, names: pointer(0, 1) },
        {
          names: pointer(shared.length + padding.length, 2), far: pointer(shared.length + padding.length, 4),
          list: [1, 'two', true, false, []], empty: '', zero: 0, float: new Raw(float),
          int32: new Raw(Buffer.from([0x04, 0x01, 0xff, 0xff, 0xff, 0xfe])),
          uint16: new Raw(Buffer.from([0xa2, 0x01, 0x02])),
          last: 'after every other type',
        },
        { long: 'a'.repeat(300), longer: 'b'.repeat(70_000), many: Array.from({ length: 40 }, (_, index) => index) },
      ];
      const entries: Entry[] = [
        { bits: ipv4Bits('1.2.3.0', 24, ipVersion), data: encode(values[0]) },
        { bits: ipv4Bits('9.9.9.9', 32, ipVersion), data: encode(values[1]) },
        { bits: ipv4Bits('200.0.0.0', 8, ipVersion), data: encode(values[2]) },
      ];
      if (ipVersion === 6) entries.push({ bits: `0010${'0'.repeat(43)}1`, data: encode({ country: 'v6' }) });
      const bytes = buildDatabase(entries, recordSize, ipVersion, prefixData);
      writeFileSync(file, bytes);
      const reader = new MmdbFileReader<any>(file);
      const expected = new Reader<any>(bytes);
      const addresses = ['1.2.3.4', '1.2.3.255', '1.2.4.0', '9.9.9.9', '9.9.9.8', '200.1.2.3', '255.255.255.255', '0.0.0.0'];
      if (ipVersion === 6) addresses.push('2000:0:1::', '2000:0:1:2:3:4:5:6', '2000:0:2::1', '::1.2.3.4', '::', 'ffff::');
      for (const address of addresses) {
        expect(reader.get(address), address).toEqual(expected.get(address));
      }
      expect(reader.get('1.2.3.4')).toMatchObject({ country: { iso_code: 'DE' }, names: { en: 'Köln' } });
      expect(reader.get('9.9.9.9')).toMatchObject({ last: 'after every other type', int32: -2, uint16: 258, float: 12.5 });
      expect(reader.metadata).toEqual({ databaseType: 'Test-City', buildEpoch: new Date('2025-12-01T00:00:00.000Z') });
      if (ipVersion === 4) expect(reader.get('2000::1')).toBeNull();
      reader.close();
    },
  );

  test('reads other value types without losing its place', () => {
    const data = encode({
      bytes: new Raw(Buffer.from([0x83, 1, 2, 3])),
      uint64: new Raw(Buffer.from([0x02, 0x02, 0x01, 0x00])),
      uint128: new Raw(Buffer.concat([Buffer.from([0x10, 0x03]), Buffer.alloc(16, 0xff)])),
      ['__proto__' as string]: 'ignored',
      end: 'end',
    });
    writeFileSync(file, buildDatabase([{ bits: ipv4Bits('1.0.0.0', 8, 4), data }], 24, 4));
    const reader = new MmdbFileReader<any>(file);
    const record = reader.get('1.1.1.1');
    expect(record).toMatchObject({ uint64: 256n, uint128: (1n << 128n) - 1n, end: 'end' });
    expect([...record.bytes]).toEqual([1, 2, 3]);
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    reader.close();
  });

  test('stays correct when a file is larger than the block cache', async () => {
    const entries = Array.from({ length: 1_800 }, (_, index) => ({
      bits: ipv4Bits(`10.${index >> 8}.${index & 255}.0`, 24, 4),
      data: encode({ index, text: String(index % 10).repeat(4_000) }),
    }));
    const bytes = buildDatabase(entries, 28, 4);
    expect(bytes.length).toBeGreaterThan(6 * 1024 * 1024);
    writeFileSync(file, bytes);
    const reader = new MmdbFileReader<{ index: number; text: string }>(file);
    await reader.warm();
    for (let round = 0; round < 2; round += 1) {
      for (let step = 0; step < 1_800; step += 1) {
        const index = (step * 7) % 1_800;
        const record = reader.get(`10.${index >> 8}.${index & 255}.1`);
        if (record?.index !== index || record.text !== String(index % 10).repeat(4_000)) throw new Error(`Wrong record for ${index}`);
      }
    }
    reader.close();
    expect(() => reader.get('10.0.0.1')).toThrow('is closed');
    reader.close();
  });

  test('notices a file that is rewritten in place', () => {
    const database = (country: string) => buildDatabase([{ bits: ipv4Bits('1.0.0.0', 8, 4), data: encode({ country }) }], 24, 4);
    writeFileSync(file, database('DE'));
    const reader = new MmdbFileReader<any>(file);
    expect(reader.get('1.1.1.1')).toEqual({ country: 'DE' });
    writeFileSync(file, database('US'));
    utimesSync(file, new Date(), new Date(Date.now() + 5_000));
    expect(() => reader.get('1.1.1.1')).toThrow(MmdbFileChangedError);
    reader.close();
    const reopened = new MmdbFileReader<any>(file);
    expect(reopened.get('1.1.1.1')).toEqual({ country: 'US' });
    reopened.close();
  });

  test('rejects files that are not usable databases', () => {
    const entries = [{ bits: ipv4Bits('1.0.0.0', 8, 4), data: encode({ a: 1 }) }];
    for (const bytes of [
      Buffer.alloc(0),
      Buffer.from('not an mmdb file'),
      Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1'),
      Buffer.concat([Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1'), encode('text')]),
      buildDatabase(entries, 24, 4, undefined, { record_size: 20 }),
      buildDatabase(entries, 24, 4, undefined, { ip_version: 5 }),
      buildDatabase(entries, 24, 4, undefined, { node_count: 10_000_000 }),
    ]) {
      writeFileSync(file, bytes);
      expect(() => new MmdbFileReader(file)).toThrow();
    }
  });

  test('fails instead of looping or reading on in a damaged record', () => {
    const nested = Buffer.concat([...Array.from({ length: 100 }, () => control(11, 1)), encode(1)]);
    const damaged: Array<[string, Buffer]> = [
      ['pointer to a pointer', Buffer.concat([pointer(2, 1).bytes, pointer(0, 1).bytes])],
      ['container that holds itself', Buffer.concat([control(11, 2), pointer(0, 1).bytes, pointer(0, 1).bytes])],
      ['deep nesting', nested],
      ['endless array', Buffer.concat([control(11, 16_000_000), Buffer.alloc(70_000, 0xa0)])],
      ['text past the end', control(2, 16_000_000)],
      ['pointer past the end', pointer(4_000_000_000, 4).bytes],
      ['unknown type', Buffer.from([0x00, 0x05])],
    ];
    for (const [name, data] of damaged) {
      writeFileSync(file, buildDatabase([{ bits: ipv4Bits('1.0.0.0', 8, 4), data }], 24, 4));
      const reader = new MmdbFileReader(file);
      expect(() => reader.get('1.1.1.1'), name).toThrow();
      expect(reader.get('2.2.2.2'), name).toBeNull();
      reader.close();
    }
  });
});
