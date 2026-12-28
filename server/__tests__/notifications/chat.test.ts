import { describe, expect, test, vi } from 'vitest';
import { createNotificationService } from '../../notifications';
import { createNotificationSecretStore } from '../../notifications/secret-store';
import { createAlert, createTestDatabase, insertAlert } from './harness';

const slackUrl = 'https://hooks.slack.com/services/TABC/BDEF/secret';

function setup() {
  const database = createTestDatabase();
  const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('ok'));
  const service = createNotificationService({
    database, fetchImpl, secretStore: createNotificationSecretStore('test key'),
    outboundGuard: { assertUrlAllowed: vi.fn(), assertHostAllowed: vi.fn(), fetch: fetchImpl, lookup: vi.fn() },
  });
  const create = (webhookUrl = slackUrl) => service.createChannel({
    name: 'Alerts', type: 'slack', enabled: true, config: { webhookUrl, dashboardUrl: 'https://ui.example/base/' },
  });
  return { database, service, fetchImpl, create };
}

describe('Slack destinations', () => {
  test('encrypts the full webhook and preserves it when editing a masked destination', async () => {
    const { database, service, fetchImpl, create } = setup();
    try {
      const channel = await create();
      expect(channel.config.webhookUrl).toBe('(stored)');
      expect(channel.configured_secrets).toEqual(['webhookUrl']);
      expect(database.getNotificationChannelById(channel.id)?.config_json).toMatch(/^enc:v1:/);
      expect(JSON.stringify(service.listSettings())).not.toContain(slackUrl);
      await service.updateChannel(channel.id, { ...channel, config: { ...channel.config, hiddenFields: ['value'] } });
      await service.testChannel(channel.id);
      expect(fetchImpl).toHaveBeenCalledWith(slackUrl, expect.objectContaining({ method: 'POST', redirect: 'error' }));
      const body = String(fetchImpl.mock.calls[0][1]?.body);
      expect(body).toContain('Test notification');
      expect(body).not.toContain('192.0.2.1');
      expect(body).not.toContain('https://ui.example');
      await expect(service.updateChannel(channel.id, { ...channel, config: { hiddenFields: ['sorce'] } })).rejects.toThrow('hiddenFields');
      for (const url of ['http://hooks.slack.com/services/T/B/x', slackUrl + '?foo=1', 'https://hooks.slack.com.example/services/T/B/x']) {
        await expect(create(url)).rejects.toThrow('webhook');
      }
    } finally {
      database.close();
    }
  });

  test('links the alert and IP to the correct instance, retries 429 and keeps user text out of mrkdwn', async () => {
    const { database, service, fetchImpl, create } = setup();
    try {
      const channel = await create();
      await service.createRule({ name: 'Alerts', type: 'new-alert-decision', enabled: true, severity: 'critical',
        channel_ids: [channel.id], config: { event_type: 'alert', window_minutes: 10 } });
      const now = new Date();
      insertAlert(database, createAlert(32, new Date(+now - 1000).toISOString(), { message: '<!channel>', instance_id: 'edge' }));
      fetchImpl.mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '0.001' } }));
      await service.evaluateRules(now);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const body = JSON.parse(String(fetchImpl.mock.calls[1][1]?.body));
      expect(body.mrkdwn).toBe(false);
      const links = body.blocks.at(-1).text.text;
      expect(links).toContain('https://ui.example/base/alerts?id=32&instance=edge');
      expect(links).toContain('ip-inspector?ip=1.2.3.4&instance=edge');
      expect(links).not.toContain('<!channel>');
      expect(body.blocks[1].fields).toContainEqual({ type: 'plain_text', text: 'Message\n<!channel>' });
    } finally {
      database.close();
    }
  });

  test('does not disclose secrets or retry test messages', async () => {
    const { database, service, fetchImpl, create } = setup();
    try {
      const channel = await create();
      fetchImpl.mockRejectedValueOnce(new Error(slackUrl))
        .mockResolvedValueOnce(new Response(slackUrl, { status: 429, headers: { 'Retry-After': '1' } }))
        .mockResolvedValueOnce(new Response(slackUrl, { status: 403 }));
      await expect(service.testChannel(channel.id)).rejects.toThrow(/^Could not reach Slack$/);
      await expect(service.testChannel(channel.id)).rejects.toThrow('limiting requests');
      await expect(service.testChannel(channel.id)).rejects.toThrow(/^Slack rejected the notification \(HTTP 403\). Check the webhook.$/);
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    } finally {
      database.close();
    }
  });
});
