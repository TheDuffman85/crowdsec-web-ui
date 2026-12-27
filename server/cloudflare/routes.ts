import type { Hono } from 'hono';
import type {
  CloudflareAccessMode,
  CloudflareAccessTarget,
  CloudflareSecurityLevel,
  CloudflareSyncResult,
} from '../../shared/cloudflare';
import type { DashboardAuth } from '../app-auth';
import type { AuditLogger } from '../audit-log';
import type { CrowdsecDatabase } from '../database';
import type { NotificationSecretStore } from '../notifications/secret-store';
import { agentClient } from '../agent/client';
import { createAgentNodeStore } from '../agent/store';
import {
  CloudflareApiError,
  cloudflareClient,
  CROWDSEC_CF_NOTE_PREFIX,
} from './client';
import { createCloudflareConfigStore } from './store';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type HonoContext = any;

const VALID_MODES = new Set<CloudflareAccessMode>(['block', 'managed_challenge', 'js_challenge', 'whitelist']);
const VALID_TARGETS = new Set<CloudflareAccessTarget>(['ip', 'ip6', 'ip_range', 'asn', 'country']);
const VALID_SEC_LEVELS = new Set<CloudflareSecurityLevel>(['off', 'essentially_off', 'low', 'medium', 'high', 'under_attack']);

async function readBody(context: HonoContext): Promise<Record<string, unknown> | null> {
  const body = await context.req.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

function classifyCrowdsecValue(value: string): { target: CloudflareAccessTarget; normalized: string } | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.includes('/')) {
    // Cloudflare IP Access Rules only accept /16 and /24 for IPv4 ranges
    const [ip, prefixStr] = trimmed.split('/');
    const prefix = Number(prefixStr);
    if (ip && !ip.includes(':') && (prefix === 16 || prefix === 24)) {
      return { target: 'ip_range', normalized: trimmed };
    }
    return null;
  }
  if (/^AS\d+$/i.test(trimmed)) {
    return { target: 'asn', normalized: trimmed.toUpperCase() };
  }
  if (trimmed.includes(':')) {
    return { target: 'ip6', normalized: trimmed };
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed)) {
    return { target: 'ip', normalized: trimmed };
  }
  return null;
}

export function registerCloudflareRoutes(options: {
  app: Hono;
  basePath: string;
  database: CrowdsecDatabase;
  secretStore: NotificationSecretStore;
  auth: DashboardAuth;
  auditLog: AuditLogger;
  ensureCanManageSettings: (context: HonoContext) => Response | null;
}): void {
  const { app, database, secretStore, auth, auditLog, ensureCanManageSettings } = options;
  const root = `${options.basePath}/api/cloudflare`;
  const store = createCloudflareConfigStore(database, secretStore);
  const agentStore = createAgentNodeStore(database, secretStore);

  function handleError(context: HonoContext, error: unknown): Response {
    if (error instanceof CloudflareApiError) {
      return context.json({ error: error.message }, error.status >= 400 && error.status <= 599 ? error.status : 502);
    }
    return context.json({ error: error instanceof Error ? error.message : 'Cloudflare request failed' }, 500);
  }

  function requireConfigured(context: HonoContext): { apiToken: string; zoneId: string } | { response: Response } {
    const cfg = store.get();
    if (!cfg.enabled) {
      return { response: context.json({ error: 'Cloudflare integration is disabled' }, 400) };
    }
    if (!cfg.apiToken || !cfg.zoneId) {
      return { response: context.json({ error: 'Cloudflare API token and Zone ID must be configured' }, 400) };
    }
    return { apiToken: cfg.apiToken, zoneId: cfg.zoneId };
  }

  // Config GET / PUT
  app.get(`${root}/config`, auth.ensureAuth, (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    return context.json({ config: store.getPublic() });
  });

  app.put(`${root}/config`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const body = await readBody(context);
    if (!body) return context.json({ error: 'Invalid JSON payload' }, 400);
    const saved = store.update({
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
      apiToken: typeof body.apiToken === 'string' ? body.apiToken : undefined,
      accountId: typeof body.accountId === 'string' ? body.accountId : undefined,
      zoneId: typeof body.zoneId === 'string' ? body.zoneId : undefined,
      zoneName: typeof body.zoneName === 'string' ? body.zoneName : undefined,
      autoSyncEnabled: typeof body.autoSyncEnabled === 'boolean' ? body.autoSyncEnabled : undefined,
      autoSyncMode: VALID_MODES.has(body.autoSyncMode as CloudflareAccessMode)
        ? (body.autoSyncMode as CloudflareAccessMode)
        : undefined,
      autoSyncMaxRules: typeof body.autoSyncMaxRules === 'number' ? body.autoSyncMaxRules : undefined,
    });
    auditLog.record(context, {
      action: 'cloudflare.config-update',
      outcome: 'success',
      enabled: saved.enabled,
      zone_id: saved.zoneId,
      auto_sync: saved.autoSyncEnabled,
    });
    return context.json({ config: store.getPublic() });
  });

  // Verify token status, accessible zones, and per-feature capability matrix
  app.post(`${root}/verify-token`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const body = await readBody(context);
    const saved = store.get();
    const token = (typeof body?.apiToken === 'string' && body.apiToken.trim()) || saved.apiToken;
    const zoneId = (typeof body?.zoneId === 'string' && body.zoneId.trim()) || saved.zoneId || undefined;
    if (!token) return context.json({ error: 'API token is required' }, 400);
    try {
      const result = await cloudflareClient.verifyToken(token, zoneId);
      return context.json(result);
    } catch (error) {
      return handleError(context, error);
    }
  });

  // Discover zones with saved or provided token
  app.post(`${root}/zones`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const body = await readBody(context);
    const token = (typeof body?.apiToken === 'string' && body.apiToken.trim()) || store.get().apiToken;
    if (!token) return context.json({ error: 'API token is required' }, 400);
    try {
      const zones = await cloudflareClient.listZones(token);
      return context.json({ zones });
    } catch (error) {
      return handleError(context, error);
    }
  });

  // Zone Security State + 24h Analytics + Access Rules + WAF Rules
  app.get(`${root}/overview`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const req = requireConfigured(context);
    if ('response' in req) return req.response;
    try {
      const [security, accessRules, wafRules] = await Promise.all([
        cloudflareClient.getZoneSecurityState(req.apiToken, req.zoneId),
        cloudflareClient.listAccessRules(req.apiToken, req.zoneId, 100),
        cloudflareClient.listWafCustomRules(req.apiToken, req.zoneId),
      ]);
      return context.json({ security, accessRules, wafRules });
    } catch (error) {
      return handleError(context, error);
    }
  });

  // Toggle Under Attack / Security Level / Bot Fight Mode / Free-Tier Hardening / Cache Purge
  app.post(`${root}/security`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const req = requireConfigured(context);
    if ('response' in req) return req.response;
    const body = await readBody(context);
    const action = String(body?.action ?? '');
    try {
      if (action === 'security_level') {
        const level = String(body?.value ?? '') as CloudflareSecurityLevel;
        if (!VALID_SEC_LEVELS.has(level)) return context.json({ error: 'Invalid security level' }, 400);
        await cloudflareClient.patchZoneSetting(req.apiToken, req.zoneId, 'security_level', level);
      } else if (action === 'bot_fight_mode') {
        await cloudflareClient.setBotFightMode(req.apiToken, req.zoneId, body?.enabled === true);
      } else if (action === 'always_use_https') {
        await cloudflareClient.patchZoneSetting(req.apiToken, req.zoneId, 'always_use_https', body?.enabled === true ? 'on' : 'off');
      } else if (action === 'browser_check') {
        await cloudflareClient.patchZoneSetting(req.apiToken, req.zoneId, 'browser_check', body?.enabled === true ? 'on' : 'off');
      } else if (action === 'development_mode') {
        await cloudflareClient.patchZoneSetting(req.apiToken, req.zoneId, 'development_mode', body?.enabled === true ? 'on' : 'off');
      } else if (action === 'harden_free_tier') {
        await Promise.all([
          cloudflareClient.patchZoneSetting(req.apiToken, req.zoneId, 'always_use_https', 'on'),
          cloudflareClient.patchZoneSetting(req.apiToken, req.zoneId, 'min_tls_version', '1.2'),
          cloudflareClient.patchZoneSetting(req.apiToken, req.zoneId, 'browser_check', 'on'),
          cloudflareClient.patchZoneSetting(req.apiToken, req.zoneId, 'brotli', 'on').catch(() => undefined),
          cloudflareClient.patchZoneSetting(req.apiToken, req.zoneId, 'http3', 'on').catch(() => undefined),
          cloudflareClient.setBotFightMode(req.apiToken, req.zoneId, true).catch(() => undefined),
        ]);
      } else if (action === 'purge_cache') {
        await cloudflareClient.purgeEverything(req.apiToken, req.zoneId);
      } else {
        return context.json({ error: 'Unknown security action' }, 400);
      }
      auditLog.record(context, { action: 'cloudflare.security-update', outcome: 'success', cf_action: action });
      return context.json({ ok: true });
    } catch (error) {
      return handleError(context, error);
    }
  });

  // Manual IP / Range / ASN / Country Access Rule create & delete
  app.post(`${root}/access-rules`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const req = requireConfigured(context);
    if ('response' in req) return req.response;
    const body = await readBody(context);
    const target = String(body?.target ?? '') as CloudflareAccessTarget;
    const value = String(body?.value ?? '').trim();
    const mode = String(body?.mode ?? 'block') as CloudflareAccessMode;
    const notes = String(body?.notes ?? `${CROWDSEC_CF_NOTE_PREFIX} manual rule`).trim();
    if (!VALID_TARGETS.has(target) || !VALID_MODES.has(mode) || !value) {
      return context.json({ error: 'Valid target, mode, and value are required' }, 400);
    }
    try {
      const rule = await cloudflareClient.createAccessRule(req.apiToken, req.zoneId, { target, value, mode, notes });
      auditLog.record(context, { action: 'cloudflare.rule-create', outcome: 'success', target, value, mode });
      return context.json({ rule });
    } catch (error) {
      return handleError(context, error);
    }
  });

  app.delete(`${root}/access-rules/:ruleId`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const req = requireConfigured(context);
    if ('response' in req) return req.response;
    const ruleId = String(context.req.param('ruleId') ?? '');
    try {
      await cloudflareClient.deleteAccessRule(req.apiToken, req.zoneId, ruleId);
      auditLog.record(context, { action: 'cloudflare.rule-delete', outcome: 'success', rule_id: ruleId });
      return context.json({ ok: true });
    } catch (error) {
      return handleError(context, error);
    }
  });

  // 1-Click Sync active CrowdSec bans -> Cloudflare IP Access Rules (with cleanup of expired bans)
  app.post(`${root}/sync-bans`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const req = requireConfigured(context);
    if ('response' in req) return req.response;
    const cfg = store.get();

    try {
      // Read active, unexpired ban decisions from CrowdSec Web UI's SQLite cache
      const activeDecisions = database
        .getActiveDecisions(new Date().toISOString())
        .filter((d) => d.type === 'ban')
        .slice(0, cfg.autoSyncMaxRules);

      const desired = new Map<string, { target: CloudflareAccessTarget; value: string; scenario: string }>();
      for (const row of activeDecisions) {
        const classified = classifyCrowdsecValue(row.value ?? '');
        if (classified) {
          desired.set(classified.normalized, {
            target: classified.target,
            value: classified.normalized,
            scenario: row.scenario || 'crowdsec',
          });
        }
      }

      const existingRules = await cloudflareClient.listAccessRules(req.apiToken, req.zoneId, 100);
      const existingByValue = new Map(existingRules.map((r) => [r.configuration.value, r]));

      let synced = 0;
      let skipped = 0;
      let removed = 0;
      let failed = 0;
      const errors: string[] = [];

      // Add missing CrowdSec bans to Cloudflare
      for (const [val, entry] of desired.entries()) {
        if (existingByValue.has(val)) {
          skipped++;
          continue;
        }
        try {
          await cloudflareClient.createAccessRule(req.apiToken, req.zoneId, {
            target: entry.target,
            value: entry.value,
            mode: cfg.autoSyncMode,
            notes: `${CROWDSEC_CF_NOTE_PREFIX} ${entry.scenario}`,
          });
          synced++;
        } catch (error) {
          failed++;
          if (errors.length < 5) {
            errors.push(`${val}: ${error instanceof Error ? error.message : 'failed'}`);
          }
        }
      }

      // Remove expired CrowdSec-managed rules no longer active in CrowdSec
      for (const rule of existingRules) {
        if (rule.managedByCrowdsec && !desired.has(rule.configuration.value)) {
          try {
            await cloudflareClient.deleteAccessRule(req.apiToken, req.zoneId, rule.id);
            removed++;
          } catch {
            // ignore individual cleanup errors
          }
        }
      }

      const result: CloudflareSyncResult = {
        synced,
        skipped,
        removed,
        failed,
        totalCrowdsecTargets: desired.size,
        errors,
      };
      auditLog.record(context, { action: 'cloudflare.sync-bans', outcome: failed === 0 ? 'success' : 'partial', ...result });
      return context.json(result);
    } catch (error) {
      return handleError(context, error);
    }
  });

  // 1-Click Rollout official Cloudflare IPv4+IPv6 whitelist to all enabled Go Node Agents
  app.post(`${root}/whitelist-nodes`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    try {
      const { ipv4, ipv6 } = await cloudflareClient.fetchOfficialCloudflareIps();
      const cidrs = [...ipv4, ...ipv6];
      const yaml = [
        'name: custom/cloudflare-ips-whitelist',
        'description: "Auto-synced official Cloudflare edge IP ranges (prevent accidental edge bans)"',
        'whitelist:',
        '  reason: "Cloudflare Edge IP"',
        '  cidr:',
        ...cidrs.map((c) => `    - "${c}"`),
        '',
      ].join('\n');

      const targets = agentStore.list().filter((n) => n.enabled);
      if (targets.length === 0) {
        return context.json({ error: 'No enabled node agents configured' }, 400);
      }
      const results = await Promise.all(
        targets.map(async (node) => {
          try {
            await agentClient.putRule(node, {
              kind: 'postoverflow',
              filename: 'custom-cloudflare-ips.yaml',
              content: yaml,
            });
            return { instanceId: node.instanceId, ok: true };
          } catch (error) {
            return {
              instanceId: node.instanceId,
              ok: false,
              error: error instanceof Error ? error.message : 'failed',
            };
          }
        }),
      );
      auditLog.record(context, {
        action: 'cloudflare.whitelist-nodes',
        outcome: results.every((r) => r.ok) ? 'success' : 'partial',
        cidr_count: cidrs.length,
        nodes: results.length,
      });
      return context.json({ cidrCount: cidrs.length, results });
    } catch (error) {
      return handleError(context, error);
    }
  });
}
