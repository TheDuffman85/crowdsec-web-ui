import type { RecordTableSchema } from '../utils/record-table';
import type { DashboardAlertStatsRecord, DashboardDecisionStatsRecord } from './types';

/**
 * Returns a schema only if it names every field of `T`. A table silently drops
 * unlisted fields, so leaving one out fails the type check and names it.
 */
function completeSchema<T>() {
  return <const S extends RecordTableSchema<T>>(
    schema: S & Record<Exclude<keyof T, S['numbers' | 'flags' | 'values'][number]>, 'missing from the schema'>,
  ): RecordTableSchema<T> => schema;
}

/** Each field must appear in exactly one group. */
export const dashboardAlertRecordSchema = completeSchema<DashboardAlertStatsRecord>()({
  numbers: ['timestamp', 'latitude', 'longitude'],
  flags: ['simulated'],
  values: [
    'internalId', 'id', 'instanceId', 'createdAt', 'country', 'region', 'city', 'scenario', 'kind',
    'asName', 'ip', 'sourceValue', 'sourceRange', 'target', 'targets', 'machine', 'machineId',
    'machineAlias', 'origins',
  ],
});

export const dashboardDecisionRecordSchema = completeSchema<DashboardDecisionStatsRecord>()({
  numbers: ['timestamp', 'stopTimestamp'],
  flags: ['isDuplicate', 'simulated'],
  values: [
    'internalId', 'id', 'instanceId', 'alertId', 'createdAt', 'stopAt', 'value', 'country', 'region',
    'city', 'scenario', 'asName', 'target', 'targets', 'type', 'origin', 'machine', 'machineId',
    'machineAlias', 'duration',
  ],
});
