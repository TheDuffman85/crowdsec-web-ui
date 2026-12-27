import fs from 'node:fs';
import path from 'node:path';
import { logAlways } from './logging';

type HonoContext = any;

export type AuditAction =
  | 'decision.add'
  | 'decision.delete'
  | 'alert.delete'
  | 'cleanup.by-ip'
  | 'data.export'
  | 'user.login'
  | 'user.create'
  | 'user.update'
  | 'user.password-reset'
  | 'user.mfa-reset'
  | 'user.oidc-link'
  | 'user.oidc-unlink'
  | 'user.telegram-link'
  | 'user.telegram-update'
  | 'user.telegram-unlink'
  | 'user.delete'
  | 'telegram.settings-update'
  | 'mqtt.settings-update'
  | 'agent.node-configure'
  | 'agent.node-remove'
  | 'agent.fleet-rule-dry-run'
  | 'agent.fleet-rule-rollout'
  | 'agent.hub-update'
  | 'agent.hub-upgrade'
  | 'agent.hub-install'
  | 'agent.hub-remove'
  | 'agent.rule-write'
  | 'agent.rule-delete'
  | 'agent.profile-write'
  | 'agent.fleet-profile-dry-run'
  | 'agent.fleet-profile-rollout'
  | 'agent.snapshot-restore'
  | 'agent.service-reload'
  | 'cloudflare.config-update'
  | 'cloudflare.security-update'
  | 'cloudflare.rule-create'
  | 'cloudflare.rule-delete'
  | 'cloudflare.sync-bans'
  | 'cloudflare.whitelist-nodes';
export type AuditOutcome = 'success' | 'partial' | 'failure' | 'queued';

export interface AuditActor {
  username: string;
  role?: string;
  /** Where the action came from, when not the web UI. */
  source?: 'telegram';
}

export interface AuditEvent {
  action: AuditAction;
  outcome: AuditOutcome;
  [detail: string]: unknown;
}

export interface AuditLogger {
  enabled: boolean;
  record: (context: HonoContext, event: AuditEvent) => void;
}

export interface CreateAuditLoggerOptions {
  enabled: boolean;
  logFile?: string;
  getActor: (context: HonoContext) => AuditActor | null;
}

export function createAuditLogger(options: CreateAuditLoggerOptions): AuditLogger {
  const { enabled, logFile, getActor } = options;
  let fileWritable = Boolean(logFile);

  if (enabled && logFile) {
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
    } catch (error) {
      fileWritable = false;
      console.error(`Audit log file directory for "${logFile}" could not be created: ${(error as Error).message}`);
    }
  }

  function record(context: HonoContext, event: AuditEvent): void {
    if (!enabled) return;

    // Audit logging must never break the user action it describes.
    try {
      const actor = getActor(context);
      const line = JSON.stringify({
        time: new Date().toISOString(),
        user: actor?.username || 'unknown',
        ...(actor?.role ? { role: actor.role } : {}),
        ...(actor?.source ? { source: actor.source } : {}),
        ...event,
      });
      // audit.enabled alone controls these entries, not server.logLevel.
      logAlways(`[audit] ${line}`);
      if (logFile && fileWritable) {
        fs.appendFileSync(logFile, `${line}\n`, 'utf8');
      }
    } catch (error) {
      console.error(`Failed to write audit log entry: ${(error as Error).message}`);
    }
  }

  return { enabled, record };
}
