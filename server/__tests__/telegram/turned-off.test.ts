import { afterEach, describe, expect, test, vi } from 'vitest';
import { auditEntries, buttonOf, cleanUp, settle, start, TOKEN } from './harness';

afterEach(cleanUp);

const ALL = { view: true, deleteDecisions: true, addDecisions: true, deleteAlerts: true };
const message = (text: string, ageSeconds = 0) => ({ message: {
  message_id: 1, date: Math.floor(Date.now() / 1_000) - ageSeconds, text, chat: { id: 11, type: 'private' }, from: { id: 11, first_name: 'Test', language_code: 'en' },
} });
type Started = ReturnType<typeof start>;
const turn = ({ api }: Started, enabled: boolean) => api('admin', '/telegram/settings', 'PUT', { enabled });

describe('Telegram that is turned off', () => {
  test('uses the bot for nothing and keeps the settings', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const started = start();
    const { api, setUp, link, telegram } = started;
    await setUp(ALL);
    link('admin', 11);
    const { body: channel } = await api('admin', '/notification-channels', 'POST', { name: 'Ops', type: 'telegram', enabled: true, config: { telegramChatId: '-100123' } });
    const before = (await api('admin', '/telegram/settings')).body;
    expect(before.settings.enabled).toBe(true);

    const off = await turn(started, false);
    expect(off.body).toMatchObject({ settings: { ...before.settings, enabled: false }, tokenConfigured: true, problem: null });
    expect(auditEntries(log).at(-1)).toMatchObject({ action: 'telegram.settings-update', changed: ['enabled'], enabled: false });
    await settle();
    telegram.calls.length = 0;

    expect((await api('admin', '/telegram/link')).body).toMatchObject({ available: false, link: { account: { id: '11' } } });
    expect((await api('admin', '/telegram/link/start', 'POST', {})).body.code).toBe('TELEGRAM_UNAVAILABLE');
    expect(await api('admin', '/telegram/chats/connect', 'POST')).toMatchObject({ status: 409, body: { code: 'TURNED_OFF' } });
    expect((await api('admin', '/notifications/settings')).body.turned_off_types).toEqual(['telegram']);
    expect((await api('admin', `/notification-channels/${channel.id}/test`, 'POST')).body.error).toContain('Telegram is turned off');
    // Saving something else does not turn it on.
    expect((await api('admin', '/telegram/settings', 'PUT', { ssoExpiryDays: 30 })).body.settings.enabled).toBe(false);
    await settle();
    expect(telegram.calls).toEqual([]);

    // A new token is still checked, but the bot stays off.
    expect((await api('admin', '/telegram/settings', 'PUT', { botToken: `${TOKEN}x` })).body.settings.enabled).toBe(false);
    expect(telegram.calls.map(({ method }) => method)).toEqual(['getMe']);
    expect((await api('admin', '/telegram/settings', 'PUT', { enabled: 'no' })).status).toBe(400);
  });

  test('drops commands from that time, but not a connect code sent right after it', async () => {
    const started = start();
    const { api, setUp, link, say, telegram, answers, sendTap } = started;
    await setUp(ALL);
    link('admin', 11);
    const confirm = await say(11, '/ban 192.0.2.14 1h');
    await turn(started, false);
    await settle();
    const before = answers().length;
    telegram.push(message('/decisions'));
    sendTap(11, buttonOf(confirm, 'Ban'));

    // Telegram cannot be reached at first, so the code waits together with the old commands.
    telegram.overrides.set('getUpdates', () => Response.json({ ok: false, error_code: 502, description: 'Bad Gateway' }, { status: 502 }));
    expect((await turn(started, true)).body).toMatchObject({ settings: { enabled: true }, botUsername: 'csw_test_bot' });
    const { body: attempt } = await api('admin', '/telegram/chats/connect', 'POST');
    telegram.push(message(attempt.command));
    telegram.overrides.clear();
    await vi.waitFor(async () => expect((await api('admin', `/telegram/chats/connect/${attempt.id}`)).body.status).toBe('connected'), { timeout: 5_000 });
    await settle();
    expect(answers()).toHaveLength(before + 1);
    // From now on it answers again.
    expect((await say(11, '/decisions')).text).toContain('1.2.3.4');
  });

  test('drops commands from that time after a restart, until Telegram has been told', async () => {
    const started = start();
    const { setUp, link, say, telegram, answers, restart } = started;
    await setUp(ALL);
    link('admin', 11);
    await turn(started, false);
    await settle();
    telegram.push(message('/decisions', 5));

    // Telegram cannot be reached before the restart.
    const unreachable = () => Response.json({ ok: false, error_code: 502, description: 'Bad Gateway' }, { status: 502 });
    telegram.overrides.set('getUpdates', unreachable);
    await turn(started, true);
    await settle();
    // After it, the old command arrives, but Telegram cannot be told so and delivers it again after the next restart.
    let deliveries = 0;
    telegram.overrides.set('getUpdates', (body) => {
      if (body.offset !== undefined) return unreachable();
      deliveries += 1;
      return undefined;
    });
    for (const count of [1, 2]) {
      restart();
      await vi.waitFor(() => expect(deliveries).toBe(count));
      await settle();
    }
    let isWaitingForNew = false;
    telegram.overrides.set('getUpdates', (body) => {
      isWaitingForNew = body.timeout > 0;
      return undefined;
    });
    restart();
    await vi.waitFor(() => expect(isWaitingForNew).toBe(true));
    await settle();
    expect(answers()).toEqual([]);

    // Once Telegram knows, nothing is dropped any more, even if its time seems to be from before.
    restart();
    expect((await say(11, '/decisions', message('/decisions', 5).message)).text).toContain('1.2.3.4');
  });

  test('keeps what was sent after it was turned on again, although Telegram could not be reached at first', async () => {
    const started = start();
    const { setUp, link, say, telegram, answers, sendTap } = started;
    await setUp(ALL);
    link('admin', 11);
    const confirm = await say(11, '/ban 192.0.2.14 1h');
    await turn(started, false);
    await settle();
    const before = answers().length;
    telegram.push(message('/decisions', 5));
    // From the second in which it is turned on again: Telegram does not say whether before or after that.
    telegram.push(message('/decisions'));
    sendTap(11, buttonOf(confirm, 'Ban'));
    telegram.overrides.set('getUpdates', () => Response.json({ ok: false, error_code: 502, description: 'Bad Gateway' }, { status: 502 }));
    await turn(started, true);
    telegram.push(message('/ban 192.0.2.15 1h', -3));
    telegram.overrides.clear();
    await vi.waitFor(() => expect(answers().length).toBeGreaterThan(before), { timeout: 5_000 });
    await settle();
    expect(answers().slice(before).map(({ body }) => body.text)).toEqual([expect.stringContaining('192.0.2.15')]);
  });

  test('drops commands from that time although the answer of Telegram takes long', async () => {
    const started = start();
    const { setUp, link, telegram, answers } = started;
    await setUp(ALL);
    link('admin', 11);
    await turn(started, false);
    await settle();
    const old = { update_id: 101, ...message('/decisions') };
    let isWaitingForNew = false;
    let isDelayed = true;
    telegram.overrides.set('getUpdates', async (body) => {
      isWaitingForNew = body.timeout > 0;
      if (!isDelayed) return undefined;
      isDelayed = false;
      const date = new Date().toUTCString();
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      return Response.json({ ok: true, result: [old] }, { headers: { date } });
    });
    await turn(started, true);
    await vi.waitFor(() => expect(isWaitingForNew).toBe(true), { timeout: 5_000 });
    await settle();
    expect(answers()).toEqual([]);
  });

  test('stops a ban that waits for Telegram', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const started = start();
    const { setUp, link, say, sendTap, telegram, answers } = started;
    await setUp(ALL);
    link('admin', 11);
    const confirm = await say(11, '/ban 192.0.2.14 1h');
    telegram.overrides.set('answerCallbackQuery', async () => { await turn(started, false); return undefined; });
    const before = answers().length;
    sendTap(11, buttonOf(confirm, 'Ban'));
    await vi.waitFor(() => expect(auditEntries(log).filter((entry) => entry.action === 'telegram.settings-update')).toHaveLength(2));
    await settle();
    expect(auditEntries(log).filter((entry) => entry.action === 'decision.add')).toEqual([]);
    expect(answers()).toHaveLength(before);
    expect(warn.mock.calls.filter(([text]) => String(text).includes('[telegram]'))).toEqual([]);
  });

  test('can be turned off when the application config sets the bot, also across a restart', async () => {
    const started = start({ env: { CONFIG_TELEGRAM_BOT_TOKEN: TOKEN, CONFIG_TELEGRAM_ACTIONS_VIEW: 'true' } });
    expect((await turn(started, false)).body).toMatchObject({ settings: { enabled: false, actions: { view: true } }, tokenConfigured: true });
    expect(JSON.parse(started.database.getMeta('telegram_settings')!.value)).toMatchObject({ enabled: false });
  });

  test('can be turned off although an unused saved token was revoked', async () => {
    const started = start();
    const { api, setUp, telegram, restart } = started;
    await setUp();
    restart({ CONFIG_TELEGRAM_BOT_TOKEN: `${TOKEN}x` });
    telegram.overrides.set('getMe', () => (telegram.calls.at(-1)!.url.includes(`${TOKEN}/`)
      ? Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 })
      : undefined));
    expect(await turn(started, false)).toMatchObject({ status: 200, body: { settings: { enabled: false } } });
    expect(await turn(started, true)).toMatchObject({ status: 200, body: { settings: { enabled: true }, problem: null } });
    // A token that is entered is still checked.
    restart({ CONFIG_TELEGRAM_BOT_TOKEN: undefined });
    telegram.overrides.set('getMe', () => Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 }));
    expect((await api('admin', '/telegram/settings', 'PUT', { botToken: `${TOKEN}y` })).body.code).toBe('INVALID_TOKEN');
  });

  test('a new bot works right away after one that was turned off is removed', async () => {
    const started = start();
    const { api, setUp } = started;
    await setUp();
    await turn(started, false);
    await api('admin', '/telegram/settings', 'PUT', { botToken: '' });
    expect((await api('admin', '/notifications/settings')).body.turned_off_types).toEqual([]);
    await setUp();
    expect((await api('admin', '/telegram/settings')).body.settings.enabled).toBe(true);
  });
});
