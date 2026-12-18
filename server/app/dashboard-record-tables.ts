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
const rowsByInstance = new WeakMap<object, Map<string, Uint32Array>>();

/** A read-only view, in the same order as the Combined table. */
export function dashboardInstanceTable<T extends { instanceId: string }>(
  table: RecordTable<T>,
  instanceId: string,
): RecordTable<T> {
  let groups = rowsByInstance.get(table);
  if (!groups) {
    const instanceAt = table.column('instanceId');
    const counts = new Map<string, number>();
    for (let row = 0; row < table.length; row += 1) {
      const id = instanceAt(row);
      counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    groups = new Map();
    for (const [id, count] of counts) groups.set(id, new Uint32Array(count));
    for (let row = table.length - 1; row >= 0; row -= 1) {
      const id = instanceAt(row);
      const position = counts.get(id)! - 1;
      counts.set(id, position);
      groups.get(id)![position] = row;
    }
    rowsByInstance.set(table, groups);
  }
  const rows = groups.get(instanceId) ?? new Uint32Array();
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
