import type { DashboardAuth } from '../app-auth';
import type { TelegramLinkRow } from '../database';

const REQUEST_TIMEOUT_MS = 60_000;

/** Everything the bot may do. Any other path is refused before it reaches a route. */
const ALLOWED_REQUESTS: ReadonlyArray<[method: string, path: RegExp]> = [
  ['GET', /^\/api\/(?:decisions|alerts)$/],
  ['POST', /^\/api\/decisions$/],
  ['DELETE', /^\/api\/instances\/[^/]+\/(?:decisions|alerts)\/\d+$/],
];

export interface GatewayResponse {
  /** HTTP status, or 0 when the request did not finish in time and its outcome is unknown. */
  status: number;
  body: any;
}

export type TelegramGateway = (
  link: Pick<TelegramLinkRow, 'user_id' | 'auth_kind'>,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options?: { query?: Record<string, string>; body?: unknown },
) => Promise<GatewayResponse>;

/**
 * Runs a bot action through the web UI's own API as the linked user, inside this process. Roles,
 * instance access, read-only mode, allowlists and the audit log therefore apply as in the browser.
 */
export function createTelegramGateway(options: {
  basePath: string;
  auth: Pick<DashboardAuth, 'createTelegramRequestEnv'>;
  handle: (request: Request, env: object) => Response | Promise<Response>;
  timeoutMs?: number;
}): TelegramGateway {
  return async (link, method, path, { query, body } = {}) => {
    if (!ALLOWED_REQUESTS.some(([allowedMethod, pattern]) => allowedMethod === method && pattern.test(path))) {
      throw new Error('This request is not available to the Telegram bot');
    }
    const url = `http://localhost${options.basePath}${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
    const request = new Request(url, {
      method,
      ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<GatewayResponse>((resolve) => {
      timer = setTimeout(() => resolve({ status: 0, body: null }), options.timeoutMs ?? REQUEST_TIMEOUT_MS);
      timer.unref?.();
    });
    const run = async (): Promise<GatewayResponse> => {
      const response = await options.handle(request, options.auth.createTelegramRequestEnv(link.user_id, link.auth_kind));
      return { status: response.status, body: await response.json().catch(() => null) };
    };
    try {
      return await Promise.race([run(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}
