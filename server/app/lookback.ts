import { parseLookbackToMs, type RuntimeConfig } from '../config';

type LookbackConfig = Pick<RuntimeConfig, 'instances' | 'lookbackMs' | 'lookbackPeriod'>;

export interface Lookback {
  /** As configured, such as `168h`. */
  period: string;
  ms: number;
}

/** How far back the history of an instance goes: its own setting, or the global one. */
export function getInstanceLookback(config: LookbackConfig, instanceId: string): Lookback {
  const own = config.instances.find((instance) => instance.id === instanceId)?.sync?.lookbackPeriod;
  return own ? { period: own, ms: parseLookbackToMs(own) } : { period: config.lookbackPeriod, ms: config.lookbackMs };
}

/** How far back the combined history of some instances goes. */
export function getLongestLookback(config: LookbackConfig, instanceIds: string[]): Lookback {
  return instanceIds
    .map((id) => getInstanceLookback(config, id))
    .reduce<Lookback | null>((longest, lookback) => (longest && longest.ms >= lookback.ms ? longest : lookback), null)
    ?? { period: config.lookbackPeriod, ms: config.lookbackMs };
}

export interface LookbackCutoffs {
  /** Nothing older belongs to the history of any of the instances. */
  oldest: number;
  /** Everything newer belongs to the history of all of them. */
  newest: number;
  /** Where the history of one instance starts. */
  of: (instanceId: unknown) => number;
  /** Whether the instances have different lookbacks. */
  isMixed: boolean;
}

export function getLookbackCutoffs(config: LookbackConfig, instanceIds: string[], now: number): LookbackCutoffs {
  const cutoffs = new Map(instanceIds.map((id) => [id, now - getInstanceLookback(config, id).ms]));
  const oldest = now - getLongestLookback(config, instanceIds).ms;
  const newest = Math.max(oldest, ...cutoffs.values());
  const isMixed = newest !== oldest;
  return { oldest, newest, isMixed, of: isMixed ? (id) => cutoffs.get(String(id)) ?? oldest : () => oldest };
}

/**
 * SQL that keeps the rows within the lookback of their instance. The first comparison can use an
 * index; the others only exist when an instance has a shorter lookback than another one.
 */
export function createLookbackCondition(
  config: LookbackConfig,
  instanceIds: string[],
  now: number,
): { sql: string; params: string[] } {
  const { oldest, of } = getLookbackCutoffs(config, instanceIds, now);
  const shorter = new Map<number, string[]>();
  for (const id of instanceIds) {
    const cutoff = of(id);
    if (cutoff !== oldest) shorter.set(cutoff, [...(shorter.get(cutoff) ?? []), id]);
  }
  return {
    sql: ['created_at >= ?', ...[...shorter.values()].map((ids) => (
      `(instance_id NOT IN (${ids.map(() => '?').join(', ')}) OR created_at >= ?)`
    ))].join(' AND '),
    params: [
      new Date(oldest).toISOString(),
      ...[...shorter].flatMap(([cutoff, ids]) => [...ids, new Date(cutoff).toISOString()]),
    ],
  };
}
