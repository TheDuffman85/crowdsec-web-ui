import { describe, expect, test, vi } from 'vitest';
import path from 'path';
import { CrowdsecDatabase } from '../../database';
import type { MqttPublishConfig } from '../../notifications/mqtt-client';
import {
  createController,
  destroyTempDir,
  sampleAlert,
  sampleManualWebUiAlert,
  seedAlert,
  tempDir,
} from './harness';

describe('createApp notification rules', () => {
  test('sends a rule test through the API and reports a sample without storing a notification', async () => {
    const { controller, database } = createController({
      env: { CROWDSEC_REFRESH_INTERVAL: '0' },
      notificationFetchResolver: (url) => url.includes('ntfy.sh') ? Response.json({ id: 'sent' }) : undefined,
    });
    try {
      const channelResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/notification-channels', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Ops ntfy', type: 'ntfy', enabled: true, config: { topic: 'rule-tests' } }),
      }));
      expect(channelResponse.status).toBe(201);
      const channel = await channelResponse.json() as { id: string };
      const ruleResponse = await controller.fetch(new Request('http://localhost/crowdsec/api/notification-rules', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Admin bans', type: 'ip-ban', enabled: false, severity: 'warning', channel_ids: [channel.id], config: { window_minutes: 60 } }),
      }));
      expect(ruleResponse.status).toBe(201);
      const rule = await ruleResponse.json() as { id: string };

      const response = await controller.fetch(new Request(`http://localhost/crowdsec/api/notification-rules/${rule.id}/test`, { method: 'POST' }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        source: 'sample', title: '[TEST] Admin bans: IP banned',
        deliveries: [expect.objectContaining({ status: 'delivered', channel_id: channel.id })],
      });
      expect(database.countNotifications()).toBe(0);
      expect(database.listNotificationIncidentsByRule(rule.id)).toEqual([]);
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('fires application update rules when a newer version is available', async () => {
    const { controller, database } = createController({
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
        CROWDSEC_LOOKBACK_PERIOD: '168h',
      },
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          return Response.json([]);
        }
        return undefined;
      },
      notificationFetchResolver: (url) => {
        if (url.includes('ntfy.sh')) {
          return Response.json({ id: 'msg' });
        }
        return undefined;
      },
    });

    const createChannel = await controller.fetch(
      new Request('http://localhost/crowdsec/api/notification-channels', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Update ntfy',
          type: 'ntfy',
          enabled: true,
          config: { topic: 'crowdsec-updates' },
        }),
      }),
    );
    expect(createChannel.status).toBe(201);
    const channelPayload = await createChannel.json() as { id: string };

    const createRule = await controller.fetch(
      new Request('http://localhost/crowdsec/api/notification-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'App updates',
          type: 'application-update',
          enabled: true,
          severity: 'info',
          channel_ids: [channelPayload.id],
          config: {},
        }),
      }),
    );
    expect(createRule.status).toBe(201);

    const alerts = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
    expect(alerts.status).toBe(200);

    const notifications = await controller.fetch(new Request('http://localhost/crowdsec/api/notifications'));
    expect(notifications.status).toBe(200);
    expect((await notifications.json()) as {
      data: Array<{ rule_type: string; title: string; metadata: { remote_version?: string | null } }>;
    }).toEqual(expect.objectContaining({
      data: [
        expect.objectContaining({
          rule_type: 'application-update',
          title: 'App updates: application update available',
          metadata: expect.objectContaining({ remote_version: '2.0.0' }),
        }),
      ],
    }));

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('creates and evaluates CrowdSec update rules through the API', async () => {
    const { controller, database } = createController({
      env: { CROWDSEC_REFRESH_INTERVAL: '0', CROWDSEC_LOOKBACK_PERIOD: '168h' },
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) return Response.json({ code: 200, token: 'token' });
        if (url.includes('/v1/alerts?')) return Response.json([]);
        return undefined;
      },
      crowdsecUpdateChecker: async () => [{
        instanceId: 'edge',
        instanceName: 'Edge',
        endpointId: 'metrics',
        endpointName: 'Metrics',
        currentVersion: 'v1.7.8',
        remoteVersion: 'v1.8.0',
        releaseUrl: 'https://github.com/crowdsecurity/crowdsec/releases/tag/v1.8.0',
        updateAvailable: true,
      }],
    });

    try {
      const response = await controller.fetch(new Request('http://localhost/crowdsec/api/notification-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'CrowdSec updates',
          type: 'crowdsec-update',
          enabled: true,
          severity: 'info',
          channel_ids: [],
          config: {},
        }),
      }));
      expect(response.status).toBe(201);
      expect(await response.json()).toMatchObject({ type: 'crowdsec-update', config: {} });

      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
      const notifications = await controller.fetch(new Request('http://localhost/crowdsec/api/notifications'));
      expect(await notifications.json()).toMatchObject({
        data: [expect.objectContaining({
          rule_type: 'crowdsec-update',
          metadata: expect.objectContaining({ endpoint_id: 'metrics', remote_version: 'v1.8.0' }),
        })],
      });
    } finally {
      controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('creates and evaluates lapi availability rules through the API', async () => {
    const { controller, database, lapiClient } = createController({
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
        CROWDSEC_LOOKBACK_PERIOD: '168h',
      },
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          return Response.json([]);
        }
        return undefined;
      },
    });

    const initialAlerts = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
    expect(initialAlerts.status).toBe(200);

    const createRule = await controller.fetch(
      new Request('http://localhost/crowdsec/api/notification-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'LAPI health',
          type: 'lapi-availability',
          enabled: true,
          severity: 'critical',
          channel_ids: [],
          config: {
            outage_threshold_seconds: 60,
            notify_on_recovery: true,
          },
        }),
      }),
    );
    expect(createRule.status).toBe(201);

    const offlineSince = new Date(Date.now() - 90_000).toISOString();
    lapiClient.updateStatus(false, { message: 'LAPI offline' });
    (lapiClient as unknown as { lapiStatus: { offline_since: string | null } }).lapiStatus.offline_since = offlineSince;
    lapiClient.fetchAlerts = async () => {
      throw new Error('LAPI offline');
    };

    const alertsDuringOutage = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
    expect(alertsDuringOutage.status).toBe(200);

    const notifications = await controller.fetch(new Request('http://localhost/crowdsec/api/notifications'));
    expect(notifications.status).toBe(200);
    expect((await notifications.json()) as {
      data: Array<{ rule_type: string; title: string; severity: string; metadata: { offline_since?: string; last_error?: string } }>;
    }).toEqual(expect.objectContaining({
      data: [
        expect.objectContaining({
          rule_type: 'lapi-availability',
          title: 'LAPI health: LAPI unavailable',
          severity: 'critical',
          metadata: expect.objectContaining({
            offline_since: offlineSince,
            last_error: 'LAPI offline',
          }),
        }),
      ],
    }));

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });

  test('continues an outage that a version without instance keys recorded for the same instance', async () => {
    const dbPath = path.join(tempDir, 'upgrade.db');
    const start = (database: CrowdsecDatabase) => createController({
      database,
      env: { CROWDSEC_REFRESH_INTERVAL: '0', CROWDSEC_LOOKBACK_PERIOD: '168h' },
    });
    const goOffline = (lapiClient: ReturnType<typeof start>['lapiClient'], offlineSince: string) => {
      lapiClient.updateStatus(false, { message: 'LAPI offline' });
      (lapiClient as unknown as { lapiStatus: { offline_since: string | null } }).lapiStatus.offline_since = offlineSince;
      lapiClient.fetchAlerts = async () => {
        throw new Error('LAPI offline');
      };
    };
    const evaluate = async (controller: ReturnType<typeof start>['controller']) => {
      expect((await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
      return (await (await controller.fetch(new Request('http://localhost/crowdsec/api/notifications'))).json() as {
        data: Array<{ title: string }>;
      }).data.map((notification) => notification.title);
    };
    const offlineSince = new Date(Date.now() - 90_000).toISOString();

    // The earlier run reports the outage; its incident is then given the key that versions without
    // instance keys used.
    let database = new CrowdsecDatabase({ cachePath: dbPath });
    let app = start(database);
    expect((await app.controller.fetch(new Request('http://localhost/crowdsec/api/alerts'))).status).toBe(200);
    const createRule = await app.controller.fetch(new Request('http://localhost/crowdsec/api/notification-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'LAPI health',
        type: 'lapi-availability',
        enabled: true,
        severity: 'critical',
        channel_ids: [],
        config: { outage_threshold_seconds: 60, notify_on_recovery: true },
      }),
    }));
    expect(createRule.status).toBe(201);
    goOffline(app.lapiClient, offlineSince);
    expect(await evaluate(app.controller)).toEqual(['LAPI health: LAPI unavailable']);
    database.db.prepare(`UPDATE notification_incidents SET incident_key = 'lapi-availability:offline'`).run();
    app.controller.stopBackgroundTasks();
    database.close();

    try {
      database = new CrowdsecDatabase({ cachePath: dbPath });
      app = start(database);
      // The restarted client dates the outage from its own first failed check, within the threshold.
      app.lapiClient.fetchAlerts = async () => {
        throw new Error('LAPI offline');
      };

      // Still offline: the outage goes on without a second notification.
      expect(await evaluate(app.controller)).toEqual(['LAPI health: LAPI unavailable']);

      expect(app.lapiClient.getStatus()).toEqual(expect.objectContaining({ isConnected: false }));
      expect(app.lapiClient.getStatus().offline_since! > offlineSince).toBe(true);

      // Back online: its recovery is reported.
      app.lapiClient.updateStatus(true, null);
      app.lapiClient.fetchAlerts = async () => [];
      expect(await evaluate(app.controller)).toEqual(['LAPI health: LAPI recovered', 'LAPI health: LAPI unavailable']);
    } finally {
      app.controller.stopBackgroundTasks();
      database.close();
      destroyTempDir();
    }
  });

  test('marks the dashboard offline after failed refreshes and then creates lapi availability notifications', async () => {
    let failAlerts = false;
    const { controller, database, lapiClient } = createController({
      env: {
        CROWDSEC_REFRESH_INTERVAL: '0',
        CROWDSEC_LOOKBACK_PERIOD: '168h',
      },
      fetchResolver: (url) => {
        if (url.endsWith('/v1/watchers/login')) {
          return Response.json({ code: 200, token: 'token' });
        }
        if (url.includes('/v1/alerts?')) {
          if (failAlerts) {
            throw new Error('fetch failed');
          }
          return Response.json([]);
        }
        return undefined;
      },
    });

    const bootstrapAlerts = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
    expect(bootstrapAlerts.status).toBe(200);

    const createRule = await controller.fetch(
      new Request('http://localhost/crowdsec/api/notification-rules', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'LAPI health',
          type: 'lapi-availability',
          enabled: true,
          severity: 'critical',
          channel_ids: [],
          config: {
            outage_threshold_seconds: 1,
            notify_on_recovery: true,
          },
        }),
      }),
    );
    expect(createRule.status).toBe(201);

    failAlerts = true;
    const failedRefresh = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
    expect(failedRefresh.status).toBe(200);

    const configAfterFailure = await controller.fetch(new Request('http://localhost/crowdsec/api/config'));
    expect(configAfterFailure.status).toBe(200);
    expect((await configAfterFailure.json()) as { lapi_status: { isConnected: boolean; offline_since: string | null; lastError: string | null } }).toEqual(
      expect.objectContaining({
        lapi_status: expect.objectContaining({
          isConnected: false,
          offline_since: expect.any(String),
          lastError: 'fetch failed',
        }),
      }),
    );

    const offlineSince = new Date(Date.now() - 2_000).toISOString();
    (lapiClient as unknown as { lapiStatus: { offline_since: string | null } }).lapiStatus.offline_since = offlineSince;

    const secondFailedRefresh = await controller.fetch(new Request('http://localhost/crowdsec/api/alerts'));
    expect(secondFailedRefresh.status).toBe(200);

    const notifications = await controller.fetch(new Request('http://localhost/crowdsec/api/notifications'));
    expect(notifications.status).toBe(200);
    expect((await notifications.json()) as {
      data: Array<{ rule_type: string; title: string; severity: string; metadata: { offline_since?: string; last_error?: string } }>;
    }).toEqual(expect.objectContaining({
      data: [
        expect.objectContaining({
          rule_type: 'lapi-availability',
          title: 'LAPI health: LAPI unavailable',
          severity: 'critical',
          metadata: expect.objectContaining({
            offline_since: offlineSince,
            last_error: 'fetch failed',
          }),
        }),
      ],
    }));

    controller.stopBackgroundTasks();
    database.close();
    destroyTempDir();
  });
});
