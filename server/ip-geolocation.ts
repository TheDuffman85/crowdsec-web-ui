import fs from 'node:fs';
import path from 'node:path';
import { BlockList, isIP } from 'node:net';
import type { AsnResponse, CityResponse } from 'mmdb-lib';
import { MmdbFileChangedError, MmdbFileReader } from './mmdb-file-reader';
import { WORKER_IDLE_TIMEOUT_MS } from './worker-lifecycle';

/**
 * Looks IP addresses up in local MMDB databases. The image bundles the DB-IP
 * Lite databases (CC BY 4.0); a directory with MaxMind GeoLite2 databases,
 * such as the one CrowdSec downloads, works as well. The IP2Location LITE
 * DB11 and ASN MMDB files use the same layout and are read when present.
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
  /**
   * DB-IP Lite databases must credit DB-IP wherever their data is shown, and
   * IP2Location LITE databases must credit IP2Location.
   */
  attribution?: IpGeolocationAttribution;
}

export type IpGeolocationAttribution = 'db-ip' | 'ip2location' | 'db-ip+ip2location';

export interface IpGeolocator {
  /** Looks up a public address or the network address of a range; local addresses return null. */
  lookup: (value: string) => IpGeolocation | null;
  /** Optional fast path for callers that already parsed the IP or range. */
  lookupParsed?: (parsed: ParsedIpValue) => IpGeolocation | null;
  /**
   * Opens the databases if they are not open, for example after an idle unload,
   * and brings their files into the operating system's cache without blocking
   * the event loop. Await it before a batch of lookups; otherwise each lookup
   * waits for the disk. With `metadataOnly`, it only opens them if `status` and
   * `version` would.
   */
  prepare?: (options?: { metadataOnly?: boolean }) => Promise<void>;
  status: () => IpGeolocationStatus;
  /** Changes whenever the loaded databases change, so cached results can be told apart. */
  version: () => string;
}

const CITY_DATABASE_FILES = ['GeoLite2-City.mmdb', 'IP2LOCATION-LITE-DB11.MMDB', 'dbip-city-lite.mmdb'];
const ASN_DATABASE_FILES = ['GeoLite2-ASN.mmdb', 'IP2LOCATION-LITE-ASN.MMDB', 'dbip-asn-lite.mmdb'];
const LOOKUP_CACHE_LIMIT = 16_384;
const DATABASE_RETRY_MS = 60_000;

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

// IPv6 local blocks checked via net.BlockList; IPv4 local ranges use fast integer checks below.
const LOCAL_IPV6_BLOCKS = LOCAL_ADDRESS_RANGES
  .filter(([, , family]) => family === 'ipv6')
  .map(([address, prefix, family]) => {
    const block = new BlockList();
    block.addSubnet(address, prefix, family);
    return { block, prefix };
  });

/** Parses an IPv4 address string into an unsigned 32-bit integer, or -1 if invalid. */
function parseIpv4Int(address: string): number {
  let value = 0;
  let octet = 0;
  let digits = 0;
  let parts = 0;
  for (let i = 0; i < address.length; i += 1) {
    const code = address.charCodeAt(i);
    if (code === 46) { // '.'
      if (digits === 0 || octet > 255 || parts >= 3) return -1;
      value = (value * 256) + octet;
      octet = 0;
      digits = 0;
      parts += 1;
    } else if (code >= 48 && code <= 57) {
      if (digits > 0 && octet === 0) return -1;
      octet = octet * 10 + (code - 48);
      digits += 1;
      if (digits > 3) return -1;
    } else {
      return -1;
    }
  }
  if (parts !== 3 || digits === 0 || octet > 255) return -1;
  return (value * 256) + octet;
}

function isLocalIpv4(address: string, prefix: number): boolean {
  const ip = parseIpv4Int(address);
  if (ip < 0) return false;
  const first = (ip >>> 24) & 0xff;
  if (first === 0 || first === 10 || first === 127) return prefix >= 8;
  const second = (ip >>> 16) & 0xff;
  if (first === 100 && (second & 0xc0) === 64) return prefix >= 10;
  if (first === 169 && second === 254) return prefix >= 16;
  if (first === 172 && (second & 0xf0) === 16) return prefix >= 12;
  if (first === 192 && second === 168) return prefix >= 16;
  if (first === 192 && second === 0 && ((ip >>> 8) & 0xff) === 0) return prefix >= 24;
  if (first === 198 && (second & 0xfe) === 18) return prefix >= 15;
  return false;
}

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
  const slash = trimmed.indexOf('/');
  let rawAddress: string;
  let rawPrefix: string | undefined;
  if (slash === -1) {
    rawAddress = trimmed;
  } else {
    if (trimmed.indexOf('/', slash + 1) !== -1) return null;
    rawAddress = trimmed.slice(0, slash);
    rawPrefix = trimmed.slice(slash + 1);
  }
  // IPv4-mapped IPv6 addresses are looked up as the IPv4 address they carry.
  let address = rawAddress;
  if (rawPrefix === undefined && rawAddress.charCodeAt(0) === 58) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(rawAddress);
    if (mapped) address = mapped[1];
  }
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
  if (parsed.family === 'ipv4') return isLocalIpv4(parsed.address, parsed.prefix);
  return LOCAL_IPV6_BLOCKS.some(({ block, prefix }) => (
    parsed.prefix >= prefix && block.check(parsed.address, 'ipv6')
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
  /** Reads the whole file ahead of a batch of lookups. */
  warm?: () => Promise<void>;
  close?: () => void;
  metadata: { databaseType: string; buildEpoch: Date };
}

interface LoadedDatabase<T extends CityResponse | AsnResponse> {
  reader: IpDatabaseReader<T>;
  info: IpGeolocationDatabaseInfo;
}

// IP2Location LITE MMDB files report GeoLite2 database types, so the file name tells them apart.
function attributionFor(databases: IpGeolocationDatabaseInfo[]): { attribution?: IpGeolocationAttribution } {
  const dbip = databases.some((database) => database.type.toUpperCase().startsWith('DBIP'));
  const ip2location = databases.some((database) => database.file.toUpperCase().startsWith('IP2LOCATION-LITE'));
  if (dbip && ip2location) return { attribution: 'db-ip+ip2location' };
  if (dbip) return { attribution: 'db-ip' };
  if (ip2location) return { attribution: 'ip2location' };
  return {};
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
  /** Close the databases and release the lookup cache after this much idle time. */
  idleTimeoutMs?: number;
}): IpGeolocator {
  if (!options.directory) return createDisabledIpGeolocator();
  const directory = options.directory;
  const customOpener = Boolean(options.openDatabase);
  const openDatabase = options.openDatabase
    || ((file: string) => new MmdbFileReader<CityResponse | AsnResponse>(file));
  const warn = options.warn || ((message: string) => console.warn(message));
  const idleTimeoutMs = options.idleTimeoutMs ?? (customOpener ? 0 : WORKER_IDLE_TIMEOUT_MS);
  let loaded = false;
  let retryAt = 0;
  let city: LoadedDatabase<CityResponse> | null = null;
  let asn: LoadedDatabase<AsnResponse> | null = null;
  let cachedDatabases: IpGeolocationDatabaseInfo[] | undefined;
  let cachedVersion = 'none';
  let idleTimeout: ReturnType<typeof setTimeout> | null = null;
  /** Settles once the files of the open readers have been read ahead; null until that is asked for. */
  let warming: Promise<void> | null = null;
  const cache = new Map<string, IpGeolocation | null>();

  function scheduleIdleUnload(): void {
    if (idleTimeoutMs <= 0) return;
    idleTimeout = setTimeout(() => {
      idleTimeout = null;
      unload();
    }, idleTimeoutMs);
    idleTimeout.unref();
  }

  function unload(): void {
    city?.reader.close?.();
    asn?.reader.close?.();
    city = null;
    asn = null;
    loaded = false;
    warming = null;
    cache.clear();
  }

  function describe<T extends CityResponse | AsnResponse>(file: string, reader: IpDatabaseReader<T>): LoadedDatabase<T> {
    return {
      reader,
      info: {
        type: reader.metadata.databaseType,
        file: path.basename(file),
        buildDate: reader.metadata.buildEpoch.toISOString(),
      },
    };
  }

  function open<T extends CityResponse | AsnResponse>(candidates: string[]): LoadedDatabase<T> | null {
    const file = findDatabase(directory, candidates);
    if (!file) return null;
    try {
      return describe(file, openDatabase(file) as IpDatabaseReader<T>);
    } catch (error) {
      warn(`IP geolocation database ${file} could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  function needsLoad(metadataOnly = false): boolean {
    if (loaded) return retryAt > 0 && Date.now() >= retryAt;
    return !metadataOnly || !cachedDatabases;
  }

  // Retry missing readers on demand, leaving any healthy reader in place.
  // Metadata requests can recover an unavailable database without waking idle readers.
  function load(metadataOnly = false): void {
    if (!needsLoad(metadataOnly)) return;
    loaded = true;
    const previousCity = city;
    const previousAsn = asn;
    city ??= open<CityResponse>(CITY_DATABASE_FILES);
    asn ??= open<AsnResponse>(ASN_DATABASE_FILES);
    retryAt = city && asn ? 0 : Date.now() + DATABASE_RETRY_MS;
    if (city !== previousCity || asn !== previousAsn) {
      cache.clear();
      warming = null;
    }
    // Files may have changed while the readers were unloaded. Keep metadata
    // available during idle periods, but always replace it on a real reload.
    const wasUnavailable = cachedDatabases?.length === 0;
    cachedDatabases = [city, asn].flatMap((database) => database ? [database.info] : []);
    cachedVersion = cachedDatabases.map((database) => `${database.type}@${database.buildDate}`).join('+') || 'none';
    if (!cachedDatabases.length && !wasUnavailable) {
      warn(`No IP geolocation database found in ${directory}; missing locations stay empty. Run "pnpm geoip:data" to download one.`);
    } else if (cachedDatabases.length && !idleTimeout) {
      scheduleIdleUnload();
    }
  }

  async function prepare(prepareOptions: { metadataOnly?: boolean } = {}): Promise<void> {
    load(prepareOptions.metadataOnly);
    if (prepareOptions.metadataOnly) return;
    // Reading ahead only saves time later; a lookup reports an unreadable file.
    warming ??= Promise.allSettled([city?.reader.warm?.(), asn?.reader.warm?.()]).then(() => undefined);
    await warming;
  }

  function lookupAddress(address: string, retry = true): IpGeolocation | null {
    try {
      const result = {
        ...cityGeolocation(city?.reader.get(address) ?? null),
        ...asnGeolocation(asn?.reader.get(address) ?? null),
      };
      return Object.keys(result).length > 0 ? result : null;
    } catch (error) {
      if (!retry || !(error instanceof MmdbFileChangedError)) return null;
      // The file was rewritten in place, so nothing read from it so far can be trusted.
      unload();
      load();
      return lookupAddress(address, false);
    }
  }

  function lookupParsed(parsed: ParsedIpValue): IpGeolocation | null {
    if (isLocalParsedIpValue(parsed)) return null;
    load();
    if (!city && !asn) return null;
    idleTimeout?.refresh();
    const key = parsed.address;
    if (cache.has(key)) {
      const cached = cache.get(key)!;
      // Refresh the entry's position so frequently seen addresses stay cached.
      cache.delete(key);
      cache.set(key, cached);
      return cached;
    }
    const result = lookupAddress(key);
    cache.set(key, result);
    if (cache.size > LOOKUP_CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    return result;
  }

  return {
    lookup(value) {
      const parsed = parseIpValue(value);
      return parsed ? lookupParsed(parsed) : null;
    },
    lookupParsed,
    prepare,
    status() {
      load(true);
      const databases = cachedDatabases!;
      return {
        available: databases.length > 0,
        databases,
        ...attributionFor(databases),
      };
    },
    version() {
      load(true);
      return cachedVersion;
    },
  };
}
