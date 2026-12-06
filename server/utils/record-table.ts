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
}

const MISSING = -1;
const INITIAL_CAPACITY = 1024;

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

class StoredTable<T> implements RecordTable<T> {
  private readonly locations = new Map<string, FieldLocation>();

  constructor(
    readonly schema: RecordTableSchema<T>,
    readonly length: number,
    readonly numberColumns: Float64Array[],
    readonly flagColumns: Uint8Array[],
    readonly valueColumns: Int32Array[],
    readonly dictionary: unknown[],
  ) {
    schema.numbers.forEach((field, column) => this.locations.set(field, { kind: 'number', column }));
    schema.flags.forEach((field, column) => this.locations.set(field, { kind: 'flag', column }));
    schema.values.forEach((field, column) => this.locations.set(field, { kind: 'value', column }));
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
    const record: Record<string, unknown> = {};
    const { numbers, flags, values } = this.schema;
    for (let column = 0; column < values.length; column += 1) {
      const id = this.valueColumns[column][index];
      record[values[column]] = id === MISSING ? undefined : this.dictionary[id];
    }
    for (let column = 0; column < numbers.length; column += 1) {
      const value = this.numberColumns[column][index];
      record[numbers[column]] = Number.isNaN(value) ? undefined : value;
    }
    for (let column = 0; column < flags.length; column += 1) {
      record[flags[column]] = this.flagColumns[column][index] === 1;
    }
    return record as T;
  }
}

/** Builds a table row by row; `copy` carries rows over from another table without rebuilding them. */
export class RecordTableBuilder<T> {
  private length = 0;
  private readonly numberColumns: Array<GrowableColumn<Float64Array>>;
  private readonly flagColumns: Array<GrowableColumn<Uint8Array>>;
  private readonly valueColumns: Array<GrowableColumn<Int32Array>>;
  private readonly dictionary: unknown[] = [];
  private readonly scalarIds = new Map<unknown, number>();
  private readonly listIds = new Map<string, number>();
  /** Per source table: where each of its dictionary entries lives in this one. */
  private readonly remaps = new Map<StoredTable<T>, Int32Array>();

  constructor(private readonly schema: RecordTableSchema<T>) {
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
    const row = this.length;
    const source = record as Record<string, unknown>;
    this.schema.values.forEach((field, column) => {
      this.valueColumns[column].set(row, this.idOf(source[field]));
    });
    this.schema.numbers.forEach((field, column) => {
      const value = source[field];
      this.numberColumns[column].set(row, typeof value === 'number' ? value : Number.NaN);
    });
    this.schema.flags.forEach((field, column) => {
      this.flagColumns[column].set(row, source[field] ? 1 : 0);
    });
    this.length += 1;
  }

  /** Appends row `index` of a table made by a builder with the same schema. */
  copy(table: RecordTable<T>, index: number): void {
    const source = table as StoredTable<T>;
    let remap = this.remaps.get(source);
    if (!remap) {
      remap = new Int32Array(source.dictionary.length).fill(MISSING - 1);
      this.remaps.set(source, remap);
    }
    const row = this.length;
    for (let column = 0; column < this.valueColumns.length; column += 1) {
      const id = source.valueColumns[column][index];
      if (id === MISSING) {
        this.valueColumns[column].set(row, MISSING);
        continue;
      }
      let mapped = remap[id];
      if (mapped === MISSING - 1) {
        mapped = this.idOf(source.dictionary[id]);
        remap[id] = mapped;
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
    );
  }
}
