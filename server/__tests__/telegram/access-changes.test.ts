import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { CrowdsecDatabase } from '../../database';
import { createAuthSessionCookie, sampleAlert, seedAlert } from '../app/harness';
import { auditEntries, buttonOf, cleanUp, settle, start, TOKEN } from './harness';

afterEach(cleanUp);

const ALL = { view: true, deleteDecisions: true, addDecisions: true, deleteAlerts: true };
const ISSUER = 'https://idp.example.com';

const INSTANCES = {
  CONFIG_INSTANCES: JSON.stringify(['default', 'berlin'].map((id) => ({
    id, name: id === 'default' ? 'Paris' : 'Berlin',
    lapi: { url: `http://${id}:8080`, auth: { type: 'password', username: 'watcher', password: { env: 'PW' } } },
  }))),
  PW: 'secret',
};

/** An operator with a list open that shows a Berlin entry. */
async function openBerlin(entity: 'decisions' | 'alerts') {
  const started = start({ env: INSTANCES });
  const { database, setUp, link, say } = started;
  seedAlert(database, sampleAlert({
    id: 5, uuid: 'berlin', scenario: 'secret/berlin-scenario', source: { ip: '5.5.5.5', value: '5.5.5.5' },
    decisions: [{ id: 50, type: 'ban', value: '5.5.5.5', scenario: 'secret/berlin-scenario', stop_at: new Date(Date.now() + 9e6).toISOString(), origin: 'crowdsec' }],
  }), 'berlin');
  await setUp(ALL);
  link('operator', 22);
  const list = await say(22, `/${entity} 5.5.5.5`);
  expect(list.text).toContain('5.5.5.5');
  const revoke = () => database.updateAuthUserInstanceScope(started.users.operator.id, ['default']);
  return { ...started, list, revoke };
}

describe('access that changes while Telegram acknowledges a button', () => {
  /** Taps Ban, and changes something before Telegram confirms that it received the answer. */
  async function banWhile(change: (started: ReturnType<typeof start>) => void) {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const started = start();
    const { setUp, link, say, tap, telegram } = started;
    await setUp(ALL);
    link('admin', 11);
    const confirm = await say(11, '/ban 192.0.2.14 1h');
    telegram.overrides.set('answerCallbackQuery', () => { change(started); return undefined; });
    const answer = await tap(11, confirm, 'Ban');
    expect(auditEntries(log).filter((entry) => entry.action === 'decision.add')).toEqual([]);
    return answer.text as string;
  }

  test('nothing runs after a disconnect', async () => {
    expect(await banWhile(({ database, users }) => database.endTelegramLink(users.admin.id, 'disconnected'))).toContain("isn't connected");
  });

  test('nothing runs after changes were switched off, or the role was lost', async () => {
    expect(await banWhile(({ database, users }) => database.updateTelegramLink(users.admin.id, { allowChanges: false }))).toContain('view only');
    cleanUp();
    expect(await banWhile(({ database, users }) => database.updateAuthUserRole(users.admin.id, 'operator'))).toContain("can't add decisions");
  });

  test('a new connection does not inherit the buttons of the previous one', async () => {
    expect(await banWhile(({ database, users }) => {
      database.saveTelegramLink({ userId: users.admin.id, telegramUserId: '11', name: 'x', username: null, authKind: 'local' });
      (database as any).db.prepare("UPDATE telegram_links SET linked_at = '2030-01-01T00:00:00.000Z', allow_changes = 1").run();
    })).toContain('no longer work');
  });

  test('a list that was loading is not shown after a disconnect', async () => {
    const { setUp, link, say, database, users } = start();
    await setUp(ALL);
    link('admin', 11);
    const original = database.getTelegramLinkByAccount.bind(database);
    let reads = 0;
    vi.spyOn(database, 'getTelegramLinkByAccount').mockImplementation((id) => {
      reads += 1;
      // The first read opens the conversation, the second one follows the request.
      if (reads === 2) database.endTelegramLink(users.admin.id, 'disconnected');
      return original(id);
    });
    const answer = await say(11, '/decisions');
    expect(answer.text).not.toContain('1.2.3.4');
    expect(answer.text).toContain("isn't connected");
  });
});

describe('a bot that is removed or replaced', () => {
  test('a pending ban does not run', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { api, setUp, link, say, sendTap, telegram, answers } = start();
    await setUp(ALL);
    link('admin', 11);
    const confirm = await say(11, '/ban 192.0.2.14 1h');
    telegram.overrides.set('answerCallbackQuery', async () => {
      expect((await api('admin', '/telegram/settings', 'PUT', { botToken: '' })).status).toBe(200);
      return undefined;
    });
    const before = answers().length;
    sendTap(11, buttonOf(confirm, 'Ban'));
    await vi.waitFor(() => expect(auditEntries(log).filter((entry) => entry.action === 'telegram.settings-update')).toHaveLength(2));
    await settle();
    expect(auditEntries(log).filter((entry) => entry.action === 'decision.add')).toEqual([]);
    expect(answers()).toHaveLength(before);

    // Adding the same bot again does not bring its old buttons back.
    telegram.overrides.clear();
    await setUp(ALL);
    sendTap(11, buttonOf(confirm, 'Ban'));
    await vi.waitFor(() => expect(telegram.calls.at(-1)?.body.text).toContain('no longer work'));
    expect(auditEntries(log).filter((entry) => entry.action === 'decision.add')).toEqual([]);
  });

  test('waiting messages are not sent through it', async () => {
    const { api, setUp, link, say, telegram, answers } = start();
    await setUp(ALL);
    link('admin', 11);
    telegram.overrides.set('sendMessage', async () => {
      await api('admin', '/telegram/settings', 'PUT', { botToken: '' });
      return Response.json({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 1 } }, { status: 429 });
    });
    await say(11, '/decisions');
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(answers()).toHaveLength(1);
  });
});

test('a list is not sent again after a disconnect during a rate limit', async () => {
  const { setUp, link, say, telegram, answers, database, users } = start();
  await setUp(ALL);
  link('admin', 11);
  telegram.overrides.set('sendMessage', () => {
    telegram.overrides.clear();
    database.endTelegramLink(users.admin.id, 'disconnected');
    return Response.json({ ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 1 } }, { status: 429 });
  });
  expect((await say(11, '/decisions')).text).toContain('1.2.3.4');
  await vi.waitFor(() => expect(answers()).toHaveLength(2), { timeout: 3_000 });
  expect(answers()[1].body.text).toContain("isn't connected");
});

test('saving a new token keeps what another administrator changed meanwhile', async () => {
  const { api, setUp, telegram } = start();
  await setUp(ALL);
  telegram.overrides.set('getMe', async () => {
    telegram.overrides.clear();
    expect((await api('admin', '/telegram/settings', 'PUT', { actions: { addDecisions: false } })).status).toBe(200);
    return undefined;
  });
  const saved = await api('admin', '/telegram/settings', 'PUT', { botToken: `${TOKEN}x`, ssoExpiryDays: 30 });
  expect(saved).toMatchObject({ status: 200, body: { settings: { actions: { view: true, addDecisions: false }, ssoExpiryDays: 30 } } });
  expect((await api('admin', '/telegram/settings')).body.settings.actions.addDecisions).toBe(false);
});

test('counts and pages through more decisions on one address than one request returns', async () => {
  const { database, setUp, link, say, tap } = start();
  const stopAt = new Date(Date.now() + 9e6).toISOString();
  const bans = (value: string, from: number, count: number) => Array.from({ length: count }, (_, index) => ({ id: from + index, type: 'ban', value, stop_at: stopAt, origin: 'crowdsec' }));
  seedAlert(database, sampleAlert({ id: 9, uuid: 'many', source: { ip: '2001:DB8::1', value: '2001:DB8::1' }, decisions: bans('2001:DB8::1', 1_000, 201) }));
  seedAlert(database, sampleAlert({ id: 10, uuid: 'range', source: { ip: '10.0.0.1', value: '10.0.0.1' }, decisions: [...bans('10.0.0.0/8', 2_000, 1), ...bans('10.0.0.1', 2_001, 1)] }));
  await setUp(ALL);
  link('admin', 11);
  const list = await say(11, '/unban 2001:db8::1');
  expect(list.text).toContain('1–5 of 201');
  expect((await tap(11, list, '›')).text).toContain('6–10 of 201');
  const done = await tap(11, await say(11, '/unban 2001:db8::1').then((answer) => tap(11, answer, '1')), 'Delete');
  expect(done.text).toContain('Other active decisions for this address: 200.');
  // A range finds the decision on that range, not the addresses in it.
  expect((await say(11, '/unban 10.0.0.0/8')).text).toContain('1–1 of 1');
});

describe('buttons for an instance the user can no longer access', () => {
  test.each(['decisions', 'alerts'] as const)('%s details stay hidden', async (entity) => {
    const { list, revoke, tap } = await openBerlin(entity);
    revoke();
    const answer = await tap(22, list, '1');
    expect(answer.text).toContain('no longer work');
    expect(JSON.stringify(answer)).not.toMatch(/berlin|5\.5\.5\.5/i);
  });

  test('so does the question before deleting', async () => {
    const { list, revoke, tap } = await openBerlin('decisions');
    const detail = await tap(22, list, '1');
    revoke();
    expect(JSON.stringify(await tap(22, detail, 'Delete'))).not.toMatch(/berlin|5\.5\.5\.5/i);
  });

  test('a pending confirmation deletes nothing and names nothing', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { list, revoke, tap } = await openBerlin('decisions');
    const confirm = await tap(22, await tap(22, list, '1'), 'Delete');
    expect(confirm.text).toContain('5.5.5.5');
    revoke();
    expect(JSON.stringify(await tap(22, confirm, 'Delete'))).not.toMatch(/berlin|5\.5\.5\.5/i);
    expect(auditEntries(log).filter((entry) => String(entry.action).startsWith('decision.'))).toEqual([]);
  });
});

describe('an account with a local and an SSO sign-in of different roles', () => {
  /** One account whose two sign-ins have different roles, connected through one of them. */
  async function mixed(authKind: 'local' | 'sso') {
    const started = start({ env: { AUTH_OIDC_ISSUER_URL: ISSUER, AUTH_OIDC_CLIENT_ID: 'ui', AUTH_OIDC_CLIENT_SECRET: 'secret' } });
    const { database, users, setUp } = started;
    await setUp(ALL);
    const { id } = users['read-only'];
    database.linkOidcIdentity(id, { username: 'alice', role: 'admin', issuer: ISSUER, subject: 'alice' }, 'verified');
    database.saveTelegramLink({ userId: id, telegramUserId: '33', name: 'Alice', username: null, authKind });
    database.updateTelegramLink(id, { maxDays: 7 });
    const row = database.getAuthUserById(id)!;
    const cookies = {
      local: createAuthSessionCookie(database, { userId: id, username: 'read-only', role: 'read-only', authMethod: 'password', sessionVersion: row.session_version }),
      sso: createAuthSessionCookie(database, {
        userId: id, username: 'read-only', role: 'admin', authMethod: 'oidc', sessionVersion: row.session_version,
        oidcSessionVersion: row.oidc_session_version ?? undefined, oidcLogoutVersion: database.getOidcLogoutVersion(ISSUER, 'alice'),
      }),
    };
    const as = (kind: 'local' | 'sso') => (path: string, method?: string, body?: unknown) => {
      users['read-only'].cookie = cookies[kind];
      return started.api('read-only', path, method, body);
    };
    return { ...started, id, as };
  }

  test.each([['sso', 'local', 'SSO_REQUIRED'], ['local', 'sso', 'LOCAL_REQUIRED']] as const)(
    'a connection made with %s gets no more access from a %s session',
    async (made, other, code) => {
      const { as, database, id } = await mixed(made);
      const patch = (kind: 'local' | 'sso', body: object) => as(kind)('/telegram/link', 'PATCH', body);
      for (const body of [{ allowChanges: true }, { maxDays: 30 }, { maxDays: null }, { maxDays: 3_650 }]) {
        expect(await patch(other, body), JSON.stringify(body)).toMatchObject({ status: 409, body: { code } });
      }
      expect(database.getTelegramLink(id)).toMatchObject({ allow_changes: 0, max_days: 7 });
      // The matching sign-in may, and either one may take access away.
      expect((await patch(made, { allowChanges: true, maxDays: 30 })).status).toBe(200);
      expect((await patch(other, { allowChanges: false, maxDays: 7 })).status).toBe(200);
      expect(database.getTelegramLink(id)).toMatchObject({ allow_changes: 0, max_days: 7 });
    },
  );

  test.each([['sso', 'local', 'SSO_REQUIRED'], ['local', 'sso', 'LOCAL_REQUIRED']] as const)(
    'an expired connection made with %s is not renewed by a %s sign-in',
    async (made, other, code) => {
      const { as, database, id } = await mixed(made);
      const expired = '2026-01-01T00:00:00.000Z';
      (database as any).db.prepare('UPDATE telegram_links SET last_sign_in_at = ?').run(expired);
      expect((await as(other)('/telegram/link')).body).toMatchObject({ signIn: other, link: { signIn: made, expired: true } });
      expect(await as(other)('/telegram/link', 'PATCH', { renew: true })).toMatchObject({ status: 409, body: { code } });
      database.recordAuthUserLogin(id, other === 'sso' ? 'oidc' : 'password');
      expect(database.getTelegramLink(id)?.last_sign_in_at).toBe(expired);
      database.recordAuthUserLogin(id, made === 'sso' ? 'oidc' : 'passkey');
      expect((await as(other)('/telegram/link')).body.link.expired).toBe(false);
    },
  );

  test('the bot names the sign-in that an expired connection needs', async () => {
    const { say, database } = await mixed('local');
    (database as any).db.prepare("UPDATE telegram_links SET last_sign_in_at = '2026-01-01T00:00:00.000Z'").run();
    expect((await say(33, '/decisions')).text).toContain('You connected with your password or a passkey.');
  });

  test('an SSO connection ends with its identity provider', async () => {
    const { say, database, as } = await mixed('sso');
    const shown = async () => (await as('local')('/telegram/link')).body.link;
    expect(await shown()).toMatchObject({ valid: true });
    expect((await say(33, '/ban 192.0.2.14 1h')).text).toContain('view only');
    (database as any).db.prepare("UPDATE auth_users SET oidc_issuer = 'https://old.example.com' WHERE oidc_issuer IS NOT NULL").run();
    expect((await say(33, '/ban 192.0.2.14 1h')).text).toContain("can't be used right now");
    expect(await shown()).toMatchObject({ valid: false, expired: false });
  });

  test('a link started with SSO cannot be finished by a local session', async () => {
    const { as, say, database, id } = await mixed('local');
    const { body: attempt } = await as('sso')('/telegram/link/start', 'POST', {});
    await say(44, `/start ${new URL(attempt.url).searchParams.get('start')}`);
    const confirm = `/telegram/link/attempts/${attempt.id}/confirm`;
    expect(await as('local')(confirm, 'POST', { accountId: '44' })).toMatchObject({ status: 409, body: { code: 'LINK_EXPIRED' } });
    expect(database.getTelegramLink(id)).toMatchObject({ telegram_user_id: '33', auth_kind: 'local' });
    expect((await as('sso')(confirm, 'POST', { accountId: '44' })).status).toBe(200);
  });
});

test('an authenticator seed from the application config is asked for', async () => {
  const { api, setUp } = start({ env: { AUTH_TOTP_SEED: 'NB2W45DFOIZGS3THNB2W45DFOIZGS3TH' } });
  await setUp({ view: true });
  expect((await api('admin', '/telegram/link')).body.totpEnabled).toBe(true);
});

test('the bot settings survive a rebuilt cache', () => {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'telegram-settings-'));
  try {
    const before = new CrowdsecDatabase({ dataDir });
    before.setMeta('telegram_settings', 'saved');
    before.close();
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${before.cachePath}${suffix}`, { force: true });
    const after = new CrowdsecDatabase({ dataDir });
    expect(after.getMeta('telegram_settings')?.value).toBe('saved');
    after.close();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});
