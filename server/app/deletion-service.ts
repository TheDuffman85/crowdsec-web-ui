import { isIP } from 'node:net';
import type {
  AlertRecord,
  BlockedAlertDeletions,
  BulkDeleteFailure,
  BulkDeleteResult,
  InstanceEntityRef,
} from '../../shared/contracts';
import type { RuntimeConfig } from '../config';
import { getLongestLookback } from './lookback';
import type { CrowdsecDatabase } from '../database';
import type { LapiClient } from '../lapi';
import type { DatabaseQueryWorker } from '../query-worker-client';

const PENDING_DELETION_WRITE_BATCH_SIZE = 100;
// Per instance, so a slow LAPI cannot hold up another one. Kept low because bouncers use the same LAPI.
const PENDING_DELETION_CONCURRENCY = 4;
/** How long a failed deletion waits for its next attempt, and an instance's queue after a 401. */
const PENDING_DELETION_RETRY_MS = 30_000;
/** Failed deletions that are due this soon are tried in the same run, so that a long queue does not need a run for each. */
const PENDING_DELETION_RETRY_SLACK_MS = 5_000;
/** How long an instance's alert deletions pause after LAPI refused one. Doubles up to the maximum while it keeps refusing. */
const FORBIDDEN_PAUSE_MIN_MS = 30_000;
const FORBIDDEN_PAUSE_MAX_MS = 60 * 60_000;
/** How many of one alert's decisions are expired at once when a request does not leave them to the queue. */
const IMMEDIATE_DECISION_EXPIRY_CONCURRENCY = 8;
/**
 * How long a decision delete waits for its cache removal before it answers. The removal shares the
 * database queue with the sync, which holds that queue for a whole refresh, LAPI requests included:
 * waiting that out could outlast a reverse proxy's timeout although LAPI has deleted the decision.
 */
const CACHE_REMOVAL_RESPONSE_WAIT_MS = 2_000;

type HonoContext = any;
type PendingAlertDeletionRow = ReturnType<CrowdsecDatabase['getPendingAlertDeletions']>[number];
type AnyError = Error & {
  code?: string;
  status?: number;
  response?: { data?: unknown; status: number };
  request?: unknown;
  helpLink?: string;
  helpText?: string;
};

interface CachedAlertRecord {
  id: string;
  sourceValue?: string;
  raw_data: string;
}

export interface DeletionServiceState {
  pendingAlertDeletionTimeout: ReturnType<typeof setTimeout> | null;
  pendingAlertDeletionPromise: Promise<void> | null;
  pendingAlertDeletionRerunRequested: boolean;
  pendingAlertDeletionStopped: boolean;
}

export interface DeletionServiceDependencies extends Record<string, any> {
  config: RuntimeConfig;
  database: CrowdsecDatabase;
  lapiClient: LapiClient;
  queryWorker: DatabaseQueryWorker;
  state: DeletionServiceState;
}

export function createDeletionService(dependencies: DeletionServiceDependencies) {
  const state = dependencies.state;
  const {
    IPV4_RE,
    IPV6_RE,
    config,
    createSqlWhere,
    database,
    getAlertSourceValue,
    getIntervalName,
    invalidateDashboardStatsCache,
    lapiClient,
    lapiClients,
    normalizeAlertDetail,
    prepareOnDemandRefresh,
    publishCacheChange,
    publishConfigChange,
    queryWorker,
    runNotificationEvaluation,
    syncWorker,
  } = dependencies;
  // Queued alerts whose decisions a request is expiring itself, each with a promise
  // that settles when it is done. The queue leaves them alone and does not schedule
  // them meanwhile, and another request waits for them.
  const alertDeletionsExpiringNow = new Map<string, Promise<void>>();
  // Instances whose LAPI refused an alert deletion. It accepts them only from trusted IPs, so
  // one refusal applies to all alerts of the instance. Kept in memory: a restart tries again.
  const alertDeletionPauses = new Map<string, { until: number; delayMs: number; reason: string }>();
  // When the queue may contact an instance again after its LAPI answered 401. The client has signed in
  // again and repeated the request by then, so more attempts would fail too. Unlike a refused alert
  // deletion this also stops the decisions, and it is not about trusted IPs, so pages show no notice.
  const signInPauses = new Map<string, number>();
  // What open pages were last told to load per instance, as JSON.
  const publishedBlockedAlertDeletions = new Map<string, string | undefined>();

function normalizeDeleteIds(ids: Array<string | number> | undefined): string[] {
  if (!Array.isArray(ids)) {
    return [];
  }

  return Array.from(
    new Set(
      ids
        .map((id) => String(id).trim())
        .filter((id) => /^\d+$/.test(id)),
    ),
  );
}

function validateInstanceEntityRefs(refs: InstanceEntityRef[]): InstanceEntityRef[] | { error: string } {
  const unique = new Map<string, InstanceEntityRef>();
  for (const candidate of refs) {
    const instanceId = String(candidate?.instance_id || '').trim();
    const id = String(candidate?.id || '').trim();
    if (!config.instances.some((instance) => instance.id === instanceId)) {
      return { error: `Unknown CrowdSec instance: ${instanceId || '(missing)'}` };
    }
    if (!/^\d+$/.test(id)) {
      return { error: 'Entity IDs must be numeric' };
    }
    unique.set(`${instanceId}\u0000${id}`, { instance_id: instanceId, id });
  }
  return Array.from(unique.values());
}

function groupInstanceEntityRefs(refs: InstanceEntityRef[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const ref of refs) {
    const ids = groups.get(ref.instance_id) || [];
    ids.push(String(ref.id));
    groups.set(ref.instance_id, ids);
  }
  return groups;
}

function normalizeNotificationIds(ids: Array<string | number> | undefined): string[] {
  if (!Array.isArray(ids)) {
    return [];
  }

  return Array.from(
    new Set(
      ids
        .map((id) => String(id).trim())
        .filter((id) => id.length > 0),
    ),
  );
}

function isValidIpOrRange(value: string): boolean {
  return IPV4_RE.test(value) || IPV6_RE.test(value);
}

function isPermissionError(error: AnyError): boolean {
  return error.response?.status === 403;
}

function getLapiErrorMessage(error: AnyError): string {
  const data = error.response?.data;
  if (typeof data === 'string') return data;
  if (!data || typeof data !== 'object') return '';

  const message = 'message' in data ? data.message : undefined;
  if (typeof message === 'string') return message;

  const errorMessage = 'error' in data ? data.error : undefined;
  return typeof errorMessage === 'string' ? errorMessage : '';
}

function isAlreadyGoneError(error: AnyError): boolean {
  const status = error.response?.status;
  if (status === 404 || status === 410) return true;

  // CrowdSec currently reports missing alerts and decisions as HTTP 500.
  // Only accept its explicit absence messages so unrelated server failures
  // remain retryable.
  return status === 500 && /\b(?:not found|doesn['’]?t exist)\b/i.test(getLapiErrorMessage(error));
}

function toFailure(kind: 'alert' | 'decision', id: string, error: AnyError): BulkDeleteFailure {
  return {
    kind,
    id,
    error: error.message || 'Delete failed',
  };
}

async function deleteAlertFromLapi(id: string, client: LapiClient = lapiClient): Promise<unknown> {
  try {
    return await client.deleteAlert(id);
  } catch (error) {
    const typedError = error as AnyError;
    if (isAlreadyGoneError(typedError)) {
      console.log(`Alert ${id} is already missing in LAPI; removing local cache entry.`);
      return { message: 'Deleted' };
    }
    throw typedError;
  }
}

async function deleteDecisionFromLapi(id: string, client: LapiClient = lapiClient): Promise<unknown> {
  try {
    return await client.deleteDecision(id);
  } catch (error) {
    const typedError = error as AnyError;
    if (isAlreadyGoneError(typedError)) {
      console.log(`Decision ${id} is already missing in LAPI; removing local cache entry.`);
      return { message: 'Deleted' };
    }
    throw typedError;
  }
}

function createDeleteResult(overrides: Partial<BulkDeleteResult> = {}): BulkDeleteResult {
  return {
    requested_alerts: 0,
    requested_decisions: 0,
    deleted_alerts: 0,
    deleted_decisions: 0,
    failed: [],
    ...overrides,
  };
}

// The ID-based deletions below serve single-instance setups. Their IDs are the configured instance's
// upstream IDs, so cached rows are resolved within that instance: the cache may still hold rows with
// the same IDs from an instance that was removed from the configuration.
function singleInstanceId(): string {
  return config.instances[0].id;
}

function getLinkedDecisionIds(alert: CachedAlertRecord): string[] {
  const cachedIds = database.getDecisionIdsByAlertId(alert.id, singleInstanceId());
  // Uncached alerts are fetched from LAPI and still carry their decision list.
  try {
    const record = JSON.parse(alert.raw_data) as AlertRecord;
    return Array.from(new Set([...cachedIds, ...(record.decisions || []).map((decision) => String(decision.id)).filter((id) => /^\d+$/.test(id))]));
  } catch {
    return cachedIds;
  }
}

async function getAlertForDeletion(id: string): Promise<CachedAlertRecord | null> {
  const snapshot = database.getAlertDecisionSnapshot(id, singleInstanceId());
  if (!snapshot) {
    try {
      const alert = await lapiClient.getAlertById(id) as AlertRecord;
      return {
        id,
        sourceValue: getAlertSourceValue(alert.source),
        raw_data: JSON.stringify(alert),
      };
    } catch (error) {
      if (isAlreadyGoneError(error as AnyError)) return null;
      throw error;
    }
  }

  try {
    const alert = JSON.parse(snapshot.raw_data) as AlertRecord;
    return {
      id,
      sourceValue: getAlertSourceValue(alert.source),
      raw_data: snapshot.raw_data,
    };
  } catch {
    return { id, raw_data: snapshot.raw_data };
  }
}

function parsePendingDecisionIds(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.map(String).filter((id) => /^\d+$/.test(id))
      : [];
  } catch {
    return [];
  }
}

// Queue keys are the instance and its upstream ID. Startup gives keys from earlier versions, which
// name no instance, the one they were queued for; a key that still names none is never processed.
function getPendingDeletionInstanceId(queueKey: string): string {
  const separator = queueKey.indexOf('\u0000');
  return separator < 0 ? '' : queueKey.slice(0, separator);
}

/** A queue key for logs: the upstream ID, with its instance once more than one is configured. */
function describePendingDeletionKey(queueKey: string): string {
  const separator = queueKey.indexOf('\u0000');
  if (separator < 0) return queueKey;
  const upstreamId = queueKey.slice(separator + 1);
  return config.instances.length > 1 ? `${queueKey.slice(0, separator)}:${upstreamId}` : upstreamId;
}

/** LAPI's reason for a 403, which names the refused IP. Empty for a proxy's HTML error page. */
function getForbiddenReason(error: AnyError): string {
  return typeof error.response?.data === 'string' ? '' : getLapiErrorMessage(error);
}

function getAlertDeletionPauseEnd(instanceId: string): number {
  return alertDeletionPauses.get(instanceId)?.until ?? 0;
}

/** The alert deletions of an instance that wait because its LAPI refuses them, or undefined when it does not. */
function getBlockedAlertDeletions(instanceId: string): BlockedAlertDeletions | undefined {
  const pause = alertDeletionPauses.get(instanceId);
  if (!pause) return undefined;
  const { count, last_requested_at: lastRequestedAt } = database.summarizePendingAlertDeletions(instanceId);
  return lastRequestedAt === null ? undefined : { queued: count, reason: pause.reason, last_requested_at: lastRequestedAt };
}

/** Tells open pages to reload the config when an instance's refused deletions changed since the last time. */
function publishBlockedAlertDeletions(instanceId: string): void {
  const blocked = getBlockedAlertDeletions(instanceId);
  const current = blocked && JSON.stringify(blocked);
  if (publishedBlockedAlertDeletions.get(instanceId) === current) return;
  publishedBlockedAlertDeletions.set(instanceId, current);
  publishConfigChange([instanceId]);
}

function pauseAlertDeletions(instance: { id: string; name: string }, reason: string): void {
  const now = Date.now();
  const previous = alertDeletionPauses.get(instance.id);
  // Requests sent in parallel are refused together and count once.
  if (previous && previous.until > now) return;
  // At most half the maximum queue age, so that no alert expires during a pause without an attempt.
  const maxDelayMs = config.deletionQueueMaxAgeMs > 0
    ? Math.min(FORBIDDEN_PAUSE_MAX_MS, Math.ceil(config.deletionQueueMaxAgeMs / 2))
    : FORBIDDEN_PAUSE_MAX_MS;
  const delayMs = Math.min(previous ? previous.delayMs * 2 : FORBIDDEN_PAUSE_MIN_MS, maxDelayMs);
  alertDeletionPauses.set(instance.id, { until: now + delayMs, delayMs, reason });
  console.error(
    `[deletion-queue] ${instance.name} refused to delete alerts: ${reason}. Check that api.server.trusted_ips in its CrowdSec configuration includes the Web UI. Queued alerts are kept; next attempt in ${getIntervalName(delayMs)}.`,
  );
  publishBlockedAlertDeletions(instance.id);
}

function resumeAlertDeletions(instance: { id: string; name: string }): void {
  if (alertDeletionPauses.delete(instance.id)) {
    console.log(`[deletion-queue] ${instance.name} accepts alert deletions again.`);
    publishBlockedAlertDeletions(instance.id);
  }
}

function isUnauthorizedError(error: AnyError): boolean {
  return error.response?.status === 401 || error.status === 401;
}

function getSignInPauseEnd(instanceId: string): number {
  return signInPauses.get(instanceId) ?? 0;
}

function pauseAfterUnauthorized(instance: { id: string; name: string }, error: AnyError): void {
  const now = Date.now();
  // Requests sent in parallel are refused together and count once.
  if (getSignInPauseEnd(instance.id) > now) return;
  // At most half the maximum queue age, so that no alert expires during a pause without an attempt.
  const delayMs = config.deletionQueueMaxAgeMs > 0
    ? Math.min(PENDING_DELETION_RETRY_MS, Math.ceil(config.deletionQueueMaxAgeMs / 2))
    : PENDING_DELETION_RETRY_MS;
  signInPauses.set(instance.id, now + delayMs);
  console.error(
    `[deletion-queue] ${instance.name} does not accept the Web UI's sign-in: ${error.message}. Queued alerts are kept; next attempt in ${getIntervalName(delayMs)}.`,
  );
}

function clearPendingAlertDeletionTimeout(): void {
  if (!state.pendingAlertDeletionTimeout) return;
  clearTimeout(state.pendingAlertDeletionTimeout);
  state.pendingAlertDeletionTimeout = null;
}

function processPendingAlertDeletionsInBackground(source: string): void {
  void processPendingAlertDeletions(source).catch((error) => {
    console.error(`Pending alert deletion processor failed (${source}): ${(error as Error).message}`);
  });
}

/** When a queued deletion may be tried again after a failure or a pause of its instance, or 0 when it need not wait. */
function getPendingAlertDeletionRetryAt(row: PendingAlertDeletionRow): number {
  const lastAttempt = row.last_attempt_at ? Date.parse(row.last_attempt_at) : 0;
  const instanceId = getPendingDeletionInstanceId(row.alert_id);
  const signInPauseEnd = getSignInPauseEnd(instanceId);
  // Decisions are still expired while LAPI refuses alert deletions.
  const pauseEnd = row.decisions_deleted_at
    ? Math.max(getAlertDeletionPauseEnd(instanceId), signInPauseEnd)
    : signInPauseEnd;
  // An alert not tried since its instance's pause waits for the end of the pause instead of the
  // usual delay, which can be longer. One that failed after the pause has the usual delay again.
  if (pauseEnd > lastAttempt) return pauseEnd;
  return row.last_error && lastAttempt > 0 ? lastAttempt + PENDING_DELETION_RETRY_MS : 0;
}

function getPendingAlertDeletionNextRunAt(
  rows: ReturnType<CrowdsecDatabase['getPendingAlertDeletions']>,
  now: number,
): number | null {
  if (rows.length === 0) return null;
  // A loop, because spreading a queue of this size into Math.min overflows the stack.
  let nextRunAt = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    // A run would skip the row; the request that holds it runs the queue when it is done.
    if (alertDeletionsExpiringNow.has(row.alert_id)) continue;
    const retryAt = getPendingAlertDeletionRetryAt(row);
    const requestedAt = Date.parse(row.requested_at);
    const expiresAt = config.deletionQueueMaxAgeMs > 0 && Number.isFinite(requestedAt)
      ? requestedAt + config.deletionQueueMaxAgeMs
      : Number.POSITIVE_INFINITY;
    const deleteAt = row.delete_after ? Date.parse(row.delete_after) : now;
    const rowRunAt = Math.min(row.decisions_deleted_at ? Math.max(deleteAt, retryAt) : retryAt || now, expiresAt);
    if (rowRunAt < nextRunAt) nextRunAt = rowRunAt;
  }
  return Number.isFinite(nextRunAt) ? nextRunAt : null;
}

function logPendingAlertDeletionQueue(
  rows: ReturnType<CrowdsecDatabase['getPendingAlertDeletions']>,
  context: string,
  nextRunAt: number | null = getPendingAlertDeletionNextRunAt(rows, Date.now()),
): void {
  if (rows.length === 0) {
    console.log('[deletion-queue] Queue is empty.');
    return;
  }

  const failed = rows.filter((row) => Boolean(row.last_error)).length;
  const nextRun = nextRunAt === null ? 'none' : new Date(nextRunAt).toISOString();
  console.log(
    `[deletion-queue] ${context}: ${rows.length} pending, ${failed} failed; next run ${nextRun}.`,
  );
}

function schedulePendingAlertDeletionProcessing(): void {
  clearPendingAlertDeletionTimeout();
  if (state.pendingAlertDeletionStopped) return;
  const rows = database.getPendingAlertDeletions();
  if (rows.length === 0) {
    logPendingAlertDeletionQueue(rows, 'scheduler');
    return;
  }

  const now = Date.now();
  const nextAt = getPendingAlertDeletionNextRunAt(rows, now);
  logPendingAlertDeletionQueue(rows, 'scheduler', nextAt);
  if (nextAt === null) return;
  state.pendingAlertDeletionTimeout = setTimeout(() => {
    state.pendingAlertDeletionTimeout = null;
    processPendingAlertDeletionsInBackground('scheduled retry');
  }, Math.max(0, nextAt - now));
  state.pendingAlertDeletionTimeout.unref?.();
}

async function processPendingAlertDeletions(source: string): Promise<void> {
  if (state.pendingAlertDeletionStopped) return;
  if (state.pendingAlertDeletionPromise) {
    state.pendingAlertDeletionRerunRequested = true;
    return state.pendingAlertDeletionPromise;
  }

  clearPendingAlertDeletionTimeout();
  state.pendingAlertDeletionPromise = (async () => {
    const rows = database.getPendingAlertDeletions();
    if (rows.length > 0) {
      logPendingAlertDeletionQueue(rows, `processing (${source})`);
    }

    // The queue lives in state.db, whose commits are fully synced. Progress is written in
    // bounded batches; LAPI deletions are idempotent, so a crash before a flush only repeats them.
    const writes: Array<() => void> = [];
    const flushWrites = async () => {
      if (writes.length === 0) return;
      const batch = writes.splice(0);
      await syncWorker.runExclusive(() => database.transaction<void>(() => {
        for (const write of batch) write();
      })(undefined));
    };

    const processRow = async (row: PendingAlertDeletionRow): Promise<void> => {
      // The request runs the queue again when it is done with the row.
      if (alertDeletionsExpiringNow.has(row.alert_id)) return;
      if (writes.length >= PENDING_DELETION_WRITE_BATCH_SIZE) await flushWrites();
      const requestedAt = Date.parse(row.requested_at);
      if (
        config.deletionQueueMaxAgeMs > 0
        && Number.isFinite(requestedAt)
        && requestedAt + config.deletionQueueMaxAgeMs <= Date.now()
      ) {
        const completedAt = new Date().toISOString();
        const maxAge = getIntervalName(config.deletionQueueMaxAgeMs);
        const expirationError = `Maximum deletion queue age of ${maxAge} exceeded${row.last_error ? `; last error: ${row.last_error}` : ''}`;
        writes.push(() => database.expireAlertDeletion(row.alert_id, completedAt, expirationError));
        console.error(
          `[deletion-queue] Stopped retrying alert ${describePendingDeletionKey(row.alert_id)} after ${maxAge}; its tombstone remains active.${row.last_error ? ` Last error: ${row.last_error}` : ''}`,
        );
        return;
      }

      // A new deletion runs the whole queue, which must not repeat the ones that failed just before.
      if (getPendingAlertDeletionRetryAt(row) - PENDING_DELETION_RETRY_SLACK_MS > Date.now()) return;

      const separator = row.alert_id.indexOf('\u0000');
      if (separator < 0) {
        const stoppedAt = new Date().toISOString();
        writes.push(() => database.expireAlertDeletion(row.alert_id, stoppedAt, 'Queued without an instance; not deleted'));
        console.error(`[deletion-queue] Stopped alert deletion ${row.alert_id}: it names no instance.`);
        return;
      }
      const instanceId = getPendingDeletionInstanceId(row.alert_id);
      const upstreamId = row.alert_id.slice(separator + 1);
      const instance = config.instances.find((candidate) => candidate.id === instanceId);
      const client: LapiClient | undefined = lapiClients?.get(instanceId);
      if (!instance || !client) {
        const attemptedAt = new Date().toISOString();
        writes.push(() => database.recordAlertDeletionFailure(row.alert_id, attemptedAt, `Instance ${instanceId} is not configured`));
        return;
      }
      if (getSignInPauseEnd(instanceId) > Date.now()) return;
      let decisionsDeletedAt = row.decisions_deleted_at;
      let deleteAfter = row.delete_after;

      if (!decisionsDeletedAt) {
        try {
          const decisionIds = parsePendingDecisionIds(row.decision_ids_json);
          for (const decisionId of decisionIds) {
            await deleteDecisionFromLapi(decisionId, client);
          }
          const deletedAt = new Date().toISOString();
          const delayMs = decisionIds.length > 0 ? (instance.sync.bouncerPropagationDelayMs ?? config.bouncerPropagationDelayMs) : 0;
          const dueAt = new Date(Date.now() + delayMs).toISOString();
          writes.push(() => database.markAlertDeletionDecisionsExpired(row.alert_id, deletedAt, dueAt));
          decisionsDeletedAt = deletedAt;
          deleteAfter = dueAt;
        } catch (error) {
          const typedError = error as AnyError;
          if (isUnauthorizedError(typedError)) pauseAfterUnauthorized(instance, typedError);
          const attemptedAt = new Date().toISOString();
          writes.push(() => database.recordAlertDeletionFailure(row.alert_id, attemptedAt, typedError.message || 'Decision deletion failed'));
          console.error(`[deletion-queue] Alert ${describePendingDeletionKey(row.alert_id)} decision deletion failed and remains queued: ${typedError.message}`);
          return;
        }
      }

      if (!decisionsDeletedAt || (deleteAfter && Date.parse(deleteAfter) > Date.now())) {
        return;
      }

      // Checked only here, so that decisions are still expired during a pause.
      if (getAlertDeletionPauseEnd(instanceId) > Date.now()) return;

      try {
        await deleteAlertFromLapi(upstreamId, client);
        resumeAlertDeletions(instance);
        const completedAt = new Date().toISOString();
        writes.push(() => database.completeAlertDeletion(row.alert_id, completedAt));
        const decisionCount = parsePendingDecisionIds(row.decision_ids_json).length;
        console.log(`[deletion-queue] Deleted alert ${describePendingDeletionKey(row.alert_id)} and ${decisionCount} linked decision(s).`);
      } catch (error) {
        const typedError = error as AnyError;
        if (isUnauthorizedError(typedError)) pauseAfterUnauthorized(instance, typedError);
        const attemptedAt = new Date().toISOString();
        if (isPermissionError(typedError)) {
          const reason = getForbiddenReason(typedError);
          const message = reason ? `${typedError.message} (${reason})` : typedError.message;
          writes.push(() => database.recordAlertDeletionFailure(row.alert_id, attemptedAt, message));
          pauseAlertDeletions(instance, reason || typedError.message);
          return;
        }
        writes.push(() => database.recordAlertDeletionFailure(row.alert_id, attemptedAt, typedError.message || 'Alert deletion failed'));
        console.error(`[deletion-queue] Alert ${describePendingDeletionKey(row.alert_id)} deletion failed and remains queued: ${typedError.message}`);
      }
    };

    const rowsByInstance = new Map<string, PendingAlertDeletionRow[]>();
    for (const row of rows) {
      const instanceId = getPendingDeletionInstanceId(row.alert_id);
      const instanceRows = rowsByInstance.get(instanceId);
      if (instanceRows) instanceRows.push(row);
      else rowsByInstance.set(instanceId, [row]);
    }

    // A row's own decisions and alert stay in order. A failed write stops every worker,
    // and all of them finish before this run ends so that a later run cannot overlap it.
    let writeFailed = false;
    const workers = Array.from(rowsByInstance.values()).flatMap((instanceRows) => {
      let nextRow = 0;
      return Array.from({ length: Math.min(PENDING_DELETION_CONCURRENCY, instanceRows.length) }, async () => {
        while (!writeFailed && nextRow < instanceRows.length) {
          try {
            await processRow(instanceRows[nextRow++]);
          } catch (error) {
            writeFailed = true;
            throw error;
          }
        }
      });
    });
    const results = await Promise.allSettled(workers);
    const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failure) throw failure.reason;

    await flushWrites();

    for (const { id } of config.instances) {
      // Nothing is left to protect LAPI from, and the next alert may be queued after the permission was fixed.
      if (alertDeletionPauses.has(id) && database.summarizePendingAlertDeletions(id).count === 0) alertDeletionPauses.delete(id);
      publishBlockedAlertDeletions(id);
    }

    const tombstoneRetentionMs = Math.max(getLongestLookback(config, config.instances.map(({ id }) => id)).ms, config.lapiRequestTimeoutMs * 2, 60_000);
    const completedBefore = new Date(Date.now() - tombstoneRetentionMs).toISOString();
    const purged = await syncWorker.runExclusive(() => database.purgeCompletedAlertDeletions(completedBefore));
    if (purged > 0) {
      console.log(`[deletion-queue] Purged ${purged} completed deletion tombstone(s).`);
    }
  })();

  try {
    await state.pendingAlertDeletionPromise;
  } finally {
    state.pendingAlertDeletionPromise = null;
    if (state.pendingAlertDeletionStopped) {
      state.pendingAlertDeletionRerunRequested = false;
    } else if (state.pendingAlertDeletionRerunRequested) {
      state.pendingAlertDeletionRerunRequested = false;
      processPendingAlertDeletionsInBackground('queued while processor was active');
    } else {
      schedulePendingAlertDeletionProcessing();
    }
  }
}

async function queueAlertsForDeletion(linkedDecisionIdsByAlert: Map<string, string[]>): Promise<void> {
  const requestedAt = new Date().toISOString();
  await syncWorker.runExclusive(() => {
    const queue = database.transaction<Map<string, string[]>>((entries) => {
      const internalIds: number[] = [];
      const instanceId = singleInstanceId();
      for (const [alertId, decisionIds] of entries) {
        // Keyed with the instance, so that the queue still targets it if the configuration changes.
        database.queueAlertDeletion(`${instanceId}\u0000${alertId}`, decisionIds, requestedAt);
        const internalId = database.getAlertInternalId(instanceId, alertId);
        if (internalId !== null) internalIds.push(internalId);
      }
      database.deleteCachedAlerts(internalIds);
    });
    try {
      queue(linkedDecisionIdsByAlert);
      database.refreshDecisionDuplicateFlags(new Date().toISOString());
    } finally {
      database.refreshAlertDeletionTombstones();
    }
  });
  const decisionCount = new Set(Array.from(linkedDecisionIdsByAlert.values()).flat()).size;
  console.log(
    `[deletion-queue] Queued ${linkedDecisionIdsByAlert.size} alert deletion(s) and ${decisionCount} decision deletion(s).`,
  );
  invalidateDashboardStatsCache();
  processPendingAlertDeletionsInBackground('new deletion request');
}

/**
 * Queues alerts from LAPI instances for deletion. With `expireDecisionsNow`, the
 * queued alerts' decisions are then expired before this returns instead of by
 * the queue, so that a later request sees them expired. An alert whose
 * decisions could not all be expired leaves them to the queue; a permission
 * error stops this step and is reported as a failure.
 */
async function deleteAlertsByRefs(
  refs: InstanceEntityRef[],
  knownAlerts?: Map<string, AlertRecord>,
  options: { expireDecisionsNow?: boolean } = {},
): Promise<BulkDeleteResult> {
  const result = createDeleteResult({ requested_alerts: refs.length });
  const entries: Array<{ key: string; ref: InstanceEntityRef; decisionIds: string[] }> = [];
  for (const ref of refs) {
    const key = `${ref.instance_id}\u0000${ref.id}`;
    const existing = database.getAlertDeletionTombstone(key);
    let decisionIds = existing ? parsePendingDecisionIds(existing.decision_ids_json) : database.getDecisionIdsByAlertId(ref.id, ref.instance_id);
    if (!existing && database.getAlertInternalId(ref.instance_id, ref.id) === null) {
      try {
        const alert = knownAlerts?.get(String(ref.id)) ?? await lapiClients.get(ref.instance_id)!.getAlertById(ref.id) as AlertRecord;
        decisionIds = (alert?.decisions || []).map((decision) => String(decision.id)).filter((id) => /^\d+$/.test(id));
      } catch (error) {
        if (!isAlreadyGoneError(error as AnyError)) {
          result.failed.push(toFailure('alert', `${ref.instance_id}:${ref.id}`, error as AnyError));
          continue;
        }
      }
    }
    const knownDecisionIds = (knownAlerts?.get(String(ref.id))?.decisions || []).map((decision) => String(decision.id)).filter((id) => /^\d+$/.test(id));
    entries.push({ key, ref, decisionIds: Array.from(new Set([...decisionIds, ...knownDecisionIds])) });
  }
  const expiringNowKeys = options.expireDecisionsNow ? entries.map(({ key }) => key) : [];
  // An alert another request is expiring the decisions of is waited for: its
  // caller may expire by value next, which would count those decisions again.
  // Afterwards the row shows what that request expired, and the rest is expired here.
  for (;;) {
    const pending = expiringNowKeys.flatMap((key) => alertDeletionsExpiringNow.get(key) ?? []);
    if (pending.length === 0) break;
    await Promise.all(pending);
  }
  // Registered before the rows are queued, so that no queue run starts on them first.
  let releaseExpiringNow = () => {};
  const expiringNow = new Promise<void>((resolve) => { releaseExpiringNow = resolve; });
  for (const key of expiringNowKeys) alertDeletionsExpiringNow.set(key, expiringNow);
  try {
    // The queue holds the work before any of it is done upstream, so whatever
    // happens below, every alert is still deleted and its decisions expired.
    await syncWorker.runExclusive(() => {
      try {
        database.transaction<void>(() => {
          const internalIds: number[] = [];
          for (const { key, ref, decisionIds } of entries) {
            database.queueAlertDeletion(key, decisionIds, new Date().toISOString());
            const internalId = database.getAlertInternalId(ref.instance_id, ref.id);
            if (internalId !== null) internalIds.push(internalId);
          }
          database.deleteCachedAlerts(internalIds);
          database.refreshDecisionDuplicateFlags(new Date().toISOString());
        })(undefined);
      } finally {
        database.refreshAlertDeletionTombstones();
      }
    });
    result.deleted_alerts = entries.length;
    result.requested_decisions = result.deleted_decisions = new Set(entries.flatMap(({ ref, decisionIds }) => decisionIds.map((id) => `${ref.instance_id}\u0000${id}`))).size;
    invalidateDashboardStatsCache();
    if (options.expireDecisionsNow) await expireQueuedAlertDecisionsNow(entries, result);
  } finally {
    for (const key of expiringNowKeys) alertDeletionsExpiringNow.delete(key);
    releaseExpiringNow();
  }
  processPendingAlertDeletionsInBackground('instance deletion request');
  return result;
}

/** Expires the decisions of queued alerts that the queue has not expired yet, as `deleteAlertsByRefs` describes. */
async function expireQueuedAlertDecisionsNow(
  entries: Array<{ key: string; ref: InstanceEntityRef; decisionIds: string[] }>,
  result: BulkDeleteResult,
): Promise<void> {
  for (const { key, ref, decisionIds } of entries) {
    // An alert queued by an earlier request is included: until the queue gets
    // to it, its decisions may still be active.
    const row = database.getAlertDeletionTombstone(key);
    if (decisionIds.length === 0 || !row || row.decisions_deleted_at || row.completed_at) continue;
    try {
      const expired = await expireAlertDecisionsNow(ref.instance_id, decisionIds);
      if (expired) {
        await syncWorker.runExclusive(() => database.markQueuedAlertDecisionsExpired(key, expired.at, expired.deleteAfter));
      }
    } catch (error) {
      // Without permission no other expiry can succeed; the queue keeps the rest.
      result.failed.push(toFailure('decision', `${ref.instance_id}:${ref.id}`, error as AnyError));
      break;
    }
  }
}

/**
 * Expires an alert's decisions on its LAPI, as the deletion queue's first step
 * would. Returns when the alert may then be deleted, or null when a decision
 * could not be expired and the queue has to retry. A permission error is
 * thrown once the requests already sent have finished.
 */
async function expireAlertDecisionsNow(
  instanceId: string,
  decisionIds: string[],
): Promise<{ at: string; deleteAfter: string } | null> {
  const instance = config.instances.find((candidate) => candidate.id === instanceId);
  const client = lapiClients?.get(instanceId) as LapiClient | undefined;
  if (!instance || !client) return null;
  let expiredAll = true;
  let permissionError: AnyError | null = null;
  for (let offset = 0; offset < decisionIds.length && !permissionError; offset += IMMEDIATE_DECISION_EXPIRY_CONCURRENCY) {
    await Promise.all(decisionIds.slice(offset, offset + IMMEDIATE_DECISION_EXPIRY_CONCURRENCY).map(async (id) => {
      try {
        await deleteDecisionFromLapi(id, client);
      } catch (error) {
        expiredAll = false;
        if (isPermissionError(error as AnyError)) {
          permissionError ??= error as AnyError;
          return;
        }
        console.error(`Failed to expire decision ${id} on ${instance.name}; the deletion queue retries it: ${(error as AnyError).message}`);
      }
    }));
  }
  if (permissionError) throw permissionError;
  if (!expiredAll) return null;
  const delayMs = instance.sync.bouncerPropagationDelayMs ?? config.bouncerPropagationDelayMs;
  const now = Date.now();
  return { at: new Date(now).toISOString(), deleteAfter: new Date(now + delayMs).toISOString() };
}

async function deleteAlertsByIds(ids: string[]): Promise<BulkDeleteResult> {
  const result = createDeleteResult({ requested_alerts: ids.length });
  const linkedDecisionIdsByAlert = new Map<string, string[]>();
  const decisionIdsToDelete = new Set<string>();

  for (const id of ids) {
    const alert = await getAlertForDeletion(id);
    const linkedDecisionIds = alert ? getLinkedDecisionIds(alert) : [];
    linkedDecisionIdsByAlert.set(id, linkedDecisionIds);
    for (const decisionId of linkedDecisionIds) decisionIdsToDelete.add(decisionId);
  }

  result.requested_decisions = decisionIdsToDelete.size;
  await queueAlertsForDeletion(linkedDecisionIdsByAlert);
  result.deleted_alerts = linkedDecisionIdsByAlert.size;
  result.deleted_decisions = decisionIdsToDelete.size;
  return result;
}

/**
 * Removes decisions that LAPI has already deleted from the cache, then refreshes the dashboard
 * statistics and runs `afterRemoval`. Resolves true once they are removed, or false when the
 * removal is still queued after CACHE_REMOVAL_RESPONSE_WAIT_MS, behind a running sync: it then
 * finishes in the background and publishes a cache change so open pages drop the rows. Queued
 * behind the sync, it runs after the sync has committed, so the sync cannot restore the rows.
 * Rejects when the removal fails within the wait.
 */
function removeDeletedDecisionsFromCache(
  remove: () => void,
  instanceIds: string[],
  afterRemoval?: () => void,
): Promise<boolean> {
  const removal = syncWorker.runExclusive(() => {
    database.transaction<void>(remove)(undefined);
    database.refreshDecisionDuplicateFlags(new Date().toISOString());
  }).then(() => {
    invalidateDashboardStatsCache();
    afterRemoval?.();
  });
  return new Promise<boolean>((resolve, reject) => {
    const timeout = setTimeout(() => {
      console.log('Waiting for the running sync to remove deleted decisions from the local cache...');
      resolve(false);
      removal.then(
        () => publishCacheChange(instanceIds),
        (error: AnyError) => console.error(`Failed to remove deleted decisions from the local cache: ${error.message}`),
      );
    }, CACHE_REMOVAL_RESPONSE_WAIT_MS);
    removal.then(
      () => { clearTimeout(timeout); resolve(true); },
      (error: unknown) => { clearTimeout(timeout); reject(error); },
    );
  });
}

/** Deletes decisions of the single configured instance from LAPI, then from the cache. */
async function deleteDecisionsByIds(ids: string[]): Promise<BulkDeleteResult> {
  const result = createDeleteResult({ requested_decisions: ids.length });
  const deletedDecisionIds: string[] = [];
  let permissionError: AnyError | null = null;

  for (const id of ids) {
    try {
      await deleteDecisionFromLapi(id);
      deletedDecisionIds.push(id);
    } catch (error) {
      const typedError = error as AnyError;
      if (isPermissionError(typedError)) {
        permissionError = typedError;
        break;
      }
      result.failed.push(toFailure('decision', id, typedError));
    }
  }

  if (deletedDecisionIds.length > 0) {
    const instanceId = singleInstanceId();
    const removal = removeDeletedDecisionsFromCache(
      () => {
        for (const id of deletedDecisionIds) database.deleteDecisionByInstanceId(instanceId, id);
      },
      [instanceId],
      () => void runNotificationEvaluation('bulk decision delete'),
    );
    // The decisions LAPI deleted before the permission error still leave the cache.
    if (permissionError) {
      removal.catch((error: AnyError) => console.error(`Failed to remove deleted decisions from the local cache: ${error.message}`));
    } else {
      await removal;
    }
  }
  if (permissionError) throw permissionError;

  result.deleted_decisions = deletedDecisionIds.length;
  return result;
}

/**
 * Expires on one LAPI every active decision for exactly this value, also those
 * in alerts whose source is something else (a blocklist import, for example),
 * and drops them from the cache. Returns how many decisions LAPI expired.
 */
async function expireDecisionsByValueOnInstance(instanceId: string, value: string): Promise<number> {
  const client = lapiClients.get(instanceId) as LapiClient | undefined;
  if (!client) throw new Error(`Unknown CrowdSec instance ${instanceId}`);
  // LAPI expires the decisions that are active when it handles the request and
  // only returns a count. Cached decisions that existed before the request are
  // among them; a ban synced while the request runs may be newer and still in
  // force, so it stays cached until the next sync settles it.
  const coveredIds = await syncWorker.runExclusive(
    () => database.getActiveDecisionIdsByValue(instanceId, value, new Date().toISOString()),
  );
  const expired = await client.deleteDecisionsByValue(value);
  if (coveredIds.length === 0) return expired;
  await syncWorker.runExclusive(() => {
    database.transaction<void>(() => {
      database.deleteCachedDecisions(coveredIds);
      database.refreshDecisionDuplicateFlags(new Date().toISOString());
    })(undefined);
  });
  invalidateDashboardStatsCache();
  return expired;
}

/** Answers a failed LAPI request; a 401 signs `client` in again and replays the request once. */
async function handleApiError(
  error: AnyError,
  context: HonoContext,
  action: string,
  replayCallback: (() => Promise<Response>) | null,
  client: LapiClient = lapiClient,
): Promise<Response> {
  if (error.response?.status === 401) {
    console.log(`Received 401 during ${action}, attempting re-login...`);
    const success = await client.login(`401 recovery: ${action}`);
    if (success && replayCallback) {
      try {
        return await replayCallback();
      } catch (retryError) {
        console.error(`Retry failed for ${action}: ${(retryError as AnyError).message}`);
        error = retryError as AnyError;
      }
    }
  }

  if (error.response) {
    console.error(`Error ${action}: ${error.response.status}`);
    return context.json({ error: `Request failed with status ${error.response.status}` }, error.response.status);
  }
  if (error.request) {
    console.error(`Error ${action}: No response received`);
    return context.json({ error: 'Bad Gateway: No response from CrowdSec LAPI' }, 502);
  }
  console.error(`Error ${action}: ${error.message}`);
  return context.json({ error: 'Internal server error' }, 500);
}



  return {
    normalizeDeleteIds,
    validateInstanceEntityRefs,
    groupInstanceEntityRefs,
    normalizeNotificationIds,
    isValidIpOrRange,
    isPermissionError,
    getLapiErrorMessage,
    toFailure,
    deleteAlertFromLapi,
    deleteDecisionFromLapi,
    createDeleteResult,
    clearPendingAlertDeletionTimeout,
    getBlockedAlertDeletions,
    processPendingAlertDeletions,
    deleteAlertsByIds,
    deleteAlertsByRefs,
    deleteDecisionsByIds,
    removeDeletedDecisionsFromCache,
    expireDecisionsByValueOnInstance,
    handleApiError,
  };
}
