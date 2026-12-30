import type { Hono } from 'hono';
import type { AlertRecord, DecisionListItem, SlimAlert } from '../../shared/contracts';
import { EXPORT_FORMATS, getExportFields, type ExportFormat, type ExportPage } from '../../shared/export';
import { compileAlertSearch, compileDecisionSearch, type SearchNode } from '../../shared/search';
import type { AuditLogger } from '../audit-log';
import type { RuntimeConfig } from '../config';
import { QueryWorkerTimeoutError } from '../query-worker-client';
import { createExportResponse, createJsonArrayWriter, exportFileName } from './export-stream';
import { ALERT_EXPORT_VALUES, DECISION_EXPORT_VALUES, toCsvLine, type ExportValue } from './export-values';
import type { InstanceAccess } from './instance-access';
import { getLongestLookback } from './lookback';
import { getAlertListFilters, getDecisionListFilters, toSearchErrorResponse } from './request-parsing';
import type { AlertExportKey, AlertListFilters, DecisionListFilters } from './types';

type HonoContext = any;
type Middleware = (context: HonoContext, next: () => Promise<void>) => Promise<Response | void>;

/** Rows read from SQLite per step of the stream. */
export const FILTERED_EXPORT_BATCH_SIZE = 500;

/** Excel reads a CSV file as UTF-8 only when it starts with a byte order mark. */
const UTF8_BOM = '\uFEFF';

/** The list filters, as repeated in the JSON file and the audit entry. */
const FILTER_PARAMETERS = [
  'instance', 'q', 'ip', 'country', 'scenario', 'as', 'target', 'date', 'dateStart', 'dateEnd',
  'simulation', 'alert_id', 'include_expired', 'expires_within', 'hide_duplicates',
];
const AUDIT_FILTER_MAX_LENGTH = 500;

export interface FilteredExportRouteOptions {
  app: Hono;
  config: RuntimeConfig;
  auditLog: AuditLogger;
  instanceAccess: InstanceAccess;
  ensureAuth: Middleware;
  ensurePublishedRevisionRead: Middleware;
  /** Taken for each batch only: holding it for a whole download would block cache publication. */
  acquirePublishedRevisionRead: () => Promise<() => void>;
  prepareOnDemandRefresh: (context: HonoContext) => Promise<void>;
  prepareReadCache: (source: string) => Promise<void>;
  queryAlertExportKeys: (filters: AlertListFilters, searchAst: SearchNode | null) => Promise<AlertExportKey[]>;
  queryAlertExportBatch: (keys: AlertExportKey[], filters: AlertListFilters) => Promise<Array<{ item: SlimAlert; record: AlertRecord }>>;
  queryDecisionExportIds: (filters: DecisionListFilters, searchAst: SearchNode | null, includeExpired: boolean) => Promise<string[]>;
  queryDecisionExportBatch: (internalIds: string[], filters: DecisionListFilters) => Promise<DecisionListItem[]>;
}

/**
 * Reads the selected rows in two steps: all IDs up front, then the values of one batch of them.
 * The cache can change in between, so an ID must never come to name another instance's row.
 */
interface ExportSource<Id> {
  /** How far back the history of the exported instances goes. */
  lookback: string;
  ids: () => Promise<Id[]>;
  values: (ids: Id[], fields: string[]) => Promise<ExportValue[][]>;
}

function parseSelection(context: HonoContext, page: ExportPage): { format: ExportFormat; fields: string[] } | { error: string } {
  const format = context.req.query('format') ?? 'csv';
  if (!EXPORT_FORMATS.includes(format)) return { error: `format must be one of: ${EXPORT_FORMATS.join(', ')}` };

  const available = getExportFields(page, format).map((field) => field.id);
  const requested = context.req.query('fields');
  // Nested data can be large and hold request details, so it is only included when asked for.
  if (requested === undefined) return { format, fields: getExportFields(page, 'csv').map((field) => field.id) };

  const fields = [...new Set(String(requested).split(',').map((field) => field.trim()).filter(Boolean))];
  const unknown = fields.filter((field) => !available.includes(field));
  if (fields.length === 0 || unknown.length > 0) {
    return { error: `fields must be a comma-separated list of: ${available.join(', ')}` };
  }
  return { format, fields };
}

function requestedFilters(context: HonoContext): Record<string, string> {
  return Object.fromEntries(FILTER_PARAMETERS.flatMap((name) => {
    const value = context.req.query(name);
    return value ? [[name, value]] : [];
  }));
}

/**
 * Exports the alerts or decisions that match the filters of their list, as CSV or JSON.
 *
 * Every signed-in user can export: the file holds nothing the list endpoints do not already
 * return to them, limited to the same instances. `HEAD` checks the session and the parameters
 * without reading the cache.
 */
export function registerFilteredExportRoutes(options: FilteredExportRouteOptions): void {
  const { app, config, auditLog, instanceAccess, ensureAuth, ensurePublishedRevisionRead, acquirePublishedRevisionRead } = options;

  const lookbackOf = (filters: Pick<AlertListFilters, 'instanceId' | 'scopeInstanceIds'>) => getLongestLookback(
    config,
    filters.instanceId === 'all' ? filters.scopeInstanceIds ?? config.instances.map(({ id }) => id) : [filters.instanceId],
  ).period;

  /** Checks the filters like the list route does, and returns what to read, or the error response. */
  const alertSource = (context: HonoContext): ExportSource<AlertExportKey> | Response => {
    const filters = instanceAccess.scopeFilters(context, getAlertListFilters(context, config.timeZone));
    if (!filters) return context.json({ error: 'Unknown CrowdSec instance' }, 404);
    const search = compileAlertSearch(filters.q, { machineEnabled: true, originEnabled: true }, filters);
    if (!search.ok) return context.json(toSearchErrorResponse(search.error), 400);
    return {
      lookback: lookbackOf(filters),
      ids: () => options.queryAlertExportKeys(filters, search.ast),
      values: async (ids, fields) => {
        const getters = fields.map((field) => ALERT_EXPORT_VALUES[field as keyof typeof ALERT_EXPORT_VALUES]);
        return (await options.queryAlertExportBatch(ids, filters)).map((row) => getters.map((get) => get(row)));
      },
    };
  };

  const decisionSource = (context: HonoContext): ExportSource<string> | Response => {
    const filters = instanceAccess.scopeFilters(context, getDecisionListFilters(context, config.timeZone));
    if (!filters) return context.json({ error: 'Unknown CrowdSec instance' }, 404);
    const search = compileDecisionSearch(filters.q, { machineEnabled: true, originEnabled: true }, filters);
    if (!search.ok) return context.json(toSearchErrorResponse(search.error), 400);
    return {
      lookback: lookbackOf(filters),
      ids: () => options.queryDecisionExportIds(filters, search.ast, context.req.query('include_expired') === 'true'),
      values: async (ids, fields) => {
        const getters = fields.map((field) => DECISION_EXPORT_VALUES[field as keyof typeof DECISION_EXPORT_VALUES]);
        return (await options.queryDecisionExportBatch(ids, filters)).map((row) => getters.map((get) => get(row)));
      },
    };
  };

  const register = <Id>(page: ExportPage, createSource: (context: HonoContext) => ExportSource<Id> | Response) => {
    app.get(`${config.basePath}/api/${page}/export`, ensureAuth, ensurePublishedRevisionRead, async (context) => {
      const selection = parseSelection(context, page);
      if ('error' in selection) return context.json({ error: selection.error }, 400);
      const { format, fields } = selection;
      const created = createSource(context);
      if (created instanceof Response) return created;
      const source: ExportSource<Id> = created;

      let ids: Id[] = [];
      if (context.req.method !== 'HEAD') {
        try {
          await options.prepareOnDemandRefresh(context);
          await options.prepareReadCache(`${page} export`);
          ids = await source.ids();
        } catch (error) {
          console.error(`Error exporting ${page} from database:`, error instanceof Error ? error.message : error);
          return error instanceof QueryWorkerTimeoutError
            ? context.json({ error: 'Export query timed out' }, 504)
            : context.json({ error: `Failed to export ${page}` }, 500);
        }
      }

      const now = new Date();
      const filters = requestedFilters(context);
      let count = 0;

      async function* batches(): AsyncGenerator<ExportValue[][], void, void> {
        for (let offset = 0; offset < ids.length; offset += FILTERED_EXPORT_BATCH_SIZE) {
          const release = await acquirePublishedRevisionRead();
          let rows: ExportValue[][];
          try {
            rows = await source.values(ids.slice(offset, offset + FILTERED_EXPORT_BATCH_SIZE), fields);
          } finally {
            release();
          }
          count += rows.length;
          // Every row of a batch can have been deleted since the IDs were read.
          if (rows.length > 0) yield rows;
        }
      }

      async function* csv(): AsyncGenerator<string, void, void> {
        yield UTF8_BOM + toCsvLine(fields);
        for await (const rows of batches()) yield rows.map(toCsvLine).join('');
      }

      async function* json(): AsyncGenerator<string, void, void> {
        const header = { exported_at: now.toISOString(), lookback: source.lookback, filters, fields };
        const array = createJsonArrayWriter();
        yield `${JSON.stringify(header, null, 2).replace(/\n}$/, '')},\n  "${page}": [`;
        for await (const rows of batches()) {
          yield array.items(rows.map((values) => Object.fromEntries(fields.map((field, index) => [field, values[index] ?? null]))));
        }
        yield `${array.end()},\n  "count": ${count}\n}\n`;
      }

      return createExportResponse({
        method: context.req.method,
        content: format === 'csv' ? csv() : json(),
        contentType: format === 'csv' ? 'text/csv; charset=utf-8' : 'application/json; charset=utf-8',
        fileName: exportFileName(`crowdsec-${page}`, format, now),
        acceptEncoding: context.req.header('Accept-Encoding'),
        onEnd: (outcome, error) => auditLog.record(context, {
          action: 'data.export',
          types: [page],
          [page]: count,
          format,
          fields,
          filters: Object.fromEntries(Object.entries(filters).map(([name, value]) => [name, value.slice(0, AUDIT_FILTER_MAX_LENGTH)])),
          ...(error ? { error } : {}),
          outcome,
        }),
      });
    });
  };

  register('alerts', alertSource);
  register('decisions', decisionSource);
}
