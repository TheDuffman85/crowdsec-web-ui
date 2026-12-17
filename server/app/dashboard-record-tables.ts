import type { RecordTableSchema } from '../utils/record-table';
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
