import { DISCORD_TOKEN_PATTERN, type DiscordSettingsResponse, type UpdateDiscordSettingsRequest } from '../../shared/discord';
import { resolveManagedSettingSource, type RuntimeConfig } from '../config';
import type { CrowdsecDatabase } from '../database';
import { getServerTranslator } from '../i18n';
import type { NotificationProviderContext } from '../notifications/providers';
import type { NotificationSecretStore } from '../notifications/secret-store';
import type { DatabaseWrite } from '../sync-worker-client';
import { callDiscord, DiscordError } from './api';
import { buildDiscordMessage, buildDiscordUpdate } from './notification';

const SETTINGS_KEY = 'discord_settings';
type Saved = { enabled: boolean; botToken?: string; botUsername?: string };

export function createDiscordService(options: {
  config: Pick<RuntimeConfig, 'discordBotToken' | 'configEnvironmentOverrides'>;
  database: CrowdsecDatabase;
  secretStore: NotificationSecretStore;
  fetchImpl: NotificationProviderContext['fetchImpl'];
  writeDatabase: DatabaseWrite;
}) {
  const { config, database, secretStore, fetchImpl } = options;
  function load(): Saved {
    const raw = database.getMeta(SETTINGS_KEY)?.value;
    if (!raw) return { enabled: true };
    try {
      const { config: stored, isEncrypted } = secretStore.parseConfig(raw);
      const botToken = isEncrypted && typeof stored.botToken === 'string' && DISCORD_TOKEN_PATTERN.test(stored.botToken)
        ? stored.botToken : undefined;
      return {
        enabled: stored.enabled === true,
        botToken,
        botUsername: botToken && typeof stored.botUsername === 'string' ? stored.botUsername : undefined,
      };
    } catch {
      console.warn('[discord] Cannot read saved settings. Discord is turned off.');
      return { enabled: false };
    }
  }

  let saved = load();
  let deliveries = new AbortController();
  const token = () => config.discordBotToken ?? saved.botToken;
  const describeTurnedOff = () => !saved.enabled && token() ? 'Discord is turned off. Turn it on under Settings → Integrations.' : null;

  function settings(): DiscordSettingsResponse {
    return {
      settings: { enabled: saved.enabled },
      tokenConfigured: Boolean(token()),
      botUsername: config.discordBotToken ? null : saved.botUsername ?? null,
      managed: config.discordBotToken
        ? { botToken: resolveManagedSettingSource(config.configEnvironmentOverrides, 'discord.botToken') }
        : {},
    };
  }

  async function updateSettings(body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new DiscordError('Invalid request body');
    const input = body as UpdateDiscordSettingsRequest;
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new DiscordError('enabled must be a boolean');
    let bot: Pick<Saved, 'botToken' | 'botUsername'> | undefined;
    if (input.botToken !== undefined) {
      if (config.discordBotToken) throw new DiscordError('discord.botToken is managed by the application configuration', 409);
      if (typeof input.botToken !== 'string') throw new DiscordError('Invalid bot token');
      const value = input.botToken.trim();
      if (value) {
        if (!DISCORD_TOKEN_PATTERN.test(value)) throw new DiscordError('Enter the bot token from the Discord Developer Portal');
        const identity = await callDiscord(fetchImpl, value, { kind: 'verify' });
        if (identity.bot !== true || typeof identity.username !== 'string') throw new DiscordError('Discord could not verify the bot token');
        bot = { botToken: value, botUsername: identity.username };
      } else {
        bot = { botToken: undefined, botUsername: undefined };
      }
    }
    return options.writeDatabase(() => {
      // Applied to the settings as they are now: checking the token took time, in which another
      // administrator may have changed something else.
      const previous = saved;
      const next: Saved = { ...previous, ...bot };
      // The first bot works right away, even if an earlier one was turned off before it was removed.
      if (next.botToken && !previous.botToken) next.enabled = true;
      next.enabled = input.enabled ?? next.enabled;
      const changed = (['botToken', 'enabled'] as const).filter(key => previous[key] !== next[key]);
      // Checking the same token again can still find that the bot was renamed.
      if (changed.length || next.botUsername !== previous.botUsername) {
        database.setMeta(SETTINGS_KEY, secretStore.serializeConfig(next, Boolean(next.botToken)));
        saved = next;
      }
      if (changed.length) {
        deliveries.abort();
        deliveries = new AbortController();
      }
      return changed;
    });
  }

  const sendNotification: NonNullable<NotificationProviderContext['sendDiscord']> = async (destination, payload) => {
    const botToken = token();
    if (!botToken) throw new DiscordError('Set up the Discord bot under Settings → Integrations first.');
    const off = describeTurnedOff();
    if (off) throw new DiscordError(off);
    const test = payload.metadata.kind === 'test' || payload.rule_type === 'test';
    const { event_type, instance_id, alert_id } = payload.metadata;
    const decision = event_type === 'decision' || payload.rule_type === 'ip-ban';
    const original = destination.updateAlert && !test && decision && typeof instance_id === 'string' && alert_id != null
      ? database.getDiscordAlert(payload.channel_id, instance_id, String(alert_id)) : undefined;
    if (original && original.channel_id !== destination.discordChannelId) {
      throw new DiscordError('Discord could not edit the original alert because the destination channel changed.');
    }
    const t = getServerTranslator(database);
    const message = original ? buildDiscordUpdate(destination, payload, t, original) : buildDiscordMessage(destination, payload, t);
    const result = await callDiscord(fetchImpl, botToken, {
      kind: 'send', channelId: destination.discordChannelId, messageId: original?.message_id,
      message, test, signal: deliveries.signal,
    });
    if (!test && destination.updateAlert && event_type === 'alert') return result.id;
  };

  return { settings, updateSettings, sendNotification, describeTurnedOff, stop: () => deliveries.abort() };
}
