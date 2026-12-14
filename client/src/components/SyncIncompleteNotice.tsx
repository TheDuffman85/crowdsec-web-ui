import { AlertTriangle } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import { useSyncStatus } from '../contexts/useSyncStatus';
import { useI18n } from '../lib/i18n';
import type { SyncStatus } from '../types';

const isIncomplete = (state: SyncStatus['state']) => state === 'partial' || state === 'failed';

/**
 * Warns that searches and counts may miss records because the last sync of the
 * selected instances ended partial or failed. Hidden while a sync runs: the sync
 * overlay or the next result replaces it.
 */
export function SyncIncompleteNotice() {
    const syncStatus = useSyncStatus();
    const [params] = useSearchParams();
    const { t } = useI18n();
    if (!syncStatus || syncStatus.isSyncing) return null;

    const instances = syncStatus.instances;
    let message: string;
    if (instances && instances.length > 1) {
        const selected = params.get('instance');
        const names = instances
            .filter((instance) => !selected || selected === 'all' || instance.instance_id === selected)
            .filter((instance) => !instance.isSyncing && isIncomplete(instance.state))
            .map((instance) => instance.instance_name);
        if (names.length === 0) return null;
        message = t('components.syncIncomplete.instances', { instances: names.join(', ') });
    } else {
        if (!isIncomplete(syncStatus.state)) return null;
        message = t('components.syncIncomplete.single');
    }

    return (
        <div
            role="status"
            className="mb-4 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 lg:mb-5 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-100"
        >
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <p>{message}</p>
        </div>
    );
}
