import { vi, type MockInstance } from 'vitest';
import type { TelegramActions } from '../../../shared/telegram';
import { createAuthSessionCookie, createController, destroyTempDir, sampleAlert, seedAlert } from '../app/harness';

export const TOKEN = '123456789:AAabcdefghijklmnopqrstuvwxyz0123456';
const API = 'http://localhost/crowdsec/api';

export type Role = 'admin' | 'operator' | 'read-only';
type Started = ReturnType<typeof createController>;
type ControllerOptions = NonNullable<Parameters<typeof createController>[0]>;

export interface BotCall { method: string; body: any; url: string }

/** A Telegram server in memory: hands out queued updates and records what the bot sends. */
export function createFakeTelegram() {
  const calls: BotCall[] = [];
  const updates: any[] = [];
  let updateId = 100;
  let messageId = 1_000;
  let release: (() => void) | null = null;
  const overrides = new Map<string, (body: any) => Response | undefined | Promise<Response | undefined>>();

  const respond = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = url.split('/').at(-1)!;
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (method !== 'getUpdates') calls.push({ method, body, url });
    const override = await overrides.get(method)?.(body);
    if (override) return override;
    const ok = (result: unknown) => Response.json({ ok: true, result }, { headers: { date: new Date().toUTCString() } });
    if (method === 'getMe') return ok({ id: 1, is_bot: true, first_name: 'Test', username: 'csw_test_bot' });
    if (method === 'getUpdates') {
      // Like Telegram, delivers an update again until a request with a higher offset confirms it.
      while (body.offset !== undefined && updates.length > 0 && updates[0].update_id < body.offset) updates.shift();
      if (updates.length === 0 && body.timeout > 0) {
        await new Promise<void>((resolve, reject) => {
          release = resolve;
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      }
      return ok(updates.slice(0, 100));
    }
    if (method === 'sendMessage') return ok({ message_id: messageId += 1 });
    return ok(true);
  };
  const resolver = (url: string, init?: RequestInit) => url.startsWith('https://api.telegram.org/') ? respond(url, init) : undefined;
  const push = (update: object) => {
    updates.push({ update_id: updateId += 1, ...update });
    release?.();
    release = null;
  };
  return { calls, overrides, resolver, push };
}

export type FakeTelegram = ReturnType<typeof createFakeTelegram>;

let started: Started | null = null;

export function cleanUp(): void {
  started?.controller.stopBackgroundTasks();
  started?.database.close();
  started = null;
  destroyTempDir();
  vi.restoreAllMocks();
}

export function start(options: { env?: Record<string, string | undefined> } & Omit<ControllerOptions, 'env'> = {}) {
  const telegram = createFakeTelegram();
  const create = (overrides: ControllerOptions = {}) => createController({
    ...options,
    ...overrides,
    env: { AUTH_ENABLED: 'true', ...options.env, ...overrides.env },
    initialCacheState: { isInitialized: true, isComplete: true, lastUpdate: new Date().toISOString() },
    notificationFetchResolver: telegram.resolver,
  });
  started = create();
  const { database } = started;
  let { controller } = started;
  seedAlert(database, sampleAlert());
  const users = {} as Record<Role, { id: number; cookie: string }>;
  for (const role of ['admin', 'operator', 'read-only'] as const) {
    const id = database.createAuthUser({ username: role, passwordHash: 'hash', role, authProvider: 'password' });
    users[role] = { id, cookie: createAuthSessionCookie(database, { userId: id, username: role, role, authMethod: 'password' }) };
  }
  controller.startBackgroundTasks();
  /** Starts the application again with the same database, optionally with another configuration. */
  const restart = (env: Record<string, string | undefined> = {}) => {
    controller.stopBackgroundTasks();
    started = create({ database, env });
    ({ controller } = started);
    controller.startBackgroundTasks();
  };

  const api = async (role: Role, path: string, method = 'GET', body?: unknown) => {
    const response = await controller.fetch(new Request(`${API}${path}`, {
      method,
      headers: { cookie: users[role].cookie, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }));
    return { status: response.status, body: await response.json() as any };
  };
  const setUp = async (actions: Partial<TelegramActions> = {}, settings: Record<string, unknown> = {}) => {
    const result = await api('admin', '/telegram/settings', 'PUT', { botToken: TOKEN, actions, ...settings });
    if (result.status !== 200) throw new Error(JSON.stringify(result.body));
  };
  /** Links a Telegram account in the database, without the browser steps. */
  const link = (role: Role, telegramId: number, allowChanges = true) => {
    database.saveTelegramLink({ userId: users[role].id, telegramUserId: String(telegramId), name: `${role} on Telegram`, username: null, authKind: 'local' });
    database.updateTelegramLink(users[role].id, { allowChanges });
  };

  /** Sends a message as a Telegram user and returns the next answer of the bot. */
  const answers = () => telegram.calls.filter((call) => ['sendMessage', 'editMessageText'].includes(call.method));
  const nextAnswer = async (before: number): Promise<any> => {
    await vi.waitFor(() => { if (answers().length <= before) throw new Error('The bot has not answered'); }, { timeout: 5_000 });
    return answers()[before].body;
  };
  const say = async (telegramId: number, text: string, message: Record<string, unknown> = {}) => {
    const before = answers().length;
    telegram.push({ message: {
      message_id: 1, date: Math.floor(Date.now() / 1_000), text,
      chat: { id: telegramId, type: 'private' }, from: { id: telegramId, first_name: 'Test', language_code: 'en' }, ...message,
    } });
    return nextAnswer(before);
  };
  const sendTap = (telegramId: number, data: string) => telegram.push({ callback_query: {
    id: 'q', data, from: { id: telegramId, first_name: 'Test', language_code: 'en' },
    message: { message_id: 7, date: 0, chat: { id: telegramId, type: 'private' } },
  } });
  const tap = async (telegramId: number, answer: any, label: string) => {
    const before = answers().length;
    sendTap(telegramId, buttonOf(answer, label));
    return nextAnswer(before);
  };
  return { ...started, restart, telegram, users, api, setUp, link, say, tap, sendTap, answers };
}

export function buttonsOf(answer: any): string[] {
  return (answer.reply_markup?.inline_keyboard ?? []).flat().map((button: any) => button.text);
}

export function buttonOf(answer: any, label: string): string {
  const button = answer.reply_markup.inline_keyboard.flat().find((candidate: any) => candidate.text === label);
  if (!button) throw new Error(`No button "${label}" in ${JSON.stringify(answer.reply_markup)}`);
  return button.callback_data;
}

/** Lets everything the bot is doing finish, to check that it stayed silent. */
export function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 150));
}

export function auditEntries(logSpy: MockInstance): Array<Record<string, unknown>> {
  return logSpy.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('[audit] '))
    .map((line) => JSON.parse(line.slice('[audit] '.length)) as Record<string, unknown>);
}
