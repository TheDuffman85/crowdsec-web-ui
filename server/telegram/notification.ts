import type { TelegramApi } from './api';
import { TelegramApiError, callWithRateLimit } from './api';

const MESSAGE_LIMIT = 4_096;
const TITLE_LIMIT = 256;

export interface TelegramNotification {
  chatId: string;
  topicId: string;
  silent: boolean;
  title: string;
  message: string;
  /** Tests run while a page waits for them, so they report a rate limit instead of waiting. */
  test: boolean;
}

/** Cuts text to a number of UTF-16 units, as Telegram counts them, without splitting a character. */
export function truncateText(value: string, limit: number): string {
  if (value.length <= limit) return value;
  let end = limit - 1;
  const last = value.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${value.slice(0, end)}…`;
}

/** Plain text with an entity for the bold title: alert text can hold anything an attacker logs, and needs no escaping this way. */
export function buildNotificationMessage(notification: TelegramNotification): Record<string, unknown> {
  // Telegram trims surrounding whitespace itself, which would shift the bold range.
  const title = truncateText(notification.title.trim(), TITLE_LIMIT);
  const message = notification.message.trim();
  const text = truncateText(title && message ? `${title}\n\n${message}` : title || message, MESSAGE_LIMIT);
  return {
    chat_id: notification.chatId,
    ...(notification.topicId ? { message_thread_id: Number(notification.topicId) } : {}),
    text,
    ...(title ? { entities: [{ type: 'bold', offset: 0, length: title.length }] } : {}),
    // A preview would make Telegram fetch addresses taken from an attack.
    link_preview_options: { is_disabled: true },
    disable_notification: notification.silent,
  };
}

export function describeNotificationError(error: unknown): string {
  if (!(error instanceof TelegramApiError)) return error instanceof Error ? error.message : String(error);
  if (error.migrateToChatId) {
    return `This group was upgraded and has a new chat ID: ${error.migrateToChatId}. Update the chat ID of this destination.`;
  }
  const description = error.message;
  if (error.code === 401 || error.code === 404) return 'Telegram rejected the bot token. Check it under Settings → Integrations.';
  if (error.code === 429) return `Telegram is limiting messages to this chat${error.retryAfter ? `. Try again in ${error.retryAfter} seconds` : ''}.`;
  if (/chat not found/i.test(description)) return 'Telegram cannot find this chat. Check the chat ID, and that the bot was added to the chat or started by its user.';
  if (/bot was blocked/i.test(description)) return 'The user blocked the bot. They have to unblock it in Telegram first.';
  if (/kicked|not a member|not enough rights|have no rights|need administrator rights/i.test(description)) {
    return 'The bot may not write in this chat. Add it to the chat, or make it an administrator of the channel.';
  }
  if (/can't initiate|cannot initiate/i.test(description)) return 'The user has to open the bot in Telegram and press Start first.';
  if (/thread not found|topic/i.test(description)) return 'Telegram cannot find this topic. Check the topic ID.';
  return error.code === 0 ? description : `Telegram refused the message: ${description}`;
}

export async function sendTelegramNotification(
  api: TelegramApi,
  notification: TelegramNotification,
  wait?: (ms: number) => Promise<void>,
): Promise<void> {
  try {
    await callWithRateLimit(
      () => api.call('sendMessage', buildNotificationMessage(notification)),
      { retries: notification.test ? 0 : 2, wait },
    );
  } catch (error) {
    throw new Error(describeNotificationError(error));
  }
}
