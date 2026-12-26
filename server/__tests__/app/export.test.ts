import { afterEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { EXPORT_BATCH_SIZE } from '../../app/export-routes';
import { acceptsGzip } from '../../app/export-stream';
import { buildExportBatchQuery, type ExportBatchPart } from '../../database';
import { ALERT_RECORD_COLUMNS, DECISION_RECORD_COLUMNS } from '../../normalized-record';
import {
  createAuthSessionCookie,
  createController,
  destroyTempDir,
  sampleAlert,
  sampleSimulatedAlert,
  seedAlert,
} from './harness';

type Controller = ReturnType<typeof createController>;

const controllers: Controller[] = [];
const start = (options: Parameters<typeof createController>[0] = {}) => {
  const result = createController({ initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() }, ...options });
  controllers.push(result);
  return result;
};
const exportRequest = (query: string, init: RequestInit = {}) => new Request(`http://localhost/crowdsec/api/export${query}`, init);

function auditEntries(logSpy: MockInstance): Array<Record<string, unknown>> {
  return logSpy.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith('[audit] '))
    .map((line) => JSON.parse(line.slice('[audit] '.length)) as Record<string, unknown>);
}

afterEach(() => {
  for (const { controller, database } of controllers.splice(0)) {
    controller.stopBackgroundTasks();
    database.close();
  }
  destroyTempDir();
  vi.restoreAllMocks();
});

describe('data export', () => {
  test('streams every cached alert and decision as one JSON document', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    // More than one batch of each, so the cursor has to carry over between batches.
    const total = EXPORT_BATCH_SIZE + 3;
    const base = Date.parse('2026-01-01T00:00:00.000Z');
    for (let index = 0; index < total; index += 1) {
      seedAlert(database, sampleAlert({
        id: index + 1,
        uuid: `alert-${index + 1}`,
        // Pairs of alerts share a timestamp, so the internal ID has to break ties.
        created_at: new Date(base + Math.floor(index / 2) * 1_000).toISOString(),
        meta: [{ key: 'target_uri', value: `/login?try=${index}` }],
        decisions: [{ id: 10_000 + index, type: 'ban', value: '1.2.3.4', duration: '4h', origin: 'crowdsec' }],
      }));
    }

    const response = await controller.fetch(exportRequest('?alerts=true&decisions=true'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(response.headers.get('Content-Disposition')).toMatch(/^attachment; filename="crowdsec-export-\d{8}-\d{6}\.json"$/);

    const data = await response.json() as {
      exported_at: string;
      lookback: string;
      simulations_included: boolean;
      instances: Array<{ id: string; name: string }>;
      alerts: Array<Record<string, any>>;
      decisions: Array<Record<string, any>>;
      counts: Record<string, number>;
    };
    expect(data).toMatchObject({ lookback: '1m', simulations_included: true, counts: { alerts: total, decisions: total } });
    expect(data.instances).toHaveLength(1);
    expect(Number.isFinite(Date.parse(data.exported_at))).toBe(true);

    expect(data.alerts).toHaveLength(total);
    expect(new Set(data.alerts.map((alert) => alert.id)).size).toBe(total);
    expect(data.alerts[0].id).toBe(total);
    const alertTimes = data.alerts.map((alert) => Date.parse(alert.created_at));
    expect(alertTimes).toEqual([...alertTimes].sort((left, right) => right - left));
    expect(data.alerts[0]).toMatchObject({
      instance_id: 'default',
      scenario: 'crowdsecurity/ssh-bf',
      source: { ip: '1.2.3.4' },
      events: [{ meta: [{ key: 'service', value: 'ssh' }] }],
      meta: [{ key: 'target_uri', value: `/login?try=${total - 1}` }],
    });
    expect(data.alerts[0]).not.toHaveProperty('meta_search');
    expect(data.alerts[0]).not.toHaveProperty('decisions');

    expect(data.decisions).toHaveLength(total);
    expect(new Set(data.decisions.map((decision) => decision.id)).size).toBe(total);
    expect(data.decisions.find((decision) => decision.id === 10_000)).toMatchObject({ alert_id: 1, value: '1.2.3.4', type: 'ban' });

    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
      action: 'data.export',
      types: ['alerts', 'decisions'],
      alerts: total,
      decisions: total,
      outcome: 'success',
    })]);
  });

  test('exports only the selected types and requires a selection', async () => {
    const { controller, database } = start();
    seedAlert(database, sampleAlert());

    const decisionsOnly = await (await controller.fetch(exportRequest('?alerts=false&decisions=true'))).json();
    expect(decisionsOnly).not.toHaveProperty('alerts');
    expect(decisionsOnly.decisions).toHaveLength(1);
    expect(decisionsOnly.counts).toEqual({ decisions: 1 });

    const alertsOnly = await (await controller.fetch(exportRequest('?alerts=true'))).json();
    expect(alertsOnly.alerts).toHaveLength(1);
    expect(alertsOnly).not.toHaveProperty('decisions');

    const none = await controller.fetch(exportRequest('?alerts=false'));
    expect(none.status).toBe(400);
  });

  test('writes empty arrays when the cache is empty', async () => {
    const { controller } = start();
    const data = await (await controller.fetch(exportRequest('?alerts=true&decisions=true'))).json();
    expect(data).toMatchObject({ alerts: [], decisions: [], counts: { alerts: 0, decisions: 0 } });
  });

  test('leaves out simulated alerts and decisions while simulations are disabled', async () => {
    const enabled = start();
    seedAlert(enabled.database, sampleAlert());
    seedAlert(enabled.database, sampleSimulatedAlert());
    const withSimulations = await (await enabled.controller.fetch(exportRequest('?alerts=true&decisions=true'))).json();
    expect(withSimulations.counts).toEqual({ alerts: 2, decisions: 2 });

    enabled.controller.stopBackgroundTasks();
    enabled.database.close();
    controllers.splice(controllers.indexOf(enabled), 1);
    destroyTempDir();

    const disabled = start({ simulationsEnabled: false });
    seedAlert(disabled.database, sampleAlert());
    seedAlert(disabled.database, sampleSimulatedAlert());
    const live = await (await disabled.controller.fetch(exportRequest('?alerts=true&decisions=true'))).json();
    expect(live.simulations_included).toBe(false);
    expect(live.alerts.map((alert: { id: number }) => alert.id)).toEqual([1]);
    expect(live.decisions.map((decision: { id: number }) => decision.id)).toEqual([10]);
  });

  test('is limited to users who can manage settings', async () => {
    const { controller, database } = start({ env: { AUTH_ENABLED: 'true' } });
    seedAlert(database, sampleAlert());
    const adminId = database.createAuthUser({ username: 'admin', passwordHash: 'hash', role: 'admin', authProvider: 'password' });
    const viewerId = database.createAuthUser({ username: 'viewer', passwordHash: 'hash', role: 'read-only', authProvider: 'password' });
    const admin = createAuthSessionCookie(database, { userId: adminId, username: 'admin', role: 'admin', authMethod: 'password' });
    const viewer = createAuthSessionCookie(database, { userId: viewerId, username: 'viewer', role: 'read-only', authMethod: 'password' });

    expect((await controller.fetch(exportRequest('?alerts=true'))).status).toBe(401);
    expect((await controller.fetch(exportRequest('?alerts=true', { headers: { Cookie: viewer } }))).status).toBe(403);
    expect((await controller.fetch(exportRequest('?alerts=true', { headers: { Cookie: admin } }))).status).toBe(200);
  });

  test('is blocked in read-only mode', async () => {
    const { controller } = start({ env: { PERMISSION_READ_ONLY: 'true' } });
    const response = await controller.fetch(exportRequest('?alerts=true'));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: 'READ_ONLY' });
  });

  test('records a cancelled download as a failed export', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    seedAlert(database, sampleAlert());

    const response = await controller.fetch(exportRequest('?alerts=true&decisions=true'));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();

    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
      action: 'data.export',
      types: ['alerts', 'decisions'],
      error: 'Download cancelled',
      outcome: 'failure',
    })]);
  });

  test('records a download cancelled before its last chunk as a failed export', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    seedAlert(database, sampleAlert());

    const response = await controller.fetch(exportRequest('?decisions=true'));
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    // Everything up to the closed decisions array: only the counts are left.
    while (!(text.includes('"decisions": [') && text.endsWith('\n  ]'))) {
      const { value, done } = await reader.read();
      expect(done).toBe(false);
      text += decoder.decode(value);
    }
    // Time for the stream to read ahead, as it would while a slow client is still receiving.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await reader.cancel();

    expect(text).not.toContain('"counts"');
    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
      action: 'data.export',
      types: ['decisions'],
      decisions: 1,
      error: 'Download cancelled',
      outcome: 'failure',
    })]);
  });

  test('exports alerts and decisions that share one timestamp across batches', async () => {
    const { controller, database } = start();
    const total = EXPORT_BATCH_SIZE * 2 + 1;
    const createdAt = '2026-01-01T00:00:00.000Z';
    for (let index = 0; index < total; index += 1) {
      seedAlert(database, sampleAlert({
        id: index + 1,
        uuid: `alert-${index + 1}`,
        created_at: createdAt,
        decisions: [{ id: 10_000 + index, type: 'ban', value: '1.2.3.4', duration: '4h', origin: 'crowdsec', created_at: createdAt }],
      }));
    }

    const data = await (await controller.fetch(exportRequest('?alerts=true&decisions=true'))).json();
    expect(data.counts).toEqual({ alerts: total, decisions: total });
    expect(new Set(data.alerts.map((alert: { id: number }) => alert.id)).size).toBe(total);
    expect(new Set(data.decisions.map((decision: { id: number }) => decision.id)).size).toBe(total);
  });

  test('reads each page as index ranges that start at the cursor, without sorting', () => {
    // A fresh cache has no SQLite statistics, like the caches of real installations.
    const { database } = start();
    const after = { created_at: '2026-01-01T00:00:00.000Z', internal_id: 7 };
    const expected: Record<ExportBatchPart, RegExp> = {
      first: /(SCAN|SEARCH) \w+ USING INDEX/,
      'same-time': /SEARCH \w+ USING INDEX \w+ \(.*created_at=\? AND (id|rowid)<\?\)/,
      older: /SEARCH \w+ USING INDEX \w+ \(.*created_at<\?\)/,
    };
    for (const [table, columns] of [['alerts', ALERT_RECORD_COLUMNS], ['decisions', DECISION_RECORD_COLUMNS]] as const) {
      for (const instanceIds of [['default'], ['default', 'second', 'third']]) {
        for (const includeSimulated of [true, false]) {
          for (const part of Object.keys(expected) as ExportBatchPart[]) {
            const query = buildExportBatchQuery(table, columns, { instanceIds, includeSimulated, limit: EXPORT_BATCH_SIZE, after }, part);
            const plan = (database.db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.params) as Array<{ detail: string }>)
              .map((row) => row.detail)
              .join(' | ');
            const label = `${table} ${part} instances=${instanceIds.length} simulated=${includeSimulated}: ${plan}`;
            // A cursor that is only a filter shows up as a range on another column; a sort rereads every remaining row.
            expect(plan, label).toMatch(expected[part]);
            expect(plan, label).not.toContain('TEMP B-TREE');
          }
        }
      }
    }
  });

  test('compresses the download itself and logs success once the compressed file is read', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    seedAlert(database, sampleAlert());

    const response = await controller.fetch(exportRequest('?alerts=true&decisions=true', { headers: { 'Accept-Encoding': 'gzip, deflate, br' } }));
    expect(response.headers.get('Content-Encoding')).toBe('gzip');
    expect(response.headers.get('Cache-Control')).toContain('no-transform');
    expect(response.headers.get('Vary')).toContain('Accept-Encoding');

    const reader = response.body!.getReader();
    const compressed: Uint8Array<ArrayBuffer>[] = [];
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      compressed.push(new Uint8Array(value));
      // Nothing counts as delivered while compressed bytes are still unread.
      expect(auditEntries(logSpy)).toEqual([]);
    }
    const text = await new Response(new Blob(compressed).stream().pipeThrough(new DecompressionStream('gzip'))).text();
    expect(JSON.parse(text)).toMatchObject({ counts: { alerts: 1, decisions: 1 } });
    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({ action: 'data.export', alerts: 1, decisions: 1, outcome: 'success' })]);
  });

  test('records a compressed download cancelled after its first bytes as a failed export', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    seedAlert(database, sampleAlert());

    const response = await controller.fetch(exportRequest('?alerts=true&decisions=true', { headers: { 'Accept-Encoding': 'gzip' } }));
    const reader = response.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    // Time for the compressor to read the whole small export ahead of the client.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await reader.cancel();

    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
      action: 'data.export',
      error: 'Download cancelled',
      outcome: 'failure',
    })]);
  });

  test('sends the file uncompressed to clients without gzip, untouched by the compression middleware', async () => {
    const { controller, database } = start();
    seedAlert(database, sampleAlert());

    for (const acceptEncoding of ['deflate', 'gzip;q=0, deflate', 'identity']) {
      const response = await controller.fetch(exportRequest('?alerts=true', { headers: { 'Accept-Encoding': acceptEncoding } }));
      expect(response.headers.get('Content-Encoding'), acceptEncoding).toBeNull();
      expect((await response.json()).counts, acceptEncoding).toEqual({ alerts: 1 });
    }
  });

  test('reads gzip support from Accept-Encoding', () => {
    expect(acceptsGzip('gzip')).toBe(true);
    expect(acceptsGzip('br, GZIP;q=0.5')).toBe(true);
    expect(acceptsGzip('x-gzip')).toBe(true);
    expect(acceptsGzip('*')).toBe(true);
    expect(acceptsGzip('*;q=0.1, deflate')).toBe(true);
    expect(acceptsGzip(undefined)).toBe(false);
    expect(acceptsGzip('')).toBe(false);
    expect(acceptsGzip('deflate, br')).toBe(false);
    expect(acceptsGzip('gzip;q=0, *')).toBe(false);
    expect(acceptsGzip('gzip;q=nonsense')).toBe(false);
  });

  test('answers HEAD without reading the cache or writing an audit entry', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    seedAlert(database, sampleAlert());
    const batch = vi.spyOn(database, 'getAlertExportBatch');

    const ok = await controller.fetch(exportRequest('?alerts=true', { method: 'HEAD' }));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('');
    const compressed = await controller.fetch(exportRequest('?alerts=true', { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip' } }));
    expect(compressed.status).toBe(200);
    expect(compressed.headers.get('Content-Encoding')).toBe('gzip');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await controller.fetch(exportRequest('', { method: 'HEAD' }))).status).toBe(400);

    expect(batch).not.toHaveBeenCalled();
    expect(auditEntries(logSpy)).toEqual([]);
  });
});
