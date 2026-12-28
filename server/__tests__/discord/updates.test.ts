import { describe, expect, test, vi } from 'vitest';
import { createDiscordService } from '../../discord/service';
import { createNotificationService } from '../../notifications';
import { createNotificationSecretStore } from '../../notifications/secret-store';
import { createAlert, createDecision, createTestDatabase, insertAlert, insertDecision } from '../notifications/harness';

const now = new Date('2026-03-28T12:00:00Z');
const alertTime = '2026-03-28T11:58:00Z';
const decisionTime = '2026-03-28T11:59:00Z';

async function setup(updateAlert = true) {
  const database = createTestDatabase();
  const secretStore = createNotificationSecretStore('discord test');
  let next = 41;
  const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ id: String(++next) }));
  const restart = () => {
    const discord = createDiscordService({
      database, secretStore, fetchImpl, writeDatabase: async operation => operation(),
      config: { discordBotToken: 'test-token', configEnvironmentOverrides: [] },
    });
    return createNotificationService({
      database, secretStore, sendDiscord: discord.sendNotification, instanceAware: true,
      outboundGuard: { assertUrlAllowed: vi.fn(), assertHostAllowed: vi.fn(), fetch: fetchImpl, lookup: vi.fn() },
    });
  };
  const service = restart();
  const channel = await service.createChannel({
    name: 'Alerts', type: 'discord', enabled: true,
    config: { discordChannelId: '9001', dashboardUrl: 'https://ui.example', mentionsInfo: '@here', updateAlert, hiddenFields: ['source'] },
  });
  const rule = await service.createRule({
    name: 'SSH', type: 'new-alert-decision', enabled: true, severity: 'info', mark_read_on_delivery: true,
    channel_ids: [channel.id], config: { event_type: 'both', window_minutes: 5 },
  });
  insertAlert(database, createAlert(10, alertTime, { instance_id: 'edge' }));
  const decision = (id = '20', instance_id = 'edge') => insertDecision(database, createDecision(id, decisionTime, {
    instance_id, alert_id: 10,
  }));
  return { database, service, channel, rule, fetchImpl, restart, decision };
}

describe('Discord alert updates', () => {
  test('posts once, then edits in the same batch and after restart without repeating mentions', async () => {
    const { database, service, channel, fetchImpl, decision, restart, rule } = await setup();
    try {
      decision();
      await service.evaluateRules(now);
      expect(fetchImpl.mock.calls.map(([, request]) => request?.method)).toEqual(['POST', 'PATCH']);
      const [url, edit] = fetchImpl.mock.calls[1];
      expect(url).toBe('https://discord.com/api/v10/channels/9001/messages/42');
      const body = JSON.parse(String(edit?.body));
      expect(body.embeds).toHaveLength(2);
      expect(body.embeds[0].title).toContain('new alert');
      expect(body.embeds[1].title).toContain('new decision');
      expect(body.embeds[0].url).toBe('https://ui.example');
      expect(body.embeds[1].url).toBeUndefined();
      expect(body.content).toBeUndefined();
      expect(body.allowed_mentions).toEqual({ parse: [] });
      expect(service.listNotifications().data).toHaveLength(2);
      const again = restart();
      await again.updateChannel(channel.id, { ...channel, config: { ...channel.config, hiddenFields: [] } });
      decision('21');
      await again.evaluateRules(now);
      expect(fetchImpl.mock.calls[2][0]).toBe(url);
      const next = JSON.parse(String(fetchImpl.mock.calls[2][1]?.body));
      expect(next.embeds).toHaveLength(2);
      expect(JSON.stringify(next.embeds[0])).not.toContain('1.2.3.4');
      expect(next.embeds[1].fields).toContainEqual(expect.objectContaining({ name: 'ID', value: '21' }));
      await again.testRule(rule.id);
      expect(fetchImpl.mock.calls[3][1]?.method).toBe('POST');
      const alert = again.listNotifications().data.find(item => item.metadata.event_type === 'alert')!;
      await again.deleteNotification(alert.id);
      expect(database.getDiscordAlert(channel.id, 'edge', '10')).toBeFalsy();
    } finally { database.close(); }
  });

  test('keeps destinations and instances separate, including equal upstream alert IDs', async () => {
    const { database, service, channel, rule, fetchImpl, decision } = await setup();
    try {
      await service.evaluateRules(now);
      const other = await service.createChannel({ ...channel, name: 'Another destination' });
      await service.updateRule(rule.id, { ...rule, channel_ids: [channel.id, other.id] });
      decision('20', 'other');
      decision('21');
      await service.evaluateRules(now);
      expect(fetchImpl).toHaveBeenCalledTimes(5);
      const edits = fetchImpl.mock.calls.filter(([, request]) => request?.method === 'PATCH');
      expect(edits).toHaveLength(1);
      expect(edits[0][0]).toBe('https://discord.com/api/v10/channels/9001/messages/42');
      const decisionCard = JSON.parse(String(edits[0][1]?.body)).embeds[1];
      expect(decisionCard.fields).toContainEqual(expect.objectContaining({ name: 'ID', value: '21' }));
      await service.deleteChannel(channel.id);
      expect(database.getDiscordAlert(channel.id, 'edge', '10')).toBeFalsy();
    } finally { database.close(); }
  });

  test.each(['deleted', 'moved'])('keeps a failed decision unread if the message is %s', async mode => {
    const { database, service, channel, fetchImpl, decision } = await setup();
    try {
      await service.evaluateRules(now);
      if (mode === 'deleted') fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 404 }));
      else await service.updateChannel(channel.id, { ...channel, config: { ...channel.config, discordChannelId: '9002' } });
      decision();
      await service.evaluateRules(now);
      const item = service.listNotifications().data.find(n => n.metadata.event_type === 'decision');
      expect(item).toMatchObject({ read_at: null, deliveries: [{ status: 'failed', error: expect.stringContaining('could not edit') }] });
      expect(fetchImpl).toHaveBeenCalledTimes(mode === 'deleted' ? 2 : 1);
    } finally { database.close(); }
  });

  test('preserves independent posts for destinations without updates', async () => {
    const { database, service, fetchImpl, decision } = await setup(false);
    try {
      decision();
      await service.evaluateRules(now);
      expect(fetchImpl.mock.calls.map(([, request]) => request?.method)).toEqual(['POST', 'POST']);
    } finally { database.close(); }
  });
});
