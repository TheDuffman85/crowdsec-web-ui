import { chatFields } from './chat';
import type { AlertMetaValue, ManagedSettingSource } from './contracts';

export interface DiscordSettingsResponse {
  settings: { enabled: boolean };
  tokenConfigured: boolean;
  botUsername: string | null;
  managed: { botToken?: ManagedSettingSource };
}

export interface UpdateDiscordSettingsRequest {
  enabled?: boolean;
  /** Omit to keep the current token or send an empty string to remove it. */
  botToken?: string;
}

export const DISCORD_TOKEN_PATTERN = /^[A-Za-z0-9._-]{20,256}$/;

export const mentionKeys = {
  info: 'mentionsInfo', warning: 'mentionsWarning', critical: 'mentionsCritical',
} as const;
export function discordConfig(raw: Record<string, AlertMetaValue> = {}) {
  const field = (key: string) => typeof raw[key] === 'string' ? raw[key].trim() : '';
  const hidden = raw.hiddenFields;
  return {
    discordChannelId: field('discordChannelId'),
    author: field('author'),
    footer: field('footer'),
    dashboardUrl: field('dashboardUrl'),
    mentionsInfo: field('mentionsInfo'),
    mentionsWarning: field('mentionsWarning'),
    mentionsCritical: field('mentionsCritical'),
    hiddenFields: chatFields.filter(key => Array.isArray(hidden) && hidden.includes(key)),
  };
}

export type DiscordConfig = ReturnType<typeof discordConfig>;

export function discordMentions(input: string) {
  return [...new Set(input.split(/[\s,]+/).filter(Boolean))];
}

function validHttpsUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function isDiscordId(value: string): boolean {
  return /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
}

function isDiscordMention(tag: string): boolean {
  const id = /^<@&?(\d+)>$/.exec(tag)?.[1];
  return id === undefined ? tag === '@everyone' || tag === '@here' : isDiscordId(id);
}

export function validateDiscordConfig(raw: Record<string, AlertMetaValue>): string | null {
  const config = discordConfig(raw);
  if (!isDiscordId(config.discordChannelId)) return 'Enter a Discord channel ID as a string of digits';
  if (config.author.length > 256 || config.footer.length > 512) return 'Discord author or footer is too long';
  if (config.dashboardUrl && (!validHttpsUrl(config.dashboardUrl) || config.dashboardUrl.length > 1000)) {
    return 'Use a valid HTTPS URL for the Discord dashboard';
  }
  for (const key of Object.values(mentionKeys)) {
    const tags = discordMentions(config[key]);
    if (tags.length > 100 || tags.join(' ').length > 2000 || !tags.every(isDiscordMention)) {
      return 'Use @everyone, @here, <@userID> or <@&roleID> for Discord mentions';
    }
  }
  return null;
}
