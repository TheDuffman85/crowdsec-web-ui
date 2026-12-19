import type { Hono } from 'hono';
import {
  DISMISS_ALL_SUBJECT, FINDING_SNOOZE_DAYS_MAX, GENERAL_FINDING_TYPES, MACHINE_FINDING_TYPES, SNOOZE_ONLY_FINDING_TYPES,
  STATISTICS_FINDING_TYPES, type DismissedFinding, type StatisticsFindingType,
} from '../../shared/statistics';
import type { DashboardAuth } from '../app-auth';
import type { CrowdsecDatabase } from '../database';
import type { InstanceAccess } from './instance-access';
import { isMachineKey } from './statistics-routes';

const MAX_SUBJECT_LENGTH = 1024;
const MAX_DISMISSED_FINDINGS = 500;
const DAY = 86_400_000;

interface DismissedFindingRow { instance: string; type: StatisticsFindingType; subject: string; dismissed_at_ms: number; expires_at_ms: number | null }

const isFindingType = (value: unknown): value is StatisticsFindingType => STATISTICS_FINDING_TYPES.includes(value as StatisticsFindingType);

function isSubject(type: StatisticsFindingType, subject: unknown, visible: string[]): subject is string {
  if (typeof subject !== 'string' || subject.length > MAX_SUBJECT_LENGTH) return false;
  if (GENERAL_FINDING_TYPES.includes(type)) return subject === '';
  if (MACHINE_FINDING_TYPES.includes(type)) return isMachineKey(subject, visible);
  return subject.trim() !== '' && (subject !== DISMISS_ALL_SUBJECT || type === 'in-band-scenario');
}

const toDismissedFinding = (row: DismissedFindingRow): DismissedFinding => ({
  instance: row.instance, type: row.type, subject: row.subject, dismissedAt: new Date(row.dismissed_at_ms).toISOString(),
  expiresAt: row.expires_at_ms === null ? null : new Date(row.expires_at_ms).toISOString(),
});

/** Statistics findings each user hid. The page builds its findings in the browser and leaves these out. */
export function registerDismissedFindingRoutes(options: {
  app: Hono;
  basePath: string;
  database: CrowdsecDatabase;
  auth: DashboardAuth;
  instanceAccess: InstanceAccess;
  writeDatabase: <T>(operation: () => T) => Promise<T>;
}): void {
  const { app, basePath, database, auth, instanceAccess, writeDatabase } = options;
  const root = `${basePath}/api/statistics/dismissed-findings`;
  const owner = (context: any) => auth.getSession(context)!.userId;
  const visibleInstances = (context: any) => instanceAccess.allowed(context).map((instance) => instance.id);

  app.get(root, auth.ensureAuth, (context) => {
    const visible = visibleInstances(context);
    const rows = database.db.query(`
      SELECT instance, type, subject, dismissed_at_ms, expires_at_ms FROM dismissed_findings
      WHERE owner_id = ? AND (expires_at_ms IS NULL OR expires_at_ms > ?) ORDER BY dismissed_at_ms DESC, type, subject
    `).all(owner(context), Date.now()) as DismissedFindingRow[];
    // Instances the user may no longer see stay hidden here too.
    const dismissed = rows.filter((row) => (row.instance === 'all' || visible.includes(row.instance))
      && isFindingType(row.type) && isSubject(row.type, row.subject, visible));
    return context.json({ dismissed: dismissed.map(toDismissedFinding) });
  });

  app.put(root, auth.ensureAuth, async (context) => {
    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) return context.json({ error: 'Invalid JSON body' }, 400);
    const { instance = 'all', type, subject = '', days = null } = body;
    const visible = visibleInstances(context);
    if (typeof instance !== 'string' || !['all', ...visible].includes(instance)) return context.json({ error: 'Unknown instance' }, 400);
    if (!isFindingType(type)) return context.json({ error: 'Invalid finding type' }, 400);
    if (!isSubject(type, subject, visible)) return context.json({ error: 'Invalid finding subject' }, 400);
    if (days !== null && (typeof days !== 'number' || !Number.isInteger(days) || days < 1 || days > FINDING_SNOOZE_DAYS_MAX)) {
      return context.json({ error: `days must be null or an integer between 1 and ${FINDING_SNOOZE_DAYS_MAX}` }, 400);
    }
    if (days === null && SNOOZE_ONLY_FINDING_TYPES.includes(type)) return context.json({ error: 'This finding can only be hidden for a number of days' }, 400);
    const now = Date.now();
    const row: DismissedFindingRow = { instance, type, subject, dismissed_at_ms: now, expires_at_ms: days === null ? null : now + days * DAY };
    const ownerId = owner(context);
    const saved = await writeDatabase(() => {
      database.db.query('DELETE FROM dismissed_findings WHERE owner_id = ? AND expires_at_ms <= ?').run(ownerId, now);
      const { count } = database.db.query(`SELECT COUNT(*) AS count FROM dismissed_findings
        WHERE owner_id = ? AND NOT (instance = ? AND type = ? AND subject = ?)`).get(ownerId, instance, type, subject) as { count: number };
      if (count >= MAX_DISMISSED_FINDINGS) return false;
      database.db.query(`INSERT INTO dismissed_findings (owner_id, instance, type, subject, dismissed_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_id, instance, type, subject) DO UPDATE SET dismissed_at_ms = excluded.dismissed_at_ms, expires_at_ms = excluded.expires_at_ms`)
        .run(ownerId, instance, type, subject, row.dismissed_at_ms, row.expires_at_ms);
      return true;
    });
    if (!saved) return context.json({ error: 'Dismissed finding limit reached' }, 409);
    return context.json(toDismissedFinding(row));
  });

  // Restoring a finding that is not dismissed, for example because it was restored elsewhere, succeeds too.
  app.delete(root, auth.ensureAuth, async (context) => {
    const { instance = 'all', type, subject = '' } = context.req.query();
    if (!isFindingType(type)) return context.json({ error: 'Invalid finding type' }, 400);
    const ownerId = owner(context);
    await writeDatabase(() => database.db.query('DELETE FROM dismissed_findings WHERE owner_id = ? AND instance = ? AND type = ? AND subject = ?')
      .run(ownerId, instance, type, subject));
    return context.json({ success: true });
  });
}
