import type { Hono } from 'hono';
import type {
  HealthResponse,
  LapiHealthInstance,
  LapiHealthResponse,
  LapiHealthStatus,
  LapiHealthSync,
  LapiStatus,
} from '../../shared/contracts';

interface HealthInstance {
  id: string;
  name: string;
}

interface HealthLapiClient {
  getStatus(): LapiStatus;
}

export interface HealthRoutesOptions {
  app: Hono;
  basePath: string;
  instances: HealthInstance[];
  lapiClients: Map<string, HealthLapiClient>;
  /** Sync state of every instance, keyed by instance ID. */
  syncHealth: () => Map<string, LapiHealthSync>;
}

/** Paths that serve health checks; they must not count as user activity. */
export function healthPaths(basePath: string): string[] {
  const paths = ['/api/health', '/api/health/lapi'];
  return basePath ? [...paths, ...paths.map((path) => `${basePath}${path}`)] : paths;
}

function aggregate(connections: boolean[]): LapiHealthStatus {
  const connected = connections.filter(Boolean).length;
  if (connected === connections.length) return 'healthy';
  return connected > 0 ? 'partial' : 'offline';
}

/** Aggregate LAPI connectivity of the given instances. */
export function lapiConnectionStatus(
  instances: HealthInstance[],
  lapiClients: Map<string, HealthLapiClient>,
): LapiHealthStatus {
  return aggregate(instances.map((instance) => lapiClients.get(instance.id)?.getStatus().isConnected ?? false));
}

/**
 * Builds the LAPI connection summary from the status each client already
 * tracks (login, heartbeat and sync results), so a health request never
 * contacts LAPI itself. Sync state is reported beside it but does not change
 * `status` or `connected`, which only describe connectivity. Error messages
 * are left out because the endpoints are public and those messages can reveal
 * internal hosts and ports.
 */
export function buildLapiHealth(
  instances: HealthInstance[],
  lapiClients: Map<string, HealthLapiClient>,
  syncHealth: Map<string, LapiHealthSync>,
): LapiHealthResponse {
  const entries = instances.map((instance): LapiHealthInstance => {
    const status = lapiClients.get(instance.id)?.getStatus();
    const sync = syncHealth.get(instance.id);
    return {
      id: instance.id,
      name: instance.name,
      connected: status?.isConnected ?? false,
      last_check: status?.lastCheck ?? null,
      offline_since: status?.offline_since ?? null,
      sync_state: sync?.sync_state ?? 'idle',
      synced_through: sync?.synced_through ?? null,
    };
  });
  const status = aggregate(entries.map((entry) => entry.connected));
  return { status, connected: status === 'healthy', instances: entries };
}

export function registerHealthRoutes(options: HealthRoutesOptions): void {
  const { app, basePath, instances, lapiClients, syncHealth } = options;

  // Liveness: always 200 while the process serves requests, so container
  // health checks do not restart the Web UI when CrowdSec restarts.
  const liveness = (context: any) => {
    const status = lapiConnectionStatus(instances, lapiClients);
    const connected = status === 'healthy';
    context.header('Cache-Control', 'no-store');
    return context.json({ status: 'ok', lapi: { status, connected } } satisfies HealthResponse);
  };

  // Readiness: 503 unless every requested LAPI instance is connected.
  const readiness = (context: any) => {
    context.header('Cache-Control', 'no-store');
    const instanceId = context.req.query('instance');
    const scoped = instanceId ? instances.filter((instance) => instance.id === instanceId) : instances;
    if (instanceId && scoped.length === 0) {
      return context.json({ error: 'Unknown instance' }, 404);
    }
    const health = buildLapiHealth(scoped, lapiClients, syncHealth());
    return context.json(health, health.connected ? 200 : 503);
  };

  for (const prefix of basePath ? ['', basePath] : ['']) {
    app.get(`${prefix}/api/health`, liveness);
    app.get(`${prefix}/api/health/lapi`, readiness);
  }
}
