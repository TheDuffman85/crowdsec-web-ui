import { afterEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { toCsvCell } from '../../app/export-values';
import { FILTERED_EXPORT_BATCH_SIZE } from '../../app/filtered-export-routes';
import { EXPORT_FIELDS } from '../../../shared/export';
import {
  createAuthSessionCookie,
  createController,
  destroyTempDir,
  sampleAlert,
  sampleSimulatedAlert,
  seedAlert,
} from './harness';

type Controller = ReturnType<typeof createController>;
type Row = Record<string, any>;

const controllers: Controller[] = [];
const start = (options: Parameters<typeof createController>[0] = {}) => {
  const result = createController({ initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() }, ...options, env: { CROWDSEC_LOOKBACK_PERIOD: '2h', ...options.env } });
  controllers.push(result);
  return result;
};
const request = (path: string, init: RequestInit = {}) => new Request(`http://localhost/crowdsec/api/${path}`, init);
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
const ahead = (minutes: number) => ago(-minutes);

function auditEntries(logSpy: MockInstance): Row[] {
  return logSpy.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith('[audit] '))
    .map((line) => JSON.parse(line.slice('[audit] '.length)) as Row);
}

async function exportJson(controller: Controller['controller'], page: 'alerts' | 'decisions', query = ''): Promise<Row> {
  const response = await controller.fetch(request(`${page}/export?format=json${query}`));
  expect(response.status).toBe(200);
  return await response.json() as Row;
}

/** An alert with one decision on its own IP. */
function seedDecision(database: Controller['database'], id: number, options: { ip: string; country?: string; minutesAgo?: number; stopAt: string; scenario?: string }) {
  const createdAt = ago(options.minutesAgo ?? id);
  seedAlert(database, sampleAlert({
    id,
    uuid: `alert-${id}`,
    created_at: createdAt,
    scenario: options.scenario ?? 'crowdsecurity/ssh-bf',
    source: { ip: options.ip, value: options.ip, cn: options.country ?? 'DE', as_name: 'Hetzner' },
    decisions: [{
      id: id * 10, type: 'ban', value: options.ip, duration: '4h', created_at: createdAt, stop_at: options.stopAt,
      origin: 'crowdsec', scenario: options.scenario ?? 'crowdsecurity/ssh-bf',
    }],
  }));
}

afterEach(() => {
  for (const { controller, database } of controllers.splice(0)) {
    controller.stopBackgroundTasks();
    database.close();
  }
  destroyTempDir();
  vi.restoreAllMocks();
});

describe('filtered export', () => {
  test('exports the matching alerts with the selected fields as CSV', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    const createdAt = ago(5);
    seedAlert(database, sampleAlert({ id: 1, created_at: createdAt, scenario: 'crowdsecurity/ssh-bf' }));
    seedAlert(database, sampleAlert({ id: 2, uuid: 'alert-2', scenario: 'crowdsecurity/http-probing', decisions: [] }));

    const response = await controller.fetch(request('alerts/export?format=csv&fields=source,scenario,created_at&q=scenario:ssh'));
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('Content-Disposition')).toMatch(/^attachment; filename="crowdsec-alerts-\d{8}-\d{6}\.csv"$/);
    const bytes = Buffer.from(await response.arrayBuffer());
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(bytes.subarray(3).toString('utf8')).toBe(`source,scenario,created_at\r\n1.2.3.4,crowdsecurity/ssh-bf,${createdAt}\r\n`);

    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
      action: 'data.export',
      types: ['alerts'],
      alerts: 1,
      format: 'csv',
      fields: ['source', 'scenario', 'created_at'],
      filters: { q: 'scenario:ssh' },
      outcome: 'success',
    })]);
  });

  test('exports every flat field by default and nested data only as JSON on request', async () => {
    const { controller, database } = start();
    seedAlert(database, sampleAlert({ meta: [{ key: 'target_uri', value: '/login' }] }));

    const flat = await exportJson(controller, 'alerts');
    const flatFields = EXPORT_FIELDS.alerts.filter((field) => !('jsonOnly' in field)).map((field) => field.id);
    expect(flat).toMatchObject({ lookback: '2h', filters: {}, fields: flatFields, count: 1 });
    expect(Object.keys(flat.alerts[0])).toEqual(flatFields);
    expect(flat.alerts[0]).toMatchObject({
      id: 1, instance_id: 'default', source: '1.2.3.4', country: 'DE', as_name: 'Hetzner', targets: ['ssh'], active_decisions: 1, expired_decisions: 0, simulated: false,
    });

    const nested = await exportJson(controller, 'alerts', '&fields=id,events,meta');
    expect(nested.alerts).toEqual([{
      id: 1,
      events: [expect.objectContaining({ meta: [{ key: 'service', value: 'ssh' }] })],
      meta: [{ key: 'target_uri', value: '/login' }],
    }]);
    expect((await controller.fetch(request('alerts/export?format=csv&fields=id,events'))).status).toBe(400);
  });

  test('exports the same decisions as the list, with and without expired ones and duplicates', async () => {
    const { controller, database } = start();
    seedDecision(database, 1, { ip: '192.0.2.1', stopAt: ahead(60) });
    seedDecision(database, 2, { ip: '192.0.2.1', stopAt: ahead(120) });
    seedDecision(database, 3, { ip: '192.0.2.3', stopAt: ago(1) });
    seedDecision(database, 4, { ip: '192.0.2.4', stopAt: ahead(60), country: 'FR', scenario: 'crowdsecurity/http-probing' });
    database.refreshDecisionDuplicateFlags(new Date().toISOString(), true);

    for (const [filters, expected] of [
      ['', [20, 40]],
      ['&include_expired=true', [20, 30, 40]],
      ['&hide_duplicates=false', [10, 20, 40]],
      ['&include_expired=true&hide_duplicates=false', [10, 20, 30, 40]],
      // Filters that can split a duplicate group take the query that ranks duplicates itself.
      ['&country=DE', [20]],
      ['&q=scenario:ssh&include_expired=true', [20, 30]],
      ['&alert_id=1', [10]],
      [`&dateStart=${encodeURIComponent(ago(2.5))}&hide_duplicates=false`, [10, 20]],
    ] as Array<[string, number[]]>) {
      const data = await exportJson(controller, 'decisions', filters);
      const list = await (await controller.fetch(request(`decisions?page=1&page_size=50${filters}`))).json() as Row;
      expect(data.decisions.map((decision: Row) => decision.id), filters).toEqual(expected);
      expect(data.decisions.map((decision: Row) => decision.id), filters).toEqual(list.data.map((decision: Row) => decision.id));
      expect(data.count).toBe(expected.length);
    }

    const all = await exportJson(controller, 'decisions', '&include_expired=true&hide_duplicates=false&fields=id,source,action,expired,duplicate,alert_id');
    expect(all.filters).toEqual({ include_expired: 'true', hide_duplicates: 'false' });
    expect(all.decisions).toEqual([
      { id: 10, source: '192.0.2.1', action: 'ban', expired: false, duplicate: true, alert_id: 1 },
      { id: 20, source: '192.0.2.1', action: 'ban', expired: false, duplicate: false, alert_id: 2 },
      { id: 30, source: '192.0.2.3', action: 'ban', expired: true, duplicate: false, alert_id: 3 },
      { id: 40, source: '192.0.2.4', action: 'ban', expired: false, duplicate: false, alert_id: 4 },
    ]);
  });

  test('exports upcoming expirations in list order after choosing the longest matching ban', async () => {
    const { controller, database } = start();
    seedDecision(database, 1, { ip: '192.0.2.1', stopAt: ahead(12) });
    seedDecision(database, 2, { ip: '192.0.2.2', stopAt: ahead(8) });
    seedDecision(database, 3, { ip: '192.0.2.3', stopAt: ahead(4) });
    seedDecision(database, 4, { ip: '192.0.2.2', stopAt: ahead(90) });
    database.refreshDecisionDuplicateFlags(new Date().toISOString(), true);

    for (const [filters, expected] of [
      ['', [30, 10]],
      ['&country=DE', [30, 10]],
      ['&hide_duplicates=false', [30, 20, 10]],
    ] as const) {
      const query = `&expires_within=15m${filters}`;
      const data = await exportJson(controller, 'decisions', query);
      expect(data.filters).toMatchObject({ expires_within: '15m' });
      expect(data.decisions.map((row: Row) => row.id)).toEqual(expected);
      const list = await controller.fetch(request(`decisions?page=1${query}`));
      expect((await list.json() as Row).data.map((row: Row) => row.id)).toEqual(expected);
    }
  });

  test('keeps the rows selected at the start while the cache changes during the download', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    const total = FILTERED_EXPORT_BATCH_SIZE + 5;
    const createdAt = ago(10);
    for (let index = 1; index <= total; index += 1) {
      seedAlert(database, sampleAlert({ id: index, uuid: `alert-${index}`, created_at: createdAt, decisions: [] }));
    }

    const response = await controller.fetch(request('alerts/export?format=csv&fields=id', { headers: { 'Accept-Encoding': 'identity' } }));
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = decoder.decode((await reader.read()).value);
    text += decoder.decode((await reader.read()).value);
    // The first batch is out: a newer alert must not shift the rest, and a deleted one is left out.
    seedAlert(database, sampleAlert({ id: total + 1, uuid: 'alert-new', decisions: [] }));
    database.deleteAlert(1);
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) text += decoder.decode(chunk.value);

    const ids = text.trim().split('\r\n').slice(1).map(Number);
    expect(ids).toEqual(Array.from({ length: total - 1 }, (_, index) => total - index));
    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({ alerts: total - 1, outcome: 'success' })]);
  });

  test('writes a valid empty file when nothing matches', async () => {
    const { controller } = start();
    expect(await exportJson(controller, 'decisions')).toMatchObject({ decisions: [], count: 0 });
    const csv = await (await controller.fetch(request('decisions/export?fields=id,source'))).text();
    expect(csv.replace('\uFEFF', '')).toBe('id,source\r\n');
  });

  test('leaves out simulated records while simulations are disabled', async () => {
    const { controller, database } = start({ simulationsEnabled: false });
    seedAlert(database, sampleAlert());
    seedAlert(database, sampleSimulatedAlert());
    expect((await exportJson(controller, 'alerts')).alerts.map((alert: Row) => alert.id)).toEqual([1]);
    expect((await exportJson(controller, 'decisions')).decisions.map((decision: Row) => decision.id)).toEqual([10]);
  });

  test('rejects invalid formats, fields, and searches', async () => {
    const { controller } = start();
    for (const query of ['format=xml', 'fields=', 'fields=id,password', `q=${encodeURIComponent('(country:DE')}`]) {
      for (const page of ['alerts', 'decisions']) {
        for (const method of ['GET', 'HEAD']) {
          expect((await controller.fetch(request(`${page}/export?${query}`, { method }))).status, `${method} ${page} ${query}`).toBe(400);
        }
      }
    }
  });

  test('is open to read-only users, but not without a session', async () => {
    const { controller, database } = start({ env: { AUTH_ENABLED: 'true', PERMISSION_READ_ONLY: 'true' } });
    seedAlert(database, sampleAlert());
    const userId = database.createAuthUser({ username: 'viewer', passwordHash: 'hash', role: 'read-only', authProvider: 'password' });
    const Cookie = createAuthSessionCookie(database, { userId, username: 'viewer', role: 'read-only', authMethod: 'password' });
    for (const page of ['alerts', 'decisions']) {
      expect((await controller.fetch(request(`${page}/export`))).status).toBe(401);
      expect((await controller.fetch(request(`${page}/export`, { headers: { Cookie } }))).status).toBe(200);
    }
  });

  test('answers HEAD without reading the cache or writing an audit entry', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    seedAlert(database, sampleAlert());
    const response = await controller.fetch(request('alerts/export?fields=id', { method: 'HEAD' }));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('');
    expect(auditEntries(logSpy)).toEqual([]);
  });

  test('records a cancelled download as a failed export', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = start();
    seedAlert(database, sampleAlert());
    const response = await controller.fetch(request('alerts/export'));
    const reader = response.body!.getReader();
    await reader.read();
    await reader.cancel();
    expect(auditEntries(logSpy)).toEqual([expect.objectContaining({ types: ['alerts'], error: 'Download cancelled', outcome: 'failure' })]);
  });
});

describe('CSV cells', () => {
  test('quotes separators, quotes, and line breaks', () => {
    expect(toCsvCell('a,b')).toBe('"a,b"');
    expect(toCsvCell('say "hi"')).toBe('"say ""hi"""');
    expect(toCsvCell('one\ntwo')).toBe('"one\ntwo"');
    expect(toCsvCell(['ssh', 'http'])).toBe('ssh | http');
    expect([toCsvCell(null), toCsvCell(undefined), toCsvCell([]), toCsvCell(false), toCsvCell(0)]).toEqual(['', '', '', 'false', '0']);
  });

  test('keeps spreadsheets from running text as a formula', () => {
    for (const text of ['=1+1', '+1', '-1', '@SUM(A1)', '\tx']) expect(toCsvCell(text)).toBe(`'${text}`);
    expect(toCsvCell('=HYPERLINK("http://evil.example","x")')).toBe(`"'=HYPERLINK(""http://evil.example"",""x"")"`);
    expect(toCsvCell(['=1+1', 'http'])).toBe("'=1+1 | http");
    expect(toCsvCell(-1)).toBe('-1');
  });
});
