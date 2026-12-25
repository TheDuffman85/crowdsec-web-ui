import type { ManagedSettingSource } from './contracts';

/** What linked users may do from Telegram. Every action is off until an administrator turns it on. */
export interface TelegramActions {
  view: boolean;
  deleteDecisions: boolean;
  addDecisions: boolean;
  deleteAlerts: boolean;
}

export type TelegramAction = keyof TelegramActions;
export const TELEGRAM_ACTIONS: readonly TelegramAction[] = ['view', 'deleteDecisions', 'addDecisions', 'deleteAlerts'];

/** How a linked user signed in to the web UI when linking; it decides their role and expiry limit. */
export type TelegramAuthKind = 'local' | 'sso';

export const TELEGRAM_DEFAULT_EXPIRY_DAYS = 90;
export const TELEGRAM_MAX_LOCAL_EXPIRY_DAYS = 3650;
/** SSO links always expire: removal at the identity provider is only noticed at the next SSO sign-in. */
export const TELEGRAM_MAX_SSO_EXPIRY_DAYS = 365;
export const TELEGRAM_DEFAULT_SERVER_URL = 'https://api.telegram.org';

export interface TelegramSettings {
  /** Turned off, nothing is sent or received through Telegram, but everything stays set up. */
  enabled: boolean;
  actions: TelegramActions;
  /** Days a link of a local account lasts after the last web sign-in; null for no limit. */
  localExpiryDays: number | null;
  ssoExpiryDays: number;
  /** Public address of this web UI, for the button in bot messages. Empty hides the button. */
  webUiUrl: string;
}

export const DEFAULT_TELEGRAM_SETTINGS: Readonly<TelegramSettings> = {
  enabled: true,
  actions: { view: false, deleteDecisions: false, addDecisions: false, deleteAlerts: false },
  localExpiryDays: TELEGRAM_DEFAULT_EXPIRY_DAYS,
  ssoExpiryDays: TELEGRAM_DEFAULT_EXPIRY_DAYS,
  webUiUrl: '',
};

/** Settings the application config sets, which locks them in Settings. */
export interface TelegramConfig {
  botToken?: string;
  /** Bot API server. Only the application config can change it: that server could impersonate users. */
  serverUrl: string;
  webUiUrl?: string;
  actions: Partial<TelegramActions>;
  localExpiryDays?: number | null;
  ssoExpiryDays?: number;
}

export type TelegramManagedKey = 'botToken' | 'webUiUrl' | TelegramAction | 'localExpiryDays' | 'ssoExpiryDays';

export type TelegramBotProblem = 'token' | 'conflict' | 'webhook' | 'network';

export interface TelegramSettingsResponse {
  settings: TelegramSettings;
  managed: Partial<Record<TelegramManagedKey, ManagedSettingSource>>;
  tokenConfigured: boolean;
  botUsername: string | null;
  /** Why the bot cannot receive messages, or null while it works or is not needed. */
  problem: TelegramBotProblem | null;
  /** Bot actions need users to check, so they stay off without dashboard authentication. */
  authEnabled: boolean;
}

export interface UpdateTelegramSettingsRequest {
  enabled?: boolean;
  /** A new token, or an empty string to remove the bot. Omitted keeps the saved one. */
  botToken?: string;
  webUiUrl?: string;
  actions?: Partial<TelegramActions>;
  localExpiryDays?: number | null;
  ssoExpiryDays?: number;
}

export interface TelegramConnectStart {
  id: string;
  expiresAt: string;
  privateUrl: string;
  groupUrl: string;
  /** Message to send in a chat or topic instead of opening a link. */
  command: string;
}

export interface TelegramConnectedChat {
  id: string;
  title: string;
  topicId: string | null;
}

export interface TelegramConnectStatus {
  status: 'waiting' | 'connected' | 'expired';
  chat?: TelegramConnectedChat;
  /** Why the message from the chat cannot arrive, while waiting. */
  problem: TelegramBotProblem | null;
}

export interface TelegramAccount {
  id: string;
  name: string;
  username: string | null;
}

export interface TelegramLinkSummary {
  account: TelegramAccount;
  linkedAt: string;
  /** The sign-in the link was made with. It sets the role, and only it can extend the link or give it more access. */
  signIn: TelegramAuthKind;
  allowChanges: boolean;
  /** The user's own, shorter limit; null uses the administrator's. */
  maxDays: number | null;
  /** When access pauses without another web sign-in; null for never. */
  expiresAt: string | null;
  expired: boolean;
  /** Whether the sign-in the link was made with still exists, for example after the identity provider was changed. */
  valid: boolean;
}

export interface TelegramLinkResponse {
  /** Whether linking is offered: a bot is set up and viewing is turned on. */
  available: boolean;
  botUsername: string | null;
  link: TelegramLinkSummary | null;
  /** How the user is signed in now. */
  signIn: TelegramAuthKind;
  /** The administrator's limit for this sign-in type; null for no limit. */
  limitDays: number | null;
  /** Whether an administrator allows any change from Telegram. */
  changesAvailable: boolean;
  /** How the user confirms their identity: not needed right after signing in. */
  reauth: 'none' | 'password' | 'sso';
  totpEnabled: boolean;
}

export interface TelegramLinkStart {
  id: string;
  url: string;
  expiresAt: string;
}

export interface TelegramLinkAttempt {
  status: 'waiting' | 'confirm' | 'expired';
  account?: TelegramAccount;
}

/** Bot tokens as @BotFather issues them. The strict format also keeps a token from altering request URLs. */
export const TELEGRAM_BOT_TOKEN_PATTERN = /^\d{3,20}:[A-Za-z0-9_-]{20,100}$/;
/** A numeric chat ID (negative for groups) or the public name of a channel or group. */
export const TELEGRAM_CHAT_ID_PATTERN = /^(?:-?\d{1,20}|@[A-Za-z]\w{3,31})$/;
