import { describe, expect, test } from 'vitest';
import { createAlert, createDecision, createService, insertAlert, insertDecision } from './harness';

const at = (time: string) => new Date(`2026-03-28T${time}:00.000Z`);

function notifiedAlertIds(service: ReturnType<typeof createService>['service']): string[] {
  return service.listNotifications().data.map((item) => String(item.metadata.alert_id)).sort();
}

describe('notification rules evaluated less often than their window', () => {
  test('report every alert created since the previous evaluation exactly once', async () => {
    const { database, service } = createService();
    await service.createRule({
      name: 'New alerts', type: 'new-alert-decision', enabled: true, severity: 'info', channel_ids: [],
      config: { window_minutes: 5, event_type: 'alert' },
    });
    await service.evaluateRules(at('12:00'));

    insertAlert(database, createAlert(1, '2026-03-28T12:01:00.000Z'));
    insertAlert(database, createAlert(2, '2026-03-28T12:04:00.000Z'));
    insertAlert(database, createAlert(3, '2026-03-28T12:09:00.000Z'));
    await service.evaluateRules(at('12:10'));
    expect(notifiedAlertIds(service)).toEqual(['1', '2', '3']);

    await service.evaluateRules(at('12:11'));
    await service.evaluateRules(at('12:21'));
    expect(notifiedAlertIds(service)).toEqual(['1', '2', '3']);
    database.close();
  });

  test('report an alert that reached the cache only after the evaluation following its creation', async () => {
    const { database, service } = createService();
    await service.createRule({
      name: 'New alerts', type: 'new-alert-decision', enabled: true, severity: 'info', channel_ids: [],
      config: { window_minutes: 5, event_type: 'alert' },
    });
    await service.evaluateRules(at('12:10'));

    insertAlert(database, createAlert(1, '2026-03-28T12:09:00.000Z'));
    await service.evaluateRules(at('12:20'));
    expect(notifiedAlertIds(service)).toEqual(['1']);
    database.close();
  });

  test('report bans that are still active', async () => {
    const { database, service } = createService();
    await service.createRule({
      name: 'Bans', type: 'ip-ban', enabled: true, severity: 'info', channel_ids: [],
      config: { window_minutes: 5 },
    });
    await service.evaluateRules(at('12:00'));

    insertDecision(database, createDecision('1', '2026-03-28T12:01:00.000Z', { value: '10.0.0.1' }));
    insertDecision(database, createDecision('2', '2026-03-28T12:02:00.000Z', { value: '10.0.0.2', stop_at: '2026-03-28T12:05:00.000Z' }));
    await service.evaluateRules(at('12:10'));
    expect(service.listNotifications().data.map((item) => item.metadata.value)).toEqual(['10.0.0.1']);
    database.close();
  });

  test('report an IP that is banned again after its previous ban left the window', async () => {
    const { database, service } = createService();
    await service.createRule({
      name: 'Bans', type: 'ip-ban', enabled: true, severity: 'info', channel_ids: [],
      config: { window_minutes: 5 },
    });
    const ban = (id: string, time: string) => insertDecision(database, createDecision(id, `2026-03-28T${time}:00.000Z`, {
      value: '10.0.0.1', stop_at: '2026-03-28T20:00:00.000Z',
    }));
    const notified = () => service.listNotifications().data.map((item) => item.metadata.decision_id).sort();
    await service.evaluateRules(at('12:00'));

    ban('first', '12:06');
    await service.evaluateRules(at('12:10'));
    await service.evaluateRules(at('12:20'));
    expect(notified()).toEqual(['first']);

    ban('second', '12:22');
    await service.evaluateRules(at('12:30'));
    await service.evaluateRules(at('12:40'));
    expect(notified()).toEqual(['first', 'second']);

    // Both bans fall between two evaluations here: the one that was reported and the next one.
    ban('third', '12:48');
    await service.evaluateRules(at('12:50'));
    ban('fourth', '12:54');
    await service.evaluateRules(at('13:00'));
    await service.evaluateRules(at('13:10'));
    expect(notified()).toEqual(['first', 'fourth', 'second', 'third']);
    database.close();
  });

  test('do not repeat a ban that a resync keeps replacing within the window', async () => {
    const { database, service } = createService();
    await service.createRule({
      name: 'Bans', type: 'ip-ban', enabled: true, severity: 'info', channel_ids: [],
      config: { window_minutes: 15 },
    });
    for (const [index, time] of ['12:00', '12:10', '12:20', '12:30', '12:40'].entries()) {
      if (index > 0) database.deleteDecision(`ban-${index - 1}`);
      insertDecision(database, createDecision(`ban-${index}`, `2026-03-28T${time}:00.000Z`, {
        value: '10.0.0.1', stop_at: '2026-03-28T20:00:00.000Z',
      }));
      await service.evaluateRules(new Date(at(time).getTime() + 60_000));
    }
    expect(service.listNotifications().data.map((item) => item.metadata.decision_id)).toEqual(['ban-0']);
    database.close();
  });

  test('do not report what happened while the rule was disabled', async () => {
    const { database, service } = createService();
    const input = {
      name: 'New alerts', type: 'new-alert-decision' as const, enabled: true, severity: 'info' as const, channel_ids: [],
      config: { window_minutes: 5, event_type: 'alert' as const },
    };
    const rule = await service.createRule(input);
    await service.evaluateRules(at('12:00'));
    await service.updateRule(rule.id, { ...input, enabled: false });

    insertAlert(database, createAlert(1, '2026-03-28T12:20:00.000Z'));
    insertAlert(database, createAlert(2, '2026-03-28T12:58:00.000Z'));
    await service.updateRule(rule.id, input);
    await service.evaluateRules(at('13:00'));
    expect(notifiedAlertIds(service)).toEqual(['2']);
    database.close();
  });

  test('do not report what happened after the rule was disabled during an evaluation', async () => {
    let finishDelivery!: () => void;
    let deliveryStarted!: () => void;
    const delivery = new Promise<void>((resolve) => { finishDelivery = resolve; });
    const started = new Promise<void>((resolve) => { deliveryStarted = resolve; });
    const { database, service } = createService({
      fetchImpl: async () => {
        deliveryStarted();
        await delivery;
        return Response.json({ id: 'message' });
      },
    });
    const channel = await service.createChannel({ name: 'ntfy', type: 'ntfy', enabled: true, config: { topic: 'test' } });
    const input = {
      name: 'New alerts', type: 'new-alert-decision' as const, enabled: true, severity: 'info' as const, channel_ids: [channel.id],
      config: { window_minutes: 5, event_type: 'alert' as const },
    };
    const rule = await service.createRule(input);
    insertAlert(database, createAlert(1, '2026-03-28T11:59:00.000Z'));
    const evaluation = service.evaluateRules(at('12:00'));
    await started;
    await service.updateRule(rule.id, { ...input, enabled: false });
    finishDelivery();
    await evaluation;
    await service.evaluateRules(at('12:10'));

    insertAlert(database, createAlert(2, '2026-03-28T12:20:00.000Z'));
    await service.updateRule(rule.id, { ...input, name: 'Renamed' });
    await service.evaluateRules(at('13:00'));
    expect(notifiedAlertIds(service)).toEqual(['1']);
    database.close();
  });
});

describe('notification rules evaluated between the syncs of an instance', () => {
  const minute = (value: number) => new Date(Date.parse('2026-03-28T12:00:00.000Z') + value * 60_000);

  async function setUp() {
    const syncedAt = new Map<string, string | null>([['slow', null], ['fast', null]]);
    const { database, service } = createService({
      instanceAware: true, instances: [{ id: 'slow', name: 'Slow' }, { id: 'fast', name: 'Fast' }], getInstancesSyncedAt: () => syncedAt,
    });
    await service.createRule({
      name: 'New alerts', type: 'new-alert-decision', enabled: true, severity: 'info', channel_ids: [],
      config: { window_minutes: 5, event_type: 'alert' },
    });
    const evaluateAt = async (value: number, synced: string[]) => {
      for (const id of synced) syncedAt.set(id, minute(value).toISOString());
      await service.evaluateRules(minute(value));
    };
    return { database, service, syncedAt, evaluateAt };
  }

  test('report an alert that a slower instance delivers long after it was created', async () => {
    const { database, service, evaluateAt } = await setUp();
    for (let value = 0; value < 60; value += 1) await evaluateAt(value, value === 0 ? ['slow', 'fast'] : ['fast']);
    insertAlert(database, createAlert(1, minute(10).toISOString(), { instance_id: 'slow' }));
    await evaluateAt(60, ['slow', 'fast']);
    expect(notifiedAlertIds(service)).toEqual(['1']);

    for (let value = 61; value < 130; value += 1) await evaluateAt(value, value === 120 ? ['slow', 'fast'] : ['fast']);
    expect(notifiedAlertIds(service)).toEqual(['1']);
    database.close();
  });

  test('do not look further back for the instances that are up to date', async () => {
    const { database, service, evaluateAt } = await setUp();
    for (let value = 0; value < 30; value += 1) await evaluateAt(value, value === 0 ? ['slow', 'fast'] : ['fast']);
    insertAlert(database, createAlert(1, minute(10).toISOString(), { instance_id: 'fast' }));
    insertAlert(database, createAlert(2, minute(28).toISOString(), { instance_id: 'fast' }));
    await evaluateAt(30, ['fast']);
    expect(notifiedAlertIds(service)).toEqual(['2']);
    database.close();
  });

  test('do not report an alert again after the last sync of its instance was forgotten', async () => {
    const { database, service, syncedAt, evaluateAt } = await setUp();
    await evaluateAt(0, ['slow', 'fast']);
    insertAlert(database, createAlert(1, minute(1).toISOString(), { instance_id: 'slow' }));
    for (const value of [2, 10, 20]) await evaluateAt(value, ['slow', 'fast']);
    // Clearing the cache does this.
    syncedAt.set('slow', null);
    await evaluateAt(21, ['fast']);
    await evaluateAt(22, ['slow', 'fast']);
    expect(notifiedAlertIds(service)).toEqual(['1']);
    database.close();
  });
});
