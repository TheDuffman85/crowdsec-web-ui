import type { RecordTable, RecordTableSchema } from '../utils/record-table';
import type { DashboardAlertStatsRecord, DashboardDecisionStatsRecord } from './types';

type SchemaFields<S> =
  | (S extends { numbers: ReadonlyArray<infer K> } ? K : never)
  | (S extends { flags: ReadonlyArray<infer K> } ? K : never)
  | (S extends { values: ReadonlyArray<infer K> } ? K : never)
  | (S extends { ids: ReadonlyArray<infer K> } ? K : never)
  | (S extends { isoTimestamps: infer M } ? keyof M : never);

/**
 * Returns a schema only if it names every field of `T`. A table silently drops
 * unlisted fields, so leaving one out fails the type check and names it.
 */
function completeSchema<T>() {
  return <const S extends RecordTableSchema<T>>(
    schema: S & Record<Exclude<keyof T, SchemaFields<S>>, 'missing from the schema'>,
  ): RecordTableSchema<T> => schema;
}

/** Each field must appear in exactly one group. */
export const dashboardAlertRecordSchema = completeSchema<DashboardAlertStatsRecord>()({
  numbers: ['timestamp', 'latitude', 'longitude'],
  flags: ['simulated'],
  ids: ['internalId', 'id'],
  isoTimestamps: { createdAt: 'timestamp' },
  values: [
    'instanceId', 'country', 'region', 'city', 'scenario', 'kind',
    'asName', 'ip', 'sourceValue', 'sourceRange', 'target', 'targets', 'machine', 'machineId',
    'machineAlias', 'origins',
  ],
});

export const dashboardDecisionRecordSchema = completeSchema<DashboardDecisionStatsRecord>()({
  numbers: ['timestamp', 'stopTimestamp'],
  flags: ['isDuplicate', 'simulated'],
  ids: ['internalId', 'id', 'alertId'],
  isoTimestamps: { createdAt: 'timestamp', stopAt: 'stopTimestamp' },
  values: [
    'instanceId', 'value', 'country', 'region',
    'city', 'scenario', 'asName', 'target', 'targets', 'type', 'origin', 'machine', 'machineId',
    'machineAlias', 'duration',
  ],
});

// Each immutable Combined table gets at most one row number per record.
// Replacement tables (including deltas) automatically get fresh offsets.
const rowsByInstance = new WeakMap<object, Promise<Map<string, Uint32Array>>>();
/** Rows grouped between pauses, so a 1M-row table never holds the event loop for long. */
const GROUPING_YIELD_INTERVAL = 25_000;
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

async function groupRowsByInstance<T extends { instanceId: string }>(
  table: RecordTable<T>,
): Promise<Map<string, Uint32Array>> {
  const instanceAt = table.column('instanceId');
  const counts = new Map<string, number>();
  for (let row = 0; row < table.length; row += 1) {
    if (row > 0 && row % GROUPING_YIELD_INTERVAL === 0) await yieldToEventLoop();
    const id = instanceAt(row);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const groups = new Map<string, Uint32Array>();
  for (const [id, count] of counts) groups.set(id, new Uint32Array(count));
  for (let row = table.length - 1, done = 0; row >= 0; row -= 1, done += 1) {
    if (done > 0 && done % GROUPING_YIELD_INTERVAL === 0) await yieldToEventLoop();
    const id = instanceAt(row);
    const position = counts.get(id)! - 1;
    counts.set(id, position);
    groups.get(id)![position] = row;
  }
  return groups;
}

/**
 * A read-only view, in the same order as the Combined table. The first call
 * per table groups its rows in slices; concurrent callers share that work.
 */
export async function dashboardInstanceTable<T extends { instanceId: string }>(
  table: RecordTable<T>,
  instanceId: string,
): Promise<RecordTable<T>> {
  let pending = rowsByInstance.get(table);
  if (!pending) {
    pending = groupRowsByInstance(table);
    rowsByInstance.set(table, pending);
    // Let a later request retry instead of caching a failure.
    pending.catch(() => rowsByInstance.delete(table));
  }
  const rows = (await pending).get(instanceId) ?? new Uint32Array();
  return {
    length: rows.length,
    at: (index) => table.at(rows[index]),
    get: (field, index) => table.get(field, rows[index]),
    column(field) {
      const read = table.column(field);
      return (index) => read(rows[index]);
    },
  };
}
