import { useSearchParams } from 'react-router-dom';
import { useRefresh } from '../contexts/useRefresh';
import { useI18n } from '../lib/i18n';

export function LapiStatus() {
    const { lapiConnections } = useRefresh();
    const [params] = useSearchParams();
    const { t } = useI18n();
    const instance = params.get('instance');
    const connections = lapiConnections ?? {};
    const all = Object.values(connections);
    const selected = instance && instance !== 'all' && all.length > 1
        ? (Object.hasOwn(connections, instance) ? [connections[instance]] : [])
        : all;
    const total = selected.length;
    const online = selected.filter(Boolean).length;
    const color = !total ? { dot: 'bg-gray-400', badge: 'text-gray-600 dark:text-gray-300' }
        : !online ? { dot: 'bg-red-500', badge: 'text-red-700 dark:text-red-400' }
        : online < total ? { dot: 'bg-amber-500', badge: 'text-amber-800 dark:text-amber-400' }
        : { dot: 'bg-emerald-500', badge: 'text-emerald-700 dark:text-emerald-400' };
    const status = !total ? '—' : !online ? t('common.offline') : online < total
        ? t('pages.dashboard.lapisPartiallyOnline')
        : total > 1 ? t('pages.dashboard.allLapisOnline') : t('common.online');

    return (
        <div title={`LAPI ${status}`} className={`flex items-center gap-1 whitespace-nowrap rounded-full bg-current/10 px-2 py-1 text-xs font-medium sm:px-2.5 sm:text-sm ${color.badge}`}>
            <span className={`mr-0.5 size-1.5 rounded-full sm:size-2 ${color.dot}`} aria-hidden="true" />
            <span>LAPI</span>
            <span className={total > 1 ? 'sr-only' : 'max-sm:sr-only'}>{status}</span>
            {total > 1 && (
                <>
                    <span className="max-sm:sr-only">{t('pages.dashboard.lapisOnlineCount', { online, total })}</span>
                    <span className="sm:hidden" aria-hidden="true">{online}/{total}</span>
                </>
            )}
        </div>
    );
}
