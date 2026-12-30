import { configureStatisticsCapture, readStatisticsBatch, acknowledgeStatisticsBatch, resetStatisticsCapture, statisticsPendingFrom } from './statistics-capture';
import { CrowdsecDatabase, type CachedAllowlist, type MaintenancePhaseListener } from './database';
import { installTimestampedConsole } from './logging';
import type { WorkerReadyMessage } from './worker-lifecycle';
import type {
  AlertDecisionComparison,
  AlertDecisionComparisonResult,
  SyncAlertMutation,
  SyncWorkerPhaseMessage,
  SyncWorkerResponse,
} from './sync-worker-client';

const workerData = JSON.parse(process.argv[2]);
process.once('disconnect', () => process.exit(0));

type WorkerRequest = {
  id: number;
  request: {
    type: string;
    [key: string]: unknown;
  };
};

installTimestampedConsole(process.argv[3]);
const workerOptions = workerData as {
  dbPath: string;
  walEnabled?: boolean;
  incrementalVacuumEnabled?: boolean;
  journalSizeLimitBytes?: number;
};
// The sync worker only maintains the cache; state.db stays private to the main process.
const database = new CrowdsecDatabase({
  cachePath: String(workerOptions.dbPath),
  statePath: null,
  walEnabled: workerOptions.walEnabled ?? true,
  incrementalVacuumEnabled: workerOptions.incrementalVacuumEnabled ?? true,
  journalSizeLimitBytes: workerOptions.journalSizeLimitBytes,
});
process.send?.({ ready: true } satisfies WorkerReadyMessage);

process.on('message', (message: WorkerRequest) => {
  const response: SyncWorkerResponse = { id: message.id };
  // Sent while the request is still running, so a timeout can name the phase
  // it was stuck in. The channel writes immediately even with this process busy.
  const reportPhase = (phase: string) => {
    process.send?.({ id: message.id, phase } satisfies SyncWorkerPhaseMessage);
  };
  try {
    response.result = execute(message.request, reportPhase);
  } catch (error) {
    response.error = error instanceof Error ? error.message : String(error);
  }
  response.rssBytes = process.memoryUsage.rss();
  process.send?.(response);
});

function execute(request: WorkerRequest['request'], reportPhase: MaintenancePhaseListener): unknown {
  if (request.type === 'statistics-configure') { configureStatisticsCapture(database.db, Boolean(request.enabled)); return; }
  if (request.type === 'statistics-reset') { resetStatisticsCapture(database.db); return; }
  if (request.type === 'statistics-batch') return readStatisticsBatch(database.db, Boolean(request.backfill));
  if (request.type === 'statistics-ack') return acknowledgeStatisticsBatch(database.db, request.ids as number[], String(request.cutoff));
  if (request.type === 'statistics-pending-from') return statisticsPendingFrom(database.db, Number(request.afterSeq) || 0);
  if (request.type === 'set-meta') {
    database.setMeta(String(request.key), String(request.value));
    return undefined;
  }
  if (request.type === 'begin-transaction') {
    database.db.exec('BEGIN IMMEDIATE');
    return undefined;
  }
  if (request.type === 'commit-transaction') {
    database.db.exec('COMMIT');
    return undefined;
  }
  if (request.type === 'rollback-transaction') {
    database.db.exec('ROLLBACK');
    return undefined;
  }
  if (request.type === 'persist-alerts') {
    const mutations = request.mutations as SyncAlertMutation[];
    database.refreshAlertDeletionTombstones();
    let changed = false;
    const persist = database.transaction<SyncAlertMutation[]>((items) => {
      for (const mutation of items) {
        const alertId = mutation.alert?.$id ?? mutation.alertId;
        if (alertId === undefined) {
          throw new Error('Split alert mutation is missing an alert ID');
        }
        if (mutation.alert) {
          changed = mutation.updateAlertRawDataOnly
            ? database.updateAlertRawData(mutation.alert.$id, mutation.alert.$raw_data, mutation.instanceId) || changed
            : database.insertAlert(mutation.alert) || changed;
        }
        for (const decision of mutation.decisions) {
          changed = database.insertDecision(decision) || changed;
        }
        if (mutation.reconcileDecisions !== false) {
          changed = database.deleteDecisionsByAlertIdExcept(
            alertId,
            mutation.keepDecisionIds,
            mutation.instanceId,
          ) > 0 || changed;
        }
      }
    });
    persist(mutations);
    return { changed };
  }

  if (request.type === 'compare-alert-decisions') {
    return (request.comparisons as AlertDecisionComparison[]).map(compareAlertDecisions);
  }

  if (request.type === 'delete-alerts-missing-between') {
    return database.deleteAlertsMissingBetween(
      String(request.start),
      String(request.end),
      request.keepIds as Array<string | number>,
      request.instanceId ? String(request.instanceId) : undefined,
    );
  }
  if (request.type === 'delete-cached-alerts') {
    return database.deleteCachedAlerts(request.ids as Array<string | number>);
  }
  if (request.type === 'delete-cached-decisions') {
    return database.deleteCachedDecisions(request.ids as Array<string | number>);
  }
  if (request.type === 'begin-deferred-search-indexes') {
    database.beginDeferredSearchIndexUpdates(
      request.dropSecondaryIndexes !== false,
      request.clearSearchIndexes !== false,
      reportPhase,
    );
    return undefined;
  }
  if (request.type === 'rebuild-search-indexes') {
    database.rebuildSearchIndexes(request.scope as Parameters<typeof database.rebuildSearchIndexes>[0], reportPhase);
    return undefined;
  }
  if (request.type === 'refresh-duplicate-flags') {
    return database.refreshDecisionDuplicateFlags(String(request.now), false, reportPhase, {
      initialSync: request.initialSync === true,
    });
  }
  if (request.type === 'cleanup-old-data') {
    const cutoff = String(request.cutoff);
    const limit = request.limit === undefined ? undefined : Number(request.limit);
    const instanceCutoffs = request.instanceCutoffs as Record<string, string> | undefined;
    return {
      alerts: database.deleteOldAlerts(cutoff, limit, undefined, instanceCutoffs),
      decisions: database.deleteOldDecisions(cutoff, limit, instanceCutoffs),
    };
  }
  if (request.type === 'incremental-vacuum') {
    return database.runIncrementalVacuum({
      now: Number(request.now),
      minFreeRatio: Number(request.minFreeRatio),
      minFreeBytes: Number(request.minFreeBytes),
      maxPages: Number(request.maxPages),
      cooldownMs: Number(request.cooldownMs),
    });
  }
  if (request.type === 'clear-sync-data') {
    database.clearSyncData();
    return undefined;
  }
  if (request.type === 'replace-allowlists') {
    return database.replaceAllowlists(
      String(request.instanceId),
      request.allowlists as CachedAllowlist[] | null,
      String(request.syncState),
    );
  }
  throw new Error(`Unknown database sync worker operation: ${request.type}`);
}

function compareAlertDecisions(
  comparison: AlertDecisionComparison,
): AlertDecisionComparisonResult | null {
  const snapshot = database.getAlertDecisionSnapshot(comparison.alertId, comparison.instanceId);
  if (!snapshot) {
    return fullDecisionComparison(comparison.alertId);
  }
  if (snapshot.metadata_hash !== comparison.metadataHash) {
    return fullDecisionComparison(comparison.alertId);
  }

  const cachedIds = new Set(database.getDecisionIdsByAlertId(
    comparison.alertId,
    comparison.instanceId,
  ));
  if (snapshot.decision_count !== cachedIds.size) {
    return fullDecisionComparison(comparison.alertId);
  }

  const addedIds: string[] = [];
  const incomingIds = new Set<string>();
  for (const id of comparison.decisionIds) {
    if (incomingIds.has(id)) continue;
    incomingIds.add(id);
    if (!cachedIds.delete(id)) addedIds.push(id);
  }

  if (comparison.inactiveDecisionIds.length > 0) {
    const observedAtMs = Date.parse(comparison.observedAt);
    const cachedStopAtById = database.getDecisionStopAtBatch(
      comparison.inactiveDecisionIds,
      comparison.instanceId,
    );
    const addedSet = new Set(addedIds);
    for (const id of comparison.inactiveDecisionIds) {
      const cachedStopAt = cachedStopAtById.get(id);
      if (cachedStopAt && Date.parse(cachedStopAt) > observedAtMs && !addedSet.has(id)) {
        addedSet.add(id);
        addedIds.push(id);
      }
    }
  }

  const removedIds = Array.from(cachedIds);
  if (addedIds.length === 0 && removedIds.length === 0) return null;
  return {
    alertId: comparison.alertId,
    decisionIdsToPersist: addedIds,
    removedIds,
    reconcileDecisions: false,
    updateAlertRawDataOnly: snapshot.origins === comparison.origins
      && snapshot.simulated === comparison.simulated,
  };
}

function fullDecisionComparison(alertId: string | number): AlertDecisionComparisonResult {
  return {
    alertId,
    decisionIdsToPersist: null,
    removedIds: [],
    reconcileDecisions: true,
    updateAlertRawDataOnly: false,
  };
}
