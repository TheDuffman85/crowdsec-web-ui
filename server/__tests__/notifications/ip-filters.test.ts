import { expect, test } from 'vitest';
import { createAlert, createService, insertAlert } from './harness';

const now = new Date('2026-03-28T12:00:00.000Z');

async function matchedAlerts(filter: string, sources: string[]): Promise<number> {
  const { database, service } = createService();
  await service.createRule({
    name: 'Threshold', type: 'alert-threshold', enabled: true, severity: 'warning', channel_ids: [],
    config: { window_minutes: 60, alert_threshold: 1, filters: { values: [filter] } },
  });
  sources.forEach((ip, index) => insertAlert(database, createAlert(index + 1, '2026-03-28T11:55:00.000Z', {
    source: { ip, value: ip },
  })));
  await service.evaluateRules(now);
  const matched = service.listNotifications().data[0]?.metadata.matched_alerts;
  database.close();
  return Number(matched ?? 0);
}

test('threshold rules count only the exact address of an IP filter', async () => {
  expect(await matchedAlerts('1.1.1.1', ['1.1.1.1', '1.1.1.10', '11.1.1.1', '1.1.1.100'])).toBe(1);
});

test('threshold rules count the addresses inside a CIDR filter and the range itself', async () => {
  expect(await matchedAlerts('10.0.0.0/8', ['10.1.2.3', '10.255.0.1', '11.0.0.1', '110.0.0.1', '10.0.0.0/8'])).toBe(3);
});

test('IP filters ignore the letter case of IPv6 addresses', async () => {
  expect(await matchedAlerts('2001:DB8::1', ['2001:db8::1', '2001:db8::10'])).toBe(1);

  const { database, service } = createService();
  await service.createRule({
    name: 'Alerts', type: 'new-alert-decision', enabled: true, severity: 'info', channel_ids: [],
    config: { window_minutes: 60, event_type: 'alert', filters: { values: ['2001:DB8::1'] } },
  });
  insertAlert(database, createAlert(1, '2026-03-28T11:55:00.000Z', { source: { ip: '2001:db8::1', value: '2001:db8::1' } }));
  await service.evaluateRules(now);
  expect(service.listNotifications().data).toHaveLength(1);
  database.close();
});
