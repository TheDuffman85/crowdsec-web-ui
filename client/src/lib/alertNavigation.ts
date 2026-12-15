import type { AlertSession, SlimAlert } from '../types';

export function alertKey(alert: Pick<SlimAlert, 'id' | 'instance_id'>): string {
    return `${alert.instance_id || 'default'}\u0000${String(alert.id)}`;
}

export type AlertNavigationSlot =
    | { type: 'alert'; alert: SlimAlert }
    | { type: 'more'; sessionKey: string | null };

export interface AlertNavigationInput {
    groupedView: boolean;
    alerts: SlimAlert[];
    sessions: AlertSession[];
    expandedSessions: ReadonlyMap<string, { alerts: SlimAlert[]; total: number }>;
    hasMoreAlerts: boolean;
}

export interface AlertNeighbors {
    previous: SlimAlert | null;
    next: AlertNavigationSlot | null;
}

export function buildAlertNavigationSlots({
    groupedView,
    alerts,
    sessions,
    expandedSessions,
    hasMoreAlerts,
}: AlertNavigationInput): AlertNavigationSlot[] {
    const slots: AlertNavigationSlot[] = [];
    if (groupedView) {
        for (const session of sessions) {
            const expanded = expandedSessions.get(session.key);
            if (expanded && expanded.alerts.length > 0) {
                slots.push(...expanded.alerts.map((alert) => ({ type: 'alert' as const, alert })));
                if (expanded.alerts.length < expanded.total) slots.push({ type: 'more', sessionKey: session.key });
            } else {
                slots.push({ type: 'alert', alert: session.latest });
            }
        }
    } else {
        slots.push(...alerts.map((alert) => ({ type: 'alert' as const, alert })));
    }
    if (hasMoreAlerts) slots.push({ type: 'more', sessionKey: null });
    return slots;
}

export function findAlertNeighbors(slots: AlertNavigationSlot[], key: string): AlertNeighbors | null {
    const index = slots.findIndex((slot) => slot.type === 'alert' && alertKey(slot.alert) === key);
    if (index === -1) return null;

    let previous: SlimAlert | null = null;
    for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
        const slot = slots[cursor];
        if (slot.type === 'alert') {
            previous = slot.alert;
            break;
        }
    }
    return { previous, next: slots[index + 1] ?? null };
}
