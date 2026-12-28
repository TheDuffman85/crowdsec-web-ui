import { isIP } from 'node:net';
import {
  discordSample, discordStatus, discordFieldKeys, discordFields, discordFieldValue, discordMentions, mentionKeys,
  type DiscordConfig,
} from '../../shared/discord';
import { isUnspecifiedAddress } from '../../shared/source';
import type { Translator } from '../i18n';
import type { NotificationProviderPayload } from '../notifications/providers';

function clip(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function plain(text: string) {
  // Alert values can include untrusted Markdown or Discord formatting.
  return text.replace(/([\\*_~`>|[\]()<#])/g, '\\$1').replaceAll('@', '@\u200b');
}

function instanceName(metadata: NotificationProviderPayload['metadata']) {
  return Array.isArray(metadata.instance_names)
    ? metadata.instance_names.join(', ')
    : String(metadata.instance_name || metadata.instance_id || '');
}

export function buildDiscordMessage(config: DiscordConfig, payload: NotificationProviderPayload, t: Translator) {
  if (payload.rule_type === 'test') {
    payload = {
      ...payload, title: t('pages.notifications.ruleTypes.ipBan'),
      metadata: { ...discordSample(payload.sent_at), kind: 'test' },
    };
  }
  const { title, message, sent_at, severity, metadata } = payload;
  const status = discordStatus(severity, metadata, t);
  const fields: { name: string; value: string; inline: boolean }[] = [];
  const instance = instanceName(metadata);
  if (instance) fields.push({ name: t('tableColumns.instance'), value: clip(plain(instance), 240), inline: true });

  const links: string[] = [];
  for (const key of discordFields) {
    const value = discordFieldValue(key, metadata, config.hiddenFields);
    if (value === null) continue;
    if (key === 'source' || key === 'value') {
      if (isUnspecifiedAddress(value)) continue;
      if (isIP(value) && !value.includes('%')) {
        const ip = encodeURIComponent(value);
        links.push(`[CrowdSec Intelligence](https://app.crowdsec.net/cti/${ip})`,
          `[AbuseIPDB](https://www.abuseipdb.com/check/${ip})`,
          `[VirusTotal](https://www.virustotal.com/gui/ip-address/${ip})`);
      }
    }
    const time = key === 'created_at' || key === 'stop_at' ? Math.floor(Date.parse(value) / 1000) : NaN;
    fields.push({
      name: t(discordFieldKeys[key]),
      value: Number.isFinite(time) ? `<t:${time}:f> (<t:${time}:R>)` : clip(plain(value), 240),
      inline: key !== 'message',
    });
  }
  if (typeof metadata.cve_id === 'string' && /^CVE-\d{4}-\d+$/i.test(metadata.cve_id)) {
    links.push(`[NVD](https://nvd.nist.gov/vuln/detail/${metadata.cve_id})`);
  }

  const tags = metadata.kind === 'test' ? [] : discordMentions(config[mentionKeys[severity]]);
  const users = tags.filter(tag => tag.startsWith('<@') && !tag.startsWith('<@&')).map(tag => tag.slice(2, -1));
  const roles = tags.filter(tag => tag.startsWith('<@&')).map(tag => tag.slice(3, -1));
  const structured = metadata.event_type === 'alert' || metadata.event_type === 'decision' || payload.rule_type === 'ip-ban';
  const description = [structured ? '' : clip(plain(message), 1800), links.join(' · ')].filter(Boolean).join('\n\n');
  return {
    content: tags.join(' ') || undefined,
    allowed_mentions: { parse: tags.some(tag => tag.startsWith('@')) ? ['everyone'] : [], users, roles },
    embeds: [{
      color: status.color,
      author: config.author ? { name: config.author } : undefined,
      title: clip(`${status.label} · ${plain(title)}`, 256),
      url: config.dashboardUrl || undefined,
      description: description || undefined,
      fields,
      footer: { text: clip(String(config.footer || payload.app_name), 512) },
      timestamp: sent_at,
    }],
  };
}

export function buildDiscordUpdate(
  config: DiscordConfig, payload: NotificationProviderPayload, t: Translator,
  original: NonNullable<ReturnType<import('../database').CrowdsecDatabase['getDiscordAlert']>>,
) {
  // A later configuration change must not expose fields omitted from the original alert.
  const hiddenFields = [...new Set([...config.hiddenFields, ...JSON.parse(original.hidden_fields)])];
  const [alert] = buildDiscordMessage({ ...config, hiddenFields }, {
    ...payload, title: original.title, severity: original.severity, sent_at: original.created_at,
    rule_type: 'new-alert-decision', metadata: JSON.parse(original.metadata_json),
  }, t).embeds;
  // Discord only displays the first embed for each URL. Keep the dashboard link on the alert.
  const [decision] = buildDiscordMessage({ ...config, dashboardUrl: '' }, payload, t).embeds;
  // Discord counts text across all embeds. Keep both cards within 3,000 characters
  // each, even for long localized fields, without splitting surrogate pairs.
  for (const embed of [alert, decision]) {
    const fixed = embed.title.length + (embed.author?.name.length || 0) + embed.footer.text.length
      + (embed.description?.length || 0) + embed.fields.reduce((sum, field) => sum + field.name.length, 0);
    const limit = Math.max(1, Math.floor((3000 - fixed) / Math.max(embed.fields.length, 1)));
    for (const field of embed.fields) field.value = clip(field.value, limit);
  }
  return { allowed_mentions: { parse: [] }, embeds: [alert, decision] };
}
