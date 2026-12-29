import { expect, test } from 'vitest';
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
