import fs from 'node:fs';

/**
 * Reads MaxMind DB files (https://maxmind.github.io/MaxMind-DB/) block by block
 * instead of loading them. The bundled city database is about 125 MB, and an
 * in-memory copy made up a large part of the memory of a small installation.
 * The blocks stay in the operating system's file cache, which it can reclaim.
 */

const BLOCK_BYTES = 4 * 1024;
/** 4 MiB. The upper levels of the search tree stay cached, so a lookup reads only a few blocks. */
const MAX_CACHED_BLOCKS = 1024;
const WARM_CHUNK_BYTES = 1024 * 1024;

const METADATA_MARKER = Buffer.from('\xab\xcd\xefMaxMind.com', 'latin1');
/** The format allows the metadata to start at most this far from the end. */
const METADATA_MAX_BYTES = 128 * 1024;
const DATA_SECTION_SEPARATOR_BYTES = 16;

// Bounds for a damaged file, which could otherwise recurse or allocate without end.
const MAX_DEPTH = 64;
const MAX_VALUES = 65_536;

const TYPE_EXTENDED = 0;
const TYPE_POINTER = 1;
const TYPE_STRING = 2;
const TYPE_DOUBLE = 3;
const TYPE_BYTES = 4;
const TYPE_UINT16 = 5;
const TYPE_UINT32 = 6;
const TYPE_MAP = 7;
const TYPE_INT32 = 8;
const TYPE_UINT64 = 9;
const TYPE_UINT128 = 10;
const TYPE_ARRAY = 11;
const TYPE_BOOLEAN = 14;
const TYPE_FLOAT = 15;

export class MmdbFileChangedError extends Error {
  constructor(file: string) {
    super(`${file} changed while it was open`);
    this.name = 'MmdbFileChangedError';
  }
}

interface CachedBlock {
  bytes: Buffer;
  /** Read again since it was loaded or last considered for removal. */
  reused: boolean;
}

/** Random access to a file through a bounded block cache. */
class BlockFile {
  private descriptor: number | null;
  private readonly blocks = new Map<number, CachedBlock>();
  private readonly modifiedAt: number;
  readonly size: number;

  constructor(private readonly file: string) {
    this.descriptor = fs.openSync(file, 'r');
    try {
      const stats = fs.fstatSync(this.descriptor);
      this.size = stats.size;
      this.modifiedAt = stats.mtimeMs;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    if (this.descriptor === null) return;
    const descriptor = this.descriptor;
    this.descriptor = null;
    this.blocks.clear();
    fs.closeSync(descriptor);
  }

  /** A replaced file keeps its old content under the open descriptor; one rewritten in place does not. */
  assertUnchanged(): void {
    const stats = fs.fstatSync(this.openDescriptor());
    if (stats.size !== this.size || stats.mtimeMs !== this.modifiedAt) throw new MmdbFileChangedError(this.file);
  }

  byte(offset: number): number {
    return this.block(Math.floor(offset / BLOCK_BYTES))[offset % BLOCK_BYTES] ?? this.outOfRange(offset);
  }

  uint(offset: number, length: number): number {
    const start = offset % BLOCK_BYTES;
    const block = this.block(Math.floor(offset / BLOCK_BYTES));
    let value = 0;
    if (start + length <= block.length) {
      for (let index = start; index < start + length; index += 1) value = (value * 256) + block[index];
      return value;
    }
    for (let index = 0; index < length; index += 1) value = (value * 256) + this.byte(offset + index);
    return value;
  }

  /** A view that is only valid until the next read. */
  slice(offset: number, length: number): Buffer {
    const start = offset % BLOCK_BYTES;
    const block = this.block(Math.floor(offset / BLOCK_BYTES));
    if (start + length <= block.length) return block.subarray(start, start + length);
    if (length < 0 || offset + length > this.size) return this.outOfRange(offset + length);
    return this.read(offset, length);
  }

  read(offset: number, length: number): Buffer {
    return this.fill(Buffer.allocUnsafeSlow(length), offset);
  }

  private fill(buffer: Buffer, offset: number): Buffer {
    let filled = 0;
    while (filled < buffer.length) {
      const count = fs.readSync(this.openDescriptor(), buffer, filled, buffer.length - filled, offset + filled);
      if (count === 0) return this.outOfRange(offset + filled);
      filled += count;
    }
    return buffer;
  }

  private block(index: number): Buffer {
    const cached = this.blocks.get(index);
    if (cached) {
      cached.reused = true;
      return cached.bytes;
    }
    const offset = index * BLOCK_BYTES;
    if (!(offset >= 0 && offset < this.size)) return this.outOfRange(offset);
    const length = Math.min(BLOCK_BYTES, this.size - offset);
    const released = this.blocks.size >= MAX_CACHED_BLOCKS ? this.releaseBlock() : null;
    const bytes = this.fill(released?.length === length ? released : Buffer.allocUnsafeSlow(length), offset);
    this.blocks.set(index, { bytes, reused: false });
    return bytes;
  }

  /** Removes the oldest block that was not used again; the others get another round. */
  private releaseBlock(): Buffer {
    for (const [index, block] of this.blocks) {
      this.blocks.delete(index);
      if (!block.reused) return block.bytes;
      block.reused = false;
      this.blocks.set(index, block);
    }
    throw new Error('Unreachable: the block cache is never empty here');
  }

  private openDescriptor(): number {
    if (this.descriptor === null) throw new Error(`${this.file} is closed`);
    return this.descriptor;
  }

  private outOfRange(offset: number): never {
    throw new Error(`Unexpected end of ${this.file} at offset ${offset}`);
  }
}

/** Decodes values of a section; pointers are relative to its base offset. */
class ValueDecoder {
  /** Offset after the value that was decoded last. */
  private position = 0;
  private values = 0;

  constructor(private readonly file: BlockFile, private readonly base: number) {}

  decode(offset: number): unknown {
    this.values = 0;
    return this.value(offset, 0);
  }

  private value(offset: number, depth: number, followed = false): unknown {
    this.values += 1;
    if (this.values > MAX_VALUES || depth > MAX_DEPTH) throw new Error('MMDB record is too large or nested too deeply');
    const control = this.file.byte(offset);
    let next = offset + 1;
    let type = control >> 5;
    if (type === TYPE_POINTER) {
      if (followed) throw new Error('MMDB pointer refers to another pointer');
      return this.pointer(control, next, depth);
    }
    if (type === TYPE_EXTENDED) {
      type = this.file.byte(next) + 7;
      next += 1;
    }
    let size = control & 0x1f;
    if (size >= 29) {
      const extra = size - 28;
      size = [29, 285, 65_821][extra - 1] + this.file.uint(next, extra);
      next += extra;
    }

    if (type === TYPE_MAP) {
      const map: Record<string, unknown> = {};
      this.position = next;
      for (let index = 0; index < size; index += 1) {
        const key = String(this.value(this.position, depth + 1));
        const entry = this.value(this.position, depth + 1);
        // No database has such a key; a damaged file must not reach the prototype.
        if (key !== '__proto__') map[key] = entry;
      }
      return map;
    }
    if (type === TYPE_ARRAY) {
      const array: unknown[] = [];
      this.position = next;
      for (let index = 0; index < size; index += 1) array.push(this.value(this.position, depth + 1));
      return array;
    }
    if (type === TYPE_BOOLEAN) {
      this.position = next;
      return size !== 0;
    }
    this.position = next + size;
    return this.scalar(type, next, size);
  }

  private pointer(control: number, offset: number, depth: number): unknown {
    const extra = (control >> 3) & 3;
    const high = control & 7;
    const target = extra === 3
      ? this.file.uint(offset, 4)
      : (high * 256 ** (extra + 1)) + this.file.uint(offset, extra + 1) + [0, 2_048, 526_336][extra];
    const value = this.value(this.base + target, depth + 1, true);
    this.position = offset + extra + 1;
    return value;
  }

  private scalar(type: number, offset: number, size: number): unknown {
    switch (type) {
      case TYPE_STRING:
        return size === 0 ? '' : this.file.slice(offset, size).toString('utf8');
      case TYPE_DOUBLE:
        return this.file.slice(offset, 8).readDoubleBE(0);
      case TYPE_FLOAT:
        return this.file.slice(offset, 4).readFloatBE(0);
      case TYPE_BYTES:
        return Buffer.from(this.file.slice(offset, size));
      case TYPE_UINT16:
      case TYPE_UINT32:
        return size === 0 ? 0 : this.file.uint(offset, Math.min(size, 4));
      case TYPE_INT32:
        return size === 0 ? 0 : this.file.uint(offset, Math.min(size, 4)) | 0;
      case TYPE_UINT64:
      case TYPE_UINT128: {
        let value = 0n;
        for (let index = 0; index < Math.min(size, 16); index += 1) value = (value << 8n) | BigInt(this.file.byte(offset + index));
        return value;
      }
      default:
        throw new Error(`Unknown MMDB type ${type}`);
    }
  }
}

function addressBytes(address: string): number[] {
  if (!address.includes(':')) return address.split('.').map(Number);
  let text = address;
  const lastColon = text.lastIndexOf(':');
  if (text.includes('.')) {
    const [a, b, c, d] = text.slice(lastColon + 1).split('.').map(Number);
    text = `${text.slice(0, lastColon + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const missing = tail === undefined ? 0 : 8 - headGroups.length - tailGroups.length;
  return [...headGroups, ...new Array<string>(missing).fill('0'), ...tailGroups].flatMap((group) => {
    const value = Number.parseInt(group, 16);
    return [value >> 8, value & 0xff];
  });
}

export class MmdbFileReader<T> {
  readonly metadata: { databaseType: string; buildEpoch: Date };
  private readonly file: BlockFile;
  private readonly data: ValueDecoder;
  private readonly nodeCount: number;
  private readonly recordBits: number;
  private readonly searchTreeBytes: number;
  private readonly ipVersion: number;
  private readonly ipv4StartNode: number;

  constructor(private readonly path: string) {
    this.file = new BlockFile(path);
    try {
      const metadata = this.readMetadata();
      const buildEpoch = new Date(Number(metadata.build_epoch) * 1000);
      this.nodeCount = Number(metadata.node_count);
      this.recordBits = Number(metadata.record_size);
      this.ipVersion = Number(metadata.ip_version);
      this.searchTreeBytes = this.nodeCount * this.recordBits / 4;
      if (
        ![24, 28, 32].includes(this.recordBits)
        || ![4, 6].includes(this.ipVersion)
        || !(this.searchTreeBytes > 0 && this.searchTreeBytes < this.file.size)
        || Number.isNaN(buildEpoch.getTime())
      ) throw new Error('Unsupported MMDB metadata');
      this.metadata = { databaseType: String(metadata.database_type), buildEpoch };
      this.data = new ValueDecoder(this.file, this.searchTreeBytes + DATA_SECTION_SEPARATOR_BYTES);
      // An IPv6 tree holds IPv4 addresses below 96 zero bits.
      let node = 0;
      if (this.ipVersion === 6) {
        for (let depth = 0; depth < 96 && node < this.nodeCount; depth += 1) node = this.child(node, 0);
      }
      this.ipv4StartNode = node;
    } catch (error) {
      this.file.close();
      throw error;
    }
  }

  /** Expects a valid IPv4 or IPv6 address. */
  get(address: string): T | null {
    try {
      return this.find(address);
    } finally {
      // Checked after reading, so that a change before or during the reads shows
      // up here. It then takes precedence over an error those reads ran into.
      this.file.assertUnchanged();
    }
  }

  private find(address: string): T | null {
    const bytes = addressBytes(address);
    const bits = bytes.length * 8;
    if (bits === 128 && this.ipVersion === 4) return null;
    let node = bits === 32 ? this.ipv4StartNode : 0;
    for (let depth = 0; depth < bits && node < this.nodeCount; depth += 1) {
      node = this.child(node, (bytes[depth >> 3] >> (7 - (depth & 7))) & 1);
    }
    return node > this.nodeCount
      ? this.data.decode(node - this.nodeCount + this.searchTreeBytes) as T
      : null;
  }

  close(): void {
    this.file.close();
  }

  /**
   * Reads the file once without keeping it, so that later lookups find their
   * blocks in the operating system's cache instead of blocking on a slow disk.
   */
  async warm(): Promise<void> {
    const handle = await fs.promises.open(this.path, 'r');
    try {
      const buffer = Buffer.allocUnsafeSlow(WARM_CHUNK_BYTES);
      while ((await handle.read(buffer, 0, buffer.length, null)).bytesRead > 0);
    } finally {
      await handle.close();
    }
  }

  private child(node: number, side: number): number {
    const nodeBytes = this.recordBits / 4;
    const offset = node * nodeBytes;
    if (this.recordBits !== 28) return this.file.uint(offset + side * nodeBytes / 2, nodeBytes / 2);
    const middle = this.file.byte(offset + 3);
    return side === 0
      ? ((middle & 0xf0) * 2 ** 20) + this.file.uint(offset, 3)
      : ((middle & 0x0f) * 2 ** 24) + this.file.uint(offset + 4, 3);
  }

  private readMetadata(): Record<string, unknown> {
    const length = Math.min(this.file.size, METADATA_MAX_BYTES);
    const start = this.file.size - length;
    const marker = this.file.read(start, length).lastIndexOf(METADATA_MARKER);
    if (marker < 0) throw new Error('Not a MaxMind DB file');
    const offset = start + marker + METADATA_MARKER.length;
    const metadata = new ValueDecoder(this.file, offset).decode(offset);
    if (typeof metadata !== 'object' || metadata === null) throw new Error('Cannot parse MMDB metadata');
    return metadata as Record<string, unknown>;
  }
}
