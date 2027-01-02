import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createDeletionService } from '../../app/deletion-service';
import { getIntervalName } from '../../config';
import { CrowdsecDatabase } from '../../database';
import { destroyTempDir, tempDir } from './harness';

const HOUR_MS = 60 * 60_000;
const REFUSAL = 'access forbidden from this IP (172.20.0.5)';

function lapiError(status: number, statusText: string, data: unknown): Error {
  return Object.assign(new Error(`HTTP ${status}: ${statusText}`), { response: { status, data } });
}

function createClient() {
  return {
    deleteAlert: vi.fn(async (_id: string): Promise<unknown> => ({ message: 'Deleted' })),
    deleteDecision: vi.fn(async (_id: string): Promise<unknown> => ({ message: 'Deleted' })),
    login: vi.fn(async () => true),
  };
}

describe('alert deletion pause after a 403 from LAPI', () => {
  let database: CrowdsecDatabase;
  let state: Parameters<typeof createDeletionService>[0]['state'];
  let service: ReturnType<typeof createDeletionService>;
  let home: ReturnType<typeof createClient>;
  let edge: ReturnType<typeof createClient>;
  let errors: string[];
  let config: { deletionQueueMaxAgeMs: number };
  let publishConfigChange: ReturnType<typeof vi.fn>;

  const queue = (instanceId: string, ids: number[], decisionIds: string[] = []) => {
    for (const id of ids) database.queueAlertDeletion(`${instanceId}\u0000${id}`, decisionIds, new Date().toISOString());
  };
  const range = (start: number, count: number) => Array.from({ length: count }, (_, index) => start + index);
  const getRow = (instanceId: string, id: number) => database.getAlertDeletionTombstone(`${instanceId}\u0000${id}`);

  beforeEach(() => {
    vi.useFakeTimers();
    errors = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((message) => { errors.push(String(message)); });
    database = new CrowdsecDatabase({ cachePath: path.join(tempDir, 'test.db') });
    home = createClient();
    edge = createClient();
    state = {
      pendingAlertDeletionTimeout: null,
      pendingAlertDeletionPromise: null,
      pendingAlertDeletionRerunRequested: false,
      pendingAlertDeletionStopped: false,
    };
    publishConfigChange = vi.fn();
    config = {
      instances: [{ id: 'home', name: 'Home', sync: {} }, { id: 'edge', name: 'Edge', sync: {} }],
      bouncerPropagationDelayMs: 0,
      deletionQueueMaxAgeMs: 24 * HOUR_MS,
      lapiRequestTimeoutMs: 30_000,
      lookbackMs: 7 * 24 * HOUR_MS,
    } as { deletionQueueMaxAgeMs: number };
    service = createDeletionService({
      config,
      database,
      getIntervalName,
      lapiClient: home,
      lapiClients: new Map([['home', home], ['edge', edge]]),
      publishConfigChange,
      queryWorker: {},
      state,
      syncWorker: { runExclusive: async (operation: () => unknown) => operation() },
    } as never);
  });

  afterEach(() => {
    state.pendingAlertDeletionStopped = true;
    service.clearPendingAlertDeletionTimeout();
    vi.useRealTimers();
    vi.restoreAllMocks();
    database.close();
    destroyTempDir();
  });

  test.each([
    ['alert', [] as string[]],
    ['decision', ['7']],
  ])('stops asking for %s deletions for 30 seconds after a 401, however long the queue is', async (kind, decisionIds) => {
    const refused = kind === 'alert' ? home.deleteAlert : home.deleteDecision;
    refused.mockImplementation(async () => {
      // Without a pause the queue would never let the clock advance, so end the loop here.
      if (refused.mock.calls.length > 1_000) return { message: 'Deleted' };
      throw lapiError(401, 'Unauthorized', { message: 'token is expired' });
    });
    queue('home', range(1, 200), decisionIds);
    queue('edge', [1]);

    await service.processPendingAlertDeletions('test');
    const attempts = refused.mock.calls.length;
    expect(attempts).toBeLessThanOrEqual(4);
    // The client has already signed in again before it reports the 401.
    expect(home.login).not.toHaveBeenCalled();
    // The pause concerns one instance, and the notice about trusted IPs does not apply.
    expect(edge.deleteAlert).toHaveBeenCalledTimes(1);
    expect(service.getBlockedAlertDeletions('home')).toBeUndefined();

    // New deletions run the queue, which must not contact the instance again.
    for (let id = 201; id <= 205; id += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      queue('home', [id], decisionIds);
      await service.processPendingAlertDeletions('new request');
    }
    expect(refused).toHaveBeenCalledTimes(attempts);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(refused.mock.calls.length).toBeGreaterThan(attempts);
    expect(refused.mock.calls.length).toBeLessThanOrEqual(attempts + 4);

    refused.mockImplementation(async () => ({ message: 'Deleted' }));
    await vi.advanceTimersByTimeAsync(31_000);
    expect(database.getPendingAlertDeletions()).toHaveLength(0);
  });

  test('pauses too when signing in again fails', async () => {
    // The LAPI client reports this without a response.
    home.deleteAlert.mockRejectedValue(Object.assign(new Error('HTTP 401: Re-authentication failed'), { status: 401 }));
    queue('home', range(1, 50));
    await service.processPendingAlertDeletions('test');
    expect(home.deleteAlert.mock.calls.length).toBeLessThanOrEqual(4);
  });

  test('asks LAPI a few times with growing delays instead of once per queued alert', async () => {
    const attempts: number[] = [];
    home.deleteAlert.mockImplementation(async () => {
      attempts.push(Date.now());
      throw lapiError(403, 'Forbidden', { message: REFUSAL });
    });
    queue('home', range(1, 50));
    const getPending = vi.spyOn(database, 'getPendingAlertDeletions');

    await service.processPendingAlertDeletions('test');

    expect(attempts.length).toBeLessThanOrEqual(4);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(REFUSAL);
    expect(errors[0]).toContain('trusted_ips');
    expect(getRow('home', 1)?.last_error).toBe(`HTTP 403: Forbidden (${REFUSAL})`);
    expect(database.getPendingAlertDeletions()).toHaveLength(50);
    expect(service.getBlockedAlertDeletions('home')).toEqual({ queued: 50, reason: REFUSAL, last_requested_at: getRow('home', 1)?.requested_at });

    await vi.advanceTimersByTimeAsync(23 * HOUR_MS);

    const times = Array.from(new Set(attempts));
    const delays = times.slice(1).map((time, index) => Math.round((time - times[index]) / 1_000));
    expect(delays.slice(0, 9)).toEqual([30, 60, 120, 240, 480, 960, 1_920, 3_600, 3_600]);
    expect(Math.max(...delays)).toBe(3_600);
    expect(attempts.length).toBeLessThanOrEqual(times.length * 4);
    expect(errors).toHaveLength(times.length);
    // The scheduler waits for the pause to end rather than running in a loop.
    expect(getPending.mock.calls.length).toBeLessThan(times.length * 4);

    // The maximum queue age still ends the retries during a pause.
    await vi.advanceTimersByTimeAsync(HOUR_MS);
    expect(database.getPendingAlertDeletions()).toEqual([]);
    expect(service.getBlockedAlertDeletions('home')).toBeUndefined();
    expect(getRow('home', 50)?.last_error).toContain('Maximum deletion queue age of 1d exceeded');
  });

  test('still expires decisions and serves other instances, and finishes the queue once LAPI accepts', async () => {
    home.deleteAlert.mockRejectedValue(lapiError(403, 'Forbidden', { message: REFUSAL }));
    queue('home', range(1, 10));
    await service.processPendingAlertDeletions('test');
    const attempts = home.deleteAlert.mock.calls.length;

    queue('home', [11], ['110']);
    queue('edge', [1, 2]);
    // Another instance's queue is not counted, also not one whose ID starts the same.
    queue('home2', [1]);
    expect(service.getBlockedAlertDeletions('home')?.queued).toBe(11);
    expect(service.getBlockedAlertDeletions('edge')).toBeUndefined();
    database.completeAlertDeletion('home2\u00001', new Date().toISOString());
    await service.processPendingAlertDeletions('new request');

    expect(home.deleteAlert).toHaveBeenCalledTimes(attempts);
    expect(home.deleteDecision).toHaveBeenCalledWith('110');
    expect(getRow('home', 11)?.decisions_deleted_at).not.toBeNull();
    expect(edge.deleteAlert).toHaveBeenCalledTimes(2);

    home.deleteAlert.mockReset().mockResolvedValue({ message: 'Deleted' });
    await vi.advanceTimersByTimeAsync(31_000);

    expect(home.deleteAlert).toHaveBeenCalledTimes(11);
    expect(database.getPendingAlertDeletions()).toEqual([]);
    expect(service.getBlockedAlertDeletions('home')).toBeUndefined();

    // A later refusal starts with the short delay again.
    home.deleteAlert.mockReset().mockRejectedValue(lapiError(403, 'Forbidden', { message: REFUSAL }));
    queue('home', [12]);
    await service.processPendingAlertDeletions('test');
    expect(errors.at(-1)).toContain('next attempt in 30s');
  });

  test('forgets the pause once every refused alert has expired', async () => {
    home.deleteAlert.mockRejectedValue(lapiError(403, 'Forbidden', { message: REFUSAL }));
    queue('home', [1]);
    await service.processPendingAlertDeletions('test');
    // After six refusals the pause has more than ten minutes left when the alert expires.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    config.deletionQueueMaxAgeMs = 60_000;
    await service.processPendingAlertDeletions('test');
    expect(database.getPendingAlertDeletions()).toEqual([]);

    home.deleteAlert.mockReset().mockResolvedValue({ message: 'Deleted' });
    queue('home', [2]);
    await service.processPendingAlertDeletions('test');

    expect(home.deleteAlert).toHaveBeenCalledWith('2');
    expect(database.getPendingAlertDeletions()).toEqual([]);
    expect(getRow('home', 2)?.last_error).toBeNull();
  });

  test('tries again before new alerts expire while the queue never empties', async () => {
    config.deletionQueueMaxAgeMs = 10_000;
    home.deleteAlert.mockRejectedValue(lapiError(403, 'Forbidden', { message: REFUSAL }));
    // Someone keeps deleting alerts, so the queue always holds one that has not expired.
    for (let id = 1; id <= 20; id += 1) {
      queue('home', [id]);
      await service.processPendingAlertDeletions('test');
      await vi.advanceTimersByTimeAsync(4_000);
    }

    home.deleteAlert.mockReset().mockResolvedValue({ message: 'Deleted' });
    queue('home', [21]);
    await service.processPendingAlertDeletions('test');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(home.deleteAlert).toHaveBeenCalledWith('21');
    expect(getRow('home', 21)?.last_error).toBeNull();
  });

  test('schedules the retry at the end of a pause shorter than the usual retry delay', async () => {
    config.deletionQueueMaxAgeMs = 10_000;
    home.deleteAlert.mockRejectedValueOnce(lapiError(403, 'Forbidden', { message: REFUSAL }));
    queue('home', [1]);
    await service.processPendingAlertDeletions('test');
    expect(errors.at(-1)).toContain('next attempt in 5s');

    await vi.advanceTimersByTimeAsync(4_900);
    expect(home.deleteAlert).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(200);

    expect(home.deleteAlert).toHaveBeenCalledTimes(2);
    expect(database.getPendingAlertDeletions()).toEqual([]);
    expect(getRow('home', 1)?.last_error).toBeNull();
  });

  test('uses the usual retry delay for another error after a pause', async () => {
    config.deletionQueueMaxAgeMs = 40_000;
    home.deleteAlert.mockRejectedValue(lapiError(500, 'Internal Server Error', { message: 'boom' }));
    home.deleteAlert.mockRejectedValueOnce(lapiError(403, 'Forbidden', { message: REFUSAL }));
    queue('home', [1]);
    await service.processPendingAlertDeletions('test');

    await vi.advanceTimersByTimeAsync(20_100);
    expect(home.deleteAlert).toHaveBeenCalledTimes(2);
    // The pause is over, but it must not turn the retries into a loop.
    await vi.advanceTimersByTimeAsync(19_000);
    expect(home.deleteAlert).toHaveBeenCalledTimes(2);
  });

  test('publishes when an instance starts or stops refusing and when its count changes', async () => {
    home.deleteAlert.mockRejectedValue(lapiError(403, 'Forbidden', { message: REFUSAL }));
    queue('home', range(1, 10));
    queue('edge', [1]);
    await service.processPendingAlertDeletions('test');
    expect(publishConfigChange.mock.calls).toEqual([[['home']]]);

    // Another refusal of the same alerts changes nothing.
    await vi.advanceTimersByTimeAsync(31_000);
    expect(publishConfigChange).toHaveBeenCalledTimes(1);

    queue('home', [11]);
    await service.processPendingAlertDeletions('test');
    expect(publishConfigChange).toHaveBeenCalledTimes(2);

    const blocked: unknown[] = [];
    publishConfigChange.mockClear().mockImplementation(() => blocked.push(service.getBlockedAlertDeletions('home')));
    home.deleteAlert.mockReset().mockResolvedValue({ message: 'Deleted' });
    await vi.advanceTimersByTimeAsync(61_000);
    expect(database.getPendingAlertDeletions()).toEqual([]);
    expect(blocked).toEqual([undefined]);
  });

  test('publishes a new deletion although another alert expired and the count stayed the same', async () => {
    config.deletionQueueMaxAgeMs = 60_000;
    home.deleteAlert.mockRejectedValue(lapiError(403, 'Forbidden', { message: REFUSAL }));
    queue('home', [1]);
    await service.processPendingAlertDeletions('test');
    const before = service.getBlockedAlertDeletions('home');
    publishConfigChange.mockClear();

    await vi.advanceTimersByTimeAsync(59_999);
    queue('home', [2]);
    await vi.advanceTimersByTimeAsync(1);

    const after = service.getBlockedAlertDeletions('home');
    expect([before?.queued, after?.queued]).toEqual([1, 1]);
    expect(Date.parse(after!.last_requested_at) - Date.parse(before!.last_requested_at)).toBe(59_999);
    expect(publishConfigChange).toHaveBeenCalled();
  });

  test('publishes when the refused alerts expire', async () => {
    config.deletionQueueMaxAgeMs = 60_000;
    home.deleteAlert.mockRejectedValue(lapiError(403, 'Forbidden', { message: REFUSAL }));
    queue('home', [1]);
    await service.processPendingAlertDeletions('test');
    publishConfigChange.mockClear();

    await vi.advanceTimersByTimeAsync(61_000);

    expect(service.getBlockedAlertDeletions('home')).toBeUndefined();
    expect(publishConfigChange.mock.calls).toEqual([[['home']]]);
  });

  test('keeps retrying other errors every 30 seconds without a pause', async () => {
    home.deleteAlert.mockRejectedValue(lapiError(500, 'Internal Server Error', { message: 'boom' }));
    queue('home', range(1, 6));

    await service.processPendingAlertDeletions('test');
    expect(home.deleteAlert).toHaveBeenCalledTimes(6);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(home.deleteAlert).toHaveBeenCalledTimes(12);
  });

  test.each([
    ['alert', [] as string[]],
    ['decision', ['7']],
  ])('new deletions do not repeat failed %s deletions before their retry is due', async (kind, decisionIds) => {
    const failing = kind === 'alert' ? home.deleteAlert : home.deleteDecision;
    failing.mockRejectedValue(lapiError(500, 'Internal Server Error', { message: 'boom' }));
    queue('home', range(1, 50), decisionIds);
    await service.processPendingAlertDeletions('test');
    expect(failing).toHaveBeenCalledTimes(50);

    for (let id = 51; id <= 54; id += 1) {
      await vi.advanceTimersByTimeAsync(5_000);
      queue('home', [id], decisionIds);
      queue('edge', [id]);
      await service.processPendingAlertDeletions('new request');
    }
    // Only the new ones, which do not have to wait.
    expect(failing).toHaveBeenCalledTimes(54);
    expect(edge.deleteAlert).toHaveBeenCalledTimes(4);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(failing.mock.calls.length).toBeGreaterThanOrEqual(104);
    expect(failing.mock.calls.length).toBeLessThanOrEqual(108);

    failing.mockReset().mockResolvedValue({ message: 'Deleted' });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(database.getPendingAlertDeletions()).toHaveLength(0);
  });

  test('retries failures that are due at about the same time in one run', async () => {
    home.deleteAlert.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      throw lapiError(500, 'Internal Server Error', { message: 'boom' });
    });
    queue('home', range(1, 100));
    const first = service.processPendingAlertDeletions('test');
    await vi.advanceTimersByTimeAsync(1_000);
    await first;
    // LAPI answers faster now, so the queue gets to alerts whose delay has not quite passed.
    home.deleteAlert.mockRejectedValue(lapiError(500, 'Internal Server Error', { message: 'boom' }));
    const getPending = vi.spyOn(database, 'getPendingAlertDeletions');
    await vi.advanceTimersByTimeAsync(31_000);
    expect(home.deleteAlert).toHaveBeenCalledTimes(200);
    expect(getPending.mock.calls.length).toBeLessThanOrEqual(4);
  });

  test('does not store the error page of a proxy', async () => {
    home.deleteAlert.mockRejectedValue(lapiError(403, 'Forbidden', '<html>blocked</html>'));
    queue('home', [1]);

    await service.processPendingAlertDeletions('test');

    expect(getRow('home', 1)?.last_error).toBe('HTTP 403: Forbidden');
    expect(errors[0]).not.toContain('<html>');
  });
});
