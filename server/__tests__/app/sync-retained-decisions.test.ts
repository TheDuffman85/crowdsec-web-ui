import { describe, expect, test } from 'vitest';
import path from 'path';
import type { DecisionListItem, PaginatedResponse } from '../../../shared/contracts';
import { CrowdsecDatabase } from '../../database';
import { createController, destroyTempDir, sampleAlert, tempDir } from './harness';

const DAY_MS = 24 * 60 * 60 * 1_000;

// A manual ban added three days ago that is still active for four more days,
// while the lookback only covers the last hour.
function oldManualAlert() {
  return sampleAlert({
    id: 91,
    uuid: 'alert-91',
    created_at: new Date(Date.now() - 3 * DAY_MS).toISOString(),
    scenario: 'manual/web-ui',
    decisions: [{
      id: 910,
      type: 'ban',
      value: '203.0.113.91',
      duration: '96h',
      stop_at: new Date(Date.now() + 4 * DAY_MS).toISOString(),
      origin: 'cscli',
      scenario: 'manual/web-ui',
      simulated: false,
    }],
  });
}

async function listDecisionValues(controller: ReturnType<typeof createController>['controller']): Promise<Array<string | undefined>> {
  const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions?page=1&page_size=50'));
  expect(response.status).toBe(200);
  const page = await response.json() as PaginatedResponse<DecisionListItem>;
  return page.data.map((decision) => decision.value);
}

describe('active decisions older than the lookback', () => {
  test('bootstrap imports them and retention cleanup keeps their alerts', async () => {
    const alert = oldManualAlert();
    const { controller, database, fetchCalls } = createController({
      env: {
        // On-demand refresh: a later request runs a delta with retention cleanup.
        CROWDSEC_REFRESH_INTERVAL: '0',
        CROWDSEC_LOOKBACK_PERIOD: '1h',
        CROWDSEC_ALERT_SYNC_CHUNK: '1h',
      },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        return Response.json(url.includes('has_active_decision=true') ? [alert] : []);
      },
    });

    try {
      expect(await listDecisionValues(controller)).toEqual(['203.0.113.91']);
      expect(controller.getSyncStatus()).toMatchObject({ state: 'complete', errors: [] });

      const activeQueries = fetchCalls
        .filter((call) => call.url.includes('/v1/alerts?') && call.url.includes('has_active_decision=true'))
        .map((call) => new URL(call.url).searchParams);
      expect(activeQueries.length).toBeGreaterThan(0);
      expect(activeQueries.every((params) => !params.has('since') && params.has('until'))).toBe(true);

      // A delta refresh runs the retention cleanup, which must keep the alert.
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
      expect(database.countAlerts()).toBe(1);
      expect(database.getDecisionById('910')).not.toBeNull();
      expect(await listDecisionValues(controller)).toEqual(['203.0.113.91']);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('bootstrap is partial, not failed, when only the retained-decision query succeeds', async () => {
    const alert = oldManualAlert();
    const { controller, database } = createController({
      env: {
        CROWDSEC_LOOKBACK_PERIOD: '1h',
        CROWDSEC_ALERT_SYNC_CHUNK: '1h',
        CROWDSEC_ALERT_SYNC_MIN_CHUNK: '1h',
      },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        if (url.includes('has_active_decision=true')) return Response.json([alert]);
        const error = new Error('Historical request timeout') as Error & { code?: string };
        error.code = 'ETIMEDOUT';
        throw error;
      },
    });

    try {
      expect(await listDecisionValues(controller)).toEqual(['203.0.113.91']);
      expect(controller.getSyncStatus().state).toBe('partial');
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('a refresh removes them once LAPI no longer reports them when enabled', async () => {
    const alert = oldManualAlert();
    let reported = true;
    const { controller, database } = createController({
      env: {
        // On-demand refresh: a later request runs a reconciling delta.
        CROWDSEC_REFRESH_INTERVAL: '0',
        CROWDSEC_LOOKBACK_PERIOD: '1h',
        CROWDSEC_ALERT_SYNC_CHUNK: '1h',
        CROWDSEC_RECONCILE_ACTIVE_INTERVAL: '1s',
        CONFIG_CROWDSEC_SYNC_RECONCILE_DECISIONS_BEYOND_LOOKBACK: 'true',
      },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        return Response.json(reported && url.includes('has_active_decision=true') ? [alert] : []);
      },
    });

    try {
      expect(await listDecisionValues(controller)).toEqual(['203.0.113.91']);

      // The decision was deleted in CrowdSec, e.g. with `cscli decisions delete`.
      reported = false;
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
      expect(database.getDecisionById('910')).toBeNull();
      expect(database.countAlerts()).toBe(0);
      expect(await listDecisionValues(controller)).toEqual([]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('refreshes do not repeat the check by default', async () => {
    const alert = oldManualAlert();
    let reported = true;
    const { controller, database, fetchCalls } = createController({
      env: {
        // On-demand refresh: a later request runs a reconciling delta.
        CROWDSEC_REFRESH_INTERVAL: '0',
        CROWDSEC_LOOKBACK_PERIOD: '1h',
        CROWDSEC_ALERT_SYNC_CHUNK: '1h',
        CROWDSEC_RECONCILE_ACTIVE_INTERVAL: '1s',
      },
      fetchResolver: (url) => {
        if (!url.includes('/v1/alerts?')) return undefined;
        return Response.json(reported && url.includes('has_active_decision=true') ? [alert] : []);
      },
    });
    const activeQueryCount = () => fetchCalls.filter((call) => call.url.includes('has_active_decision=true')).length;

    try {
      expect(await listDecisionValues(controller)).toEqual(['203.0.113.91']);
      const bootstrapActiveQueries = activeQueryCount();
      expect(bootstrapActiveQueries).toBeGreaterThan(0);

      // Without the periodic check, the decision stays until the next startup
      // or manual full refresh reconciles it.
      reported = false;
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
      expect(activeQueryCount()).toBe(bootstrapActiveQueries);
      expect(database.getDecisionById('910')).not.toBeNull();
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('startup removes old active decisions whose alerts earlier versions already deleted', async () => {
    const dbPath = path.join(tempDir, 'test.db');
    const seeded = new CrowdsecDatabase({ cachePath: dbPath });
    try {
      const insert = (id: string, value: string, createdAt: number) => seeded.insertDecision({
        $id: id,
        $uuid: id,
        $alert_id: Number(id) * 10,
        $created_at: new Date(createdAt).toISOString(),
        $stop_at: new Date(Date.now() + DAY_MS).toISOString(),
        $value: value,
        $type: 'ban',
        $origin: 'cscli',
        $scenario: 'manual/web-ui',
      });
      // Older than the lookback and no longer reported by LAPI.
      insert('1', '203.0.113.1', Date.now() - 3 * DAY_MS);
      // Inside the lookback: left to the window reconciliation.
      insert('2', '203.0.113.2', Date.now() - 10 * 60 * 1_000);
    } finally {
      seeded.close();
    }

    const database = new CrowdsecDatabase({ cachePath: dbPath });
    const { controller } = createController({
      database,
      env: { CROWDSEC_LOOKBACK_PERIOD: '1h', CROWDSEC_ALERT_SYNC_CHUNK: '1h' },
      fetchResolver: (url) => url.includes('/v1/alerts?') ? Response.json([]) : undefined,
    });

    try {
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
      expect(database.getDecisionById('1')).toBeNull();
      expect(database.getDecisionById('2')).not.toBeNull();
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });
});
