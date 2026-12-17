import { SESSION_ROLE_HEADER } from '../../../shared/session-role';

export const AUTH_SESSION_INVALIDATED_EVENT = 'crowdsec-auth-session-invalidated';
/** Announces the session's current role, as a response stated it, in `detail`. */
export const AUTH_SESSION_ROLE_EVENT = 'crowdsec-auth-session-role';

// Raised when the browser's session starts, ends or changes, so a response can be matched to the
// session its request was sent with.
let sessionGeneration = 0;

/** Marks requests sent so far as belonging to a previous session: their answers say nothing about this one. */
export function startSessionGeneration(): void {
  sessionGeneration += 1;
}

interface SessionFetchOptions {
  ignoredUnauthorizedErrors?: readonly string[];
}

export async function sessionFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: SessionFetchOptions,
): Promise<Response> {
  const requestGeneration = sessionGeneration;
  const response = await fetch(input, init);
  const role = response.headers.get(SESSION_ROLE_HEADER);
  if (role && requestGeneration === sessionGeneration) window.dispatchEvent(new CustomEvent<string>(AUTH_SESSION_ROLE_EVENT, { detail: role }));
  if (response.status === 401) {
    const payload = options?.ignoredUnauthorizedErrors
      ? await response.clone().json().catch(() => null) as { error?: string } | null
      : null;
    const isExpectedCredentialError = (
      payload?.error
      && options?.ignoredUnauthorizedErrors?.includes(payload.error)
    );
    if (!isExpectedCredentialError && requestGeneration === sessionGeneration) {
      window.dispatchEvent(new Event(AUTH_SESSION_INVALIDATED_EVENT));
    }
  }
  return response;
}
