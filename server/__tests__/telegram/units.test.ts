import { afterEach, describe, expect, test, vi } from 'vitest';
import { createTelegramApi, callWithRateLimit, TelegramApiError } from '../../telegram/api';
import { formatSpan } from '../../telegram/bot';
import { createTelegramGateway } from '../../telegram/gateway';
import { buildNotificationMessage, describeNotificationError, sendTelegramNotification, truncateText } from '../../telegram/notification';
import { createTelegramService } from '../../telegram/service';
import { createNotificationSecretStore } from '../../notifications/secret-store';
import { cleanUp, start, TOKEN } from './harness';

afterEach(cleanUp);

const notification = { chatId: '1', topicId: '', silent: false, title: 'Title', message: 'Message', test: false };

describe('Telegram API client', () => {
  test('refuses redirects and removes the token from errors', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error(`failed: https://api.telegram.org/bot${TOKEN}/sendMessage`); });
    const api = createTelegramApi({ token: TOKEN, serverUrl: 'https://api.telegram.org', fetchImpl });
    const error = await api.call('sendMessage').catch((cause: Error) => cause) as Error;
    expect(error.message).toContain('[token]');
    expect(error.message).not.toContain(TOKEN);
    expect(fetchImpl.mock.calls[0]).toEqual([expect.any(String), expect.objectContaining({ redirect: 'error' })]);
    expect(() => createTelegramApi({ token: 'a/b', serverUrl: '', fetchImpl })).toThrow('not valid');
  });

  test('waits as long as Telegram asks, at most twice, and repeats nothing else', async () => {
    const wait = vi.fn(async () => {});
    const limited = vi.fn(async () => { throw new TelegramApiError('Too Many Requests', 429, 5); });
    await expect(callWithRateLimit(limited, { retries: 2, wait })).rejects.toThrow('Too Many');
    expect(limited).toHaveBeenCalledTimes(3);
    expect(wait).toHaveBeenCalledWith(5_000);
    const slow = vi.fn(async () => { throw new TelegramApiError('Too Many Requests', 429, 600); });
    await expect(callWithRateLimit(slow, { retries: 2, wait })).rejects.toThrow();
    expect(slow).toHaveBeenCalledTimes(1);
    const broken = vi.fn(async () => { throw new TelegramApiError('timeout', 0); });
    await expect(callWithRateLimit(broken, { retries: 2, wait })).rejects.toThrow();
    expect(broken).toHaveBeenCalledTimes(1);
  });
});

describe('Telegram notifications', () => {
  test('cuts long messages without splitting a character', () => {
    const text = buildNotificationMessage({ ...notification, message: '😀'.repeat(4_000) }).text as string;
    expect(text.length).toBeLessThanOrEqual(4_096);
    expect(() => encodeURIComponent(text)).not.toThrow();
    expect(truncateText('abc', 3)).toBe('abc');
    expect(truncateText('abcd', 3)).toBe('ab…');
  });

  test('a test does not wait for a rate limit', async () => {
    const call = vi.fn(async () => { throw new TelegramApiError('Too Many Requests', 429, 30); });
    const wait = vi.fn(async () => {});
    await expect(sendTelegramNotification({ call, now: Date.now } as never, { ...notification, test: true }, wait)).rejects.toThrow('Try again in 30 seconds');
    expect(wait).not.toHaveBeenCalled();
  });

  test.each([
    [new TelegramApiError('Unauthorized', 401), 'rejected the bot token'],
    [new TelegramApiError('Bad Request: chat not found', 400), 'cannot find this chat'],
    [new TelegramApiError('Forbidden: bot was blocked by the user', 403), 'blocked the bot'],
    [new TelegramApiError('Forbidden: bot was kicked from the supergroup chat', 403), 'may not write in this chat'],
    [new TelegramApiError('Bad Request: message thread not found', 400), 'cannot find this topic'],
  ])('explains %s', (error, text) => {
    expect(describeNotificationError(error)).toContain(text);
  });
});

describe('Telegram gateway', () => {
  const handle = vi.fn(async () => Response.json({ ok: true }));
  const auth = { createTelegramRequestEnv: () => ({}) };
  const link = { user_id: 1, auth_kind: 'local' as const };

  test.each([
    ['POST', '/api/decisions/bulk-delete'],
    ['POST', '/api/decisions/bulk-add'],
    ['DELETE', '/api/decisions/1'],
    ['DELETE', '/api/instances/a/../../auth/users/1'],
    ['GET', '/api/auth/users'],
    ['POST', '/api/cache/clear'],
  ] as const)('refuses %s %s', async (method, path) => {
    await expect(createTelegramGateway({ basePath: '', auth, handle })(link, method, path)).rejects.toThrow('not available');
    expect(handle).not.toHaveBeenCalled();
  });

  test('reports an unknown outcome after a timeout', async () => {
    const gateway = createTelegramGateway({ basePath: '', auth, handle: () => new Promise(() => {}), timeoutMs: 10 });
    expect(await gateway(link, 'POST', '/api/decisions', { body: {} })).toEqual({ status: 0, body: null });
  });

  test('requests from the network cannot pose as a Telegram user', async () => {
    const { controller, link: linkUser } = start();
    linkUser('admin', 11);
    const response = await controller.fetch(new Request('http://localhost/crowdsec/api/decisions'), { userId: 1, kind: 'local', source: 'telegram' } as never);
    expect(response.status).toBe(401);
  });
});

test('formats short time spans', () => {
  expect([30_000, 5 * 60_000, 3 * 3_600_000, 47 * 3_600_000, 50 * 3_600_000].map(formatSpan)).toEqual(['<1m', '5m', '3h', '47h', '2d']);
});

test('reminds a week and a day before access pauses, once each', async () => {
  const { database, link, users } = start();
  link('admin', 11);
  const sent: string[] = [];
  const service = createTelegramService({
    config: { telegram: { serverUrl: 'https://api.telegram.org', botToken: TOKEN, actions: { view: true } }, configEnvironmentOverrides: [], readOnly: false, basePath: '', instances: [] } as never,
    database,
    secretStore: createNotificationSecretStore('key'),
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.text) sent.push(body.text);
      return Response.json({ ok: true, result: {} });
    },
    auth: { enabled: true, getTelegramSession: () => ({}) as never, createTelegramRequestEnv: () => ({}) },
    auditLog: { enabled: false, record: () => {} },
    writeDatabase: async (operation) => operation(),
    handleRequest: () => new Response(),
    isValidIpOrRange: () => true,
  });
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now');
  const at = async (day: number) => {
    clock.mockImplementation(() => now + day * 86_400_000);
    await service.sendReminders();
    await service.sendReminders();
    return sent.length;
  };
  expect(await at(80)).toBe(0);
  expect(await at(84)).toBe(1);
  expect(await at(89.5)).toBe(2);
  expect(await at(91)).toBe(2);
  expect(sent[0]).toMatch(/pauses on \d{4}-\d\d-\d\d/);
  // Signing in starts over; a limit no longer than the reminder is not announced.
  clock.mockRestore();
  database.recordAuthUserLogin(users.admin.id, 'password');
  database.updateTelegramLink(users.admin.id, { maxDays: 1 });
  await service.sendReminders();
  expect(sent).toHaveLength(2);
});
