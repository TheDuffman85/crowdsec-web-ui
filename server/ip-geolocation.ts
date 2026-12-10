import fs from 'node:fs';
import path from 'node:path';
import { BlockList, isIP } from 'node:net';
import { Reader, type AsnResponse, type CityResponse } from 'mmdb-lib';

/**
 * Looks IP addresses up in local MMDB databases. The image bundles the DB-IP
 * Lite databases (CC BY 4.0); a directory with MaxMind GeoLite2 databases,
 * such as the one CrowdSec downloads, works as well.
 */

export interface IpGeolocation {
  countryCode?: string;
  latitude?: number;
  longitude?: number;
  city?: string;
  region?: string;
  asName?: string;
  asNumber?: string;
}

export interface IpGeolocationDatabaseInfo {
  type: string;
  file: string;
  buildDate: string;
}

export interface IpGeolocationStatus {
  available: boolean;
  databases: IpGeolocationDatabaseInfo[];
  /** DB-IP Lite databases must credit DB-IP wherever their data is shown. */
  attribution?: 'db-ip';
}

export interface IpGeolocator {
  /** Looks up a public address or the network address of a range; local addresses return null. */
  lookup: (value: string) => IpGeolocation | null;
  status: () => IpGeolocationStatus;
  /** Changes whenever the loaded databases change, so cached results can be told apart. */
  version: () => string;
}

const CITY_DATABASE_FILES = ['GeoLite2-City.mmdb', 'dbip-city-lite.mmdb'];
const ASN_DATABASE_FILES = ['GeoLite2-ASN.mmdb', 'dbip-asn-lite.mmdb'];
const LOOKUP_CACHE_LIMIT = 100_000;

// Addresses that never route on the internet, so no database knows where they are.
const LOCAL_ADDRESS_RANGES: Array<[string, number, 'ipv4' | 'ipv6']> = [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.0.0.0', 24, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
];

// One block per range, so a range can be checked to lie entirely inside one of them.
const LOCAL_ADDRESS_BLOCKS = LOCAL_ADDRESS_RANGES.map(([address, prefix, family]) => {
  const block = new BlockList();
  block.addSubnet(address, prefix, family);
  return { block, prefix, family };
});

export interface ParsedIpValue {
  address: string;
  family: 'ipv4' | 'ipv6';
  prefix: number;
  /** Whether the value names a range rather than a single address. */
  range: boolean;
}

/** Parses an address or CIDR range; a range resolves to its network address. */
export function parseIpValue(value: string | null | undefined): ParsedIpValue | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const [rawAddress, rawPrefix, extra] = trimmed.split('/');
  if (extra !== undefined) return null;
  // IPv4-mapped IPv6 addresses are looked up as the IPv4 address they carry.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(rawAddress);
  const address = mapped && rawPrefix === undefined ? mapped[1] : rawAddress;
  const version = isIP(address);
  if (version === 0) return null;
  const family = version === 4 ? 'ipv4' : 'ipv6';
  const maximum = version === 4 ? 32 : 128;
  if (rawPrefix !== undefined && !/^\d{1,3}$/.test(rawPrefix)) return null;
  const prefix = rawPrefix === undefined ? maximum : Number(rawPrefix);
  if (prefix > maximum) return null;
  return {
    address: prefix === maximum ? address : networkAddress(address, family, prefix),
    family,
    prefix,
    range: prefix < maximum,
  };
}

function ipv6ToBigInt(address: string): bigint {
  let text = address.toLowerCase();
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((octets[0] << 8) | octets[1]).toString(16)}:${((octets[2] << 8) | octets[3]).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const headGroups = head ? head.split(':') : [];
  const restGroups = rest === undefined ? [] : rest ? rest.split(':') : [];
  const groups = rest === undefined
    ? headGroups
    : [...headGroups, ...Array(8 - headGroups.length - restGroups.length).fill('0'), ...restGroups];
  return groups.reduce((result, group) => (result << 16n) | BigInt(Number.parseInt(group || '0', 16)), 0n);
}

function bigIntToIpv6(value: bigint): string {
  const groups: string[] = [];
  for (let index = 7; index >= 0; index -= 1) {
    groups.push(((value >> BigInt(index * 16)) & 0xffffn).toString(16));
  }
  return groups.join(':');
}

function networkAddress(address: string, family: 'ipv4' | 'ipv6', prefix: number): string {
  if (family === 'ipv4') {
    const value = address.split('.').reduce((result, octet) => (result * 256) + Number(octet), 0);
    const size = 2 ** (32 - prefix);
    const network = Math.floor(value / size) * size;
    return [24, 16, 8, 0].map((shift) => Math.floor(network / 2 ** shift) % 256).join('.');
  }
  const hostBits = BigInt(128 - prefix);
  return bigIntToIpv6((ipv6ToBigInt(address) >> hostBits) << hostBits);
}

/**
 * One spelling for each address or range, so equivalent values compare equal:
 * 10.1.2.3/32 is 10.1.2.3, 2001:DB8::1/128 is 2001:db8::1 and 10.1.2.3/8 is 10.0.0.0/8.
 */
export function canonicalIpValue(value: string | null | undefined): string | null {
  const parsed = parseIpValue(value);
  if (!parsed) return null;
  const address = parsed.family === 'ipv6' ? bigIntToIpv6(ipv6ToBigInt(parsed.address)) : parsed.address;
  return parsed.range ? `${address}/${parsed.prefix}` : address;
}

/** Whether an address or range lies in private, loopback, link-local or shared address space. */
export function isLocalIpValue(value: string | null | undefined): boolean {
  const parsed = parseIpValue(value);
  return parsed ? isLocalParsedIpValue(parsed) : false;
}

/** isLocalIpValue for a value that was already parsed. */
export function isLocalParsedIpValue(parsed: ParsedIpValue): boolean {
  // A range is local only when all of it is: it must be no larger than the local block holding its network address.
  return LOCAL_ADDRESS_BLOCKS.some(({ block, prefix, family }) => (
    family === parsed.family && parsed.prefix >= prefix && block.check(parsed.address, parsed.family)
  ));
}

function normalizeText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text || undefined;
}

function normalizeCoordinate(value: unknown, limit: number): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit ? value : undefined;
}

function cityGeolocation(record: CityResponse | null): IpGeolocation {
  if (!record) return {};
  const countryCode = normalizeText(record.country?.iso_code ?? record.registered_country?.iso_code)?.toUpperCase();
  const latitude = normalizeCoordinate(record.location?.latitude, 90);
  const longitude = normalizeCoordinate(record.location?.longitude, 180);
  const hasLocation = latitude !== undefined && longitude !== undefined && (latitude !== 0 || longitude !== 0);
  return {
    ...(countryCode && /^[A-Z]{2}$/.test(countryCode) ? { countryCode } : {}),
    ...(hasLocation ? { latitude, longitude } : {}),
    ...(normalizeText(record.city?.names?.en) ? { city: normalizeText(record.city?.names?.en) } : {}),
    ...(normalizeText(record.subdivisions?.[0]?.names?.en) ? { region: normalizeText(record.subdivisions?.[0]?.names?.en) } : {}),
  };
}

function asnGeolocation(record: AsnResponse | null): IpGeolocation {
  if (!record) return {};
  const asName = normalizeText(record.autonomous_system_organization);
  const asNumber = record.autonomous_system_number;
  return {
    ...(asName ? { asName } : {}),
    ...(typeof asNumber === 'number' && asNumber > 0 ? { asNumber: String(asNumber) } : {}),
  };
}

/** The part of an MMDB reader used here, so tests can supply their own. */
export interface IpDatabaseReader<T> {
  get: (address: string) => T | null;
  metadata: { databaseType: string; buildEpoch: Date };
}

interface LoadedDatabase<T extends CityResponse | AsnResponse> {
  reader: IpDatabaseReader<T>;
  info: IpGeolocationDatabaseInfo;
}

function findDatabase(directory: string, candidates: string[]): string | null {
  for (const file of candidates) {
    const candidate = path.join(directory, file);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }
  return null;
}

export function createDisabledIpGeolocator(): IpGeolocator {
  return {
    lookup: () => null,
    status: () => ({ available: false, databases: [] }),
    version: () => 'disabled',
  };
}

export function createIpGeolocator(options: {
  directory: string | null;
  openDatabase?: (file: string) => IpDatabaseReader<CityResponse | AsnResponse>;
  warn?: (message: string) => void;
}): IpGeolocator {
  if (!options.directory) return createDisabledIpGeolocator();
  const directory = options.directory;
  const openDatabase = options.openDatabase
    || ((file: string) => new Reader<CityResponse | AsnResponse>(fs.readFileSync(file)));
  const warn = options.warn || ((message: string) => console.warn(message));
  let loaded = false;
  let city: LoadedDatabase<CityResponse> | null = null;
  let asn: LoadedDatabase<AsnResponse> | null = null;
  const cache = new Map<string, IpGeolocation | null>();

  function open<T extends CityResponse | AsnResponse>(candidates: string[]): LoadedDatabase<T> | null {
    const file = findDatabase(directory, candidates);
    if (!file) return null;
    try {
      const reader = openDatabase(file) as IpDatabaseReader<T>;
      return {
        reader,
        info: {
          type: reader.metadata.databaseType,
          file: path.basename(file),
          buildDate: reader.metadata.buildEpoch.toISOString(),
        },
      };
    } catch (error) {
      warn(`IP geolocation database ${file} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  // The databases are read on first use, so installations without them pay nothing.
  function load(): void {
    if (loaded) return;
    loaded = true;
    city = open<CityResponse>(CITY_DATABASE_FILES);
    asn = open<AsnResponse>(ASN_DATABASE_FILES);
    if (!city && !asn) {
      warn(`No IP geolocation database found in ${directory}; missing locations stay empty. Run "pnpm geoip:data" to download one.`);
    }
  }

  function lookupAddress(address: string): IpGeolocation | null {
    load();
    if (!city && !asn) return null;
    try {
      const result = {
        ...cityGeolocation(city?.reader.get(address) ?? null),
        ...asnGeolocation(asn?.reader.get(address) ?? null),
      };
      return Object.keys(result).length > 0 ? result : null;
    } catch {
      return null;
    }
  }

  return {
    lookup(value) {
      const parsed = parseIpValue(value);
      if (!parsed || isLocalIpValue(value)) return null;
      const key = parsed.address;
      if (cache.has(key)) {
        const cached = cache.get(key)!;
        // Refresh the entry's position so frequently seen addresses stay cached.
        cache.delete(key);
        cache.set(key, cached);
        return cached;
      }
      const result = lookupAddress(parsed.address);
      cache.set(key, result);
      if (cache.size > LOOKUP_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
      return result;
    },
    status() {
      load();
      const databases = [city, asn].flatMap((database) => database ? [(database as LoadedDatabase<CityResponse | AsnResponse>).info] : []);
      return {
        available: databases.length > 0,
        databases,
        ...(databases.some((database) => database.type.toUpperCase().startsWith('DBIP')) ? { attribution: 'db-ip' as const } : {}),
      };
    },
    version() {
      load();
      const databases = [city, asn].flatMap((database) => database ? [(database as LoadedDatabase<CityResponse | AsnResponse>).info] : []);
      return databases.length > 0
        ? databases.map((database) => `${database.type}@${database.buildDate}`).join('+')
        : 'none';
    },
  };
}
