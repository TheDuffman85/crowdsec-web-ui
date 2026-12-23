import crypto from 'node:crypto';
import {
  TELEGRAM_ACTIONS,
  type TelegramAccount, type TelegramAuthKind, type TelegramBotProblem, type TelegramConnectStart, type TelegramConnectStatus,
  type TelegramConnectedChat, type TelegramLinkAttempt, type TelegramLinkStart, type TelegramLinkSummary, type TelegramSettings,
} from '../../shared/telegram';
import type { DashboardAuth } from '../app-auth';
import type { AuditLogger } from '../audit-log';
import type { RuntimeConfig } from '../config';
import type { CrowdsecDatabase, TelegramLinkRow } from '../database';
import type { NotificationSecretStore } from '../notifications/secret-store';
import type { DatabaseWrite } from '../sync-worker-client';
import { getLinkExpiry, getLinkLimitDays, requiredSignIn } from './access';
import { TelegramApiError, createTelegramApi, telegramDisplayName, type TelegramApi, type TelegramMessage, type TelegramUpdate, type TelegramUser } from './api';
import { createTelegramBot, type TelegramBot } from './bot';
import { createTelegramGateway } from './gateway';
import { sendTelegramNotification, type TelegramNotification } from './notification';
import { TelegramSettingsError, createTelegramSettingsStore } from './settings';

const CODE_LIFETIME_MS = 5 * 60_000;
const MAX_CODES = 200;
const POLL_SECONDS = 50;
const MAX_BACKOFF_MS = 60_000;
const REMINDER_INTERVAL_MS = 60 * 60_000;
const REMINDER_DAYS = [1, 7];
const DAY_MS = 24 * 60 * 60_000;

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface ChatCode {
  code: string;
  userId: number;
  expiresAt: number;
  chat: TelegramConnectedChat | null;
}

interface LinkCode {
  code: string;
  userId: number;
  kind: TelegramAuthKind;
  expiresAt: number;
  account: TelegramAccount | null;
  language?: string;
}

export interface TelegramServiceOptions {
  config: Pick<RuntimeConfig, 'telegram' | 'configEnvironmentOverrides' | 'readOnly' | 'basePath' | 'instances'>;
  database: CrowdsecDatabase;
  secretStore: NotificationSecretStore;
  fetchImpl: FetchLike;
  auth: Pick<DashboardAuth, 'enabled' | 'getTelegramSession' | 'createTelegramRequestEnv'>;
  auditLog: AuditLogger;
  writeDatabase: DatabaseWrite;
  handleRequest: (request: Request, env: object) => Response | Promise<Response>;
  isValidIpOrRange: (value: string) => boolean;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface TelegramService {
  start: () => void;
  stop: () => void;
  settings: () => TelegramSettings;
  managed: ReturnType<typeof createTelegramSettingsStore>['managed'];
  status: () => { tokenConfigured: boolean; botUsername: string | null; problem: TelegramBotProblem | null };
  updateSettings: (input: unknown) => Promise<{ changed: string[] }>;
  sendNotification: (notification: TelegramNotification) => Promise<void>;
  startChatConnect: (userId: number) => Promise<TelegramConnectStart>;
  getChatConnect: (userId: number, id: string) => TelegramConnectStatus;
  cancelChatConnect: (userId: number, id: string) => void;
  /** Whether users can link Telegram accounts at all. */
  linkingAvailable: () => boolean;
  startLink: (userId: number, kind: TelegramAuthKind) => Promise<TelegramLinkStart>;
  getLinkAttempt: (userId: number, id: string) => TelegramLinkAttempt;
  /** Returns the linked account, or why it could not be linked. */
  confirmLink: (userId: number, id: string, telegramUserId: string, kind: TelegramAuthKind) => Promise<TelegramAccount | 'expired' | 'changed' | 'taken'>;
  describeLink: (userId: number) => TelegramLinkSummary | null;
  limitDays: (kind: TelegramAuthKind) => number | null;
  linkChanged: (userId: number) => void;
  disconnect: (link: TelegramLinkRow) => Promise<boolean>;
  sendReminders: () => Promise<void>;
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    signal?.addEventListener('abort', done);
  });
}

function classifyProblem(error: unknown): TelegramBotProblem {
  if (!(error instanceof TelegramApiError)) return 'network';
  if (error.code === 401 || error.code === 404) return 'token';
  if (error.code === 409) return /webhook/i.test(error.message) ? 'webhook' : 'conflict';
  return 'network';
}

function sameCode(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Owns the bot: its settings, the connection to Telegram, connect codes, links, and notifications. */
export function createTelegramService(options: TelegramServiceOptions): TelegramService {
  const { config, database, auth, auditLog, writeDatabase } = options;
  const pause = options.wait ?? wait;
  const store = createTelegramSettingsStore({ config, database, secretStore: options.secretStore });
  const gateway = createTelegramGateway({ basePath: config.basePath, auth, handle: options.handleRequest });
  const chatCodes = new Map<string, ChatCode>();
  const linkCodes = new Map<string, LinkCode>();

  interface Connection {
    token: string;
    api: TelegramApi;
    bot: TelegramBot;
    username: string | null;
    /** Set once the bot was removed or replaced. Nothing runs or is sent through it after that. */
    closed: boolean;
  }
  let connection: Connection | null = null;
  let polling: AbortController | null = null;
  let problem: TelegramBotProblem | null = null;
  let started = false;
  let reminderTimer: ReturnType<typeof setInterval> | null = null;

  const settings = () => store.get();
  const botActionsOn = () => auth.enabled && settings().actions.view;

  function connect(token: string): Connection {
    const client = createTelegramApi({ token, serverUrl: config.telegram.serverUrl, fetchImpl: options.fetchImpl });
    const api: TelegramApi = {
      now: client.now,
      call: async (...args) => {
        if (created.closed) throw new TelegramApiError('The bot was removed or replaced', 0);
        return client.call(...args);
      },
    };
    const created: Connection = {
      token,
      api,
      username: null,
      closed: false,
      bot: createTelegramBot({
        api,
        isActive: () => !created.closed,
        botUsername: () => created.username,
        settings: () => (auth.enabled ? settings() : { ...settings(), actions: { view: false, deleteDecisions: false, addDecisions: false, deleteAlerts: false } }),
        database,
        auth,
        gateway,
        readOnly: config.readOnly,
        instances: config.instances.map(({ id, name }) => ({ id, name })),
        isValidIpOrRange: options.isValidIpOrRange,
        redeemCode: (code, message, language) => redeemCode(created.bot, code, message, language ?? undefined),
        disconnect: async (link) => {
          if (await disconnect(link)) recordForLink(link);
        },
      }),
    };
    return created;
  }

  /** The connection for the configured token; a changed token gets a new one. */
  function current(): Connection | null {
    const token = store.token();
    if (!token) return null;
    if (connection?.token !== token) connection = connect(token);
    return connection;
  }

  async function identify(target: Connection, signal?: AbortSignal): Promise<string> {
    if (target.username) return target.username;
    const me = await target.api.call<TelegramUser>('getMe', {}, { signal });
    if (!me?.username) throw new TelegramApiError('Telegram did not return the name of the bot', 0);
    target.username = me.username;
    return me.username;
  }

  // --- Receiving messages ------------------------------------------------------------------------

  const prune = (codes: Map<string, { expiresAt: number }>) => {
    for (const [id, entry] of codes) if (entry.expiresAt <= Date.now()) codes.delete(id);
  };

  /** The bot listens only while something can use it. */
  function isListeningNeeded(): boolean {
    prune(chatCodes);
    return botActionsOn() || [...chatCodes.values()].some((entry) => !entry.chat);
  }

  /** Starts or stops receiving messages and sending reminders, as the settings require. Without a bot, nothing runs. */
  function updateActivity(): void {
    const target = current();
    if (started && target && botActionsOn()) {
      reminderTimer ??= setInterval(() => void sendReminders().catch(() => {}), REMINDER_INTERVAL_MS);
      reminderTimer.unref?.();
    } else if (reminderTimer) {
      clearInterval(reminderTimer);
      reminderTimer = null;
    }
    if (!started || !target || !isListeningNeeded()) {
      polling?.abort();
      polling = null;
      // Only a wrong token matters while nothing listens.
      if (!target || problem !== 'token') problem = null;
      return;
    }
    if (polling) return;
    const controller = new AbortController();
    polling = controller;
    void poll(target, controller).finally(() => {
      if (polling !== controller) return;
      polling = null;
      // Someone may have started connecting a chat while the last request was ending.
      updateActivity();
    });
  }

  async function poll(target: Connection, controller: AbortController): Promise<void> {
    const { signal } = controller;
    let offset: number | undefined;
    let failures = 0;
    while (!signal.aborted && isListeningNeeded()) {
      try {
        await identify(target, signal);
        const updates = await target.api.call<TelegramUpdate[]>('getUpdates', {
          ...(offset === undefined ? {} : { offset }),
          timeout: POLL_SECONDS,
          allowed_updates: ['message', 'callback_query'],
        }, { timeoutMs: (POLL_SECONDS + 15) * 1_000, signal });
        failures = 0;
        problem = null;
        for (const update of Array.isArray(updates) ? updates : []) {
          offset = update.update_id + 1;
          void target.bot.handleUpdate(update);
        }
      } catch (error) {
        if (signal.aborted) return;
        failures += 1;
        const next = classifyProblem(error);
        // One lost connection is normal. After a restart, the previous poll can also linger for a moment.
        if (failures > 1 || next === 'token' || next === 'webhook') {
          if (problem !== next) console.warn(`[telegram] The bot cannot receive messages: ${error instanceof Error ? error.message : String(error)}`);
          problem = next;
        }
        const retryAfter = error instanceof TelegramApiError && error.retryAfter ? error.retryAfter * 1_000 : 0;
        await pause(Math.min(MAX_BACKOFF_MS, Math.max(retryAfter, 1_000 * 2 ** Math.min(failures, 6))), signal);
      }
    }
    // Tells Telegram what was handled, so that it is not delivered again when the bot listens next.
    if (!signal.aborted && offset !== undefined) {
      await target.api.call('getUpdates', { offset, timeout: 0, limit: 1 }).catch(() => {});
    }
  }

  // --- Connect codes -----------------------------------------------------------------------------

  function redeemCode(bot: TelegramBot, code: string, message: TelegramMessage, language?: string): string | null {
    prune(chatCodes);
    prune(linkCodes);
    const chatCode = [...chatCodes.values()].find((entry) => sameCode(entry.code, code));
    if (chatCode) {
      const t = bot.translatorFor(chatCode.userId || null, language);
      if (chatCode.chat) return t('server.telegram.codeInvalid');
      const { chat } = message;
      chatCode.chat = {
        id: String(chat.id),
        title: (chat.title || (message.from && chat.type === 'private' ? telegramDisplayName(message.from) : '') || String(chat.id)).slice(0, 128),
        topicId: message.is_topic_message && message.message_thread_id ? String(message.message_thread_id) : null,
      };
      return t('server.telegram.chatConnected');
    }
    // Personal links never work in groups, where others could press the button first.
    if (message.chat.type !== 'private' || !message.from || message.from.is_bot) return null;
    const linkCode = botActionsOn() ? [...linkCodes.values()].find((entry) => sameCode(entry.code, code)) : undefined;
    if (!linkCode) return botActionsOn() ? bot.translatorFor(null, language)('server.telegram.codeInvalid') : null;
    const t = bot.translatorFor(linkCode.userId, language);
    const account: TelegramAccount = {
      id: String(message.from.id), name: telegramDisplayName(message.from), username: message.from.username ?? null,
    };
    if (linkCode.account && linkCode.account.id !== account.id) return t('server.telegram.codeInvalid');
    linkCode.account = account;
    linkCode.language = language;
    return t('server.telegram.confirmInWebUi');
  }

  function addCode<T extends { userId: number; expiresAt: number }>(codes: Map<string, T>, entry: T): string {
    prune(codes);
    // A new code replaces the user's earlier one.
    for (const [id, existing] of codes) if (existing.userId === entry.userId) codes.delete(id);
    if (codes.size >= MAX_CODES) codes.delete(codes.keys().next().value as string);
    const id = crypto.randomBytes(16).toString('base64url');
    codes.set(id, entry);
    return id;
  }

  async function requireUsername(): Promise<string> {
    const target = current();
    if (!target) throw new TelegramSettingsError('No Telegram bot is set up. Add one under Settings → Integrations.', 409, 'NO_BOT');
    try {
      return await identify(target);
    } catch (error) {
      const kind = classifyProblem(error);
      throw new TelegramSettingsError(
        kind === 'token' ? 'Telegram rejected the bot token. Check it under Settings → Integrations.' : 'Telegram cannot be reached right now. Try again in a moment.',
        409,
        kind === 'token' ? 'INVALID_TOKEN' : 'TELEGRAM_UNREACHABLE',
      );
    }
  }

  const ownEntry = <T extends { userId: number; expiresAt: number }>(codes: Map<string, T>, userId: number, id: string): T | null => {
    const entry = codes.get(id);
    return entry && entry.userId === userId && entry.expiresAt > Date.now() ? entry : null;
  };

  // --- Links -------------------------------------------------------------------------------------

  function recordForLink(link: TelegramLinkRow): void {
    const username = database.getAuthUserById(link.user_id)?.username ?? '';
    // The audit log takes the actor from the request, so this names the linked user, through Telegram.
    auditLog.record({ env: auth.createTelegramRequestEnv(link.user_id, link.auth_kind) }, {
      action: 'user.telegram-unlink', target_user_id: link.user_id, target_username: username, outcome: 'success',
    });
  }

  async function disconnect(link: TelegramLinkRow): Promise<boolean> {
    const ended = await writeDatabase(() => database.endTelegramLink(link.user_id, 'disconnected'));
    if (ended) void current()?.bot.clearCommands(link.telegram_user_id).catch(() => {});
    return ended;
  }

  async function sendReminders(): Promise<void> {
    const target = current();
    if (!target || !botActionsOn()) return;
    for (const { user_id: userId } of database.listActiveTelegramLinks()) {
      // Read again, because sending the earlier ones took time.
      const link = database.getTelegramLink(userId);
      if (!link || link.ended_at || !auth.getTelegramSession(userId, link.auth_kind)) continue;
      const limit = getLinkLimitDays(link, settings());
      const expiry = getLinkExpiry(link, settings());
      if (!expiry || limit === null) continue;
      const left = expiry.getTime() - Date.now();
      if (left <= 0) continue;
      // A limit as short as the reminder itself would announce every link right after the sign-in.
      const due = REMINDER_DAYS.find((days) => left <= days * DAY_MS && limit > days);
      if (due === undefined || (link.reminded_days !== null && link.reminded_days <= due)) continue;
      try {
        const t = target.bot.translatorFor(link.user_id);
        const signIn = requiredSignIn(link, database);
        const text = t('server.telegram.reminder', { date: expiry.toISOString().slice(0, 10) });
        await target.bot.send(link.telegram_user_id, signIn ? `${text}\n\n${t(signIn)}` : text);
      } catch (error) {
        // Someone who blocked the bot gets no reminder; anything else is tried again in an hour.
        if (!(error instanceof TelegramApiError) || error.code !== 403) continue;
      }
      await writeDatabase(() => database.setTelegramLinkReminded(link.user_id, due));
    }
  }

  /** Applies switched actions to the command menu of every linked user. */
  async function syncAllCommands(): Promise<void> {
    const target = current();
    if (!target) return;
    for (const link of database.listActiveTelegramLinks()) await target.bot.syncCommands(link).catch(() => {});
  }

  return {
    start() {
      if (started) return;
      started = true;
      const target = current();
      if (target) {
        updateActivity();
        // Shows a wrong token in Settings even while nothing needs the bot to listen.
        if (!polling) void identify(target).catch((error) => { problem = classifyProblem(error); });
      }
    },
    stop() {
      started = false;
      polling?.abort();
      polling = null;
      if (reminderTimer) clearInterval(reminderTimer);
      reminderTimer = null;
    },
    settings,
    managed: store.managed,
    status: () => ({ tokenConfigured: store.token() !== null, botUsername: current()?.username ?? null, problem }),
    async updateSettings(input) {
      const requested = store.prepare(input);
      if (requested.token && requested.token !== store.token()) {
        const candidate = connect(requested.token);
        try {
          await identify(candidate);
        } catch (error) {
          throw classifyProblem(error) === 'token'
            ? new TelegramSettingsError('Telegram rejected this token. Copy it again from @BotFather.', 400, 'INVALID_TOKEN')
            : new TelegramSettingsError(`Telegram could not be reached to check the token. Nothing was saved. ${error instanceof Error ? error.message : ''}`.trim(), 409, 'TELEGRAM_UNREACHABLE');
        }
      }
      const { changed, tokenChanged } = await writeDatabase(() => {
        const before = settings();
        const tokenBefore = store.token();
        // Applied to the settings as they are now: checking the token took time, in which another
        // administrator may have changed something else.
        store.save(store.prepare(input));
        const after = settings();
        const newToken = store.token() !== tokenBefore;
        if (newToken && connection) {
          connection.closed = true;
          connection = null;
        }
        return {
          tokenChanged: newToken,
          changed: [
            ...(newToken ? ['botToken'] : []),
            ...TELEGRAM_ACTIONS.filter((action) => after.actions[action] !== before.actions[action]),
            ...(['localExpiryDays', 'ssoExpiryDays', 'webUiUrl'] as const).filter((key) => after[key] !== before[key]),
          ],
        };
      });
      if (tokenChanged) {
        polling?.abort();
        polling = null;
        problem = null;
        chatCodes.clear();
        linkCodes.clear();
        const target = current();
        if (target) await identify(target).catch((error) => { problem = classifyProblem(error); });
      }
      if (!botActionsOn()) linkCodes.clear();
      updateActivity();
      if (changed.length > 0) void syncAllCommands();
      return { changed };
    },
    async sendNotification(notification) {
      const target = current();
      if (!target) throw new Error('No Telegram bot is set up. Add one under Settings → Integrations.');
      await sendTelegramNotification(target.api, notification, options.wait);
    },
    async startChatConnect(userId) {
      const username = await requireUsername();
      const code = crypto.randomBytes(16).toString('base64url');
      const expiresAt = Date.now() + CODE_LIFETIME_MS;
      const id = addCode(chatCodes, { code, userId, expiresAt, chat: null });
      updateActivity();
      return {
        id,
        expiresAt: new Date(expiresAt).toISOString(),
        privateUrl: `https://t.me/${username}?start=${code}`,
        groupUrl: `https://t.me/${username}?startgroup=${code}`,
        command: `/connect@${username} ${code}`,
      };
    },
    getChatConnect(userId, id) {
      const entry = ownEntry(chatCodes, userId, id);
      if (!entry) return { status: 'expired', problem };
      return entry.chat ? { status: 'connected', chat: entry.chat, problem: null } : { status: 'waiting', problem };
    },
    cancelChatConnect(userId, id) {
      if (ownEntry(chatCodes, userId, id)) chatCodes.delete(id);
      updateActivity();
    },
    linkingAvailable: () => botActionsOn() && store.token() !== null,
    async startLink(userId, kind) {
      const username = await requireUsername();
      if (problem) {
        throw new TelegramSettingsError('The Telegram bot cannot receive messages right now. Ask an administrator to check Settings → Integrations.', 409, 'BOT_PROBLEM');
      }
      const code = crypto.randomBytes(16).toString('base64url');
      const expiresAt = Date.now() + CODE_LIFETIME_MS;
      const id = addCode(linkCodes, { code, userId, kind, expiresAt, account: null });
      return { id, url: `https://t.me/${username}?start=${code}`, expiresAt: new Date(expiresAt).toISOString() };
    },
    getLinkAttempt(userId, id) {
      const entry = ownEntry(linkCodes, userId, id);
      if (!entry) return { status: 'expired' };
      return entry.account ? { status: 'confirm', account: entry.account } : { status: 'waiting' };
    },
    async confirmLink(userId, id, telegramUserId, confirmedWith) {
      const entry = ownEntry(linkCodes, userId, id);
      // The link gets the role of the sign-in that started it, so the same one has to finish it.
      if (!entry?.account || entry.kind !== confirmedWith) return 'expired';
      const { account, kind, language } = entry;
      // Only the account the page showed can be linked.
      if (account.id !== telegramUserId) return 'changed';
      linkCodes.delete(id);
      const previous = database.getTelegramLink(userId);
      const saved = await writeDatabase(() => database.saveTelegramLink({
        userId, telegramUserId: account.id, name: account.name, username: account.username, authKind: kind,
      }));
      if (!saved) return 'taken';
      const target = current();
      if (target) {
        if (previous && previous.telegram_user_id !== account.id) void target.bot.clearCommands(previous.telegram_user_id).catch(() => {});
        void (async () => {
          await target.bot.syncCommands(database.getTelegramLink(userId)!, language);
          await target.bot.send(account.id, target.bot.translatorFor(userId, language)('server.telegram.linked'));
        })().catch(() => {});
      }
      return account;
    },
    describeLink(userId) {
      const link = database.getTelegramLink(userId);
      if (!link || link.ended_at) return null;
      const expiry = getLinkExpiry(link, settings());
      return {
        account: { id: link.telegram_user_id, name: link.telegram_name, username: link.telegram_username },
        linkedAt: link.linked_at,
        signIn: link.auth_kind,
        allowChanges: Boolean(link.allow_changes),
        maxDays: link.max_days,
        expiresAt: expiry?.toISOString() ?? null,
        expired: expiry !== null && expiry.getTime() <= Date.now(),
        valid: auth.getTelegramSession(userId, link.auth_kind) !== null,
      };
    },
    limitDays: (kind) => (kind === 'sso' ? settings().ssoExpiryDays : settings().localExpiryDays),
    linkChanged(userId) {
      const link = database.getTelegramLink(userId);
      if (link && !link.ended_at) void current()?.bot.syncCommands(link).catch(() => {});
    },
    disconnect,
    sendReminders,
  };
}
