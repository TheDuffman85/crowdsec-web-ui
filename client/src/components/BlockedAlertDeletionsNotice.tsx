import { useState } from 'react';
import { AlertTriangle, X } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useRefresh } from '../contexts/useRefresh';
import { getBasePath } from '../lib/basePath';
import { useI18n } from '../lib/i18n';

const REPO_URL = import.meta.env.VITE_REPO_URL || 'https://github.com/TheDuffman85/crowdsec-web-ui';

/** Per instance ID, the newest deletion request that was known when the notice was dismissed. */
type Dismissals = ReadonlyMap<string, string>;

/** Deployments below different base paths share the browser storage and can use the same instance IDs. */
function getStorageKey(): string {
    return `crowdsec-web-ui:blocked-alert-deletions-dismissed${getBasePath()}`;
}

function loadDismissals(): Dismissals {
    try {
        const value: unknown = JSON.parse(window.localStorage.getItem(getStorageKey()) ?? 'null');
        const entries = value && typeof value === 'object' ? Object.entries(value) : [];
        return new Map(entries.filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
    } catch {
        return new Map();
    }
}

/** Keeps the newest time per instance. The times are ISO strings in UTC, which sort by time. */
function mergeDismissals(...sources: Iterable<readonly [string, string]>[]): Dismissals {
    const merged = new Map<string, string>();
    for (const source of sources) {
        for (const [instanceId, time] of source) {
            if (time > (merged.get(instanceId) ?? '')) merged.set(instanceId, time);
        }
    }
    return merged;
}

/**
 * Warns that alerts deleted here still exist in CrowdSec because the LAPI of a
 * selected instance refuses to delete them. The server only reports this to
 * users who can delete alerts. Dismissing it hides it in this browser until
 * another alert is deleted that LAPI refuses to delete.
 */
export function BlockedAlertDeletionsNotice() {
    const { blockedAlertDeletions = [] } = useRefresh();
    const [params] = useSearchParams();
    const { t } = useI18n();
    const [dismissed, setDismissed] = useState(loadDismissals);
    const selected = params.get('instance');
    const blocked = blockedAlertDeletions
        .filter(({ instanceId }) => !selected || selected === 'all' || instanceId === selected)
        .filter(({ instanceId, lastRequestedAt }) => lastRequestedAt > (dismissed.get(instanceId) ?? ''));
    if (blocked.length === 0) return null;

    const dismiss = () => {
        // Read again, because another tab may have dismissed something since this one loaded.
        const next = mergeDismissals(
            loadDismissals(),
            dismissed,
            blocked.map(({ instanceId, lastRequestedAt }) => [instanceId, lastRequestedAt] as const),
        );
        setDismissed(next);
        try {
            window.localStorage.setItem(getStorageKey(), JSON.stringify(Object.fromEntries(next)));
        } catch {
            // Without browser storage the notice stays hidden until the page is left.
        }
    };

    return (
        <div
            role="status"
            className="mb-4 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 lg:mb-5 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-100"
        >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 space-y-1 break-words">
                {blocked.map(({ instanceId, instanceName, queued, reason }) => (
                    <p key={instanceId}>
                        {t('components.blockedAlertDeletions.message', { instance: instanceName, reason, count: queued })}
                    </p>
                ))}
                <p>
                    {t('components.blockedAlertDeletions.hint')}{' '}
                    <a
                        href={`${REPO_URL}#trusted-ips-for-alert-deletion`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="font-medium underline"
                    >
                        {t('common.learnMore')}
                    </a>
                </p>
            </div>
            <button
                type="button"
                onClick={dismiss}
                aria-label={t('common.hide')}
                className="ms-auto shrink-0 cursor-pointer rounded p-0.5 hover:bg-amber-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current dark:hover:bg-amber-900/50"
            >
                <X className="size-4" aria-hidden="true" />
            </button>
        </div>
    );
}
