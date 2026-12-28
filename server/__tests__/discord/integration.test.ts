import { afterEach, describe, expect, test, vi } from 'vitest';
import { createAuthSessionCookie, createController, destroyTempDir } from '../app/harness';

const TOKEN = 'discord.fake_token.for-tests';
const CHANNEL = '1234567890123456789';
const BOT = { bot: true, username: 'ops', id: '12' };
let started: ReturnType<typeof createController>;

afterEach(() => {
  started.controller.stopBackgroundTasks();
  started.database.close();
  destroyTempDir();
  vi.restoreAllMocks();
});

function start(env: Record<string, string> = {}) {
  const discord = vi.fn(async (url: string, _init?: RequestInit) =>
    Response.json(url.endsWith('/users/@me') ? BOT : { id: '42' }));
  const options = { env, notificationFetchResolver: discord, initialCacheState: {
    isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString(),
  } };
  started = createController(options);
  const { database } = started;
  function restart() {
    started.controller.stopBackgroundTasks();
    started = createController({ ...options, database });
  }
  async function api(path: string, method = 'GET', body?: unknown, cookie = '') {
    const response = await started.controller.fetch(new Request(`http://localhost/crowdsec/api/${path}`, {
      method, headers: { cookie, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: response.status, body: await response.json() as Record<string, any> };
  }
  const save = (body: unknown) => api('discord/settings', 'PUT', body);
  return { api, save, discord, database, restart };
}

describe('Discord bot integration', () => {
  test('verifies and encrypts one bot for all destinations and pauses delivery across restarts', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { api, save, discord, database, restart } = start();
    expect((await api('discord/settings')).body.tokenConfigured).toBe(false);
    const settings = await save({ botToken: TOKEN });
    expect(settings).toMatchObject({ status: 200, body: { tokenConfigured: true, botUsername: 'ops', settings: { enabled: true } } });
    expect(JSON.stringify(settings)).not.toContain(TOKEN);
    expect(database.getMeta('discord_settings')?.value).toMatch(/^enc:v1:/);
    expect(JSON.stringify(log.mock.calls)).toContain('discord.settings-update');
    expect(JSON.stringify(log.mock.calls)).not.toContain(TOKEN);
    expect(discord).toHaveBeenCalledWith('https://discord.com/api/v10/users/@me', expect.objectContaining({
      method: 'GET', redirect: 'error', headers: expect.objectContaining({ Authorization: `Bot ${TOKEN}` }),
    }));
    const destination = await api('notification-channels', 'POST', {
      name: 'Alerts', type: 'discord', config: { discordChannelId: CHANNEL, mentionsInfo: '@everyone', botToken: TOKEN },
    });
    expect(destination).toMatchObject({ status: 201, body: { configured_secrets: [], config: { discordChannelId: CHANNEL } } });
    expect(JSON.stringify(destination)).not.toContain(TOKEN);
    expect(database.getNotificationChannelById(destination.body.id)?.config_json).not.toContain(TOKEN);
    const send = () => api(`notification-channels/${destination.body.id}/test`, 'POST');
    await save({ enabled: false });
    restart();
    expect((await api('notifications/settings')).body.turned_off_types).toEqual(['discord']);
    expect((await send()).body.error).toContain('Discord is turned off');
    expect(discord).toHaveBeenCalledTimes(1);
    await save({ enabled: true });
    expect((await send()).body.delivery.status).toBe('delivered');
    const rule = await api('notification-rules', 'POST', {
      type: 'ip-ban', name: 'Bans', enabled: true, channel_ids: [destination.body.id], severity: 'info', config: {},
    });
    expect((await api(`notification-rules/${rule.body.id}/test`, 'POST')).status).toBe(200);
    expect(discord).toHaveBeenCalledTimes(3);
    for (const [url, init] of discord.mock.calls.slice(1)) {
      expect(url).toBe(`https://discord.com/api/v10/channels/${CHANNEL}/messages`);
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: `Bot ${TOKEN}` } });
      const body = JSON.parse(String(init?.body));
      expect(body.allowed_mentions).toEqual({ parse: [], users: [], roles: [] });
      expect(body.content).toBeUndefined();
      expect(body.embeds[0].title).toContain('Test notification');
    }
    await save({ botToken: '' });
    expect((await send()).body.error).toContain('Set up the Discord bot');
    expect(discord).toHaveBeenCalledTimes(3);
  });

  test('keeps the previous bot after rejected credentials or a network failure', async () => {
    const { discord, save, api } = start();
    await save({ botToken: TOKEN });
    expect((await save({ botToken: 'invalid' })).status).toBe(400);
    expect((await save({ enabled: 'yes' })).status).toBe(400);
    discord.mockResolvedValueOnce(Response.json({ message: TOKEN }, { status: 401 }))
      .mockRejectedValueOnce(new Error(TOKEN))
      .mockResolvedValueOnce(Response.json({ ...BOT, bot: false }));
    for (const status of [400, 502, 400]) {
      const result = await save({ botToken: TOKEN + 'x' });
      expect(result.status).toBe(status);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    }
    expect((await api('discord/settings')).body).toMatchObject({ tokenConfigured: true, botUsername: 'ops' });
  });

  test('keeps a change made while a new token is being checked', async () => {
    const { discord, save, database } = start();
    await save({ botToken: TOKEN });
    let answer!: (response: Response) => void;
    discord.mockReturnValueOnce(new Promise<Response>((resolve) => { answer = resolve; }));
    const replacing = save({ botToken: `${TOKEN}-2` });
    await vi.waitFor(() => expect(discord).toHaveBeenCalledTimes(2));
    expect((await save({ enabled: false })).body.settings.enabled).toBe(false);
    answer(Response.json({ ...BOT, username: 'new-ops' }));
    expect(await replacing).toMatchObject({ status: 200, body: { settings: { enabled: false }, botUsername: 'new-ops' } });
    expect(database.getMeta('discord_settings')?.value).toMatch(/^enc:v1:/);
  });

  test('shows the new name of a renamed bot after its token is saved again', async () => {
    const { api, discord, save, restart } = start();
    await save({ botToken: TOKEN });
    discord.mockResolvedValueOnce(Response.json({ ...BOT, username: 'renamed' }));
    expect((await save({ botToken: TOKEN })).body.botUsername).toBe('renamed');
    restart();
    expect((await api('discord/settings')).body.botUsername).toBe('renamed');
  });

  test('refuses unknown hidden fields instead of showing them', async () => {
    const { api } = start();
    const destination = (hiddenFields?: unknown) => ({
      name: 'Alerts', type: 'discord', config: { discordChannelId: CHANNEL, ...(hiddenFields === undefined ? {} : { hiddenFields }) },
    });
    const created = await api('notification-channels', 'POST', destination(['source']));
    const path = `notification-channels/${created.body.id}`;
    for (const hiddenFields of ['source', ['sorce'], null]) {
      const refused = await api(path, 'PUT', destination(hiddenFields));
      expect(refused.status).toBe(400);
      expect(refused.body.error).toContain('hiddenFields');
    }
    expect((await api(path, 'PUT', destination())).body.config.hiddenFields).toEqual(['source']);
    expect((await api(path, 'PUT', destination([]))).body.config.hiddenFields).toEqual([]);
  });

  test('locks configuration-managed tokens while keeping the switch editable', async () => {
    const { api, save, discord, database } = start({ CONFIG_DISCORD_BOT_TOKEN: TOKEN });
    const settings = await api('discord/settings');
    expect(settings.body.managed.botToken.path).toBe('discord.botToken');
    expect(JSON.stringify(settings)).not.toContain(TOKEN);
    expect((await save({ botToken: '' })).status).toBe(409);
    expect((await save({ enabled: false })).body.settings.enabled).toBe(false);
    expect(database.getMeta('discord_settings')?.value).not.toContain(TOKEN);
    expect(discord).not.toHaveBeenCalled();
  });

  test('restricts reading and writing settings to administrators', async () => {
    const { api, database, discord } = start({ AUTH_ENABLED: 'true' });
    expect((await api('discord/settings')).status).toBe(401);
    for (const role of ['operator', 'read-only'] as const) {
      const userId = database.createAuthUser({ username: role, passwordHash: 'hash', role, authProvider: 'password' });
      const cookie = createAuthSessionCookie(database, { userId, username: role, role, authMethod: 'password' });
      expect((await api('discord/settings', 'GET', undefined, cookie)).status).toBe(403);
      expect((await api('discord/settings', 'PUT', { botToken: TOKEN }, cookie)).status).toBe(403);
    }
    expect(discord).not.toHaveBeenCalled();
  });
});
