import { useEffect, useState, type ReactNode } from 'react';
import { Save } from 'lucide-react';
import type { ManagedSettingSource } from '../../../shared/contracts';
import { CTI_CACHE_MINUTES_RANGE, isCtiCacheMinutes, type CtiSettingsResponse, type UpdateCtiSettingsRequest } from '../../../shared/cti';
import { apiUrl } from '../lib/basePath';
import { useI18n } from '../lib/i18n';
import { sessionFetch } from '../lib/sessionFetch';
import { IntegrationCard } from './IntegrationCard';
import { Notice } from './ui/Notice';

interface CtiSettingsProps {
    inputClass: string;
    labelClass: string;
    renderManagedLock: (source: ManagedSettingSource | undefined) => ReactNode;
    showToast: (message: string, type?: 'success' | 'danger' | 'info') => void;
}

export function CtiSettings({ inputClass, labelClass, renderManagedLock, showToast }: CtiSettingsProps) {
    const { t } = useI18n();
    const [saved, setSaved] = useState<CtiSettingsResponse | null>(null);
    const [apiKey, setApiKey] = useState('');
    /** What is being typed; null shows the saved value. */
    const [cacheInput, setCacheInput] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void sessionFetch(apiUrl('/api/cti/settings'))
            .then(async (response) => {
                if (!response.ok) throw new Error();
                const data = await response.json() as CtiSettingsResponse;
                if (!cancelled) setSaved(data);
            })
            .catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, []);

    if (!saved) return failed ? <Notice variant="warning">CrowdSec CTI · {t('pages.settings.failedToLoadSettings')}</Notice> : null;

    const save = async (body: UpdateCtiSettingsRequest) => {
        setSaving(true);
        try {
            const response = await sessionFetch(apiUrl('/api/cti/settings'), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const data = await response.json() as CtiSettingsResponse & { error?: string };
            if (!response.ok) {
                showToast(data.error || t('pages.settings.failedToSaveSettings'), 'danger');
                return;
            }
            setSaved(data);
            if (body.apiKey !== undefined) setApiKey('');
            if (body.cacheMinutes !== undefined) setCacheInput(null);
            showToast(t('pages.settings.settingsSaved'), 'success');
        } catch {
            showToast(t('pages.settings.failedToSaveSettings'), 'danger');
        } finally {
            setSaving(false);
        }
    };
    const locked = saved.managed.apiKey;
    const cacheMinutes = Number(cacheInput ?? saved.settings.cacheMinutes);
    const [minCache, maxCache] = CTI_CACHE_MINUTES_RANGE;
    return (
        <IntegrationCard
            id="cti"
            title="CrowdSec CTI"
            description={t('pages.settings.cti.description')}
            isConfigured={saved.keyConfigured}
            enabled={saved.settings.enabled}
            disabled={saving}
            onToggle={(enabled) => void save({ enabled })}
            offNotice={t('pages.settings.cti.off')}
            setUpNotice={t('pages.settings.cti.notSetUp')}
        >
            <div className="max-w-2xl space-y-2">
                <div className="flex items-center gap-1.5">
                    <label htmlFor="cti-key" className={labelClass}>{t('pages.settings.cti.key')}</label>
                    {renderManagedLock(locked)}
                </div>
                <div className="flex flex-wrap gap-2">
                    <div className="w-full sm:min-w-0 sm:flex-1">
                        <input
                            id="cti-key"
                            className={inputClass}
                            value={apiKey}
                            type="password"
                            autoComplete="off"
                            placeholder={locked ? '••••••••' : saved.keyConfigured ? t('pages.settings.cti.keyStored') : ''}
                            disabled={saving || Boolean(locked)}
                            onChange={(event) => setApiKey(event.target.value)}
                        />
                    </div>
                    {!locked && (
                        <button type="button" disabled={saving || !apiKey.trim()} onClick={() => void save({ apiKey: apiKey.trim() })}
                            className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-60">
                            <Save className="size-4" aria-hidden />{t('common.save')}
                        </button>
                    )}
                    {saved.keyConfigured && !locked && (
                        <button type="button" disabled={saving} onClick={() => void save({ apiKey: '' })}
                            className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium hover:bg-gray-50 disabled:opacity-60 dark:border-gray-700 dark:hover:bg-gray-800">
                            {t('common.remove')}
                        </button>
                    )}
                </div>
                {saved.plan && <p className="text-sm">{t('pages.settings.cti.plan', { plan: saved.plan })}</p>}
                <p className="text-xs text-gray-500 dark:text-gray-400">{t('pages.settings.cti.keyHelp')}</p>
            </div>
            <div className="max-w-2xl space-y-2">
                <label htmlFor="cti-cache" className={labelClass}>{t('pages.settings.cti.cache')}</label>
                <div className="flex flex-wrap gap-2">
                    <div className="w-40">
                        <input
                            id="cti-cache"
                            className={inputClass}
                            value={cacheInput ?? saved.settings.cacheMinutes}
                            type="number"
                            min={minCache}
                            max={maxCache}
                            disabled={saving}
                            aria-describedby="cti-cache-help"
                            onChange={(event) => setCacheInput(event.target.value)}
                        />
                    </div>
                    <button type="button" disabled={saving || !isCtiCacheMinutes(cacheMinutes) || cacheMinutes === saved.settings.cacheMinutes}
                        aria-label={`${t('common.save')}: ${t('pages.settings.cti.cache')}`}
                        onClick={() => void save({ cacheMinutes })}
                        className="inline-flex h-10 items-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:opacity-60">
                        <Save className="size-4" aria-hidden />{t('common.save')}
                    </button>
                </div>
                <p id="cti-cache-help" className="text-xs text-gray-500 dark:text-gray-400">{t('pages.settings.cti.cacheHelp', { min: minCache, max: maxCache })}</p>
            </div>
        </IntegrationCard>
    );
}
