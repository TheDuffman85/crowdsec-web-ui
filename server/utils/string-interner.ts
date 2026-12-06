export interface StringInterner {
  (value: string): string;
  (value: string | null | undefined): string | undefined;
  /** Shares one array between lists with the same items. The array must not be modified. */
  list: (values: readonly string[] | undefined) => string[] | undefined;
}

/**
 * Returns one shared copy of every distinct string. Rows read from SQLite carry a
 * separate copy of each repeated value (country, scenario, machine, ...), so keeping
 * many rows in memory is far cheaper when the copies are shared. Drop the interner
 * once a batch of rows is read; the shared strings stay alive through the rows.
 */
export function createStringInterner(): StringInterner {
  const strings = new Map<string, string>();
  const lists = new Map<string, string[]>();
  const intern = ((value: string | null | undefined) => {
    if (!value) return value || undefined;
    const shared = strings.get(value);
    if (shared !== undefined) return shared;
    strings.set(value, value);
    return value;
  }) as StringInterner;
  intern.list = (values) => {
    if (!values) return undefined;
    const key = values.join('\u0000');
    let shared = lists.get(key);
    if (!shared) lists.set(key, shared = values.map((value) => intern(value)));
    return shared;
  };
  return intern;
}
