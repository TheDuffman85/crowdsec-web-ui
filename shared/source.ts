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

/** SQL condition that is true when `column` holds a placeholder source address. */
export function unspecifiedSourceSql(column: string): string {
  return `LOWER(TRIM(${column})) IN (${UNSPECIFIED_SOURCE_ADDRESS_LIST.map((value) => `'${value}'`).join(', ')})`;
}
