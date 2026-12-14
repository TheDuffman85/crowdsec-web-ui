import path from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { CrowdsecDatabase } from '../../database';
import { DatabaseSyncWorker } from '../../sync-worker-client';
import {
  createController,
  destroyTempDir,
  sampleAlert,
  sampleManualWebUiAlert,
  sampleSimulatedAlert,
  seedAlert,
  tempDir,
} from './harness';

/** The deletion queue's key for an alert of the single configured instance. */
const queueKey = (alertId: string) => `default\u0000${alertId}`;

describe('createApp deletion workflows', () => {
  test('single alert delete immediately hides the alert while backend deletion completes', async () => {
    const { controller, database, lapiClient, fetchCalls } = createController();
    seedAlert(database, sampleAlert());
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/1', {
      method: 'DELETE',
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({
      requested_alerts: 1,
      requested_decisions: 1,
      deleted_alerts: 1,
      deleted_decisions: 1,
      failed: [],
    }));
    await vi.waitFor(() => {
      expect(fetchCalls.some((call) => call.url.endsWith('/v1/alerts/1') && call.method === 'DELETE')).toBe(true);
    });
    const decisionDeleteIndex = fetchCalls.findIndex((call) => call.url.endsWith('/v1/decisions/10') && call.method === 'DELETE');
    const alertDeleteIndex = fetchCalls.findIndex((call) => call.url.endsWith('/v1/alerts/1') && call.method === 'DELETE');
    expect(decisionDeleteIndex).toBeGreaterThanOrEqual(0);
    expect(alertDeleteIndex).toBeGreaterThan(decisionDeleteIndex);
    expect(database.countAlerts()).toBe(0);
    expect(database.getDecisionById('10')).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('returns the delete response without waiting for backend LAPI deletion', async () => {
    let releaseDecisionDelete: ((response: Response) => void) | undefined;
    const decisionDeleteBlocked = new Promise<Response>((resolve) => {
      releaseDecisionDelete = resolve;
    });
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        if (url.endsWith('/v1/decisions/10') && init?.method === 'DELETE') {
          return decisionDeleteBlocked;
        }
        return undefined;
      },
    });
    seedAlert(database, sampleAlert());
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/1', {
      method: 'DELETE',
    }));

    expect(response.status).toBe(200);
    expect(database.countAlerts()).toBe(0);
    expect(database.getAlertDeletionTombstone(queueKey('1'))?.completed_at).toBeNull();
    expect(fetchCalls.some((call) => call.url.endsWith('/v1/alerts/1') && call.method === 'DELETE')).toBe(false);

    releaseDecisionDelete?.(Response.json({ message: 'Deleted' }));
    await vi.waitFor(() => {
      expect(database.getAlertDeletionTombstone(queueKey('1'))?.completed_at).not.toBeNull();
    });

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('logs queued and executed alert and decision deletion lifecycle', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController();
    try {
      seedAlert(database, sampleAlert());
      await lapiClient.login();

      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/1', {
        method: 'DELETE',
      }));
      expect(response.status).toBe(200);
      await vi.waitFor(() => {
        expect(database.getAlertDeletionTombstone(queueKey('1'))?.completed_at).not.toBeNull();
      });
      await vi.waitFor(() => {
        expect(logSpy.mock.calls.some((call) => String(call[0]).includes('[deletion-queue] Queue is empty'))).toBe(true);
      });

      const messages = logSpy.mock.calls.map((call) => String(call[0]));
      expect(messages.some((message) => message.includes('[deletion-queue] Queued 1 alert deletion(s) and 1 decision deletion(s)'))).toBe(true);
      expect(messages.some((message) => message.includes('[deletion-queue] Deleted alert 1 and 1 linked decision(s)'))).toBe(true);
      expect(messages.some((message) => message.includes('[deletion-queue] Queue is empty'))).toBe(true);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('logs when a decision is added', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { controller, database, lapiClient } = createController({
      initialCacheState: {
        isInitialized: true,
        isComplete: true,
        lastUpdate: new Date().toISOString(),
      },
    });
    try {
      await lapiClient.login();
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ip: '5.6.7.8', duration: '4h', type: 'ban', reason: 'manual' }),
      }));

      expect(response.status).toBe(200);
      expect(logSpy.mock.calls.some((call) =>
        String(call[0]).includes('[decisions] Added ban decision for 5.6.7.8 (4h, manual/web-ui).'),
      )).toBe(true);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      logSpy.mockRestore();
      destroyTempDir();
    }
  });

  test('waits for the configured bouncer propagation delay before deleting an owning alert', async () => {
    let decisionDeletedAt = 0;
    let alertDeletedAt = 0;
    const { controller, database, lapiClient } = createController({
      env: { CROWDSEC_BOUNCER_PROPAGATION_DELAY: '30ms' },
      fetchResolver: (url, init) => {
        if (url.endsWith('/v1/decisions/10') && init?.method === 'DELETE') {
          decisionDeletedAt = performance.now();
        }
        if (url.endsWith('/v1/alerts/1') && init?.method === 'DELETE') {
          alertDeletedAt = performance.now();
        }
        return undefined;
      },
    });
    seedAlert(database, sampleAlert());
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/1', {
      method: 'DELETE',
    }));

    expect(response.status).toBe(200);
    expect(decisionDeletedAt).toBeGreaterThan(0);
    expect(alertDeletedAt).toBe(0);
    await vi.waitFor(() => expect(alertDeletedAt).toBeGreaterThan(0));
    expect(alertDeletedAt - decisionDeletedAt).toBeGreaterThanOrEqual(20);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('processes durable alert deletions before historical sync and blocks stale sync restoration', async () => {
    const { controller, database, fetchCalls } = createController({
      env: {
        CROWDSEC_REFRESH_INTERVAL: 'manual',
        CROWDSEC_HEARTBEAT_INTERVAL: 'manual',
      },
      fetchResolver: (url, init) => {
        if (url.includes('/v1/alerts?') && (!init?.method || init.method === 'GET')) {
          return Response.json([sampleAlert()]);
        }
        return undefined;
      },
    });
    seedAlert(database, sampleAlert());
    const queue = database.transaction(() => {
      database.queueAlertDeletion(queueKey('1'), ['10'], new Date(Date.now() - 60_000).toISOString());
      database.deleteDecisionsByAlertId('1');
      database.deleteAlert('1');
    });
    queue(undefined);

    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'));

    const alertDeleteIndex = fetchCalls.findIndex((call) => call.url.endsWith('/v1/alerts/1') && call.method === 'DELETE');
    const firstHistoricalSyncIndex = fetchCalls.findIndex((call) => call.url.includes('/v1/alerts?') && call.method === 'GET');
    expect(alertDeleteIndex).toBeGreaterThanOrEqual(0);
    expect(firstHistoricalSyncIndex).toBeGreaterThan(alertDeleteIndex);
    expect(database.getAlertDeletionTombstone(queueKey('1'))?.completed_at).not.toBeNull();
    expect(database.countAlerts()).toBe(0);
    expect(database.countDecisions()).toBe(0);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('records deletion queue progress in batched transactions', async () => {
    const { controller, database, fetchCalls } = createController({
      env: {
        CROWDSEC_REFRESH_INTERVAL: 'manual',
        CROWDSEC_HEARTBEAT_INTERVAL: 'manual',
      },
    });
    const requestedAt = new Date(Date.now() - 60_000).toISOString();
    database.transaction(() => {
      for (let id = 1; id <= 250; id += 1) database.queueAlertDeletion(queueKey(String(id)), [], requestedAt);
    })(undefined);
    const sqlite = database.db as unknown as { inTransaction: boolean };
    const completeAlertDeletion = database.completeAlertDeletion.bind(database);
    const completedInTransaction: boolean[] = [];
    vi.spyOn(database, 'completeAlertDeletion').mockImplementation((alertId, completedAt) => {
      completedInTransaction.push(sqlite.inTransaction);
      completeAlertDeletion(alertId, completedAt);
    });

    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'));

    expect(fetchCalls.filter((call) => /\/v1\/alerts\/\d+$/.test(call.url) && call.method === 'DELETE')).toHaveLength(250);
    expect(database.getPendingAlertDeletions()).toEqual([]);
    expect(completedInTransaction).toHaveLength(250);
    expect(completedInTransaction.every(Boolean)).toBe(true);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('limits queued deletions to four concurrent LAPI requests and keeps decisions before their alert', async () => {
    let inFlight = 0;
    let peak = 0;
    const order: string[] = [];
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        if (init?.method !== 'DELETE') return undefined;
        order.push(new URL(url).pathname);
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        return new Promise<Response>((resolve) => {
          setTimeout(() => {
            inFlight -= 1;
            resolve(Response.json({ message: 'Deleted' }));
          }, 2);
        });
      },
    });
    await lapiClient.login();
    const requestedAt = new Date(Date.now() - 60_000).toISOString();
    database.transaction(() => {
      for (let id = 100; id < 130; id += 1) database.queueAlertDeletion(queueKey(String(id)), [String(id + 1000)], requestedAt);
    })(undefined);

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [99] }),
    }));
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(database.getPendingAlertDeletions()).toEqual([]));

    expect(peak).toBe(4);
    for (let id = 100; id < 130; id += 1) {
      expect(order.indexOf(`/v1/decisions/${id + 1000}`)).toBeGreaterThanOrEqual(0);
      expect(order.indexOf(`/v1/alerts/${id}`)).toBeGreaterThan(order.indexOf(`/v1/decisions/${id + 1000}`));
    }

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('schedules a queue too large to spread into Math.min', async () => {
    const { controller, database } = createController();
    const row = {
      alert_id: queueKey('1'),
      decision_ids_json: '[]',
      requested_at: new Date().toISOString(),
      decisions_deleted_at: new Date().toISOString(),
      delete_after: new Date(Date.now() + 60_000).toISOString(),
      completed_at: null,
      attempt_count: 0,
      last_attempt_at: null,
      last_error: null,
    };
    const getPending = vi.spyOn(database, 'getPendingAlertDeletions').mockReturnValue(Array.from({ length: 200_000 }, () => row));
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/bulk-delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: [99] }),
      }));
      expect(response.status).toBe(200);
      await vi.waitFor(() => expect(getPending.mock.calls.length).toBeGreaterThanOrEqual(2));
      expect(errorSpy.mock.calls.filter((call) => String(call[0]).includes('Pending alert deletion processor failed'))).toEqual([]);
    } finally {
      errorSpy.mockRestore();
      getPending.mockRestore();
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('removes bulk deleted alerts from the search index', async () => {
    const { controller, database, lapiClient } = createController();
    seedAlert(database, sampleAlert({ id: 1, uuid: 'a-1', message: 'firstneedle', decisions: [] }));
    seedAlert(database, sampleAlert({ id: 2, uuid: 'a-2', message: 'secondneedle', decisions: [] }));
    seedAlert(database, sampleAlert({ id: 3, uuid: 'a-3', message: 'thirdneedle', decisions: [] }));
    await lapiClient.login();
    const indexed = () => (database.db.prepare('SELECT rowid AS id FROM alerts_fts ORDER BY rowid').all() as Array<{ id: number }>).map((row) => row.id);
    expect(indexed()).toEqual([1, 2, 3]);

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [1, 3] }),
    }));

    expect(response.status).toBe(200);
    expect(indexed()).toEqual([2]);
    expect(database.countAlerts()).toBe(1);

    const single = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/2', { method: 'DELETE' }));
    expect(single.status).toBe(200);
    expect(indexed()).toEqual([]);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('evaluates notification rules after bulk deleting by instance refs and coalesces overlapping runs', async () => {
    const { controller, database, lapiClient } = createController();
    const instanceId = controller.config.instances[0].id;
    seedAlert(database, sampleAlert());
    seedAlert(database, sampleAlert({ id: 3, uuid: 'alert-3', decisions: [{ ...sampleAlert().decisions![0], id: 30 }] }));
    await lapiClient.login();
    const loadRules = vi.spyOn(database, 'listNotificationRules');
    const post = (ids: number[]) => controller.fetch(new Request('http://localhost/crowdsec/api/alerts/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refs: ids.map((id) => ({ instance_id: instanceId, id })) }),
    }));

    expect((await post([1])).status).toBe(200);
    expect((await post([3])).status).toBe(200);

    await vi.waitFor(() => expect(loadRules.mock.calls.length).toBeGreaterThan(0));
    expect(loadRules.mock.calls.length).toBeLessThanOrEqual(2);

    loadRules.mockRestore();
    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('completes queued deletion when the alert is already missing from LAPI', async () => {
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        if (url.endsWith('/v1/alerts/1') && init?.method === 'DELETE') {
          return Response.json({ message: 'ent: alert not found' }, { status: 500 });
        }
        return undefined;
      },
    });
    seedAlert(database, sampleAlert());
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/1', {
      method: 'DELETE',
    }));

    expect(response.status).toBe(200);
    await vi.waitFor(() => {
      expect(database.getAlertDeletionTombstone(queueKey('1'))?.completed_at).not.toBeNull();
    });
    expect(database.getAlertDeletionTombstone(queueKey('1'))?.last_error).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('continues queued alert deletion when a linked decision is already missing from LAPI', async () => {
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        if (url.endsWith('/v1/decisions/10') && init?.method === 'DELETE') {
          return Response.json(
            { message: "decision with id '10' doesn't exist: delete failed" },
            { status: 500 },
          );
        }
        return undefined;
      },
    });
    seedAlert(database, sampleAlert());
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/1', {
      method: 'DELETE',
    }));

    expect(response.status).toBe(200);
    await vi.waitFor(() => {
      expect(database.getAlertDeletionTombstone(queueKey('1'))?.completed_at).not.toBeNull();
    });
    expect(fetchCalls.some((call) => call.url.endsWith('/v1/alerts/1') && call.method === 'DELETE')).toBe(true);
    expect(database.getAlertDeletionTombstone(queueKey('1'))?.last_error).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('stops retrying expired queue entries while retaining their sync tombstones', async () => {
    const { controller, database, fetchCalls } = createController({
      env: {
        CROWDSEC_DELETION_QUEUE_MAX_AGE: '1s',
        CROWDSEC_HEARTBEAT_INTERVAL: 'manual',
        CROWDSEC_REFRESH_INTERVAL: 'manual',
      },
      fetchResolver: (url, init) => {
        if (url.includes('/v1/alerts?') && (!init?.method || init.method === 'GET')) {
          return Response.json([sampleAlert()]);
        }
        return undefined;
      },
    });
    seedAlert(database, sampleAlert());
    const queue = database.transaction(() => {
      database.queueAlertDeletion(queueKey('1'), ['10'], new Date(Date.now() - 60_000).toISOString());
      database.deleteDecisionsByAlertId('1');
      database.deleteAlert('1');
    });
    queue(undefined);

    controller.startBackgroundTasks();

    await vi.waitFor(() => {
      expect(database.getAlertDeletionTombstone(queueKey('1'))?.completed_at).not.toBeNull();
    });
    expect(database.getAlertDeletionTombstone(queueKey('1'))?.last_error).toContain('Maximum deletion queue age of 1s exceeded');
    expect(fetchCalls.some((call) =>
      /\/v1\/(?:alerts|decisions)\/\d+$/.test(call.url) && call.method === 'DELETE',
    )).toBe(false);
    await vi.waitFor(() => expect(controller.getSyncStatus().state).toBe('complete'));
    expect(database.countAlerts()).toBe(0);
    expect(database.countDecisions()).toBe(0);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('bulk alert delete immediately hides alerts before backend deletion completes', async () => {
    const { controller, database, lapiClient, fetchCalls } = createController();
    seedAlert(database, sampleAlert());
    seedAlert(database, sampleManualWebUiAlert());
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [1, 3] }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({
      requested_alerts: 2,
      requested_decisions: 2,
      deleted_alerts: 2,
      deleted_decisions: 2,
      failed: [],
    }));
    await vi.waitFor(() => {
      expect(fetchCalls.filter((call) => /\/v1\/alerts\/(1|3)$/.test(call.url) && call.method === 'DELETE')).toHaveLength(2);
    });
    const decisionDeleteIndexes = fetchCalls.flatMap((call, index) => /\/v1\/decisions\/(10|30)$/.test(call.url) && call.method === 'DELETE' ? [index] : []);
    const alertDeleteIndexes = fetchCalls.flatMap((call, index) => /\/v1\/alerts\/(1|3)$/.test(call.url) && call.method === 'DELETE' ? [index] : []);
    expect(decisionDeleteIndexes).toHaveLength(2);
    expect(alertDeleteIndexes).toHaveLength(2);
    expect(alertDeleteIndexes[0]).toBeGreaterThan(decisionDeleteIndexes[0]);
    expect(alertDeleteIndexes[1]).toBeGreaterThan(decisionDeleteIndexes[1]);
    expect(database.countAlerts()).toBe(0);
    expect(database.getActiveDecisions(new Date().toISOString())).toHaveLength(0);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('alert delete still purges alerts which have no linked decisions', async () => {
    const { controller, database, lapiClient, fetchCalls } = createController();
    seedAlert(database, sampleAlert({ id: 6, uuid: 'alert-6', decisions: [] }));
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/6', {
      method: 'DELETE',
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({
      requested_alerts: 1,
      requested_decisions: 0,
      deleted_alerts: 1,
      deleted_decisions: 0,
      failed: [],
    }));
    await vi.waitFor(() => {
      expect(fetchCalls.some((call) => call.url.endsWith('/v1/alerts/6') && call.method === 'DELETE')).toBe(true);
    });
    expect(fetchCalls.some((call) => call.url.endsWith('/v1/alerts/6') && call.method === 'DELETE')).toBe(true);
    expect(database.countAlerts()).toBe(0);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('bulk decision delete removes only the selected decisions', async () => {
    const { controller, database, lapiClient } = createController();
    seedAlert(database, sampleAlert());
    seedAlert(database, sampleSimulatedAlert());
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [10] }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({
      requested_decisions: 1,
      deleted_alerts: 0,
      deleted_decisions: 1,
      failed: [],
    }));
    expect(database.getDecisionById('10')).toBeNull();
    expect(database.getDecisionById('20')).not.toBeNull();
    expect(database.countAlerts()).toBe(2);

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test.each([
    ['single', () => new Request('http://localhost/crowdsec/api/decisions/10', { method: 'DELETE' })],
    ['bulk', () => new Request('http://localhost/crowdsec/api/decisions/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [10] }),
    })],
  ] as const)('%s decision delete answers while a sync holds the database queue', async (_kind, request) => {
    const database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    seedAlert(database, sampleAlert());
    const worker = new DatabaseSyncWorker({ dbPath: database.cachePath, timeoutMs: 5000 });
    const { controller, lapiClient, fetchCalls } = createController({ database, syncWorker: worker });
    const cacheUpdates: string[][] = [];
    const unsubscribe = controller.subscribeCacheUpdates((_updatedAt, instanceIds) => cacheUpdates.push(instanceIds));
    let releaseSync!: () => void;
    // Stands in for a sync refresh, whose transaction holds the queue through its LAPI requests.
    const sync = worker.runExclusive(() => new Promise<void>((resolve) => { releaseSync = resolve; }));
    try {
      await lapiClient.login();

      const response = await controller.fetch(request());

      expect(response.status).toBe(200);
      expect(fetchCalls.some((call) => call.url.endsWith('/v1/decisions/10') && call.method === 'DELETE')).toBe(true);
      expect(database.getDecisionById('10')).not.toBeNull();
      expect(cacheUpdates).toEqual([]);

      releaseSync();
      await sync;
      await vi.waitFor(() => {
        expect(database.getDecisionById('10')).toBeNull();
        expect(cacheUpdates).toEqual([['default']]);
      });
    } finally {
      releaseSync();
      unsubscribe();
      controller.stopBackgroundTasks();
      worker.close();
      database.close();
      destroyTempDir();
    }
  });

  test('cleanup by IP expires decisions before deleting their alerts', async () => {
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        // Decision 10 of alert 1 is expired by ID first, so expiring by value only finds the standalone decision 90.
        if (url.includes('/v1/decisions?') && init?.method === 'DELETE') {
          const linkedExpired = fetchCalls.some((call) => call.url.endsWith('/v1/decisions/10') && call.method === 'DELETE');
          return Response.json({ nbDeleted: linkedExpired ? '1' : '2' });
        }
        if (url.includes('/v1/alerts?') && new URL(url).searchParams.get('value') === '1.2.3.4') return Response.json([sampleAlert()]);
        return undefined;
      },
    });
    seedAlert(database, sampleAlert());
    seedAlert(database, sampleSimulatedAlert());
    database.insertDecision({
      $id: '90',
      $uuid: '90',
      $alert_id: 999,
      $created_at: '2026-03-23T12:00:00.000Z',
      $stop_at: '2030-01-01T00:00:00.000Z',
      $value: '1.2.3.4',
      $type: 'ban',
      $origin: 'manual',
      $scenario: 'manual/web-ui',
      $raw_data: JSON.stringify({
        id: 90,
        created_at: '2026-03-23T12:00:00.000Z',
        scenario: 'manual/web-ui',
        value: '1.2.3.4',
        stop_at: '2030-01-01T00:00:00.000Z',
        type: 'ban',
        origin: 'manual',
        country: 'DE',
        as: 'Hetzner',
        target: 'ssh',
        alert_id: 999,
        simulated: false,
      }),
    });
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/cleanup/by-ip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: '1.2.3.4' }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({
      ip: '1.2.3.4',
      requested_alerts: 1,
      requested_decisions: 2,
      deleted_alerts: 1,
      deleted_decisions: 2,
      failed: [],
    }));
    await vi.waitFor(() => {
      expect(fetchCalls.some((call) => call.url.endsWith('/v1/alerts/1') && call.method === 'DELETE')).toBe(true);
    });
    const valueDeleteIndex = fetchCalls.findIndex((call) => call.url.endsWith('/v1/decisions?value=1.2.3.4') && call.method === 'DELETE');
    const alertDeleteIndex = fetchCalls.findIndex((call) => call.url.endsWith('/v1/alerts/1') && call.method === 'DELETE');
    const linkedDecisionDeleteIndex = fetchCalls.findIndex((call) => call.url.endsWith('/v1/decisions/10') && call.method === 'DELETE');
    // The alert's own decision is expired once, by the request, before its alert and before the others by value.
    expect(fetchCalls.filter((call) => call.url.endsWith('/v1/decisions/10') && call.method === 'DELETE')).toHaveLength(1);
    expect(linkedDecisionDeleteIndex).toBeGreaterThanOrEqual(0);
    expect(alertDeleteIndex).toBeGreaterThan(linkedDecisionDeleteIndex);
    expect(valueDeleteIndex).toBeGreaterThan(linkedDecisionDeleteIndex);
    expect(database.countAlerts()).toBe(1);
    expect(database.getDecisionById('10')).toBeNull();
    expect(database.getDecisionById('90')).toBeNull();
    expect(database.getDecisionById('20')).not.toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('bulk alert delete keeps failed backend work queued while alerts stay hidden', async () => {
    const { controller, database, lapiClient, fetchCalls } = createController({
      fetchResolver: (url, init) => {
        if (url.endsWith('/v1/decisions/20') && init?.method === 'DELETE') {
          return Response.json({ error: 'boom' }, { status: 500 });
        }
        return undefined;
      },
    });
    seedAlert(database, sampleAlert());
    seedAlert(database, sampleSimulatedAlert());
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [1, 2] }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({
      requested_alerts: 2,
      requested_decisions: 2,
      deleted_alerts: 2,
      deleted_decisions: 2,
      failed: [],
    }));
    await vi.waitFor(() => {
      expect(database.getAlertDeletionTombstone(queueKey('2'))?.last_error).toContain('HTTP 500');
    });
    expect(fetchCalls.some((call) => call.url.endsWith('/v1/alerts/1') && call.method === 'DELETE')).toBe(true);
    expect(fetchCalls.some((call) => call.url.endsWith('/v1/alerts/2') && call.method === 'DELETE')).toBe(false);
    expect(database.countAlerts()).toBe(0);
    expect(database.getDecisionById('10')).toBeNull();
    expect(database.getDecisionById('20')).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('bulk alert delete retries failed delayed alert deletion while it stays hidden', async () => {
    const { controller, database, lapiClient } = createController({
      fetchResolver: (url, init) => {
        if (url.endsWith('/v1/alerts/2') && init?.method === 'DELETE') {
          return Response.json({ error: 'boom' }, { status: 500 });
        }
        return undefined;
      },
    });
    seedAlert(database, sampleAlert());
    seedAlert(database, sampleSimulatedAlert());
    await lapiClient.login();

    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts/bulk-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [1, 2] }),
    }));

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(expect.objectContaining({
      requested_alerts: 2,
      requested_decisions: 2,
      deleted_alerts: 2,
      deleted_decisions: 2,
      failed: [],
    }));
    await vi.waitFor(() => {
      expect(database.getAlertDeletionTombstone(queueKey('2'))?.last_error).toContain('HTTP 500');
    });
    expect(database.countAlerts()).toBe(0);
    expect(database.getDecisionById('10')).toBeNull();
    expect(database.getDecisionById('20')).toBeNull();

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });
});
