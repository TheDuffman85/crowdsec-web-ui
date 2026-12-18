import type { DecisionListItem, SlimAlert } from '../../shared/contracts';
import type { RecordTable } from '../utils/record-table';
import type { DashboardAlertStatsRecord, DashboardDecisionStatsRecord } from './types';

// Each scan owns one view. The compiled predicates read it synchronously and
// never retain it, so only fields used by the query need to be decoded.
export function createDashboardAlertSearch(
  table: RecordTable<DashboardAlertStatsRecord>,
  instanceNames: ReadonlyMap<string, string>,
  predicate: (alert: SlimAlert) => boolean,
) {
  let row = 0;
  const alert: SlimAlert = {
    get id() { return table.get('id', row); },
    get instance_id() { return table.get('instanceId', row); },
    get instance_name() { return instanceNames.get(table.get('instanceId', row)); },
    get created_at() { return table.get('createdAt', row); },
    get scenario() { return table.get('scenario', row); },
    get kind() { return table.get('kind', row); },
    get machine_id() { return table.get('machineId', row); },
    get machine_alias() { return table.get('machineAlias', row) || table.get('machine', row); },
    source: {
      get ip() { return table.get('ip', row); },
      get value() { return table.get('sourceValue', row); },
      get range() { return table.get('sourceRange', row); },
      get cn() { return table.get('country', row); },
      get region() { return table.get('region', row); },
      get city() { return table.get('city', row); },
      get as_name() { return table.get('asName', row); },
    },
    get target() { return table.get('target', row); },
    get targets() { return table.get('targets', row); },
    meta_search: '',
    get decisions() {
      return (table.get('origins', row) || []).map((origin, id) => ({ id, origin }));
    },
    get simulated() { return table.get('simulated', row); },
  };
  return (index: number): boolean => {
    row = index;
    return predicate(alert);
  };
}

export function createDashboardDecisionSearch(
  table: RecordTable<DashboardDecisionStatsRecord>,
  instanceNames: ReadonlyMap<string, string>,
  alertKinds: ReadonlyMap<string, string> | null,
  now: number,
  predicate: (decision: DecisionListItem) => boolean,
) {
  let row = 0;
  const decision: DecisionListItem = {
    get id() { return table.get('id', row); },
    get instance_id() { return table.get('instanceId', row); },
    get instance_name() { return instanceNames.get(table.get('instanceId', row)); },
    get created_at() { return table.get('createdAt', row); },
    get machine() { return table.get('machine', row); },
    get machine_id() { return table.get('machineId', row); },
    get machine_alias() { return table.get('machineAlias', row); },
    get scenario() { return table.get('scenario', row); },
    get kind() {
      const alertId = table.get('alertId', row);
      return alertId === undefined ? undefined : alertKinds?.get(`${table.get('instanceId', row)}\u0000${alertId}`);
    },
    get value() { return table.get('value', row); },
    get expired() { return table.get('stopTimestamp', row) <= now; },
    get is_duplicate() { return table.get('isDuplicate', row); },
    get simulated() { return table.get('simulated', row); },
    detail: {
      get origin() { return table.get('origin', row) || ''; },
      get type() { return table.get('type', row); },
      get reason() { return table.get('scenario', row); },
      get action() { return table.get('type', row); },
      get country() { return table.get('country', row); },
      get city() { return table.get('city', row); },
      get region() { return table.get('region', row); },
      get as() { return table.get('asName', row); },
      get duration() { return table.get('duration', row); },
      get expiration() { return table.get('stopAt', row); },
      get alert_id() { return table.get('alertId', row); },
      get target() { return table.get('target', row); },
      get targets() { return table.get('targets', row); },
      get simulated() { return table.get('simulated', row); },
    },
  };
  return (index: number): boolean => {
    row = index;
    return predicate(decision);
  };
}
