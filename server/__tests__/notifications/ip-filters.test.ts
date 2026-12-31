import { expect, test } from 'vitest';
import { createAlert, createService, insertAlert } from './harness';

const now = new Date('2026-03-28T12:00:00.000Z');

async function matchedAlerts(filter: string | string[], sources: string[], filters: Record<string, unknown> = {}): Promise<number> {
  const { database, service } = createService();
  await service.createRule({
    name: 'Threshold', type: 'alert-threshold', enabled: true, severity: 'warning', channel_ids: [],
    config: { window_minutes: 60, alert_threshold: 1, filters: { values: [filter].flat(), ...filters } },
  });
  sources.forEach((ip, index) => insertAlert(database, createAlert(index + 1, '2026-03-28T11:55:00.000Z', {
    source: { ip, value: ip },
  })));
  await service.evaluateRules(now);
  const matched = service.listNotifications().data[0]?.metadata.matched_alerts;
  database.close();
  return Number(matched ?? 0);
}

/** The same with a rule that reports each alert, which compares in JavaScript after the query. */
async function notifiedAlerts(filter: string, sources: string[]): Promise<number> {
  const { database, service } = createService();
  await service.createRule({
    name: 'New alerts', type: 'new-alert-decision', enabled: true, severity: 'info', channel_ids: [],
    config: { event_type: 'alert', window_minutes: 60, filters: { values: [filter] } },
  });
  sources.forEach((ip, index) => insertAlert(database, createAlert(index + 1, '2026-03-28T11:55:00.000Z', { source: { ip, value: ip } })));
  await service.evaluateRules(now);
  const count = service.listNotifications().data.length;
  database.close();
  return count;
}

test('threshold rules count only the exact address of an IP filter', async () => {
  expect(await matchedAlerts('1.1.1.1', ['1.1.1.1', '1.1.1.10', '11.1.1.1', '1.1.1.100'])).toBe(1);
});

test('threshold rules count the addresses inside a CIDR filter and the range itself', async () => {
  expect(await matchedAlerts('10.0.0.0/8', ['10.1.2.3', '10.255.0.1', '11.0.0.1', '110.0.0.1', '10.0.0.0/8'])).toBe(3);
});

test('threshold rules combine addresses, ranges and other filters', async () => {
  const sources = ['1.1.1.1', '10.1.2.3', '2.2.2.2', '192.0.2.7', '11.1.1.1', '12.2.2.2'];
  const values = ['1.1.1.1', '10.0.0.0/8', '2.2.2.2', '192.0.2.0/24'];
  expect(await matchedAlerts(values, sources, { scenario: 'ssh' })).toBe(4);
  expect(await matchedAlerts(values, sources, { scenario: 'http' })).toBe(0);
});

test('a CIDR filter does not match alerts for a smaller range inside it', async () => {
  expect(await matchedAlerts('10.0.0.0/8', ['10.1.0.0/16', '10.1.2.3'])).toBe(1);
});

const LONG = '2001:0db8:0:0:0:0:0:1';

test.each([
  ['a long filter', LONG, '2001:db8::1'],
  ['a long source', '2001:db8::1', LONG],
  ['a mapped IPv4 address', '::ffff:1.2.3.4', '::ffff:102:304'],
  ['a range of mapped IPv4 addresses', '::ffff:0:0/96', '::ffff:1.2.3.4'],
  ['a long range', '2001:0DB8:0:0::/64', '2001:db8::1'],
])('threshold and new-alert rules match IPv6 addresses in any notation: %s', async (_name, filter, source) => {
  const others = ['2001:db8:1::1', '2001:db8:1::10', '1.2.3.4', '2001:db8:1::/48'];
  expect(await matchedAlerts(filter, [source, ...others])).toBe(1);
  expect(await notifiedAlerts(filter, [source, ...others])).toBe(1);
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

test('IP filters ignore spaces around a stored address', async () => {
  expect(await matchedAlerts('1.1.1.1', [' 1.1.1.1 ', '1.1.1.10'])).toBe(1);
  expect(await matchedAlerts('10.0.0.0/8', [' 10.1.2.3 ', ' 10.0.0.0/8 '])).toBe(2);
});
