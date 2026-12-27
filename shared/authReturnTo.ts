// Router-relative destinations; the server adds the deployment base path once.
const RETURN_PATHS = new Set(['/', '/alerts', '/decisions', '/ip-inspector', '/statistics', '/allowlists', '/metrics', '/notifications', '/settings']);

export function readAuthReturnTo(value: string | null | undefined): string | null {
  if (!value || value.length > 2048 || !value.startsWith('/') || value.startsWith('//') || /[\\\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, 'https://app.invalid');
    // Match the supplied pathname too: normalization must not turn traversal into a valid route.
    const pathname = value.split(/[?#]/, 1)[0];
    const routePath = pathname.replace(/\/+$/, '').toLowerCase() || '/';
    if (url.origin !== 'https://app.invalid' || url.pathname !== pathname || !RETURN_PATHS.has(routePath)) return null;
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return null;
  }
}
