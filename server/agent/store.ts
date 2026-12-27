import type { CrowdsecDatabase } from '../database';
import type { NotificationSecretStore } from '../notifications/secret-store';

const AGENTS_META_KEY = 'node_agents_config';

export interface StoredAgentNode {
  instanceId: string;
  url: string;
  token: string;
  enabled: boolean;
}

export interface AgentNodeStore {
  list: () => StoredAgentNode[];
  get: (instanceId: string) => StoredAgentNode | null;
  upsert: (input: { instanceId: string; url: string; token?: string; enabled?: boolean }) => StoredAgentNode;
  remove: (instanceId: string) => boolean;
}

export function normalizeAgentUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid agent URL (must be http:// or https://)');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Agent URL must use http:// or https://');
  }
  return parsed.toString().replace(/\/+$/, '');
}

function readEnvAgents(): Record<string, StoredAgentNode> {
  const raw = process.env.CONFIG_AGENTS?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return {};
    const out: Record<string, StoredAgentNode> = {};
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const instanceId = typeof rec.instanceId === 'string' ? rec.instanceId.trim() : '';
      const url = typeof rec.url === 'string' ? rec.url.trim() : '';
      const token = typeof rec.token === 'string' ? rec.token.trim() : '';
      if (!instanceId || !url || token.length < 16) continue;
      try {
        out[instanceId] = {
          instanceId,
          url: normalizeAgentUrl(url),
          token,
          enabled: rec.enabled !== false,
        };
      } catch {
        // skip invalid env entries
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function createAgentNodeStore(
  database: CrowdsecDatabase,
  secretStore: NotificationSecretStore,
): AgentNodeStore {
  function readSaved(): Record<string, StoredAgentNode> {
    const raw = database.getMeta(AGENTS_META_KEY)?.value;
    if (!raw) return {};
    try {
      const { config } = secretStore.parseConfig(raw);
      const nodes = config.nodes;
      if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) return {};
      const out: Record<string, StoredAgentNode> = {};
      for (const [id, entry] of Object.entries(nodes as Record<string, unknown>)) {
        if (!entry || typeof entry !== 'object') continue;
        const rec = entry as Record<string, unknown>;
        if (typeof rec.url !== 'string' || !rec.url) continue;
        out[id] = {
          instanceId: id,
          url: rec.url,
          token: typeof rec.token === 'string' ? rec.token : '',
          enabled: rec.enabled !== false,
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  function readAll(): Record<string, StoredAgentNode> {
    return { ...readEnvAgents(), ...readSaved() };
  }

  function persist(map: Record<string, StoredAgentNode>): void {
    const hasSecrets = Object.values(map).some((n) => Boolean(n.token));
    const serialized = secretStore.serializeConfig({ nodes: map }, hasSecrets && secretStore.hasKey());
    database.setMeta(AGENTS_META_KEY, serialized);
  }

  return {
    list() {
      return Object.values(readAll());
    },
    get(instanceId) {
      return readAll()[instanceId] ?? null;
    },
    upsert({ instanceId, url, token, enabled }) {
      const normalizedUrl = normalizeAgentUrl(url);
      const saved = readSaved();
      const existing = readAll()[instanceId];
      const nextToken = token !== undefined && token.trim() !== ''
        ? token.trim()
        : (existing?.token ?? '');
      if (nextToken.length < 16) {
        throw new Error('Agent token must be at least 16 characters long');
      }
      const next: StoredAgentNode = {
        instanceId,
        url: normalizedUrl,
        token: nextToken,
        enabled: enabled ?? existing?.enabled ?? true,
      };
      saved[instanceId] = next;
      persist(saved);
      return next;
    },
    remove(instanceId) {
      const saved = readSaved();
      if (!saved[instanceId]) return false;
      delete saved[instanceId];
      persist(saved);
      return true;
    },
  };
}
