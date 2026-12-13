import type { RuntimeConfig } from '../config';
import type { SessionData } from '../app-auth';

type HonoContext = any;
type ConfiguredInstance = RuntimeConfig['instances'][number];

/** Filters that a request scopes to the instances its user may see. */
export interface InstanceScopedFilters {
  instanceId: string;
  /** Set only for users limited to some instances; unset means every configured instance. */
  scopeInstanceIds?: string[];
}

/**
 * Answers which configured CrowdSec instances a request may read or act on. Administrators and
 * installations without dashboard authentication see every instance; other accounts can be
 * limited to some. Routes that name an instance the user may not see answer as if it did not
 * exist, so the names and IDs of other instances stay private.
 */
export interface InstanceAccess {
  /** The instance IDs the request is limited to, or null when it may see every instance. */
  scope: (context: HonoContext) => string[] | null;
  /** The instances the request may see, in configuration order. */
  allowed: (context: HonoContext) => ConfiguredInstance[];
  canAccess: (context: HonoContext, instanceId: string) => boolean;
  /**
   * Resolves a requested instance scope: `all` or nothing gives every allowed instance, an ID
   * gives that instance. Returns null for an unknown instance and for one the user may not see.
   */
  resolve: (context: HonoContext, requested: string | undefined) => ConfiguredInstance[] | null;
  /** Adds the user's scope to list filters, or returns null when they name a hidden instance. */
  scopeFilters: <T extends InstanceScopedFilters>(context: HonoContext, filters: T) => T | null;
}

export function createInstanceAccess(
  config: Pick<RuntimeConfig, 'instances'>,
  getSession: (context: HonoContext) => SessionData | null,
): InstanceAccess {
  const sessionOf = (context: HonoContext): SessionData | null => {
    // ensureAuth stores the session it checked; the routes it guards reuse it.
    const stored = typeof context?.get === 'function' ? context.get('user') as SessionData | undefined : undefined;
    return stored ?? getSession(context);
  };

  const scope = (context: HonoContext): string[] | null => sessionOf(context)?.instanceScope ?? null;

  const allowed = (context: HonoContext): ConfiguredInstance[] => {
    const ids = scope(context);
    return ids ? config.instances.filter((instance) => ids.includes(instance.id)) : config.instances;
  };

  const canAccess = (context: HonoContext, instanceId: string): boolean => {
    if (!config.instances.some((instance) => instance.id === instanceId)) return false;
    const ids = scope(context);
    return !ids || ids.includes(instanceId);
  };

  const resolve = (context: HonoContext, requested: string | undefined): ConfiguredInstance[] | null => {
    if (!requested || requested === 'all') return allowed(context);
    const instance = config.instances.find((candidate) => candidate.id === requested);
    return instance && canAccess(context, instance.id) ? [instance] : null;
  };

  const scopeFilters = <T extends InstanceScopedFilters>(context: HonoContext, filters: T): T | null => {
    const ids = scope(context);
    // Unlimited users keep the existing handling of unknown instances, which finds no records.
    if (!ids) return filters;
    // A limited user gets the same answer for a hidden instance as for one that does not exist.
    if (filters.instanceId !== 'all' && !ids.includes(filters.instanceId)) return null;
    return { ...filters, scopeInstanceIds: ids };
  };

  return { scope, allowed, canAccess, resolve, scopeFilters };
}
