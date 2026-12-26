import crypto from 'node:crypto';
import type { AllowlistMatch, DecisionListItem, PaginatedResponse, SlimAlert } from '../../shared/contracts';
import type { TelegramAction, TelegramSettings } from '../../shared/telegram';
import { normalizeLanguageCode } from '../../shared/language';
import type { DashboardAuth, SessionData } from '../app-auth';
import type { CrowdsecDatabase, TelegramLinkRow } from '../database';
import { BROWSER_LANGUAGE_SETTING, LANGUAGE_SETTING_KEY, createTranslator, normalizeLanguagePreference, type TranslationValues } from '../i18n';
import { checkLinkAccess, getActionDenial, requiredSignIn, type LinkAccess } from './access';
import { TelegramApiError, callWithRateLimit, type TelegramApi, type TelegramButton, type TelegramCallbackQuery, type TelegramMessage, type TelegramUpdate } from './api';
import type { GatewayResponse, TelegramGateway } from './gateway';
import { truncateText } from './notification';

const PAGE_SIZE = 5;
// The API's smallest page; each holds two pages of the bot.
const API_PAGE_SIZE = 10;
/** Shown for alerts that name no address. */
const NO_IP = '–';
const VIEW_LIFETIME_MS = 30 * 60_000;
const CONFIRM_LIFETIME_MS = 60_000;
const SEARCH_LIFETIME_MS = 5 * 60_000;
const MAX_VIEWS = 2_000;
const STALE_AFTER_MS = 60_000;
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 30;
const MAX_WAITING_UPDATES = 200;
const MAX_REMEMBERED_USERS = 5_000;
const MAX_INSTANCE_BUTTONS = 40;
const DURATIONS = ['1h', '4h', '1d', '7d', '30d'];
const DURATION_PATTERN = /^[1-9]\d{0,5}[smhd]$/i;

type Entity = 'decisions' | 'alerts';
type ChangeAction = Exclude<TelegramAction, 'view'>;

interface ListState {
  entity: Entity;
  page: number;
  query?: string;
  /** Lists only the decisions on exactly this address, each opening its delete confirmation. */
  ip?: string;
}

interface Item {
  entity: Entity;
  instanceId: string;
  id: string;
  ip: string;
  record: DecisionListItem | SlimAlert;
}

type Change =
  | { action: 'deleteDecisions' | 'deleteAlerts'; item: Item }
  | { action: 'addDecisions'; ip: string; duration: string; reason: string; instanceId: string }
  | { action: 'disconnect' };

type ButtonAction =
  | { kind: 'list'; list: ListState }
  | { kind: 'open'; list: ListState; item: Item }
  | { kind: 'search'; entity: Entity }
  | { kind: 'ask'; change: Change; back?: ListState }
  | { kind: 'ban'; ip: string; duration: string; reason: string }
  | { kind: 'run'; change: Change; back?: ListState }
  | { kind: 'cancel'; back?: ListState };

interface ScreenButton {
  label: string;
  action?: ButtonAction;
  url?: string;
}

/** `html` must already be escaped; `h` does that. */
interface Screen {
  html: string;
  rows: ScreenButton[][];
}

/** The buttons of one message. They work only for the user they were sent to, and only while this process runs. */
interface View {
  telegramUserId: number;
  userId: number;
  /** Tells a new connection of the same accounts from the one that got these buttons. */
  linkedAt: string;
  createdAt: number;
  actions: ButtonAction[];
  /** Set once a confirmation was used, or the message shows something else. */
  used?: boolean;
}

/** Stops a message whose reader lost access before it was sent. */
class AccessChangedError extends Error {}

type Translate = (key: string, values?: TranslationValues) => string;

interface Conversation {
  chatId: number;
  telegramUserId: number;
  link: TelegramLinkRow;
  session: SessionData;
  settings: TelegramSettings;
  t: Translate;
  /** The message to replace; null sends a new one. */
  messageId: number | null;
}

export interface TelegramBotOptions {
  api: TelegramApi;
  /** False once the bot was removed, replaced, or turned off; it then does nothing any more. */
  isActive: () => boolean;
  botUsername: () => string | null;
  settings: () => TelegramSettings;
  database: CrowdsecDatabase;
  auth: Pick<DashboardAuth, 'getTelegramSession'>;
  gateway: TelegramGateway;
  readOnly: boolean;
  instances: ReadonlyArray<{ id: string; name: string }>;
  isValidIpOrRange: (value: string) => boolean;
  /** Handles a code from a connect link. Returns the text to answer with. */
  redeemCode: (code: string, message: TelegramMessage, language: ReturnType<typeof normalizeLanguageCode>) => string | null;
  disconnect: (link: TelegramLinkRow) => Promise<void>;
}

export interface TelegramBot {
  handleUpdate: (update: TelegramUpdate) => Promise<void>;
  send: (chatId: string | number, text: string) => Promise<void>;
  translatorFor: (userId: number | null, telegramLanguage?: string) => Translate;
  /** Shows only the commands the user may use, in their language. */
  syncCommands: (link: TelegramLinkRow, telegramLanguage?: string) => Promise<void>;
  clearCommands: (telegramUserId: string) => Promise<void>;
}

export function escapeHtml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

function shorten(value: unknown, limit: number): string {
  return truncateText(String(value ?? '').replace(/\s+/g, ' ').trim(), limit);
}

/** Text from CrowdSec, shortened before escaping so that no entity is cut in half. */
function h(value: unknown, limit = 200): string {
  return escapeHtml(shorten(value, limit));
}

export function formatSpan(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return '<1m';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

function isDecision(item: Item): item is Item & { record: DecisionListItem } {
  return item.entity === 'decisions';
}

function toItem(entity: Entity, record: DecisionListItem | SlimAlert): Item {
  const ip = entity === 'decisions'
    ? (record as DecisionListItem).value
    : (record as SlimAlert).source?.value || (record as SlimAlert).source?.ip;
  return { entity, record, id: String(record.id), instanceId: record.instance_id || 'default', ip: shorten(ip, 80) || NO_IP };
}

export function createTelegramBot(options: TelegramBotOptions): TelegramBot {
  const { api, database, gateway, instances } = options;
  const views = new Map<string, View>();
  const searches = new Map<number, { entity: Entity; expiresAt: number }>();
  const queues = new Map<number, Promise<void>>();
  const rates = new Map<number, { startedAt: number; count: number }>();
  const notices = new Map<string, number>();
  const commandMenus = new Map<string, string>();
  let waitingUpdates = 0;

  function remember<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
    map.delete(key);
    map.set(key, value);
    if (map.size > limit) map.delete(map.keys().next().value as K);
  }

  function translatorFor(userId: number | null, telegramLanguage?: string): Translate {
    const own = userId === null ? BROWSER_LANGUAGE_SETTING : normalizeLanguagePreference(database.getUserPreferences(userId).language);
    const installed = normalizeLanguagePreference(database.getMeta(LANGUAGE_SETTING_KEY)?.value);
    const language = own !== BROWSER_LANGUAGE_SETTING
      ? own
      : normalizeLanguageCode(telegramLanguage) ?? (installed !== BROWSER_LANGUAGE_SETTING ? installed : 'en');
    return createTranslator(language);
  }

  // --- Sending -------------------------------------------------------------------------------

  async function deliver(
    chatId: number | string,
    messageId: number | null,
    html: string,
    keyboard: TelegramButton[][],
    beforeSending?: () => void,
  ): Promise<void> {
    const message = {
      chat_id: chatId,
      text: html,
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      reply_markup: { inline_keyboard: keyboard },
    };
    const attempt = async (editing: boolean, body: typeof message): Promise<void> => {
      try {
        await callWithRateLimit(
          () => {
            beforeSending?.();
            return api.call(editing ? 'editMessageText' : 'sendMessage', editing ? { ...body, message_id: messageId } : body);
          },
          { retries: 1, maxWaitSeconds: 15 },
        );
      } catch (error) {
        if (!(error instanceof TelegramApiError) || error.code !== 400) throw error;
        if (/not modified/i.test(error.message)) return;
        // Telegram refuses some button addresses, such as local host names. The message matters more.
        const withoutLinks = body.reply_markup.inline_keyboard.map((row) => row.filter((button) => !button.url)).filter((row) => row.length > 0);
        if (body.reply_markup.inline_keyboard.flat().some((button) => button.url)) {
          return attempt(editing, { ...body, reply_markup: { inline_keyboard: withoutLinks } });
        }
        // The message was deleted or is too old to change.
        if (editing) return attempt(false, body);
        throw error;
      }
    };
    await attempt(messageId !== null, message);
  }

  function registerView(conversation: Conversation, rows: ScreenButton[][]): TelegramButton[][] {
    const actions: ButtonAction[] = [];
    const id = crypto.randomBytes(12).toString('base64url');
    const keyboard = rows.filter((row) => row.length > 0).map((row) => row.map((button): TelegramButton => {
      if (button.url) return { text: button.label, url: button.url };
      actions.push(button.action!);
      return { text: button.label, callback_data: `${id}.${actions.length - 1}` };
    }));
    if (actions.length > 0) {
      remember(views, id, {
        telegramUserId: conversation.telegramUserId, userId: conversation.link.user_id, linkedAt: conversation.link.linked_at, createdAt: Date.now(), actions,
      }, MAX_VIEWS);
    }
    return keyboard;
  }

  async function show(conversation: Conversation, screen: Screen): Promise<void> {
    const { chatId, messageId, t } = conversation;
    try {
      // Loading, and waiting for a rate limit, take time in which the access can end.
      await deliver(chatId, messageId, screen.html, registerView(conversation, screen.rows), () => {
        if (!isAccessUnchanged(conversation)) throw new AccessChangedError();
      });
    } catch (error) {
      if (!(error instanceof AccessChangedError)) throw error;
      const settings = options.settings();
      if (!options.isActive() || !settings.actions.view) return;
      const access = readAccess(conversation.telegramUserId, settings);
      if (!access.ok) await sendNotice(chatId, access.problem, describeLinkProblem(access, t));
      else await deliver(chatId, messageId, escapeHtml(t('server.telegram.loadFailed')), []);
    }
  }

  async function send(chatId: string | number, text: string): Promise<void> {
    await deliver(chatId, null, escapeHtml(text), []);
  }

  /** Repeats a notice to the same person at most once a minute, so nobody can make the bot flood Telegram. */
  async function sendNotice(chatId: number, key: string, text: string): Promise<void> {
    const now = Date.now();
    const noticeKey = `${chatId}:${key}`;
    if (now - (notices.get(noticeKey) ?? 0) < RATE_WINDOW_MS) return;
    remember(notices, noticeKey, now, MAX_REMEMBERED_USERS);
    await send(chatId, text);
  }

  function webUiButton(conversation: Conversation, path: string): ScreenButton[] {
    const { webUiUrl } = conversation.settings;
    return webUiUrl ? [{ label: conversation.t('server.telegram.openWebUi'), url: `${webUiUrl}${path}` }] : [];
  }

  function backButton(conversation: Conversation, back?: ListState): ScreenButton[] {
    return back ? [{ label: conversation.t('server.telegram.back'), action: { kind: 'list', list: back } }] : [];
  }

  // --- Permissions ---------------------------------------------------------------------------

  const readAccess = (telegramUserId: number, settings: TelegramSettings) =>
    checkLinkAccess(database.getTelegramLinkByAccount(String(telegramUserId)), settings, options.auth);

  function describeLinkProblem({ problem, link }: Extract<LinkAccess, { ok: false }>, t: Translate): string {
    const signIn = problem === 'linkExpired' && link ? requiredSignIn(link, database) : null;
    return t(`server.telegram.${problem}`) + (signIn ? `\n\n${t(signIn)}` : '');
  }

  /** Whether the link and its instances are still what they were when the conversation was opened. */
  function isAccessUnchanged({ telegramUserId, link, session }: Conversation): boolean {
    const settings = options.settings();
    const access = readAccess(telegramUserId, settings);
    return options.isActive() && settings.actions.view && access.ok && access.link.user_id === link.user_id && access.link.linked_at === link.linked_at
      && JSON.stringify(access.session.instanceScope) === JSON.stringify(session.instanceScope);
  }

  /** Buttons keep the record they were made for, so its instance is checked again when one is used. */
  function isActionVisible({ session }: Conversation, action: ButtonAction): boolean {
    let instanceId: string | undefined;
    if (action.kind === 'open') instanceId = action.item.instanceId;
    else if ((action.kind === 'ask' || action.kind === 'run') && action.change.action !== 'disconnect') {
      instanceId = action.change.action === 'addDecisions' ? action.change.instanceId : action.change.item.instanceId;
    }
    return !instanceId || instanceId === 'all' || !session.instanceScope || session.instanceScope.includes(instanceId);
  }

  const denialOf = (conversation: Conversation, action: ChangeAction) =>
    getActionDenial(action, conversation, conversation.settings, options.readOnly);

  /** Explains a refused action, or returns null when the user may do it. The API checks again. */
  function denialText(conversation: Conversation, action: ChangeAction): string | null {
    const denial = denialOf(conversation, action);
    if (!denial) return null;
    const { t, session } = conversation;
    if (denial === 'off') return t(`server.telegram.off.${action}`);
    if (denial === 'role') {
      const role = t(session.role === 'operator' ? 'pages.settings.userRoleOperator' : 'pages.settings.userRoleReadOnly');
      return t(`server.telegram.role.${action}`, { role });
    }
    return t(`server.telegram.${denial}`);
  }

  function visibleInstances(session: SessionData) {
    return session.instanceScope ? instances.filter((instance) => session.instanceScope!.includes(instance.id)) : instances;
  }

  function instanceName(id: string): string {
    return instances.find((instance) => instance.id === id)?.name ?? id;
  }

  // --- Lists and details ---------------------------------------------------------------------

  /** One page of a list. With `except`, that entry is neither listed nor counted. */
  async function fetchList(conversation: Conversation, list: ListState, except?: Item): Promise<{ items: Item[]; total: number } | { error: Screen }> {
    const { t } = conversation;
    const apiPage = Math.ceil(list.page * PAGE_SIZE / API_PAGE_SIZE);
    // `=` matches the whole address, while `:` also finds ranges and longer addresses.
    const query = list.ip
      ? `ip="${list.ip}"${except ? ` AND NOT (id="${except.id}" AND instance="${except.instanceId}")` : ''}`
      : list.query;
    const response = await gateway(conversation.link, 'GET', `/api/${list.entity}`, {
      query: {
        page: String(apiPage),
        page_size: String(API_PAGE_SIZE),
        ...(query ? { q: query } : {}),
        ...(list.ip ? { hide_duplicates: 'false' } : {}),
      },
    });
    if (response.status === 400 && list.query) {
      return { error: {
        html: escapeHtml(t('server.telegram.searchInvalid', { error: shorten(response.body?.error, 200) })),
        rows: [[{ label: t('common.search'), action: { kind: 'search', entity: list.entity } }]],
      } };
    }
    if (response.status !== 200 || !Array.isArray(response.body?.data)) {
      return { error: {
        html: escapeHtml(t('server.telegram.loadFailed')),
        rows: [[{ label: t('server.telegram.tryAgain'), action: { kind: 'list', list } }]],
      } };
    }
    const payload = response.body as PaginatedResponse<DecisionListItem | SlimAlert>;
    const start = (list.page - 1) * PAGE_SIZE - (apiPage - 1) * API_PAGE_SIZE;
    return {
      items: payload.data.slice(start, start + PAGE_SIZE).map((record) => toItem(list.entity, record)),
      total: payload.pagination.total,
    };
  }

  function decisionTime(record: DecisionListItem, t: Translate): string {
    const left = Date.parse(record.detail.expiration ?? '') - Date.now();
    if (!Number.isFinite(left)) return record.detail.duration ?? '';
    return left > 0 ? t('server.telegram.timeLeft', { time: formatSpan(left) }) : t('server.telegram.expired');
  }

  function targetOf(item: Item): string {
    return shorten(isDecision(item) ? item.record.detail.target : (item.record as SlimAlert).target, 60);
  }

  function describeItem(item: Item, index: number, conversation: Conversation): string {
    const { t } = conversation;
    // The author adds little in a narrow list: crowdsecurity/ssh-bf becomes ssh-bf.
    const scenario = shorten(item.record.scenario, 60).replace(/^[\w.-]+\//, '');
    const target = targetOf(item);
    const facts = isDecision(item)
      ? [item.record.detail.country, item.record.detail.action || item.record.detail.type, decisionTime(item.record, t)]
      : [
        (item.record as SlimAlert).source?.cn,
        (item.record as SlimAlert).events_count ? `×${(item.record as SlimAlert).events_count}` : '',
        t('server.telegram.ago', { time: formatSpan(Date.now() - Date.parse(item.record.created_at)) }),
      ];
    const context = [
      [scenario, target].filter(Boolean).join(' → '),
      visibleInstances(conversation.session).length > 1 ? instanceName(item.instanceId) : '',
    ].filter(Boolean).join(' · ');
    return `${index}  ${[`<code>${h(item.ip)}</code>`, ...facts.filter(Boolean).map((fact) => h(fact, 40))].join(' · ')}\n    ${h(context, 140)}`;
  }

  const entityTitle = (entity: Entity, t: Translate) => t(`components.sidebar.nav.${entity}`);

  async function listScreen(conversation: Conversation, list: ListState): Promise<Screen> {
    const { t } = conversation;
    const result = await fetchList(conversation, list);
    if ('error' in result) return result.error;
    const { items, total } = result;
    // The last entry of a page may have been deleted since.
    if (items.length === 0 && list.page > 1 && total > 0) {
      const page = Math.min(list.page - 1, Math.ceil(total / PAGE_SIZE));
      return listScreen(conversation, { ...list, page });
    }
    const searchButton: ScreenButton = { label: t('common.search'), action: { kind: 'search', entity: list.entity } };
    const allButton: ScreenButton = { label: t('server.telegram.showAll'), action: { kind: 'list', list: { entity: list.entity, page: 1 } } };
    const filter = list.query ?? list.ip;
    if (items.length === 0) {
      const text = list.ip
        ? t('server.telegram.noneForIp', { ip: list.ip })
        : list.query
          ? t('server.telegram.noMatch', { query: shorten(list.query, 100) })
          : t(list.entity === 'decisions' ? 'server.telegram.noDecisions' : 'server.telegram.noAlerts');
      return { html: escapeHtml(text), rows: filter ? [[searchButton, allButton]] : [] };
    }
    const from = (list.page - 1) * PAGE_SIZE + 1;
    const range = t('server.telegram.range', { from, to: from + items.length - 1, total });
    const heading = [entityTitle(list.entity, t), ...(filter ? [`“${shorten(filter, 60)}”`] : []), range].map((part) => h(part)).join(' · ');
    return {
      html: `<b>${heading}</b>\n\n${items.map((item, index) => describeItem(item, index + 1, conversation)).join('\n\n')}`,
      rows: [
        items.map((item, index) => ({
          label: String(index + 1),
          action: list.ip
            ? { kind: 'ask', change: { action: 'deleteDecisions', item }, back: list }
            : { kind: 'open', list, item },
        } satisfies ScreenButton)),
        [
          ...(list.page > 1 ? [{ label: '‹', action: { kind: 'list', list: { ...list, page: list.page - 1 } } } satisfies ScreenButton] : []),
          filter ? allButton : searchButton,
          ...(from + items.length - 1 < total ? [{ label: '›', action: { kind: 'list', list: { ...list, page: list.page + 1 } } } satisfies ScreenButton] : []),
        ],
      ],
    };
  }

  function detailScreen(conversation: Conversation, item: Item, back: ListState): Screen {
    const { t } = conversation;
    const lines: Array<[string, unknown]> = [];
    if (isDecision(item)) {
      const { detail } = item.record;
      lines.push(
        ['tableColumns.action', [detail.action || detail.type, item.record.simulated ? t('server.telegram.simulated') : ''].filter(Boolean).join(' · ')],
        ['tableColumns.expiration', decisionTime(item.record, t)],
        ['tableColumns.scenario', item.record.scenario],
        ['tableColumns.target', targetOf(item)],
        ['tableColumns.country', detail.country],
        ['tableColumns.as', detail.as],
        ['tableColumns.origin', detail.origin],
      );
    } else {
      const record = item.record as SlimAlert;
      lines.push(
        ['tableColumns.scenario', [record.scenario, record.simulated ? t('server.telegram.simulated') : ''].filter(Boolean).join(' · ')],
        ['tableColumns.target', targetOf(item)],
        ['server.telegram.events', record.events_count],
        ['server.telegram.activeDecisions', record.decision_summary?.active_count ?? record.decisions?.filter((decision) => !decision.expired).length],
        ['tableColumns.country', record.source?.cn],
        ['tableColumns.as', record.source?.as_name],
        ['tableColumns.message', record.message],
      );
    }
    if (instances.length > 1) lines.push(['tableColumns.instance', instanceName(item.instanceId)]);
    lines.push(['tableColumns.time', t('server.telegram.ago', { time: formatSpan(Date.now() - Date.parse(item.record.created_at)) })]);
    const action = item.entity === 'decisions' ? 'deleteDecisions' : 'deleteAlerts';
    return {
      html: [
        `<code>${h(item.ip)}</code>`,
        ...lines.filter(([, value]) => value !== undefined && value !== null && value !== '').map(([label, value]) => `${h(t(label))}: ${h(value, 300)}`),
      ].join('\n'),
      rows: [
        [
          ...backButton(conversation, back),
          ...(denialOf(conversation, action) ? [] : [{ label: t('common.delete'), action: { kind: 'ask', change: { action, item }, back } } satisfies ScreenButton]),
        ],
        webUiButton(conversation, `/${item.entity}${item.ip === NO_IP ? '' : `?q=${encodeURIComponent(item.ip)}`}`),
      ],
    };
  }

  // --- Changes -------------------------------------------------------------------------------

  function describeChange(change: Change, t: Translate): string {
    if (change.action === 'disconnect') return t('server.telegram.confirmDisconnect');
    if (change.action === 'addDecisions') {
      return [
        t('server.telegram.confirmBan', { ip: change.ip, duration: change.duration }),
        ...(change.reason ? [`${t('server.telegram.reason')}: ${change.reason}`] : []),
      ].join('\n');
    }
    const { item } = change;
    return [
      t(item.entity === 'alerts' ? 'server.telegram.confirmDeleteAlert' : 'server.telegram.confirmDeleteDecision', { ip: item.ip }),
      `${t('tableColumns.scenario')}: ${shorten(item.record.scenario, 100)}`,
      ...(isDecision(item) ? [decisionTime(item.record, t)] : []),
    ].join('\n');
  }

  function changeInstance(change: Change, t: Translate): string {
    if (instances.length < 2 || change.action === 'disconnect') return '';
    const id = change.action === 'addDecisions' ? change.instanceId : change.item.instanceId;
    return `\n${t('tableColumns.instance')}: ${id === 'all' ? t('common.all') : instanceName(id)}`;
  }

  function confirmScreen(conversation: Conversation, change: Change, back?: ListState): Screen {
    const { t } = conversation;
    const denied = change.action === 'disconnect' ? null : denialText(conversation, change.action);
    if (denied) return { html: escapeHtml(denied), rows: [backButton(conversation, back), webUiButton(conversation, '/')] };
    const label = change.action === 'disconnect' ? 'server.telegram.disconnect' : change.action === 'addDecisions' ? 'server.telegram.ban' : 'common.delete';
    return {
      html: escapeHtml(`${describeChange(change, t)}${changeInstance(change, t)}`),
      rows: [[
        { label: t('common.cancel'), action: { kind: 'cancel', back } },
        { label: t(label), action: { kind: 'run', change, back } },
      ]],
    };
  }

  /** Asks for whatever a ban still needs, then for its confirmation. */
  function banScreen(conversation: Conversation, ip: string, duration: string, reason: string): Screen {
    const { t } = conversation;
    const denied = denialText(conversation, 'addDecisions');
    if (denied) return { html: escapeHtml(denied), rows: [webUiButton(conversation, '/')] };
    if (!duration) {
      return {
        html: escapeHtml(t('server.telegram.askDuration', { ip })),
        rows: [DURATIONS.map((value) => ({ label: value, action: { kind: 'ban', ip, duration: value, reason } }))],
      };
    }
    const choices = visibleInstances(conversation.session);
    const change = (instanceId: string): Change => ({ action: 'addDecisions', ip, duration, reason, instanceId });
    if (choices.length === 1) return confirmScreen(conversation, change(choices[0].id));
    const buttons: ScreenButton[] = choices.slice(0, MAX_INSTANCE_BUTTONS).map((instance) => ({
      label: shorten(instance.name, 40), action: { kind: 'ask', change: change(instance.id) },
    }));
    const rows: ScreenButton[][] = [[{ label: t('common.all'), action: { kind: 'ask', change: change('all') } }]];
    for (let index = 0; index < buttons.length; index += 2) rows.push(buttons.slice(index, index + 2));
    return { html: escapeHtml(t('server.telegram.askInstance', { ip })), rows };
  }

  function unclearScreen(conversation: Conversation, change: Exclude<Change, { action: 'disconnect' }>, back?: ListState): Screen {
    const { t } = conversation;
    const list: ListState = change.action === 'deleteAlerts'
      ? { entity: 'alerts', page: 1, ...(change.item.ip === NO_IP ? {} : { query: change.item.ip }) }
      : { entity: 'decisions', page: 1, ip: change.action === 'addDecisions' ? change.ip : change.item.ip };
    return {
      html: escapeHtml(t('server.telegram.unclear')),
      rows: [[
        { label: t('server.telegram.checkNow'), action: { kind: 'list', list } },
        { label: t('server.telegram.tryAgain'), action: { kind: 'ask', change, back } },
      ]],
    };
  }

  function refusedScreen(conversation: Conversation, change: Change, response: GatewayResponse, back?: ListState): Screen {
    const { t } = conversation;
    return {
      html: escapeHtml(t('server.telegram.refused', { error: shorten(response.body?.error, 200) || String(response.status) })),
      rows: [[...backButton(conversation, back), { label: t('server.telegram.tryAgain'), action: { kind: 'ask', change, back } }], webUiButton(conversation, '/')],
    };
  }

  async function runDelete(conversation: Conversation, change: Extract<Change, { item: Item }>, back?: ListState): Promise<Screen> {
    const { t } = conversation;
    const { item } = change;
    const response = await gateway(conversation.link, 'DELETE', `/api/instances/${encodeURIComponent(item.instanceId)}/${item.entity}/${item.id}`);
    // Without an answer from CrowdSec, the deletion may still have happened.
    if (response.status === 0 || response.status >= 500) return unclearScreen(conversation, change, back);
    if (response.status !== 200) return refusedScreen(conversation, change, response, back);
    const rows = [backButton(conversation, back)];
    if (item.entity === 'alerts') return { html: escapeHtml(t('server.telegram.alertDeleted', { ip: item.ip })), rows };
    let text = t('server.telegram.decisionDeleted', { ip: item.ip });
    const list: ListState = { entity: 'decisions', page: 1, ip: item.ip };
    // During a sync the deleted decision can stay in the list for a moment.
    const others = await fetchList(conversation, list, item);
    if (!('error' in others) && others.total > 0) {
      text += `\n\n${t('server.telegram.othersRemain', { count: others.total })}`;
      rows.push([{ label: t('server.telegram.showOthers'), action: { kind: 'list', list } }]);
    }
    return { html: escapeHtml(text), rows };
  }

  async function runBan(conversation: Conversation, change: Extract<Change, { action: 'addDecisions' }>): Promise<Screen> {
    const { t } = conversation;
    const { ip, duration, reason, instanceId } = change;
    const response = await gateway(conversation.link, 'POST', '/api/decisions', {
      body: {
        ip, duration, type: 'ban', ...(reason ? { reason } : {}),
        ...(instanceId === 'all' ? { scope: 'all' } : { scope: 'instance', instance_id: instanceId }),
      },
    });
    if (response.status === 409 && response.body?.code === 'ALLOWLISTED') {
      const matches = (response.body.allowlisted ?? []) as AllowlistMatch[];
      const details = matches.map((match) => [instances.length > 1 ? match.instance_name : '', match.reason].filter(Boolean).join(': ')).filter(Boolean).join('; ');
      return {
        html: escapeHtml([t('server.telegram.allowlisted', { ip }), shorten(details, 300)].filter(Boolean).join('\n\n')),
        rows: [webUiButton(conversation, '/decisions')],
      };
    }
    const results = response.body?.results as Array<{ instance_name: string; success: boolean; added?: boolean; error?: string }> | undefined;
    if (!Array.isArray(results)) {
      return response.status === 0 || response.status >= 500 ? unclearScreen(conversation, change) : refusedScreen(conversation, change, response);
    }
    const added = results.filter((result) => result.success || result.added);
    const failed = results.filter((result) => !result.success && !result.added);
    const showButton: ScreenButton[] = [{ label: t('server.telegram.showDecisions'), action: { kind: 'list', list: { entity: 'decisions', page: 1, ip } } }];
    if (failed.length === 0) return { html: escapeHtml(t('server.telegram.banned', { ip, duration })), rows: [showButton] };
    if (added.length === 0) {
      // Only an answer from CrowdSec proves that nothing was added.
      const refused = failed.every((result) => /status 4\d\d/.test(result.error ?? ''));
      return refused ? refusedScreen(conversation, change, { status: response.status, body: { error: failed[0].error } }) : unclearScreen(conversation, change);
    }
    return {
      html: escapeHtml([
        t('server.telegram.bannedPartly', { ip, duration }),
        ...added.map((result) => `✓ ${shorten(result.instance_name, 60)}`),
        ...failed.slice(0, 10).map((result) => `✗ ${shorten(result.instance_name, 60)}: ${shorten(result.error, 120)}`),
      ].join('\n')),
      rows: [showButton],
    };
  }

  // --- Updates -------------------------------------------------------------------------------

  async function openConversation(from: { id: number; language_code?: string }, chatId: number, messageId: number | null): Promise<Conversation | null> {
    const settings = options.settings();
    if (!options.isActive() || !settings.actions.view) return null;
    const access: LinkAccess = readAccess(from.id, settings);
    const t = translatorFor(access.link?.user_id ?? null, from.language_code);
    if (!access.ok) {
      await sendNotice(chatId, access.problem, describeLinkProblem(access, t));
      return null;
    }
    const conversation = { chatId, telegramUserId: from.id, link: access.link, session: access.session, settings, t, messageId };
    void syncCommands(access.link, from.language_code).catch(() => {});
    return conversation;
  }

  function commandsFor(conversation: Pick<Conversation, 'link' | 'session' | 'settings'>): string[] {
    const allowed = (action: ChangeAction) => !getActionDenial(action, conversation, conversation.settings, options.readOnly);
    return ['decisions', 'alerts', ...(allowed('addDecisions') ? ['ban'] : []), ...(allowed('deleteDecisions') ? ['unban'] : []), 'disconnect'];
  }

  async function syncCommands(link: TelegramLinkRow, telegramLanguage?: string): Promise<void> {
    const settings = options.settings();
    const access = checkLinkAccess(link, settings, options.auth);
    if (!access.ok || !settings.actions.view) return clearCommands(link.telegram_user_id);
    const t = translatorFor(link.user_id, telegramLanguage);
    const commands = commandsFor({ ...access, settings }).map((command) => ({ command, description: t(`server.telegram.command.${command}`) }));
    const signature = JSON.stringify(commands);
    if (commandMenus.get(link.telegram_user_id) === signature) return;
    remember(commandMenus, link.telegram_user_id, signature, MAX_REMEMBERED_USERS);
    try {
      await api.call('setMyCommands', { commands, scope: { type: 'chat', chat_id: link.telegram_user_id } });
    } catch (error) {
      commandMenus.delete(link.telegram_user_id);
      throw error;
    }
  }

  async function clearCommands(telegramUserId: string): Promise<void> {
    commandMenus.delete(telegramUserId);
    await api.call('deleteMyCommands', { scope: { type: 'chat', chat_id: telegramUserId } });
  }

  function helpScreen(conversation: Conversation): Screen {
    const { t } = conversation;
    const usage: Record<string, string> = { decisions: '', alerts: '', ban: ' 192.0.2.14 4h', unban: ' 192.0.2.14', disconnect: '' };
    return {
      html: escapeHtml(commandsFor(conversation).map((command) => `/${command}${usage[command]}\n${t(`server.telegram.command.${command}`)}`).join('\n\n')),
      rows: [webUiButton(conversation, '/')],
    };
  }

  async function runCommand(conversation: Conversation, command: string, args: string): Promise<Screen> {
    const { t } = conversation;
    const plain = (text: string): Screen => ({ html: escapeHtml(text), rows: [] });
    switch (command) {
      case 'decisions':
      case 'alerts':
        return listScreen(conversation, { entity: command, page: 1, ...(args ? { query: args.slice(0, 500) } : {}) });
      case 'ban': {
        const denied = denialText(conversation, 'addDecisions');
        if (denied) return { html: escapeHtml(denied), rows: [webUiButton(conversation, '/')] };
        const [ip = '', second = '', ...rest] = args.split(/\s+/);
        if (!ip) return plain(t('server.telegram.banUsage'));
        if (!options.isValidIpOrRange(ip)) return plain(t('server.telegram.invalidIp', { value: shorten(ip, 60) }));
        const hasDuration = DURATION_PATTERN.test(second);
        const reason = (hasDuration ? rest : [second, ...rest]).join(' ').trim().slice(0, 256);
        return banScreen(conversation, ip, hasDuration ? second.toLowerCase() : '', reason);
      }
      case 'unban': {
        const denied = denialText(conversation, 'deleteDecisions');
        if (denied) return { html: escapeHtml(denied), rows: [webUiButton(conversation, '/')] };
        const ip = args.split(/\s+/)[0];
        if (!ip) return plain(t('server.telegram.unbanUsage'));
        if (!options.isValidIpOrRange(ip)) return plain(t('server.telegram.invalidIp', { value: shorten(ip, 60) }));
        return listScreen(conversation, { entity: 'decisions', page: 1, ip });
      }
      case 'disconnect':
        return confirmScreen(conversation, { action: 'disconnect' });
      default:
        return helpScreen(conversation);
    }
  }

  async function handleMessage(message: TelegramMessage): Promise<void> {
    const { from, chat, text } = message;
    if (!from || typeof text !== 'string') return;
    const parsed = /^\/([a-z]+)(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(text.trim());
    const command = parsed?.[1].toLowerCase();
    const args = parsed?.[3]?.trim() ?? '';
    if (parsed?.[2] && parsed[2].toLowerCase() !== options.botUsername()?.toLowerCase()) return;
    // Codes work wherever they are sent, because they also connect groups for notifications.
    if ((command === 'start' || command === 'connect') && args) {
      const answer = options.redeemCode(args, message, normalizeLanguageCode(from.language_code));
      if (answer) {
        await callWithRateLimit(() => api.call('sendMessage', {
          chat_id: chat.id, text: answer, ...(message.is_topic_message ? { message_thread_id: message.message_thread_id } : {}),
        }), { retries: 1, maxWaitSeconds: 15 });
      }
      return;
    }
    // Everything else stays between the bot and one person: a group would see the results.
    if (chat.type !== 'private' || from.is_bot) return;
    const conversation = await openConversation(from, chat.id, null);
    if (!conversation) return;
    if (api.now() - message.date * 1_000 > STALE_AFTER_MS) {
      await sendNotice(chat.id, 'offline', conversation.t('server.telegram.offline'));
      return;
    }
    const search = searches.get(from.id);
    searches.delete(from.id);
    if (!command && search && search.expiresAt > Date.now()) {
      await show(conversation, await listScreen(conversation, { entity: search.entity, page: 1, query: text.trim().slice(0, 500) }));
      return;
    }
    await show(conversation, await runCommand(conversation, command ?? 'help', args));
  }

  const isSameLink = (view: View, link: TelegramLinkRow) => view.userId === link.user_id && view.linkedAt === link.linked_at;

  async function handleButton(query: TelegramCallbackQuery): Promise<void> {
    const answer = (text?: string) => api.call('answerCallbackQuery', { callback_query_id: query.id, ...(text ? { text, show_alert: true } : {}) })
      .catch(() => {}); // Telegram drops answers that come late; the action itself still counts.
    const message = query.message;
    if (!message || message.chat.type !== 'private' || message.chat.id !== query.from.id) return void await answer();
    const open = () => openConversation(query.from, message.chat.id, message.message_id);
    const tapped = await open();
    if (!tapped) return void await answer();
    const { t } = tapped;
    const [viewId, index] = (query.data ?? '').split('.');
    const view = views.get(viewId);
    const action = view?.actions[Number(index)];
    if (
      !view || !action || view.telegramUserId !== query.from.id || !isSameLink(view, tapped.link)
      || Date.now() - view.createdAt > VIEW_LIFETIME_MS
    ) {
      return void await answer(t('server.telegram.buttonsExpired'));
    }
    // A second tap while the first is handled, or before the message changed.
    if (view.used) return void await answer();
    view.used = true;
    await answer();
    // Waiting for Telegram takes a moment, so the access is read again right before it is used.
    const conversation = await open();
    if (!conversation) return;
    if (!isSameLink(view, conversation.link) || !isActionVisible(conversation, action)) {
      return show(conversation, { html: escapeHtml(t('server.telegram.buttonsExpired')), rows: [] });
    }
    try {
      await runButton(conversation, view, action);
    } catch (error) {
      // The message still shows these buttons. Only a change must never run twice.
      if (action.kind !== 'run') view.used = false;
      throw error;
    }
  }

  async function runButton(conversation: Conversation, view: View, action: ButtonAction): Promise<void> {
    const { t } = conversation;
    if (action.kind === 'search') {
      view.used = false;
      remember(searches, conversation.telegramUserId, { entity: action.entity, expiresAt: Date.now() + SEARCH_LIFETIME_MS }, MAX_REMEMBERED_USERS);
      await api.call('sendMessage', {
        chat_id: conversation.chatId,
        text: t('server.telegram.searchPrompt'),
        reply_markup: { force_reply: true, input_field_placeholder: '192.0.2.14' },
      });
      return;
    }
    let screen: Screen;
    if (action.kind === 'list') screen = await listScreen(conversation, action.list);
    else if (action.kind === 'open') screen = detailScreen(conversation, action.item, action.list);
    else if (action.kind === 'ban') screen = banScreen(conversation, action.ip, action.duration, action.reason);
    else if (action.kind === 'ask') screen = confirmScreen(conversation, action.change, action.back);
    else if (action.kind === 'cancel') {
      screen = action.back
        ? await listScreen(conversation, action.back)
        : { html: escapeHtml(t('server.telegram.cancelled')), rows: [] };
    } else {
      const { change, back } = action;
      if (Date.now() - view.createdAt > CONFIRM_LIFETIME_MS) {
        screen = {
          html: escapeHtml(t('server.telegram.confirmExpired')),
          rows: [[...backButton(conversation, back), { label: t('server.telegram.tryAgain'), action: { kind: 'ask', change, back } }]],
        };
      } else if (change.action === 'disconnect') {
        await options.disconnect(conversation.link);
        // The one answer that must arrive after the access ended.
        return deliver(conversation.chatId, conversation.messageId, escapeHtml(t('server.telegram.disconnected')), []);
      } else {
        const denied = denialText(conversation, change.action);
        screen = denied
          ? { html: escapeHtml(denied), rows: [backButton(conversation, back), webUiButton(conversation, '/')] }
          : change.action === 'addDecisions'
            ? await runBan(conversation, change)
            : await runDelete(conversation, change, back);
      }
    }
    await show(conversation, screen);
  }

  function isWithinRate(userId: number): boolean {
    const now = Date.now();
    const rate = rates.get(userId);
    if (!rate || now - rate.startedAt >= RATE_WINDOW_MS) {
      remember(rates, userId, { startedAt: now, count: 1 }, MAX_REMEMBERED_USERS);
      return true;
    }
    rate.count += 1;
    return rate.count <= RATE_LIMIT;
  }

  async function processUpdate(update: TelegramUpdate, from: { id: number; language_code?: string }): Promise<void> {
    if (!isWithinRate(from.id)) {
      const link = database.getTelegramLinkByAccount(String(from.id));
      // Only linked users get an answer: others must not be able to keep the bot busy.
      if (link && !link.ended_at && options.settings().actions.view) {
        await sendNotice(from.id, 'rate', translatorFor(link.user_id, from.language_code)('server.telegram.rateLimited'));
      }
      return;
    }
    if (update.message) await handleMessage(update.message);
    else if (update.callback_query) await handleButton(update.callback_query);
  }

  /** Handles one person's updates in order, without making others wait. */
  async function handleUpdate(update: TelegramUpdate): Promise<void> {
    const from = update.message?.from ?? update.callback_query?.from;
    if (!from || waitingUpdates >= MAX_WAITING_UPDATES) return;
    waitingUpdates += 1;
    const next = (queues.get(from.id) ?? Promise.resolve())
      .then(() => processUpdate(update, from))
      .catch((error: unknown) => {
        // A person who blocked the bot is not a fault, and neither is a bot that was turned off or removed. API errors never contain the token.
        if (!options.isActive() || (error instanceof TelegramApiError && error.code === 403)) return;
        console.warn(`[telegram] A bot message could not be handled: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        waitingUpdates -= 1;
        if (queues.get(from.id) === next) queues.delete(from.id);
      });
    queues.set(from.id, next);
    await next;
  }

  return { handleUpdate, send, translatorFor, syncCommands, clearCommands };
}
