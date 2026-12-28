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
  target: 'tableColumns.target',
  machine: 'tableColumns.machine',
  events_count: 'pages.notifications.chatEvents',
  value: 'tableColumns.value',
  type: 'tableColumns.action',
  country: 'tableColumns.country',
  created_at: 'tableColumns.time',
  stop_at: 'tableColumns.expiration',
  id: 'tableColumns.id',
  message: 'tableColumns.message',
};
export type DiscordField = keyof typeof discordFieldKeys;
export const discordFields = Object.keys(discordFieldKeys) as DiscordField[];

export function discordConfig(raw: Record<string, AlertMetaValue> = {}) {
  const field = (key: string) => typeof raw[key] === 'string' ? raw[key].trim() : '';
  const hidden = raw.hiddenFields;
  return {
    discordChannelId: field('discordChannelId'),
    updateAlert: raw.updateAlert === true,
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

function isDiscordId(value: string): boolean {
  return /^[1-9]\d{0,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn;
}

function isDiscordMention(tag: string): boolean {
  const id = /^<@&?(\d+)>$/.exec(tag)?.[1];
  return id === undefined ? tag === '@everyone' || tag === '@here' : isDiscordId(id);
}

/** Checks hidden fields as they were sent. `discordConfig` drops unknown ones, which would show what was meant to be hidden. */
export function validateDiscordHiddenFields(hidden: unknown): string | null {
  if (hidden === undefined) return null;
  return Array.isArray(hidden) && hidden.every(key => (discordFields as unknown[]).includes(key))
    ? null
    : `Discord hiddenFields must be a list of: ${discordFields.join(', ')}`;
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

/** The text of a field, or null if the event has none, it is hidden, or it could reveal a hidden source. */
export function discordFieldValue(key: DiscordField, metadata: Record<string, AlertMetaValue>, hidden: readonly unknown[]): string | null {
  // Decisions also carry the ID of their alert.
  const raw = key === 'id' ? metadata.decision_id ?? metadata.alert_id : metadata[key];
  if (hidden.includes(key) || raw == null || raw === '' || raw === '—') return null;
  // The description of an alert usually names the attacking address. It can be spelled differently or
  // lie within a hidden range, so it is left out without looking for the address.
  if (key === 'message' && hidden.includes('source')) return null;
  return String(raw);
}

export function discordSample(sentAt: string) {
  return {
    instance_name: 'example-lapi', value: '192.0.2.1', type: 'ban', country: 'PT',
    scenario: 'crowdsecurity/ssh-bf', target: 'ssh', decision_id: '1', created_at: sentAt, stop_at: new Date(Date.parse(sentAt) + 3600000).toISOString(),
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
