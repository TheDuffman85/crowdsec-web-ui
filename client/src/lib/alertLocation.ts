import { matchPath } from 'react-router-dom';

export function isAlertsPathname(pathname: string): boolean {
    return matchPath('/alerts', pathname) !== null;
}

// Alert IDs are only unique per instance. `instance` is the scope selected in the sidebar;
// `alert_instance` names the linked alert's own instance whenever the two differ.
export function getAlertInstance(params: URLSearchParams): string | null {
    const instance = params.get('alert_instance') || params.get('instance');
    return instance && instance !== 'all' ? instance : null;
}

export function setAlertInstance(params: URLSearchParams, alertInstance: string, selectedInstance?: string | null): void {
    // Without a selection, leave `instance` absent: adding it would change the list's scope and reload it.
    if (selectedInstance) params.set('instance', selectedInstance);
    else params.delete('instance');
    if (selectedInstance === alertInstance) params.delete('alert_instance');
    else params.set('alert_instance', alertInstance);
}
