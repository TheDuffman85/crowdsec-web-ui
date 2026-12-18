/**
 * A read-only table of flat records kept in typed arrays instead of one heap object
 * per record. Large in-memory datasets (hundreds of thousands of rows) shrink to a
 * fraction of their size because each column chooses the narrowest backing array
 * that fits its values, identifiers stay in integer arrays rather than heap strings,
 * and canonical ISO timestamps are reconstructed from their numeric column on demand.
 * `at()` rebuilds a plain record on demand.
 */
export interface RecordTableSchema<T> {
  /** Finite numbers; `undefined` is stored and returned as missing. */
  numbers: ReadonlyArray<keyof T & string>;
  /** Booleans. */
  flags: ReadonlyArray<keyof T & string>;
  /** Strings, numbers, string lists or missing values, deduplicated per column within each build. */
  values: ReadonlyArray<keyof T & string>;
  /**
   * High-cardinality identifiers (safe integers, canonical integer strings, or
   * `<prefix>\u001f<integer>` strings). Stored in typed arrays instead of the
   * string dictionary so unique IDs do not accumulate in V8 heap memory.
   */
  ids?: ReadonlyArray<keyof T & string>;
  /**
   * ISO-8601 UTC timestamp strings paired with a numeric millisecond column in `numbers`.
   * Canonical `new Date(ms).toISOString()` strings take zero storage and are formatted
   * on demand; non-canonical values are kept in a sparse per-column map.
   */
  isoTimestamps?: Readonly<Partial<Record<keyof T & string, keyof T & string>>>;
}

export interface RecordTable<T> {
  readonly length: number;
  /** Rebuilds the record at `index`. Records are copies and must not be expected to be shared. */
  at: (index: number) => T;
  /** Reads one field without rebuilding the whole record. */
  get: <K extends keyof T & string>(field: K, index: number) => T[K];
  /** Resolves a field once and returns a reader with the semantics of `get`, for hot loops. */
  column: <K extends keyof T & string>(field: K) => (index: number) => T[K];
}

const INITIAL_CAPACITY = 1024;
/** How far a reused column dictionary may grow, mostly with unused entries, before it is rebuilt. */
const MAX_DICTIONARY_GROWTH = 1.25;
/** Only reindex small dictionaries when appending to a previous table. */
const REINDEX_DICTIONARY_LIMIT = 256;

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;
const MAX_ISO_TIMESTAMP_MS = 253_402_300_800_000; // 10000-01-01T00:00:00.000Z

const ID_MISSING = 0;
const ID_NUMBER = 1;
const ID_INT_STRING = 2;
const ID_FALLBACK = 3;
const ID_PREFIX_BASE = 4;
const MAX_ID_PREFIXES = 255 - ID_PREFIX_BASE;

type ValueIndexArray = Uint8Array | Uint16Array | Int32Array;
type IdNumberArray = Int32Array | Float64Array;

/** Days since 1970-01-01 for a valid proleptic Gregorian civil date. */
function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146_097 + doe - 719_468;
}

function readDigits(value: string, start: number, count: number): number {
  let result = 0;
  for (let offset = 0; offset < count; offset += 1) {
    const digit = value.charCodeAt(start + offset) - 48;
    if (digit < 0 || digit > 9) return -1;
    result = result * 10 + digit;
  }
  return result;
}

/**
 * Returns true only when `new Date(timestamp).toISOString() === value` for a
 * positive millisecond timestamp (1970..9999), without allocating a Date or string.
 */
function isCanonicalIsoForTimestamp(value: string, timestamp: number): boolean {
  if (!(timestamp > 0) || timestamp >= MAX_ISO_TIMESTAMP_MS) return false;
  if (
    value.length !== 24
    || value.charCodeAt(23) !== 90 // 'Z'
    || value.charCodeAt(10) !== 84 // 'T'
    || value.charCodeAt(19) !== 46 // '.'
    || value.charCodeAt(4) !== 45  // '-'
    || value.charCodeAt(7) !== 45  // '-'
    || value.charCodeAt(13) !== 58 // ':'
    || value.charCodeAt(16) !== 58 // ':'
  ) {
    return false;
  }
  const year = readDigits(value, 0, 4);
  const month = readDigits(value, 5, 2);
  const day = readDigits(value, 8, 2);
  const hour = readDigits(value, 11, 2);
  const minute = readDigits(value, 14, 2);
  const second = readDigits(value, 17, 2);
  const ms = readDigits(value, 20, 3);
  if (
    year < 1970
    || month < 1 || month > 12
    || day < 1
    || hour < 0 || hour > 23
    || minute < 0 || minute > 59
    || second < 0 || second > 59
    || ms < 0
  ) {
    return false;
  }
  const maxDay = month === 2
    ? ((year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28)
    : (month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
  if (day > maxDay) return false;
  const expected = (daysFromCivil(year, month, day) * 86_400 + hour * 3_600 + minute * 60 + second) * 1_000 + ms;
  return expected === timestamp;
}

/** Parses a canonical base-10 safe integer slice (no leading zeros except "0", no "-0"). */
function parseCanonicalSafeIntSlice(value: string, from: number): number {
  const len = value.length - from;
  if (len <= 0 || len > 16) return Number.NaN;
  let start = from;
  let negative = false;
  if (value.charCodeAt(start) === 45) { // '-'
    if (len === 1) return Number.NaN;
    negative = true;
    start += 1;
  }
  if (value.charCodeAt(start) === 48) { // '0'
    return len === 1 ? 0 : Number.NaN;
  }
  let result = 0;
  for (let index = start; index < value.length; index += 1) {
    const digit = value.charCodeAt(index) - 48;
    if (digit < 0 || digit > 9) return Number.NaN;
    result = result * 10 + digit;
  }
  if (negative) result = -result;
  return Number.isSafeInteger(result) ? result : Number.NaN;
}

function nextCapacity(current: number, needed: number): number {
  let capacity = current > 0 ? current : INITIAL_CAPACITY;
  while (capacity <= needed) capacity *= 2;
  return capacity;
}

function trimColumn<T extends ValueIndexArray | Float64Array>(array: T, length: number): T {
  if (array.length === length) return array;
  // A delta can replace rows instead of appending them. Keep a view when the
  // estimate was within 1% to avoid copying the entire table for a few slots.
  return (array.length <= length * 1.01 ? array.subarray(0, length) : array.slice(0, length)) as T;
}

class GrowableNumberColumn {
  private array: Float64Array | null = null;
  private allMissing = true;

  constructor(private readonly initialCapacity: number) {}

  set(index: number, value: number): void {
    if (Number.isNaN(value)) {
      if (this.array) {
        if (index >= this.array.length) this.grow(index);
        this.array[index] = Number.NaN;
      }
      return;
    }
    if (!this.array) {
      this.array = new Float64Array(Math.max(this.initialCapacity, index + 1));
      if (index > 0) this.array.fill(Number.NaN, 0, index);
    } else if (index >= this.array.length) {
      this.grow(index);
    }
    this.allMissing = false;
    this.array[index] = value;
  }

  private grow(index: number): void {
    const previous = this.array!;
    const grown = new Float64Array(nextCapacity(previous.length, index));
    grown.set(previous);
    this.array = grown;
  }

  finish(length: number): Float64Array | null {
    if (this.allMissing || !this.array || length === 0) {
      this.array = null;
      return null;
    }
    const result = trimColumn(this.array, length);
    this.array = null;
    return result;
  }
}

class GrowableFlagColumn {
  private array: Uint8Array | null = null;
  private anyTrue = false;

  constructor(private readonly initialCapacity: number) {}

  set(index: number, value: number): void {
    if (value === 0) {
      if (this.array && index >= this.array.length) this.grow(index);
      return;
    }
    if (!this.array) {
      this.array = new Uint8Array(Math.max(this.initialCapacity, index + 1));
    } else if (index >= this.array.length) {
      this.grow(index);
    }
    this.anyTrue = true;
    this.array[index] = 1;
  }

  private grow(index: number): void {
    const previous = this.array!;
    const grown = new Uint8Array(nextCapacity(previous.length, index));
    grown.set(previous);
    this.array = grown;
  }

  finish(length: number): Uint8Array | null {
    if (!this.anyTrue || !this.array || length === 0) {
      this.array = null;
      return null;
    }
    const result = trimColumn(this.array, length);
    this.array = null;
    return result;
  }
}

interface StoredValueColumn {
  /** `null` when every row is missing (`undefined`). */
  indices: ValueIndexArray | null;
  /** Index 0 is always `undefined`; values live at 1..length-1. */
  dictionary: unknown[];
  /** Dictionary length when last built from scratch. */
  compactDictionarySize: number;
}

class GrowableValueColumn {
  readonly dictionary: unknown[];
  readonly compactDictionarySize: number;
  private indices: ValueIndexArray | null = null;
  private width: 1 | 2 | 4 = 1;
  private maxId = 255;
  private scalarIds: Map<unknown, number> | null = null;
  private listIds: Map<string, number> | null = null;

  constructor(private readonly initialCapacity: number, reused?: StoredValueColumn) {
    if (reused) {
      this.dictionary = reused.dictionary;
      this.compactDictionarySize = reused.compactDictionarySize;
      if (reused.indices) {
        const bpe = reused.indices.BYTES_PER_ELEMENT;
        this.width = bpe === 4 ? 4 : bpe === 2 ? 2 : 1;
        this.maxId = this.width === 4 ? 0x7fffffff : this.width === 2 ? 65_535 : 255;
        this.indices = this.allocate(initialCapacity, this.width);
      } else if (this.dictionary.length > 65_536) {
        this.width = 4;
        this.maxId = 0x7fffffff;
      } else if (this.dictionary.length > 256) {
        this.width = 2;
        this.maxId = 65_535;
      }
    } else {
      this.dictionary = [undefined];
      this.compactDictionarySize = 0;
      this.scalarIds = new Map();
      this.listIds = new Map();
    }
  }

  private initializeLookupMaps(): void {
    this.scalarIds = new Map();
    this.listIds = new Map();
    // A one-row delta must not build a map of every IP in the previous table.
    // For large columns, deduplicate only this delta. The next compaction
    // merges repeated values across builds when the dictionary grows by 25%.
    if (this.dictionary.length > REINDEX_DICTIONARY_LIMIT) return;
    for (let id = 1; id < this.dictionary.length; id += 1) {
      const entry = this.dictionary[id];
      if (Array.isArray(entry)) {
        const key = entry.join('\u0000');
        if (!this.listIds.has(key)) this.listIds.set(key, id);
      } else if (!this.scalarIds.has(entry)) {
        this.scalarIds.set(entry, id);
      }
    }
  }

  idOf(value: unknown): number {
    if (value === undefined || value === null) return 0;
    if (!this.scalarIds) this.initializeLookupMaps();
    if (Array.isArray(value)) {
      const key = value.join('\u0000');
      let id = this.listIds!.get(key);
      if (id === undefined) {
        id = this.dictionary.push(value) - 1;
        this.listIds!.set(key, id);
      }
      return id;
    }
    let id = this.scalarIds!.get(value);
    if (id === undefined) {
      id = this.dictionary.push(value) - 1;
      this.scalarIds!.set(value, id);
    }
    return id;
  }

  setValue(index: number, value: unknown): void {
    const id = this.idOf(value);
    this.setId(index, id);
  }

  copySharedId(index: number, id: number): void {
    if (this.indices && id <= this.maxId) {
      if (index >= this.indices.length) this.grow(index);
      this.indices[index] = id;
      return;
    }
    this.setId(index, id);
  }

  setId(index: number, id: number): void {
    if (id === 0) {
      if (this.indices && index >= this.indices.length) this.grow(index);
      return;
    }
    if (id > 65_535 && this.width < 4) this.widen(4, index);
    else if (id > 255 && this.width < 2) this.widen(2, index);

    if (!this.indices) {
      this.indices = this.allocate(Math.max(this.initialCapacity, index + 1), this.width);
    } else if (index >= this.indices.length) {
      this.grow(index);
    }
    this.indices[index] = id;
  }

  private allocate(capacity: number, width: 1 | 2 | 4): ValueIndexArray {
    if (width === 1) return new Uint8Array(capacity);
    if (width === 2) return new Uint16Array(capacity);
    return new Int32Array(capacity);
  }

  private widen(targetWidth: 2 | 4, index: number): void {
    this.width = targetWidth;
    this.maxId = targetWidth === 4 ? 0x7fffffff : 65_535;
    if (!this.indices) return;
    const capacity = index >= this.indices.length ? nextCapacity(this.indices.length, index) : this.indices.length;
    const grown = this.allocate(capacity, targetWidth);
    grown.set(this.indices);
    this.indices = grown;
  }

  private grow(index: number): void {
    const previous = this.indices!;
    const grown = this.allocate(nextCapacity(previous.length, index), this.width);
    grown.set(previous);
    this.indices = grown;
  }

  finish(length: number): StoredValueColumn {
    this.scalarIds = null;
    this.listIds = null;
    if (!this.indices || length === 0) {
      this.indices = null;
      return {
        indices: null,
        dictionary: this.dictionary,
        compactDictionarySize: this.compactDictionarySize || this.dictionary.length,
      };
    }
    const indices = trimColumn(this.indices, length);
    this.indices = null;
    return {
      indices,
      dictionary: this.dictionary,
      compactDictionarySize: this.compactDictionarySize || this.dictionary.length,
    };
  }
}

interface StoredIdColumn {
  /** >= 0 when every row has the same kind; -1 when `kinds` holds per-row kinds. */
  uniformKind: number;
  kinds: Uint8Array | null;
  nums: IdNumberArray | null;
  prefixes: string[];
  fallbacks: unknown[];
}

function readStoredId(column: StoredIdColumn, index: number): unknown {
  const kind = column.uniformKind >= 0 ? column.uniformKind : column.kinds![index];
  if (kind === ID_MISSING) return undefined;
  const num = column.nums![index];
  if (kind === ID_NUMBER) return num;
  if (kind === ID_INT_STRING) return String(num);
  if (kind === ID_FALLBACK) return column.fallbacks[num];
  return `${column.prefixes[kind - ID_PREFIX_BASE]}\u001f${num}`;
}

class GrowableIdColumn {
  /** -2 = no rows written yet; 0..255 = uniform kind; -1 = mixed kinds in `kinds`. */
  private uniformKind = -2;
  private kinds: Uint8Array | null = null;
  private nums: IdNumberArray | null = null;
  private isFloat = false;
  private readonly prefixes: string[] = [];
  private readonly prefixIds = new Map<string, number>();
  private readonly fallbacks: unknown[] = [];
  private readonly fallbackIds = new Map<unknown, number>();

  constructor(private readonly initialCapacity: number) {}

  setValue(index: number, value: unknown): void {
    if (value === undefined || value === null) {
      this.write(index, ID_MISSING, 0);
      return;
    }
    if (typeof value === 'number') {
      if (Number.isSafeInteger(value)) {
        this.write(index, ID_NUMBER, value);
      } else {
        this.writeFallback(index, value);
      }
      return;
    }
    if (typeof value === 'string') {
      const parsed = parseCanonicalSafeIntSlice(value, 0);
      if (!Number.isNaN(parsed)) {
        this.write(index, ID_INT_STRING, parsed);
        return;
      }
      const sep = value.indexOf('\u001f');
      if (sep > 0) {
        const suffix = parseCanonicalSafeIntSlice(value, sep + 1);
        if (!Number.isNaN(suffix)) {
          const prefix = value.slice(0, sep);
          const prefixKind = this.prefixKindOf(prefix);
          if (prefixKind !== -1) {
            this.write(index, prefixKind, suffix);
            return;
          }
        }
      }
      this.writeFallback(index, value);
      return;
    }
    this.writeFallback(index, value);
  }

  copyFrom(row: number, source: StoredIdColumn, sourceIndex: number): void {
    const kind = source.uniformKind >= 0 ? source.uniformKind : source.kinds![sourceIndex];
    if (kind === ID_MISSING) {
      this.write(row, ID_MISSING, 0);
      return;
    }
    const num = source.nums![sourceIndex];
    if (kind === ID_NUMBER || kind === ID_INT_STRING) {
      this.write(row, kind, num);
      return;
    }
    if (kind === ID_FALLBACK) {
      this.writeFallback(row, source.fallbacks[num]);
      return;
    }
    const prefix = source.prefixes[kind - ID_PREFIX_BASE];
    const mappedKind = this.prefixKindOf(prefix);
    if (mappedKind !== -1) {
      this.write(row, mappedKind, num);
    } else {
      this.writeFallback(row, `${prefix}\u001f${num}`);
    }
  }

  private prefixKindOf(prefix: string): number {
    let id = this.prefixIds.get(prefix);
    if (id === undefined) {
      if (this.prefixes.length >= MAX_ID_PREFIXES) return -1;
      id = this.prefixes.push(prefix) - 1;
      this.prefixIds.set(prefix, id);
    }
    return ID_PREFIX_BASE + id;
  }

  private writeFallback(index: number, value: unknown): void {
    let id = this.fallbackIds.get(value);
    if (id === undefined) {
      id = this.fallbacks.push(value) - 1;
      this.fallbackIds.set(value, id);
    }
    this.write(index, ID_FALLBACK, id);
  }

  private write(index: number, kind: number, num: number): void {
    if (this.uniformKind === -2) {
      this.uniformKind = kind;
    } else if (this.uniformKind >= 0 && this.uniformKind !== kind) {
      const capacity = Math.max(this.initialCapacity, index + 1);
      this.kinds = new Uint8Array(capacity);
      if (this.uniformKind !== 0 && index > 0) this.kinds.fill(this.uniformKind, 0, index);
      this.uniformKind = -1;
    }
    if (this.kinds) {
      if (index >= this.kinds.length) {
        const grown = new Uint8Array(nextCapacity(this.kinds.length, index));
        grown.set(this.kinds);
        this.kinds = grown;
      }
      this.kinds[index] = kind;
    }
    if (kind === ID_MISSING) {
      if (this.nums && index >= this.nums.length) this.growNums(index);
      return;
    }
    if (!this.isFloat && (num < INT32_MIN || num > INT32_MAX)) {
      this.promoteNumsToFloat(index);
    }
    if (!this.nums) {
      const capacity = Math.max(this.initialCapacity, index + 1);
      this.nums = this.isFloat ? new Float64Array(capacity) : new Int32Array(capacity);
    } else if (index >= this.nums.length) {
      this.growNums(index);
    }
    this.nums[index] = num;
  }

  private promoteNumsToFloat(index: number): void {
    this.isFloat = true;
    if (!this.nums) return;
    const capacity = index >= this.nums.length ? nextCapacity(this.nums.length, index) : this.nums.length;
    const grown = new Float64Array(capacity);
    grown.set(this.nums);
    this.nums = grown;
  }

  private growNums(index: number): void {
    const previous = this.nums!;
    const capacity = nextCapacity(previous.length, index);
    const grown = this.isFloat ? new Float64Array(capacity) : new Int32Array(capacity);
    grown.set(previous);
    this.nums = grown;
  }

  finish(length: number): StoredIdColumn {
    this.prefixIds.clear();
    this.fallbackIds.clear();
    if (length === 0 || this.uniformKind === -2 || this.uniformKind === ID_MISSING) {
      this.kinds = null;
      this.nums = null;
      return { uniformKind: ID_MISSING, kinds: null, nums: null, prefixes: [], fallbacks: [] };
    }
    const kinds = this.kinds ? trimColumn(this.kinds, length) : null;
    const nums = this.nums ? trimColumn(this.nums, length) : null;
    this.kinds = null;
    this.nums = null;
    return {
      uniformKind: this.uniformKind,
      kinds,
      nums,
      prefixes: this.prefixes,
      fallbacks: this.fallbacks,
    };
  }
}

interface IsoTimestampBinding {
  field: string;
  numberColumn: number;
}

interface StoredIsoColumn {
  numberColumn: number;
  overrides: Map<number, unknown> | null;
}

function resolveIsoBindings<T>(schema: RecordTableSchema<T>): IsoTimestampBinding[] {
  const spec = schema.isoTimestamps;
  if (!spec) return [];
  const numberIndex = new Map<string, number>();
  for (let column = 0; column < schema.numbers.length; column += 1) {
    numberIndex.set(schema.numbers[column], column);
  }
  const bindings: IsoTimestampBinding[] = [];
  for (const [field, numberField] of Object.entries(spec)) {
    if (!numberField) continue;
    const column = numberIndex.get(numberField as string);
    if (column === undefined) {
      throw new Error(`isoTimestamp field "${field}" references unknown number column "${String(numberField)}"`);
    }
    bindings.push({ field, numberColumn: column });
  }
  return bindings;
}

function readStoredIso(
  numberColumns: Array<Float64Array | null>,
  isoColumn: StoredIsoColumn,
  index: number,
): unknown {
  if (isoColumn.overrides && isoColumn.overrides.has(index)) {
    return isoColumn.overrides.get(index);
  }
  const numbers = numberColumns[isoColumn.numberColumn];
  if (!numbers) return undefined;
  const ts = numbers[index];
  return ts > 0 && Number.isFinite(ts) ? new Date(ts).toISOString() : undefined;
}

type FieldLocation = { kind: 'number' | 'flag' | 'value' | 'id' | 'iso'; column: number };

type RecordFactory<T> = (
  valueColumns: StoredValueColumn[],
  numberColumns: Array<Float64Array | null>,
  flagColumns: Array<Uint8Array | null>,
  idColumns: StoredIdColumn[],
  isoColumns: StoredIsoColumn[],
  readId: typeof readStoredId,
  readIso: typeof readStoredIso,
  index: number,
) => T;

const recordFactories = new WeakMap<object, RecordFactory<unknown>>();

/**
 * Compiles an object literal for the schema. Adding the fields one by one under
 * computed keys is several times slower for hundreds of thousands of records.
 */
function recordFactory<T>(schema: RecordTableSchema<T>): RecordFactory<T> {
  let factory = recordFactories.get(schema) as RecordFactory<T> | undefined;
  if (!factory) {
    const idFields = schema.ids || [];
    const isoBindings = resolveIsoBindings(schema);
    const fields = [
      ...schema.values.map((field, column) => (
        `${JSON.stringify(field)}: v[${column}].indices === null ? undefined : v[${column}].dictionary[v[${column}].indices[i]]`
      )),
      ...schema.numbers.map((field, column) => (
        `${JSON.stringify(field)}: n[${column}] === null || Number.isNaN(n[${column}][i]) ? undefined : n[${column}][i]`
      )),
      ...schema.flags.map((field, column) => (
        `${JSON.stringify(field)}: f[${column}] !== null && f[${column}][i] === 1`
      )),
      ...idFields.map((field, column) => (
        `${JSON.stringify(field)}: rid(id[${column}], i)`
      )),
      ...isoBindings.map(({ field }, column) => (
        `${JSON.stringify(field)}: riso(n, iso[${column}], i)`
      )),
    ];
    // The source is built only from the field names of a schema declared in code.
    factory = new Function(
      'v', 'n', 'f', 'id', 'iso', 'rid', 'riso', 'i',
      `return { ${fields.join(', ')} };`,
    ) as RecordFactory<T>;
    recordFactories.set(schema, factory);
  }
  return factory;
}

type RecordWriter<T> = (
  record: T,
  row: number,
  values: GrowableValueColumn[],
  numbers: GrowableNumberColumn[],
  flags: GrowableFlagColumn[],
  ids: GrowableIdColumn[],
  writeIso: (column: number, row: number, value: unknown, timestamp: number) => void,
) => void;

const recordWriters = new WeakMap<object, RecordWriter<unknown>>();

/** Compiles the row writer for the schema: direct property reads and no closures per field. */
function recordWriter<T>(schema: RecordTableSchema<T>): RecordWriter<T> {
  let writer = recordWriters.get(schema) as RecordWriter<T> | undefined;
  if (!writer) {
    const idFields = schema.ids || [];
    const isoBindings = resolveIsoBindings(schema);
    const lines = [
      ...schema.values.map((field, column) => `v[${column}].setValue(row, r[${JSON.stringify(field)}]);`),
      ...schema.numbers.map((field, column) => (
        `n[${column}].set(row, typeof r[${JSON.stringify(field)}] === 'number' ? r[${JSON.stringify(field)}] : Number.NaN);`
      )),
      ...schema.flags.map((field, column) => `f[${column}].set(row, r[${JSON.stringify(field)}] ? 1 : 0);`),
      ...idFields.map((field, column) => `id[${column}].setValue(row, r[${JSON.stringify(field)}]);`),
      ...isoBindings.map(({ field, numberColumn }, column) => {
        const numField = schema.numbers[numberColumn];
        return `wiso(${column}, row, r[${JSON.stringify(field)}], typeof r[${JSON.stringify(numField)}] === 'number' ? r[${JSON.stringify(numField)}] : Number.NaN);`;
      }),
    ];
    // The source is built only from the field names of a schema declared in code.
    writer = new Function('r', 'row', 'v', 'n', 'f', 'id', 'wiso', lines.join('\n')) as RecordWriter<T>;
    recordWriters.set(schema, writer as RecordWriter<unknown>);
  }
  return writer;
}

class StoredTable<T> implements RecordTable<T> {
  private readonly locations = new Map<string, FieldLocation>();
  private readonly createRecord: RecordFactory<T>;

  constructor(
    readonly schema: RecordTableSchema<T>,
    readonly length: number,
    readonly numberColumns: Array<Float64Array | null>,
    readonly flagColumns: Array<Uint8Array | null>,
    readonly valueColumns: StoredValueColumn[],
    readonly idColumns: StoredIdColumn[],
    readonly isoColumns: StoredIsoColumn[],
  ) {
    this.createRecord = recordFactory(schema);
    for (let column = 0; column < schema.numbers.length; column += 1) {
      this.locations.set(schema.numbers[column], { kind: 'number', column });
    }
    for (let column = 0; column < schema.flags.length; column += 1) {
      this.locations.set(schema.flags[column], { kind: 'flag', column });
    }
    for (let column = 0; column < schema.values.length; column += 1) {
      this.locations.set(schema.values[column], { kind: 'value', column });
    }
    const idFields = schema.ids || [];
    for (let column = 0; column < idFields.length; column += 1) {
      this.locations.set(idFields[column], { kind: 'id', column });
    }
    const isoBindings = resolveIsoBindings(schema);
    for (let column = 0; column < isoBindings.length; column += 1) {
      this.locations.set(isoBindings[column].field, { kind: 'iso', column });
    }
  }

  column<K extends keyof T & string>(field: K): (index: number) => T[K] {
    const location = this.locations.get(field);
    if (!location) throw new Error(`Unknown record field ${field}`);
    if (location.kind === 'number') {
      const values = this.numberColumns[location.column];
      if (!values) return () => undefined as T[K];
      return (index) => {
        const value = values[index];
        return (Number.isNaN(value) ? undefined : value) as T[K];
      };
    }
    if (location.kind === 'flag') {
      const values = this.flagColumns[location.column];
      if (!values) return () => false as T[K];
      return (index) => (values[index] === 1) as T[K];
    }
    if (location.kind === 'value') {
      const column = this.valueColumns[location.column];
      const indices = column.indices;
      if (!indices) return () => undefined as T[K];
      const dictionary = column.dictionary;
      return (index) => dictionary[indices[index]] as T[K];
    }
    if (location.kind === 'id') {
      const column = this.idColumns[location.column];
      if (column.uniformKind === ID_MISSING) return () => undefined as T[K];
      if (column.uniformKind === ID_NUMBER) {
        const nums = column.nums!;
        return (index) => nums[index] as T[K];
      }
      if (column.uniformKind === ID_INT_STRING) {
        const nums = column.nums!;
        return (index) => String(nums[index]) as T[K];
      }
      return (index) => readStoredId(column, index) as T[K];
    }
    const isoColumn = this.isoColumns[location.column];
    const numberColumns = this.numberColumns;
    return (index) => readStoredIso(numberColumns, isoColumn, index) as T[K];
  }

  get<K extends keyof T & string>(field: K, index: number): T[K] {
    const location = this.locations.get(field);
    if (!location) throw new Error(`Unknown record field ${field}`);
    if (location.kind === 'number') {
      const values = this.numberColumns[location.column];
      if (!values) return undefined as T[K];
      const value = values[index];
      return (Number.isNaN(value) ? undefined : value) as T[K];
    }
    if (location.kind === 'flag') {
      const values = this.flagColumns[location.column];
      return (values !== null && values[index] === 1) as T[K];
    }
    if (location.kind === 'value') {
      const column = this.valueColumns[location.column];
      return (column.indices === null ? undefined : column.dictionary[column.indices[index]]) as T[K];
    }
    if (location.kind === 'id') {
      return readStoredId(this.idColumns[location.column], index) as T[K];
    }
    return readStoredIso(this.numberColumns, this.isoColumns[location.column], index) as T[K];
  }

  at(index: number): T {
    return this.createRecord(
      this.valueColumns,
      this.numberColumns,
      this.flagColumns,
      this.idColumns,
      this.isoColumns,
      readStoredId,
      readStoredIso,
      index,
    );
  }
}

/** Builds a table row by row; `copy` carries rows over from another table without rebuilding them. */
export class RecordTableBuilder<T> {
  private length = 0;
  private readonly numberColumns: GrowableNumberColumn[];
  private readonly flagColumns: GrowableFlagColumn[];
  private readonly valueColumns: GrowableValueColumn[];
  private readonly idColumns: GrowableIdColumn[];
  private readonly isoBindings: IsoTimestampBinding[];
  private readonly isoOverrides: Array<Map<number, unknown> | null>;
  private readonly writeRecord: RecordWriter<T>;
  private readonly writeIso = (column: number, row: number, value: unknown, timestamp: number): void => {
    this.setIso(column, row, value, timestamp);
  };
  private lastCopySource: StoredTable<T> | null = null;
  private lastCopyRemaps: Array<Int32Array | null> | null = null;
  /** Per source table and column: maps source dictionary IDs to this builder's column dictionary IDs. */
  private readonly remaps = new Map<StoredTable<T>, Array<Int32Array | null>>();

  /**
   * Pass the table most rows will be copied from as `previous` to reuse its
   * column dictionaries. Appending leaves `previous` readable. A column
   * dictionary that has grown too far is rebuilt, dropping unused entries.
   */
  constructor(
    private readonly schema: RecordTableSchema<T>,
    previous?: RecordTable<T>,
    initialCapacity?: number,
  ) {
    const source = previous as StoredTable<T> | undefined;
    const capacity = Math.max(INITIAL_CAPACITY, initialCapacity ?? source?.length ?? INITIAL_CAPACITY);
    this.writeRecord = recordWriter(schema);
    this.isoBindings = resolveIsoBindings(schema);
    this.numberColumns = schema.numbers.map(() => new GrowableNumberColumn(capacity));
    this.flagColumns = schema.flags.map(() => new GrowableFlagColumn(capacity));
    this.valueColumns = schema.values.map((_, column) => {
      const prior = source?.valueColumns[column];
      const canReuse = prior
        && prior.dictionary.length <= Math.max(1, prior.compactDictionarySize) * MAX_DICTIONARY_GROWTH;
      return new GrowableValueColumn(capacity, canReuse ? prior : undefined);
    });
    this.idColumns = (schema.ids || []).map(() => new GrowableIdColumn(capacity));
    this.isoOverrides = this.isoBindings.map(() => null);
  }

  get size(): number {
    return this.length;
  }

  private setIso(column: number, row: number, value: unknown, timestamp: number): void {
    const hasPositiveTs = timestamp > 0 && Number.isFinite(timestamp);
    if (value === undefined || value === null) {
      if (hasPositiveTs) {
        (this.isoOverrides[column] ??= new Map()).set(row, undefined);
      }
      return;
    }
    if (typeof value === 'string' && hasPositiveTs && isCanonicalIsoForTimestamp(value, timestamp)) {
      return;
    }
    (this.isoOverrides[column] ??= new Map()).set(row, value);
  }

  add(record: T): void {
    this.writeRecord(
      record,
      this.length,
      this.valueColumns,
      this.numberColumns,
      this.flagColumns,
      this.idColumns,
      this.writeIso,
    );
    this.length += 1;
  }

  /** Appends row `index` of a table made by a builder with the same schema. */
  copy(table: RecordTable<T>, index: number): void {
    const source = table as StoredTable<T>;
    const row = this.length;
    let tableRemaps = source === this.lastCopySource ? this.lastCopyRemaps : this.remaps.get(source) ?? null;
    if (!tableRemaps) {
      tableRemaps = this.valueColumns.map((targetCol, column) => {
        const srcCol = source.valueColumns[column];
        if (!srcCol.indices || srcCol.dictionary === targetCol.dictionary) return null;
        return new Int32Array(srcCol.dictionary.length).fill(-1);
      });
      this.remaps.set(source, tableRemaps);
    }
    this.lastCopySource = source;
    this.lastCopyRemaps = tableRemaps;

    const valueColumns = this.valueColumns;
    const srcValueColumns = source.valueColumns;
    for (let column = 0; column < valueColumns.length; column += 1) {
      const srcCol = srcValueColumns[column];
      const srcIndices = srcCol.indices;
      if (!srcIndices) {
        valueColumns[column].setId(row, 0);
        continue;
      }
      const id = srcIndices[index];
      if (id === 0) {
        valueColumns[column].setId(row, 0);
        continue;
      }
      const remap = tableRemaps[column];
      if (!remap) {
        valueColumns[column].copySharedId(row, id);
        continue;
      }
      let mapped = remap[id];
      if (mapped === -1) {
        mapped = valueColumns[column].idOf(srcCol.dictionary[id]);
        remap[id] = mapped;
      }
      valueColumns[column].setId(row, mapped);
    }
    const numberColumns = this.numberColumns;
    const srcNumberColumns = source.numberColumns;
    for (let column = 0; column < numberColumns.length; column += 1) {
      const srcNumbers = srcNumberColumns[column];
      numberColumns[column].set(row, srcNumbers ? srcNumbers[index] : Number.NaN);
    }
    const flagColumns = this.flagColumns;
    const srcFlagColumns = source.flagColumns;
    for (let column = 0; column < flagColumns.length; column += 1) {
      const srcFlags = srcFlagColumns[column];
      flagColumns[column].set(row, srcFlags ? srcFlags[index] : 0);
    }
    const idColumns = this.idColumns;
    const srcIdColumns = source.idColumns;
    for (let column = 0; column < idColumns.length; column += 1) {
      idColumns[column].copyFrom(row, srcIdColumns[column], index);
    }
    const isoOverrides = this.isoOverrides;
    const srcIsoColumns = source.isoColumns;
    for (let column = 0; column < isoOverrides.length; column += 1) {
      const srcOverrides = srcIsoColumns[column].overrides;
      if (srcOverrides && srcOverrides.has(index)) {
        (isoOverrides[column] ??= new Map()).set(row, srcOverrides.get(index));
      }
    }
    this.length += 1;
  }

  build(): RecordTable<T> {
    this.remaps.clear();
    this.lastCopySource = null;
    this.lastCopyRemaps = null;
    return new StoredTable(
      this.schema,
      this.length,
      this.numberColumns.map((column) => column.finish(this.length)),
      this.flagColumns.map((column) => column.finish(this.length)),
      this.valueColumns.map((column) => column.finish(this.length)),
      this.idColumns.map((column) => column.finish(this.length)),
      this.isoBindings.map((binding, column) => ({
        numberColumn: binding.numberColumn,
        overrides: this.isoOverrides[column],
      })),
    );
  }
}
