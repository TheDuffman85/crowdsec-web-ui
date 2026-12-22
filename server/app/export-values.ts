import type { AlertRecord, DecisionListItem, SlimAlert } from '../../shared/contracts';
import type { AlertExportField, DecisionExportField } from '../../shared/export';
import { resolveMachineName } from '../../shared/machine';
import { isUnspecifiedSourceAddress } from '../../shared/source';

/** A flat value, a list of them, or (JSON only) nested data. */
export type ExportValue = unknown;

export interface AlertExportRow {
  item: SlimAlert;
  /** The cached record, for the nested data the list item leaves out. */
  record: AlertRecord;
}

function isoTime(value: string | undefined): string | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : value;
}

/** Drops the placeholder the decision list shows for a missing value. */
function known(value: string | undefined): string | null {
  return value && value !== 'Unknown' ? value : null;
}

function targetsOf(record: { targets?: string[]; target?: string | null }): string[] {
  if (record.targets && record.targets.length > 0) return record.targets;
  return record.target ? [record.target] : [];
}

/** The address the table shows: the first real one, never a blocklist importer's placeholder. */
function alertSource(source: SlimAlert['source']): string | null {
  return [source?.ip, source?.value, source?.range]
    .find((value) => typeof value === 'string' && value.length > 0 && !isUnspecifiedSourceAddress(value)) ?? null;
}

export const ALERT_EXPORT_VALUES: Record<AlertExportField, (row: AlertExportRow) => ExportValue> = {
  id: ({ item }) => item.id,
  instance: ({ item }) => item.instance_name,
  instance_id: ({ item }) => item.instance_id,
  created_at: ({ item }) => isoTime(item.created_at),
  ended_at: ({ item }) => isoTime(item.stop_at),
  scenario: ({ item }) => item.scenario,
  message: ({ item }) => item.message,
  kind: ({ item }) => item.kind,
  source: ({ item }) => alertSource(item.source),
  source_range: ({ item }) => (isUnspecifiedSourceAddress(item.source?.range) ? null : item.source?.range),
  country: ({ item }) => item.source?.cn,
  region: ({ item }) => item.source?.region,
  city: ({ item }) => item.source?.city,
  as_name: ({ item }) => item.source?.as_name,
  as_number: ({ item }) => item.source?.as_number,
  targets: ({ item }) => targetsOf(item),
  machine: ({ item }) => resolveMachineName(item),
  origins: ({ item }) => item.decision_summary?.origins ?? [],
  events_count: ({ item }) => item.events_count,
  active_decisions: ({ item }) => item.decision_summary?.active_count ?? 0,
  expired_decisions: ({ item }) => item.decision_summary?.expired_count ?? 0,
  simulated: ({ item }) => item.simulated === true,
  events: ({ record }) => record.events ?? [],
  meta: ({ record }) => record.meta ?? [],
};

export const DECISION_EXPORT_VALUES: Record<DecisionExportField, (item: DecisionListItem) => ExportValue> = {
  id: (item) => item.id,
  instance: (item) => item.instance_name,
  instance_id: (item) => item.instance_id,
  created_at: (item) => isoTime(item.created_at),
  scenario: (item) => item.scenario,
  message: (item) => item.message,
  kind: (item) => item.kind,
  source: (item) => item.value,
  country: (item) => known(item.detail.country),
  region: (item) => item.detail.region,
  city: (item) => item.detail.city,
  as_name: (item) => known(item.detail.as),
  action: (item) => item.detail.type,
  expires_at: (item) => isoTime(item.detail.expiration),
  expired: (item) => item.expired,
  duplicate: (item) => item.is_duplicate,
  targets: (item) => targetsOf(item.detail),
  machine: (item) => resolveMachineName(item) ?? item.machine,
  origin: (item) => item.detail.origin,
  alert_id: (item) => item.detail.alert_id,
  simulated: (item) => item.simulated === true,
};

/**
 * One CSV cell (RFC 4180). Lists are joined with ` | `.
 *
 * Scenarios, targets, and messages can hold text an attacker chose, so text that a spreadsheet
 * would run as a formula gets a leading apostrophe, which makes it plain text there.
 */
export function toCsvCell(value: ExportValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  let text = Array.isArray(value) ? value.join(' | ') : String(value);
  if (/^[=+\-@\t\r\n]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsvLine(values: ExportValue[]): string {
  return `${values.map(toCsvCell).join(',')}\r\n`;
}
