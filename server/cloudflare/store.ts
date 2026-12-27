import type { CloudflareAccessMode, CloudflareConfigPublic } from '../../shared/cloudflare';
import type { CrowdsecDatabase } from '../database';
import type { NotificationSecretStore } from '../notifications/secret-store';

const CF_META_KEY = 'cloudflare_shield_config';

export interface StoredCloudflareConfig {
  enabled: boolean;
  apiToken: string;
  accountId: string;
  zoneId: string;
  zoneName: string;
  autoSyncEnabled: boolean;
  autoSyncMode: CloudflareAccessMode;
  autoSyncMaxRules: number;
}

const DEFAULT_CONFIG: StoredCloudflareConfig = {
  enabled: false,
  apiToken: '',
  accountId: '',
  zoneId: '',
  zoneName: '',
  autoSyncEnabled: false,
  autoSyncMode: 'block',
  autoSyncMaxRules: 200,
};

function readEnvConfig(): Partial<StoredCloudflareConfig> {
  const raw = process.env.CONFIG_CLOUDFLARE?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      enabled: parsed.enabled === true,
      apiToken: typeof parsed.apiToken === 'string' ? parsed.apiToken.trim() : '',
      accountId: typeof parsed.accountId === 'string' ? parsed.accountId.trim() : '',
      zoneId: typeof parsed.zoneId === 'string' ? parsed.zoneId.trim() : '',
      zoneName: typeof parsed.zoneName === 'string' ? parsed.zoneName.trim() : '',
      autoSyncEnabled: parsed.autoSyncEnabled === true,
      autoSyncMode: isValidMode(parsed.autoSyncMode) ? parsed.autoSyncMode : 'block',
      autoSyncMaxRules: clampMaxRules(parsed.autoSyncMaxRules),
    };
  } catch {
    return {};
  }
}

function isValidMode(v: unknown): v is CloudflareAccessMode {
  return v === 'block' || v === 'managed_challenge' || v === 'js_challenge' || v === 'whitelist';
}

function clampMaxRules(v: unknown): number {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 10) return 200;
  return Math.min(5000, Math.round(n));
}

export interface CloudflareConfigStore {
  get: () => StoredCloudflareConfig;
  getPublic: () => CloudflareConfigPublic;
  update: (patch: Partial<StoredCloudflareConfig>) => StoredCloudflareConfig;
}

export function createCloudflareConfigStore(
  database: CrowdsecDatabase,
  secretStore: NotificationSecretStore,
): CloudflareConfigStore {
  function readSaved(): Partial<StoredCloudflareConfig> {
    const raw = database.getMeta(CF_META_KEY)?.value;
    if (!raw) return {};
    try {
      const { config } = secretStore.parseConfig(raw);
      return {
        enabled: config.enabled === true,
        apiToken: typeof config.apiToken === 'string' ? config.apiToken : '',
        accountId: typeof config.accountId === 'string' ? config.accountId : '',
        zoneId: typeof config.zoneId === 'string' ? config.zoneId : '',
        zoneName: typeof config.zoneName === 'string' ? config.zoneName : '',
        autoSyncEnabled: config.autoSyncEnabled === true,
        autoSyncMode: isValidMode(config.autoSyncMode) ? config.autoSyncMode : 'block',
        autoSyncMaxRules: clampMaxRules(config.autoSyncMaxRules),
      };
    } catch {
      return {};
    }
  }

  function get(): StoredCloudflareConfig {
    return {
      ...DEFAULT_CONFIG,
      ...readEnvConfig(),
      ...readSaved(),
    };
  }

  function getPublic(): CloudflareConfigPublic {
    const cfg = get();
    return {
      enabled: cfg.enabled,
      hasToken: Boolean(cfg.apiToken),
      accountId: cfg.accountId,
      zoneId: cfg.zoneId,
      zoneName: cfg.zoneName,
      autoSyncEnabled: cfg.autoSyncEnabled,
      autoSyncMode: cfg.autoSyncMode,
      autoSyncMaxRules: cfg.autoSyncMaxRules,
    };
  }

  function update(patch: Partial<StoredCloudflareConfig>): StoredCloudflareConfig {
    const current = get();
    const next: StoredCloudflareConfig = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : current.enabled,
      apiToken: patch.apiToken !== undefined && patch.apiToken.trim() !== '' ? patch.apiToken.trim() : current.apiToken,
      accountId: patch.accountId !== undefined ? patch.accountId.trim() : current.accountId,
      zoneId: patch.zoneId !== undefined ? patch.zoneId.trim() : current.zoneId,
      zoneName: patch.zoneName !== undefined ? patch.zoneName.trim() : current.zoneName,
      autoSyncEnabled: patch.autoSyncEnabled !== undefined ? Boolean(patch.autoSyncEnabled) : current.autoSyncEnabled,
      autoSyncMode: isValidMode(patch.autoSyncMode) ? patch.autoSyncMode : current.autoSyncMode,
      autoSyncMaxRules: patch.autoSyncMaxRules !== undefined ? clampMaxRules(patch.autoSyncMaxRules) : current.autoSyncMaxRules,
    };
    const serialized = secretStore.serializeConfig(
      next as unknown as Record<string, unknown>,
      Boolean(next.apiToken) && secretStore.hasKey(),
    );
    database.setMeta(CF_META_KEY, serialized);
    return next;
  }

  return { get, getPublic, update };
}
