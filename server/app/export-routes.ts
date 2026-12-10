import type { Hono } from 'hono';
import type { AuditLogger } from '../audit-log';
import type { RuntimeConfig } from '../config';
import type { CrowdsecDatabase, ExportCursorRow } from '../database';
import { alertFromRow, decisionFromRow } from '../normalized-record';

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
 * Whether the client accepts a gzip response, by `Accept-Encoding`:
 * listed as `gzip` (or `x-gzip`), or covered by `*`, with a weight above 0.
 */
export function acceptsGzip(header: string | undefined): boolean {
  if (!header) return false;
  const weights = new Map<string, number>();
  for (const entry of header.split(',')) {
    const [name, ...parameters] = entry.trim().toLowerCase().split(';');
    if (!name) continue;
    const q = parameters.map((parameter) => parameter.trim()).find((parameter) => parameter.startsWith('q='));
    const weight = q === undefined ? 1 : Number(q.slice(2));
    weights.set(name.trim(), Number.isFinite(weight) ? weight : 0);
  }
  const weight = weights.get('gzip') ?? weights.get('x-gzip') ?? weights.get('*') ?? 0;
  return weight > 0;
}

function exportFileName(now: Date): string {
  const stamp = now.toISOString().replace(/\.\d{3}Z$/, '').replace(/[-:]/g, '').replace('T', '-');
  return `crowdsec-export-${stamp}.json`;
}

/**
 * Exports every cached alert and decision as one JSON document.
 *
 * The document is written while SQLite is read in batches, so its size is not
 * limited by server memory. `HEAD` runs this handler without reading the body,
 * which lets the browser check permissions before it starts a download.
 *
 * The route compresses the file itself and marks it `no-transform`, so the
 * global compression middleware leaves it alone: that middleware reads the body
 * ahead of the client, and the audit entry must describe what the client was
 * sent. The entry is written by the outermost stream, the one the HTTP server
 * reads only as fast as the connection accepts data.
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
    const encoder = new TextEncoder();
    let finished = false;
    const audit = (outcome: 'success' | 'failure', error?: string) => {
      if (finished) return;
      finished = true;
      auditLog.record(context, {
        action: 'data.export',
        types,
        ...counts,
        ...(error ? { error } : {}),
        outcome,
      });
    };

    const header = {
      exported_at: now.toISOString(),
      lookback: config.lookbackPeriod,
      simulations_included: includeSimulated,
      instances: config.instances.map((instance) => ({ id: instance.id, name: instance.name })),
    };
    // The envelope is written as JSON text around the item arrays, one item per line.
    const opening = JSON.stringify(header, null, 2).replace(/\n}$/, '');

    let typeIndex = 0;
    let cursor: ExportCursorRow | null = null;
    let started = false;
    let cancelled = false;

    const readBatch = async (type: ExportType): Promise<{ items: unknown[]; last: ExportCursorRow | null }> => {
      const release = await acquirePublishedRevisionRead();
      try {
        const batchOptions = { instanceIds, includeSimulated, limit: EXPORT_BATCH_SIZE, after: cursor };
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

    // The JSON text. With a high-water mark of 0, a batch is only read when the
    // next stage asks for more, so a cancel stops reading the cache.
    const content = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (!started) {
            started = true;
            controller.enqueue(encoder.encode(opening));
            return;
          }
          const type = types[typeIndex];
          if (type === undefined) {
            controller.enqueue(encoder.encode(`,\n  "counts": ${JSON.stringify(counts)}\n}\n`));
            controller.close();
            return;
          }
          const count = counts[type] ?? 0;
          const { items, last } = await readBatch(type);
          if (cancelled) return;
          let chunk = count === 0 ? `,\n  "${type}": [` : '';
          chunk += items.map((item, index) => `${count + index === 0 ? '' : ','}\n    ${JSON.stringify(item)}`).join('');
          counts[type] = count + items.length;
          if (items.length < EXPORT_BATCH_SIZE) {
            chunk += counts[type] === 0 ? ']' : '\n  ]';
            typeIndex += 1;
            cursor = null;
          } else {
            cursor = last;
          }
          controller.enqueue(encoder.encode(chunk));
        } catch (error) {
          controller.error(error);
        }
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 });

    // What the client is sent. The compressor is created on the first read, so
    // a HEAD request, whose body is never read, does not start reading the cache.
    const gzip = acceptsGzip(context.req.header('Accept-Encoding'));
    let source: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          source ??= (gzip ? (content as ReadableStream<BufferSource>).pipeThrough(new CompressionStream('gzip')) : content).getReader();
          const { done, value } = await source.read();
          if (done) {
            // The server asks for more only after the connection took the last chunk.
            controller.close();
            audit('success');
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.error('Data export failed:', message);
          audit('failure', message);
          controller.error(error);
        }
      },
      async cancel(reason) {
        audit('failure', 'Download cancelled');
        await (source ? source.cancel(reason) : content.cancel(reason));
      },
    }, { highWaterMark: 0 });

    return new Response(body, {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${exportFileName(now)}"`,
        'Cache-Control': 'private, no-store, no-transform',
        Vary: 'Accept-Encoding',
        ...(gzip ? { 'Content-Encoding': 'gzip' } : {}),
      },
    });
  });
}
