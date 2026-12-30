import type { StatisticsOutboxRow, StatisticsPendingBound } from './statistics-capture';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseWorker as Worker } from './database-worker';
import { isWorkerReadyMessage, terminateWorker, WORKER_IDLE_TIMEOUT_MS, type WorkerReadyMessage } from './worker-lifecycle';
import type {
  AlertInsertParams,
  CachedAllowlist,
  DecisionInsertParams,
  IncrementalVacuumOptions,
  IncrementalVacuumResult,
  SearchIndexRebuildScope,
} from './database';

export type DatabaseWrite = <T>(operation: () => T | Promise<T>) => Promise<T>;

interface SyncAlertMutationBase {
  instanceId?: string;
  decisions: DecisionInsertParams[];
  keepDecisionIds: string[];
  reconcileDecisions?: boolean;
  updateAlertRawDataOnly?: boolean;
}

export type SyncAlertMutation = SyncAlertMutationBase & (
  | { alert: AlertInsertParams; alertId?: never }
  | { alert?: never; alertId: string | number }
);

export interface AlertDecisionComparison {
  alertId: string | number;
  instanceId: string;
  metadataHash: string | null;
  decisionIds: string[];
  inactiveDecisionIds: string[];
  observedAt: string;
  origins: string | null;
  simulated: number;
}

export interface AlertDecisionComparisonResult {
  alertId: string | number;
  decisionIdsToPersist: string[] | null;
  removedIds: string[];
  reconcileDecisions: boolean;
  updateAlertRawDataOnly: boolean;
}

export interface DatabaseTransactionOptions {
  beforeCommit?: () => void | Promise<void>;
}

type SyncWorkerRequest =
  | { type: 'statistics-configure'; enabled: boolean }
  | { type: 'statistics-reset' }
  | { type: 'statistics-batch'; backfill: boolean }
  | { type: 'statistics-ack'; ids: number[]; cutoff: string }
  | { type: 'statistics-pending-from'; afterSeq: number }
  | { type: 'set-meta'; key: string; value: string }
  | { type: 'persist-alerts'; mutations: SyncAlertMutation[] }
  | { type: 'compare-alert-decisions'; comparisons: AlertDecisionComparison[] }
  | { type: 'delete-alerts-missing-between'; start: string; end: string; keepIds: Array<string | number>; instanceId?: string }
  | { type: 'delete-cached-alerts'; ids: Array<string | number> }
  | { type: 'delete-cached-decisions'; ids: Array<string | number> }
  | { type: 'begin-deferred-search-indexes'; dropSecondaryIndexes: boolean; clearSearchIndexes: boolean }
  | { type: 'rebuild-search-indexes'; scope?: SearchIndexRebuildScope }
  | { type: 'refresh-duplicate-flags'; now: string; initialSync?: boolean }
  | { type: 'cleanup-old-data'; cutoff: string; limit?: number; instanceCutoffs?: Record<string, string> }
  | ({ type: 'incremental-vacuum' } & IncrementalVacuumOptions)
  | { type: 'begin-transaction' }
  | { type: 'commit-transaction' }
  | { type: 'rollback-transaction' }
  | { type: 'clear-sync-data' }
  | { type: 'replace-allowlists'; instanceId: string; allowlists: CachedAllowlist[] | null; syncState: string };

export type SyncWorkerResponse = {
  id: number;
  result?: unknown;
  error?: string;
  /** Memory the helper occupies after the request. */
  rssBytes?: number;
};

/** Sent by the worker while a request runs, naming the step it has started. */
export interface SyncWorkerPhaseMessage {
  id: number;
  phase: string;
}

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAINTENANCE_TIMEOUT_MS = 60 * 60_000;
const DUPLICATE_REFRESH_TIMEOUT_MS = 2 * 60_000;
// A phase still running after this long is logged while it runs, and again
// at the repeat interval, so a stalled step is visible before its deadline.
// Phases at least this long also log their duration when they finish.
const SLOW_PHASE_LOG_MS = 60_000;
const SLOW_PHASE_REPEAT_LOG_MS = 5 * 60_000;

/**
 * A helper that has grown past this keeps the memory of its largest batch, for
 * example a refreshed blocklist, because the C library does not return it. The
 * regular refresh interval is shorter than the idle limit, so without a separate
 * limit such a helper would never exit. A new one starts at about 85 MB.
 */
const LARGE_HELPER_BYTES = 160 * 1024 * 1024;
const LARGE_HELPER_IDLE_TIMEOUT_MS = 3_000;

type PendingRequest = {
  worker: Worker;
  type: SyncWorkerRequest['type'];
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  phase: string | null;
  phaseStartedAt: number;
  phaseLogTimer: ReturnType<typeof setTimeout> | null;
};

function isPhaseMessage(message: unknown): message is SyncWorkerPhaseMessage {
  return typeof message === 'object' && message !== null && typeof (message as SyncWorkerPhaseMessage).phase === 'string';
}

function formatSeconds(ms: number): string {
  return `${Math.round(ms / 1000)}s`;
}

export class DatabaseSyncWorker {
  private readonly dbPath: string;
  private readonly walEnabled: boolean;
  private readonly incrementalVacuumEnabled: boolean;
  private readonly journalSizeLimitBytes: number;
  private readonly timeoutMs: number;
  private readonly maintenanceTimeoutMs: number;
  private worker: Worker | null = null;
  private workerShutdown: Promise<void> | null = null;
  private closed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private operationQueue: Promise<void> = Promise.resolve();
  private activeOperations = 0;
  /** The helper defers search index and change tracking updates until `rebuildSearchIndexes` runs. */
  private deferredIndexWindowOpen = false;
  private idleTimeout: NodeJS.Timeout | null = null;
  private helperRssBytes = 0;
  private readonly idleTimeoutMs: number;
  private readonly transactionContext = new AsyncLocalStorage<{ worker: Worker; active: boolean }>();

  constructor(options: {
    dbPath: string;
    walEnabled?: boolean;
    incrementalVacuumEnabled?: boolean;
    journalSizeLimitBytes?: number;
    timeoutMs?: number;
    /**
     * Limit for whole-cache rebuilds after a bulk import, which scale with the
     * cache size rather than with one batch of work.
     */
    maintenanceTimeoutMs?: number;
    idleTimeoutMs?: number;
  }) {
    this.dbPath = options.dbPath;
    this.walEnabled = options.walEnabled ?? true;
    this.incrementalVacuumEnabled = options.incrementalVacuumEnabled ?? true;
    this.journalSizeLimitBytes = options.journalSizeLimitBytes ?? 128 * 1024 * 1024;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maintenanceTimeoutMs = options.maintenanceTimeoutMs ?? DEFAULT_MAINTENANCE_TIMEOUT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? WORKER_IDLE_TIMEOUT_MS;
  }

  configureStatistics(enabled: boolean): Promise<void> {
    return this.execute({ type: 'statistics-configure', enabled });
  }

  resetStatistics(): Promise<void> {
    return this.execute({ type: 'statistics-reset' });
  }

  statisticsBatch(backfill: boolean): Promise<{ rows: StatisticsOutboxRow[]; backlog: number; backfillPending: boolean; coverageFrom: Record<string, string> }> {
    return this.execute({ type: 'statistics-batch', backfill });
  }

  acknowledgeStatistics(ids: number[], cutoff: string): Promise<boolean> {
    return this.execute({ type: 'statistics-ack', ids, cutoff });
  }

  statisticsPendingFrom(afterSeq = 0): Promise<StatisticsPendingBound> {
    return this.execute({ type: 'statistics-pending-from', afterSeq });
  }

  persistAlerts(mutations: SyncAlertMutation[]): Promise<{ changed: boolean }> {
    return this.execute({ type: 'persist-alerts', mutations });
  }

  compareAlertDecisions(
    comparisons: AlertDecisionComparison[],
  ): Promise<Array<AlertDecisionComparisonResult | null>> {
    return this.execute({ type: 'compare-alert-decisions', comparisons });
  }

  deleteAlertsMissingBetween(
    start: string,
    end: string,
    keepIds: Array<string | number>,
    instanceId?: string,
  ): Promise<{ alerts: number; decisions: number }> {
    return this.execute({ type: 'delete-alerts-missing-between', start, end, keepIds, instanceId });
  }

  deleteCachedAlerts(ids: Array<string | number>): Promise<{ alerts: number; decisions: number }> {
    return this.execute({ type: 'delete-cached-alerts', ids });
  }

  deleteCachedDecisions(ids: Array<string | number>): Promise<number> {
    return this.execute({ type: 'delete-cached-decisions', ids });
  }

  beginDeferredSearchIndexUpdates(dropSecondaryIndexes = true, clearSearchIndexes = true): Promise<void> {
    // Clearing the search index deletes one entry per cached record.
    return this.execute<void>(
      { type: 'begin-deferred-search-indexes', dropSecondaryIndexes, clearSearchIndexes },
      clearSearchIndexes ? this.maintenanceTimeoutMs : this.timeoutMs,
      // Not before: an operation queued ahead of this one may still close an
      // earlier window, or fail and replace the helper, which resets the flag.
      () => { this.deferredIndexWindowOpen = true; },
    ).catch((error: unknown) => {
      this.deferredIndexWindowOpen = false;
      throw error;
    });
  }

  rebuildSearchIndexes(scope?: SearchIndexRebuildScope): Promise<void> {
    // Without a scope every secondary index and the whole search index are rebuilt.
    return this.execute<void>(
      { type: 'rebuild-search-indexes', scope },
      scope ? this.timeoutMs : this.maintenanceTimeoutMs,
    ).finally(() => {
      this.deferredIndexWindowOpen = false;
    });
  }

  /**
   * initialSync marks the pass after a cache load, which can rank every
   * cached decision. Routine refreshes only rank changed values.
   */
  refreshDecisionDuplicateFlags(now: string, options: { initialSync?: boolean } = {}): Promise<void> {
    return this.execute(
      { type: 'refresh-duplicate-flags', now, initialSync: options.initialSync === true },
      options.initialSync ? this.maintenanceTimeoutMs : DUPLICATE_REFRESH_TIMEOUT_MS,
    );
  }

  /** `instanceCutoffs` replaces the cutoff for instances with another lookback. */
  cleanupOldData(
    cutoff: string,
    limit?: number,
    instanceCutoffs?: Record<string, string>,
  ): Promise<{ alerts: number; decisions: number }> {
    return this.execute({ type: 'cleanup-old-data', cutoff, limit, instanceCutoffs });
  }

  runIncrementalVacuum(options: IncrementalVacuumOptions): Promise<IncrementalVacuumResult> {
    return this.execute({ type: 'incremental-vacuum', ...options });
  }

  clearSyncData(): Promise<void> {
    return this.execute({ type: 'clear-sync-data' });
  }

  replaceAllowlists(instanceId: string, allowlists: CachedAllowlist[] | null, syncState: string): Promise<{ changed: boolean }> {
    return this.execute({ type: 'replace-allowlists', instanceId, allowlists, syncState });
  }

  setMeta(key: string, value: string): Promise<void> {
    return this.execute({ type: 'set-meta', key, value });
  }

  runExclusive<T>(operation: () => T | Promise<T>): Promise<T> {
    this.activeOperations += 1;
    this.clearIdleTimeout();
    const result = this.operationQueue.then(() => {
      // Main-thread writes share this queue too. They must wait until a failed
      // worker has closed its SQLite connection and released its write lock.
      const run = () => {
        if (this.closed) throw new Error('Database sync worker is closed');
        return operation();
      };
      return this.workerShutdown ? this.workerShutdown.then(run) : run();
    });
    this.operationQueue = result.then(() => undefined, () => undefined);
    void this.operationQueue.then(() => {
      this.activeOperations -= 1;
      this.retireWhenIdle();
    });
    return result;
  }

  runTransaction<T>(operation: () => Promise<T>, options: DatabaseTransactionOptions = {}): Promise<T> {
    return this.runExclusive(async () => {
      const worker = this.getWorker();
      const context = { worker, active: true };
      let began = false;
      try {
        await this.dispatch<void>({ type: 'begin-transaction' }, this.timeoutMs, worker);
        began = true;
        const result = await this.transactionContext.run(context, operation);
        await options.beforeCommit?.();
        await this.dispatch<void>({ type: 'commit-transaction' }, this.timeoutMs, worker);
        return result;
      } catch (error) {
        context.active = false;
        // A replacement connection cannot roll back this transaction. A timeout
        // or worker failure already retires the connection that owned it.
        if (this.worker === worker) {
          if (began) {
            try {
              await this.dispatch<void>({ type: 'rollback-transaction' }, this.timeoutMs, worker);
            } catch (rollbackError) {
              console.error(
                'Failed to roll back database refresh transaction:',
                rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
              );
            }
          }
          // Reload in-memory duplicate/index tracking from committed data after
          // an abort, even when SQL rollback succeeded.
          this.retireWorker(worker, error instanceof Error ? error : new Error(String(error)));
        }
        if (this.workerShutdown) await this.workerShutdown;
        throw error;
      } finally {
        context.active = false;
      }
    });
  }

  private clearIdleTimeout(): void {
    if (this.idleTimeout) clearTimeout(this.idleTimeout);
    this.idleTimeout = null;
  }

  /**
   * The helper holds no state that its database does not: duplicate tracking
   * and deletion tombstones are reloaded from committed data, exactly as after
   * an aborted refresh. Between refreshes it only occupies memory, so it exits
   * once no operation or transaction has needed it for a while, and sooner if
   * it has grown large.
   */
  private retireWhenIdle(): void {
    // The deferred-index window lives in the helper's memory until the rebuild
    // ends it, so the helper must stay for the whole import.
    if (this.activeOperations > 0 || this.deferredIndexWindowOpen || !this.worker || this.closed) return;
    this.clearIdleTimeout();
    const worker = this.worker;
    this.idleTimeout = setTimeout(() => {
      this.idleTimeout = null;
      if (this.activeOperations > 0 || this.deferredIndexWindowOpen || this.worker !== worker) return;
      this.retireWorker(worker, new Error('idle'), { quiet: true });
    }, this.helperRssBytes > LARGE_HELPER_BYTES
      ? Math.min(this.idleTimeoutMs, LARGE_HELPER_IDLE_TIMEOUT_MS)
      : this.idleTimeoutMs);
    this.idleTimeout.unref();
  }

  close(): void {
    this.closed = true;
    this.clearIdleTimeout();
    if (this.worker) this.retireWorker(this.worker, new Error('Database sync worker is closed'));
  }

  /** `onStart` runs when the request leaves the queue, right before it is sent to the helper. */
  private execute<T>(request: SyncWorkerRequest, timeoutMs = this.timeoutMs, onStart?: () => void): Promise<T> {
    const context = this.transactionContext.getStore();
    if (context) {
      if (!context.active) return Promise.reject(new Error('Database refresh transaction is no longer active'));
      onStart?.();
      return this.dispatch<T>(request, timeoutMs, context.worker);
    }
    return this.runExclusive(() => {
      onStart?.();
      return this.dispatch<T>(request, timeoutMs, this.getWorker());
    });
  }

  private dispatch<T>(request: SyncWorkerRequest, timeoutMs: number, worker: Worker): Promise<T> {
    if (this.closed || this.worker !== worker) {
      return Promise.reject(new Error('Database refresh worker is no longer available'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timeout = setTimeout(() => {
        const pending = this.pending.get(id);
        if (!pending) return;
        const phase = pending.phase
          ? `; phase "${pending.phase}" running for ${formatSeconds(Date.now() - pending.phaseStartedAt)}`
          : '';
        this.retireWorker(worker, new Error(`Database maintenance exceeded ${timeoutMs}ms timeout (${request.type}${phase})`));
      }, timeoutMs);
      this.pending.set(id, {
        worker,
        type: request.type,
        resolve: (value) => resolve(value as T),
        reject,
        timeout,
        phase: null,
        phaseStartedAt: Date.now(),
        phaseLogTimer: null,
      });
      try {
        worker.postMessage({ id, request });
      } catch (error) {
        this.retireWorker(worker, error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private getWorker(): Worker {
    if (this.worker) return this.worker;
    const isTsRuntime = import.meta.url.endsWith('.ts');
    const worker = new Worker(new URL(`./sync-worker.${isTsRuntime ? 'ts' : 'js'}`, import.meta.url), {
      workerData: {
        dbPath: this.dbPath,
        walEnabled: this.walEnabled,
        incrementalVacuumEnabled: this.incrementalVacuumEnabled,
        journalSizeLimitBytes: this.journalSizeLimitBytes,
      },
      execArgv: isTsRuntime ? ['--import', 'tsx'] : [],
    });
    worker.on('message', (message: SyncWorkerResponse | SyncWorkerPhaseMessage | WorkerReadyMessage) => {
      if (isWorkerReadyMessage(message)) return;
      if (isPhaseMessage(message)) this.handlePhase(worker, message);
      else this.handleMessage(worker, message);
    });
    worker.on('error', (error) => this.retireWorker(worker, error));
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.rejectPending(worker, new Error(`Database sync worker exited with code ${code}`));
    });
    worker.unref();
    this.worker = worker;
    this.helperRssBytes = 0;
    return worker;
  }

  private handlePhase(worker: Worker, message: SyncWorkerPhaseMessage): void {
    const pending = this.pending.get(message.id);
    if (!pending || pending.worker !== worker) return;
    this.finishPhase(pending);
    pending.phase = message.phase;
    pending.phaseStartedAt = Date.now();
    const logStillRunning = (delayMs: number) => {
      pending.phaseLogTimer = setTimeout(() => {
        console.warn(
          `Database maintenance (${pending.type}): ${pending.phase} still running after ${formatSeconds(Date.now() - pending.phaseStartedAt)}`,
        );
        logStillRunning(SLOW_PHASE_REPEAT_LOG_MS);
      }, delayMs);
    };
    logStillRunning(SLOW_PHASE_LOG_MS);
  }

  private finishPhase(pending: PendingRequest): void {
    if (pending.phaseLogTimer) {
      clearTimeout(pending.phaseLogTimer);
      pending.phaseLogTimer = null;
    }
    const elapsedMs = Date.now() - pending.phaseStartedAt;
    if (pending.phase && elapsedMs >= SLOW_PHASE_LOG_MS) {
      console.log(`Database maintenance (${pending.type}): ${pending.phase} took ${formatSeconds(elapsedMs)}`);
    }
  }

  private handleMessage(worker: Worker, message: SyncWorkerResponse): void {
    const pending = this.pending.get(message.id);
    if (!pending || pending.worker !== worker) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timeout);
    this.finishPhase(pending);
    this.helperRssBytes = message.rssBytes ?? 0;
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
  }

  private rejectPending(worker: Worker, error: Error): void {
    for (const [id, pending] of this.pending) {
      if (pending.worker !== worker) continue;
      clearTimeout(pending.timeout);
      if (pending.phaseLogTimer) clearTimeout(pending.phaseLogTimer);
      pending.reject(error);
      this.pending.delete(id);
    }
  }

  private retireWorker(worker: Worker, error: Error, options: { quiet?: boolean } = {}): void {
    if (this.worker !== worker) return;
    this.worker = null;
    this.deferredIndexWindowOpen = false;
    if (!this.closed && !options.quiet) console.warn(`Retiring database sync worker: ${error.message}`);
    const shutdown = new Promise<void>((resolve) => worker.once('exit', () => resolve()));
    this.workerShutdown = shutdown;
    void shutdown.then(() => {
      if (this.workerShutdown === shutdown) this.workerShutdown = null;
    });
    this.rejectPending(worker, error);
    terminateWorker(worker);
  }
}
