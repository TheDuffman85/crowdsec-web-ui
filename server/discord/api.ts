import { setTimeout as sleep } from 'node:timers/promises';
import type { NotificationProviderContext } from '../notifications/providers';

export class DiscordError extends Error {
  constructor(message: string, readonly status: 400 | 409 | 502 = 400) {
    super(message);
  }
}

/** Only contact the Discord API. A redirect, response body or transport error could expose credentials. */
export async function callDiscord(
  fetchImpl: NotificationProviderContext['fetchImpl'],
  botToken: string,
  request: { kind: 'verify' } | { kind: 'send'; channelId: string; messageId?: string; message: unknown; test: boolean; signal: AbortSignal },
) {
  const editing = request.kind === 'send' && request.messageId !== undefined;
  if (editing && !/^[1-9]\d{0,19}$/.test(request.messageId || '')) throw new DiscordError('Invalid Discord message ID');
  const path = request.kind === 'verify' ? 'users/@me'
    : `channels/${request.channelId}/messages` + (editing ? '/' + request.messageId : '');
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(10_000);
    let response: Response;
    let data: { id?: string; bot?: boolean; username?: string; retry_after?: number } | null;
    try {
      response = await fetchImpl(`https://discord.com/api/v10/${path}`, {
        method: request.kind === 'verify' ? 'GET' : editing ? 'PATCH' : 'POST',
        headers: {
          Authorization: `Bot ${botToken}`,
          'User-Agent': 'DiscordBot (https://github.com/TheDuffman85/crowdsec-web-ui, 1.0)',
          'Content-Type': 'application/json',
        },
        body: request.kind === 'send' ? JSON.stringify(request.message) : undefined,
        signal: request.kind === 'send' ? AbortSignal.any([timeout, request.signal]) : timeout,
        redirect: 'error',
      });
      data = await response.json().catch(() => null);
    } catch {
      throw new DiscordError(timeout.aborted ? 'Discord did not answer in time' : 'Could not reach Discord', 502);
    }
    if (response.ok && typeof data?.id === 'string' && data.id) return data;
    if (response.status === 401) throw new DiscordError('Discord rejected the bot token. Check Settings → Integrations.');
    if (editing && (response.status === 404 || response.status === 403)) {
      throw new DiscordError('Discord could not edit the original alert. The message was deleted or the bot no longer has access.');
    }
    if (response.status === 403) throw new DiscordError('The Discord bot needs access to the channel and permission to send messages and embed links.');
    if (response.status === 404) throw new DiscordError('Discord could not find the channel. Check the channel ID and bot access.');
    if (response.status === 429) {
      const seconds = Number(data?.retry_after ?? response.headers.get('Retry-After'));
      if (request.kind === 'send' && !request.test && attempt < 2 && seconds > 0 && seconds <= 60) {
        try {
          await sleep(Math.ceil(seconds * 1000), undefined, { signal: request.signal });
        } catch {
          throw new DiscordError('Discord settings changed during delivery');
        }
        continue;
      }
      throw new DiscordError('Discord is limiting requests. Try again later.', 502);
    }
    throw new DiscordError(`Unexpected response from Discord (HTTP ${response.status})`, 502);
  }
}
