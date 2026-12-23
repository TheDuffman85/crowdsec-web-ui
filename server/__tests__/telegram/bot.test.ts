import { afterEach, describe, expect, test, vi } from 'vitest';
import { seedAlert, sampleAlert } from '../app/harness';
import { auditEntries, buttonOf, buttonsOf, cleanUp, settle, start, TOKEN, type Role } from './harness';

afterEach(cleanUp);

const ALL = { view: true, deleteDecisions: true, addDecisions: true, deleteAlerts: true };

describe('Telegram bot actions', () => {
  test('everything is off by default and the bot does not listen', async () => {
    const { api, telegram, users, database, link } = start();
    const { body } = await api('admin', '/telegram/settings');
    expect(body).toMatchObject({
      tokenConfigured: false, settings: { actions: { view: false, deleteDecisions: false, addDecisions: false, deleteAlerts: false }, localExpiryDays: 90, ssoExpiryDays: 90 },
    });
    await api('admin', '/telegram/settings', 'PUT', { botToken: TOKEN });
    link('admin', 11);
    telegram.push({ message: { message_id: 1, date: Date.now() / 1_000, text: '/decisions', chat: { id: 11, type: 'private' }, from: { id: 11 } } });
    await settle();
    expect(telegram.calls.map((call) => call.method)).not.toContain('sendMessage');
    expect((await api('operator', '/telegram/link')).body).toMatchObject({ available: false });
    expect((await api('operator', '/telegram/link/start', 'POST', {})).status).toBe(409);
    expect(database.getTelegramLink(users.admin.id)).not.toBeNull();
  });

  test('changes need viewing to be on as well', async () => {
    const { api, setUp } = start();
    await setUp({ addDecisions: true });
    expect((await api('admin', '/telegram/settings')).body.settings.actions).toEqual({ view: false, deleteDecisions: false, addDecisions: false, deleteAlerts: false });
  });

  test('lists decisions compactly, pages through them, and opens details', async () => {
    const { database, setUp, link, say, tap } = start();
    for (let index = 0; index < 6; index += 1) {
      const id = 100 + index;
      seedAlert(database, sampleAlert({
        id, uuid: `a-${id}`, created_at: new Date(Date.now() - (index + 1) * 60_000).toISOString(),
        source: { ip: `203.0.113.${index}`, value: `203.0.113.${index}`, cn: 'NL' },
        decisions: [{ id, type: 'ban', value: `203.0.113.${index}`, stop_at: new Date(Date.now() + 3 * 3_600_000 + 30_000).toISOString(), origin: 'crowdsec' }],
      }));
    }
    await setUp({ view: true });
    link('read-only', 11);

    const first = await say(11, '/decisions');
    expect(first.text).toContain('<b>Decisions · 1–5 of 7</b>');
    expect(first.text).toContain('1  <code>1.2.3.4</code> · DE · ban ·');
    expect(first.text).toContain('2  <code>203.0.113.0</code> · NL · ban · 3h left\n    ssh-bf → ssh');
    expect(buttonsOf(first)).toEqual(['1', '2', '3', '4', '5', 'Search', '›']);

    const second = await tap(11, first, '›');
    expect(second.message_id).toBe(7);
    expect(second.text).toContain('6–7 of 7');
    expect(buttonsOf(second)).toEqual(['1', '2', '‹', 'Search']);

    const details = await tap(11, second, '1');
    expect(details.text).toContain('<code>203.0.113.4</code>');
    expect(details.text).toContain('Scenario: crowdsecurity/ssh-bf');
    // Deleting is off, so it is not offered.
    expect(buttonsOf(details)).toEqual(['Back']);

    const search = await say(11, '/decisions 203.0.113.3');
    expect(search.text).toContain('1–1 of 1');
    expect((await say(11, '/decisions nothing-here')).text).toBe('Nothing matches “nothing-here”.');
    expect((await say(11, '/decisions (')).text).toContain('isn\'t valid');
  });

  test('searches with a reply', async () => {
    const { setUp, link, say, tap, telegram } = start();
    await setUp({ view: true });
    link('admin', 11);
    const list = await say(11, '/alerts');
    expect(list.text).toContain('<b>Alerts · 1–1 of 1</b>');
    const prompt = await tap(11, list, 'Search');
    expect(prompt.reply_markup.force_reply).toBe(true);
    expect((await say(11, '1.2.3.4')).text).toContain('“1.2.3.4” · 1–1 of 1');
    expect(telegram.calls.some((call) => call.method === 'setMyCommands' && call.body.scope.chat_id === '11')).toBe(true);
  });

  test('escapes text that attackers control', async () => {
    const { database, setUp, link, say } = start();
    seedAlert(database, sampleAlert({ id: 9, uuid: 'x', scenario: '<b>&evil', target: '<a href="tg://x">', events: [], decisions: [] }));
    await setUp({ view: true });
    link('admin', 11);
    const { text } = await say(11, '/alerts');
    expect(text).toContain('&lt;b&gt;&amp;evil');
    expect(text).not.toContain('<a');
  });

  test('deletes one decision after a confirmation, with an audit entry naming Telegram', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { database, setUp, link, say, tap, sendTap, answers, fetchCalls } = start();
    await setUp(ALL);
    link('operator', 11);
    const confirm = await say(11, '/unban 1.2.3.4').then((list) => tap(11, list, '1'));
    expect(confirm.text).toContain('Delete this decision for 1.2.3.4?');
    expect(database.getDecisionById('10')).not.toBeNull();

    const done = await tap(11, confirm, 'Delete');
    expect(done.text).toBe('The decision for 1.2.3.4 was deleted.');
    expect(database.getDecisionById('10')).toBeNull();
    expect(auditEntries(log)).toContainEqual(expect.objectContaining({
      user: 'operator', role: 'operator', source: 'telegram', action: 'decision.delete', decision_ids: ['10'], outcome: 'success',
    }));

    // The same confirmation never runs twice.
    const before = answers().length;
    sendTap(11, buttonOf(confirm, 'Delete'));
    await settle();
    expect(answers()).toHaveLength(before);
    expect(fetchCalls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
  });

  test('names other decisions that keep the address blocked', async () => {
    const { database, setUp, link, say, tap } = start();
    seedAlert(database, sampleAlert({ id: 8, uuid: 'b', decisions: [{ id: 80, type: 'ban', value: '1.2.3.4', stop_at: new Date(Date.now() + 9e6).toISOString(), origin: 'crowdsec' }] }));
    // Only the exact address counts, not one that contains it.
    seedAlert(database, sampleAlert({ id: 7, uuid: 'c', decisions: [{ id: 70, type: 'ban', value: '1.2.3.40', stop_at: new Date(Date.now() + 9e6).toISOString(), origin: 'crowdsec' }] }));
    await setUp(ALL);
    link('admin', 11);
    const list = await say(11, '/unban 1.2.3.4');
    expect(list.text).toContain('1–2 of 2');
    const done = await tap(11, await tap(11, list, '1'), 'Delete');
    expect(done.text).toContain('Other active decisions for this address: 1.');
    expect(buttonsOf(done)).toContain('Show other decisions');
  });

  test('bans after asking for a duration and a confirmation', async () => {
    const { setUp, link, say, tap, fetchCalls } = start();
    await setUp(ALL);
    link('admin', 11);
    const ask = await say(11, '/ban 192.0.2.14 port scan');
    expect(ask.text).toBe('How long should 192.0.2.14 be banned?');
    const confirm = await tap(11, ask, '4h');
    expect(confirm.text).toBe('Ban 192.0.2.14 for 4h?\nReason: port scan');
    expect(fetchCalls.some((call) => call.method === 'POST' && call.url.endsWith('/v1/alerts'))).toBe(false);
    expect((await tap(11, confirm, 'Ban')).text).toBe('192.0.2.14 is banned for 4h.');
    const [added] = fetchCalls.filter((call) => call.method === 'POST' && call.url.endsWith('/v1/alerts'));
    expect(JSON.stringify(added.body)).toContain('"duration":"4h"');
    expect(JSON.stringify(added.body)).toContain('port scan');

    expect((await say(11, '/ban')).text).toContain('Example: /ban 192.0.2.14 4h');
    expect((await say(11, '/ban nonsense')).text).toBe('“nonsense” isn\'t an IP address or range. Nothing was changed.');
    expect((await tap(11, await say(11, '/ban 192.0.2.15 1h'), 'Cancel')).text).toBe('Cancelled. Nothing was changed.');
  });

  test('refuses allowlisted addresses and explains unclear outcomes', async () => {
    let allowlisted = true;
    const { setUp, link, say, tap } = start({
      fetchResolver: (url, init) => {
        if (url.includes('/v1/allowlists/check/')) return Response.json(allowlisted ? { allowlisted: true, reason: 'office' } : { allowlisted: false });
        if (url.endsWith('/v1/alerts') && init?.method === 'POST') return new Response('down', { status: 500 });
        return undefined;
      },
    });
    await setUp(ALL);
    link('admin', 11);
    const refused = await tap(11, await say(11, '/ban 192.0.2.14 1h'), 'Ban');
    expect(refused.text).toContain('192.0.2.14 is on an allowlist. Nothing was changed.');
    expect(refused.text).toContain('office');

    allowlisted = false;
    const unclear = await tap(11, await say(11, '/ban 192.0.2.14 1h'), 'Ban');
    expect(unclear.text).toContain('CrowdSec didn\'t confirm the change.');
    expect((await tap(11, unclear, 'Check now')).text).toContain('no active decision for exactly 192.0.2.14');
  });

  test('deletes an alert after warning about its decisions', async () => {
    const { database, setUp, link, say, tap } = start();
    await setUp(ALL);
    link('admin', 11);
    const details = await tap(11, await say(11, '/alerts'), '1');
    const confirm = await tap(11, details, 'Delete');
    expect(confirm.text).toContain('Its decisions are deleted too.');
    expect((await tap(11, confirm, 'Delete')).text).toContain('The alert for 1.2.3.4 was deleted.');
    expect(database.countAlerts()).toBe(0);
  });

  test.each<[Role, string, string]>([
    ['operator', '/ban 192.0.2.14 1h', 'Your role (Operator) can\'t add decisions. Nothing was changed. Ask an administrator if you need this.'],
    ['read-only', '/ban 192.0.2.14 1h', 'Your role (Read-only) can\'t add decisions. Nothing was changed. Ask an administrator if you need this.'],
    ['read-only', '/unban 1.2.3.4', 'Your role (Read-only) can\'t delete decisions. Nothing was changed. Ask an administrator if you need this.'],
  ])('explains to %s why %s is refused', async (role, command, text) => {
    const { setUp, link, say } = start();
    await setUp(ALL);
    link(role, 11);
    expect((await say(11, command)).text).toBe(text);
  });

  test('explains switched-off actions, view-only links, and read-only mode', async () => {
    const { setUp, link, say, database, users } = start();
    await setUp({ view: true });
    link('admin', 11, false);
    expect((await say(11, '/ban 192.0.2.14 1h')).text).toContain('Adding decisions from Telegram is turned off. Nothing was changed.');
    await setUp({ addDecisions: true });
    expect((await say(11, '/ban 192.0.2.14 1h')).text).toContain('Your Telegram access is view only.');
    database.updateTelegramLink(users.admin.id, { allowChanges: true });
    expect((await say(11, '/ban 192.0.2.14 1h')).text).toBe('Ban 192.0.2.14 for 1h?');
  });

  test('read-only mode blocks administrators', async () => {
    const { setUp, link, say } = start({ env: { PERMISSION_READ_ONLY: 'true', ...configEnv(ALL) } });
    await expect(setUp()).rejects.toThrow('Read-only mode');
    link('admin', 11);
    expect((await say(11, '/ban 192.0.2.14 1h')).text).toBe('The web UI is in read-only mode. Nothing was changed.');
  });

  test('switching an action off or losing the role stops a pending confirmation', async () => {
    const { setUp, link, say, tap, database, users } = start();
    await setUp(ALL);
    link('admin', 11);
    const first = await say(11, '/ban 192.0.2.14 1h');
    await setUp({ addDecisions: false });
    expect((await tap(11, first, 'Ban')).text).toContain('is turned off. Nothing was changed.');
    await setUp({ addDecisions: true });
    const second = await say(11, '/ban 192.0.2.14 1h');
    database.updateAuthUserRole(users.admin.id, 'read-only');
    expect((await tap(11, second, 'Ban')).text).toContain('Your role (Read-only)');
  });

  test('confirmations expire after a minute', async () => {
    const { setUp, link, say, tap, fetchCalls } = start();
    await setUp(ALL);
    link('admin', 11);
    const confirm = await say(11, '/ban 192.0.2.14 1h');
    const now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now + 61_000);
    const expired = await tap(11, confirm, 'Ban');
    expect(expired.text).toBe('This confirmation has expired. Nothing was changed.');
    expect(fetchCalls.some((call) => call.method === 'POST' && call.url.endsWith('/v1/alerts'))).toBe(false);
    expect((await tap(11, expired, 'Try again')).text).toBe('Ban 192.0.2.14 for 1h?');
  });

  test('two users share the bot, and neither can use the other\'s buttons', async () => {
    const { setUp, link, say, sendTap, answers, telegram, database } = start();
    await setUp(ALL);
    link('admin', 11);
    link('operator', 22);
    const confirm = await say(11, '/unban 1.2.3.4');
    expect((await say(22, '/ban 192.0.2.14 1h')).text).toContain('Your role (Operator)');
    const before = answers().length;
    sendTap(22, buttonOf(confirm, '1'));
    await vi.waitFor(() => expect(telegram.calls).toContainEqual(expect.objectContaining({
      method: 'answerCallbackQuery', body: expect.objectContaining({ text: 'These buttons no longer work. Send the command again.' }),
    })));
    expect(answers()).toHaveLength(before);
    expect(database.getDecisionById('10')).not.toBeNull();
  });

  test('commands sent while the bot was offline are not run', async () => {
    const { setUp, link, say } = start();
    await setUp(ALL);
    link('admin', 11);
    await say(11, '/decisions');
    const answer = await say(11, '/ban 192.0.2.14 1h', { date: Math.floor(Date.now() / 1_000) - 600 });
    expect(answer.text).toContain('while the bot was offline');
  });

  test('strangers learn nothing and get one answer a minute; groups get none', async () => {
    const { setUp, link, say, telegram, answers } = start();
    await setUp(ALL);
    link('admin', 11);
    expect((await say(99, '/decisions')).text).toBe('This Telegram account isn\'t connected. Connect it in the web UI under Settings → Profile.');
    const before = answers().length;
    const message = (text: string, chat: object, id: number) => telegram.push({ message: { message_id: 1, date: Date.now() / 1_000, text, chat, from: { id, first_name: 'x' } } });
    message('/decisions', { id: 99, type: 'private' }, 99);
    message('/decisions', { id: -5, type: 'supergroup' }, 11);
    await settle();
    expect(answers()).toHaveLength(before);
  });

  test('disabled users, password resets, and expired links lose access', async () => {
    const { setUp, link, say, database, users } = start();
    await setUp(ALL);
    link('admin', 11);
    link('operator', 22);
    link('read-only', 33);
    database.setAuthUserDisabled(users.operator.id, true);
    expect((await say(22, '/decisions')).text).toContain('Your account can\'t be used right now.');
    database.resetAuthUserPassword(users['read-only'].id, 'new', false);
    expect((await say(33, '/decisions')).text).toContain('isn\'t connected');

    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now + 91 * 86_400_000);
    expect((await say(11, '/decisions')).text).toContain('Telegram access is paused');
    clock.mockRestore();
    // A web sign-in restarts the time.
    database.recordAuthUserLogin(users.admin.id, 'password');
    expect((await say(11, '/decisions')).text).toContain('Decisions ·');
  });

  test('users limited to an instance see and change only that instance', async () => {
    const instances = JSON.stringify([
      { id: 'default', name: 'Paris', lapi: { url: 'http://crowdsec:8080', auth: { type: 'password', username: 'watcher', password: { env: 'PW' } } } },
      { id: 'berlin', name: 'Berlin', lapi: { url: 'http://berlin:8080', auth: { type: 'password', username: 'watcher', password: { env: 'PW' } } } },
    ]);
    const { setUp, link, say, tap, database, users } = start({ env: { CONFIG_INSTANCES: instances, PW: 'secret' } });
    seedAlert(database, sampleAlert({ id: 5, uuid: 'berlin', source: { ip: '5.5.5.5', value: '5.5.5.5' }, decisions: [{ id: 50, type: 'ban', value: '5.5.5.5', stop_at: new Date(Date.now() + 9e6).toISOString(), origin: 'crowdsec' }] }), 'berlin');
    await setUp(ALL);
    link('operator', 22);
    link('admin', 11);
    database.updateAuthUserInstanceScope(users.operator.id, ['default']);
    const list = await say(22, '/decisions');
    expect(list.text).toContain('1–1 of 1');
    expect(list.text).not.toContain('5.5.5.5');
    expect((await say(22, '/unban 5.5.5.5')).text).toContain('no active decision for exactly 5.5.5.5');

    const confirm = await say(11, '/unban 5.5.5.5').then((answer) => tap(11, answer, '1'));
    expect(confirm.text).toContain('Instance: Berlin');
    const choose = await say(11, '/ban 192.0.2.14 1h');
    expect(buttonsOf(choose)).toEqual(['All', 'Paris', 'Berlin']);
    expect((await tap(11, choose, 'Berlin')).text).toContain('Instance: Berlin');
  });

  test('disconnects from Telegram', async () => {
    const { setUp, link, say, tap, database, users, telegram } = start();
    await setUp({ view: true });
    link('admin', 11);
    expect((await tap(11, await say(11, '/disconnect'), 'Disconnect')).text).toContain('no longer has access');
    expect(database.getTelegramLink(users.admin.id)?.ended_reason).toBe('disconnected');
    await vi.waitFor(() => expect(telegram.calls.map((call) => call.method)).toContain('deleteMyCommands'));
  });

  test('limits how fast one user can send commands', async () => {
    const { setUp, link, telegram, answers } = start();
    await setUp({ view: true });
    link('admin', 11);
    for (let index = 0; index < 40; index += 1) {
      telegram.push({ message: { message_id: 1, date: Date.now() / 1_000, text: '/help', chat: { id: 11, type: 'private' }, from: { id: 11 } } });
    }
    await vi.waitFor(() => expect(answers().at(-1)?.body.text).toContain('Too many requests'));
    await settle();
    expect(answers()).toHaveLength(31);
  });

  test('keeps messages when Telegram refuses the web UI address', async () => {
    const { setUp, link, say, telegram } = start();
    await setUp({ view: true }, { webUiUrl: 'https://csw.example.com/crowdsec/' });
    link('admin', 11);
    expect((await say(11, '/help')).reply_markup.inline_keyboard).toEqual([[{ text: 'Open web UI', url: 'https://csw.example.com/crowdsec/' }]]);
    telegram.overrides.set('sendMessage', (body) => (body.reply_markup.inline_keyboard.length
      ? Response.json({ ok: false, error_code: 400, description: 'Bad Request: BUTTON_URL_INVALID' }, { status: 400 }) : undefined));
    await say(11, '/help');
    await vi.waitFor(() => expect(telegram.calls.at(-1)?.body.reply_markup.inline_keyboard).toEqual([]));
  });

  test('uses the language of the linked user', async () => {
    const { setUp, link, say, database, users } = start();
    await setUp({ view: true });
    link('admin', 11);
    database.setUserPreference(users.admin.id, 'language', 'de');
    expect((await say(11, '/decisions')).text).toContain('Entscheidungen · 1–1 von 1');
  });

  test('an alert without an address opens the list instead of searching for nothing', async () => {
    const { setUp, link, say, tap, database } = start();
    await setUp({ view: true }, { webUiUrl: 'https://csw.example.com' });
    link('admin', 11);
    seedAlert(database, { ...sampleAlert(), id: 900, uuid: 'no-address', source: {}, created_at: new Date().toISOString() } as never);
    const list = await say(11, '/alerts');
    const lines = (list.text as string).split('\n').filter((line) => /^\d /.test(line));
    const number = lines.find((line) => line.includes('<code>–</code>'))![0];
    const buttons = (await tap(11, list, number)).reply_markup.inline_keyboard.flat();
    expect(buttons.find((button: any) => button.url).url).toBe('https://csw.example.com/alerts');
  });
});

function configEnv(actions: Record<string, boolean>): Record<string, string> {
  return {
    CONFIG_TELEGRAM_BOT_TOKEN: TOKEN,
    ...Object.fromEntries(Object.entries(actions).map(([key, value]) => [`CONFIG_TELEGRAM_ACTIONS_${key.replace(/[A-Z]/g, (letter) => `_${letter}`).toUpperCase()}`, String(value)])),
  };
}
