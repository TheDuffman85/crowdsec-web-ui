import { BlockList, isIPv6 } from 'node:net';
import {
  CTI_API_KEY_PATTERN, CTI_CACHE_MINUTES_RANGE, DEFAULT_CTI_CACHE_MINUTES, isCtiCacheMinutes,
  type CtiLookup, type CtiSettingsResponse, type UpdateCtiSettingsRequest,
} from '../../shared/cti';
import { resolveManagedSettingSource, type RuntimeConfig } from '../config';
import type { CrowdsecDatabase } from '../database';
import { isPublicAddress } from '../notifications/outbound-guard';
import type { NotificationProviderContext } from '../notifications/providers';
import type { NotificationSecretStore } from '../notifications/secret-store';
import type { DatabaseWrite } from '../sync-worker-client';
import { callCti, readCtiReport } from './api';

const SETTINGS_KEY = 'cti_settings';
const MAX_RESULTS = 1000;
/** How long CrowdSec's own CTI client waits after a 429. */
const LIMIT_PAUSE_MS = 5 * 60_000;

/** Reserved ranges that the check for outbound connections lets through, such as the documentation addresses. */
const RESERVED = new BlockList();
for (const [network, prefix] of [
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24],
] as const) RESERVED.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['100::', 64], ['2001::', 23], ['2001:db8::', 32], ['3fff::', 20], ['fec0::', 10],
] as const) RESERVED.addSubnet(network, prefix, 'ipv6');

type Saved = { enabled: boolean; cacheMinutes: number; apiKey?: string; plan?: string };
type CachedLookup = Extract<CtiLookup, { fetched_at: string }>;

export class CtiError extends Error {
  constructor(message: string, readonly status: 400 | 409 | 502 = 400) {
    super(message);
  }
}

export function createCtiService(options: {
  config: Pick<RuntimeConfig, 'ctiApiKey' | 'configEnvironmentOverrides'>;
  database: CrowdsecDatabase;
  secretStore: NotificationSecretStore;
  fetchImpl: NotificationProviderContext['fetchImpl'];
  writeDatabase: DatabaseWrite;
}) {
  const { config, database, secretStore, fetchImpl } = options;

  function load(): Saved {
    const raw = database.getMeta(SETTINGS_KEY)?.value;
    if (!raw) return { enabled: true, cacheMinutes: DEFAULT_CTI_CACHE_MINUTES };
    try {
      const { config: stored, isEncrypted } = secretStore.parseConfig(raw);
      const apiKey = isEncrypted && typeof stored.apiKey === 'string' && CTI_API_KEY_PATTERN.test(stored.apiKey) ? stored.apiKey : undefined;
      return {
        enabled: stored.enabled === true,
        cacheMinutes: isCtiCacheMinutes(stored.cacheMinutes) ? stored.cacheMinutes : DEFAULT_CTI_CACHE_MINUTES,
        apiKey,
        plan: apiKey && typeof stored.plan === 'string' ? stored.plan : undefined,
      };
    } catch {
      console.warn('[cti] Cannot read saved settings. CrowdSec CTI is turned off.');
      return { enabled: false, cacheMinutes: DEFAULT_CTI_CACHE_MINUTES };
    }
  }

  let saved = load();
  const key = () => config.ctiApiKey ?? saved.apiKey;

  const results = new Map<string, CachedLookup>();
  const inFlight = new Map<string, Promise<CtiLookup>>();
  // A refused key is not tried again until settings are saved or the server restarts.
  let rejected = false;
  let limitedUntil = 0;

  function settings(): CtiSettingsResponse {
    return {
      settings: { enabled: saved.enabled, cacheMinutes: saved.cacheMinutes },
      keyConfigured: Boolean(key()),
      plan: config.ctiApiKey ? null : saved.plan ?? null,
      managed: config.ctiApiKey
        ? { apiKey: resolveManagedSettingSource(config.configEnvironmentOverrides, 'cti.apiKey') }
        : {},
    };
  }

  async function verify(apiKey: string): Promise<{ key: Pick<Saved, 'apiKey' | 'plan'>; limited: boolean }> {
    const response = await callCti(fetchImpl, apiKey, 'info');
    if (response.status === 'rejected') throw new CtiError('CrowdSec rejected the CTI API key');
    // A key over its quota is still the right key.
    if (response.status === 'limited') return { key: { apiKey, plan: undefined }, limited: true };
    if (response.status !== 'ok') throw new CtiError('Could not check the key with CrowdSec CTI. Try again later.', 502);
    const plan = typeof response.data.plan === 'string' ? response.data.plan.slice(0, 100) : undefined;
    return { key: { apiKey, plan }, limited: false };
  }

  async function updateSettings(body: unknown) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new CtiError('Invalid request body');
    const input = body as UpdateCtiSettingsRequest;
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new CtiError('enabled must be a boolean');
    if (input.cacheMinutes !== undefined && !isCtiCacheMinutes(input.cacheMinutes)) {
      throw new CtiError(`cacheMinutes must be a whole number from ${CTI_CACHE_MINUTES_RANGE.join(' to ')}`);
    }
    let replacement: Awaited<ReturnType<typeof verify>> | undefined;
    if (input.apiKey !== undefined) {
      if (config.ctiApiKey) throw new CtiError('cti.apiKey is managed by the application configuration', 409);
      if (typeof input.apiKey !== 'string') throw new CtiError('Invalid CTI API key');
      const value = input.apiKey.trim();
      if (value && !CTI_API_KEY_PATTERN.test(value)) throw new CtiError('Invalid CTI API key');
      replacement = value ? await verify(value) : { key: { apiKey: undefined, plan: undefined }, limited: false };
    }
    return options.writeDatabase(() => {
      // Applied to the settings as they are now: checking the key took time, in which another
      // administrator may have changed something else.
      const previous = saved;
      const next: Saved = { ...previous, ...replacement?.key };
      // The first key works right away, even if an earlier one was turned off before it was removed.
      if (next.apiKey && !previous.apiKey) next.enabled = true;
      next.enabled = input.enabled ?? next.enabled;
      next.cacheMinutes = input.cacheMinutes ?? next.cacheMinutes;
      const changed = (['apiKey', 'enabled', 'cacheMinutes'] as const).filter((name) => previous[name] !== next[name]);
      if (changed.length || next.plan !== previous.plan) {
        database.setMeta(SETTINGS_KEY, secretStore.serializeConfig(next, Boolean(next.apiKey)));
        saved = next;
      }
      rejected = false;
      // Turning the switch off and on does not lift the limit of the same key.
      if (replacement) limitedUntil = replacement.limited ? Date.now() + LIMIT_PAUSE_MS : 0;
      return changed;
    });
  }

  async function request(address: string, apiKey: string): Promise<CtiLookup> {
    const response = await callCti(fetchImpl, apiKey, `smoke/${encodeURIComponent(address)}`);
    const fetchedAt = new Date().toISOString();
    if (response.status === 'ok' || response.status === 'not_found') {
      const report = response.status === 'ok' ? readCtiReport(response.data) : null;
      if (response.status === 'ok' && !report) return { status: 'failed' };
      const result: CachedLookup = report
        ? { status: 'found', fetched_at: fetchedAt, report }
        : { status: 'not_found', fetched_at: fetchedAt };
      results.delete(address);
      results.set(address, result);
      if (results.size > MAX_RESULTS) results.delete(results.keys().next().value!);
      return result;
    }
    // The answer to a key that was replaced in the meantime says nothing about the new one.
    if (apiKey === key()) {
      if (response.status === 'rejected') {
        rejected = true;
        console.warn('[cti] CrowdSec rejected the CTI API key. Lookups stop until it is replaced.');
      }
      if (response.status === 'limited') limitedUntil = Date.now() + LIMIT_PAUSE_MS;
    }
    return { status: response.status };
  }

  /** Looks up a valid IP address. Only an address without a recent result uses the quota. */
  async function lookup(ip: string): Promise<CtiLookup> {
    const apiKey = key();
    if (!saved.enabled || !apiKey) return { status: 'off' };
    if (!isPublicAddress(ip) || RESERVED.check(ip, isIPv6(ip) ? 'ipv6' : 'ipv4')) return { status: 'not_public' };
    // One spelling for each IPv6 address, so that another one does not use the quota again.
    const address = isIPv6(ip) ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip;
    const cached = results.get(address);
    if (cached && Date.now() - Date.parse(cached.fetched_at) < saved.cacheMinutes * 60_000) return cached;
    if (rejected) return { status: 'rejected' };
    if (Date.now() < limitedUntil) return { status: 'limited' };
    const running = inFlight.get(address);
    if (running) return running;
    const started = request(address, apiKey).finally(() => inFlight.delete(address));
    inFlight.set(address, started);
    return started;
  }

  return { settings, updateSettings, lookup };
}
