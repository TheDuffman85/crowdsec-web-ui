import type { Hono } from 'hono';
import type { DashboardAuth } from '../app-auth';
import type { AuditLogger } from '../audit-log';
import type { MqttService } from './service';
import { MqttSettingsError } from './settings';

type HonoContext = any;

/** Registers the MQTT settings, for administrators only. */
export function registerMqttRoutes(options: {
  app: Hono;
  basePath: string;
  service: MqttService;
  auth: Pick<DashboardAuth, 'ensureAuth'>;
  auditLog: AuditLogger;
  ensureCanManageSettings: (context: HonoContext) => Response | null;
}): void {
  const { app, service, auth, auditLog, ensureCanManageSettings } = options;
  const root = `${options.basePath}/api/mqtt`;

  const handle = (run: (context: HonoContext) => Promise<object>) => async (context: HonoContext): Promise<Response> => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    try {
      return context.json(await run(context));
    } catch (error) {
      if (error instanceof MqttSettingsError) return context.json({ error: error.message }, 400);
      throw error;
    }
  };
  const readBody = (context: HonoContext): Promise<unknown> => context.req.json().catch(() => null);
  const record = (context: HonoContext) => {
    const { enabled, connection, publishing, homeAssistant } = service.settings();
    auditLog.record(context, {
      action: 'mqtt.settings-update', outcome: 'success', enabled,
      connected_broker: connection !== null, publishing: publishing.enabled, home_assistant: homeAssistant.enabled,
    });
  };

  app.get(`${root}/settings`, auth.ensureAuth, handle(async () => service.settings()));
  app.put(`${root}/settings`, auth.ensureAuth, handle(async (context) => {
    await service.updateSettings(await readBody(context));
    record(context);
    return service.settings();
  }));
  // Turns everything off or on without changing how it is set up.
  app.patch(`${root}/settings`, auth.ensureAuth, handle(async (context) => {
    const body = await readBody(context) as { enabled?: unknown } | null;
    await service.setEnabled(body?.enabled);
    record(context);
    return service.settings();
  }));
  app.delete(`${root}/settings`, auth.ensureAuth, handle(async (context) => {
    await service.removeSettings();
    record(context);
    return service.settings();
  }));
  // Tries a connection before it is saved.
  app.post(`${root}/test`, auth.ensureAuth, handle(async (context) => service.test(await readBody(context))));
}
