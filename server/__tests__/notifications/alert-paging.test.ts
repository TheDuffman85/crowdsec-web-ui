import { expect, test } from 'vitest';
import { createAlert, createService, insertAlert } from './harness';

test('alert rules report every alert when more than one page of them matches', async () => {
  const { database, service } = createService();
  await service.createRule({
    name: 'New alerts', type: 'new-alert-decision', enabled: true, severity: 'info', channel_ids: [],
    config: { window_minutes: 60, event_type: 'alert' },
  });
  // Numeric and text order differ for these IDs: "1000" sorts before "2".
  database.transaction<void>(() => {
    for (let id = 1; id <= 1_100; id += 1) insertAlert(database, createAlert(id, '2026-03-28T11:30:00.000Z'));
  })(undefined);

  await service.evaluateRules(new Date('2026-03-28T12:00:00.000Z'));

  expect(database.countNotifications()).toBe(1_100);
  database.close();
});
