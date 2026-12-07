import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi, type MockInstance } from 'vitest';
import {
  createController,
  destroyTempDir,
  sampleAlert,
  sampleSimulatedAlert,
  seedAlert,
  tempDir,
} from './harness';

function auditEntries(logSpy: MockInstance): Array<Record<string, unknown>> {
  return logSpy.mock.calls
    .map((call) => String(call[0]))
    .filter((line) => line.startsWith('[audit] '))
    .map((line) => JSON.parse(line.slice('[audit] '.length)) as Record<string, unknown>);
}

describe('audit log', () => {
  test('records added decisions with the authenticated user', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController({
      env: { AUTH_ENABLED: 'true' },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    try {
      const setupResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tommy', password: 'Password1' }),
      }));
      expect(setupResponse.status).toBe(200);
      const sessionCookie = String(setupResponse.headers.get('set-cookie')).split(';')[0];

      await lapiClient.login();
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
        body: JSON.stringify({ ip: '5.6.7.8', duration: '4h', type: 'ban', reason: 'manual' }),
      }));
      expect(response.status).toBe(200);

      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        user: 'tommy',
        role: 'admin',
        action: 'user.login',
        method: 'password',
        outcome: 'success',
      }), expect.objectContaining({
        time: expect.any(String),
        user: 'tommy',
        role: 'admin',
        action: 'decision.add',
        ip: '5.6.7.8',
        type: 'ban',
        scenario: 'manual/web-ui',
        duration: '4h',
        reason: 'manual',
        instances: ['CrowdSec'],
        instance_results: [{ instance_id: 'default', instance: 'CrowdSec', outcome: 'success' }],
        outcome: 'success',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('records password sign-ins and failed attempts', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database } = createController({ env: { AUTH_ENABLED: 'true' } });
    const login = (username: string, password: string) => controller.fetch(new Request('http://localhost/crowdsec/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }));
    try {
      const setupResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'tommy', password: 'Password1' }),
      }));
      expect(setupResponse.status).toBe(200);
      const userId = database.getAuthUserByUsername('tommy')!.id;

      expect((await login('tommy', 'Password1')).status).toBe(200);
      expect((await login('tommy', 'Wrong-password1')).status).toBe(401);
      expect((await login('nobody', 'Password1')).status).toBe(401);

      expect(auditEntries(logSpy)).toEqual([
        expect.objectContaining({ action: 'user.login', user: 'tommy', role: 'admin', method: 'password', target_user_id: userId, outcome: 'success' }),
        expect.objectContaining({ action: 'user.login', user: 'tommy', role: 'admin', method: 'password', target_user_id: userId, outcome: 'success' }),
        expect.objectContaining({ action: 'user.login', user: 'tommy', method: 'password', reason: 'invalid-credentials', outcome: 'failure' }),
        expect.objectContaining({ action: 'user.login', user: 'nobody', method: 'password', reason: 'invalid-credentials', outcome: 'failure' }),
      ]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('records single decision deletions with the banned value from the cache', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController();
    try {
      seedAlert(database, sampleAlert());
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions/10', {
        method: 'DELETE',
      }));
      expect(response.status).toBe(200);

      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        user: 'disabled-auth',
        action: 'decision.delete',
        decision_ids: ['10'],
        target_results: [{ id: '10', value: '1.2.3.4', outcome: 'success' }],
        values: ['1.2.3.4'],
        outcome: 'success',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('records bulk decision deletions with resolved values and counters', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController();
    try {
      seedAlert(database, sampleAlert());
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['10'] }),
      }));
      expect(response.status).toBe(200);

      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'decision.delete',
        decision_ids: ['10'],
        target_results: [{ id: '10', value: '1.2.3.4', outcome: 'success' }],
        values: ['1.2.3.4'],
        requested_decisions: 1,
        deleted_decisions: 1,
        outcome: 'success',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('records alert deletions with the deleted entity counters', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController();
    try {
      seedAlert(database, sampleAlert());
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/1', {
        method: 'DELETE',
      }));
      expect(response.status).toBe(200);

      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'alert.delete',
        alert_ids: ['1'],
        target_results: [{ id: '1', outcome: 'queued' }],
        requested_alerts: 1,
        requested_decisions: 1,
        deleted_alerts: 1,
        deleted_decisions: 1,
        outcome: 'queued',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('records bulk alert deletions requested through instance refs', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController();
    try {
      seedAlert(database, sampleAlert());
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refs: [{ instance_id: 'default', id: '1' }] }),
      }));
      expect(response.status).toBe(200);

      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'alert.delete',
        alert_ids: ['default:1'],
        target_results: [{ id: 'default:1', outcome: 'queued' }],
        requested_alerts: 1,
        deleted_alerts: 1,
        outcome: 'queued',
      })]);
      await vi.waitFor(() => expect(database.getAlertDeletionTombstone('default\u00001')?.completed_at).toBeTruthy());
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('records per-IP cleanups with the deleted entity counters', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController();
    try {
      seedAlert(database, sampleAlert());
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4' }),
      }));
      expect(response.status).toBe(200);

      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'cleanup.by-ip',
        ip: '1.2.3.4',
        instances: ['CrowdSec'],
        instance_results: [{ instance_id: 'default', instance: 'CrowdSec', outcome: 'queued' }],
        deleted_alerts: 1,
        deleted_decisions: 1,
        outcome: 'queued',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('per-instance IP cleanup asks LAPI for the IP only, so slow unfiltered alert queries do not hide it (#612)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Like the LAPI in #612: unfiltered queries load a large blocklist import and
    // time out, the range scope answers fast, and a value-filtered query is cheap.
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        // The alert's own decision is still active, so LAPI expires and counts it here too.
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') return Response.json({ nbDeleted: '1' });
        if (!url.includes('/v1/alerts?') || (init?.method && init.method !== 'GET')) return undefined;
        const params = new URL(url).searchParams;
        if (params.get('value') === '1.2.3.4') return Response.json([sampleAlert()]);
        if (params.get('scope') === 'range') return Response.json([]);
        return Response.json({ message: 'timeout' }, { status: 500 });
      },
    });
    try {
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4', scope: 'instance', instance_id: 'default' }),
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        succeeded: 1,
        failed: 0,
        results: [{ instance_id: 'default', success: true, result: { deleted_alerts: 1, deleted_decisions: 1 } }],
      });

      expect(fetchCalls.filter((call) => call.method === 'DELETE' && call.url.includes('/v1/decisions?')).map((call) => call.url))
        .toEqual(['http://crowdsec:8080/v1/decisions?value=1.2.3.4']);
      const alertQueries = fetchCalls.filter((call) => call.method === 'GET' && call.url.includes('/v1/alerts?'));
      expect(alertQueries.length).toBeGreaterThan(0);
      expect(alertQueries.every((call) => new URL(call.url).searchParams.get('value') === '1.2.3.4')).toBe(true);
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'cleanup.by-ip',
        instance_results: [{ instance_id: 'default', instance: 'CrowdSec', outcome: 'queued' }],
        deleted_alerts: 1,
        deleted_decisions: 1,
        outcome: 'queued',
      })]);
      await vi.waitFor(() => expect(fetchCalls.some((call) => call.method === 'DELETE' && call.url.endsWith('/v1/decisions/10'))).toBe(true));
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      errorSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('per-instance IP cleanup reports a failure, not success, when the alert lookup fails (#612)', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        if (!url.includes('/v1/alerts?') || (init?.method && init.method !== 'GET')) return undefined;
        // Only the range scope answers; every other alert query times out.
        if (new URL(url).searchParams.get('scope') === 'range') return Response.json([]);
        return Response.json({ message: 'timeout' }, { status: 500 });
      },
    });
    try {
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4', scope: 'instance', instance_id: 'default' }),
      }));
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({
        succeeded: 0,
        failed: 1,
        results: [{ instance_id: 'default', success: false, error: expect.stringContaining('500') }],
      });
      expect(fetchCalls.some((call) => call.method === 'DELETE')).toBe(false);
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'cleanup.by-ip',
        instance_results: [{ instance_id: 'default', instance: 'CrowdSec', outcome: 'failure' }],
        deleted_alerts: 0,
        deleted_decisions: 0,
        outcome: 'failure',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      errorSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('per-instance IP cleanup also expires decisions for the IP that sit in alerts with another source', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // A blocklist import: one alert whose source is the list, with a decision per IP.
    const blocklistAlert = sampleAlert({
      id: 30,
      uuid: 'blocklist-30',
      scenario: 'lists:firehol',
      source: { scope: 'lists:firehol', value: 'firehol' },
      decisions: [
        { id: 31, type: 'ban', value: '1.2.3.4', duration: '24h', origin: 'lists', simulated: false },
        { id: 32, type: 'ban', value: '5.6.7.8', duration: '24h', origin: 'lists', simulated: false },
      ],
    });
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') return Response.json({ nbDeleted: '1' });
        return undefined;
      },
    });
    try {
      seedAlert(database, blocklistAlert);
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4', scope: 'instance', instance_id: 'default' }),
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        succeeded: 1,
        results: [{ instance_id: 'default', success: true, result: { deleted_alerts: 0, deleted_decisions: 1 } }],
      });

      expect(fetchCalls.filter((call) => call.method === 'DELETE').map((call) => call.url))
        .toEqual(['http://crowdsec:8080/v1/decisions?value=1.2.3.4']);
      // The cache drops the expired decision but keeps the list's other IPs and the alert.
      expect(database.getDecisionById('31')).toBeFalsy();
      expect(database.getDecisionById('32')).toBeTruthy();
      expect(database.getAlertInternalId('default', 30)).not.toBeNull();
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'cleanup.by-ip',
        deleted_alerts: 0,
        deleted_decisions: 1,
        outcome: 'success',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('per-instance IP cleanup reports a partial result when expiring decisions by value fails', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') return Response.json({ message: 'boom' }, { status: 500 });
        if (url.includes('/v1/alerts?') && new URL(url).searchParams.get('value') === '1.2.3.4') return Response.json([sampleAlert()]);
        return undefined;
      },
    });
    try {
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4', scope: 'instance', instance_id: 'default' }),
      }));
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({
        results: [{
          instance_id: 'default',
          success: false,
          result: { deleted_alerts: 1, deleted_decisions: 1, failed: [{ kind: 'decision', id: '1.2.3.4' }] },
        }],
      });
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'cleanup.by-ip',
        instance_results: [{ instance_id: 'default', instance: 'CrowdSec', outcome: 'partial' }],
        outcome: 'partial',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('identifies successful and failed targets in partial bulk deletions', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        if (url.endsWith('/v1/decisions/20') && init?.method === 'DELETE') {
          return Response.json({ error: 'boom' }, { status: 500 });
        }
        return undefined;
      },
    });
    try {
      seedAlert(database, sampleAlert());
      seedAlert(database, sampleSimulatedAlert());
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: ['10', '20'] }),
      }));
      expect(response.status).toBe(200);

      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'decision.delete',
        decision_ids: ['10', '20'],
        target_results: [
          { id: '10', value: '1.2.3.4', outcome: 'success' },
          { id: '20', value: '5.6.7.8', outcome: 'failure' },
        ],
        requested_decisions: 2,
        deleted_decisions: 1,
        outcome: 'partial',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('records an upstream deletion when the local cache update fails', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController();
    const deleteSpy = vi.spyOn(database, 'deleteDecision').mockImplementationOnce(() => {
      throw new Error('local database write failed');
    });
    try {
      seedAlert(database, sampleAlert());
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions/10', {
        method: 'DELETE',
      }));
      expect(response.status).toBe(500);

      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'decision.delete',
        decision_ids: ['10'],
        target_results: [{ id: '10', value: '1.2.3.4', outcome: 'partial' }],
        remote_deleted: true,
        local_cache_updated: false,
        outcome: 'partial',
      })]);
    } finally {
      deleteSpy.mockRestore();
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('stays silent when audit logging is disabled', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController({
      env: { CONFIG_AUDIT_ENABLED: 'false' },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    try {
      await lapiClient.login();
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '5.6.7.8', duration: '4h', type: 'ban', reason: 'manual' }),
      }));
      expect(response.status).toBe(200);

      expect(auditEntries(logSpy)).toEqual([]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('appends audit entries to the configured log file', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const logFile = path.join(tempDir, 'logs', 'audit.log');
    const { controller, database, lapiClient } = createController({
      env: { CONFIG_AUDIT_LOG_FILE: logFile },
      initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    });
    try {
      await lapiClient.login();
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '5.6.7.8', duration: '4h', type: 'ban', reason: 'manual' }),
      }));
      expect(response.status).toBe(200);

      const lines = readFileSync(logFile, 'utf8').trimEnd().split('\n');
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0])).toEqual(expect.objectContaining({
        user: 'disabled-auth',
        action: 'decision.add',
        ip: '5.6.7.8',
        outcome: 'success',
      }));
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });
});
