import type { RecordTableSchema } from '../utils/record-table';
import type { DashboardAlertStatsRecord, DashboardDecisionStatsRecord } from './types';

/** Every field of the dashboard records must appear in exactly one group. */
export const dashboardAlertRecordSchema: RecordTableSchema<DashboardAlertStatsRecord> = {
  numbers: ['timestamp', 'latitude', 'longitude'],
  flags: ['simulated'],
  values: [
    'internalId', 'id', 'instanceId', 'createdAt', 'country', 'region', 'city', 'scenario', 'kind',
    'asName', 'ip', 'sourceValue', 'sourceRange', 'target', 'targets', 'machine', 'machineId',
    'machineAlias', 'origins',
  ],
};

export const dashboardDecisionRecordSchema: RecordTableSchema<DashboardDecisionStatsRecord> = {
  numbers: ['timestamp', 'stopTimestamp'],
  flags: ['isDuplicate', 'simulated'],
  values: [
    'internalId', 'id', 'instanceId', 'alertId', 'createdAt', 'stopAt', 'value', 'country', 'region',
    'city', 'scenario', 'asName', 'target', 'targets', 'type', 'origin', 'machine', 'machineId',
    'machineAlias', 'duration',
  ],
};
