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

test('ends the evaluation when notifications cannot be recorded, so only one rule sends again', async () => {
  let sent = 0;
  const { database, service } = createService({ fetchImpl: async () => { sent += 1; return Response.json({ ok: true }); } });
  const channel = await service.createChannel({
    name: 'Webhook', type: 'webhook', enabled: true, config: { url: 'https://hook.example.com/', method: 'POST' },
  });
  for (const name of ['One', 'Two', 'Three']) {
    await service.createRule({
      name, type: 'alert-threshold', enabled: true, severity: 'warning', channel_ids: [channel.id],
      config: { window_minutes: 60, alert_threshold: 1, filters: {} },
    });
  }
  insertAlert(database, createAlert(1, '2026-03-28T11:55:00.000Z'));
  vi.spyOn(database, 'insertNotification').mockImplementation(() => { throw new Error('database or disk is full'); });

  await expect(service.evaluateRules(new Date('2026-03-28T12:00:00.000Z'))).rejects.toThrow('database or disk is full');
  expect(sent).toBe(1);
  database.close();
});
