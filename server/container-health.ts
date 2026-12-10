import fs from 'node:fs';

/**
 * Names the file in which the server records the port it listens on, so the
 * container health check reaches the server whatever port the configuration
 * sets. The Docker image sets it; without it nothing is written.
 */
export const HEALTHCHECK_PORT_FILE_ENV = 'HEALTHCHECK_PORT_FILE';
export const DEFAULT_HEALTHCHECK_PORT = 3000;
/** Stays below the image's five-second HEALTHCHECK timeout. */
const HEALTHCHECK_TIMEOUT_MS = 4_000;

type Env = Record<string, string | undefined>;

export function parsePort(value: string | undefined): number | null {
  const text = value?.trim();
  if (!text || !/^\d+$/.test(text)) return null;
  const port = Number(text);
  return port >= 1 && port <= 65_535 ? port : null;
}

/**
 * Records the bound port. The file is written next to its final path and then
 * renamed, so the health check never reads a partly written file. A failure
 * (for example a read-only /tmp) only logs a warning: the health check then
 * falls back to the port from the environment.
 */
export function writeHealthPortFile(port: number, filePath: string | undefined): void {
  if (!filePath) return;
  const tempPath = `${filePath}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tempPath, `${port}\n`);
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Nothing more to clean up.
    }
    const reason = error instanceof Error ? error.message : String(error);
    console.warn(`Could not write the health-check port file ${filePath}: ${reason}. The container health check falls back to port ${resolveFallbackPort(process.env)}.`);
  }
}

function resolveFallbackPort(env: Env): number {
  return parsePort(env.CONFIG_SERVER_PORT) ?? parsePort(env.PORT) ?? DEFAULT_HEALTHCHECK_PORT;
}

/** The port the server recorded, else the port from the environment, else 3000. */
export function resolveHealthCheckPort(env: Env, readFile: (filePath: string) => string = (filePath) => fs.readFileSync(filePath, 'utf8')): number {
  const filePath = env[HEALTHCHECK_PORT_FILE_ENV];
  if (filePath) {
    try {
      const port = parsePort(readFile(filePath));
      if (port) return port;
    } catch {
      // Not written yet, or not writable: use the fallback.
    }
  }
  return resolveFallbackPort(env);
}

/** True when the liveness endpoint answers with a 2xx status. */
export async function checkHealth(env: Env, fetchImpl: typeof fetch = fetch): Promise<boolean> {
  const port = resolveHealthCheckPort(env);
  try {
    const response = await fetchImpl(`http://localhost:${port}/api/health`, {
      signal: AbortSignal.timeout(HEALTHCHECK_TIMEOUT_MS),
    });
    return response.ok;
  } catch {
    return false;
  }
}
