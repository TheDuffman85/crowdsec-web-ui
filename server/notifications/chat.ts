import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { chatFieldKeys, chatFields, chatFieldValue, chatSample, chatStatus } from '../../shared/chat';
import { chatAppearance } from '../../shared/chat-webhooks';
import { isUnspecifiedAddress } from '../../shared/source';
import { createTranslator } from '../i18n';
import type { NotificationProviderContext, NotificationProviderPayload } from './providers';

export function clip(value: string, limit: number) {
  return value.length > limit ? value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : value;
}

export function chatCard(config: ReturnType<typeof chatAppearance>, payload: NotificationProviderPayload, context: NotificationProviderContext) {
  const t = context.translate ?? createTranslator('en');
  const test = payload.rule_type === 'test';
  const metadata: NotificationProviderPayload['metadata'] = test
    ? { ...chatSample(payload.sent_at), kind: 'test' } : payload.metadata;
  const title = test ? t('pages.notifications.ruleTypes.ipBan') : payload.title;
  const header = clip(chatStatus(payload.severity, metadata, t).label + ' · ' + title, 150);
  const structured = metadata.event_type === 'alert' || metadata.event_type === 'decision' || payload.rule_type === 'ip-ban';
  const fields: { label: string; value: string }[] = [];
  const name = Array.isArray(metadata.instance_names) ? metadata.instance_names.join(', ') : metadata.instance_name || metadata.instance_id;
  if (name) fields.push({ label: t('tableColumns.instance'), value: clip(String(name), 240) });
  let ip = '';
  for (const key of chatFields) {
    const value = chatFieldValue(key, metadata, config.hiddenFields);
    if (value === null) continue;
    if (key === 'source' || key === 'value') {
      if (isUnspecifiedAddress(value)) continue;
      if (isIP(value) && !value.includes('%')) ip = value;
    }
    fields.push({ label: t(chatFieldKeys[key]), value: clip(value, 240) });
  }

  const links: { label: string; url: string }[] = [];
  if (config.dashboardUrl && metadata.kind !== 'test' && typeof metadata.instance_id === 'string') {
    const instance = metadata.instance_id;
    const base = new URL(config.dashboardUrl).href.replace(/\/+$/, '') + '/';
    if (ip && context.ipInspectorEnabled !== false) {
      links.push({ label: t('pages.ipInspector.title'), url: base + 'ip-inspector?' + new URLSearchParams({ ip, instance }) });
    }
    const id = String(metadata.alert_id ?? '');
    if (/^\d+$/.test(id) && !config.hiddenFields.includes('id')) {
      links.push({ label: t('pages.decisions.viewAlert', { id }), url: base + 'alerts?' + new URLSearchParams({ id, instance }) });
    }
  }
  return { header, fields, links, message: structured ? '' : clip(payload.message, 1500) };
}

export type ChatCard = ReturnType<typeof chatCard>;

/** Webhook URLs and transport errors can contain credentials. Only expose the service and status. */
export async function chatRequest(
  service: string, url: string, init: RequestInit, context: NotificationProviderContext, test: boolean,
) {
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    const timeout = AbortSignal.timeout(10_000);
    try {
      await context.assertUrlAllowed(url, service);
      response = await context.fetchImpl(url, { ...init, redirect: 'error', signal: timeout });
    } catch {
      throw new Error(timeout.aborted ? `${service} did not answer in time` : `Could not reach ${service}`);
    }
    if (response.status !== 429) return response;
    await response.body?.cancel().catch(() => {});
    const seconds = Number(response.headers.get('Retry-After'));
    if (attempt >= 2 || test || !(seconds > 0 && seconds <= 60)) throw new Error(`${service} is limiting requests. Try again later.`);
    await sleep(Math.ceil(seconds * 1000));
  }
}
