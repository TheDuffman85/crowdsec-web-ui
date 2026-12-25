/** MQTT and Home Assistant types and checks shared by the server and the client. */

/** The top lists of the dashboard, in the order it shows them. */
export const MQTT_TOP_LISTS = ['countries', 'scenarios', 'as', 'ips', 'targets', 'machines'] as const;
export type MqttTopList = typeof MQTT_TOP_LISTS[number];

/** The connection to the one broker of this installation. */
export interface MqttConnectionSettings {
  url: string;
  username: string;
  clientId: string;
  keepaliveSeconds: number;
  connectTimeoutMs: number;
  qos: 0 | 1;
}

/** Which dashboard data is published. */
export interface MqttPublishing {
  enabled: boolean;
  /** What all topics start with. */
  baseTopic: string;
  alerts: boolean;
  decisions: boolean;
  topLists: MqttTopList[];
  /** The instances that are counted; null for all. */
  instanceIds: string[] | null;
  /** Whether the same data is also published for each of these instances on its own. */
  perInstance: boolean;
}

/** Makes Home Assistant add what is published by itself. */
export interface HomeAssistantSettings {
  enabled: boolean;
  /** What Home Assistant calls the device. */
  name: string;
  discoveryPrefix: string;
}

/** `idle` while MQTT is turned off or nothing is published: notifications connect only when they are sent. */
export type MqttStatus = 'connected' | 'disconnected' | 'idle';

export interface MqttSettingsResponse {
  /** Turned off, the broker is not used, but everything stays set up. */
  enabled: boolean;
  /** Null until a broker is set up. */
  connection: (MqttConnectionSettings & { passwordStored: boolean }) | null;
  publishing: MqttPublishing;
  homeAssistant: HomeAssistantSettings;
  status: MqttStatus;
  /** Why the broker is not connected, if that is known. */
  error: string | null;
}

/** Without a password the stored one is kept; an empty one removes it. */
export type MqttConnectionInput = MqttConnectionSettings & { password?: string };

export interface UpdateMqttSettingsRequest {
  connection: MqttConnectionInput;
  /** Left out to keep these settings as they are. */
  publishing?: MqttPublishing;
  homeAssistant?: HomeAssistantSettings;
}

export interface MqttTestResponse {
  success: boolean;
  error?: string;
}

export const MQTT_KEEPALIVE_RANGE = [1, 3600] as const;
export const MQTT_CONNECT_TIMEOUT_RANGE = [1000, 120_000] as const;
export const MAX_HOME_ASSISTANT_NAME_LENGTH = 100;

export const DEFAULT_MQTT_CONNECTION: MqttConnectionSettings = {
  url: '',
  username: '',
  clientId: '',
  keepaliveSeconds: 60,
  connectTimeoutMs: 10_000,
  qos: 1,
};

export const DEFAULT_MQTT_PUBLISHING: MqttPublishing = {
  enabled: false,
  baseTopic: 'crowdsec',
  alerts: true,
  decisions: true,
  topLists: [...MQTT_TOP_LISTS],
  instanceIds: null,
  perInstance: false,
};

export const DEFAULT_DISCOVERY_PREFIX = 'homeassistant';

const BROKER_PROTOCOLS = new Set(['mqtt:', 'mqtts:', 'ws:', 'wss:']);

export function checkMqttBrokerUrl(url: string): string | null {
  if (!url.trim()) return 'MQTT broker URL is required';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'Invalid MQTT broker URL';
  }
  if (!BROKER_PROTOCOLS.has(parsed.protocol)) return 'MQTT broker URL must use mqtt://, mqtts://, ws://, or wss://';
  if (!parsed.hostname) return 'MQTT broker URL must include a hostname';
  // Settings show the URL, and a login in it would replace the one entered there.
  if (parsed.username || parsed.password) return 'MQTT broker URL must not contain a login';
  return null;
}

/** Checks a topic that is published to, or the start of one. */
export function checkMqttTopic(topic: string, label: string): string | null {
  if (!topic.trim()) return `${label} is required`;
  if (topic.includes('#') || topic.includes('+')) return `${label} must not contain MQTT wildcards`;
  if (topic.startsWith('/') || topic.endsWith('/')) return `${label} must not start or end with a slash`;
  if (topic.includes('//')) return `${label} must not contain empty topic levels`;
  return null;
}
