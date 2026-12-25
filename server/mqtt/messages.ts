import type { MqttTopList } from '../../shared/mqtt';
import type { MqttMessage } from './client';
import type { DashboardData } from './dashboard-data';
import type { MqttDocument } from './settings';

const REPOSITORY_URL = 'https://github.com/TheDuffman85/crowdsec-web-ui';
// Home Assistant refuses a longer state.
const MAX_STATE_LENGTH = 255;

interface Entity {
  key: string;
  topic: string;
  name: string;
  icon: string;
  valueTemplate: string;
  isCount: boolean;
  read: (data: DashboardData) => object | undefined;
}

/** What is published together: all chosen instances, or one of them. */
export interface PublishedScope {
  instanceIds: string[];
  /** Set for a scope that stands for one instance. */
  instance?: { id: string; name: string };
}

const TOP_LISTS: Record<MqttTopList, { name: string; icon: string }> = {
  countries: { name: 'Top country', icon: 'mdi:earth' },
  scenarios: { name: 'Top scenario', icon: 'mdi:script-text-outline' },
  as: { name: 'Top AS', icon: 'mdi:lan' },
  ips: { name: 'Top IP', icon: 'mdi:ip-network-outline' },
  targets: { name: 'Top target', icon: 'mdi:bullseye-arrow' },
  machines: { name: 'Top machine', icon: 'mdi:server' },
};

export function getStatusTopic(document: MqttDocument): string {
  return `${document.publishing.baseTopic}/status`;
}

/** Whether a topic belongs to the dashboard data, whichever part of it is published at the moment. */
export function isDashboardTopic(document: MqttDocument, topic: string): boolean {
  const { publishing: { enabled, baseTopic }, homeAssistant } = document;
  if (!enabled) return false;
  return ['status', 'alerts', 'decisions'].some((name) => topic === `${baseTopic}/${name}`)
    || ['status', 'top', 'instances'].some((name) => topic.startsWith(`${baseTopic}/${name}/`))
    || (homeAssistant.enabled && topic.startsWith(`${getDiscoveryPrefix(document)}/`));
}

function getDiscoveryPrefix({ id, homeAssistant }: MqttDocument): string {
  return `${homeAssistant.discoveryPrefix}/sensor/crowdsec_web_ui_${id}`;
}

export function getPublishedScopes(
  { publishing }: MqttDocument,
  instances: Array<{ id: string; name: string }>,
): PublishedScope[] {
  const chosen = instances.filter(({ id }) => publishing.instanceIds === null || publishing.instanceIds.includes(id));
  if (chosen.length === 0) return [];
  return [
    { instanceIds: chosen.map(({ id }) => id) },
    // With a single configured instance, both would always be the same.
    ...(publishing.perInstance && instances.length > 1
      ? chosen.map(({ id, name }) => ({ instanceIds: [id], instance: { id, name } }))
      : []),
  ];
}

function listEntities({ publishing }: MqttDocument, scope: PublishedScope): Entity[] {
  const base = scope.instance ? `${publishing.baseTopic}/instances/${scope.instance.id}` : publishing.baseTopic;
  const count = (key: 'alerts' | 'decisions', name: string, icon: string): Entity => ({
    key, topic: `${base}/${key}`, name, icon, isCount: true, valueTemplate: '{{ value_json.count }}', read: (data) => data[key],
  });
  return [
    ...(publishing.alerts ? [count('alerts', 'Alerts', 'mdi:shield-alert-outline')] : []),
    ...(publishing.decisions ? [count('decisions', 'Active decisions', 'mdi:gavel')] : []),
    ...publishing.topLists.map((list): Entity => ({
      key: `top_${list}`,
      topic: `${base}/top/${list}`,
      ...TOP_LISTS[list],
      isCount: false,
      // Without an entry this renders "None", which Home Assistant shows as unknown.
      valueTemplate: `{{ value_json.entries[0].label[:${MAX_STATE_LENGTH}] if value_json.entries else none }}`,
      read: (data) => data.top[list] && { entries: data.top[list] },
    })),
  ];
}

function buildDiscovery(document: MqttDocument, scope: PublishedScope, entity: Entity, version: string): MqttMessage {
  const { homeAssistant, connection } = document;
  const installation = `crowdsec_web_ui_${document.id}`;
  const suffix = scope.instance ? `_${scope.instance.id}` : '';
  const key = `${scope.instance ? `${scope.instance.id}_` : ''}${entity.key}`;
  const entityPrefix = document.publishing.baseTopic.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'crowdsec';
  return {
    topic: `${getDiscoveryPrefix(document)}/${key}/config`,
    retain: true,
    payload: JSON.stringify({
      device: {
        identifiers: [`${installation}${suffix}`],
        name: scope.instance ? `${homeAssistant.name} ${scope.instance.name}` : homeAssistant.name,
        manufacturer: 'CrowdSec Web UI',
        sw_version: version,
        ...(scope.instance ? { via_device: installation } : {}),
      },
      origin: { name: 'crowdsec-web-ui', sw_version: version, support_url: REPOSITORY_URL },
      unique_id: `${installation}_${key}`,
      default_entity_id: `sensor.${entityPrefix}_${key.replaceAll('-', '_')}`,
      name: entity.name,
      icon: entity.icon,
      state_topic: entity.topic,
      value_template: entity.valueTemplate,
      json_attributes_topic: entity.topic,
      availability_topic: getStatusTopic(document),
      payload_available: 'online',
      payload_not_available: 'offline',
      qos: connection?.qos ?? 1,
      ...(entity.isCount ? { state_class: 'measurement' } : {}),
    }),
  };
}

/**
 * All retained messages of a scope, except for the status. Without data these are only the ones
 * for Home Assistant; `topics` always names all of them.
 */
export function buildMessages(options: {
  document: MqttDocument;
  scope: PublishedScope;
  data: DashboardData | null;
  version: string;
  /** The period the alerts are from, such as `168h`. */
  period: string;
}): { topics: string[]; messages: MqttMessage[] } {
  const { document, scope, data } = options;
  const topics: string[] = [];
  const messages: MqttMessage[] = [];
  for (const entity of listEntities(document, scope)) {
    if (document.homeAssistant.enabled) {
      const discovery = buildDiscovery(document, scope, entity, options.version);
      topics.push(discovery.topic);
      messages.push(discovery);
    }
    topics.push(entity.topic);
    const content = data && entity.read(data);
    if (!content) continue;
    messages.push({
      topic: entity.topic,
      retain: true,
      // Active decisions count whatever their age is.
      payload: JSON.stringify({ ...content, ...(entity.key === 'decisions' ? {} : { period: options.period }) }),
    });
  }
  return { topics, messages };
}
