import { TELEGRAM_BOT_TOKEN_PATTERN } from '../../shared/telegram';

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export const TELEGRAM_REQUEST_TIMEOUT_MS = 10_000;
const MAX_RETRY_WAIT_SECONDS = 60;

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type: 'private' | 'group' | 'supergroup' | 'channel';
  title?: string;
  username?: string;
  first_name?: string;
}

export interface TelegramMessage {
  message_id: number;
  date: number;
  chat: TelegramChat;
  from?: TelegramUser;
  text?: string;
  message_thread_id?: number;
  is_topic_message?: boolean;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramButton {
  text: string;
  callback_data?: string;
  url?: string;
}

/** A request Telegram refused, or one that never got an answer (`code` 0). Never contains the token. */
export class TelegramApiError extends Error {
  constructor(
    message: string,
    readonly code: number,
    readonly retryAfter: number | null = null,
    readonly migrateToChatId: string | null = null,
  ) {
    super(message);
    this.name = 'TelegramApiError';
  }
}

export interface TelegramApi {
  call: <T>(method: string, params?: Record<string, unknown>, options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<T>;
  /** Telegram's clock, from its last answer. Message ages must not depend on this server's clock. */
  now: () => number;
  /**
   * The most that Telegram's clock can be ahead of this server's (negative if it is behind), from the
   * last answer. Null if that is not known.
   */
  maxClockOffset: () => number | null;
}

export function createTelegramApi(options: { token: string; serverUrl: string; fetchImpl: FetchLike }): TelegramApi {
  const { token, serverUrl, fetchImpl } = options;
  // The token is part of the request path, so anything that could change the URL is refused.
  if (!TELEGRAM_BOT_TOKEN_PATTERN.test(token)) throw new TelegramApiError('The bot token is not valid', 401);
  const redact = (value: string) => value.replaceAll(token, '[token]').replaceAll(encodeURIComponent(token), '[token]');
  let clockOffsetMs = 0;
  let maxClockOffsetMs: number | null = null;

  async function call<T>(
    method: string,
    params: Record<string, unknown> = {},
    { timeoutMs = TELEGRAM_REQUEST_TIMEOUT_MS, signal }: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestedAt = Date.now();
    let response: Response;
    let payload: {
      ok?: boolean;
      result?: T;
      description?: string;
      error_code?: number;
      parameters?: { retry_after?: number; migrate_to_chat_id?: number | string };
    } | null;
    try {
      response = await fetchImpl(`${serverUrl}/bot${token}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        // Following a redirect would hand the token to another address.
        redirect: 'error',
      });
      payload = await response.json().catch(() => null);
    } catch (error) {
      const reason = timeout.aborted ? 'Telegram did not answer in time' : redact(error instanceof Error ? error.message : String(error));
      throw new TelegramApiError(timeout.aborted ? reason : `Telegram could not be reached: ${reason}`, 0);
    }
    const date = Date.parse(response.headers.get('date') ?? '');
    if (Number.isFinite(date)) {
      clockOffsetMs = date - Date.now();
      // The answer may have been written as early as the request was sent, and its time is cut to the second.
      maxClockOffsetMs = date + 1_000 - requestedAt;
    }
    if (response.ok && payload?.ok === true) return payload.result as T;
    const code = Number(payload?.error_code) || response.status;
    const retryAfter = Number(payload?.parameters?.retry_after);
    const migrated = payload?.parameters?.migrate_to_chat_id;
    throw new TelegramApiError(
      redact(String(payload?.description || `Telegram answered with status ${response.status}`)).slice(0, 300),
      code,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
      migrated === undefined ? null : String(migrated),
    );
  }

  return { call, now: () => Date.now() + clockOffsetMs, maxClockOffset: () => maxClockOffsetMs };
}

/** Repeats a call that Telegram rate-limited, waiting as long as it asks, up to a minute each time. */
export async function callWithRateLimit<T>(
  operation: () => Promise<T>,
  options: { retries: number; maxWaitSeconds?: number; wait?: (ms: number) => Promise<void> },
): Promise<T> {
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      // Other failures are not repeated: the message may have arrived.
      if (!(error instanceof TelegramApiError) || error.code !== 429 || attempt >= options.retries) throw error;
      const seconds = error.retryAfter ?? 1;
      if (seconds > (options.maxWaitSeconds ?? MAX_RETRY_WAIT_SECONDS)) throw error;
      await wait(seconds * 1_000);
    }
  }
}

export function telegramDisplayName(user: Pick<TelegramUser, 'id' | 'first_name' | 'last_name' | 'username'>): string {
  return [user.first_name, user.last_name].filter(Boolean).join(' ').trim().slice(0, 128) || user.username || String(user.id);
}
