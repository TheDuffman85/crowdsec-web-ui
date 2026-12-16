import { matchPath, type Location } from 'react-router-dom';

export interface AlertDetailsLocationState {
    alertListInstance: string | null;
}

export function isAlertsPathname(pathname: string): boolean {
    return matchPath('/alerts', pathname) !== null;
}

// A row-opened modal identifies its alert in the URL while retaining the list's
// original scope in history state. A link opened in another tab has no such state.
export function getListInstance(location: Pick<Location, 'pathname' | 'search' | 'state'>): string | null {
    const params = new URLSearchParams(location.search);
    const state: unknown = location.state;
    if (isAlertsPathname(location.pathname) && params.has('id') && typeof state === 'object' && state !== null
        && 'alertListInstance' in state && (typeof state.alertListInstance === 'string' || state.alertListInstance === null)) {
        return state.alertListInstance;
    }
    return params.get('instance');
}
