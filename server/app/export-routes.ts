import type { Hono } from 'hono';
import type { AuditLogger } from '../audit-log';
import type { RuntimeConfig } from '../config';
import type { CrowdsecDatabase, ExportCursorRow } from '../database';
import { alertFromRow, decisionFromRow } from '../normalized-record';
import { getLongestLookback } from './lookback';
import { createExportResponse, createJsonArrayWriter, exportFileName } from './export-stream';

type HonoContext = any;
type Middleware = (context: HonoContext, next: () => Promise<void>) => Promise<Response | void>;

/** Rows read from SQLite per step of the stream. */
export const EXPORT_BATCH_SIZE = 500;

export const EXPORT_TYPES = ['alerts', 'decisions'] as const;
export type ExportType = typeof EXPORT_TYPES[number];

export interface ExportRouteOptions {
  app: Hono;
  config: RuntimeConfig;
  database: CrowdsecDatabase;
  auditLog: AuditLogger;
  ensureAuth: Middleware;
  ensurePublishedRevisionRead: Middleware;
  ensureCanManageSettings: (context: HonoContext) => Response | null | undefined;
  /** Taken for each batch only: holding it for a whole download would block cache publication. */
  acquirePublishedRevisionRead: () => Promise<() => void>;
}

/**
 * Exports every cached alert and decision as one JSON document.
 *
 * The document is written while SQLite is read in batches, so its size is not
 * limited by server memory. `HEAD` runs this handler without reading the cache,
 * which lets the browser check permissions before it starts a download.
 */
export function registerExportRoutes(options: ExportRouteOptions): void {
  const { app, config, database, auditLog, ensureAuth, ensurePublishedRevisionRead, ensureCanManageSettings, acquirePublishedRevisionRead } = options;

  app.get(`${config.basePath}/api/export`, ensureAuth, ensurePublishedRevisionRead, (context) => {
    const forbidden = ensureCanManageSettings(context);
    if (forbidden) return forbidden;

    const types = EXPORT_TYPES.filter((type) => context.req.query(type) === 'true');
    if (types.length === 0) {
      return context.json({ error: 'Select alerts, decisions, or both to export' }, 400);
    }

    const now = new Date();
    const instanceIds = config.instances.map((instance) => instance.id);
    const includeSimulated = config.simulationsEnabled;
    const counts: Partial<Record<ExportType, number>> = {};
    const header = {
      exported_at: now.toISOString(),
      lookback: getLongestLookback(config, instanceIds).period,
      simulations_included: includeSimulated,
      instances: config.instances.map((instance) => ({ id: instance.id, name: instance.name })),
    };
    // The envelope is written as JSON text around the item arrays, one item per line.
    const opening = JSON.stringify(header, null, 2).replace(/\n}$/, '');

    const readBatch = async (type: ExportType, after: ExportCursorRow | null): Promise<{ items: unknown[]; last: ExportCursorRow | null }> => {
      const release = await acquirePublishedRevisionRead();
      try {
        const batchOptions = { instanceIds, includeSimulated, limit: EXPORT_BATCH_SIZE, after };
        if (type === 'alerts') {
          const rows = database.getAlertExportBatch(batchOptions);
          return {
            items: rows.map((row) => {
              // meta_search is a derived search column, not part of the alert.
              const { meta_search: _metaSearch, ...alert } = alertFromRow(row);
              return alert;
            }),
            last: rows.at(-1) ?? null,
          };
        }
        const rows = database.getDecisionExportBatch(batchOptions);
        return { items: rows.map((row) => decisionFromRow(row)), last: rows.at(-1) ?? null };
      } finally {
        release();
      }
    };

    async function* content(): AsyncGenerator<string, void, void> {
      yield opening;
      for (const type of types) {
        const array = createJsonArrayWriter();
        let cursor: ExportCursorRow | null = null;
        let complete = false;
        let prefix = `,\n  "${type}": [`;
        while (!complete) {
          const { items, last } = await readBatch(type, cursor);
          counts[type] = (counts[type] ?? 0) + items.length;
          complete = items.length < EXPORT_BATCH_SIZE;
          cursor = last;
          yield prefix + array.items(items) + (complete ? array.end() : '');
          prefix = '';
        }
      }
      yield `,\n  "counts": ${JSON.stringify(counts)}\n}\n`;
    }

    return createExportResponse({
      method: context.req.method,
      content: content(),
      contentType: 'application/json; charset=utf-8',
      fileName: exportFileName('crowdsec-export', 'json', now),
      acceptEncoding: context.req.header('Accept-Encoding'),
      onEnd: (outcome, error) => auditLog.record(context, {
        action: 'data.export',
        types,
        ...counts,
        ...(error ? { error } : {}),
        outcome,
      }),
    });
  });
}
