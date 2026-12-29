import { expect, test, vi } from 'vitest';
import { createAlert, createService, insertAlert } from './harness';

test('a rule that fails does not keep the other rules from being evaluated', async () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { database, service } = createService({
    crowdsecUpdateChecker: async () => { throw new Error('update check failed'); },
  });
  const threshold = {
    type: 'alert-threshold' as const, enabled: true, severity: 'warning' as const, channel_ids: [],
    config: { window_minutes: 60, alert_threshold: 1, filters: {} },
  };
  // One on each side of the failing rule, whatever order the rules load in.
  await service.createRule({ ...threshold, name: 'Before' });
  await service.createRule({ name: 'Failing', type: 'crowdsec-update', enabled: true, severity: 'info', channel_ids: [], config: {} });
  await service.createRule({ ...threshold, name: 'After' });
  insertAlert(database, createAlert(1, '2026-03-28T11:55:00.000Z'));

  await service.evaluateRules(new Date('2026-03-28T12:00:00.000Z'));

  expect(service.listNotifications().data.map((item) => item.rule_name).sort()).toEqual(['After', 'Before']);
  expect(logged).toHaveBeenCalledWith(expect.stringContaining('Failing'), expect.any(Error));
  logged.mockRestore();
  database.close();
});
