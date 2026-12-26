import { DISCORD_TOKEN_PATTERN, type DiscordSettingsResponse, type UpdateDiscordSettingsRequest } from '../../shared/discord';
import { resolveManagedSettingSource, type RuntimeConfig } from '../config';
import type { CrowdsecDatabase } from '../database';
import { getServerTranslator } from '../i18n';
import type { NotificationProviderContext } from '../notifications/providers';
import type { NotificationSecretStore } from '../notifications/secret-store';
import type { DatabaseWrite } from '../sync-worker-client';
import { callDiscord, DiscordError } from './api';
import { buildDiscordMessage } from './notification';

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
    const previous = saved;
    const next = { ...saved };
    if (input.botToken !== undefined) {
      if (config.discordBotToken) throw new DiscordError('discord.botToken is managed by the application configuration', 409);
      if (typeof input.botToken !== 'string') throw new DiscordError('Invalid bot token');
      const value = input.botToken.trim();
      if (value) {
        if (!DISCORD_TOKEN_PATTERN.test(value)) throw new DiscordError('Enter the bot token from the Discord Developer Portal');
        const bot = await callDiscord(fetchImpl, value, { kind: 'verify' });
        if (bot.bot !== true || typeof bot.username !== 'string') throw new DiscordError('Discord could not verify the bot token');
        next.botUsername = bot.username;
        if (!previous.botToken) next.enabled = true;
      } else {
        delete next.botUsername;
      }
      next.botToken = value || undefined;
    }
    next.enabled = input.enabled ?? next.enabled;
    const changed = (['botToken', 'enabled'] as const).filter(key => previous[key] !== next[key]);
    if (changed.length) {
      await options.writeDatabase(() => {
        if (saved !== previous) throw new DiscordError('Discord settings changed. Reload the page and try again.', 409);
        database.setMeta(SETTINGS_KEY, secretStore.serializeConfig(next, Boolean(next.botToken)));
        saved = next;
        deliveries.abort();
        deliveries = new AbortController();
      });
    }
    return changed;
  }

  const sendNotification: NonNullable<NotificationProviderContext['sendDiscord']> = async (destination, payload) => {
    const botToken = token();
    if (!botToken) throw new DiscordError('Set up the Discord bot under Settings → Integrations first.');
    const off = describeTurnedOff();
    if (off) throw new DiscordError(off);
    await callDiscord(fetchImpl, botToken, {
      kind: 'send', channelId: destination.discordChannelId,
      message: buildDiscordMessage(destination, payload, getServerTranslator(database)),
      test: payload.metadata.kind === 'test' || payload.rule_type === 'test',
      signal: deliveries.signal,
    });
  };

  return { settings, updateSettings, sendNotification, describeTurnedOff, stop: () => deliveries.abort() };
}
