import BetterSqlite3 from 'better-sqlite3';
import { expect, test, vi } from 'vitest';
import { createTestDatabase } from '../notifications/harness';

test('lists only the unresolved incidents of a rule', () => {
  const database = createTestDatabase();
  const at = '2026-03-28T12:00:00.000Z';
  const insert = (ruleId: string, key: string, resolvedAt: string | null) => database.upsertNotificationIncident({
    $rule_id: ruleId, $incident_key: key, $first_seen_at: at, $last_seen_at: at, $resolved_at: resolvedAt,
  });
  insert('rule-1', 'b', null);
  insert('rule-1', 'a', null);
  insert('rule-1', 'resolved', at);
  insert('rule-2', 'other', null);

  expect(database.listActiveNotificationIncidents('rule-1').map((row) => row.incident_key)).toEqual(['a', 'b']);
  database.close();
});

test('finds the active incidents of a rule through the index on active incidents', () => {
  const prepare = vi.spyOn(BetterSqlite3.prototype, 'prepare');
  const database = createTestDatabase();
  const sql = prepare.mock.calls.map(([text]) => String(text)).find((text) => /FROM notification_incidents\s+WHERE resolved_at IS NULL/.test(text));
  prepare.mockRestore();
  // Without this index, every evaluation walks all incidents a rule ever had, or the active ones of every rule.
  const plan = database.db.query(`EXPLAIN QUERY PLAN ${sql}`).all({ $rule_id: 'rule-1' }) as Array<{ detail: string }>;
  expect(plan.map((step) => step.detail)).toEqual([expect.stringMatching(/idx_notification_incidents_active \(rule_id=\?\)/)]);
  database.close();
});
