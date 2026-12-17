/**
 * Response header with the current role of the browser session. A role can change while the
 * session stays valid, so the client compares it with the role it last loaded.
 */
export const SESSION_ROLE_HEADER = 'X-Session-Role';
