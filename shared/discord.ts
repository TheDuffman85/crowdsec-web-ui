import type { AlertMetaValue, ManagedSettingSource, NotificationSeverity } from './contracts';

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

export const severityKeys = {
  info: 'pages.notifications.severityInfo',
  warning: 'pages.notifications.severityWarning',
  critical: 'pages.notifications.severityCritical',
};
export const mentionKeys = {
  info: 'mentionsInfo', warning: 'mentionsWarning', critical: 'mentionsCritical',
} as const;
export const discordFieldKeys = {
  source: 'pages.notifications.chatSource',
  scenario: 'tableColumns.scenario',
  machine: 'tableColumns.machine',
  events_count: 'pages.notifications.chatEvents',
  value: 'tableColumns.value',
  type: 'tableColumns.action',
  country: 'tableColumns.country',
  stop_at: 'tableColumns.expiration',
};
export type DiscordField = keyof typeof discordFieldKeys;
export const discordFields = Object.keys(discordFieldKeys) as DiscordField[];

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
    hiddenFields: discordFields.filter(key => Array.isArray(hidden) && hidden.includes(key)),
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

export function validateDiscordConfig(raw: Record<string, AlertMetaValue>): string | null {
  const config = discordConfig(raw);
  if (!/^[1-9]\d{0,19}$/.test(config.discordChannelId) || BigInt(config.discordChannelId) > 0xffffffffffffffffn) {
    return 'Enter a Discord channel ID as a string of digits';
  }
  if (config.author.length > 256 || config.footer.length > 512) return 'Discord author or footer is too long';
  if (config.dashboardUrl && (!validHttpsUrl(config.dashboardUrl) || config.dashboardUrl.length > 1000)) {
    return 'Use a valid HTTPS URL for the Discord dashboard';
  }
  for (const key of Object.values(mentionKeys)) {
    const tags = discordMentions(config[key]);
    if (tags.length > 100 || tags.join(' ').length > 2000 || tags.some(tag => !/^(?:@everyone|@here|<@&?\d{1,20}>)$/.test(tag))) {
      return 'Use @everyone, @here, <@userID> or <@&roleID> for Discord mentions';
    }
  }
  return null;
}

export function discordSample(sentAt: string) {
  return {
    instance_name: 'example-lapi', value: '192.0.2.1', type: 'ban', country: 'PT',
    scenario: 'crowdsecurity/ssh-bf', stop_at: new Date(Date.parse(sentAt) + 3600000).toISOString(),
  };
}

export function discordStatus(severity: NotificationSeverity, metadata: Record<string, AlertMetaValue>, t: (key: string) => string) {
  const labels = [t(severityKeys[severity])];
  if (metadata.kind === 'test') labels.unshift(t('server.notifications.test.ruleName'));
  if (metadata.simulated === true) labels.unshift(t('pages.dashboard.simulation'));
  if (metadata.recovered_at) labels.unshift(t('pages.notifications.chatRecovered'));
  const color = metadata.recovered_at ? 0x16a34a : { info: 0x2563eb, warning: 0xd97706, critical: 0xdc2626 }[severity];
  return { label: labels.join(' · '), color };
}
