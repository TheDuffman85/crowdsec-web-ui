/**
 * A read-only table of flat records kept in typed arrays instead of one heap object
 * per record. Large in-memory datasets (hundreds of thousands of rows) shrink to a
 * fraction of their size because every distinct value is stored once and each row
 * only holds numbers. `at()` rebuilds a plain record on demand.
 */
export interface RecordTableSchema<T> {
  /** Finite numbers; `undefined` is stored and returned as missing. */
  numbers: ReadonlyArray<keyof T & string>;
  /** Booleans. */
  flags: ReadonlyArray<keyof T & string>;
  /** Strings, numbers, string lists or missing values; each distinct value is stored once. */
  values: ReadonlyArray<keyof T & string>;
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

const MISSING = -1;
const INITIAL_CAPACITY = 1024;
/** How far a reused dictionary may grow, mostly with unused entries, before it is rebuilt. */
const MAX_DICTIONARY_GROWTH = 1.25;

type Column = Float64Array | Uint8Array | Int32Array;

class GrowableColumn<A extends Column> {
  array: A;

  constructor(private readonly create: (length: number) => A) {
    this.array = create(INITIAL_CAPACITY);
  }

  set(index: number, value: number): void {
    if (index >= this.array.length) {
      const grown = this.create(this.array.length * 2);
      grown.set(this.array);
      this.array = grown;
    }
    this.array[index] = value;
  }

  finish(length: number): A {
    return this.array.slice(0, length) as A;
  }
}

type FieldLocation = { kind: 'number' | 'flag' | 'value'; column: number };

type RecordFactory<T> = (
  dictionary: unknown[],
  values: Int32Array[],
  numbers: Float64Array[],
  flags: Uint8Array[],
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
    const fields = [
      ...schema.values.map((field, column) => (
        `${JSON.stringify(field)}: v[${column}][i] === ${MISSING} ? undefined : d[v[${column}][i]]`
      )),
      ...schema.numbers.map((field, column) => (
        `${JSON.stringify(field)}: Number.isNaN(n[${column}][i]) ? undefined : n[${column}][i]`
      )),
      ...schema.flags.map((field, column) => `${JSON.stringify(field)}: f[${column}][i] === 1`),
    ];
    // The source is built only from the field names of a schema declared in code.
    factory = new Function('d', 'v', 'n', 'f', 'i', `return { ${fields.join(', ')} };`) as RecordFactory<T>;
    recordFactories.set(schema, factory);
  }
  return factory;
}

type RecordWriter<T> = (
  record: T,
  row: number,
  idOf: (value: unknown) => number,
  values: Array<GrowableColumn<Int32Array>>,
  numbers: Array<GrowableColumn<Float64Array>>,
  flags: Array<GrowableColumn<Uint8Array>>,
) => void;

const recordWriters = new WeakMap<object, RecordWriter<unknown>>();

/** Compiles the row writer for the schema: direct property reads and no closures per field. */
function recordWriter<T>(schema: RecordTableSchema<T>): RecordWriter<T> {
  let writer = recordWriters.get(schema) as RecordWriter<T> | undefined;
  if (!writer) {
    const lines = [
      ...schema.values.map((field, column) => `v[${column}].set(row, idOf(r[${JSON.stringify(field)}]));`),
      ...schema.numbers.map((field, column) => (
        `n[${column}].set(row, typeof r[${JSON.stringify(field)}] === 'number' ? r[${JSON.stringify(field)}] : Number.NaN);`
      )),
      ...schema.flags.map((field, column) => `f[${column}].set(row, r[${JSON.stringify(field)}] ? 1 : 0);`),
    ];
    // The source is built only from the field names of a schema declared in code.
    writer = new Function('r', 'row', 'idOf', 'v', 'n', 'f', lines.join('\n')) as RecordWriter<T>;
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
    readonly numberColumns: Float64Array[],
    readonly flagColumns: Uint8Array[],
    readonly valueColumns: Int32Array[],
    readonly dictionary: unknown[],
    /** Dictionary size when it was last built from scratch. */
    readonly compactDictionarySize: number,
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
  }

  column<K extends keyof T & string>(field: K): (index: number) => T[K] {
    const location = this.locations.get(field);
    if (!location) throw new Error(`Unknown record field ${field}`);
    if (location.kind === 'number') {
      const values = this.numberColumns[location.column];
      return (index) => {
        const value = values[index];
        return (Number.isNaN(value) ? undefined : value) as T[K];
      };
    }
    if (location.kind === 'flag') {
      const values = this.flagColumns[location.column];
      return (index) => (values[index] === 1) as T[K];
    }
    const ids = this.valueColumns[location.column];
    const dictionary = this.dictionary;
    return (index) => {
      const id = ids[index];
      return (id === MISSING ? undefined : dictionary[id]) as T[K];
    };
  }

  get<K extends keyof T & string>(field: K, index: number): T[K] {
    const location = this.locations.get(field);
    if (!location) throw new Error(`Unknown record field ${field}`);
    if (location.kind === 'number') {
      const value = this.numberColumns[location.column][index];
      return (Number.isNaN(value) ? undefined : value) as T[K];
    }
    if (location.kind === 'flag') return (this.flagColumns[location.column][index] === 1) as T[K];
    const id = this.valueColumns[location.column][index];
    return (id === MISSING ? undefined : this.dictionary[id]) as T[K];
  }

  at(index: number): T {
    return this.createRecord(this.dictionary, this.valueColumns, this.numberColumns, this.flagColumns, index);
  }
}

/** Builds a table row by row; `copy` carries rows over from another table without rebuilding them. */
export class RecordTableBuilder<T> {
  private length = 0;
  private readonly numberColumns: Array<GrowableColumn<Float64Array>>;
  private readonly flagColumns: Array<GrowableColumn<Uint8Array>>;
  private readonly valueColumns: Array<GrowableColumn<Int32Array>>;
  private readonly dictionary: unknown[];
  /** Table whose dictionary this builder appends to, so its rows copy without lookups. */
  private readonly extended?: StoredTable<T>;
  private readonly writeRecord: RecordWriter<T>;
  private readonly lookupId = (value: unknown): number => this.idOf(value);
  private readonly scalarIds = new Map<unknown, number>();
  private readonly listIds = new Map<string, number>();
  /** Per source table: where each of its dictionary entries lives in this one. */
  private readonly remaps = new Map<StoredTable<T>, Int32Array>();

  /**
   * Pass the table most rows will be copied from as `previous` to reuse its
   * dictionary. Appending leaves `previous` readable. A dictionary that has grown
   * too far is not reused, which drops the entries no row refers to anymore.
   */
  constructor(private readonly schema: RecordTableSchema<T>, previous?: RecordTable<T>) {
    const source = previous as StoredTable<T> | undefined;
    if (source && source.dictionary.length <= source.compactDictionarySize * MAX_DICTIONARY_GROWTH) {
      this.extended = source;
    }
    this.writeRecord = recordWriter(schema);
    this.dictionary = this.extended?.dictionary ?? [];
    this.numberColumns = schema.numbers.map(() => new GrowableColumn((size) => new Float64Array(size)));
    this.flagColumns = schema.flags.map(() => new GrowableColumn((size) => new Uint8Array(size)));
    this.valueColumns = schema.values.map(() => new GrowableColumn((size) => new Int32Array(size)));
  }

  get size(): number {
    return this.length;
  }

  private idOf(value: unknown): number {
    if (value === undefined || value === null) return MISSING;
    if (Array.isArray(value)) {
      const key = value.join('\u0000');
      let id = this.listIds.get(key);
      if (id === undefined) {
        id = this.dictionary.push(value) - 1;
        this.listIds.set(key, id);
      }
      return id;
    }
    let id = this.scalarIds.get(value);
    if (id === undefined) {
      id = this.dictionary.push(value) - 1;
      this.scalarIds.set(value, id);
    }
    return id;
  }

  add(record: T): void {
    this.writeRecord(record, this.length, this.lookupId, this.valueColumns, this.numberColumns, this.flagColumns);
    this.length += 1;
  }

  /** Appends row `index` of a table made by a builder with the same schema. */
  copy(table: RecordTable<T>, index: number): void {
    const source = table as StoredTable<T>;
    const row = this.length;
    // Tables sharing this dictionary already use the right ids.
    const sharesDictionary = source.dictionary === this.dictionary;
    let remap = this.remaps.get(source);
    if (!sharesDictionary && !remap) {
      remap = new Int32Array(source.dictionary.length).fill(MISSING - 1);
      this.remaps.set(source, remap);
    }
    for (let column = 0; column < this.valueColumns.length; column += 1) {
      const id = source.valueColumns[column][index];
      if (sharesDictionary || id === MISSING) {
        this.valueColumns[column].set(row, id);
        continue;
      }
      let mapped = remap![id];
      if (mapped === MISSING - 1) {
        mapped = this.idOf(source.dictionary[id]);
        remap![id] = mapped;
      }
      this.valueColumns[column].set(row, mapped);
    }
    for (let column = 0; column < this.numberColumns.length; column += 1) {
      this.numberColumns[column].set(row, source.numberColumns[column][index]);
    }
    for (let column = 0; column < this.flagColumns.length; column += 1) {
      this.flagColumns[column].set(row, source.flagColumns[column][index]);
    }
    this.length += 1;
  }

  build(): RecordTable<T> {
    return new StoredTable(
      this.schema,
      this.length,
      this.numberColumns.map((column) => column.finish(this.length)),
      this.flagColumns.map((column) => column.finish(this.length)),
      this.valueColumns.map((column) => column.finish(this.length)),
      this.dictionary,
      this.extended?.compactDictionarySize ?? this.dictionary.length,
    );
  }
}
