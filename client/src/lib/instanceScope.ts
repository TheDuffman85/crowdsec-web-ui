const INSTANCE_SCOPE_STORAGE_KEY = 'crowdsec-web-ui:instance-scope';

export function saveInstanceScope(scope: string): void {
  window.localStorage.setItem(INSTANCE_SCOPE_STORAGE_KEY, scope);
}

/** The scope for a URL that names no instance: the last selection while it still exists, otherwise all. */
export function readInstanceScope(instanceIds: string[]): string {
  if (instanceIds.length <= 1) return 'all';
  const stored = window.localStorage.getItem(INSTANCE_SCOPE_STORAGE_KEY);
  return stored && instanceIds.includes(stored) ? stored : 'all';
}
