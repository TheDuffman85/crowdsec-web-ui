import type { RuntimeConfig } from '../config';

/** When an instance is refreshed next. */
export interface RefreshSchedule {
  /** The interval while the UI is in use; 0 refreshes on demand only. */
  activeMs: number;
  idleMs: number;
  isIdle: boolean;
  /** Whether idle mode makes the wait longer than the active interval. */
  isExtended: boolean;
  delayMs: number;
}

interface ScheduledRefresh {
  /** Null while the refresh runs. */
  timer: ReturnType<typeof setTimeout> | null;
  dueAt: number | null;
  /** Whether the instance waits, or refreshes, in idle mode. */
  wakesOnActivity: boolean;
}

export interface RefreshSchedulerOptions {
  config: Pick<RuntimeConfig, 'instances' | 'idleRefreshIntervalMs' | 'idleThresholdMs'>;
  /** The interval chosen in the UI, or the configured one. */
  getGlobalIntervalMs: () => number;
  getLastRequestTime: () => number;
  /** Refreshes one instance. Must not reject. */
  refresh: (instanceId: string, isIdle: boolean) => Promise<void>;
}

export type RefreshScheduler = ReturnType<typeof createRefreshScheduler>;

/** Refreshes every instance on its own schedule. No instance is special, the first one included. */
export function createRefreshScheduler({ config, getGlobalIntervalMs, getLastRequestTime, refresh }: RefreshSchedulerOptions) {
  const scheduled = new Map<string, ScheduledRefresh>();
  let isRunning = false;

  /** An instance's own settings win over the global ones, including the interval chosen in the UI. */
  function getSchedule(instanceId: string): RefreshSchedule {
    const sync = config.instances.find((instance) => instance.id === instanceId)?.sync ?? {};
    const activeMs = sync.refreshIntervalMs ?? getGlobalIntervalMs();
    const idleMs = sync.idleRefreshIntervalMs ?? config.idleRefreshIntervalMs;
    const isIdle = Date.now() - getLastRequestTime() > (sync.idleThresholdMs ?? config.idleThresholdMs);
    const isExtended = isIdle && activeMs > 0 && idleMs > activeMs;
    return { activeMs, idleMs, isIdle, isExtended, delayMs: isExtended ? idleMs : activeMs };
  }

  function clear(instanceId: string): void {
    const timer = scheduled.get(instanceId)?.timer;
    if (timer) clearTimeout(timer);
    scheduled.delete(instanceId);
  }

  function schedule(instanceId: string): RefreshSchedule {
    clear(instanceId);
    const next = getSchedule(instanceId);
    if (!isRunning || next.activeMs <= 0) return next;
    const timer = setTimeout(() => void run(instanceId), next.delayMs);
    timer.unref();
    scheduled.set(instanceId, { timer, dueAt: Date.now() + next.delayMs, wakesOnActivity: next.isExtended });
    return next;
  }

  async function run(instanceId: string): Promise<void> {
    clear(instanceId);
    const { isIdle } = getSchedule(instanceId);
    const running: ScheduledRefresh = { timer: null, dueAt: null, wakesOnActivity: isIdle };
    scheduled.set(instanceId, running);
    try {
      await refresh(instanceId, isIdle);
    } finally {
      // An interval change meanwhile has scheduled the next refresh already.
      if (scheduled.get(instanceId) === running) schedule(instanceId);
    }
  }

  return {
    getSchedule,
    isRunning: () => isRunning,

    start(): void {
      isRunning = true;
      for (const { id } of config.instances) schedule(id);
    },

    stop(): void {
      isRunning = false;
      for (const id of [...scheduled.keys()]) clear(id);
    },

    /** Applies a changed global interval to the instances that use it, and leaves the others' waits alone. */
    applyGlobalInterval(): void {
      for (const { id, sync } of config.instances) {
        if (sync.refreshIntervalMs === undefined) schedule(id);
      }
    },

    /**
     * Refreshes the instances whose wait was extended by idle mode, once a request ended it. The
     * active interval stays as configured. Returns whether any instance was in idle mode.
     */
    wake(): boolean {
      let hasWoken = false;
      for (const [instanceId, entry] of [...scheduled]) {
        if (!entry.wakesOnActivity || getSchedule(instanceId).isIdle) continue;
        hasWoken = true;
        entry.wakesOnActivity = false;
        if (entry.timer) void run(instanceId);
      }
      return hasWoken;
    },

    /** The next scheduled refresh of these instances. */
    getNextRefreshAt(instanceIds: string[]): string | null {
      const due = instanceIds.flatMap((id) => scheduled.get(id)?.dueAt ?? []);
      return due.length > 0 ? new Date(Math.min(...due)).toISOString() : null;
    },
  };
}
