import type { Hono } from 'hono';
import type { TelegramLinkResponse, TelegramSettingsResponse } from '../../shared/telegram';
import type { DashboardAuth } from '../app-auth';
import type { AuditLogger } from '../audit-log';
import type { CrowdsecDatabase } from '../database';
import type { DatabaseWrite } from '../sync-worker-client';
import type { TelegramService } from './service';
import { TelegramSettingsError } from './settings';

type HonoContext = any;

async function readBody(context: HonoContext): Promise<Record<string, unknown> | null> {
  const body = await context.req.json().catch(() => null);
  return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
}

/** Registers the bot settings for administrators and each user's own Telegram link. */
export function registerTelegramRoutes(options: {
  app: Hono;
  basePath: string;
  service: TelegramService;
  database: CrowdsecDatabase;
  auth: DashboardAuth;
  auditLog: AuditLogger;
  ensureCanManageSettings: (context: HonoContext) => Response | null;
  writeDatabase: DatabaseWrite;
}): void {
  const { app, service, database, auth, auditLog, ensureCanManageSettings, writeDatabase } = options;
  const root = `${options.basePath}/api/telegram`;

  const settingsResponse = (): TelegramSettingsResponse => ({
    settings: service.settings(), managed: service.managed(), ...service.status(), authEnabled: auth.enabled,
  });
  const failure = (context: HonoContext, error: unknown) => {
    if (error instanceof TelegramSettingsError) {
      return context.json({ error: error.message, ...(error.code ? { code: error.code } : {}) }, error.status);
    }
    throw error;
  };
  const currentUserId = (context: HonoContext): number => auth.getSession(context)?.userId ?? 0;

  app.get(`${root}/settings`, auth.ensureAuth, (context) => ensureCanManageSettings(context) ?? context.json(settingsResponse()));

  app.put(`${root}/settings`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    try {
      const { changed } = await service.updateSettings(await readBody(context));
      if (changed.length > 0) {
        const { enabled, actions, localExpiryDays, ssoExpiryDays } = service.settings();
        auditLog.record(context, { action: 'telegram.settings-update', outcome: 'success', changed, enabled, actions, local_expiry_days: localExpiryDays, sso_expiry_days: ssoExpiryDays });
      }
      return context.json(settingsResponse());
    } catch (error) {
      return failure(context, error);
    }
  });

  app.post(`${root}/chats/connect`, auth.ensureAuth, async (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    try {
      return context.json(await service.startChatConnect(currentUserId(context)));
    } catch (error) {
      return failure(context, error);
    }
  });
  app.get(`${root}/chats/connect/:id`, auth.ensureAuth, (context) => ensureCanManageSettings(context)
    ?? context.json(service.getChatConnect(currentUserId(context), context.req.param('id') ?? '')));
  app.delete(`${root}/chats/connect/:id`, auth.ensureAuth, (context) => {
    const denied = ensureCanManageSettings(context);
    if (denied) return denied;
    service.cancelChatConnect(currentUserId(context), context.req.param('id') ?? '');
    return context.json({ status: 'ok' });
  });

  // --- The signed-in user's own link -------------------------------------------------------------

  const linkResponse = (context: HonoContext): TelegramLinkResponse => {
    const holder = auth.getAccountHolder(context);
    const link = holder ? database.getTelegramLink(holder.user.id) : null;
    const { actions } = service.settings();
    return {
      available: holder !== null && service.linkingAvailable(),
      botUsername: service.status().botUsername,
      link: holder ? service.describeLink(holder.user.id) : null,
      signIn: holder?.kind ?? 'local',
      limitDays: service.limitDays(link && !link.ended_at ? link.auth_kind : holder?.kind ?? 'local'),
      changesAvailable: actions.addDecisions || actions.deleteDecisions || actions.deleteAlerts,
      reauth: holder?.reauth ?? 'password',
      totpEnabled: holder?.totpEnabled ?? false,
    };
  };
  const holderOf = (context: HonoContext) => {
    const holder = auth.getAccountHolder(context);
    return holder ?? context.json({ error: 'Telegram accounts can only be connected by signed-in users' }, 400) as Response;
  };
  const unavailable = (context: HonoContext) =>
    context.json({ error: 'An administrator has not turned on Telegram bot actions', code: 'TELEGRAM_UNAVAILABLE' }, 409);

  app.get(`${root}/link`, auth.ensureAuth, (context) => context.json(linkResponse(context)));

  app.post(`${root}/link/start`, auth.ensureAuth, async (context) => {
    const holder = holderOf(context);
    if (holder instanceof Response) return holder;
    if (!service.linkingAvailable()) return unavailable(context);
    const refused = await auth.confirmAccountHolder(context);
    if (refused) return refused;
    try {
      return context.json(await service.startLink(holder.user.id, holder.kind));
    } catch (error) {
      return failure(context, error);
    }
  });

  app.get(`${root}/link/attempts/:id`, auth.ensureAuth, (context) => {
    const holder = holderOf(context);
    return holder instanceof Response ? holder : context.json(service.getLinkAttempt(holder.user.id, context.req.param('id') ?? ''));
  });

  app.post(`${root}/link/attempts/:id/confirm`, auth.ensureAuth, async (context) => {
    const holder = holderOf(context);
    if (holder instanceof Response) return holder;
    if (!service.linkingAvailable()) return unavailable(context);
    const body = await readBody(context);
    const result = await service.confirmLink(holder.user.id, context.req.param('id') ?? '', String(body?.accountId ?? ''), holder.kind);
    if (typeof result === 'string') {
      const messages = {
        expired: 'This link has expired. Start again.',
        changed: 'The Telegram account changed in the meantime. Start again.',
        taken: 'This Telegram account is already connected to another user',
      };
      return context.json({ error: messages[result], code: `LINK_${result.toUpperCase()}` }, 409);
    }
    auditLog.record(context, {
      action: 'user.telegram-link', outcome: 'success', target_user_id: holder.user.id, target_username: holder.user.username,
      telegram_user_id: result.id, telegram_name: result.name,
    });
    return context.json(linkResponse(context));
  });

  app.patch(`${root}/link`, auth.ensureAuth, async (context) => {
    const holder = holderOf(context);
    if (holder instanceof Response) return holder;
    const link = database.getTelegramLink(holder.user.id);
    if (!link || link.ended_at) return context.json({ error: 'No Telegram account is connected' }, 404);
    // The request itself is read again for the password check, which Hono serves from its cache.
    const body = await readBody(context);
    const { allowChanges, maxDays, renew } = body ?? {};
    if (
      !body || (allowChanges !== undefined && typeof allowChanges !== 'boolean') || (renew !== undefined && renew !== true)
      || (maxDays !== undefined && maxDays !== null && !(Number.isInteger(maxDays) && Number(maxDays) >= 1 && Number(maxDays) <= 3650))
      || (allowChanges === undefined && maxDays === undefined && renew === undefined)
    ) return context.json({ error: 'Invalid request body' }, 400);
    // The user's own limit counts even above the administrator's, which may be raised later.
    const extended = maxDays !== undefined && ((maxDays as number | null) ?? Infinity) > (link.max_days ?? Infinity);
    const allowed = allowChanges === true && !link.allow_changes;
    // The two sign-ins of an account can have different roles. A link acts with the role of the one
    // that made it, so the other one must not give it more access.
    if ((renew || extended || allowed) && holder.kind !== link.auth_kind) {
      return link.auth_kind === 'sso'
        ? context.json({ error: 'This connection was made with SSO. Sign in with SSO to extend it or give it more access.', code: 'SSO_REQUIRED' }, 409)
        : context.json({ error: 'This connection was made with a local sign-in. Sign in with your password or passkey to extend it or give it more access.', code: 'LOCAL_REQUIRED' }, 409);
    }
    // Whatever gives Telegram more access needs the account holder; taking access away never does.
    if (renew || extended || allowed) {
      const refused = await auth.confirmAccountHolder(context);
      if (refused) return refused;
    }
    await writeDatabase(() => {
      // The link may have ended, or been replaced, while the password was checked.
      if (database.getTelegramLink(holder.user.id)?.linked_at !== link.linked_at) return;
      database.updateTelegramLink(holder.user.id, {
        ...(allowChanges === undefined ? {} : { allowChanges: allowChanges as boolean }),
        ...(maxDays === undefined ? {} : { maxDays: maxDays as number | null }),
      });
      if (renew) database.renewTelegramLink(holder.user.id, holder.kind);
    });
    service.linkChanged(holder.user.id);
    auditLog.record(context, {
      action: 'user.telegram-update', outcome: 'success', target_user_id: holder.user.id, target_username: holder.user.username,
      ...(allowChanges === undefined ? {} : { allow_changes: allowChanges }),
      ...(maxDays === undefined ? {} : { max_days: maxDays }),
      ...(renew ? { renewed: true } : {}),
    });
    return context.json(linkResponse(context));
  });

  app.delete(`${root}/link`, auth.ensureAuth, async (context) => {
    const holder = holderOf(context);
    if (holder instanceof Response) return holder;
    const link = database.getTelegramLink(holder.user.id);
    if (!link || !await service.disconnect(link)) return context.json({ error: 'No Telegram account is connected' }, 404);
    auditLog.record(context, { action: 'user.telegram-unlink', outcome: 'success', target_user_id: holder.user.id, target_username: holder.user.username });
    return context.json(linkResponse(context));
  });
}
