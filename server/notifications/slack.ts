import type { ChatCard } from './chat';

const plain = (text: string) => ({ type: 'plain_text', text });

export function slackMessage({ header, fields, message, links }: ChatCard) {
  const blocks: Record<string, unknown>[] = [{ type: 'header', text: plain(header) }];
  if (message) blocks.push({ type: 'section', text: plain(message) });
  // Slack allows ten fields per section.
  for (let i = 0; i < fields.length; i += 10) {
    blocks.push({ type: 'section', fields: fields.slice(i, i + 10).map(field => plain(field.label + '\n' + field.value)) });
  }
  if (links.length) {
    const text = links.map(link => `<${link.url}|${link.label}>`).join('  ·  ');
    blocks.push({ type: 'section', text: { type: 'mrkdwn', verbatim: true, text } });
  }
  // Only application-generated links use mrkdwn.
  const text = header.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return { text, mrkdwn: false, unfurl_links: false, unfurl_media: false, blocks };
}
