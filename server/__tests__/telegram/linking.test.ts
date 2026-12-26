import { afterEach, describe, expect, test, vi } from 'vitest';
import { createAuthSessionCookie } from '../app/harness';
import { auditEntries, cleanUp, settle, start, TOKEN } from './harness';

afterEach(cleanUp);

const codeOf = (url: string) => new URL(url).searchParams.get('start')!;

describe('linking a Telegram account', () => {
  test('links after Start and a confirmation, as view only', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { api, setUp, say, database, users, answers } = start();
    await setUp({ view: true, addDecisions: true });
    expect((await api('admin', '/telegram/link')).body).toMatchObject({ available: true, botUsername: 'csw_test_bot', link: null, limitDays: 90, changesAvailable: true });

    const { body: attempt } = await api('admin', '/telegram/link/start', 'POST', {});
    expect(attempt.url).toMatch(/^https:\/\/t\.me\/csw_test_bot\?start=[\w-]{22}$/);
    const path = `/telegram/link/attempts/${attempt.id}`;
    expect((await api('admin', path)).body).toEqual({ status: 'waiting' });
    expect((await say(11, `/start ${codeOf(attempt.url)}`)).text).toContain('confirm your Telegram account there');
    expect((await api('admin', path)).body).toEqual({ status: 'confirm', account: { id: '11', name: 'Test', username: null } });
    // Nothing is linked until the user confirms, and nobody else can see or confirm it.
    expect(database.getTelegramLink(users.admin.id)).toBeNull();
    expect((await api('operator', path)).body).toEqual({ status: 'expired' });
    expect((await api('operator', `${path}/confirm`, 'POST', { accountId: '11' })).status).toBe(409);
    expect((await api('admin', `${path}/confirm`, 'POST', { accountId: '12' })).status).toBe(409);
    // A second person who gets hold of the link cannot replace the account.
    expect((await say(12, `/start ${codeOf(attempt.url)}`)).text).toContain('expired or was already used');

    const before = answers().length;
    const { status, body } = await api('admin', `${path}/confirm`, 'POST', { accountId: '11' });
    expect(status).toBe(200);
    expect(body.link).toMatchObject({ account: { id: '11' }, allowChanges: false, maxDays: null, expired: false });
    await vi.waitFor(() => expect(answers().slice(before).map((call) => call.body.text).join()).toContain('Connected.'));
    expect((await say(11, '/ban 192.0.2.14 1h')).text).toContain('view only');
    expect(auditEntries(log)).toContainEqual(expect.objectContaining({ user: 'admin', action: 'user.telegram-link', telegram_user_id: '11' }));
    // The code works once.
    expect((await say(11, `/start ${codeOf(attempt.url)}`)).text).toContain('expired or was already used');
  });

  test('one Telegram account belongs to one user', async () => {
    const { api, setUp, say, link } = start();
    await setUp({ view: true });
    link('operator', 11);
    const { body: attempt } = await api('admin', '/telegram/link/start', 'POST', {});
    await say(11, `/start ${codeOf(attempt.url)}`);
    const result = await api('admin', `/telegram/link/attempts/${attempt.id}/confirm`, 'POST', { accountId: '11' });
    expect(result).toMatchObject({ status: 409, body: { code: 'LINK_TAKEN' } });
  });

  test('links expire after five minutes and never work in groups', async () => {
    const { api, setUp, telegram, answers, say } = start();
    await setUp({ view: true });
    const { body: attempt } = await api('admin', '/telegram/link/start', 'POST', {});
    telegram.push({ message: { message_id: 1, date: Date.now() / 1_000, text: `/start ${codeOf(attempt.url)}`, chat: { id: -5, type: 'supergroup' }, from: { id: 11 } } });
    await settle();
    expect(answers()).toHaveLength(0);
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 301_000);
    expect((await say(11, `/start ${codeOf(attempt.url)}`)).text).toContain('expired');
    expect((await api('admin', `/telegram/link/attempts/${attempt.id}`)).body).toEqual({ status: 'expired' });
  });

  test('more access needs the account holder; less access does not', async () => {
    const { api, setUp, link, database, users } = start();
    await setUp({ view: true, addDecisions: true });
    link('admin', 11, false);
    const hourAgo = Math.floor(Date.now() / 1_000) - 3_600;
    users.admin.cookie = createAuthSessionCookie(database, { userId: users.admin.id, username: 'admin', role: 'admin', authMethod: 'password' }, undefined, { issuedAt: hourAgo });
    expect((await api('admin', '/telegram/link')).body.reauth).toBe('password');

    for (const body of [{ allowChanges: true }, { renew: true }]) {
      expect(await api('admin', '/telegram/link', 'PATCH', body)).toMatchObject({ status: 400, body: { error: 'Current password required' } });
    }
    expect((await api('admin', '/telegram/link/start', 'POST', {})).status).toBe(400);
    expect((await api('admin', '/telegram/link', 'PATCH', { allowChanges: true, password: 'wrong' })).status).toBe(401);
    expect(database.getTelegramLink(users.admin.id)?.allow_changes).toBe(0);

    expect(await api('admin', '/telegram/link', 'PATCH', { maxDays: 7 })).toMatchObject({ status: 200, body: { link: { maxDays: 7 } } });
    expect((await api('admin', '/telegram/link', 'PATCH', { maxDays: 30 })).status).toBe(400);
    // Not even above the administrator's limit, which may be raised later.
    await setUp({}, { localExpiryDays: 7 });
    expect((await api('admin', '/telegram/link', 'PATCH', { maxDays: 365 })).status).toBe(400);
    // The administrator's limit applies whatever the user's own one says.
    database.updateTelegramLink(users.admin.id, { maxDays: 365 });
    const { body } = await api('admin', '/telegram/link');
    expect(Math.round((Date.parse(body.link.expiresAt) - Date.now()) / 86_400_000)).toBe(7);

    database.updateTelegramLink(users.admin.id, { allowChanges: true });
    expect((await api('admin', '/telegram/link', 'PATCH', { allowChanges: false })).body.link.allowChanges).toBe(false);
    expect((await api('admin', '/telegram/link', 'PATCH', { maxDays: 0 })).status).toBe(400);
    expect((await api('admin', '/telegram/link', 'DELETE')).body.link).toBeNull();
  });

  test('SSO users confirm themselves by signing in again', async () => {
    const { api, setUp, database, users } = start();
    await setUp({ view: true });
    const id = database.createAuthUser({ username: 'sso', passwordHash: null as never, role: 'operator', authProvider: 'oidc' });
    const cookie = (age: number) => createAuthSessionCookie(database, { userId: id, username: 'sso', role: 'operator', authMethod: 'oidc' }, undefined, { issuedAt: Math.floor(Date.now() / 1_000) - age });
    users.operator.cookie = cookie(3_600);
    expect((await api('operator', '/telegram/link')).body).toMatchObject({ reauth: 'sso' });
    expect(await api('operator', '/telegram/link/start', 'POST', {})).toMatchObject({ status: 403, body: { code: 'REAUTH_REQUIRED' } });
    users.operator.cookie = cookie(60);
    expect((await api('operator', '/telegram/link/start', 'POST', {})).status).toBe(200);
  });

  test('administrators see and disconnect other users\' accounts', async () => {
    const { api, setUp, link, users, database } = start();
    await setUp({ view: true });
    link('operator', 22);
    const { body } = await api('admin', '/auth/users');
    expect(body.users.find((user: any) => user.username === 'operator').telegram).toMatchObject({ name: 'operator on Telegram' });
    expect((await api('operator', `/auth/users/${users.admin.id}/telegram-disconnect`, 'POST')).status).toBe(403);
    expect((await api('admin', `/auth/users/${users.operator.id}/telegram-disconnect`, 'POST')).body.user.telegram).toBeUndefined();
    expect(database.getTelegramLink(users.operator.id)?.ended_reason).toBe('disconnected');
  });

  test('ends links when an account is deleted', () => {
    const { database, link, users } = start();
    link('operator', 22);
    database.deleteAuthUser(users.operator.id);
    expect(database.getTelegramLinkByAccount('22')).toBeNull();
  });
});

describe('Telegram settings', () => {
  test('only administrators reach them', async () => {
    const { api } = start();
    for (const [method, path] of [['GET', '/settings'], ['PUT', '/settings'], ['POST', '/chats/connect'], ['GET', '/chats/connect/x']]) {
      expect((await api('operator', `/telegram${path}`, method, method === 'PUT' ? {} : undefined)).status, path).toBe(403);
    }
  });

  test('checks the token with Telegram and never returns or logs it', async () => {
    const logs = (['log', 'warn', 'error'] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
    const { api, telegram, database } = start();
    telegram.overrides.set('getMe', () => Response.json({ ok: false, error_code: 401, description: 'Unauthorized' }, { status: 401 }));
    expect(await api('admin', '/telegram/settings', 'PUT', { botToken: TOKEN })).toMatchObject({ status: 400, body: { code: 'INVALID_TOKEN' } });
    expect((await api('admin', '/telegram/settings')).body.tokenConfigured).toBe(false);
    expect((await api('admin', '/telegram/settings', 'PUT', { botToken: 'x/../y' })).status).toBe(400);

    telegram.overrides.set('getMe', () => { throw new Error(`connect failed for https://api.telegram.org/bot${TOKEN}/getMe`); });
    const failed = await api('admin', '/telegram/settings', 'PUT', { botToken: TOKEN });
    expect(failed.status).toBe(409);
    expect(JSON.stringify(failed.body)).not.toContain(TOKEN);

    telegram.overrides.clear();
    const saved = await api('admin', '/telegram/settings', 'PUT', { botToken: TOKEN });
    expect(saved.body).toMatchObject({ tokenConfigured: true, botUsername: 'csw_test_bot' });
    expect(JSON.stringify(saved.body)).not.toContain(TOKEN);
    expect(database.getMeta('telegram_settings')?.value).toMatch(/^enc:v1:/);
    expect(logs.flatMap((spy) => spy.mock.calls).join('\n')).not.toContain(TOKEN);
  });

  test('settings from the application config are locked', async () => {
    const { api } = start({ env: { CONFIG_TELEGRAM_BOT_TOKEN: TOKEN, CONFIG_TELEGRAM_ACTIONS_VIEW: 'true', CONFIG_TELEGRAM_LINK_EXPIRY_LOCAL_DAYS: 'never' } });
    const { body } = await api('admin', '/telegram/settings');
    expect(body).toMatchObject({ settings: { actions: { view: true }, localExpiryDays: null }, tokenConfigured: true });
    expect(Object.keys(body.managed).sort()).toEqual(['botToken', 'localExpiryDays', 'view']);
    expect(await api('admin', '/telegram/settings', 'PUT', { actions: { view: false } })).toMatchObject({ status: 409, body: { code: 'MANAGED_BY_CONFIG' } });
    expect((await api('admin', '/telegram/settings', 'PUT', { ssoExpiryDays: 366 })).status).toBe(400);
    expect((await api('admin', '/telegram/settings', 'PUT', { ssoExpiryDays: null })).status).toBe(400);
    expect((await api('admin', '/telegram/settings', 'PUT', { actions: { other: true } })).status).toBe(400);
    expect((await api('admin', '/telegram/settings', 'PUT', { webUiUrl: 'javascript:alert(1)' })).status).toBe(400);
  });

  test('without dashboard authentication, only notifications work', async () => {
    const { api, telegram } = start({ env: { AUTH_ENABLED: 'false', CONFIG_TELEGRAM_BOT_TOKEN: TOKEN, CONFIG_TELEGRAM_ACTIONS_VIEW: 'true' } });
    expect((await api('admin', '/telegram/settings')).body.authEnabled).toBe(false);
    expect((await api('admin', '/telegram/link')).body).toMatchObject({ available: false, link: null });
    expect((await api('admin', '/telegram/link/start', 'POST', {})).status).toBe(400);
    telegram.push({ message: { message_id: 1, date: Date.now() / 1_000, text: '/decisions', chat: { id: 11, type: 'private' }, from: { id: 11 } } });
    await settle();
    expect(telegram.calls.map((call) => call.method)).not.toContain('sendMessage');
  });

  test('reports another program that uses the bot', async () => {
    const { api, telegram, setUp } = start();
    telegram.overrides.set('getUpdates', () => Response.json({ ok: false, error_code: 409, description: "Conflict: can't use getUpdates method while webhook is active" }, { status: 409 }));
    await setUp({ view: true });
    await vi.waitFor(async () => expect((await api('admin', '/telegram/settings')).body.problem).toBe('webhook'));
    expect(await api('admin', '/telegram/link/start', 'POST', {})).toMatchObject({ status: 409, body: { code: 'BOT_PROBLEM' } });
  });

  test('connects a group topic while all bot actions are off', async () => {
    const { api, setUp, say, telegram, answers } = start();
    await setUp();
    const { body: attempt } = await api('admin', '/telegram/chats/connect', 'POST');
    expect((await api('admin', `/telegram/chats/connect/${attempt.id}`)).body).toEqual({ status: 'waiting', problem: null });
    // Commands stay unanswered: only the code counts.
    telegram.push({ message: { message_id: 1, date: Date.now() / 1_000, text: '/decisions', chat: { id: 11, type: 'private' }, from: { id: 11 } } });
    await settle();
    expect(answers()).toHaveLength(0);
    const answer = await say(11, attempt.command, { chat: { id: -100123, type: 'supergroup', title: 'Ops' }, is_topic_message: true, message_thread_id: 42 });
    expect(answer).toMatchObject({ chat_id: -100123, message_thread_id: 42 });
    expect((await api('admin', `/telegram/chats/connect/${attempt.id}`)).body).toMatchObject({ status: 'connected', chat: { id: '-100123', title: 'Ops', topicId: '42' } });
  });

  test('sends notifications to a destination, and explains failures', async () => {
    const { api, setUp, telegram } = start();
    const channel = (config: object) => api('admin', '/notification-channels', 'POST', { name: 'Ops', type: 'telegram', enabled: true, config });
    expect((await channel({ telegramChatId: 'nope chat' })).status).toBe(400);
    const { body: created } = await channel({ telegramChatId: '-100123', telegramTopicId: '42', telegramSilent: true });
    const send = () => api('admin', `/notification-channels/${created.id}/test`, 'POST');
    expect(JSON.stringify((await send()).body)).toContain('No Telegram bot is set up');

    await setUp();
    await send();
    const { body } = telegram.calls.find((call) => call.method === 'sendMessage')!;
    expect(body).toMatchObject({ chat_id: '-100123', message_thread_id: 42, disable_notification: true, link_preview_options: { is_disabled: true } });
    expect(body.entities).toEqual([{ type: 'bold', offset: 0, length: body.text.indexOf('\n\n') }]);
    expect(body.parse_mode).toBeUndefined();

    telegram.overrides.set('sendMessage', () => Response.json({ ok: false, error_code: 400, description: 'Bad Request: group chat was upgraded to a supergroup chat', parameters: { migrate_to_chat_id: -100999 } }, { status: 400 }));
    expect(JSON.stringify((await send()).body)).toContain('new chat ID: -100999');
  });
});
