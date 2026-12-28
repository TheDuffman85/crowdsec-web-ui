import { chatFields, validateChatHiddenFields } from './chat';
import type { AlertMetaValue } from './contracts';

export const chatWebhooks = {
  slack: {
    name: 'Slack',
    accepts: (url: URL) => /^hooks\.slack(?:-gov)?\.com$/.test(url.host)
      && /^\/services\/[\w-]+\/[\w-]+\/[\w-]+$/.test(url.pathname) && !url.search,
  },
};

export type ChatWebhookType = keyof typeof chatWebhooks;

export function isChatWebhook(type: string): type is ChatWebhookType {
  return Object.hasOwn(chatWebhooks, type);
}

export function chatAppearance(raw: Record<string, AlertMetaValue>) {
  const hidden = raw.hiddenFields;
  return {
    dashboardUrl: typeof raw.dashboardUrl === 'string' ? raw.dashboardUrl.trim() : '',
    hiddenFields: chatFields.filter(field => Array.isArray(hidden) && hidden.includes(field)),
  };
}

export function chatWebhookConfig(raw: Record<string, AlertMetaValue> = {}) {
  return {
    webhookUrl: typeof raw.webhookUrl === 'string' ? raw.webhookUrl.trim() : '',
    ...chatAppearance(raw),
  };
}

export function httpsUrl(value: string) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash && !/[\s<>|\\]/.test(value)) return url;
  } catch {
    return null;
  }
  return null;
}

export function validateChatAppearance(raw: Record<string, AlertMetaValue>, service: string): string | null {
  const { dashboardUrl } = chatAppearance(raw);
  if (dashboardUrl) {
    const url = httpsUrl(dashboardUrl);
    if (!url || url.search || url.href.length > 1000) return 'Use the HTTPS base URL of the Web UI without credentials, query or fragment';
  }
  return validateChatHiddenFields(raw.hiddenFields, service);
}

export function validateChatWebhook(type: ChatWebhookType, raw: Record<string, AlertMetaValue>, stored = false): string | null {
  const service = chatWebhooks[type];
  if (!stored) {
    const url = httpsUrl(chatWebhookConfig(raw).webhookUrl);
    if (!url || !service.accepts(url)) return `Enter a valid ${service.name} incoming webhook URL`;
  }
  return validateChatAppearance(raw, service.name);
}
