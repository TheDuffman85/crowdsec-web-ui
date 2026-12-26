import { describe, expect, test, vi } from 'vitest';
import { discordConfig, validateDiscordConfig } from '../../../shared/discord';
import { createTranslator } from '../../i18n';
import { buildDiscordMessage } from '../../discord/notification';
import { callDiscord } from '../../discord/api';
import type { NotificationProviderPayload } from '../../notifications/providers';

const channelId = '1234567890123456789';
const token = 'discord.fake_token.for-tests';
const t = createTranslator('en');
const payload: NotificationProviderPayload = {
  title: 'SSH ban', message: 'A new ban', severity: 'critical', rule_type: 'ip-ban',
  app_name: 'CrowdSec Web UI', channel_name: 'Ops', channel_id: 'dest', channel_type: 'discord',
  rule_name: 'SSH', rule_id: 'rule', sent_at: '2026-03-28T12:00:00Z',
  metadata: {
    instance_name: 'Edge', value: '192.0.2.1', simulated: true, type: 'ban',
    scenario: '@everyone **unexpected**', stop_at: '2026-03-28T13:00:00Z',
  },
};
const send = { kind: 'send', channelId, message: {}, test: false, signal: new AbortController().signal } as const;

describe('Discord messages', () => {
  test('uses only configured mentions for this severity and escapes event data', () => {
    const config = discordConfig({
      discordChannelId: channelId, mentionsCritical: '@here <@123>,<@&456> <@123>', mentionsInfo: '@everyone',
      author: 'SOC', footer: 'Production', dashboardUrl: 'https://ui.example.org/',
    });
    const body = buildDiscordMessage(config, payload, t);
    expect(body.content).toBe('@here <@123> <@&456>');
    expect(body.allowed_mentions).toEqual({ parse: ['everyone'], users: ['123'], roles: ['456'] });
    const [embed] = body.embeds;
    expect(embed).toMatchObject({
      title: expect.stringContaining('Simulation'), color: 0xdc2626,
      author: { name: 'SOC' }, footer: { text: 'Production' }, url: config.dashboardUrl,
      description: expect.stringContaining('https://www.abuseipdb.com/check/192.0.2.1'),
    });
    expect(embed.fields).toContainEqual(expect.objectContaining({ value: 'Edge' }));
    expect(embed.fields).toContainEqual(expect.objectContaining({ value: expect.stringMatching(/^<t:\d+:f> \(<t:\d+:R>\)$/) }));
    expect(JSON.stringify(embed)).not.toContain('@everyone');
    expect(JSON.stringify(embed)).not.toContain('**unexpected**');
    const warning = buildDiscordMessage(config, { ...payload, severity: 'warning' }, t);
    expect(warning.content).toBeUndefined();
    expect(warning.allowed_mentions).toEqual({ parse: [], users: [], roles: [] });
  });

  test('hides investigation links with the address, skips placeholders and bounds untrusted text', () => {
    const config = discordConfig({ discordChannelId: channelId, hiddenFields: ['value'] });
    const body = buildDiscordMessage(config, { ...payload, title: '😀'.repeat(500), metadata: {
      ...payload.metadata, source: '0.0.0.0', scenario: 'x'.repeat(5000), recovered_at: payload.sent_at,
    } }, t);
    const [embed] = body.embeds;
    expect(embed.description).toBeUndefined();
    expect(embed.color).toBe(0x16a34a);
    expect(embed.title.length).toBeLessThanOrEqual(256);
    expect(embed.title).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(embed.fields.every(field => field.value.length <= 1024)).toBe(true);
    expect(JSON.stringify(embed)).not.toContain('192.0.2.1');
    expect(JSON.stringify(embed)).not.toContain('0.0.0.0');
  });

  test('accepts snowflakes as strings and rejects malformed destinations', () => {
    expect(validateDiscordConfig({ discordChannelId: channelId })).toBeNull();
    for (const id of ['', '123/abc', '18446744073709551616', 123]) {
      expect(validateDiscordConfig({ discordChannelId: id })).toBeTruthy();
    }
    expect(validateDiscordConfig({ discordChannelId: channelId, mentionsInfo: 'anything' })).toBeTruthy();
    expect(validateDiscordConfig({ discordChannelId: channelId, dashboardUrl: 'javascript:alert(1)' })).toBeTruthy();
  });

  test('retries at most twice, honours fractional limits and never waits on tests', async () => {
    const limited = () => Response.json({ retry_after: 0.001 }, { status: 429 });
    const fetchImpl = vi.fn(async () => limited());
    await expect(callDiscord(fetchImpl, token, send)).rejects.toThrow('limiting');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    await expect(callDiscord(fetchImpl, token, { ...send, test: true })).rejects.toThrow('limiting');
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 429, headers: { 'Retry-After': '0.001' } }))
      .mockResolvedValueOnce(Response.json({ id: '42' }));
    await expect(callDiscord(fetchImpl, token, send)).resolves.toMatchObject({ id: '42' });
    expect(fetchImpl).toHaveBeenCalledTimes(6);
  });

  test('cancels a pending retry on a settings change', async () => {
    const controller = new AbortController();
    const fetchImpl = vi.fn(async () => Response.json({ retry_after: 30 }, { status: 429 }));
    const pending = callDiscord(fetchImpl, token, { ...send, signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow('settings changed');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  test.each([200, 307, 401, 403, 404, 429, 500])('rejects invalid HTTP %i replies without leaking response data', async (status) => {
    const fetchImpl = vi.fn(async () => Response.json({ message: token, retry_after: 61 }, { status }));
    const result = callDiscord(fetchImpl, token, send);
    await expect(result).rejects.toThrow(/Discord/);
    await expect(result).rejects.not.toThrow(token);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
