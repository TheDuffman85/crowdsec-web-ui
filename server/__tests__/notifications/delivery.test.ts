import { describe, expect, test, vi } from 'vitest';
import type { LapiStatus } from '../../../shared/contracts';
import { createAlert, createDecision, createService, insertAlert, insertDecision } from './harness';

describe('notification delivery', () => {
  test('lists notifications with pagination metadata and supports bulk notification mutations', async () => {
    const { database, service } = createService();

    database.insertNotification({
      $id: 'notif-1',
      $created_at: '2026-03-28T12:00:00.000Z',
      $updated_at: '2026-03-28T12:00:00.000Z',
      $rule_id: 'rule-1',
      $rule_name: 'Threshold',
      $rule_type: 'alert-threshold',
      $severity: 'warning',
      $title: 'Threshold breached',
      $message: 'Alert volume is elevated',
      $read_at: null,
      $metadata_json: JSON.stringify({}),
      $deliveries_json: JSON.stringify([]),
      $dedupe_key: 'notif-1',
    });
    database.insertNotification({
      $id: 'notif-2',
      $created_at: '2026-03-28T12:05:00.000Z',
      $updated_at: '2026-03-28T12:05:00.000Z',
      $rule_id: 'rule-1',
      $rule_name: 'Threshold',
      $rule_type: 'alert-threshold',
      $severity: 'info',
      $title: 'Read notification',
      $message: 'Already handled',
      $read_at: '2026-03-28T12:06:00.000Z',
      $metadata_json: JSON.stringify({}),
      $deliveries_json: JSON.stringify([]),
      $dedupe_key: 'notif-2',
    });

    expect(service.listNotifications(1, 1)).toEqual(expect.objectContaining({
      data: [expect.objectContaining({ id: 'notif-2' })],
      pagination: expect.objectContaining({ page: 1, page_size: 1, total: 2, total_pages: 2 }),
      selectable_ids: ['notif-2', 'notif-1'],
      unread_count: 1,
    }));

    expect(await service.markNotificationsRead(['notif-1', 'notif-2'])).toBe(1);
    expect(await service.deleteNotification('notif-2')).toBe(true);
    expect(await service.deleteReadNotifications()).toBe(1);
    expect(service.listNotifications().data).toEqual([]);

    database.close();
  });

  test('test webhooks render synthetic non-null rule fields', async () => {
    const sentBodies: string[] = [];
    const { database, service } = createService({
      fetchImpl: async (_input, init) => {
        sentBodies.push(String(init?.body || ''));
        return Response.json({ ok: true });
      },
    });

    const channel = await service.createChannel({
      name: 'Fluxer webhook',
      type: 'webhook',
      enabled: true,
      config: {
        url: 'https://example.com/webhook',
        method: 'POST',
        body: {
          mode: 'json',
          template: '{"rule":{{event.rule_nameJson}},"rule_type":{{event.rule_typeJson}}}',
        },
        retryAttempts: 0,
      },
    });

    const result = await service.testChannel(channel.id);

    expect(result).toMatchObject({
      success: true,
      title: 'CrowdSec notification test',
      delivery: expect.objectContaining({ status: 'delivered', channel_id: channel.id }),
    });
    expect(result.message).toContain('Test sent from CrowdSec Web UI at');
    expect(sentBodies).toHaveLength(1);
    expect(JSON.parse(sentBodies[0] || '{}')).toEqual({
      rule: 'Test notification',
      rule_type: 'test',
    });

    database.close();
  });

  test('rule tests send one current match or a marked sample without creating incidents', async () => {
    const sentBodies: string[] = [];
    const { database, service } = createService({
      fetchImpl: async (_input, init) => {
        sentBodies.push(String(init?.body || ''));
        return Response.json({ ok: true });
      },
    });
    const channel = await service.createChannel({
      name: 'Ops webhook', type: 'webhook', enabled: true,
      config: {
        url: 'https://example.com/webhook', method: 'POST',
        body: { mode: 'json', template: '{"title":{{event.titleJson}},"rule":{{event.rule_nameJson}}}' },
        retryAttempts: 0,
      },
    });
    const rule = await service.createRule({
      name: 'Admin panel', type: 'alert-threshold', enabled: false, severity: 'warning',
      channel_ids: [channel.id],
      config: { window_minutes: 60, alert_threshold: 1, filters: { scenario: 'ssh' } },
    });

    const sample = await service.testRule(rule.id);
    expect(sample).toMatchObject({
      source: 'sample',
      title: '[TEST] Admin panel: threshold exceeded',
      deliveries: [expect.objectContaining({ status: 'delivered' })],
    });
    expect(sample.message).toContain('crossing the threshold of 1');

    insertAlert(database, createAlert(1, new Date(Date.now() - 60_000).toISOString()));
    const current = await service.testRule(rule.id);
    expect(current).toMatchObject({
      source: 'current',
      title: '[TEST] Admin panel: threshold exceeded',
      deliveries: [expect.objectContaining({ status: 'delivered' })],
    });
    expect(current.message).toContain('1 alerts matched');
    expect(sentBodies).toHaveLength(2);
    expect(JSON.parse(sentBodies[1] || '{}')).toMatchObject({ rule: 'Admin panel', title: current.title });
    expect(service.listNotifications().data).toEqual([]);
    expect(database.listNotificationIncidentsByRule(rule.id)).toEqual([]);
    database.close();
  });

  test('rule tests reject missing rules and rules without enabled destinations', async () => {
    const { database, service } = createService();
    await expect(service.testRule('missing')).rejects.toThrow('Notification rule not found');
    const rule = await service.createRule({
      name: 'No destinations', type: 'ip-ban', enabled: true, severity: 'info',
      channel_ids: [], config: { window_minutes: 60 },
    });
    await expect(service.testRule(rule.id)).rejects.toThrow('no enabled outbound destinations');
    database.close();
  });

  test('failed webhook deliveries store response snippets and log debug payloads when enabled', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { database, service } = createService({
      debugPayloads: true,
      fetchImpl: async () => new Response('{"error":"Rule must not be null"}', { status: 400 }),
    });

    try {
      const channel = await service.createChannel({
        name: 'Fluxer webhook',
        type: 'webhook',
        enabled: true,
        config: {
          url: 'https://example.com/webhook',
          method: 'POST',
          body: {
            mode: 'json',
            template: '{"title":{{event.titleJson}},"rule":{{event.rule_nameJson}}}',
          },
          retryAttempts: 0,
        },
      });

      await service.createRule({
        name: 'Threshold',
        type: 'alert-threshold',
        enabled: true,
        severity: 'warning',
        channel_ids: [channel.id],
        config: {
          window_minutes: 60,
          alert_threshold: 1,
          filters: {},
        },
      });
      insertAlert(database, createAlert(1, '2026-03-28T11:55:00.000Z'));

      await service.evaluateRules(new Date('2026-03-28T12:00:00.000Z'));

      const notification = service.listNotifications().data[0];
      expect(notification?.deliveries[0]).toEqual(expect.objectContaining({
        status: 'failed',
        error: 'Webhook request failed with status 400: {"error":"Rule must not be null"}',
      }));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Notification delivery failed for rule "Threshold" (alert-threshold) to "Fluxer webhook" (webhook)'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('status=400'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('response="{\"error\":\"Rule must not be null\"}"'));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('request_body="{\"title\":\"Threshold: threshold exceeded\",\"rule\":\"Threshold\"}"'));
    } finally {
      warn.mockRestore();
      database.close();
    }
  });

  describe('mark read on delivery', () => {
    const now = new Date('2026-03-28T12:00:00.000Z');

    async function evaluateWith(options: { markRead?: boolean; channels: Array<{ ok: boolean; enabled?: boolean }> }) {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { database, service } = createService({
        fetchImpl: async (input) => new Response('{}', { status: String(input).includes('/ok') ? 200 : 400 }),
      });
      try {
        const channelIds: string[] = [];
        for (const [index, { ok, enabled }] of options.channels.entries()) {
          const channel = await service.createChannel({
            name: `Webhook ${index}`, type: 'webhook', enabled: enabled !== false,
            config: {
              url: `https://example.com/${ok ? 'ok' : 'fail'}`, method: 'POST',
              body: { mode: 'json', template: '{"title":{{event.titleJson}}}' },
              retryAttempts: 0,
            },
          });
          channelIds.push(channel.id);
        }
        await service.createRule({
          name: 'Threshold', type: 'alert-threshold', enabled: true, severity: 'warning',
          channel_ids: channelIds, mark_read_on_delivery: options.markRead,
          config: { window_minutes: 60, alert_threshold: 1 },
        });
        insertAlert(database, createAlert(1, '2026-03-28T11:55:00.000Z'));
        await service.evaluateRules(now);
        const { data, unread_count } = service.listNotifications();
        expect(data).toHaveLength(1);
        return { readAt: data[0]?.read_at, unread: unread_count, statuses: data[0]?.deliveries.map((item) => item.status).sort() };
      } finally {
        warn.mockRestore();
        database.close();
      }
    }

    test('saves the notification as read when every enabled destination accepted it', async () => {
      expect(await evaluateWith({ markRead: true, channels: [{ ok: true }, { ok: true }, { ok: false, enabled: false }] }))
        .toEqual({ readAt: now.toISOString(), unread: 0, statuses: ['delivered', 'delivered'] });
    });

    test.each([
      ['the option is not set', { channels: [{ ok: true }] }, ['delivered']],
      ['the delivery fails', { markRead: true, channels: [{ ok: false }] }, ['failed']],
      ['one of several deliveries fails', { markRead: true, channels: [{ ok: true }, { ok: false }] }, ['delivered', 'failed']],
      ['the destination is disabled', { markRead: true, channels: [{ ok: true, enabled: false }] }, []],
      ['the rule has no destination', { markRead: true, channels: [] }, []],
    ])('keeps the notification unread when %s', async (_name, options, statuses) => {
      expect(await evaluateWith(options)).toEqual({ readAt: null, unread: 1, statuses });
    });

    test('keeps the saved option when an update omits it and does not resend after a change', async () => {
      const fetchImpl = vi.fn(async () => Response.json({ ok: true }));
      const { database, service } = createService({ fetchImpl });
      const channel = await service.createChannel({
        name: 'Webhook', type: 'webhook', enabled: true,
        config: { url: 'https://example.com/ok', method: 'POST', body: { mode: 'json', template: '{}' }, retryAttempts: 0 },
      });
      const input = {
        name: 'Threshold', type: 'alert-threshold' as const, enabled: true, severity: 'warning' as const,
        channel_ids: [channel.id], config: { window_minutes: 60, alert_threshold: 1 },
      };
      const rule = await service.createRule(input);
      expect(rule.mark_read_on_delivery).toBe(false);
      insertAlert(database, createAlert(1, '2026-03-28T11:55:00.000Z'));
      await service.evaluateRules(now);

      await service.updateRule(rule.id, { ...input, mark_read_on_delivery: true });
      expect((await service.updateRule(rule.id, input)).mark_read_on_delivery).toBe(true);
      expect(service.listSettings().rules[0]?.mark_read_on_delivery).toBe(true);
      await service.evaluateRules(new Date('2026-03-28T12:01:00.000Z'));

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(service.listNotifications()).toMatchObject({ unread_count: 1, data: [{ read_at: null }] });
      expect((await service.updateRule(rule.id, { ...input, mark_read_on_delivery: false })).mark_read_on_delivery).toBe(false);
      database.close();
    });
  });

  describe('an integration that is turned off', () => {
    const now = new Date('2026-03-28T12:00:00.000Z');
    const REASON = 'MQTT is turned off';

    async function setUp(options: { isOff: boolean; publishMqtt?: () => Promise<void>; onWebhook?: () => void }) {
      const state = { isOff: options.isOff };
      const publishMqtt = vi.fn(async () => { await options.publishMqtt?.(); });
      const { database, service } = createService({
        publishMqtt,
        fetchImpl: async () => {
          options.onWebhook?.();
          return Response.json({ ok: true });
        },
        describeTurnedOff: (type) => (type === 'mqtt' && state.isOff ? REASON : null),
      });
      const mqtt = await service.createChannel({ name: 'MQTT', type: 'mqtt', enabled: true, config: { topic: 'alerts' } });
      const webhook = await service.createChannel({
        name: 'Webhook', type: 'webhook', enabled: true,
        config: { url: 'https://example.com/ok', method: 'POST', body: { mode: 'json', template: '{}' }, retryAttempts: 0 },
      });
      const rule = await service.createRule({
        name: 'Threshold', type: 'alert-threshold', enabled: true, severity: 'warning', channel_ids: [mqtt.id, webhook.id],
        mark_read_on_delivery: true, config: { window_minutes: 60, alert_threshold: 1 },
      });
      insertAlert(database, createAlert(1, '2026-03-28T11:55:00.000Z'));
      return { database, service, state, publishMqtt, mqtt, rule };
    }

    test('is left out like a disabled destination, and tests say why', async () => {
      const { database, service, state, publishMqtt, mqtt, rule } = await setUp({ isOff: true });
      expect(service.listSettings().turned_off_types).toEqual(['mqtt']);
      await service.evaluateRules(now);
      expect(service.listNotifications().data).toEqual([
        expect.objectContaining({ read_at: now.toISOString(), deliveries: [expect.objectContaining({ channel_type: 'webhook', status: 'delivered' })] }),
      ]);
      await expect(service.testChannel(mqtt.id)).rejects.toThrow(REASON);
      const { deliveries } = await service.testRule(rule.id);
      expect(deliveries).toHaveLength(2);
      // Destinations created in the same millisecond have no fixed order.
      expect(deliveries).toEqual(expect.arrayContaining([
        expect.objectContaining({ channel_id: mqtt.id, status: 'skipped', error: REASON }),
        expect.objectContaining({ channel_type: 'webhook', status: 'delivered' }),
      ]));
      expect(publishMqtt).not.toHaveBeenCalled();

      state.isOff = false;
      expect(service.listSettings().turned_off_types).toEqual([]);
      await service.testChannel(mqtt.id);
      expect(publishMqtt).toHaveBeenCalledOnce();
      database.close();
    });

    test('gets nothing from the time it was off, although it is turned on while something else is sent', async () => {
      const setup = await setUp({ isOff: true, onWebhook: () => { setup.state.isOff = false; } });
      const { database, service, publishMqtt, mqtt } = setup;
      // Destinations are ordered by when they were created, the newest first.
      database.db.prepare("UPDATE notification_channels SET created_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(mqtt.id);
      await service.evaluateRules(now);
      expect(setup.state.isOff).toBe(false);
      expect(publishMqtt).not.toHaveBeenCalled();
      expect(service.listNotifications().data[0]?.deliveries.map(({ channel_type: type }) => type)).toEqual(['webhook']);
      database.close();
    });

    test('does not count as failed when it is turned off while something is sent', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { database, service, state, publishMqtt } = await setUp({ isOff: false, publishMqtt: async () => {
        state.isOff = true;
        throw new Error('client disconnecting');
      } });
      await service.evaluateRules(now);
      expect(publishMqtt).toHaveBeenCalledOnce();
      expect(service.listNotifications().data[0]?.deliveries.map(({ status }) => status)).toEqual(['delivered']);
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
      database.close();
    });
  });
});
