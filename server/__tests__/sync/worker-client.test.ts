import { afterEach, describe, expect, test, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CrowdsecDatabase } from '../../database';
import { DatabaseSyncWorker } from '../../sync-worker-client';

const tempDirs: string[] = [];
const workers: DatabaseSyncWorker[] = [];

afterEach(() => {
  for (const worker of workers.splice(0)) worker.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('DatabaseSyncWorker', () => {
  test('keeps rollback journal mode when WAL is disabled', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const initializer = new CrowdsecDatabase({ cachePath: dbPath });
    initializer.close();
    const database = new CrowdsecDatabase({ cachePath: dbPath, walEnabled: false });
    const worker = new DatabaseSyncWorker({ dbPath, walEnabled: false });
    workers.push(worker);

    await worker.clearSyncData();
    const maintenance = await worker.runIncrementalVacuum({
      now: Date.parse('2026-09-01T00:00:00.000Z'),
      minFreeRatio: 0,
      minFreeBytes: 0,
      maxPages: 1,
      cooldownMs: 24 * 60 * 60 * 1000,
    });

    expect(database.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    expect(maintenance).toEqual(expect.objectContaining({ performed: true, reason: 'completed' }));
    worker.close();
    database.close();
  }, 10_000);

  test('exits while idle and starts a fresh helper for the next operation', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath, idleTimeoutMs: 100 });
    workers.push(worker);
    const helper = () => (worker as unknown as { worker: unknown }).worker;

    await worker.setMeta('idle-test', 'before');
    const first = helper();
    expect(first).not.toBeNull();
    await expect.poll(helper, { timeout: 5_000 }).toBeNull();

    await worker.setMeta('idle-test', 'after');
    expect(helper()).not.toBeNull();
    expect(helper()).not.toBe(first);
    expect(database.getMeta('idle-test')?.value).toBe('after');
    worker.close();
    database.close();
  }, 15_000);

  test('retires a helper that has grown large without waiting for the regular idle limit', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath, idleTimeoutMs: 60_000 });
    workers.push(worker);
    const state = worker as unknown as { worker: unknown; helperRssBytes: number; retireWhenIdle(): void };
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    try {
      await worker.setMeta('size-test', 'small');
      expect(state.helperRssBytes).toBeGreaterThan(10 * 1024 * 1024);
      const small = state.worker;
      // The operation ends just after its result arrives.
      await new Promise((resolve) => setImmediate(resolve));

      setTimeoutSpy.mockClear();
      state.helperRssBytes = 100 * 1024 * 1024;
      state.retireWhenIdle();
      expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 60_000);
      state.helperRssBytes = 400 * 1024 * 1024;
      state.retireWhenIdle();
      expect(setTimeoutSpy).toHaveBeenLastCalledWith(expect.any(Function), 3_000);
      await expect.poll(() => state.worker, { timeout: 8_000 }).toBeNull();

      await worker.setMeta('size-test', 'after');
      expect(state.worker).not.toBe(small);
      // The replacement reports its own size.
      expect(state.helperRssBytes).toBeLessThan(400 * 1024 * 1024);
      expect(database.getMeta('size-test')?.value).toBe('after');
    } finally {
      setTimeoutSpy.mockRestore();
      worker.close();
      database.close();
    }
  }, 20_000);

  test('keeps the helper while search index updates are deferred', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath, idleTimeoutMs: 50 });
    workers.push(worker);
    const helper = () => (worker as unknown as { worker: unknown }).worker;

    await worker.beginDeferredSearchIndexUpdates();
    const started = helper();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(helper()).toBe(started);

    await worker.rebuildSearchIndexes();
    await expect.poll(helper, { timeout: 5_000 }).toBeNull();
    worker.close();
    database.close();
  }, 15_000);

  test('keeps the helper for deferred index updates queued behind a failing operation', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath, idleTimeoutMs: 50 });
    workers.push(worker);
    const helper = () => (worker as unknown as { worker: unknown }).worker;

    // The failed transaction replaces the helper while the next operation is already queued.
    const failing = worker.runTransaction(async () => { throw new Error('abort refresh'); });
    const deferred = worker.beginDeferredSearchIndexUpdates();
    await expect(failing).rejects.toThrow('abort refresh');
    await deferred;
    const started = helper();
    expect(started).not.toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(helper()).toBe(started);

    await worker.rebuildSearchIndexes();
    await expect.poll(helper, { timeout: 5_000 }).toBeNull();
    worker.close();
    database.close();
  }, 15_000);

  test('keeps the helper while a transaction is open', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath, idleTimeoutMs: 50 });
    workers.push(worker);
    const helper = () => (worker as unknown as { worker: unknown }).worker;

    await worker.runTransaction(async () => {
      await worker.setMeta('idle-transaction', 'value');
      const started = helper();
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(helper()).toBe(started);
    });
    expect(database.getMeta('idle-transaction')?.value).toBe('value');
    worker.close();
    database.close();
  }, 15_000);

  test('serializes authentication, settings, and notification writes with alert sync', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath });
    workers.push(worker);
    const mutations = Array.from({ length: 250 }, (_, index) => ({
      alert: {
        $id: index + 1,
        $uuid: `alert-${index + 1}`,
        $created_at: '2026-07-13T00:00:00.000Z',
        $message: `Concurrent sync alert ${index + 1}`,
        $raw_data: JSON.stringify({ id: index + 1, message: `Concurrent sync alert ${index + 1}` }),
      },
      decisions: [],
      keepDecisionIds: [],
    }));

    const [syncResult, writes] = await Promise.all([
      worker.persistAlerts(mutations),
      worker.runExclusive(() => {
        const passwordUserId = database.createAuthUser({
          username: 'password-user',
          passwordHash: 'password-hash',
          role: 'admin',
          authProvider: 'password',
        });
        database.updateAuthUserTotpLastStep(passwordUserId, 1234);
        const credentialId = database.createWebAuthnCredential({
          userId: passwordUserId,
          credentialId: 'credential-1',
          publicKey: 'public-key',
          signCount: 0,
          transports: null,
          name: 'Primary passkey',
        });
        database.updateWebAuthnCredentialCounter(credentialId, 1);
        database.setMeta('refresh_interval_ms', '30000');
        const oidcUser = database.upsertOidcUser({
          username: 'oidc-user',
          role: 'admin',
          issuer: 'https://idp.example.com',
          subject: 'subject-1',
        });
        database.upsertNotificationChannel({
          $id: 'channel-1',
          $created_at: '2026-07-13T00:00:00.000Z',
          $updated_at: '2026-07-13T00:00:00.000Z',
          $name: 'Webhook',
          $type: 'webhook',
          $enabled: 1,
          $config_json: '{}',
        });
        return { passwordUserId, oidcUser };
      }),
    ]);

    expect(syncResult.changed).toBe(true);
    expect(writes.oidcUser).toEqual(expect.objectContaining({
      username: 'oidc-user',
      oidc_issuer: 'https://idp.example.com',
      oidc_subject: 'subject-1',
    }));
    expect(database.getAllAlerts()).toHaveLength(250);
    expect(database.getAuthUserById(writes.passwordUserId)).toEqual(expect.objectContaining({
      username: 'password-user',
      totp_last_step: 1234,
    }));
    expect(database.listWebAuthnCredentialsByUser(writes.passwordUserId)[0]?.sign_count).toBe(1);
    expect(database.getMeta('refresh_interval_ms')?.value).toBe('30000');
    expect(database.getAuthUserById(writes.oidcUser.id)?.username).toBe('oidc-user');
    expect(database.listNotificationChannels()).toEqual([
      expect.objectContaining({ id: 'channel-1', name: 'Webhook' }),
    ]);

    database.close();
  });

  test('persists split alert decisions and reconciles stale rows only on the final fragment', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath });
    workers.push(worker);
    const alert = {
      $id: 1,
      $uuid: 'blocklist-alert',
      $created_at: '2026-07-14T00:00:00.000Z',
      $message: 'Blocklist import',
      $raw_data: JSON.stringify({ id: 1, decisions: [{ id: 'new-1' }, { id: 'new-2' }] }),
    };
    const decision = (id: string) => ({
      $id: id,
      $uuid: id,
      $alert_id: 1,
      $created_at: '2026-07-14T00:00:00.000Z',
      $stop_at: '2026-07-15T00:00:00.000Z',
      $value: '198.51.100.1',
      $type: 'ban',
      $origin: 'lists',
      $scenario: 'crowdsecurity/blocklist-import',
      $raw_data: JSON.stringify({ id, alert_id: 1 }),
    });

    database.insertAlert(alert);
    database.insertDecision(decision('stale'));

    await worker.persistAlerts([{
      alert,
      decisions: [decision('new-1')],
      keepDecisionIds: [],
      reconcileDecisions: false,
    }]);
    expect(database.getDecisionById('stale')).not.toBeNull();

    await worker.persistAlerts([{
      alertId: 1,
      decisions: [decision('new-2')],
      keepDecisionIds: ['new-1', 'new-2'],
      reconcileDecisions: true,
    }]);
    expect(database.getDecisionById('new-1')).not.toBeNull();
    expect(database.getDecisionById('new-2')).not.toBeNull();
    expect(database.getDecisionById('stale')).toBeNull();

    database.close();
  });

  test('updates reconciled decision references without recalculating alert indexes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath });
    workers.push(worker);
    database.insertAlert({
      $id: 1,
      $uuid: 'active-alert',
      $created_at: '2026-07-14T00:00:00.000Z',
      $message: 'indexed message',
      $raw_data: JSON.stringify({ id: 1, decisions: [{ id: 'old' }] }),
    });

    await worker.persistAlerts([{
      alert: {
        $id: 1,
        $uuid: 'active-alert',
        $created_at: '2026-07-14T00:00:00.000Z',
        $message: 'must not replace indexed fields',
        $raw_data: JSON.stringify({ id: 1, decisions: [{ id: 'new' }] }),
      },
      decisions: [],
      keepDecisionIds: [],
      reconcileDecisions: false,
      updateAlertRawDataOnly: true,
    }]);

    expect(database.db.prepare('SELECT message, raw_data FROM alerts WHERE id = 1').get()).toEqual({
      message: 'indexed message',
      raw_data: null,
    });
    database.close();
  });

  test('keeps readers on the committed revision until a refresh transaction commits', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath });
    workers.push(worker);
    const mutation = {
      alert: {
        $id: 1,
        $uuid: 'transaction-alert',
        $created_at: '2026-07-14T00:00:00.000Z',
        $message: 'Atomic refresh alert',
        $raw_data: JSON.stringify({ id: 1 }),
      },
      decisions: [],
      keepDecisionIds: [],
    };

    await worker.runTransaction(async () => {
      await worker.persistAlerts([mutation]);
      await worker.setMeta('alert_reconcile_window_state', 'committed');
      expect(database.countAlerts()).toBe(0);
      expect(database.getMeta('alert_reconcile_window_state')).toBeNull();
    });
    expect(database.countAlerts()).toBe(1);
    expect(database.getMeta('alert_reconcile_window_state')?.value).toBe('committed');

    await expect(worker.runTransaction(async () => {
      await worker.persistAlerts([{
        ...mutation,
        alert: { ...mutation.alert, $id: 2, $uuid: 'rolled-back-alert' },
      }]);
      await worker.setMeta('alert_reconcile_window_state', 'rolled-back');
      expect(database.countAlerts()).toBe(1);
      throw new Error('abort refresh');
    })).rejects.toThrow('abort refresh');
    expect(database.countAlerts()).toBe(1);
    expect(database.getMeta('alert_reconcile_window_state')?.value).toBe('committed');

    database.close();
  });

  test('queues metadata writes outside transactions without blocking the event loop', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath });
    workers.push(worker);
    let releaseTransaction!: () => void;
    const transactionGate = new Promise<void>((resolve) => { releaseTransaction = resolve; });
    let transactionStarted!: () => void;
    const started = new Promise<void>((resolve) => { transactionStarted = resolve; });
    const transaction = worker.runTransaction(async () => {
      transactionStarted();
      await transactionGate;
    });

    try {
      await started;
      const metadataWrite = worker.setMeta('alert_reconcile_window_state', 'queued');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(database.getMeta('alert_reconcile_window_state')).toBeNull();
      releaseTransaction();
      await transaction;
      await metadataWrite;
      expect(database.getMeta('alert_reconcile_window_state')?.value).toBe('queued');
    } finally {
      releaseTransaction();
      await transaction;
      worker.close();
      database.close();
    }
  });

  test('compares large alert decision membership exactly in the sync worker', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sync-worker-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const worker = new DatabaseSyncWorker({ dbPath });
    workers.push(worker);
    database.insertAlert({
      $id: 1,
      $instance_id: 'default',
      $uuid: 'blocklist-alert',
      $created_at: '2026-07-14T00:00:00.000Z',
      $message: 'Blocklist import',
      $record: {
        id: 1,
        uuid: 'blocklist-alert',
        created_at: '2026-07-14T00:00:00.000Z',
        message: 'Blocklist import',
        decisions: [],
      },
    });
    for (const id of ['keep', 'remove']) {
      database.insertDecision({
        $id: id,
        $instance_id: 'default',
        $uuid: id,
        $alert_id: 1,
        $created_at: '2026-07-14T00:00:00.000Z',
        $stop_at: '2026-08-14T00:00:00.000Z',
        $value: `198.51.100.${id === 'keep' ? 1 : 2}`,
        $type: 'ban',
        $origin: 'lists',
        $scenario: 'crowdsecurity/blocklist-import',
        $record: { id, alert_id: 1, origin: 'lists' },
      });
    }
    const snapshot = database.getAlertDecisionSnapshot(1, 'default');
    expect(snapshot).not.toBeNull();
    const comparison = {
      alertId: 1,
      instanceId: 'default',
      metadataHash: snapshot!.metadata_hash,
      decisionIds: ['keep', 'remove'],
      inactiveDecisionIds: [],
      observedAt: '2026-07-15T00:00:00.000Z',
      origins: snapshot!.origins,
      simulated: snapshot!.simulated,
    };

    await expect(worker.compareAlertDecisions([comparison])).resolves.toEqual([null]);
    await expect(worker.compareAlertDecisions([{
      ...comparison,
      decisionIds: ['keep', 'add'],
    }])).resolves.toEqual([{
      alertId: 1,
      decisionIdsToPersist: ['add'],
      removedIds: ['remove'],
      reconcileDecisions: false,
      updateAlertRawDataOnly: true,
    }]);

    database.close();
  });
});
