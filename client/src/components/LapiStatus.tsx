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
    const color = !total ? 'bg-gray-400' : !online ? 'bg-red-500' : online < total ? 'bg-amber-500' : 'bg-emerald-500';
    const status = !total ? '—' : !online ? t('common.offline') : online < total
        ? t('pages.dashboard.lapisPartiallyOnline')
        : total > 1 ? t('pages.dashboard.allLapisOnline') : t('common.online');

    return (
        <div className="flex items-center gap-2 whitespace-nowrap text-xs font-medium sm:text-sm">
            <span className={`size-2 rounded-full ${color}`} aria-hidden="true" />
            <span className="text-gray-600 dark:text-gray-300">LAPI</span>
            <span className={total > 1 ? 'sr-only' : undefined}>{status}</span>
            {total > 1 && <span>{t('pages.dashboard.lapisOnlineCount', { online, total })}</span>}
        </div>
    );
}
