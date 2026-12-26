// Builds small MMDB files for tests.

/** Writes the value types of the format that `encode` cannot tell from a JavaScript value. */
export class Raw {
  constructor(readonly bytes: Buffer) {}
}

export function control(type: number, size: number): Buffer {
  const extra = size < 29 ? [] : size < 285 ? [size - 29]
    : size < 65_821 ? [(size - 285) >> 8, (size - 285) & 0xff]
      : [(size - 65_821) >> 16, ((size - 65_821) >> 8) & 0xff, (size - 65_821) & 0xff];
  const low = size < 29 ? size : 28 + extra.length;
  return Buffer.from(type > 7 ? [low, type - 7, ...extra] : [(type << 5) | low, ...extra]);
}

export function encode(value: unknown): Buffer {
  if (value instanceof Raw) return value.bytes;
  if (typeof value === 'string') {
    const text = Buffer.from(value);
    return Buffer.concat([control(2, text.length), text]);
  }
  if (typeof value === 'boolean') return control(14, value ? 1 : 0);
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    const bytes: number[] = [];
    for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
    return Buffer.concat([control(6, bytes.length), Buffer.from(bytes)]);
  }
  if (typeof value === 'number') {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    return Buffer.concat([control(3, 8), bytes]);
  }
  if (Array.isArray(value)) return Buffer.concat([control(11, value.length), ...value.map(encode)]);
  const entries = Object.entries(value as object);
  return Buffer.concat([control(7, entries.length), ...entries.flatMap(([key, entry]) => [encode(key), encode(entry)])]);
}

/** A pointer with 1 to 4 bytes after the control byte. */
export function pointer(offset: number, bytes: number): Raw {
  if (bytes === 4) return new Raw(Buffer.from([0x38, offset >>> 24, (offset >> 16) & 0xff, (offset >> 8) & 0xff, offset & 0xff]));
  const relative = offset - [0, 2_048, 526_336][bytes - 1];
  const parts = [(relative >> 16) & 0xff, (relative >> 8) & 0xff, relative & 0xff].slice(3 - bytes);
  return new Raw(Buffer.from([0x20 | ((bytes - 1) << 3) | Math.floor(relative / 256 ** bytes), ...parts]));
}

export type Entry = { bits: string; data: Buffer };

export function ipv4Bits(address: string, prefix: number, ipVersion: number): string {
  const bits = address.split('.').map((octet) => Number(octet).toString(2).padStart(8, '0')).join('').slice(0, prefix);
  return ipVersion === 6 ? '0'.repeat(96) + bits : bits;
}

export function buildDatabase(entries: Entry[], recordSize: number, ipVersion: number, prefixData = Buffer.alloc(0), metadata: object = {}): Buffer {
  const nodes: Array<[number | Entry | null, number | Entry | null]> = [[null, null]];
  for (const entry of entries) {
    let node = 0;
    for (let depth = 0; depth < entry.bits.length; depth += 1) {
      const side = Number(entry.bits[depth]) as 0 | 1;
      if (depth === entry.bits.length - 1) {
        nodes[node][side] = entry;
      } else {
        if (typeof nodes[node][side] !== 'number') {
          nodes[node][side] = nodes.length;
          nodes.push([null, null]);
        }
        node = nodes[node][side] as number;
      }
    }
  }
  const offsets = new Map<Entry, number>();
  let offset = prefixData.length;
  for (const entry of entries) {
    offsets.set(entry, offset);
    offset += entry.data.length;
  }
  const record = (value: number | Entry | null): number => value === null
    ? nodes.length
    : typeof value === 'number' ? value : nodes.length + 16 + offsets.get(value)!;
  const tree = Buffer.concat(nodes.map(([left, right]) => {
    const [a, b] = [record(left), record(right)];
    const node = Buffer.alloc(recordSize / 4);
    if (recordSize === 28) {
      node.writeUIntBE(a & 0xffffff, 0, 3);
      node[3] = ((a >>> 24) << 4) | (b >>> 24);
      node.writeUIntBE(b & 0xffffff, 4, 3);
    } else {
      node.writeUIntBE(a, 0, recordSize / 8);
      node.writeUIntBE(b, recordSize / 8, recordSize / 8);
    }
    return node;
  }));
  return Buffer.concat([
    tree, Buffer.alloc(16), prefixData, ...entries.map(({ data }) => data),
    Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1'),
    encode({
      node_count: nodes.length, record_size: recordSize, ip_version: ipVersion, database_type: 'Test-City',
      build_epoch: 1_764_547_200, binary_format_major_version: 2, binary_format_minor_version: 0,
      languages: ['en'], description: { en: 'Test' }, ...metadata,
    }),
  ]);
}
