// Blocklist importers that push many decisions as one alert set the alert's
// source to an unspecified address as a placeholder. No attacker can send from
// one, so it never names a real source.
export const UNSPECIFIED_SOURCE_ADDRESS_LIST: readonly string[] = [
  '0.0.0.0',
  '0.0.0.0/0',
  '0.0.0.0/32',
  '::',
  '::/0',
  '::/128',
];

const UNSPECIFIED_SOURCE_ADDRESSES = new Set(UNSPECIFIED_SOURCE_ADDRESS_LIST);

export function isUnspecifiedSourceAddress(value: string | null | undefined): boolean {
  return typeof value === 'string' && UNSPECIFIED_SOURCE_ADDRESSES.has(value.trim().toLowerCase());
}

/**
 * Whether both coordinates are present and usable. LAPI reports an unknown position as 0, 0; a
 * single zero is a real place on the equator or the prime meridian.
 */
export function hasKnownCoordinates(latitude: unknown, longitude: unknown): boolean {
  const isMissing = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
  if (isMissing(latitude) || isMissing(longitude)) return false;
  const lat = Number(latitude);
  const lon = Number(longitude);
  return Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0);
}

/** SQL condition that is true when `column` holds a placeholder source address. */
export function unspecifiedSourceSql(column: string): string {
  return `LOWER(TRIM(${column})) IN (${UNSPECIFIED_SOURCE_ADDRESS_LIST.map((value) => `'${value}'`).join(', ')})`;
}

/**
 * Whether `value` is the unspecified address in any spelling, alone or with a
 * /0 or full-length prefix: 0.0.0.0, ::, 0:0:0:0:0:0:0:0, ::0.0.0.0 or
 * ::ffff:0.0.0.0. Unlike isUnspecifiedSourceAddress, which only knows the
 * spellings that the SQL filters match, this parses the address, so it suits
 * checks that must not miss a placeholder that LAPI stored as supplied.
 */
export function isUnspecifiedAddress(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const parts = value.trim().toLowerCase().split('/');
  if (parts.length > 2) return false;
  const [address, prefix] = parts;
  if (prefix !== undefined && !/^\d{1,3}$/.test(prefix)) return false;
  const prefixLength = prefix === undefined ? null : Number(prefix);
  if (isZeroIpv4(address)) return prefixLength === null || prefixLength === 0 || prefixLength === 32;
  if (isZeroIpv6(address)) return prefixLength === null || prefixLength === 0 || prefixLength === 128;
  return false;
}

function isZeroIpv4(address: string): boolean {
  const octets = address.split('.');
  return octets.length === 4 && octets.every((octet) => /^0{1,3}$/.test(octet));
}

/** `::`, its expanded spellings, and the IPv4-compatible and IPv4-mapped forms of 0.0.0.0. */
function isZeroIpv6(address: string): boolean {
  if (!address.includes(':')) return false;
  let text = address;
  // An embedded IPv4 tail fills the last two groups; only 0.0.0.0 can be unspecified.
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!isZeroIpv4(tail)) return false;
    text = `${text.slice(0, lastColon + 1)}0:0`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return false;
  const toGroups = (half: string) => (half === '' ? [] : half.split(':'));
  const head = toGroups(halves[0]);
  const rest = halves.length === 2 ? toGroups(halves[1]) : [];
  const groups = [...head, ...rest];
  if (!groups.every((group) => /^[0-9a-f]{1,4}$/.test(group))) return false;
  if (halves.length === 2 ? groups.length > 7 : groups.length !== 8) return false;
  const expanded = [...head, ...Array(8 - groups.length).fill('0'), ...rest].map((group) => Number.parseInt(group, 16));
  const zeroUpTo = (count: number) => expanded.slice(0, count).every((group) => group === 0);
  // ::ffff:0.0.0.0 is 0.0.0.0 mapped into IPv6, which Go's net.IP also treats as unspecified.
  return zeroUpTo(8) || (zeroUpTo(5) && expanded[5] === 0xffff && expanded[6] === 0 && expanded[7] === 0);
}
