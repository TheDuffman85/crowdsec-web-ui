import type { TableColumnId } from './contracts';

/** The pages whose filtered rows can be exported. */
export type ExportPage = 'alerts' | 'decisions';

export const EXPORT_FORMATS = ['csv', 'json'] as const;
export type ExportFormat = typeof EXPORT_FORMATS[number];

export interface ExportFieldDefinition {
  /** Name in the `fields` parameter, the CSV header, and the JSON items. Part of the API: do not rename. */
  id: string;
  labelKey: string;
  /** Table column that shows the field: the field is preselected while that column is visible. */
  column?: TableColumnId;
  /** Nested data, which has no flat CSV form. */
  jsonOnly?: true;
}

export const EXPORT_FIELDS = {
  alerts: [
    { id: 'id', labelKey: 'tableColumns.id', column: 'id' },
    { id: 'instance', labelKey: 'tableColumns.instance', column: 'instance' },
    { id: 'instance_id', labelKey: 'components.export.fieldInstanceId' },
    { id: 'created_at', labelKey: 'tableColumns.time', column: 'time' },
    { id: 'ended_at', labelKey: 'components.export.fieldEndedAt' },
    { id: 'scenario', labelKey: 'tableColumns.scenario', column: 'scenario' },
    { id: 'message', labelKey: 'tableColumns.message', column: 'message' },
    { id: 'kind', labelKey: 'tableColumns.kind', column: 'kind' },
    { id: 'source', labelKey: 'tableColumns.source', column: 'source' },
    { id: 'source_range', labelKey: 'components.export.fieldSourceRange' },
    { id: 'country', labelKey: 'tableColumns.country', column: 'country' },
    { id: 'region', labelKey: 'tableColumns.region', column: 'region' },
    { id: 'city', labelKey: 'tableColumns.city', column: 'city' },
    { id: 'as_name', labelKey: 'tableColumns.as', column: 'as' },
    { id: 'as_number', labelKey: 'components.export.fieldAsNumber' },
    { id: 'targets', labelKey: 'tableColumns.target', column: 'target' },
    { id: 'machine', labelKey: 'tableColumns.machine', column: 'machine' },
    { id: 'origins', labelKey: 'tableColumns.origin', column: 'origin' },
    { id: 'events_count', labelKey: 'components.export.fieldEventsCount' },
    { id: 'active_decisions', labelKey: 'components.export.fieldActiveDecisions', column: 'decisions' },
    { id: 'expired_decisions', labelKey: 'components.export.fieldExpiredDecisions', column: 'decisions' },
    { id: 'simulated', labelKey: 'components.export.fieldSimulated' },
    { id: 'events', labelKey: 'components.export.fieldEvents', jsonOnly: true },
    { id: 'meta', labelKey: 'components.export.fieldContext', jsonOnly: true },
  ],
  decisions: [
    { id: 'id', labelKey: 'tableColumns.id', column: 'id' },
    { id: 'instance', labelKey: 'tableColumns.instance', column: 'instance' },
    { id: 'instance_id', labelKey: 'components.export.fieldInstanceId' },
    { id: 'created_at', labelKey: 'tableColumns.time', column: 'time' },
    { id: 'scenario', labelKey: 'tableColumns.scenario', column: 'scenario' },
    { id: 'message', labelKey: 'tableColumns.message', column: 'message' },
    { id: 'kind', labelKey: 'tableColumns.kind', column: 'kind' },
    { id: 'source', labelKey: 'tableColumns.source', column: 'source' },
    { id: 'country', labelKey: 'tableColumns.country', column: 'country' },
    { id: 'region', labelKey: 'tableColumns.region', column: 'region' },
    { id: 'city', labelKey: 'tableColumns.city', column: 'city' },
    { id: 'as_name', labelKey: 'tableColumns.as', column: 'as' },
    { id: 'action', labelKey: 'tableColumns.action', column: 'action' },
    { id: 'expires_at', labelKey: 'tableColumns.expiration', column: 'expiration' },
    { id: 'expired', labelKey: 'components.export.fieldExpired' },
    { id: 'duplicate', labelKey: 'components.export.fieldDuplicate' },
    { id: 'targets', labelKey: 'tableColumns.target', column: 'target' },
    { id: 'machine', labelKey: 'tableColumns.machine', column: 'machine' },
    { id: 'origin', labelKey: 'tableColumns.origin', column: 'origin' },
    { id: 'alert_id', labelKey: 'tableColumns.alert', column: 'alert' },
    { id: 'simulated', labelKey: 'components.export.fieldSimulated' },
  ],
} as const satisfies Record<ExportPage, readonly ExportFieldDefinition[]>;

export type AlertExportField = typeof EXPORT_FIELDS.alerts[number]['id'];
export type DecisionExportField = typeof EXPORT_FIELDS.decisions[number]['id'];

/** The fields a page offers for a format, in export order. */
export function getExportFields(page: ExportPage, format: ExportFormat): ExportFieldDefinition[] {
  const fields: readonly ExportFieldDefinition[] = EXPORT_FIELDS[page];
  return fields.filter((field) => format === 'json' || !field.jsonOnly);
}
