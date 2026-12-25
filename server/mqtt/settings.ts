import crypto from 'node:crypto';
import {
  DEFAULT_DISCOVERY_PREFIX, DEFAULT_MQTT_CONNECTION, DEFAULT_MQTT_PUBLISHING, MAX_HOME_ASSISTANT_NAME_LENGTH,
  MQTT_CONNECT_TIMEOUT_RANGE, MQTT_KEEPALIVE_RANGE, MQTT_TOP_LISTS, checkMqttBrokerUrl, checkMqttTopic,
  type HomeAssistantSettings, type MqttPublishing,
} from '../../shared/mqtt';
import type { CrowdsecDatabase } from '../database';
import type { NotificationSecretStore } from '../notifications/secret-store';
import type { MqttConnectionConfig } from './client';

const SETTINGS_KEY = 'mqtt_settings';

export class MqttSettingsError extends Error {}

/**
 * Topics to remove from a broker that is not used any more. It has its own copy of the connection,
 * because that may be changed or deleted before the broker can be reached.
 */
export interface MqttCleanup {
  connection: MqttConnectionConfig;
  topics: string[];
  createdAt: string;
}

export interface MqttDocument {
  /** Tells installations on the same broker apart in Home Assistant. */
  id: string;
  /** Turned off, the broker is only used to remove what was published there. */
  enabled: boolean;
  connection: MqttConnectionConfig | null;
  publishing: MqttPublishing;
  /** An empty name stands for the name of the application. */
  homeAssistant: HomeAssistantSettings;
  /** The topics that may hold a retained message of this installation. */
  topics: string[];
  cleanups: MqttCleanup[];
}

export interface MqttSettingsStore {
  get: () => MqttDocument;
  save: (document: MqttDocument) => void;
  /** Whether there are settings that could not be read, because the encryption key is another one. */
  unreadable: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isInstanceIds(value: unknown): value is string[] | null {
  return value === null || (Array.isArray(value) && value.every((id) => typeof id === 'string'));
}

/**
 * Reads the connection a request describes. Without a password it keeps the stored one, but only for
 * the same address: another broker must not get to know it.
 */
export function readConnectionInput(input: unknown, stored: MqttConnectionConfig | null): MqttConnectionConfig {
  if (!isRecord(input)) throw new MqttSettingsError('connection is required');
  const text = (key: string) => {
    const value = input[key] ?? '';
    if (typeof value !== 'string') throw new MqttSettingsError(`${key} must be a string`);
    return value.trim();
  };
  const integer = (key: 'keepaliveSeconds' | 'connectTimeoutMs', [min, max]: readonly [number, number]) => {
    const value = input[key] ?? DEFAULT_MQTT_CONNECTION[key];
    if (!Number.isInteger(value) || Number(value) < min || Number(value) > max) {
      throw new MqttSettingsError(`${key} must be a number from ${min} to ${max}`);
    }
    return Number(value);
  };
  const url = text('url');
  const urlError = checkMqttBrokerUrl(url);
  if (urlError) throw new MqttSettingsError(urlError);
  if (input.password === undefined && stored?.password && stored.url !== url) {
    throw new MqttSettingsError('Enter the password again, because the broker URL has changed');
  }
  const { password = stored?.password ?? '', qos = DEFAULT_MQTT_CONNECTION.qos } = input;
  if (typeof password !== 'string') throw new MqttSettingsError('password must be a string');
  if (qos !== 0 && qos !== 1) throw new MqttSettingsError('qos must be 0 or 1');
  return {
    url,
    username: text('username'),
    password,
    clientId: text('clientId'),
    keepaliveSeconds: integer('keepaliveSeconds', MQTT_KEEPALIVE_RANGE),
    connectTimeoutMs: integer('connectTimeoutMs', MQTT_CONNECT_TIMEOUT_RANGE),
    qos,
  };
}

function flag(input: Record<string, unknown>, key: string, label: string): boolean {
  const value = input[key];
  if (typeof value !== 'boolean') throw new MqttSettingsError(`${label}.${key} must be a boolean`);
  return value;
}

function topic(value: unknown, label: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  const error = checkMqttTopic(text, label);
  if (error) throw new MqttSettingsError(error);
  return text;
}

/** `savedInstanceIds` can name instances that are gone from the configuration, which must not get in the way. */
export function readPublishingInput(input: unknown, instanceIdsInUse: string[], savedInstanceIds: string[] = []): MqttPublishing {
  if (!isRecord(input)) throw new MqttSettingsError('publishing must be an object');
  const { topLists, instanceIds } = input;
  if (!Array.isArray(topLists) || topLists.some((list) => !MQTT_TOP_LISTS.includes(list))) {
    throw new MqttSettingsError(`publishing.topLists must be a list of: ${MQTT_TOP_LISTS.join(', ')}`);
  }
  if (!isInstanceIds(instanceIds) || instanceIds?.some((id) => !instanceIdsInUse.includes(id) && !savedInstanceIds.includes(id))) {
    throw new MqttSettingsError('publishing.instanceIds must be null or a list of configured instances');
  }
  const enabled = flag(input, 'enabled', 'publishing');
  if (enabled && instanceIds && !instanceIds.some((id) => instanceIdsInUse.includes(id))) {
    throw new MqttSettingsError('Publishing needs at least one configured instance');
  }
  return {
    enabled,
    baseTopic: topic(input.baseTopic, 'MQTT base topic'),
    alerts: flag(input, 'alerts', 'publishing'),
    decisions: flag(input, 'decisions', 'publishing'),
    topLists: MQTT_TOP_LISTS.filter((list) => topLists.includes(list)),
    instanceIds,
    perInstance: flag(input, 'perInstance', 'publishing'),
  };
}

export function readHomeAssistantInput(input: unknown): HomeAssistantSettings {
  if (!isRecord(input)) throw new MqttSettingsError('homeAssistant must be an object');
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name || name.length > MAX_HOME_ASSISTANT_NAME_LENGTH) {
    throw new MqttSettingsError(`homeAssistant.name must have 1 to ${MAX_HOME_ASSISTANT_NAME_LENGTH} characters`);
  }
  return {
    enabled: flag(input, 'enabled', 'homeAssistant'),
    name,
    discoveryPrefix: topic(input.discoveryPrefix, 'Home Assistant discovery prefix'),
  };
}

/** Keeps a saved part, or its default when it is missing or damaged. */
function orDefault<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function readSaved(raw: Record<string, unknown>): MqttDocument {
  const savedInstanceIds = isRecord(raw.publishing) ? strings(raw.publishing.instanceIds) : [];
  return {
    id: typeof raw.id === 'string' && /^[0-9a-f]{8}$/.test(raw.id) ? raw.id : crypto.randomBytes(4).toString('hex'),
    // Settings from before there was a switch are on.
    enabled: raw.enabled !== false,
    connection: orDefault(() => readConnectionInput(raw.connection, null), null),
    // An instance can be gone from the configuration by now; it is ignored when publishing.
    publishing: orDefault(() => readPublishingInput(raw.publishing, savedInstanceIds), { ...DEFAULT_MQTT_PUBLISHING }),
    homeAssistant: orDefault(
      () => readHomeAssistantInput(raw.homeAssistant),
      { enabled: false, name: '', discoveryPrefix: DEFAULT_DISCOVERY_PREFIX },
    ),
    topics: strings(raw.topics),
    cleanups: (Array.isArray(raw.cleanups) ? raw.cleanups : []).filter(isRecord).flatMap((cleanup) => {
      const connection = orDefault(() => readConnectionInput(cleanup.connection, null), null);
      return connection ? [{ connection, topics: strings(cleanup.topics), createdAt: String(cleanup.createdAt) }] : [];
    }),
  };
}

export function createMqttSettingsStore(database: CrowdsecDatabase, secretStore: NotificationSecretStore): MqttSettingsStore {
  let unreadable = false;
  function load(): MqttDocument {
    const raw = database.getMeta(SETTINGS_KEY)?.value;
    if (!raw) return readSaved({});
    try {
      return readSaved(secretStore.parseConfig(raw).config);
    } catch (error) {
      unreadable = true;
      console.warn(`[mqtt] Saved settings could not be read, so MQTT stays off: ${error instanceof Error ? error.message : String(error)}`);
      return readSaved({});
    }
  }
  let saved = load();

  return {
    get unreadable() { return unreadable; },
    get: () => saved,
    save(document) {
      const hasSecrets = Boolean(document.connection?.password) || document.cleanups.some(({ connection }) => connection.password);
      database.setMeta(SETTINGS_KEY, secretStore.serializeConfig({ ...document }, hasSecrets));
      saved = document;
      unreadable = false;
    },
  };
}
