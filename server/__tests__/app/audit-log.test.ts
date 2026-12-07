import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, test, vi, type MockInstance } from 'vitest';
import type { CrowdsecDatabase } from '../../database';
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

/**
 * The active decisions of a mocked LAPI. Like CrowdSec, expiring by ID always
 * succeeds for a known decision, and expiring by value counts only the active ones.
 */
function createLapiDecisions(decisions: Record<string, string>) {
  const active = new Map(Object.entries(decisions));
  return {
    expire(id: string) {
      active.delete(id);
    },
    resolve(url: string, init?: RequestInit): Response | undefined {
      if (init?.method !== 'DELETE') return undefined;
      const byId = url.match(/\/v1\/decisions\/(\d+)$/);
      if (byId) {
        active.delete(byId[1]);
        return Response.json({ message: 'Deleted' });
      }
      if (!url.includes('/v1/decisions?')) return undefined;
      const value = new URL(url).searchParams.get('value');
      const expired = Array.from(active).filter(([, decisionValue]) => decisionValue === value).map(([id]) => id);
      for (const id of expired) active.delete(id);
      return Response.json({ nbDeleted: String(expired.length) });
    },
  };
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
    const lapiDecisions = createLapiDecisions({ 10: '1.2.3.4' });
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        const decisionResponse = lapiDecisions.resolve(url, init);
        if (decisionResponse) return decisionResponse;
        if (url.includes('/v1/alerts?') && new URL(url).searchParams.get('value') === '1.2.3.4') return Response.json([sampleAlert()]);
        return undefined;
      },
    });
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
    // The alert's own decision is still active.
    const lapiDecisions = createLapiDecisions({ 10: '1.2.3.4' });
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        const decisionResponse = lapiDecisions.resolve(url, init);
        if (decisionResponse) return decisionResponse;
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

      // The alert's own decision is expired by ID before the others are expired by value.
      expect(fetchCalls.filter((call) => call.method === 'DELETE' && call.url.includes('/v1/decisions')).map((call) => call.url))
        .toEqual(['http://crowdsec:8080/v1/decisions/10', 'http://crowdsec:8080/v1/decisions?value=1.2.3.4']);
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
      await vi.waitFor(() => expect(fetchCalls.some((call) => call.method === 'DELETE' && call.url.endsWith('/v1/alerts/1'))).toBe(true));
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

  test('IP cleanup without a scope also expires an active ban the cache does not hold', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        // A blocklist ban for the IP that has not been synced yet.
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') return Response.json({ nbDeleted: '1' });
        return undefined;
      },
    });
    try {
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4' }),
      }));
      expect(response.status).toBe(200);
      // The single-instance response stays unwrapped.
      expect(await response.json()).toEqual(expect.objectContaining({
        ip: '1.2.3.4',
        requested_alerts: 0,
        deleted_alerts: 0,
        deleted_decisions: 1,
        failed: [],
      }));
      expect(fetchCalls.filter((call) => call.method === 'DELETE').map((call) => call.url))
        .toEqual(['http://crowdsec:8080/v1/decisions?value=1.2.3.4']);
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        action: 'cleanup.by-ip',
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

  test('IP cleanup keeps a ban that was cached while LAPI expired the earlier ones', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stopAt = new Date(Date.now() + 24 * 3_600_000).toISOString();
    const blocklistAlert = sampleAlert({
      id: 30,
      uuid: 'blocklist-30',
      scenario: 'lists:firehol',
      source: { scope: 'lists:firehol', value: 'firehol' },
      decisions: [{ id: 31, type: 'ban', value: '1.2.3.4', duration: '24h', stop_at: stopAt, origin: 'lists', simulated: false }],
    });
    let cache: CrowdsecDatabase | undefined;
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') {
          // A refresh caches a new ban for the IP after LAPI picked what to expire.
          seedAlert(cache!, sampleAlert({
            id: 40,
            uuid: 'alert-40',
            source: { scope: 'lists:other', value: 'other' },
            decisions: [{ id: 41, type: 'ban', value: '1.2.3.4', duration: '24h', stop_at: stopAt, origin: 'lists', simulated: false }],
          }));
          return Response.json({ nbDeleted: '1' });
        }
        return undefined;
      },
    });
    cache = database;
    try {
      seedAlert(database, blocklistAlert);
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4' }),
      }));
      expect(response.status).toBe(200);
      expect(database.getDecisionById('31')).toBeFalsy();
      expect(database.getDecisionById('41')).toBeTruthy();
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('IP cleanup finds an alert for the IP that also holds a CAPI decision', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') return Response.json({ nbDeleted: '0' });
        if (!url.includes('/v1/alerts?') || (init?.method && init.method !== 'GET')) return undefined;
        // LAPI leaves out alerts with CAPI or Lists decisions unless include_capi=true.
        const params = new URL(url).searchParams;
        return Response.json(params.get('value') === '1.2.3.4' && params.get('include_capi') === 'true'
          ? [sampleAlert({ decisions: [{ id: 10, type: 'ban', value: '1.2.3.4', duration: '30m', origin: 'CAPI', simulated: false }] })]
          : []);
      },
    });
    try {
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4' }),
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expect.objectContaining({ deleted_alerts: 1, deleted_decisions: 1 }));
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('IP cleanup counts a standalone ban next to a linked decision that LAPI reports as 0s', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        // Decision 10 ran out a moment ago; only the standalone ban 90 is still active.
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') return Response.json({ nbDeleted: '1' });
        if (url.includes('/v1/alerts?') && new URL(url).searchParams.get('value') === '1.2.3.4') {
          // LAPI rounds the remaining time to whole seconds, so the expired decision arrives as 0s.
          return Response.json([sampleAlert({ decisions: [{ id: 10, type: 'ban', value: '1.2.3.4', duration: '0s', origin: 'manual', simulated: false }] })]);
        }
        return undefined;
      },
    });
    try {
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4' }),
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expect.objectContaining({ deleted_alerts: 1, deleted_decisions: 2 }));
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({ deleted_decisions: 2 })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('IP cleanup counts a standalone ban when something else expires a linked one after the lookup', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    // Decision 10 belongs to the alert for the IP; 90 sits in an alert with another source.
    const lapiDecisions = createLapiDecisions({ 10: '1.2.3.4', 90: '1.2.3.4' });
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        const decisionResponse = lapiDecisions.resolve(url, init);
        if (decisionResponse) return decisionResponse;
        if (url.includes('/v1/alerts?') && new URL(url).searchParams.get('value') === '1.2.3.4') {
          // Another request expires decision 10 right after LAPI answered the lookup.
          queueMicrotask(() => lapiDecisions.expire('10'));
          return Response.json([sampleAlert()]);
        }
        return undefined;
      },
    });
    try {
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4' }),
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expect.objectContaining({ deleted_alerts: 1, deleted_decisions: 2 }));
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({ deleted_decisions: 2 })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('IP cleanup fails, without expiring anything, when LAPI returns an alert it cannot identify', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url) => {
        if (url.includes('/v1/alerts?') && new URL(url).searchParams.get('value') === '1.2.3.4') {
          const { id: _id, ...withoutId } = sampleAlert();
          return Response.json([withoutId]);
        }
        return undefined;
      },
    });
    try {
      seedAlert(database, sampleAlert());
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
        results: [{ instance_id: 'default', success: false, error: expect.stringContaining('without a valid ID') }],
      });
      expect(fetchCalls.some((call) => call.method === 'DELETE')).toBe(false);
      expect(database.getAlertInternalId('default', 1)).not.toBeNull();
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      errorSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('IP cleanup queues every alert and reports partial progress when LAPI refuses an expiry', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const first = sampleAlert();
    const second = sampleAlert({
      id: 2,
      uuid: 'alert-2',
      decisions: [{ id: 20, type: 'ban', value: '1.2.3.4', duration: '30m', origin: 'manual', simulated: false }],
    });
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        if (url.includes('/v1/alerts?') && new URL(url).searchParams.get('value') === '1.2.3.4') return Response.json([first, second]);
        // Decision 10 expires; then the machine loses the permission to expire decisions.
        if (init?.method === 'DELETE' && url.includes('/v1/decisions') && !url.endsWith('/v1/decisions/10')) {
          return Response.json({ message: 'forbidden' }, { status: 403 });
        }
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
      const json = await response.json() as { results: Array<{ success: boolean; result?: { deleted_alerts: number; failed: Array<{ id: string }> } }> };
      expect(json.results[0]).toMatchObject({ success: false, result: { deleted_alerts: 2, deleted_decisions: 2 } });
      expect(json.results[0].result!.failed.map((failure) => failure.id)).toEqual(['default:2', '1.2.3.4']);
      // Both alerts stay queued; only the first one's decisions are recorded as expired.
      expect(database.getAlertDeletionTombstone('default\u00001')?.decisions_deleted_at).toBeTruthy();
      expect(database.getAlertDeletionTombstone('default\u00002')).toMatchObject({ decisions_deleted_at: null });
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({
        instance_results: [{ instance_id: 'default', instance: 'CrowdSec', outcome: 'partial' }],
        deleted_alerts: 2,
        outcome: 'partial',
      })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      errorSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('IP cleanup counts the decision of an alert an earlier request queued only once', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const lapiDecisions = createLapiDecisions({ 10: '1.2.3.4' });
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        const decisionResponse = lapiDecisions.resolve(url, init);
        if (decisionResponse) return decisionResponse;
        if (url.includes('/v1/alerts?') && new URL(url).searchParams.get('value') === '1.2.3.4') return Response.json([sampleAlert()]);
        return undefined;
      },
    });
    try {
      // An earlier cleanup queued the alert, but the queue has not expired its decision yet.
      database.queueAlertDeletion('default\u00001', ['10'], new Date().toISOString());
      database.refreshAlertDeletionTombstones();
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4' }),
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expect.objectContaining({ deleted_alerts: 1, deleted_decisions: 1, failed: [] }));
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({ deleted_decisions: 1 })]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('overlapping IP cleanups count a ban once each and leave the held alert unscheduled', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const lapiDecisions = createLapiDecisions({ 10: '1.2.3.4' });
    let releaseExpiry = () => {};
    const expiryHeld = new Promise<void>((resolve) => { releaseExpiry = resolve; });
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        // The first cleanup's expiry of decision 10 is still running when the second one starts.
        if (init?.method === 'DELETE' && url.endsWith('/v1/decisions/10')) {
          return expiryHeld.then(() => lapiDecisions.resolve(url, init)!);
        }
        const decisionResponse = lapiDecisions.resolve(url, init);
        if (decisionResponse) return decisionResponse;
        if (url.includes('/v1/alerts?') && new URL(url).searchParams.get('value') === '1.2.3.4') return Response.json([sampleAlert()]);
        return undefined;
      },
    });
    const cleanup = () => controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: '1.2.3.4' }),
    }));
    try {
      await lapiClient.login();

      const first = cleanup();
      await vi.waitFor(() => expect(fetchCalls.some((call) => call.url.endsWith('/v1/decisions/10'))).toBe(true));
      const second = cleanup();
      await vi.waitFor(() => expect(fetchCalls.filter((call) => call.url.includes('/v1/alerts?'))).toHaveLength(4));

      // A queue run meanwhile skips the held alert, and must not keep rescheduling it.
      const getPending = vi.spyOn(database, 'getPendingAlertDeletions');
      const bulk = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [99] }),
      }));
      expect(bulk.status).toBe(200);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(getPending.mock.calls.length).toBeLessThan(5);
      expect(fetchCalls.some((call) => call.url.includes('/v1/decisions?'))).toBe(false);

      releaseExpiry();
      for (const response of await Promise.all([first, second])) {
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual(expect.objectContaining({ deleted_alerts: 1, deleted_decisions: 1, failed: [] }));
      }
      expect(fetchCalls.filter((call) => call.url.endsWith('/v1/decisions/10'))).toHaveLength(1);
      // The queue picks the alert up again once the cleanups release it.
      await vi.waitFor(() => expect(fetchCalls.some((call) => call.method === 'DELETE' && call.url.endsWith('/v1/alerts/1'))).toBe(true));
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test.each([
    { placeholder: '0.0.0.0', lookupFails: false },
    // LAPI stores the source as supplied, so the expanded spelling reaches the cleanup too.
    { placeholder: '0:0:0:0:0:0:0:0', lookupFails: false },
    { placeholder: '::', lookupFails: true },
  ])('IP cleanup for the placeholder $placeholder only expires decisions for that value', async ({ placeholder, lookupFails }) => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    // A blocklist import: one alert with the placeholder source, holding bans for other IPs.
    const blocklistAlert = sampleAlert({
      id: 30,
      uuid: 'blocklist-30',
      scenario: 'lists:firehol',
      source: { scope: 'ip', ip: placeholder, value: placeholder },
      decisions: [
        { id: 31, type: 'ban', value: '1.1.1.1', duration: '24h', origin: 'lists', simulated: false },
        { id: 32, type: 'ban', value: '2.2.2.2', duration: '24h', origin: 'lists', simulated: false },
      ],
    });
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') return Response.json({ nbDeleted: '0' });
        if (url.includes('/v1/alerts?')) {
          // A lookup of the placeholder would find the list's alert, or time out on a large import.
          return lookupFails
            ? Response.json({ message: 'timeout' }, { status: 500 })
            : Response.json(new URL(url).searchParams.get('value') === placeholder ? [blocklistAlert] : []);
        }
        return undefined;
      },
    });
    try {
      seedAlert(database, blocklistAlert);
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: placeholder }),
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expect.objectContaining({ deleted_alerts: 0, deleted_decisions: 0, failed: [] }));
      // No alert lookup, and only decisions for the exact value are expired; the list's bans and its alert stay.
      expect(fetchCalls.some((call) => call.url.includes('/v1/alerts?'))).toBe(false);
      expect(fetchCalls.filter((call) => call.method === 'DELETE').map((call) => call.url))
        .toEqual([`http://crowdsec:8080/v1/decisions?${new URLSearchParams({ value: placeholder }).toString()}`]);
      expect(database.getAlertInternalId('default', 30)).not.toBeNull();
      expect(database.getDecisionById('31')).toBeTruthy();
      expect(database.getDecisionById('32')).toBeTruthy();
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      errorSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('IP cleanup keeps a cached ban when LAPI answers the expiry with a sign-in page', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const blocklistAlert = sampleAlert({
      id: 30,
      uuid: 'blocklist-30',
      scenario: 'lists:firehol',
      source: { scope: 'lists:firehol', value: 'firehol' },
      decisions: [{ id: 31, type: 'ban', value: '1.2.3.4', duration: '24h', origin: 'lists', simulated: false }],
    });
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        // A proxy in front of LAPI answers with its sign-in page and status 200.
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') {
          return new Response('<html>Sign in</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
        }
        return undefined;
      },
    });
    try {
      seedAlert(database, blocklistAlert);
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '1.2.3.4' }),
      }));
      expect(response.status).toBe(502);
      expect(await response.json()).toMatchObject({
        results: [{ success: false, result: { failed: [{ kind: 'decision', id: '1.2.3.4' }] } }],
      });
      expect(database.getDecisionById('31')).toBeTruthy();
      expect(auditEntries(logSpy)).toEqual([expect.objectContaining({ action: 'cleanup.by-ip', outcome: 'failure' })]);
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
