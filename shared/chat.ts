import type { AlertMetaValue, NotificationSeverity } from './contracts';

export const severityKeys = {
  info: 'pages.notifications.severityInfo',
  warning: 'pages.notifications.severityWarning',
  critical: 'pages.notifications.severityCritical',
};

export const chatFieldKeys = {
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
export type ChatField = keyof typeof chatFieldKeys;
export const chatFields = Object.keys(chatFieldKeys) as ChatField[];

/** Checks hidden fields as they were sent. Normalization drops unknown ones, which would show what was meant to be hidden. */
export function validateChatHiddenFields(hidden: unknown, service: string): string | null {
  if (hidden === undefined) return null;
  return Array.isArray(hidden) && hidden.every(key => (chatFields as unknown[]).includes(key))
    ? null
    : `${service} hiddenFields must be a list of: ${chatFields.join(', ')}`;
}

/** The text of a field, or null if the event has none, it is hidden, or it could reveal a hidden source. */
export function chatFieldValue(key: ChatField, metadata: Record<string, AlertMetaValue>, hidden: readonly unknown[]): string | null {
  // Decisions also carry the ID of their alert.
  const raw = key === 'id' ? metadata.decision_id ?? metadata.alert_id : metadata[key];
  if (hidden.includes(key) || raw == null || raw === '' || raw === '—') return null;
  // The description of an alert usually names the attacking address. It can be spelled differently or
  // lie within a hidden range, so it is left out without looking for the address.
  if (key === 'message' && hidden.includes('source')) return null;
  return String(raw);
}

export function chatSample(sentAt: string) {
  return {
    instance_name: 'example-lapi', value: '192.0.2.1', type: 'ban', country: 'PT',
    scenario: 'crowdsecurity/ssh-bf', target: 'ssh', decision_id: '1', created_at: sentAt, stop_at: new Date(Date.parse(sentAt) + 3600000).toISOString(),
  };
}

export function chatStatus(severity: NotificationSeverity, metadata: Record<string, AlertMetaValue>, t: (key: string) => string) {
  const labels = [t(severityKeys[severity])];
  if (metadata.kind === 'test') labels.unshift(t('server.notifications.test.ruleName'));
  if (metadata.simulated === true) labels.unshift(t('pages.dashboard.simulation'));
  if (metadata.recovered_at) labels.unshift(t('pages.notifications.chatRecovered'));
  const color = metadata.recovered_at ? 0x16a34a : { info: 0x2563eb, warning: 0xd97706, critical: 0xdc2626 }[severity];
  return { label: labels.join(' · '), color };
}
