import { useEffect, useRef, useState, type ReactNode } from "react";
import { Save, TriangleAlert } from "lucide-react";
import { Switch } from "./ui/Switch";
import { Badge } from "./ui/Badge";
import { Notice } from "./ui/Notice";
import { IntegrationCard } from "./IntegrationCard";
import { apiUrl, withBasePath } from "../lib/basePath";
import { sessionFetch } from "../lib/sessionFetch";
import { useI18n } from "../lib/i18n";
import { formatDays } from "../lib/dateTime";
import { TELEGRAM_ACTIONS, type TelegramAction, type TelegramSettings as Settings, type TelegramSettingsResponse, type UpdateTelegramSettingsRequest } from "../../../shared/telegram";
import type { ManagedSettingSource } from "../../../shared/contracts";

const EXPIRY_CHOICES = [7, 30, 90, 180, 365];
const NEVER = 'never';
const RISKS = ['device', 'content', 'groups', 'idp', 'installations'];

interface TelegramSettingsProps {
    inputClass: string;
    labelClass: string;
    renderManagedLock: (source: ManagedSettingSource | undefined) => ReactNode;
    showToast: (message: string, type?: 'success' | 'danger' | 'info') => void;
}

export function TelegramSettings({ inputClass, labelClass, renderManagedLock, showToast }: TelegramSettingsProps) {
    const { language, t } = useI18n();
    const [saved, setSaved] = useState<TelegramSettingsResponse | null>(null);
    const [settings, setSettings] = useState<Settings | null>(null);
    const [token, setToken] = useState('');
    const [isSaving, setIsSaving] = useState(false);
    const [failed, setFailed] = useState(false);

    // The parent passes a new toast callback on every render; loading must not depend on it.
    const showToastRef = useRef(showToast);
    useEffect(() => {
        showToastRef.current = showToast;
    });

    const apply = (payload: TelegramSettingsResponse) => {
        setSaved(payload);
        setToken('');
        // The address this page was opened with is the best guess for a first setup.
        const suggestUrl = !payload.tokenConfigured && !payload.settings.webUiUrl && !payload.managed.webUiUrl;
        setSettings({
            ...payload.settings,
            ...(suggestUrl ? { webUiUrl: `${window.location.origin}${withBasePath('/')}`.replace(/\/$/, '') } : {}),
        });
    };

    useEffect(() => {
        let cancelled = false;
        void sessionFetch(apiUrl('/api/telegram/settings'))
            .then(async (response) => {
                if (!response.ok) throw new Error('Failed to load the Telegram settings');
                const payload = await response.json() as TelegramSettingsResponse;
                if (!cancelled) apply(payload);
            })
            .catch((error) => {
                console.error("Failed to load the Telegram settings", error);
                if (!cancelled) setFailed(true);
            });
        return () => {
            cancelled = true;
        };
    }, []);

    if (!saved || !settings) {
        return failed ? <Notice variant="warning">{t("pages.settings.telegram.loadFailed")}</Notice> : null;
    }

    const { managed } = saved;
    const send = async (body: UpdateTelegramSettingsRequest, accept = apply) => {
        setIsSaving(true);
        try {
            const response = await sessionFetch(apiUrl('/api/telegram/settings'), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            const payload = await response.json().catch(() => ({})) as TelegramSettingsResponse & { error?: string };
            if (!response.ok) throw new Error(payload.error || t("pages.settings.telegram.saveFailed"));
            accept(payload);
            showToast(t("pages.settings.settingsSaved"), "success");
        } catch (error) {
            console.error("Failed to save the Telegram settings", error);
            showToast(error instanceof Error ? error.message : t("pages.settings.telegram.saveFailed"), "danger");
        } finally {
            setIsSaving(false);
        }
    };
    const switchAll = (enabled: boolean) => send({ enabled }, ({ settings: { enabled: isOn }, botUsername, problem }) => {
        // The rest stays as it is, so that nothing being edited is lost.
        setSaved({ ...saved, settings: { ...saved.settings, enabled: isOn }, botUsername, problem });
    });
    // Only what was changed here, so that a page opened earlier does not undo what someone else changed since.
    const save = () => {
        const changedActions = TELEGRAM_ACTIONS.filter((action) => settings.actions[action] !== saved.settings.actions[action]);
        return send({
            ...(token.trim() ? { botToken: token.trim() } : {}),
            ...(settings.webUiUrl !== saved.settings.webUiUrl ? { webUiUrl: settings.webUiUrl } : {}),
            ...(changedActions.length > 0 ? { actions: Object.fromEntries(changedActions.map((action) => [action, settings.actions[action]])) } : {}),
            ...(settings.localExpiryDays !== saved.settings.localExpiryDays ? { localExpiryDays: settings.localExpiryDays } : {}),
            ...(settings.ssoExpiryDays !== saved.settings.ssoExpiryDays ? { ssoExpiryDays: settings.ssoExpiryDays } : {}),
        });
    };

    const setAction = (action: TelegramAction, enabled: boolean) => setSettings({
        ...settings, actions: { ...settings.actions, [action]: enabled },
    });
    const expiryField = (key: 'localExpiryDays' | 'ssoExpiryDays', label: string, allowNever: boolean) => {
        const value = settings[key];
        const choices = value === null || EXPIRY_CHOICES.includes(value) ? EXPIRY_CHOICES : [...EXPIRY_CHOICES, value].sort((a, b) => a - b);
        return (
            <div className="space-y-2">
                <div className="flex items-center gap-1.5">
                    <label htmlFor={`telegram-${key}`} className={labelClass}>{label}</label>
                    {renderManagedLock(managed[key])}
                </div>
                <select
                    id={`telegram-${key}`}
                    className={inputClass}
                    value={value === null ? NEVER : String(value)}
                    disabled={isSaving || Boolean(managed[key])}
                    onChange={(event) => setSettings({ ...settings, [key]: event.target.value === NEVER ? null : Number(event.target.value) })}
                >
                    {choices.map((days) => <option key={days} value={days}>{formatDays(days, language)}</option>)}
                    {allowNever && <option value={NEVER}>{t("pages.settings.telegram.never")}</option>}
                </select>
            </div>
        );
    };

    return (
        <IntegrationCard
            id="telegram"
            title={t("pages.settings.telegram.title")}
            description={t("pages.settings.telegram.description")}
            badge={saved.problem && <Badge variant="warning">{t("pages.settings.telegram.problemTitle")}</Badge>}
            isConfigured={saved.tokenConfigured}
            enabled={saved.settings.enabled}
            disabled={isSaving}
            onToggle={(enabled) => void switchAll(enabled)}
            offNotice={t("pages.settings.telegram.off")}
            setUpNotice={t("pages.settings.telegram.notSetUp")}
        >
            {saved.problem && (
                <Notice variant="warning" title={t("pages.settings.telegram.problemTitle")}>
                    {t(`pages.settings.telegram.problem.${saved.problem}`)}
                </Notice>
            )}

            <section className="grid gap-6 xl:grid-cols-2">
                <div className="space-y-2">
                    <div className="flex items-center gap-1.5">
                        <label htmlFor="telegram-token" className={labelClass}>{t("pages.settings.telegram.token")}</label>
                        {renderManagedLock(managed.botToken)}
                    </div>
                    <div className="flex gap-2">
                        <input
                            id="telegram-token"
                            type="password"
                            className={inputClass}
                            value={token}
                            autoComplete="off"
                            placeholder={saved.tokenConfigured ? t("pages.settings.telegram.tokenStored") : "123456789:ABC…"}
                            disabled={isSaving || Boolean(managed.botToken)}
                            onChange={(event) => setToken(event.target.value)}
                        />
                        {saved.tokenConfigured && !managed.botToken && (
                            <button
                                type="button"
                                onClick={() => void send({ botToken: '' })}
                                disabled={isSaving}
                                className="shrink-0 rounded-lg border border-gray-300 px-3 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
                            >
                                {t("common.remove")}
                            </button>
                        )}
                    </div>
                    <p className="text-xs text-gray-500 dark:text-gray-400">
                        {saved.botUsername ? t("pages.settings.telegram.connectedAs", { name: `@${saved.botUsername}` }) : t("pages.settings.telegram.tokenHelp")}
                    </p>
                </div>
                <div className="space-y-2">
                    <div className="flex items-center gap-1.5">
                        <label htmlFor="telegram-web-ui-url" className={labelClass}>{t("pages.settings.telegram.webUiUrl")}</label>
                        {renderManagedLock(managed.webUiUrl)}
                    </div>
                    <input
                        id="telegram-web-ui-url"
                        type="url"
                        className={inputClass}
                        value={settings.webUiUrl}
                        placeholder="https://crowdsec.example.com"
                        disabled={isSaving || Boolean(managed.webUiUrl)}
                        onChange={(event) => setSettings({ ...settings, webUiUrl: event.target.value })}
                    />
                    <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.telegram.webUiUrlHelp")}</p>
                </div>
            </section>

            <section className="space-y-3" aria-labelledby="telegram-actions-title">
                <div>
                    <h4 id="telegram-actions-title" className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("pages.settings.telegram.actions")}</h4>
                    <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("pages.settings.telegram.actionsHelp")}</p>
                </div>
                {!saved.authEnabled ? (
                    <Notice variant="info">{t("pages.settings.telegram.authRequired")}</Notice>
                ) : TELEGRAM_ACTIONS.map((action) => {
                    const blocked = action !== 'view' && !settings.actions.view;
                    return (
                        <div key={action} className="flex items-center gap-4 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
                            <Switch
                                id={`telegram-action-${action}`}
                                ariaLabelledBy={`telegram-action-${action}-label`}
                                checked={settings.actions[action] && !blocked}
                                disabled={isSaving || blocked || Boolean(managed[action])}
                                onCheckedChange={(enabled) => setAction(action, enabled)}
                            />
                            <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                    <label id={`telegram-action-${action}-label`} htmlFor={`telegram-action-${action}`} className="text-sm font-medium text-gray-900 dark:text-gray-100">
                                        {t(`pages.settings.telegram.action.${action}`)}
                                    </label>
                                    {renderManagedLock(managed[action])}
                                </div>
                                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t(`pages.settings.telegram.actionHelp.${action}`)}</p>
                            </div>
                        </div>
                    );
                })}
            </section>

            {saved.authEnabled && (
                <section className="space-y-3">
                    <div>
                        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("pages.settings.telegram.expiry")}</h4>
                        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("pages.settings.telegram.expiryHelp")}</p>
                    </div>
                    <div className="grid gap-6 xl:grid-cols-2">
                        {expiryField('localExpiryDays', t("pages.settings.telegram.expiryLocal"), true)}
                        {expiryField('ssoExpiryDays', t("pages.settings.telegram.expirySso"), false)}
                    </div>
                </section>
            )}

            <section className="rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-900/50">
                <h4 className="flex items-center gap-2 text-sm font-semibold text-gray-900 dark:text-gray-100">
                    <TriangleAlert className="h-4 w-4" aria-hidden="true" />
                    {t("pages.settings.telegram.risks")}
                </h4>
                <ul className="mt-2 list-disc space-y-1 pl-6 text-sm text-gray-600 dark:text-gray-300">
                    {RISKS.map((risk) => <li key={risk}>{t(`pages.settings.telegram.risk.${risk}`)}</li>)}
                </ul>
            </section>

            <button
                type="button"
                onClick={() => void save()}
                disabled={isSaving}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
                <Save className="h-4 w-4" aria-hidden="true" />
                {t(isSaving ? "common.saving" : "common.save")}
            </button>
        </IntegrationCard>
    );
}
