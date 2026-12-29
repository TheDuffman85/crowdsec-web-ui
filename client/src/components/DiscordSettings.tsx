import { useEffect, useState, type ReactNode } from 'react';
import { Save } from 'lucide-react';
import type { ManagedSettingSource } from '../../../shared/contracts';
import type { DiscordSettingsResponse, UpdateDiscordSettingsRequest } from '../../../shared/discord';
import { apiUrl } from '../lib/basePath';
import { useI18n } from '../lib/i18n';
import { sessionFetch } from '../lib/sessionFetch';
import { IntegrationCard } from './IntegrationCard';
import { Notice } from './ui/Notice';

interface DiscordSettingsProps {
    inputClass: string;
    labelClass: string;
    renderManagedLock: (source: ManagedSettingSource | undefined) => ReactNode;
    showToast: (message: string, type?: 'success' | 'danger' | 'info') => void;
}

export function DiscordSettings({ inputClass, labelClass, renderManagedLock, showToast }: DiscordSettingsProps) {
    const { t } = useI18n();
    const [saved, setSaved] = useState<DiscordSettingsResponse | null>(null);
    const [token, setToken] = useState('');
    const [saving, setSaving] = useState(false);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void sessionFetch(apiUrl('/api/discord/settings'))
            .then(async (response) => {
                if (!response.ok) throw new Error();
                const data = await response.json() as DiscordSettingsResponse;
                if (!cancelled) setSaved(data);
            })
            .catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, []);

    if (!saved) return failed ? <Notice variant="warning">Discord · {t('pages.settings.failedToLoadSettings')}</Notice> : null;

    const save = async (body: UpdateDiscordSettingsRequest) => {
        setSaving(true);
        try {
            const response = await sessionFetch(apiUrl('/api/discord/settings'), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const data = await response.json() as DiscordSettingsResponse & { error?: string };
            if (!response.ok) {
                showToast(data.error || t('pages.settings.failedToSaveSettings'), 'danger');
                return;
            }
            setSaved(data);
            if (body.botToken !== undefined) setToken('');
            showToast(t('pages.settings.settingsSaved'), 'success');
        } catch {
            showToast(t('pages.settings.failedToSaveSettings'), 'danger');
        } finally {
            setSaving(false);
        }
    };
    const locked = saved.managed.botToken;
    return (
        <IntegrationCard
            id="discord"
            title="Discord"
            description={t('pages.settings.discord.description')}
            isConfigured={saved.tokenConfigured}
            enabled={saved.settings.enabled}
            disabled={saving}
            onToggle={(enabled) => void save({ enabled })}
            offNotice={t('pages.settings.discord.off')}
            setUpNotice={t('pages.settings.discord.notSetUp')}
        >
            <div className="max-w-2xl space-y-2">
                <div className="flex items-center gap-1.5">
                    <label htmlFor="discord-token" className={labelClass}>{t('pages.settings.discord.token')}</label>
                    {renderManagedLock(locked)}
                </div>
                <div className="flex flex-wrap gap-2">
                    <div className="w-full sm:min-w-0 sm:flex-1">
                        <input
                            id="discord-token"
                            className={inputClass}
                            value={token}
                            type="password"
                            autoComplete="off"
                            placeholder={locked ? '••••••••' : saved.tokenConfigured ? t('pages.settings.discord.tokenStored') : ''}
                            disabled={saving || Boolean(locked)}
                            onChange={(event) => setToken(event.target.value)}
                        />
                    </div>
                    {saved.tokenConfigured && !locked && (
                        <button type="button" disabled={saving} onClick={() => void save({ botToken: '' })}
                            className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium hover:bg-gray-50 disabled:opacity-60 dark:border-gray-700 dark:hover:bg-gray-800">
                            {t('common.remove')}
                        </button>
                    )}
                </div>
                {saved.botUsername && <p className="text-sm">@{saved.botUsername}</p>}
                <p className="text-xs text-gray-500 dark:text-gray-400">{t('pages.settings.discord.tokenHelp')}</p>
            </div>
            {!locked && (
                <button type="button" disabled={saving || !token.trim()} onClick={() => void save({ botToken: token.trim() })}
                    className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60">
                    <Save className="size-4" aria-hidden />{t(saving ? 'common.saving' : 'common.save')}
                </button>
            )}
        </IntegrationCard>
    );
}
