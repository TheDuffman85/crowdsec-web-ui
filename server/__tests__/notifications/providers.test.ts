import net from 'node:net';
import { describe, expect, test, vi } from 'vitest';
import type { NotificationChannel } from '../../../shared/contracts';
import { getNotificationProvider, STORED_SECRET_SENTINEL, type NotificationProviderPayload } from '../../notifications/providers';
import type { MqttMessage } from '../../mqtt/client';

const basePayload: NotificationProviderPayload = {
  title: 'Alert threshold exceeded',
  message: '25 alerts matched in the last hour.',
  severity: 'warning',
  metadata: { matched_alerts: 25 },
  sent_at: '2026-03-28T12:00:00.000Z',
  channel_id: 'channel-1',
  channel_name: 'Ops',
  channel_type: 'mqtt',
  rule_id: 'rule-1',
  rule_name: 'Alert threshold',
  rule_type: 'alert-threshold',
  app_name: 'CrowdSec Web UI',
};

function createChannel(type: NotificationChannel['type'], config: NotificationChannel['config']): NotificationChannel {
  return {
    id: 'channel-1',
    name: 'Primary',
    type,
    enabled: true,
    config,
    configured_secrets: [],
    created_at: '2026-03-28T12:00:00.000Z',
    updated_at: '2026-03-28T12:00:00.000Z',
  };
}

describe('notification providers', () => {
  test('email provider auto-upgrades legacy config and masks stored secrets', () => {
    const provider = getNotificationProvider('email');
    const normalized = provider.normalizeConfig({
      host: 'smtp.example.com',
      port: 465,
      secure: true,
      username: 'ops',
      password: 'secret',
      from: 'ops@example.com',
      to: 'team@example.com',
      subject_prefix: '[Legacy]',
    });

    expect(normalized).toEqual(expect.objectContaining({
      smtpHost: 'smtp.example.com',
      smtpPort: 465,
      smtpTlsMode: 'tls',
      smtpUser: 'ops',
      smtpPassword: 'secret',
      smtpFrom: 'ops@example.com',
      emailTo: 'team@example.com',
      subjectPrefix: '[Legacy]',
    }));
    expect(provider.maskConfig(normalized)).toEqual(expect.objectContaining({
      smtpPassword: STORED_SECRET_SENTINEL,
    }));
  });

  test('email provider announces the configured hostname in EHLO', async () => {
    const greetings: string[] = [];
    const server = net.createServer((socket) => {
      socket.write('220 Ready\r\n');
      socket.on('data', (data) => {
        greetings.push(data.toString().trim());
        socket.end('421 Closing\r\n');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const provider = getNotificationProvider('email');
      const config = provider.normalizeConfig({
        smtpHost: '127.0.0.1',
        smtpPort: (server.address() as net.AddressInfo).port,
        smtpTlsMode: 'plain',
        smtpFrom: 'ops@example.com',
        emailTo: 'team@example.com',
      });
      await expect(provider.send(createChannel('email', config), { ...basePayload, channel_type: 'email' }, {
        fetchImpl: fetch,
        assertHostAllowed: async () => {},
        assertUrlAllowed: async () => {},
        hostname: 'crowdsec.example.com',
      })).rejects.toThrow();
      expect(greetings).toEqual(['EHLO crowdsec.example.com']);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('webhook provider migrates authorization_header into advanced config and preserves masked secrets', () => {
    const provider = getNotificationProvider('webhook');
    const normalized = provider.normalizeConfig({
      url: 'https://example.com/webhook',
      method: 'POST',
      authorization_header: 'Bearer old-token',
    });

    expect(normalized).toEqual(expect.objectContaining({
      url: 'https://example.com/webhook',
      method: 'POST',
      headers: [expect.objectContaining({ name: 'Authorization', value: 'Bearer old-token', sensitive: true })],
    }));

    const merged = provider.normalizeConfig({
      url: 'https://example.com/webhook',
      method: 'PATCH',
      headers: [{ name: 'Authorization', value: STORED_SECRET_SENTINEL, sensitive: true }],
    }, normalized);

    expect(merged).toEqual(expect.objectContaining({
      method: 'PATCH',
      headers: [expect.objectContaining({ name: 'Authorization', value: 'Bearer old-token', sensitive: true })],
    }));

    const masked = provider.maskConfig(merged);
    expect(masked).toEqual(expect.objectContaining({
      headers: [expect.objectContaining({ name: 'Authorization', value: STORED_SECRET_SENTINEL, sensitive: true })],
    }));
  });

  test('webhook provider includes truncated response body snippets on failed responses', async () => {
    const provider = getNotificationProvider('webhook');
    const config = provider.normalizeConfig({
      url: 'https://example.com/webhook',
      method: 'POST',
      body: {
        mode: 'json',
        template: '{"rule":{{event.rule_nameJson}}}',
      },
      retryAttempts: 0,
    });

    await expect(provider.send(createChannel('webhook', config), {
      ...basePayload,
      channel_type: 'webhook',
    }, {
      fetchImpl: async () => new Response('{"error":"rule field must be a string"}', { status: 400 }),
      assertHostAllowed: async () => {},
      assertUrlAllowed: async () => {},
    })).rejects.toThrow('Webhook request failed with status 400: {"error":"rule field must be a string"}');
  });

  test('webhook provider redacts sensitive form fields from failure debug snippets', async () => {
    const provider = getNotificationProvider('webhook');
    const config = provider.normalizeConfig({
      url: 'https://example.com/webhook',
      method: 'POST',
      body: {
        mode: 'form',
        fields: [
          { name: 'token', value: 'secret-token', sensitive: true },
          { name: 'title', value: '{{event.title}}', sensitive: false },
        ],
      },
      retryAttempts: 0,
    });

    try {
      await provider.send(createChannel('webhook', config), {
        ...basePayload,
        channel_type: 'webhook',
      }, {
        fetchImpl: async () => new Response('bad request', { status: 400 }),
        assertHostAllowed: async () => {},
        assertUrlAllowed: async () => {},
      });
      throw new Error('Expected webhook send to fail');
    } catch (error) {
      expect(error).toEqual(expect.objectContaining({
        requestBodySnippet: expect.stringContaining('token=%28redacted%29'),
      }));
      expect((error as { requestBodySnippet?: string }).requestBodySnippet).toContain('title=Alert+threshold+exceeded');
      expect((error as { requestBodySnippet?: string }).requestBodySnippet).not.toContain('secret-token');
    }
  });

  test('ntfy provider encodes non-ASCII headers for localized notifications', async () => {
    const provider = getNotificationProvider('ntfy');
    const config = provider.normalizeConfig({
      ntfyUrl: 'https://ntfy.sh',
      ntfyTopic: 'crowdsec_alerts',
      tags: '警告',
    });
    const requests: Array<{ url: string; init?: RequestInit }> = [];

    await provider.send(createChannel('ntfy', config), {
      ...basePayload,
      title: '阈值已超过',
      message: '过去 60 分钟内匹配到 25 条告警。',
      channel_type: 'ntfy',
    }, {
      fetchImpl: async (input, init) => {
        requests.push({ url: String(input), init });
        return Response.json({ id: 'message' });
      },
      assertHostAllowed: async () => {},
      assertUrlAllowed: async () => {},
    });

    expect(requests[0]?.url).toBe('https://ntfy.sh/crowdsec_alerts');
    expect(requests[0]?.init?.headers).toEqual(expect.objectContaining({
      Title: `=?UTF-8?B?${Buffer.from('CrowdSec: 阈值已超过', 'utf8').toString('base64')}?=`,
      Tags: `=?UTF-8?B?${Buffer.from('警告', 'utf8').toString('base64')}?=`,
    }));
    expect(requests[0]?.init?.body).toBe('过去 60 分钟内匹配到 25 条告警。');
  });

  describe('Apprise provider', () => {
    function sendApprise(config: NotificationChannel['config'], response: Response, severity: NotificationProviderPayload['severity'] = 'warning') {
      const provider = getNotificationProvider('apprise');
      const requests: Array<{ url: string; init?: RequestInit }> = [];
      const send = provider.send(createChannel('apprise', provider.normalizeConfig(config)), {
        ...basePayload,
        severity,
        channel_type: 'apprise',
      }, {
        fetchImpl: async (input, init) => {
          requests.push({ url: String(input), init });
          return response;
        },
        assertHostAllowed: async () => {},
        assertUrlAllowed: async () => {},
      });
      return { send, requests };
    }

    test('posts to the configuration key with tags, basic auth, and severity-mapped type', async () => {
      const { send, requests } = sendApprise({
        appriseUrl: 'http://apprise:8000/',
        appriseKey: 'crowdsec',
        appriseTags: 'matrix',
        appriseUsername: 'ops',
        apprisePassword: 'secret',
      }, Response.json({}), 'critical');
      await send;

      expect(requests[0]?.url).toBe('http://apprise:8000/notify/crowdsec');
      expect(requests[0]?.init?.headers).toEqual(expect.objectContaining({
        Authorization: `Basic ${Buffer.from('ops:secret').toString('base64')}`,
      }));
      expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
        title: 'CrowdSec: Alert threshold exceeded',
        body: '25 alerts matched in the last hour.',
        type: 'failure',
        format: 'text',
        tag: 'matrix',
      });
    });

    test('sends notification URLs in stateless mode and honors the type override', async () => {
      const { send, requests } = sendApprise({
        appriseUrl: 'https://apprise.example.com/api',
        appriseMode: 'urls',
        appriseUrls: 'matrixs://token@matrix.example.com/#alerts',
        appriseTypeOverride: 'info',
        titlePrefix: '',
      }, Response.json({}));
      await send;

      expect(requests[0]?.url).toBe('https://apprise.example.com/api/notify');
      expect(JSON.parse(String(requests[0]?.init?.body))).toEqual({
        title: 'Alert threshold exceeded',
        body: '25 alerts matched in the last hour.',
        type: 'info',
        format: 'text',
        urls: 'matrixs://token@matrix.example.com/#alerts',
      });
    });

    test('reports failed deliveries with the Apprise response', async () => {
      const { send } = sendApprise(
        { appriseUrl: 'http://apprise:8000', appriseKey: 'crowdsec' },
        new Response('{"error":"One or more notification could not be sent."}', { status: 424 }),
      );
      await expect(send).rejects.toThrow('Apprise request failed with status 424: {"error":"One or more notification could not be sent."}');
    });

    test('treats an empty Apprise result as a failure', async () => {
      const { send } = sendApprise(
        { appriseUrl: 'http://apprise:8000', appriseKey: 'missing' },
        new Response(null, { status: 204 }),
      );
      await expect(send).rejects.toThrow('Apprise API found no notification URLs to send to');
    });

    test('validates mode-specific settings and keeps masked secrets', () => {
      const provider = getNotificationProvider('apprise');
      expect(provider.validateConfig({ appriseUrl: 'http://apprise:8000' })).toBe('Apprise configuration key is required');
      expect(provider.validateConfig({ appriseUrl: 'http://apprise:8000', appriseKey: 'bad key' }))
        .toBe('Apprise configuration key must only contain letters, numbers, hyphens, and underscores');
      expect(provider.validateConfig({ appriseUrl: 'http://apprise:8000', appriseMode: 'urls' })).toBe('Apprise notification URLs are required');
      expect(provider.validateConfig({ appriseUrl: 'http://apprise:8000', appriseKey: 'crowdsec', appriseTypeOverride: 'urgent' }))
        .toBe('Apprise type override must be one of: auto, info, success, warning, failure');

      const stored = provider.normalizeConfig({
        appriseUrl: 'http://apprise:8000',
        appriseMode: 'urls',
        appriseUrls: 'matrixs://token@matrix.example.com/#alerts',
        apprisePassword: 'secret',
      });
      expect(provider.getConfiguredSecrets(stored)).toEqual(['appriseUrls', 'apprisePassword']);
      const masked = provider.maskConfig(stored);
      expect(masked).toEqual(expect.objectContaining({ appriseUrls: STORED_SECRET_SENTINEL, apprisePassword: STORED_SECRET_SENTINEL }));
      expect(provider.normalizeConfig(masked, stored)).toEqual(expect.objectContaining({
        appriseUrls: 'matrixs://token@matrix.example.com/#alerts',
        apprisePassword: 'secret',
      }));
    });
  });

  describe('Apprise, Gotify, and ntfy redirects', () => {
    const cases: Array<{ type: 'apprise' | 'gotify' | 'ntfy'; config: NotificationChannel['config']; label: string }> = [
      { type: 'apprise', config: { appriseUrl: 'https://push.example.com', appriseKey: 'alerts' }, label: 'Apprise API URL' },
      { type: 'gotify', config: { gotifyUrl: 'https://push.example.com', gotifyToken: 'app-token' }, label: 'Gotify URL' },
      { type: 'ntfy', config: { ntfyUrl: 'https://push.example.com', ntfyTopic: 'alerts' }, label: 'ntfy URL' },
    ];

    function sendThroughRedirects(
      type: 'apprise' | 'gotify' | 'ntfy',
      config: NotificationChannel['config'],
      responses: Response[],
      restrictedHost?: string,
    ) {
      const provider = getNotificationProvider(type);
      const requests: Array<{ url: string; init?: RequestInit }> = [];
      const checked: string[] = [];
      const send = provider.send(createChannel(type, provider.normalizeConfig(config)), { ...basePayload, channel_type: type }, {
        fetchImpl: async (input, init) => {
          requests.push({ url: String(input), init });
          return responses.shift() ?? Response.json({});
        },
        assertHostAllowed: async () => {},
        assertUrlAllowed: async (value, label) => {
          checked.push(value);
          if (restrictedHost && new URL(value).hostname === restrictedHost) throw new Error(`${label} points to a restricted address`);
        },
      });
      return { send, requests, checked };
    }

    const redirect = (status: number, location: string) => new Response(null, { status, headers: { location } });

    test.each(cases)('$type checks every same-origin redirect hop before following it', async ({ type, config }) => {
      const { send, requests, checked } = sendThroughRedirects(type, config, [redirect(308, '/v2/push')]);
      await send;

      expect(requests).toHaveLength(2);
      expect(requests.every((request) => request.init?.redirect === 'manual')).toBe(true);
      expect(requests[1]?.url).toBe('https://push.example.com/v2/push');
      expect(requests[1]?.init?.method).toBe('POST');
      expect(checked).toEqual(requests.map((request) => request.url));
    });

    test.each(cases)('$type refuses redirects to another host', async ({ type, config, label }) => {
      const { send, requests } = sendThroughRedirects(type, config, [redirect(307, 'http://127.0.0.1:8080/admin')]);
      await expect(send).rejects.toThrow(`${label} redirected to another host`);
      expect(requests).toHaveLength(1);
    });

    test.each(cases)('$type refuses redirects that would turn the POST into a GET', async ({ type, config, label }) => {
      const { send } = sendThroughRedirects(type, config, [redirect(302, '/elsewhere')]);
      await expect(send).rejects.toThrow(`${label} redirected (302)`);
    });

    test.each(cases)('$type stops after too many redirects', async ({ type, config, label }) => {
      const { send, requests } = sendThroughRedirects(type, config, Array.from({ length: 5 }, (_, index) => redirect(307, `/hop-${index}`)));
      await expect(send).rejects.toThrow(`${label} redirected too many times`);
      expect(requests).toHaveLength(4);
    });

    test.each(cases)('$type does not send to a restricted configured URL', async ({ type, config, label }) => {
      const { send, requests } = sendThroughRedirects(type, config, [], 'push.example.com');
      await expect(send).rejects.toThrow(`${label} points to a restricted address`);
      expect(requests).toHaveLength(0);
    });
  });

  test('mqtt provider holds only a topic and publishes the expected payload', async () => {
    const provider = getNotificationProvider('mqtt');
    const config = provider.normalizeConfig({ password: 'secret', topic: 'crowdsec/notifications', retainEvents: true });
    expect(config).toEqual({ topic: 'crowdsec/notifications', retainEvents: true });
    expect(provider.validateConfig(config)).toBeNull();
    expect(provider.validateConfig({ topic: 'crowdsec/#' })).toBe('MQTT topic must not contain MQTT wildcards');
    expect(provider.validateConfig({})).toBe('MQTT topic is required');

    const publishMqtt = vi.fn(async (_message: MqttMessage) => {});
    const context = { fetchImpl: async () => Response.json({}), assertHostAllowed: async () => {}, assertUrlAllowed: async () => {} };
    await provider.send(createChannel('mqtt', config), basePayload, { ...context, publishMqtt });

    expect(publishMqtt).toHaveBeenCalledExactlyOnceWith({ topic: 'crowdsec/notifications', payload: expect.any(String), retain: true });
    expect(JSON.parse(publishMqtt.mock.calls[0]![0].payload)).toEqual(expect.objectContaining({
      severity: 'warning',
      channel_name: 'Ops',
      rule_name: 'Alert threshold',
      metadata: { matched_alerts: 25 },
    }));
    await expect(provider.send(createChannel('mqtt', config), basePayload, context)).rejects.toThrow('MQTT is not available');

    // The migration to the common broker failed, which can be another one.
    const old = provider.normalizeConfig({ brokerUrl: 'mqtt://user:secret@old', topic: 'crowdsec/notifications' });
    await expect(provider.send(createChannel('mqtt', old), basePayload, { ...context, publishMqtt })).rejects.toThrow('still has its own MQTT broker');
    expect(publishMqtt).toHaveBeenCalledOnce();
    expect(provider.maskConfig(old)).toEqual({ topic: 'crowdsec/notifications', retainEvents: false });
  });
});
