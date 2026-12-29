import { isIP } from 'node:net';
import type { Context, Hono } from 'hono';
import type { CtiHintResponse } from '../../shared/cti';
import type { InstanceAccess } from '../app/instance-access';
import type { DashboardAuth } from '../app-auth';
import type { AuditLogger } from '../audit-log';
import type { CrowdsecDatabase } from '../database';
import type { DatabaseWrite } from '../sync-worker-client';
import { CtiError, type createCtiService } from './service';

const HINT_DISMISSED_KEY = 'cti_hint_dismissed';

export function registerCtiRoutes(options: {
  app: Hono;
  basePath: string;
  database: CrowdsecDatabase;
  writeDatabase: DatabaseWrite;
  service: ReturnType<typeof createCtiService>;
  auth: Pick<DashboardAuth, 'enabled' | 'ensureAuth' | 'getSession'>;
  auditLog: AuditLogger;
  instanceAccess: Pick<InstanceAccess, 'allowed'>;
  isIpInspectorEnabled: () => boolean;
  ensureCanManageSettings: (context: Context) => Response | null;
}) {
  const { app, auth, database, service, ensureCanManageSettings, auditLog } = options;
  const root = `${options.basePath}/api/cti`;

  // Separate from /api/ip-inspector, which the page repeats on every refresh.
  app.get(root, auth.ensureAuth, async (context) => {
    if (!options.isIpInspectorEnabled()) return context.json({ error: 'IP Inspector is disabled', code: 'IP_INSPECTOR_DISABLED' }, 403);
    const ip = context.req.query('ip')?.trim() || '';
    if (ip.includes('%') || !isIP(ip)) return context.json({ error: 'A single IPv4 or IPv6 address is required' }, 400);
    // Like the inspector itself: an account that may see no instance cannot use up the quota.
    if (!options.instanceAccess.allowed(context).length) return context.json({ error: 'Unknown CrowdSec instance' }, 404);
    const result = await service.lookup(ip);
    context.header('Cache-Control', 'private, no-store');
    return context.json(result);
  });

  // The hint that a key can be added. Dismissing it is remembered for the user, or for the
  // installation when there are no users.
  const hintUserId = (context: Context) => {
    const userId = auth.enabled ? auth.getSession(context)?.userId : undefined;
    return userId && userId > 0 ? userId : null;
  };
  app.get(`${root}/hint`, auth.ensureAuth, (context) => {
    const userId = hintUserId(context);
    const dismissed = userId
      ? database.getUserPreferences(userId)[HINT_DISMISSED_KEY]
      : database.getMeta(HINT_DISMISSED_KEY)?.value;
    // Only those who can add a key are told about it.
    const visible = !service.settings().keyConfigured && dismissed !== 'true' && !ensureCanManageSettings(context);
    return context.json({ visible } satisfies CtiHintResponse);
  });
  app.delete(`${root}/hint`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    const userId = hintUserId(context);
    await options.writeDatabase(() => {
      if (userId) database.setUserPreference(userId, HINT_DISMISSED_KEY, 'true');
      else database.setMeta(HINT_DISMISSED_KEY, 'true');
    });
    return context.json({ visible: false } satisfies CtiHintResponse);
  });

  app.get(`${root}/settings`, auth.ensureAuth, (context) => ensureCanManageSettings(context) ?? context.json(service.settings()));
  app.put(`${root}/settings`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    try {
      const changed = await service.updateSettings(await context.req.json().catch(() => null));
      const result = service.settings();
      if (changed.length) {
        auditLog.record(context, { action: 'cti.settings-update', outcome: 'success', changed, enabled: result.settings.enabled });
      }
      return context.json(result);
    } catch (error) {
      if (error instanceof CtiError) return context.json({ error: error.message }, error.status);
      throw error;
    }
  });
}
