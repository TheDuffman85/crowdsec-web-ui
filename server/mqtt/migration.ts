import { DEFAULT_MQTT_CONNECTION } from '../../shared/mqtt';
import type { CrowdsecDatabase } from '../database';
import type { NotificationSecretStore } from '../notifications/secret-store';
import type { MqttConnectionConfig } from './client';
import { readConnectionInput, type MqttSettingsStore } from './settings';

type ChannelRow = Parameters<CrowdsecDatabase['upsertNotificationChannel']>[0];

/** Splits a login off the URL, where it took precedence over the one entered next to it. */
function splitUrl(raw: string): { url: string; username?: string; password?: string } {
  const parsed = new URL(raw);
  if (!parsed.username && !parsed.password) return { url: raw };
  const [username, password] = [parsed.username, parsed.password].map((value) => {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  });
  parsed.username = '';
  parsed.password = '';
  return { url: parsed.toString(), username, ...(password ? { password } : {}) };
}

/** Null for an address that never worked. */
function readOldConnection(config: Record<string, unknown>): MqttConnectionConfig | null {
  try {
    return readConnectionInput({ ...DEFAULT_MQTT_CONNECTION, ...config, ...splitUrl(String(config.brokerUrl)) }, null);
  } catch {
    return null;
  }
}

/** Another login may see and do other things on the same broker. */
function isSameBroker(one: MqttConnectionConfig, other: MqttConnectionConfig): boolean {
  return one.url === other.url && one.username === other.username && one.password === other.password;
}

/**
 * Moves the broker of notification destinations from before it was set up in Settings, where there
 * is only one: the one already set up, or else the one of the first destination that is turned on.
 * Destinations with another broker or login are turned off, so that nothing is sent to a broker it
 * was not meant for. It looks at the destinations instead of a flag, because a restored database
 * can bring old ones back.
 */
export function migrateMqttDestinations(options: {
  database: CrowdsecDatabase;
  secretStore: NotificationSecretStore;
  store: MqttSettingsStore;
}): void {
  const { database, secretStore, store } = options;
  try {
    const old = database.listNotificationChannels().filter((row) => row.type === 'mqtt').flatMap((row) => {
      let config: Record<string, unknown>;
      try {
        config = secretStore.parseConfig(String(row.config_json || '{}')).config;
      } catch {
        // Nothing can be sent with it either, and it must not keep the others from being moved.
        return [];
      }
      return 'brokerUrl' in config ? [{ row, config, isOn: row.enabled === 1, connection: readOldConnection(config) }] : [];
    });
    if (old.length === 0) return;
    if (store.unreadable) throw new Error('The saved MQTT settings could not be read');

    const document = store.get();
    const usable = old.filter(({ connection }) => connection);
    const kept = document.connection ?? (usable.find(({ isOn }) => isOn) ?? usable[0])?.connection ?? null;
    database.transaction(() => {
      for (const { row, config, isOn, connection } of old) {
        const staysOn = isOn && Boolean(connection && kept && isSameBroker(connection, kept));
        if (isOn && !staysOn) {
          console.warn(`[mqtt] Only one broker is supported, so the notification destination "${String(row.name)}" with another broker or login was turned off.`);
        }
        database.upsertNotificationChannel({
          $id: String(row.id),
          $created_at: String(row.created_at),
          $updated_at: String(row.updated_at),
          $name: String(row.name),
          $type: 'mqtt',
          $enabled: staysOn ? 1 : 0,
          $config_json: secretStore.serializeConfig({
            topic: typeof config.topic === 'string' ? config.topic : '', retainEvents: config.retainEvents === true,
          }, false),
        } satisfies ChannelRow);
      }
      if (kept && !document.connection) store.save({ ...document, connection: kept });
    })(undefined);
    console.log(`[mqtt] Moved the broker of ${old.length} notification destination(s) to Settings → Integrations.`);
  } catch (error) {
    // The destinations keep everything and send nothing. It is tried again when the settings are saved, and on the next start.
    console.error(`[mqtt] The broker of the notification destinations could not be moved to Settings: ${error instanceof Error ? error.message : String(error)}`);
  }
}
