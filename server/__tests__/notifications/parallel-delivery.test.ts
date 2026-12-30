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

test('MQTT destinations are sent one after another, so that each can use the configured client ID', async () => {
  let open = 0;
  let mostOpen = 0;
  let sent = 0;
  const { database, service } = createService({
    publishMqtt: async () => {
      open += 1;
      mostOpen = Math.max(mostOpen, open);
      await new Promise((resolve) => setTimeout(resolve, 20));
      sent += 1;
      open -= 1;
    },
  });
  const channels = [];
  for (const topic of ['first', 'second']) {
    channels.push(await service.createChannel({ name: topic, type: 'mqtt', enabled: true, config: { topic } }));
  }
  await service.createRule({
    name: 'Threshold', type: 'alert-threshold', enabled: true, severity: 'warning', channel_ids: channels.map((channel) => channel.id),
    config: { window_minutes: 60, alert_threshold: 1, filters: {} },
  });
  insertAlert(database, createAlert(1, '2026-03-28T11:55:00.000Z'));
  await service.evaluateRules(new Date('2026-03-28T12:00:00.000Z'));

  expect(sent).toBe(2);
  expect(mostOpen).toBe(1);
  expect(service.listNotifications().data[0].deliveries.map((delivery) => delivery.status)).toEqual(['delivered', 'delivered']);
  database.close();
});
