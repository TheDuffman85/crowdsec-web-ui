import { expect, test } from 'vitest';
import { createAlert, createService, insertAlert } from './harness';

test('a slow destination does not delay the other destinations of a notification', async () => {
  const requested: string[] = [];
  let releaseSlow = () => {};
  const slow = new Promise<void>((resolve) => { releaseSlow = resolve; });
  const { database, service } = createService({
    fetchImpl: async (input) => {
      const url = String(input);
      requested.push(url);
      // Whichever destination comes first is the slow one.
      if (requested.length === 1) await slow;
      return Response.json({ ok: true });
    },
  });
  const channels = [];
  for (const name of ['first', 'second']) {
    channels.push(await service.createChannel({
      name, type: 'webhook', enabled: true, config: { url: `https://${name}.example.com/hook`, method: 'POST' },
    }));
  }
  await service.createRule({
    name: 'Threshold', type: 'alert-threshold', enabled: true, severity: 'warning', channel_ids: channels.map((channel) => channel.id),
    config: { window_minutes: 60, alert_threshold: 1, filters: {} },
  });
  insertAlert(database, createAlert(1, '2026-03-28T11:55:00.000Z'));

  const evaluation = service.evaluateRules(new Date('2026-03-28T12:00:00.000Z'));
  await new Promise((resolve) => setTimeout(resolve, 200));
  const requestedWhileSlow = requested.length;
  releaseSlow();
  await evaluation;

  expect(requestedWhileSlow).toBe(2);
  expect(service.listNotifications().data[0].deliveries.map((delivery) => delivery.status)).toEqual(['delivered', 'delivered']);
  database.close();
});
