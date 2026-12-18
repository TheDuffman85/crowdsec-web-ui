import { describe, expect, test } from 'vitest';
import type { AlertSession, SlimAlert } from '../../types';
import { alertKey, buildAlertNavigationSlots, findAlertNeighbors, type AlertNavigationSlot } from '../alertNavigation';

function alert(id: number, instance_id?: string): SlimAlert {
  return {
    id,
    instance_id,
    created_at: '2026-11-01T13:41:53.000Z',
    scenario: 'crowdsecurity/ssh-bf',
    source: { ip: `10.0.0.${id % 255}` },
    target: 'ssh',
    meta_search: '',
    decisions: [],
  };
}

function session(key: string, latest: SlimAlert, alert_count = 2): AlertSession {
  return {
    key,
    alert_count,
    first_seen: latest.created_at,
    last_seen: latest.created_at,
    scenario_groups: [],
    scenario_count: 1,
    targets: [],
    target_count: 0,
    decision_summary_partial: false,
    decision_alert_ids: [],
    latest,
  };
}

const ids = (slots: AlertNavigationSlot[]) => slots.map((slot) => (slot.type === 'alert' ? slot.alert.id : slot));

describe('buildAlertNavigationSlots', () => {
  test('lists alerts in order and adds the next page when more exist', () => {
    const slots = buildAlertNavigationSlots({
      groupedView: false,
      alerts: [alert(1), alert(2)],
      sessions: [],
      expandedSessions: new Map(),
      hasMoreAlerts: true,
    });

    expect(ids(slots)).toEqual([1, 2, { type: 'more', sessionKey: null }]);
  });

  test('uses the latest alert of collapsed and single-alert sessions', () => {
    const slots = buildAlertNavigationSlots({
      groupedView: true,
      alerts: [alert(1)],
      sessions: [session('a', alert(900), 38), session('b', alert(800), 1)],
      expandedSessions: new Map(),
      hasMoreAlerts: false,
    });

    expect(ids(slots)).toEqual([900, 800]);
  });

  test('walks the loaded alerts of an expanded session and asks for more', () => {
    const slots = buildAlertNavigationSlots({
      groupedView: true,
      alerts: [],
      sessions: [session('a', alert(900), 38), session('b', alert(800), 1)],
      expandedSessions: new Map([['a', { alerts: [alert(3), alert(2)], total: 3 }]]),
      hasMoreAlerts: false,
    });

    expect(ids(slots)).toEqual([3, 2, { type: 'more', sessionKey: 'a' }, 800]);
  });

  test('lists an alert loaded twice only once', () => {
    const slots = buildAlertNavigationSlots({
      groupedView: false,
      alerts: [alert(1), alert(2), alert(2), alert(3)],
      sessions: [],
      expandedSessions: new Map(),
      hasMoreAlerts: false,
    });

    expect(ids(slots)).toEqual([1, 2, 3]);
    expect(findAlertNeighbors(slots, alertKey(alert(2)))?.next).toEqual({ type: 'alert', alert: alert(3) });
  });

  test('treats an expanded session without loaded alerts as collapsed', () => {
    const slots = buildAlertNavigationSlots({
      groupedView: true,
      alerts: [],
      sessions: [session('a', alert(900), 38), session('b', alert(800), 1)],
      expandedSessions: new Map([['a', { alerts: [], total: 38 }]]),
      hasMoreAlerts: false,
    });

    expect(ids(slots)).toEqual([900, 800]);
  });
});

describe('findAlertNeighbors', () => {
  const more = (sessionKey: string | null): AlertNavigationSlot => ({ type: 'more', sessionKey });
  const slot = (value: SlimAlert): AlertNavigationSlot => ({ type: 'alert', alert: value });

  test('skips load slots when going back', () => {
    const neighbors = findAlertNeighbors([slot(alert(1)), more('a'), slot(alert(2))], alertKey(alert(2)));

    expect(neighbors?.previous?.id).toBe(1);
  });

  test('returns the next slot as is', () => {
    const slots = [slot(alert(1)), slot(alert(2)), more(null)];

    expect(findAlertNeighbors(slots, alertKey(alert(2)))?.next).toEqual({ type: 'more', sessionKey: null });
    expect(findAlertNeighbors(slots, alertKey(alert(1)))?.next).toEqual(slot(alert(2)));
  });

  test('has no previous on the first alert and no next on the last', () => {
    const slots = [slot(alert(1)), slot(alert(2))];

    expect(findAlertNeighbors(slots, alertKey(alert(1)))?.previous).toBeNull();
    expect(findAlertNeighbors(slots, alertKey(alert(2)))?.next).toBeNull();
  });

  test('returns null when the alert is not in the order', () => {
    expect(findAlertNeighbors([slot(alert(1))], alertKey(alert(99)))).toBeNull();
  });

  test('tells alerts of different instances apart', () => {
    const slots = [slot(alert(7, 'a')), slot(alert(7, 'b')), slot(alert(8, 'a'))];

    const neighbors = findAlertNeighbors(slots, alertKey(alert(7, 'b')));

    expect(neighbors?.previous?.instance_id).toBe('a');
    expect(neighbors?.next).toEqual(slot(alert(8, 'a')));
  });
});
