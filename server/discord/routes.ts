import type { Context, Hono } from 'hono';
import type { DashboardAuth } from '../app-auth';
import type { AuditLogger } from '../audit-log';
import { DiscordError } from './api';
import type { createDiscordService } from './service';

export function registerDiscordRoutes(options: {
  app: Hono;
  basePath: string;
  service: ReturnType<typeof createDiscordService>;
  auth: DashboardAuth;
  auditLog: AuditLogger;
  ensureCanManageSettings: (context: Context) => Response | null;
}) {
  const { app, auth, service, ensureCanManageSettings, auditLog } = options;
  const path = `${options.basePath}/api/discord/settings`;
  app.get(path, auth.ensureAuth, (context) => ensureCanManageSettings(context) ?? context.json(service.settings()));
  app.put(path, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    try {
      const changed = await service.updateSettings(await context.req.json().catch(() => null));
      const result = service.settings();
      if (changed.length) {
        auditLog.record(context, { action: 'discord.settings-update', outcome: 'success', changed, enabled: result.settings.enabled });
      }
      return context.json(result);
    } catch (error) {
      if (error instanceof DiscordError) return context.json({ error: error.message }, error.status);
      throw error;
    }
  });
}
