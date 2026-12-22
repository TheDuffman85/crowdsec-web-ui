// Rewrites an MMDB database so that it only holds what server/ip-geolocation.ts reads.
// The result is a regular MMDB file (https://maxmind.github.io/MaxMind-DB/) that returns
// the same location and AS for every address:
// - unused fields go: translations, continents, GeoNames IDs, ...
// - networks that no longer differ are merged,
// - parts of the search tree with the same content are stored once.
import { Reader } from 'mmdb-lib';

const METADATA_MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1');
const DATA_SECTION_SEPARATOR_BYTES = 16;

const TYPE_POINTER = 1;
const TYPE_STRING = 2;
const TYPE_DOUBLE = 3;
const TYPE_UINT16 = 5;
const TYPE_UINT32 = 6;
const TYPE_MAP = 7;
const TYPE_UINT64 = 9;
const TYPE_ARRAY = 11;

// While the tree is rebuilt, a record is 0 (no data), the number of a node, or a data record with this bit set.
const NO_DATA = 0;
const DATA_FLAG = 0x8000_0000;

const englishName = (entry) => (entry?.names?.en ? { names: { en: entry.names.en } } : undefined);

/** The fields that `cityGeolocation` and `asnGeolocation` use; keep them in step. */
function usedFields(record) {
  const countryCode = record.country?.iso_code ?? record.registered_country?.iso_code;
  const { latitude, longitude } = record.location ?? {};
  const city = englishName(record.city);
  const subdivision = englishName(record.subdivisions?.[0]);
  const asNumber = record.autonomous_system_number;
  const asName = record.autonomous_system_organization;
  return {
    ...(countryCode ? { country: { iso_code: countryCode } } : {}),
    ...(latitude !== undefined && longitude !== undefined ? { location: { latitude, longitude } } : {}),
    ...(city ? { city } : {}),
    ...(subdivision ? { subdivisions: [subdivision] } : {}),
    ...(asNumber !== undefined ? { autonomous_system_number: asNumber } : {}),
    ...(asName ? { autonomous_system_organization: asName } : {}),
  };
}

class ValueWriter {
  bytes = Buffer.allocUnsafe(1024 * 1024);
  length = 0;
  /** Offsets of the values written so far, which later ones can point to. */
  offsets = new Map();

  append(chunk) {
    if (this.length + chunk.length > this.bytes.length) {
      const grown = Buffer.allocUnsafe(Math.max(this.bytes.length * 2, this.length + chunk.length));
      this.bytes.copy(grown, 0, 0, this.length);
      this.bytes = grown;
    }
    chunk.copy(this.bytes, this.length);
    this.length += chunk.length;
  }

  control(type, size) {
    let low = size;
    let extra = [];
    if (size >= 65_821) {
      const rest = size - 65_821;
      [low, extra] = [31, [rest >> 16, (rest >> 8) & 0xff, rest & 0xff]];
    } else if (size >= 285) {
      [low, extra] = [30, [(size - 285) >> 8, (size - 285) & 0xff]];
    } else if (size >= 29) {
      [low, extra] = [29, [size - 29]];
    }
    this.append(Buffer.from(type > 7 ? [low, type - 7, ...extra] : [(type << 5) | low, ...extra]));
  }

  pointer(offset) {
    const length = offset < 2_048 ? 1 : offset < 526_336 ? 2 : offset < 134_744_064 ? 3 : 4;
    const relative = offset - [0, 2_048, 526_336, 0][length - 1];
    const bytes = Buffer.alloc(length + 1);
    bytes.writeUIntBE(relative % 256 ** length, 1, length);
    bytes[0] = (TYPE_POINTER << 5) | ((length - 1) << 3) | (length === 4 ? 0 : Math.floor(relative / 256 ** length));
    this.append(bytes);
  }

  uint(type, value) {
    const bytes = [];
    for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
    this.control(type, bytes.length);
    this.append(Buffer.from(bytes));
  }

  double(value) {
    const bytes = Buffer.alloc(8);
    bytes.writeDoubleBE(value);
    this.control(TYPE_DOUBLE, 8);
    this.append(bytes);
  }

  /** Writes a value, or a pointer to an earlier copy of it. */
  shared(value) {
    const key = JSON.stringify(value);
    const offset = this.offsets.get(key);
    if (offset !== undefined) {
      this.pointer(offset);
      return;
    }
    this.offsets.set(key, this.length);
    this.value(value);
  }

  value(value) {
    if (typeof value === 'string') {
      const text = Buffer.from(value);
      this.control(TYPE_STRING, text.length);
      this.append(text);
    } else if (typeof value === 'number') {
      this.double(value);
    } else if (Array.isArray(value)) {
      this.control(TYPE_ARRAY, value.length);
      for (const entry of value) this.shared(entry);
    } else {
      const entries = Object.entries(value);
      this.control(TYPE_MAP, entries.length);
      for (const [key, entry] of entries) {
        this.shared(key);
        if (key === 'autonomous_system_number') this.uint(TYPE_UINT32, entry);
        else this.shared(entry);
      }
    }
  }

  finish() {
    return this.bytes.subarray(0, this.length);
  }
}

function writeMetadata(metadata, nodeCount, recordSize) {
  const writer = new ValueWriter();
  const fields = {
    binary_format_major_version: () => writer.uint(TYPE_UINT16, 2),
    binary_format_minor_version: () => writer.uint(TYPE_UINT16, 0),
    build_epoch: () => writer.uint(TYPE_UINT64, metadata.buildEpoch.getTime() / 1000),
    database_type: () => writer.value(metadata.databaseType),
    description: () => writer.value({ en: `${metadata.databaseType}, reduced to the fields CrowdSec Web UI uses` }),
    ip_version: () => writer.uint(TYPE_UINT16, metadata.ipVersion),
    languages: () => writer.value(['en']),
    node_count: () => writer.uint(TYPE_UINT32, nodeCount),
    record_size: () => writer.uint(TYPE_UINT16, recordSize),
  };
  writer.control(TYPE_MAP, Object.keys(fields).length);
  for (const [key, write] of Object.entries(fields)) {
    writer.value(key);
    write();
  }
  return writer.finish();
}

/** Nodes numbered from 1, each stored once per pair of records. */
class NodeTable {
  count = 0;

  constructor(capacity) {
    this.left = new Uint32Array(capacity + 1);
    this.right = new Uint32Array(capacity + 1);
    this.slots = new Uint32Array(2 ** Math.ceil(Math.log2((capacity + 1) * 2)));
  }

  add(left, right) {
    const mask = this.slots.length - 1;
    let hash = Math.imul(left, 0x9e37_79b1) ^ Math.imul(right, 0x85eb_ca6b);
    hash = (hash ^ (hash >>> 15)) & mask;
    for (let node = this.slots[hash]; node !== 0; node = this.slots[hash]) {
      if (this.left[node] === left && this.right[node] === right) return node;
      hash = (hash + 1) & mask;
    }
    this.count += 1;
    this.slots[hash] = this.count;
    this.left[this.count] = left;
    this.right[this.count] = right;
    return this.count;
  }
}

/**
 * @param {Buffer} source an MMDB city or ASN database
 * @returns {Buffer} the reduced database
 */
export function compactMmdb(source) {
  const reader = new Reader(source);
  const { nodeCount: sourceNodes, nodeByteSize, searchTreeSize } = reader.metadata;
  const data = new ValueWriter();
  const dataOffsets = [];
  const recordByContent = new Map();
  const recordBySource = new Map();
  const nodes = new NodeTable(sourceNodes);

  function convertData(pointer) {
    let record = recordBySource.get(pointer);
    if (record !== undefined) return record;
    const value = usedFields(reader.decoder.decode(pointer - sourceNodes + searchTreeSize).value);
    const content = JSON.stringify(value);
    record = content === '{}' ? NO_DATA : recordByContent.get(content);
    if (record === undefined) {
      record = DATA_FLAG + dataOffsets.length;
      dataOffsets.push(data.length);
      data.value(value);
      recordByContent.set(content, record);
    }
    recordBySource.set(pointer, record);
    return record;
  }

  // The source may already share nodes, so each one is converted once. Holds the new record plus 1.
  const converted = new Uint32Array(sourceNodes);
  function convert(record) {
    if (record === sourceNodes) return NO_DATA;
    if (record > sourceNodes) return convertData(record);
    if (converted[record] !== 0) return converted[record] - 1;
    const left = convert(reader.walker.left(record * nodeByteSize));
    const right = convert(reader.walker.right(record * nodeByteSize));
    const isNode = left !== right || (left !== NO_DATA && left < DATA_FLAG);
    const result = isNode ? nodes.add(left, right) : left;
    converted[record] = result + 1;
    return result;
  }

  let root = convert(0);
  // A file needs a node, even if every address has the same data.
  if (root === NO_DATA || root >= DATA_FLAG) root = nodes.add(root, root);

  // Parents come before their children, so the nodes of a lookup lie close together.
  const nodeCount = nodes.count;
  const order = new Uint32Array(nodeCount);
  const position = new Uint32Array(nodeCount + 1);
  let placed = 0;
  (function place(node) {
    if (node === NO_DATA || node >= DATA_FLAG || (position[node] !== 0 || node === order[0])) return;
    position[node] = placed;
    order[placed] = node;
    placed += 1;
    place(nodes.left[node]);
    place(nodes.right[node]);
  })(root);

  const largestRecord = nodeCount + DATA_SECTION_SEPARATOR_BYTES + data.length;
  const recordSize = [24, 28, 32].find((bits) => largestRecord < 2 ** bits);
  if (!recordSize) throw new Error('The database is too large for the MMDB format');
  const fileRecord = (record) => {
    if (record === NO_DATA) return nodeCount;
    if (record < DATA_FLAG) return position[record];
    return nodeCount + DATA_SECTION_SEPARATOR_BYTES + dataOffsets[record - DATA_FLAG];
  };

  const nodeBytes = recordSize / 4;
  // Ends with the zeros that separate it from the data section.
  const tree = Buffer.alloc(nodeCount * nodeBytes + DATA_SECTION_SEPARATOR_BYTES);
  for (let index = 0; index < nodeCount; index += 1) {
    const offset = index * nodeBytes;
    const left = fileRecord(nodes.left[order[index]]);
    const right = fileRecord(nodes.right[order[index]]);
    if (recordSize === 28) {
      tree.writeUIntBE(left & 0xff_ffff, offset, 3);
      tree[offset + 3] = ((left >>> 24) << 4) | (right >>> 24);
      tree.writeUIntBE(right & 0xff_ffff, offset + 4, 3);
    } else {
      tree.writeUIntBE(left, offset, nodeBytes / 2);
      tree.writeUIntBE(right, offset + nodeBytes / 2, nodeBytes / 2);
    }
  }
  return Buffer.concat([tree, data.finish(), METADATA_MARKER, writeMetadata(reader.metadata, nodeCount, recordSize)]);
}

/** What the app reads from a record, listed separately from `usedFields` so that a mistake there shows up. */
function comparableRecord(record) {
  const { latitude, longitude } = record.location ?? {};
  const located = latitude !== undefined && longitude !== undefined;
  const values = [
    record.country?.iso_code ?? record.registered_country?.iso_code,
    located ? latitude : undefined,
    located ? longitude : undefined,
    record.city?.names?.en,
    record.subdivisions?.[0]?.names?.en,
    record.autonomous_system_number,
    record.autonomous_system_organization,
  ].map((value) => (value === '' ? undefined : value));
  return values.every((value) => value === undefined) ? 'no data' : JSON.stringify(values);
}

function openTree(database) {
  const reader = new Reader(database);
  const { nodeCount, nodeByteSize, searchTreeSize } = reader.metadata;
  const contents = new Map();
  return {
    metadata: reader.metadata,
    nodeCount,
    left: (node) => reader.walker.left(node * nodeByteSize),
    right: (node) => reader.walker.right(node * nodeByteSize),
    content(record) {
      if (record === nodeCount) return 'no data';
      let content = contents.get(record);
      if (content === undefined) {
        content = comparableRecord(reader.decoder.decode(record - nodeCount + searchTreeSize).value);
        contents.set(record, content);
      }
      return content;
    },
  };
}

function formatNetwork(sides, length, ipVersion) {
  const bits = sides.slice(0, length).join('').padEnd(ipVersion === 6 ? 128 : 32, '0');
  const address = ipVersion === 6
    ? bits.match(/.{16}/g).map((group) => Number.parseInt(group, 2).toString(16)).join(':')
    : bits.match(/.{8}/g).map((octet) => Number.parseInt(octet, 2)).join('.');
  return `${address}/${length}`;
}

/**
 * Walks both databases side by side over the whole address space and throws if
 * the app would read anything else from the compacted one.
 * @param {Buffer} source
 * @param {Buffer} compacted
 */
export function assertSameLookups(source, compacted) {
  const before = openTree(source);
  const after = openTree(compacted);
  for (const key of ['databaseType', 'ipVersion', 'buildEpoch']) {
    if (String(before.metadata[key]) !== String(after.metadata[key])) {
      throw new Error(`The compacted database has another ${key}: ${after.metadata[key]} instead of ${before.metadata[key]}`);
    }
  }

  const sides = [];
  // The record each source node was last compared with, plus 1; shared nodes are not walked again.
  const compared = new Uint32Array(before.nodeCount);
  (function compare(left, right, depth) {
    if (left < before.nodeCount) {
      if (compared[left] === right + 1) return;
      compared[left] = right + 1;
      // A merged network covers everything below it.
      const rightIsNode = right < after.nodeCount;
      sides[depth] = 0;
      compare(before.left(left), rightIsNode ? after.left(right) : right, depth + 1);
      sides[depth] = 1;
      compare(before.right(left), rightIsNode ? after.right(right) : right, depth + 1);
      return;
    }
    const expected = before.content(left);
    const actual = right < after.nodeCount ? 'several networks' : after.content(right);
    if (expected !== actual) {
      throw new Error(`The compacted database differs for ${formatNetwork(sides, depth, before.metadata.ipVersion)}: ${actual} instead of ${expected}`);
    }
  })(0, 0, 0);
}
