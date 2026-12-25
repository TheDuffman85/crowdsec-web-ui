import type { ManagedSettingSource } from '../../shared/contracts';
import {
  DEFAULT_TELEGRAM_SETTINGS, TELEGRAM_ACTIONS, TELEGRAM_BOT_TOKEN_PATTERN, TELEGRAM_MAX_LOCAL_EXPIRY_DAYS, TELEGRAM_MAX_SSO_EXPIRY_DAYS,
  type TelegramManagedKey, type TelegramSettings, type UpdateTelegramSettingsRequest,
} from '../../shared/telegram';
import { normalizeHttpBaseUrl } from '../config-file';
import { resolveManagedSettingSource, type RuntimeConfig } from '../config';
import type { CrowdsecDatabase } from '../database';
import type { NotificationSecretStore } from '../notifications/secret-store';

const SETTINGS_KEY = 'telegram_settings';
export const TELEGRAM_TURNED_OFF = 'Telegram is turned off. Turn it on under Settings → Integrations.';

export class TelegramSettingsError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 400, readonly code?: string) {
    super(message);
  }
}

/** What is stored. `resumedAt` is internal: it is never part of the settings that are shown. */
interface TelegramDocument {
  settings: TelegramSettings;
  token: string | null;
  /** When Telegram was turned on again (in ms), until everything sent before that has been dropped. */
  resumedAt: number | null;
}

export interface TelegramSettingsStore {
  get: () => TelegramSettings;
  token: () => string | null;
  managed: () => Partial<Record<TelegramManagedKey, ManagedSettingSource>>;
  /** Checks an update and returns what to store, without storing it. */
  prepare: (input: unknown) => TelegramDocument;
  save: (next: TelegramDocument) => void;
  /** When Telegram was turned on again, while messages from before that may still be waiting. Otherwise null. */
  resumedAt: () => number | null;
  /** Notes that nothing from before `resumedAt` is waiting any more. */
  finishResuming: (resumedAt: number) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isDays(value: unknown, maximum: number): value is number {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= maximum;
}

/** Reads saved settings. Anything missing or damaged falls back to its default, so to "off" for actions. Settings from before there was a switch are on. */
function readSaved(raw: Record<string, unknown>): TelegramDocument {
  const actions = isRecord(raw.actions) ? raw.actions : {};
  return {
    settings: {
      enabled: raw.enabled !== false,
      actions: {
        view: actions.view === true,
        deleteDecisions: actions.deleteDecisions === true,
        addDecisions: actions.addDecisions === true,
        deleteAlerts: actions.deleteAlerts === true,
      },
      localExpiryDays: raw.localExpiryDays === null || isDays(raw.localExpiryDays, TELEGRAM_MAX_LOCAL_EXPIRY_DAYS)
        ? raw.localExpiryDays as number | null
        : DEFAULT_TELEGRAM_SETTINGS.localExpiryDays,
      ssoExpiryDays: isDays(raw.ssoExpiryDays, TELEGRAM_MAX_SSO_EXPIRY_DAYS) ? raw.ssoExpiryDays : DEFAULT_TELEGRAM_SETTINGS.ssoExpiryDays,
      webUiUrl: typeof raw.webUiUrl === 'string' ? normalizeHttpBaseUrl(raw.webUiUrl) ?? '' : '',
    },
    token: typeof raw.botToken === 'string' && TELEGRAM_BOT_TOKEN_PATTERN.test(raw.botToken) ? raw.botToken : null,
    resumedAt: typeof raw.resumedAt === 'number' && Number.isFinite(raw.resumedAt) ? raw.resumedAt : null,
  };
}

export function createTelegramSettingsStore(options: {
  config: Pick<RuntimeConfig, 'telegram' | 'configEnvironmentOverrides'>;
  database: CrowdsecDatabase;
  secretStore: NotificationSecretStore;
}): TelegramSettingsStore {
  const { database, secretStore } = options;
  const configured = options.config.telegram;

  function load(): TelegramDocument {
    const raw = database.getMeta(SETTINGS_KEY)?.value;
    if (!raw) return readSaved({});
    try {
      return readSaved(secretStore.parseConfig(raw).config);
    } catch (error) {
      console.warn(`[telegram] Saved settings could not be read, so the bot stays off: ${error instanceof Error ? error.message : String(error)}`);
      return readSaved({});
    }
  }
  // Read on every message, so kept in memory; only `save` changes it.
  let saved = load();

  const managed: Partial<Record<TelegramManagedKey, ManagedSettingSource>> = {};
  const lock = (key: TelegramManagedKey, path: string, value: unknown) => {
    if (value !== undefined) managed[key] = resolveManagedSettingSource(options.config.configEnvironmentOverrides, path);
  };
  lock('botToken', 'telegram.botToken', configured.botToken);
  lock('webUiUrl', 'telegram.webUiUrl', configured.webUiUrl);
  for (const action of TELEGRAM_ACTIONS) lock(action, `telegram.actions.${action}`, configured.actions[action]);
  lock('localExpiryDays', 'telegram.linkExpiry.localDays', configured.localExpiryDays);
  lock('ssoExpiryDays', 'telegram.linkExpiry.ssoDays', configured.ssoExpiryDays);

  function get(): TelegramSettings {
    const actions = { ...saved.settings.actions, ...configured.actions };
    return {
      enabled: saved.settings.enabled,
      // Every other action starts from a list, so none works while viewing is off.
      actions: {
        view: actions.view,
        deleteDecisions: actions.view && actions.deleteDecisions,
        addDecisions: actions.view && actions.addDecisions,
        deleteAlerts: actions.view && actions.deleteAlerts,
      },
      localExpiryDays: configured.localExpiryDays !== undefined ? configured.localExpiryDays : saved.settings.localExpiryDays,
      ssoExpiryDays: configured.ssoExpiryDays ?? saved.settings.ssoExpiryDays,
      webUiUrl: configured.webUiUrl ?? saved.settings.webUiUrl,
    };
  }

  function prepare(input: unknown): TelegramDocument {
    if (!isRecord(input)) throw new TelegramSettingsError('Invalid request body');
    const body = input as UpdateTelegramSettingsRequest;
    const refuseManaged = (key: TelegramManagedKey) => {
      if (managed[key]) throw new TelegramSettingsError(`${managed[key].path} is managed by the application configuration`, 409, 'MANAGED_BY_CONFIG');
    };
    const next = structuredClone(saved);
    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') throw new TelegramSettingsError('enabled must be a boolean');
      next.settings.enabled = body.enabled;
    }
    if (body.botToken !== undefined) {
      refuseManaged('botToken');
      if (typeof body.botToken !== 'string') throw new TelegramSettingsError('Invalid bot token');
      const token = body.botToken.trim();
      if (token && !TELEGRAM_BOT_TOKEN_PATTERN.test(token)) {
        throw new TelegramSettingsError('This is not a bot token. Copy it from @BotFather; it looks like 123456789:ABC…', 400, 'INVALID_TOKEN');
      }
      next.token = token || null;
      // The first bot works right away, even if an earlier one was turned off before it was removed.
      if (token && !saved.token && body.enabled === undefined) next.settings.enabled = true;
    }
    if (body.webUiUrl !== undefined) {
      refuseManaged('webUiUrl');
      const url = typeof body.webUiUrl === 'string' ? body.webUiUrl.trim() : null;
      const normalized = url ? normalizeHttpBaseUrl(url) : '';
      if (url === null || normalized === null) throw new TelegramSettingsError('The web UI address must be an http or https URL', 400, 'INVALID_WEB_UI_URL');
      next.settings.webUiUrl = normalized;
    }
    if (body.actions !== undefined) {
      if (!isRecord(body.actions)) throw new TelegramSettingsError('Invalid actions');
      for (const [key, value] of Object.entries(body.actions)) {
        const action = TELEGRAM_ACTIONS.find((candidate) => candidate === key);
        if (!action || typeof value !== 'boolean') throw new TelegramSettingsError('Invalid actions');
        refuseManaged(action);
        next.settings.actions[action] = value;
      }
    }
    if (body.localExpiryDays !== undefined) {
      refuseManaged('localExpiryDays');
      if (body.localExpiryDays !== null && !isDays(body.localExpiryDays, TELEGRAM_MAX_LOCAL_EXPIRY_DAYS)) {
        throw new TelegramSettingsError(`Choose between 1 and ${TELEGRAM_MAX_LOCAL_EXPIRY_DAYS} days`);
      }
      next.settings.localExpiryDays = body.localExpiryDays;
    }
    if (body.ssoExpiryDays !== undefined) {
      refuseManaged('ssoExpiryDays');
      if (!isDays(body.ssoExpiryDays, TELEGRAM_MAX_SSO_EXPIRY_DAYS)) {
        throw new TelegramSettingsError(`Choose between 1 and ${TELEGRAM_MAX_SSO_EXPIRY_DAYS} days for SSO accounts`);
      }
      next.settings.ssoExpiryDays = body.ssoExpiryDays;
    }
    if (next.settings.enabled !== saved.settings.enabled) next.resumedAt = next.settings.enabled ? Date.now() : null;
    return next;
  }

  function save(next: TelegramDocument): void {
    const document = {
      ...next.settings,
      ...(next.token ? { botToken: next.token } : {}),
      ...(next.resumedAt === null ? {} : { resumedAt: next.resumedAt }),
    };
    database.setMeta(SETTINGS_KEY, secretStore.serializeConfig(document, Boolean(next.token)));
    saved = next;
  }

  return {
    get,
    token: () => configured.botToken ?? saved.token,
    managed: () => managed,
    prepare,
    save,
    resumedAt: () => saved.resumedAt,
    finishResuming(resumedAt) {
      // It may have been turned off, or off and on, in the meantime.
      if (saved.resumedAt === resumedAt) save({ ...saved, resumedAt: null });
    },
  };
}
