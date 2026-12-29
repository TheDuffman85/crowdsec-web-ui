import { StatisticsSettings } from '../components/StatisticsSettings';
import { DangerZoneSettings } from '../components/DangerZoneSettings';
import { ExportSettings } from '../components/ExportSettings';
import { useContext, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import i18next from "i18next";
import QRCode from "qrcode";
import { useSearchParams } from "react-router-dom";
import { Copy, Download, KeyRound, Link2, LockKeyhole, Palette, Plug, Plus, QrCode, RotateCcw, Save, ShieldCheck, SlidersHorizontal, Trash2, Upload, UserRound, Users, X } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "../components/ui/Card";
import { Modal } from "../components/ui/Modal";
import { Switch } from "../components/ui/Switch";
import { Badge } from "../components/ui/Badge";
import { TabPanel, Tabs, type TabItem } from "../components/ui/Tabs";
import { useRefresh } from "../contexts/useRefresh";
import { useOptionalToast } from "../contexts/useToast";
import { fetchConfig, updateAllowlistsSidebarPreference, updateStatisticsSidebarPreference, updateLanguagePreference, updateThemePreference, updateManualDecisionDefaultDuration, updateManualDecisionScenarios, updateManualRefreshSetting, updateIpInspectorSetting, updateMetricsSidebarPreference } from "../lib/api";
import { DEFAULT_MANUAL_DECISION_DURATION, DEFAULT_MANUAL_DECISION_SCENARIO, isValidDecisionScenario, isValidDefaultDecisionDuration, type ManagedSettingSource } from "../../../shared/contracts";
import { apiUrl, withBasePath } from "../lib/basePath";
import { sessionFetch } from "../lib/sessionFetch";
import { ThemeContext, type ThemeMode } from "../lib/theme";
import { useAuth } from "../contexts/AuthContext";
import { useBranding } from "../contexts/useBranding";
import { AppLogo } from "../components/AppLogo";
import { BrandingColorsSettings } from "../components/BrandingColorsSettings";
import { UsersSettings } from "../components/UsersSettings";
import { ExternalLinksSettings } from "../components/ExternalLinksSettings";
import { OidcLinkSettings } from "../components/OidcLinkSettings";
import { TelegramLinkSettings } from "../components/TelegramLinkSettings";
import { CtiSettings } from "../components/CtiSettings";
import { DiscordSettings } from "../components/DiscordSettings";
import { TelegramSettings } from "../components/TelegramSettings";
import { MqttSettings } from "../components/MqttSettings";
import { THEME_MODES, type BrandingTheme } from "../../../shared/branding-theme";
import {
    ACCEPTED_APP_LOGO_TYPES,
    MAX_APP_LOGO_BYTES,
    MAX_APP_NAME_LENGTH,
    resetAppLogo,
    updateAppFont,
    updateAppName,
    updateAppTheme,
    uploadAppLogo,
    type AppLogoVariant,
} from "../lib/branding";
import {
    serializeRegistrationCredential,
    toPublicKeyCredentialCreationOptions,
} from "../lib/webauthn";
import {
    BROWSER_LANGUAGE_SETTING,
    SUPPORTED_LANGUAGES,
    getLanguageLabelKey,
    loadLanguageResources,
    resolveLanguagePreference,
    useI18n,
    type LanguagePreference,
} from "../lib/i18n";
import { FONT_PRESETS, resolveFontPreset } from "../lib/font";
import { AUTO_FONT_SETTING, SYSTEM_FONT_SETTING, type FontSetting } from "../../../shared/fonts";
import type { ConfigResponse } from "../types";
import { useDateTime } from "../lib/dateTime";

const REFRESH_OPTIONS = [
    { value: 0, labelKey: "components.sidebar.refresh.off" },
    { value: 5000, labelKey: "components.sidebar.refresh.every5Seconds" },
    { value: 30000, labelKey: "components.sidebar.refresh.every30Seconds" },
    { value: 60000, labelKey: "components.sidebar.refresh.every1Minute" },
    { value: 300000, labelKey: "components.sidebar.refresh.every5Minutes" },
] as const;

const METRICS_SIDEBAR_PREFERENCE_EVENT = 'metrics-sidebar-preference-changed';
const ALLOWLISTS_SIDEBAR_PREFERENCE_EVENT = 'allowlists-sidebar-preference-changed';
const STATISTICS_SIDEBAR_PREFERENCE_EVENT = 'statistics-sidebar-preference-changed';
const MANUAL_REFRESH_SETTING_EVENT = 'manual-refresh-setting-changed';
const IP_INSPECTOR_SETTING_EVENT = 'ip-inspector-setting-changed';

interface PasskeySummary {
    id: number;
    name: string | null;
    createdAt: string;
}

interface AuthSettings {
    disablePasswordLogin: boolean;
    passwordLoginManaged?: boolean;
    passwordLoginFallback?: boolean;
    oidcIssuerUrl: string;
    oidcClientId: string;
    hasOidcClientSecret: boolean;
    oidcScope: string;
    oidcGroupsClaim: string;
    oidcAdminGroups: string;
    oidcOperatorGroups?: string;
    oidcReadOnlyGroups: string;
    oidcUnmatchedRole: OidcUnmatchedRole;
    oidcEndSession?: boolean;
    oidcBackchannelLogout?: boolean;
    oidcAutoLogin?: boolean;
    oidcAutoLoginActive?: boolean;
    oidcAutoLinkUsername?: boolean;
    managedSettings?: Partial<Record<string, ManagedSettingSource>>;
    hasPassword: boolean;
    passkeysAvailable?: boolean;
    totpEnabled: boolean;
    authMethod: 'password' | 'passkey' | 'oidc' | null;
}

type OidcUnmatchedRole = 'deny' | 'admin' | 'operator' | 'read-only';
const DEFAULT_OIDC_SCOPE = 'openid profile email';

const OIDC_SETTINGS = [
    'oidcIssuerUrl', 'oidcClientId', 'oidcClientSecret', 'oidcScope', 'oidcGroupsClaim', 'oidcAdminGroups',
    'oidcOperatorGroups', 'oidcReadOnlyGroups', 'oidcUnmatchedRole', 'oidcEndSession', 'oidcBackchannelLogout', 'oidcAutoLogin',
    'oidcAutoLinkUsername',
] as const;

type OidcSetting = typeof OIDC_SETTINGS[number];

const SETTINGS_TABS = ['account', 'general', 'authentication', 'users', 'integrations', 'branding', 'links', 'export'] as const;
type SettingsTab = typeof SETTINGS_TABS[number];
const SETTINGS_TAB_PARAM = 'tab';

function sameTheme(left: BrandingTheme, right: BrandingTheme): boolean {
    return THEME_MODES.every((mode) => left[mode].accent === right[mode].accent
        && left[mode].neutral === right[mode].neutral
        && left[mode].sidebar === right[mode].sidebar);
}

// Formats a refresh interval from the application config that the preset options do not cover.
function formatRefreshInterval(ms: number): string {
    return ms % 60_000 === 0 ? `${ms / 60_000}m` : `${ms / 1000}s`;
}

function parseCsvList(value: string): string[] {
    return value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
}

function parseSpaceSeparatedList(value: string): string[] {
    return value.trim().split(/\s+/).filter(Boolean);
}

function serializeCsvList(items: string[]): string {
    return items.map((item) => item.trim()).filter(Boolean).join(',');
}

function serializeSpaceSeparatedList(items: string[]): string {
    return items.map((item) => item.trim()).filter(Boolean).join(' ');
}

export function Settings() {
    const { intervalMs, setIntervalMs } = useRefresh();
    const { authEnabled, user: authUser, refresh: refreshAuth } = useAuth();
    const { browserLanguage, preference, setLanguagePreference, t } = useI18n();
    const { formatDate } = useDateTime();
    const { appName, defaultAppName, logoUrl, logoDarkUrl, theme: brandingTheme, font: brandingFont, setBranding } = useBranding();
    const toast = useOptionalToast();
    const [searchParams, setSearchParams] = useSearchParams();
    const requestedTab = searchParams.get(SETTINGS_TAB_PARAM);
    const [config, setConfig] = useState<ConfigResponse | null>(null);
    const [passkeys, setPasskeys] = useState<PasskeySummary[]>([]);
    const [authSettings, setAuthSettings] = useState<AuthSettings | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [languagePreference, setLanguagePreferenceValue] = useState<LanguagePreference>(preference);
    const [savedTheme, setTheme] = useContext(ThemeContext);
    const [themePreference, setThemePreference] = useState<ThemeMode | null>(null);
    const [refreshInterval, setRefreshInterval] = useState(intervalMs);
    const [manualRefreshEnabled, setManualRefreshEnabled] = useState(false);
    const [ipInspectorEnabled, setIpInspectorEnabled] = useState(true);
    const [metricsSidebarVisible, setMetricsSidebarVisible] = useState(true);
    const [allowlistsSidebarVisible, setAllowlistsSidebarVisible] = useState(true);
    const [statisticsSidebarVisible, setStatisticsSidebarVisible] = useState(true);
    const [isSaving, setIsSaving] = useState(false);
    const [isSavingPreferences, setIsSavingPreferences] = useState(false);
    const [customScenarios, setCustomScenarios] = useState<string[]>([]);
    const [scenarioDraft, setScenarioDraft] = useState('');
    const [defaultDecisionDuration, setDefaultDecisionDuration] = useState(DEFAULT_MANUAL_DECISION_DURATION);
    const [appNameDraft, setAppNameDraft] = useState<string | null>(null);
    const [themeDraft, setThemeDraft] = useState<BrandingTheme | null>(null);
    const [fontDraft, setFontDraft] = useState<FontSetting | null>(null);
    const [isSavingBranding, setIsSavingBranding] = useState(false);
    const [updatingLogo, setUpdatingLogo] = useState<AppLogoVariant | null>(null);
    const logoInputRef = useRef<HTMLInputElement | null>(null);
    const darkLogoInputRef = useRef<HTMLInputElement | null>(null);
    const [disablePasswordLogin, setDisablePasswordLogin] = useState(false);
    const [isSavingAuth, setIsSavingAuth] = useState(false);
    const [autoLinkConfirmOpen, setAutoLinkConfirmOpen] = useState(false);
    const [passkeyModalOpen, setPasskeyModalOpen] = useState(false);
    const [passkeyName, setPasskeyName] = useState('');
    const [isRegisteringPasskey, setIsRegisteringPasskey] = useState(false);
    const [totpModalOpen, setTotpModalOpen] = useState(false);
    const [isLoadingTotpSetup, setIsLoadingTotpSetup] = useState(false);
    const [isSavingTotp, setIsSavingTotp] = useState(false);
    const [totpSecret, setTotpSecret] = useState('');
    const [totpOtpAuthUrl, setTotpOtpAuthUrl] = useState('');
    const [totpQrDataUrl, setTotpQrDataUrl] = useState('');
    const [totpCode, setTotpCode] = useState('');
    const [totpDisablePassword, setTotpDisablePassword] = useState('');
    const [passwordForm, setPasswordForm] = useState({ currentPassword: '', newPassword: '', confirmPassword: '' });
    const [oidcForm, setOidcForm] = useState({
        issuerUrl: '',
        clientId: '',
        clientSecret: '',
        scopes: parseSpaceSeparatedList(DEFAULT_OIDC_SCOPE),
        groupsClaim: 'groups',
        adminGroups: [] as string[],
        operatorGroups: [] as string[],
        readOnlyGroups: [] as string[],
        unmatchedRole: 'deny' as OidcUnmatchedRole,
        endSession: false,
        backchannelLogout: false,
        autoLogin: false,
        autoLinkUsername: false,
    });
    const [oidcListDrafts, setOidcListDrafts] = useState({
        scopes: '',
        adminGroups: '',
        operatorGroups: '',
        readOnlyGroups: '',
    });

    useEffect(() => {
        let cancelled = false;
        void fetchConfig()
            .then((nextConfig) => {
                if (!cancelled) {
                    setConfig(nextConfig);
                    setRefreshInterval(nextConfig.refresh_interval);
                    setManualRefreshEnabled(nextConfig.manual_refresh_enabled === true);
                    setIpInspectorEnabled(nextConfig.ip_inspector_enabled !== false);
                    setMetricsSidebarVisible(nextConfig.metrics_sidebar_visible !== false);
                    setAllowlistsSidebarVisible(nextConfig.allowlists_sidebar_visible !== false);
                    setStatisticsSidebarVisible(nextConfig.statistics_sidebar_visible !== false);
                    setCustomScenarios(nextConfig.manual_decision_scenario_settings?.custom ?? []);
                    setDefaultDecisionDuration(nextConfig.manual_decision_default_duration ?? DEFAULT_MANUAL_DECISION_DURATION);
                }
            })
            .catch((error) => {
                console.error("Failed to load settings", error);
            })
            .finally(() => {
                if (!cancelled) {
                    setIsLoading(false);
                }
            });

        if (authEnabled) {
            void sessionFetch(apiUrl('/api/auth/settings'))
                .then(async (response) => {
                    if (!response.ok) throw new Error('Failed to load authentication settings');
                    return response.json() as Promise<AuthSettings>;
                })
                .then((payload) => {
                    if (!cancelled) {
                        setAuthSettings(payload);
                        if (payload.passkeysAvailable !== false) {
                            void sessionFetch(apiUrl('/api/auth/passkeys'))
                                .then(async (response) => {
                                    if (!response.ok) throw new Error('Failed to load passkeys');
                                    return response.json() as Promise<{ passkeys: PasskeySummary[] }>;
                                })
                                .then((passkeyPayload) => {
                                    if (!cancelled) setPasskeys(passkeyPayload.passkeys);
                                })
                                .catch((error) => {
                                    console.error("Failed to load passkeys", error);
                                });
                        } else {
                            setPasskeys([]);
                        }
                        setDisablePasswordLogin(payload.disablePasswordLogin === true);
                        setOidcForm({
                            // Sign-in configuration is only returned to administrators.
                            issuerUrl: payload.oidcIssuerUrl ?? '',
                            clientId: payload.oidcClientId ?? '',
                            clientSecret: '',
                            scopes: parseSpaceSeparatedList(payload.oidcScope || DEFAULT_OIDC_SCOPE),
                            groupsClaim: payload.oidcGroupsClaim || 'groups',
                            adminGroups: parseCsvList(payload.oidcAdminGroups || ''),
                            operatorGroups: parseCsvList(payload.oidcOperatorGroups || ''),
                            readOnlyGroups: parseCsvList(payload.oidcReadOnlyGroups || ''),
                            unmatchedRole: payload.oidcUnmatchedRole || 'deny',
                            endSession: payload.oidcEndSession === true,
                            backchannelLogout: payload.oidcBackchannelLogout === true,
                            autoLogin: payload.oidcAutoLogin === true,
                            autoLinkUsername: payload.oidcAutoLinkUsername === true,
                        });
                    }
                })
                .catch((error) => {
                    console.error("Failed to load authentication settings", error);
                });
        }

        return () => {
            cancelled = true;
        };
    }, [authEnabled, t]);

    useEffect(() => {
        let cancelled = false;
        if (!totpOtpAuthUrl) {
            return () => {
                cancelled = true;
            };
        }

        void QRCode.toDataURL(totpOtpAuthUrl, {
            width: 256,
            margin: 1,
            color: {
                dark: '#111827',
                light: '#ffffff',
            },
        }).then((dataUrl) => {
            if (!cancelled) setTotpQrDataUrl(dataUrl);
        }).catch((error) => {
            console.error("Failed to generate TOTP QR code", error);
            if (!cancelled) setTotpQrDataUrl('');
        });

        return () => {
            cancelled = true;
        };
    }, [totpOtpAuthUrl]);

    const canManageSettings = config ? config.permissions?.can_manage_settings !== false : false;
    const hasLanguageChange = languagePreference !== preference;
    const autoFontPreset = resolveFontPreset(AUTO_FONT_SETTING, resolveLanguagePreference(preference));
    const hasRefreshChange = refreshInterval !== intervalMs;
    const savedManualRefreshEnabled = config?.manual_refresh_enabled === true;
    const hasManualRefreshChange = manualRefreshEnabled !== savedManualRefreshEnabled;
    const hasIpInspectorChange = ipInspectorEnabled !== (config?.ip_inspector_enabled !== false);
    const savedMetricsSidebarVisible = config?.metrics_sidebar_visible !== false;
    const hasMetricsSidebarChange = metricsSidebarVisible !== savedMetricsSidebarVisible;
    const hasAllowlistsSidebarChange = allowlistsSidebarVisible !== (config?.allowlists_sidebar_visible !== false);
    const hasStatisticsSidebarChange = statisticsSidebarVisible !== (config?.statistics_sidebar_visible !== false);
    const canManageAuthSettings = canManageSettings;
    const canChangePassword = authSettings?.hasPassword === true && authSettings.authMethod === 'password';
    const passwordLoginManaged = authSettings?.passwordLoginManaged === true;
    const refreshIntervalSource = config?.managed_settings?.refresh_interval;
    const manualRefreshSource = config?.managed_settings?.manual_refresh_enabled;
    const ipInspectorSource = config?.managed_settings?.ip_inspector_enabled;
    const allowlistsSidebarSource = config?.managed_settings?.allowlists_sidebar_visible;
    const metricsSidebarSource = config?.managed_settings?.metrics_sidebar_visible;
    const statisticsSidebarSource = config?.managed_settings?.statistics_sidebar_visible;
    const defaultDecisionDurationSource = config?.managed_settings?.manual_decision_default_duration;
    const isOidcManaged = (setting: OidcSetting) => Boolean(authSettings?.managedSettings?.[setting]);
    const refreshOptions: { value: number; label: string }[] = REFRESH_OPTIONS.map((option) => ({ value: option.value, label: t(option.labelKey) }));
    if (!refreshOptions.some((option) => option.value === refreshInterval)) {
        refreshOptions.push({ value: refreshInterval, label: formatRefreshInterval(refreshInterval) });
    }
    const savedAppNameValue = appName === defaultAppName ? '' : appName;
    const appNameValue = appNameDraft ?? savedAppNameValue;
    const hasAppNameChange = appNameValue.trim() !== savedAppNameValue;
    const themeValue = themeDraft ?? brandingTheme;
    const fontValue = fontDraft ?? brandingFont;
    const maxLogoSize = `${MAX_APP_LOGO_BYTES / 1024} KB`;
    const configuredScenarios = config?.manual_decision_scenario_settings?.configured ?? [];
    const lockedScenarios = [...new Set([DEFAULT_MANUAL_DECISION_SCENARIO, ...configuredScenarios])];
    const savedCustomScenarios = config?.manual_decision_scenario_settings?.custom ?? [];
    const hasScenarioChange = customScenarios.length !== savedCustomScenarios.length
        || customScenarios.some((scenario, index) => scenario !== savedCustomScenarios[index]);
    const savedDefaultDecisionDuration = config?.manual_decision_default_duration ?? DEFAULT_MANUAL_DECISION_DURATION;
    const normalizedDefaultDecisionDuration = defaultDecisionDuration.trim().toLowerCase();
    const defaultDecisionDurationValid = isValidDefaultDecisionDuration(normalizedDefaultDecisionDuration);
    const hasDefaultDecisionDurationChange = !defaultDecisionDurationSource
        && normalizedDefaultDecisionDuration !== savedDefaultDecisionDuration;
    // An invalid duration blocks saving here, so it never shows up only as an error after Save.
    const defaultDecisionDurationBlocksSave = hasDefaultDecisionDurationChange && !defaultDecisionDurationValid;

    const inputClass = "w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-primary-500 disabled:cursor-not-allowed disabled:bg-gray-100 disabled:text-gray-500 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100 dark:disabled:bg-gray-800 dark:disabled:text-gray-500";
    const labelClass = "block text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400";
    const renderManagedLock = (source: ManagedSettingSource | undefined) => {
        if (!source) return null;
        const setting = source.env ?? source.path;
        const messageKey = source.env ? "pages.settings.managedByEnvironment" : "pages.settings.managedByConfig";
        // Translate around a marker so the setting can be rendered as code.
        const [before, after = ''] = t(messageKey, { setting: MANAGED_SETTING_MARKER }).split(MANAGED_SETTING_MARKER);
        return (
            <ManagedLock label={t(messageKey, { setting })}>
                {before}
                <code className="rounded bg-gray-700 px-1 py-0.5 font-mono text-[11px] text-gray-100 wrap-anywhere dark:bg-gray-600">{setting}</code>
                {after}
            </ManagedLock>
        );
    };
    // Read-only users can change nothing but their own account, so they only see that tab.
    const allSettingsTabs: Array<TabItem<SettingsTab> & { visible: boolean }> = [
        { id: 'account', label: t("pages.settings.account"), icon: UserRound, visible: true },
        { id: 'general', label: t("pages.settings.general"), icon: SlidersHorizontal, visible: canManageSettings },
        { id: 'authentication', label: t("pages.settings.authentication"), icon: KeyRound, visible: canManageSettings },
        // Only administrators manage users, and only while dashboard authentication is enabled.
        { id: 'users', label: t("pages.settings.users"), icon: Users, visible: authEnabled && authUser?.role === 'admin' },
        { id: 'integrations', label: t("pages.settings.integrations"), icon: Plug, visible: canManageSettings },
        { id: 'branding', label: t("pages.settings.branding"), icon: Palette, visible: canManageSettings },
        { id: 'links', label: t("pages.settings.externalLinks"), icon: Link2, visible: canManageSettings },
        { id: 'export', label: t("pages.settings.export"), icon: Download, visible: canManageSettings },
    ];
    const settingsTabs: TabItem<SettingsTab>[] = allSettingsTabs
        .filter((tab) => tab.visible)
        .map(({ id, label, icon }) => ({ id, label, icon }));
    const activeTab: SettingsTab = settingsTabs.find((tab) => tab.id === requestedTab)?.id ?? 'account';
    // Keeps other query parameters, such as the selected instance, and replaces the history entry.
    const selectTab = (tab: SettingsTab) => {
        setSearchParams((current) => {
            const next = new URLSearchParams(current);
            if (tab === 'account') {
                next.delete(SETTINGS_TAB_PARAM);
            } else {
                next.set(SETTINGS_TAB_PARAM, tab);
            }
            return next;
        }, { replace: true });
    };
    const showToast = (message: string, type: 'success' | 'danger' | 'info' = 'info') => {
        toast?.addToast(message, type);
    };
    const getSettingsSavedMessage = () => {
        if (!hasLanguageChange) {
            return t("pages.settings.settingsSaved");
        }
        return String(i18next.getFixedT(resolveLanguagePreference(languagePreference))("pages.settings.settingsSaved"));
    };

    const handleSave = async () => {
        setIsSaving(true);
        try {
            if (canManageSettings && hasRefreshChange) {
                await setIntervalMs(refreshInterval);
            }
            if (canManageSettings && hasManualRefreshChange) {
                const payload = await updateManualRefreshSetting({ enabled: manualRefreshEnabled });
                setConfig((current) => current ? {
                    ...current,
                    manual_refresh_enabled: payload.manual_refresh_enabled,
                } : current);
                window.dispatchEvent(new Event(MANUAL_REFRESH_SETTING_EVENT));
            }
            if (canManageSettings && hasIpInspectorChange) {
                const payload = await updateIpInspectorSetting({ enabled: ipInspectorEnabled });
                setConfig((current) => current ? {
                    ...current,
                    ip_inspector_enabled: payload.ip_inspector_enabled,
                } : current);
                window.dispatchEvent(new Event(IP_INSPECTOR_SETTING_EVENT));
            }
            if (canManageSettings && hasDefaultDecisionDurationChange && defaultDecisionDurationValid) {
                const payload = await updateManualDecisionDefaultDuration({ duration: normalizedDefaultDecisionDuration });
                setConfig((current) => current ? {
                    ...current,
                    manual_decision_default_duration: payload.manual_decision_default_duration,
                } : current);
                setDefaultDecisionDuration(payload.manual_decision_default_duration);
            }
            if (canManageSettings && hasScenarioChange) {
                const payload = await updateManualDecisionScenarios({ scenarios: customScenarios });
                setConfig((current) => current ? {
                    ...current,
                    manual_decision_scenario_settings: payload.manual_decision_scenario_settings,
                } : current);
                setCustomScenarios(payload.manual_decision_scenario_settings.custom);
            }
            showToast(t("pages.settings.settingsSaved"), "success");
        } catch (error) {
            console.error("Failed to save settings", error);
            showToast(t("pages.settings.failedToSaveSettings"), "danger");
        } finally {
            setIsSaving(false);
        }
    };

    // Saves the display preferences of the signed-in user.
    const handleSavePreferences = async () => {
        setIsSavingPreferences(true);
        try {
            // Saved on the server first, so a failure is reported instead of only changing this browser.
            if (hasLanguageChange) {
                await updateLanguagePreference(languagePreference);
                setLanguagePreference(languagePreference, { sync: false });
            }
            if (themePreference !== null) {
                if (authEnabled) await updateThemePreference(themePreference);
                setTheme(themePreference);
                setThemePreference(null);
            }
            if (!metricsSidebarSource && hasMetricsSidebarChange) {
                const payload = await updateMetricsSidebarPreference({ visible: metricsSidebarVisible });
                setConfig((current) => current ? {
                    ...current,
                    metrics_sidebar_visible: payload.metrics_sidebar_visible,
                } : current);
                window.dispatchEvent(new Event(METRICS_SIDEBAR_PREFERENCE_EVENT));
            }
            if (!allowlistsSidebarSource && hasAllowlistsSidebarChange) {
                const payload = await updateAllowlistsSidebarPreference({ visible: allowlistsSidebarVisible });
                setConfig((current) => current ? {
                    ...current,
                    allowlists_sidebar_visible: payload.allowlists_sidebar_visible,
                } : current);
                window.dispatchEvent(new Event(ALLOWLISTS_SIDEBAR_PREFERENCE_EVENT));
            }
            if (!statisticsSidebarSource && hasStatisticsSidebarChange) {
                const payload = await updateStatisticsSidebarPreference({ visible: statisticsSidebarVisible });
                setConfig((current) => current ? {
                    ...current,
                    statistics_sidebar_visible: payload.statistics_sidebar_visible,
                } : current);
                window.dispatchEvent(new Event(STATISTICS_SIDEBAR_PREFERENCE_EVENT));
            }
            if (hasLanguageChange) {
                await loadLanguageResources(resolveLanguagePreference(languagePreference)).catch(() => undefined);
            }
            showToast(getSettingsSavedMessage(), "success");
        } catch (error) {
            console.error("Failed to save preferences", error);
            showToast(t("pages.settings.failedToSaveSettings"), "danger");
        } finally {
            setIsSavingPreferences(false);
        }
    };

    const handleSaveBranding = async () => {
        setIsSavingBranding(true);
        try {
            if (hasAppNameChange) {
                try {
                    setBranding(await updateAppName(appNameValue));
                    setAppNameDraft(null);
                } catch (error) {
                    console.error("Failed to save application name", error);
                    showToast(error instanceof Error ? error.message : t("pages.settings.failedToSaveAppName"), "danger");
                    return;
                }
            }
            if (fontValue !== brandingFont) {
                try {
                    setBranding(await updateAppFont(fontValue));
                    setFontDraft(null);
                } catch (error) {
                    console.error("Failed to save font", error);
                    showToast(error instanceof Error ? error.message : t("pages.settings.failedToSaveFont"), "danger");
                    return;
                }
            }
            if (!sameTheme(themeValue, brandingTheme)) {
                try {
                    setBranding(await updateAppTheme(themeValue));
                    setThemeDraft(null);
                } catch (error) {
                    console.error("Failed to save colors", error);
                    showToast(error instanceof Error ? error.message : t("pages.settings.failedToSaveColors"), "danger");
                    return;
                }
            }
            showToast(t("pages.settings.settingsSaved"), "success");
        } finally {
            setIsSavingBranding(false);
        }
    };

    const handleLogoSelected = async (event: ChangeEvent<HTMLInputElement>, variant: AppLogoVariant) => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        if (file.type && !ACCEPTED_APP_LOGO_TYPES.includes(file.type)) {
            showToast(t("pages.settings.logoUnsupportedType"), "danger");
            return;
        }
        if (file.size > MAX_APP_LOGO_BYTES) {
            showToast(t("pages.settings.logoTooLarge", { size: maxLogoSize }), "danger");
            return;
        }

        setUpdatingLogo(variant);
        try {
            setBranding(await uploadAppLogo(file, variant));
            showToast(t(variant === "dark" ? "pages.settings.darkLogoUpdated" : "pages.settings.logoUpdated"), "success");
        } catch (error) {
            console.error("Failed to upload logo", error);
            showToast(error instanceof Error ? error.message : t("pages.settings.failedToUpdateLogo"), "danger");
        } finally {
            setUpdatingLogo(null);
        }
    };

    const handleResetLogo = async (variant: AppLogoVariant) => {
        setUpdatingLogo(variant);
        try {
            setBranding(await resetAppLogo(variant));
            showToast(t(variant === "dark" ? "pages.settings.darkLogoRemoved" : "pages.settings.logoReset"), "success");
        } catch (error) {
            console.error("Failed to reset logo", error);
            showToast(error instanceof Error ? error.message : t("pages.settings.failedToUpdateLogo"), "danger");
        } finally {
            setUpdatingLogo(null);
        }
    };

    const logoButtonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800";
    const renderLogoField = (variant: AppLogoVariant) => {
        const dark = variant === "dark";
        const inputRef = dark ? darkLogoInputRef : logoInputRef;
        const customUrl = dark ? logoDarkUrl : logoUrl;
        return (
            <div
                className="space-y-2"
                role="group"
                aria-labelledby={`settings-logo-${variant}-label`}
                data-testid={`settings-logo-${variant}`}
            >
                <span id={`settings-logo-${variant}-label`} className={labelClass}>
                    {t(dark ? "pages.settings.darkLogo" : "pages.settings.logo")}
                </span>
                <div className="flex items-center gap-4">
                    {/* Fixed light and dark tiles show each logo on the background it is used on. */}
                    <div className={`flex h-16 w-16 shrink-0 items-center justify-center rounded-lg border ${dark ? "border-gray-700 bg-gray-900" : "border-gray-200 bg-gray-50"}`}>
                        <AppLogo
                            variant={variant}
                            alt={t(dark ? "pages.settings.darkLogoAlt" : "components.sidebar.logoAlt", { appName })}
                            className="h-12 w-12"
                        />
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <input
                            ref={inputRef}
                            type="file"
                            accept={ACCEPTED_APP_LOGO_TYPES.join(',')}
                            onChange={(event) => void handleLogoSelected(event, variant)}
                            className="hidden"
                            data-testid={dark ? "settings-dark-logo-input" : "settings-logo-input"}
                        />
                        <button
                            type="button"
                            onClick={() => inputRef.current?.click()}
                            disabled={!canManageSettings || updatingLogo !== null}
                            className={logoButtonClass}
                        >
                            <Upload className="h-4 w-4" />
                            {t("pages.settings.uploadLogo")}
                        </button>
                        {customUrl && (
                            <button
                                type="button"
                                onClick={() => void handleResetLogo(variant)}
                                disabled={!canManageSettings || updatingLogo !== null}
                                className={logoButtonClass}
                            >
                                <RotateCcw className="h-4 w-4" />
                                {t(dark ? "pages.settings.removeLogo" : "pages.settings.resetLogo")}
                            </button>
                        )}
                    </div>
                </div>
                <p className="text-xs text-gray-500 dark:text-gray-400">
                    {dark ? t("pages.settings.darkLogoHelp") : t("pages.settings.logoHelp", { size: maxLogoSize })}
                </p>
            </div>
        );
    };

    const openPasskeyModal = () => {
        setPasskeyName(t('pages.settings.passkeyNameDefault'));
        setPasskeyModalOpen(true);
    };

    const closePasskeyModal = () => {
        if (isRegisteringPasskey) return;
        setPasskeyModalOpen(false);
    };

    const registerPasskey = async () => {
        setIsRegisteringPasskey(true);
        try {
            if (!window.isSecureContext || !navigator.credentials) {
                throw new Error('Passkeys require HTTPS or localhost');
            }
            const name = passkeyName.trim() || null;
            const optionsResponse = await sessionFetch(apiUrl('/api/auth/webauthn/register/options'), { method: 'POST' });
            if (!optionsResponse.ok) throw new Error('Failed to start passkey registration');
            const options = toPublicKeyCredentialCreationOptions(await optionsResponse.json() as Record<string, unknown>);
            const credential = await navigator.credentials.create({ publicKey: options }) as PublicKeyCredential | null;
            if (!credential) throw new Error('No passkey credential returned');

            const verifyResponse = await sessionFetch(apiUrl('/api/auth/webauthn/register/verify'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(serializeRegistrationCredential(credential, name)),
            });
            if (!verifyResponse.ok) {
                const payload = await verifyResponse.json().catch(() => ({})) as { error?: string };
                throw new Error(payload.error || 'Failed to register passkey');
            }
            const listResponse = await sessionFetch(apiUrl('/api/auth/passkeys'));
            const payload = await listResponse.json() as { passkeys: PasskeySummary[] };
            setPasskeys(payload.passkeys);
            setPasskeyModalOpen(false);
            showToast(t("pages.settings.passkeyRegistered"), "success");
        } catch (error) {
            console.error("Failed to register passkey", error);
            showToast(t("pages.settings.failedToRegisterPasskey"), "danger");
        } finally {
            setIsRegisteringPasskey(false);
        }
    };

    const removePasskey = async (id: number) => {
        const response = await sessionFetch(apiUrl(`/api/auth/passkeys/${id}`), { method: 'DELETE' });
        if (!response.ok) {
            console.error("Failed to remove passkey");
            showToast(t("pages.settings.failedToRemovePasskey"), "danger");
            return;
        }
        setPasskeys((current) => current.filter((passkey) => passkey.id !== id));
        showToast(t("pages.settings.passkeyRemoved"), "success");
    };

    const openTotpModal = async () => {
        setTotpModalOpen(true);
        setTotpCode('');
        setTotpSecret('');
        setTotpOtpAuthUrl('');
        setTotpDisablePassword('');
        if (authSettings?.totpEnabled) return;

        setIsLoadingTotpSetup(true);
        try {
            const response = await sessionFetch(apiUrl('/api/auth/totp/setup'), { method: 'POST' });
            const payload = await response.json().catch(() => ({})) as { error?: string; secret?: string; otpauthUrl?: string };
            if (!response.ok || !payload.secret || !payload.otpauthUrl) {
                throw new Error(payload.error || t("pages.settings.failedToStartTotpSetup"));
            }
            setTotpSecret(payload.secret);
            setTotpOtpAuthUrl(payload.otpauthUrl);
        } catch (error) {
            console.error("Failed to start TOTP setup", error);
            setTotpModalOpen(false);
            showToast(error instanceof Error ? error.message : t("pages.settings.failedToStartTotpSetup"), "danger");
        } finally {
            setIsLoadingTotpSetup(false);
        }
    };

    const closeTotpModal = () => {
        if (isSavingTotp) return;
        setTotpModalOpen(false);
    };

    const enableTotp = async () => {
        setIsSavingTotp(true);
        try {
            const response = await sessionFetch(apiUrl('/api/auth/totp/enable'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code: totpCode }),
            });
            const payload = await response.json().catch(() => ({})) as { error?: string; totpEnabled?: boolean };
            if (!response.ok) {
                throw new Error(payload.error || t("pages.settings.failedToEnableTotp"));
            }
            setAuthSettings((current) => current ? { ...current, totpEnabled: payload.totpEnabled ?? true } : current);
            setTotpModalOpen(false);
            showToast(t("pages.settings.totpEnabled"), "success");
        } catch (error) {
            console.error("Failed to enable TOTP", error);
            showToast(error instanceof Error ? error.message : t("pages.settings.failedToEnableTotp"), "danger");
        } finally {
            setIsSavingTotp(false);
        }
    };

    const disableTotp = async () => {
        setIsSavingTotp(true);
        try {
            const response = await sessionFetch(apiUrl('/api/auth/totp'), {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ currentPassword: totpDisablePassword, code: totpCode }),
            }, { ignoredUnauthorizedErrors: ['Current password is incorrect'] });
            const payload = await response.json().catch(() => ({})) as { error?: string; totpEnabled?: boolean };
            if (!response.ok) {
                throw new Error(payload.error || t("pages.settings.failedToDisableTotp"));
            }
            setAuthSettings((current) => current ? { ...current, totpEnabled: payload.totpEnabled ?? false } : current);
            setTotpModalOpen(false);
            showToast(t("pages.settings.totpDisabled"), "success");
        } catch (error) {
            console.error("Failed to disable TOTP", error);
            showToast(error instanceof Error ? error.message : t("pages.settings.failedToDisableTotp"), "danger");
        } finally {
            setIsSavingTotp(false);
        }
    };

    const copyTotpValue = async (value: string) => {
        if (!navigator.clipboard || !value) return;
        await navigator.clipboard.writeText(value);
        showToast(t("pages.settings.copied"), "success");
    };

    const changePassword = async () => {
        if (passwordForm.newPassword !== passwordForm.confirmPassword) {
            console.error('New passwords do not match.');
            showToast(t("pages.settings.passwordsDoNotMatch"), "danger");
            return;
        }
        if (passwordForm.newPassword === passwordForm.currentPassword) {
            showToast(t("pages.settings.newPasswordMustDiffer"), "danger");
            return;
        }
        const response = await sessionFetch(apiUrl('/api/auth/change-password'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                currentPassword: passwordForm.currentPassword,
                newPassword: passwordForm.newPassword,
            }),
        }, { ignoredUnauthorizedErrors: ['Current password is incorrect'] });
        const payload = await response.json().catch(() => ({})) as { error?: string };
        if (!response.ok) {
            console.error(payload.error || 'Failed to change password');
            showToast(payload.error || t("pages.settings.failedToChangePassword"), "danger");
            return;
        }
        setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
        showToast(t("pages.settings.passwordChanged"), "success");
    };

    // Saves the password login setting and the OIDC settings in one request, so the server
    // validates disabling password login against the OIDC settings being saved.
    const saveAuthSettings = async () => {
        setIsSavingAuth(true);
        const passwordLoginChanged = !passwordLoginManaged && disablePasswordLogin !== authSettings?.disablePasswordLogin;
        const scopes = serializeSpaceSeparatedList(oidcForm.scopes);
        const adminGroups = serializeCsvList(oidcForm.adminGroups);
        const operatorGroups = serializeCsvList(oidcForm.operatorGroups);
        const readOnlyGroups = serializeCsvList(oidcForm.readOnlyGroups);
        try {
            const response = await sessionFetch(apiUrl('/api/auth/settings'), {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                // The server rejects settings that the application config locks.
                body: JSON.stringify({
                    ...(passwordLoginChanged ? { disablePasswordLogin } : {}),
                    ...Object.fromEntries(Object.entries({
                        oidcIssuerUrl: oidcForm.issuerUrl,
                        oidcClientId: oidcForm.clientId,
                        oidcClientSecret: oidcForm.clientSecret,
                        oidcScope: scopes,
                        oidcGroupsClaim: oidcForm.groupsClaim,
                        oidcAdminGroups: adminGroups,
                        oidcOperatorGroups: operatorGroups,
                        oidcReadOnlyGroups: readOnlyGroups,
                        oidcUnmatchedRole: oidcForm.unmatchedRole,
                        oidcEndSession: oidcForm.endSession,
                        oidcBackchannelLogout: oidcForm.backchannelLogout,
                        oidcAutoLogin: oidcForm.autoLogin,
                        oidcAutoLinkUsername: oidcForm.autoLinkUsername,
                    } satisfies Record<OidcSetting, unknown>).filter(([setting]) => !isOidcManaged(setting as OidcSetting))),
                }),
            });
            const payload = await response.json().catch(() => ({})) as {
                error?: string;
                oidcError?: string;
                settings?: Partial<AuthSettings>;
            };
            if (!response.ok) {
                console.error(payload.error || 'Failed to save authentication settings');
                showToast(payload.error || t("pages.settings.failedToSaveSettings"), "danger");
                return;
            }
            const savedDisablePasswordLogin = payload.settings?.disablePasswordLogin ?? disablePasswordLogin;
            setAuthSettings((current) => current ? {
                ...current,
                ...(payload.settings?.passwordLoginFallback !== undefined ? { passwordLoginFallback: payload.settings.passwordLoginFallback } : {}),
                disablePasswordLogin: savedDisablePasswordLogin,
                oidcIssuerUrl: oidcForm.issuerUrl.trim(),
                oidcClientId: oidcForm.clientId.trim(),
                hasOidcClientSecret: Boolean(oidcForm.clientSecret.trim()) || current.hasOidcClientSecret,
                oidcScope: payload.settings?.oidcScope ?? (scopes || DEFAULT_OIDC_SCOPE),
                oidcGroupsClaim: oidcForm.groupsClaim.trim() || 'groups',
                oidcAdminGroups: adminGroups,
                oidcOperatorGroups: operatorGroups,
                oidcReadOnlyGroups: readOnlyGroups,
                oidcUnmatchedRole: oidcForm.unmatchedRole,
                oidcEndSession: oidcForm.endSession,
                oidcBackchannelLogout: oidcForm.backchannelLogout,
                oidcAutoLogin: oidcForm.autoLogin,
                oidcAutoLoginActive: payload.settings?.oidcAutoLoginActive ?? current.oidcAutoLoginActive,
                oidcAutoLinkUsername: oidcForm.autoLinkUsername,
            } : current);
            setDisablePasswordLogin(savedDisablePasswordLogin);
            setOidcForm((current) => ({ ...current, clientSecret: '' }));
            if (passwordLoginChanged) {
                await refreshAuth();
            }
            if (payload.oidcError) {
                console.error(`OIDC settings saved, but discovery failed: ${payload.oidcError}`);
                showToast(t("pages.settings.oidcSettingsSavedButDiscoveryFailed", { error: payload.oidcError }), "danger");
            } else {
                showToast(t("pages.settings.settingsSaved"), "success");
            }
        } catch (error) {
            console.error("Failed to save authentication settings", error);
            showToast(t("pages.settings.failedToSaveSettings"), "danger");
        } finally {
            setIsSavingAuth(false);
        }
    };

    const addScenario = () => {
        const scenario = scenarioDraft.trim();
        if (!scenario) return;
        if (!isValidDecisionScenario(scenario)) {
            showToast(t("pages.settings.manualDecisionScenarioInvalid", { scenario }), "danger");
            return;
        }
        if (!lockedScenarios.includes(scenario) && !customScenarios.includes(scenario)) {
            setCustomScenarios((current) => [...current, scenario]);
        }
        setScenarioDraft('');
    };

    const addOidcListItem = (field: 'scopes' | 'adminGroups' | 'operatorGroups' | 'readOnlyGroups') => {
        const draft = oidcListDrafts[field].trim();
        if (!draft) return;
        const items = field === 'scopes' ? parseSpaceSeparatedList(draft) : [draft];

        setOidcForm((current) => {
            const nextItems = items.filter((item) => !current[field].includes(item));
            if (nextItems.length === 0) return current;
            return { ...current, [field]: [...current[field], ...nextItems] };
        });
        setOidcListDrafts((current) => ({ ...current, [field]: '' }));
    };

    const removeOidcListItem = (field: 'scopes' | 'adminGroups' | 'operatorGroups' | 'readOnlyGroups', item: string) => {
        setOidcForm((current) => ({
            ...current,
            [field]: current[field].filter((candidate) => candidate !== item),
        }));
    };

    if (isLoading) {
        return (
            <div className="flex justify-center py-16">
                <span className="h-6 w-6 animate-spin rounded-full border-2 border-primary-500 border-t-transparent" />
            </div>
        );
    }

    return (
        <div className="space-y-6">
            <Tabs
                idPrefix="settings"
                label={t("components.sidebar.nav.settings")}
                tabs={settingsTabs}
                value={activeTab}
                onChange={selectTab}
            />

            {activeTab === 'account' && (
                <TabPanel idPrefix="settings" id="account" className="space-y-6">
                    <Card>
                        <CardHeader>
                            <CardTitle>{t("pages.settings.preferences")}</CardTitle>
                            {authEnabled && <CardDescription>{t("pages.settings.preferencesDescription")}</CardDescription>}
                        </CardHeader>
                        <CardContent>
                            <div className="grid gap-6 md:grid-cols-6">
                                <div className="min-w-0 space-y-2 md:col-span-3">
                                    <label htmlFor="settings-language" className={labelClass}>
                                        {t("pages.settings.language")}
                                    </label>
                                    <select
                                        id="settings-language"
                                        value={languagePreference}
                                        onChange={(event) => setLanguagePreferenceValue(event.target.value as LanguagePreference)}
                                        className={inputClass}
                                    >
                                        <option value={BROWSER_LANGUAGE_SETTING}>
                                            {t("pages.settings.browserDefaultLanguage", { language: t(getLanguageLabelKey(browserLanguage)) })}
                                        </option>
                                        {SUPPORTED_LANGUAGES.map((language) => (
                                            <option key={language.code} value={language.code}>
                                                {t(language.labelKey)}
                                            </option>
                                        ))}
                                    </select>
                                    <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.languageHelp")}</p>
                                </div>

                                <div className="min-w-0 space-y-2 md:col-span-3">
                                    <label htmlFor="settings-theme" className={labelClass}>
                                        {t("pages.settings.theme")}
                                    </label>
                                    <select
                                        id="settings-theme"
                                        value={themePreference ?? savedTheme}
                                        onChange={(event) => setThemePreference(event.target.value as ThemeMode)}
                                        disabled={isSavingPreferences}
                                        className={inputClass}
                                    >
                                        <option value="system">{t("pages.settings.systemMode")}</option>
                                        <option value="light">{t("pages.settings.lightMode")}</option>
                                        <option value="dark">{t("pages.settings.darkMode")}</option>
                                    </select>
                                    <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.themeHelp")}</p>
                                </div>

                                <div className="flex items-start gap-4 md:col-span-2 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
                                    <Switch
                                        id="settings-metrics-sidebar"
                                        checked={metricsSidebarVisible}
                                        onCheckedChange={setMetricsSidebarVisible}
                                        disabled={isSavingPreferences || Boolean(metricsSidebarSource)}
                                    />
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-1.5">
                                            <label htmlFor="settings-metrics-sidebar" className={labelClass}>
                                                {t("pages.settings.showMetricsInSidebar")}
                                            </label>
                                            {renderManagedLock(metricsSidebarSource)}
                                        </div>
                                        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                            {t("pages.settings.showMetricsInSidebarHelp")}
                                        </p>
                                    </div>
                                </div>

                                <div className="flex items-start gap-4 md:col-span-2 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
                                    <Switch
                                        id="settings-allowlists-sidebar"
                                        checked={allowlistsSidebarVisible}
                                        onCheckedChange={setAllowlistsSidebarVisible}
                                        disabled={isSavingPreferences || Boolean(allowlistsSidebarSource)}
                                    />
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-1.5">
                                            <label htmlFor="settings-allowlists-sidebar" className={labelClass}>
                                                {t("pages.settings.showAllowlistsInSidebar")}
                                            </label>
                                            {renderManagedLock(allowlistsSidebarSource)}
                                        </div>
                                        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                            {t("pages.settings.showAllowlistsInSidebarHelp")}
                                        </p>
                                    </div>
                                </div>

                                <div className="flex items-start gap-4 md:col-span-2 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
                                    <Switch
                                        id="settings-statistics-sidebar"
                                        checked={statisticsSidebarVisible}
                                        onCheckedChange={setStatisticsSidebarVisible}
                                        disabled={isSavingPreferences || Boolean(statisticsSidebarSource)}
                                    />
                                    <div className="min-w-0">
                                        <div className="flex items-center gap-1.5">
                                            <label htmlFor="settings-statistics-sidebar" className={labelClass}>
                                                {t("pages.settings.showStatisticsInSidebar")}
                                            </label>
                                            {renderManagedLock(statisticsSidebarSource)}
                                        </div>
                                        <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                            {t("pages.settings.showStatisticsInSidebarHelp")}
                                        </p>
                                    </div>
                                </div>
                            </div>

                            <div className="mt-6 flex justify-start">
                                <button
                                    type="button"
                                    onClick={() => void handleSavePreferences()}
                                    disabled={isSavingPreferences}
                                    className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                                >
                                    <Save className="h-4 w-4" />
                                    {isSavingPreferences ? t("common.saving") : t("common.save")}
                                </button>
                            </div>
                        </CardContent>
                    </Card>

                    {authEnabled && (
                        <Card>
                            <CardHeader>
                                <CardTitle>{t("pages.settings.signInAndSecurity")}</CardTitle>
                                <CardDescription>{t("pages.settings.signInAndSecurityDescription")}</CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-8">
                                <div className="space-y-4">
                                    <div>
                                        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("pages.settings.password")}</h4>
                                        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
                                            {canChangePassword
                                                ? t("pages.settings.accountPasswordDescription")
                                                : authSettings?.hasPassword
                                                    ? t("pages.settings.passwordChangeRequiresPasswordLogin")
                                                    : t("pages.settings.passwordManagedByProvider")}
                                        </p>
                                    </div>
                                    {canChangePassword && (
                                        <div className="grid gap-4 lg:grid-cols-3">
                                            <div className="space-y-2">
                                                <label htmlFor="current-password" className={labelClass}>{t("pages.settings.currentPassword")}</label>
                                                <input
                                                    id="current-password"
                                                    type="password"
                                                    value={passwordForm.currentPassword}
                                                    onChange={(event) => setPasswordForm((current) => ({ ...current, currentPassword: event.target.value }))}
                                                    className={inputClass}
                                                />
                                            </div>
                                            <div className="space-y-2">
                                                <label htmlFor="new-password" className={labelClass}>{t("pages.settings.newPassword")}</label>
                                                <input
                                                    id="new-password"
                                                    type="password"
                                                    value={passwordForm.newPassword}
                                                    onChange={(event) => setPasswordForm((current) => ({ ...current, newPassword: event.target.value }))}
                                                    className={inputClass}
                                                />
                                            </div>
                                            <div className="space-y-2">
                                                <label htmlFor="confirm-password" className={labelClass}>{t("pages.settings.confirmPassword")}</label>
                                                <input
                                                    id="confirm-password"
                                                    type="password"
                                                    value={passwordForm.confirmPassword}
                                                    onChange={(event) => setPasswordForm((current) => ({ ...current, confirmPassword: event.target.value }))}
                                                    className={inputClass}
                                                />
                                            </div>
                                            <div className="lg:col-span-3">
                                                <button
                                                    type="button"
                                                    onClick={() => void changePassword()}
                                                    className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700"
                                                >
                                                    <Save className="h-4 w-4" />
                                                    {t("pages.settings.changePassword")}
                                                </button>
                                            </div>
                                        </div>
                                    )}

                                    {canChangePassword && (
                                        <div className="space-y-3">
                                            <div>
                                                <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-gray-900 dark:text-gray-100">
                                                    <span>{t("pages.settings.totpTitle")}</span>
                                                    <Badge variant={authSettings?.totpEnabled ? "success" : "secondary"}>
                                                        {authSettings?.totpEnabled ? t("common.enabled") : t("common.disabled")}
                                                    </Badge>
                                                </div>
                                                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                                    {authSettings?.totpEnabled ? t("pages.settings.totpEnabledDescription") : t("pages.settings.totpDescription")}
                                                </p>
                                            </div>
                                            <button
                                                type="button"
                                                onClick={() => void openTotpModal()}
                                                disabled={isLoadingTotpSetup}
                                                className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                                            >
                                                <QrCode className="h-4 w-4" />
                                                {authSettings?.totpEnabled ? t("pages.settings.manageTotp") : t("pages.settings.setupTotp")}
                                            </button>
                                        </div>
                                    )}
                                </div>

                                {authSettings?.passkeysAvailable !== false && (
                                <div className="space-y-4 border-t border-gray-200 pt-6 dark:border-gray-700">
                                    <div>
                                        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("pages.settings.passkeys")}</h4>
                                        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("pages.settings.passkeysDescription")}</p>
                                    </div>
                                    <div className="space-y-3">
                                        {passkeys.length === 0 ? (
                                            <p className="text-sm text-gray-500 dark:text-gray-400">{t("pages.settings.noPasskeys")}</p>
                                        ) : (
                                            passkeys.map((passkey) => (
                                                <div
                                                    key={passkey.id}
                                                    className="flex items-center justify-between gap-3 rounded-lg border border-gray-200 bg-gray-50 px-3 py-2 dark:border-gray-700 dark:bg-gray-900/50"
                                                >
                                                    <div className="min-w-0">
                                                        <p className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">
                                                            {passkey.name || t("pages.settings.passkey")}
                                                        </p>
                                                        <p className="text-xs text-gray-500">
                                                            {t("pages.settings.passkeyAdded", { date: formatDate(passkey.createdAt) })}
                                                        </p>
                                                    </div>
                                                    <button
                                                        type="button"
                                                        onClick={() => void removePasskey(passkey.id)}
                                                        className="rounded-md p-2 text-red-600 transition-colors hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
                                                        aria-label={t("pages.settings.removePasskey")}
                                                        title={t("pages.settings.removePasskey")}
                                                    >
                                                        <Trash2 className="h-4 w-4" />
                                                    </button>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                    <button
                                        type="button"
                                        onClick={openPasskeyModal}
                                        className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700"
                                    >
                                        <KeyRound className="h-4 w-4" />
                                        {t("pages.settings.registerNewPasskey")}
                                    </button>
                                </div>
                                )}
                            </CardContent>
                        </Card>
                    )}

                    {authEnabled && <OidcLinkSettings inputClass={inputClass} labelClass={labelClass} showToast={showToast} />}
                    {authEnabled && <TelegramLinkSettings inputClass={inputClass} labelClass={labelClass} showToast={showToast} />}
                </TabPanel>
            )}

            {activeTab === 'general' && (
                <TabPanel idPrefix="settings" id="general">
                    <Card>
                        <CardHeader>
                            <CardTitle>{t("pages.settings.general")}</CardTitle>
                            <CardDescription>{t("pages.settings.generalSettingsDescription")}</CardDescription>
                        </CardHeader>
                        <CardContent>
                            <div className="grid gap-6 xl:grid-cols-2">
                                <div className="space-y-2">
                                    <div className="flex items-center gap-1.5">
                                        <label htmlFor="settings-refresh" className={labelClass}>
                                            {t("pages.settings.refreshInterval")}
                                        </label>
                                        {renderManagedLock(refreshIntervalSource)}
                                    </div>
                                    <select
                                        id="settings-refresh"
                                        value={refreshInterval}
                                        onChange={(event) => setRefreshInterval(Number(event.target.value))}
                                        disabled={!canManageSettings || isSaving || Boolean(refreshIntervalSource)}
                                        className={inputClass}
                                    >
                                        {refreshOptions.map((option) => (
                                            <option key={option.value} value={option.value}>
                                                {option.label}
                                            </option>
                                        ))}
                                    </select>
                                    <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.refreshHelp")}</p>
                                </div>

                                <div className="space-y-2">
                                    <div className="flex items-start gap-4 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
                                        <Switch
                                            id="settings-manual-refresh"
                                            checked={manualRefreshEnabled}
                                            onCheckedChange={setManualRefreshEnabled}
                                            disabled={!canManageSettings || isSaving || Boolean(manualRefreshSource)}
                                        />
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-1.5">
                                                <label htmlFor="settings-manual-refresh" className={labelClass}>
                                                    {t("pages.settings.enableManualRefresh")}
                                                </label>
                                                {renderManagedLock(manualRefreshSource)}
                                            </div>
                                            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                                {t("pages.settings.enableManualRefreshHelp")}
                                            </p>
                                        </div>
                                    </div>
                                </div>

                                <div className="space-y-2">
                                    <div className="flex items-start gap-4 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
                                        <Switch
                                            id="settings-ip-inspector"
                                            checked={ipInspectorEnabled}
                                            onCheckedChange={setIpInspectorEnabled}
                                            disabled={!canManageSettings || isSaving || Boolean(ipInspectorSource)}
                                        />
                                        <div className="min-w-0">
                                            <div className="flex items-center gap-1.5">
                                                <label htmlFor="settings-ip-inspector" className={labelClass}>
                                                    {t("pages.settings.enableIpInspector")}
                                                </label>
                                                {renderManagedLock(ipInspectorSource)}
                                            </div>
                                            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                                {t("pages.settings.enableIpInspectorHelp")}
                                            </p>
                                        </div>
                                    </div>
                                </div>
                            </div>

                            <div className="mt-6 border-t border-gray-200 pt-6 dark:border-gray-700">
                                <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("pages.settings.manualDecisions")}</h3>
                                <p className="mt-1 mb-4 text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.manualDecisionsDescription")}</p>
                                <div className="mb-6 max-w-xs space-y-2">
                                    <div className="flex items-center gap-1.5">
                                        <label htmlFor="settings-manual-decision-default-duration" className={labelClass}>
                                            {t("pages.settings.manualDecisionDefaultDuration")}
                                        </label>
                                        {renderManagedLock(defaultDecisionDurationSource)}
                                    </div>
                                    <input
                                        id="settings-manual-decision-default-duration"
                                        type="text"
                                        inputMode="text"
                                        autoComplete="off"
                                        spellCheck={false}
                                        value={defaultDecisionDuration}
                                        onChange={(event) => setDefaultDecisionDuration(event.target.value)}
                                        disabled={!canManageSettings || isSaving || Boolean(defaultDecisionDurationSource)}
                                        placeholder={DEFAULT_MANUAL_DECISION_DURATION}
                                        aria-invalid={defaultDecisionDurationBlocksSave}
                                        aria-describedby="settings-manual-decision-default-duration-help"
                                        className={`${inputClass}${defaultDecisionDurationBlocksSave ? " border-red-500 focus:ring-red-500 dark:border-red-500" : ""}`}
                                    />
                                    <p
                                        id="settings-manual-decision-default-duration-help"
                                        className={`text-xs ${defaultDecisionDurationBlocksSave ? "text-red-600 dark:text-red-400" : "text-gray-500 dark:text-gray-400"}`}
                                    >
                                        {t(defaultDecisionDurationBlocksSave
                                            ? "pages.settings.manualDecisionDefaultDurationInvalid"
                                            : "pages.settings.manualDecisionDefaultDurationHelp")}
                                    </p>
                                </div>
                                <GroupListEditor
                                    id="settings-manual-decision-scenarios"
                                    label={t("pages.settings.manualDecisionScenarios")}
                                    groups={[...lockedScenarios, ...customScenarios]}
                                    draft={scenarioDraft}
                                    onDraftChange={setScenarioDraft}
                                    onAdd={addScenario}
                                    onRemove={(scenario) => setCustomScenarios((current) => current.filter((candidate) => candidate !== scenario))}
                                    canRemove={(scenario) => !lockedScenarios.includes(scenario)}
                                    disabled={!canManageSettings || isSaving}
                                    placeholder="custom/abuse-report"
                                    addLabel={t("pages.settings.addGroup")}
                                    emptyLabel=""
                                    removeLabel={(scenario) => t("pages.settings.removeManualDecisionScenario", { scenario })}
                                    labelClass={labelClass}
                                />
                                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.manualDecisionScenariosHelp")}</p>
                            </div>

                            {config?.instances?.some((instance) => Object.keys(instance.sync_overrides || {}).length > 0) && (
                                <div className="mt-6 rounded-lg border border-gray-200 bg-gray-50 p-4 dark:border-gray-700 dark:bg-gray-900/40">
                                    <h3 className="text-sm font-semibold text-gray-900 dark:text-gray-100">Per-instance configuration overrides</h3>
                                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                        These values come from the startup YAML file, take precedence over global settings, and are read-only until the process restarts.
                                    </p>
                                    <div className="mt-4 grid gap-3 md:grid-cols-2">
                                        {config.instances.filter((instance) => Object.keys(instance.sync_overrides || {}).length > 0).map((instance) => (
                                            <div key={instance.id} className="rounded-md border border-gray-200 bg-white p-3 dark:border-gray-700 dark:bg-gray-800">
                                                <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{instance.name}</p>
                                                <dl className="mt-2 space-y-1 text-xs text-gray-600 dark:text-gray-300">
                                                    {Object.entries(instance.sync_overrides || {}).map(([key, value]) => (
                                                        <div key={key} className="flex justify-between gap-4">
                                                            <dt className="font-mono">{key}</dt>
                                                            <dd className="font-mono text-right">{String(value)}</dd>
                                                        </div>
                                                    ))}
                                                </dl>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            )}

                            <div className="mt-6 flex justify-start">
                                <button
                                    type="button"
                                    onClick={() => void handleSave()}
                                    disabled={isSaving || defaultDecisionDurationBlocksSave}
                                    className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                                >
                                    <Save className="h-4 w-4" />
                                    {isSaving ? t("common.saving") : t("common.save")}
                                </button>
                            </div>
                        </CardContent>
                    </Card>
                    {config?.statistics && (
                        <StatisticsSettings
                            initial={config.statistics}
                            inputClass={inputClass}
                            labelClass={labelClass}
                            renderManagedLock={renderManagedLock}
                            showToast={showToast}
                            disabled={!canManageSettings}
                        />
                    )}
                    {config && (
                        <DangerZoneSettings
                            canDeleteCache={config.permissions?.can_manage_enforcement !== false}
                            canDeleteStatistics={canManageSettings}
                            showStatistics={Boolean(config.statistics)}
                            showToast={showToast}
                        />
                    )}
                </TabPanel>
            )}

            {activeTab === 'authentication' && (
                <TabPanel idPrefix="settings" id="authentication">
                    {!authEnabled && (
                        <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-100">
                            <LockKeyhole className="mt-0.5 h-4 w-4 shrink-0" />
                            <span>{t("pages.settings.authDisabledHint")}</span>
                        </div>
                    )}

                    {authEnabled && (
                        <Card>
                            <CardHeader>
                                <CardTitle>{t("pages.settings.authentication")}</CardTitle>
                                <CardDescription>{t("pages.settings.authenticationSettingsDescription")}</CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-8">
                                <div className="space-y-4">
                                    <div>
                                        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("pages.settings.passwordLogin")}</h4>
                                        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("pages.settings.passwordLoginDescription")}</p>
                                    </div>
                                    <div className="space-y-4">
                                        <label className="flex items-start gap-3 text-sm text-gray-700 dark:text-gray-200">
                                            <input
                                                type="checkbox"
                                                checked={disablePasswordLogin}
                                                onChange={(event) => setDisablePasswordLogin(event.target.checked)}
                                                disabled={!canManageAuthSettings || passwordLoginManaged || isSavingAuth}
                                                className="mt-1 h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                                            />
                                            <span>
                                                <span className="flex items-center gap-1.5 font-medium">
                                                    {t("pages.settings.disablePasswordLogin")}
                                                    {renderManagedLock(authSettings?.managedSettings?.disablePasswordLogin)}
                                                </span>
                                                <span className="block text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.disablePasswordLoginDescription")}</span>
                                                {authSettings?.passwordLoginFallback && (
                                                    <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">{t("pages.settings.passwordLoginFallback")}</span>
                                                )}
                                            </span>
                                        </label>
                                    </div>
                                </div>

                                <div className="space-y-4 border-t border-gray-200 pt-6 dark:border-gray-700">
                                    <div>
                                        <h4 className="text-sm font-semibold text-gray-900 dark:text-gray-100">{t("pages.settings.oidcSso")}</h4>
                                        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t("pages.settings.oidcDescription")}</p>
                                    </div>
                                    <div className="grid gap-4 lg:grid-cols-2">
                                        <div className="space-y-2 lg:col-span-2">
                                            <div className="flex items-center gap-1.5">
                                                <label htmlFor="oidc-issuer" className={labelClass}>{t("pages.settings.oidcIssuerUrl")}</label>
                                                {renderManagedLock(authSettings?.managedSettings?.oidcIssuerUrl)}
                                            </div>
                                            <input
                                                id="oidc-issuer"
                                                value={oidcForm.issuerUrl}
                                                onChange={(event) => setOidcForm((current) => ({ ...current, issuerUrl: event.target.value }))}
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcIssuerUrl')}
                                                className={inputClass}
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <div className="flex items-center gap-1.5">
                                                <label htmlFor="oidc-client-id" className={labelClass}>{t("pages.settings.oidcClientId")}</label>
                                                {renderManagedLock(authSettings?.managedSettings?.oidcClientId)}
                                            </div>
                                            <input
                                                id="oidc-client-id"
                                                value={oidcForm.clientId}
                                                onChange={(event) => setOidcForm((current) => ({ ...current, clientId: event.target.value }))}
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcClientId')}
                                                className={inputClass}
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <div className="flex items-center gap-1.5">
                                                <label htmlFor="oidc-client-secret" className={labelClass}>{t("pages.settings.oidcClientSecret")}</label>
                                                {renderManagedLock(authSettings?.managedSettings?.oidcClientSecret)}
                                            </div>
                                            <input
                                                id="oidc-client-secret"
                                                type="password"
                                                value={oidcForm.clientSecret}
                                                onChange={(event) => setOidcForm((current) => ({ ...current, clientSecret: event.target.value }))}
                                                placeholder={authSettings?.hasOidcClientSecret ? t("pages.settings.unchanged") : ''}
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcClientSecret')}
                                                className={inputClass}
                                            />
                                        </div>
                                        <div className="lg:col-span-2">
                                            <GroupListEditor
                                                id="oidc-scopes"
                                                labelAddon={renderManagedLock(authSettings?.managedSettings?.oidcScope)}
                                                label={t("pages.settings.oidcScope")}
                                                groups={oidcForm.scopes}
                                                draft={oidcListDrafts.scopes}
                                                onDraftChange={(value) => setOidcListDrafts((current) => ({ ...current, scopes: value }))}
                                                onAdd={() => addOidcListItem('scopes')}
                                                onRemove={(scope) => removeOidcListItem('scopes', scope)}
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcScope')}
                                                placeholder={DEFAULT_OIDC_SCOPE}
                                                addLabel={t("pages.settings.addGroup")}
                                                emptyLabel={t("pages.settings.noScopesConfigured")}
                                                removeLabel={(scope) => t("pages.settings.removeScope", { scope })}
                                                canRemove={(scope) => scope !== 'openid'}
                                                labelClass={labelClass}
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <div className="flex items-center gap-1.5">
                                                <label htmlFor="oidc-groups-claim" className={labelClass}>{t("pages.settings.oidcGroupsClaim")}</label>
                                                {renderManagedLock(authSettings?.managedSettings?.oidcGroupsClaim)}
                                            </div>
                                            <input
                                                id="oidc-groups-claim"
                                                value={oidcForm.groupsClaim}
                                                onChange={(event) => setOidcForm((current) => ({ ...current, groupsClaim: event.target.value }))}
                                                placeholder="groups"
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcGroupsClaim')}
                                                className={inputClass}
                                            />
                                        </div>
                                        <div className="space-y-2">
                                            <div className="flex items-center gap-1.5">
                                                <label htmlFor="oidc-unmatched-role" className={labelClass}>{t("pages.settings.oidcUnmatchedRole")}</label>
                                                {renderManagedLock(authSettings?.managedSettings?.oidcUnmatchedRole)}
                                            </div>
                                            <select
                                                id="oidc-unmatched-role"
                                                aria-describedby="oidc-unmatched-role-help"
                                                value={oidcForm.unmatchedRole}
                                                onChange={(event) => setOidcForm((current) => ({ ...current, unmatchedRole: event.target.value as OidcUnmatchedRole }))}
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcUnmatchedRole')}
                                                className={inputClass}
                                            >
                                                <option value="deny">{t("pages.settings.oidcUnmatchedRoleDeny")}</option>
                                                <option value="admin">{t("pages.settings.oidcUnmatchedRoleAdmin")}</option>
                                                <option value="operator">{t("pages.settings.oidcUnmatchedRoleOperator")}</option>
                                                <option value="read-only">{t("pages.settings.oidcUnmatchedRoleReadOnly")}</option>
                                            </select>
                                            <p id="oidc-unmatched-role-help" className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.oidcGroupsHelp")}</p>
                                        </div>
                                        <GroupListEditor
                                            id="oidc-admin-groups"
                                            labelAddon={renderManagedLock(authSettings?.managedSettings?.oidcAdminGroups)}
                                            label={t("pages.settings.oidcAdminGroups")}
                                            groups={oidcForm.adminGroups}
                                            draft={oidcListDrafts.adminGroups}
                                            onDraftChange={(value) => setOidcListDrafts((current) => ({ ...current, adminGroups: value }))}
                                            onAdd={() => addOidcListItem('adminGroups')}
                                            onRemove={(group) => removeOidcListItem('adminGroups', group)}
                                            disabled={!canManageAuthSettings || isOidcManaged('oidcAdminGroups')}
                                            placeholder="crowdsec-admins"
                                            addLabel={t("pages.settings.addGroup")}
                                            emptyLabel={t("pages.settings.noGroupsConfigured")}
                                            removeLabel={(group) => t("pages.settings.removeGroup", { group })}
                                            labelClass={labelClass}
                                        />
                                        <GroupListEditor
                                            id="oidc-operator-groups"
                                            labelAddon={renderManagedLock(authSettings?.managedSettings?.oidcOperatorGroups)}
                                            label={t("pages.settings.oidcOperatorGroups")}
                                            groups={oidcForm.operatorGroups}
                                            draft={oidcListDrafts.operatorGroups}
                                            onDraftChange={(value) => setOidcListDrafts((current) => ({ ...current, operatorGroups: value }))}
                                            onAdd={() => addOidcListItem('operatorGroups')}
                                            onRemove={(group) => removeOidcListItem('operatorGroups', group)}
                                            disabled={!canManageAuthSettings || isOidcManaged('oidcOperatorGroups')}
                                            placeholder="crowdsec-operators"
                                            addLabel={t("pages.settings.addGroup")}
                                            emptyLabel={t("pages.settings.noGroupsConfigured")}
                                            removeLabel={(group) => t("pages.settings.removeGroup", { group })}
                                            labelClass={labelClass}
                                        />
                                        <GroupListEditor
                                            id="oidc-read-only-groups"
                                            labelAddon={renderManagedLock(authSettings?.managedSettings?.oidcReadOnlyGroups)}
                                            label={t("pages.settings.oidcReadOnlyGroups")}
                                            groups={oidcForm.readOnlyGroups}
                                            draft={oidcListDrafts.readOnlyGroups}
                                            onDraftChange={(value) => setOidcListDrafts((current) => ({ ...current, readOnlyGroups: value }))}
                                            onAdd={() => addOidcListItem('readOnlyGroups')}
                                            onRemove={(group) => removeOidcListItem('readOnlyGroups', group)}
                                            disabled={!canManageAuthSettings || isOidcManaged('oidcReadOnlyGroups')}
                                            placeholder="crowdsec-viewers"
                                            addLabel={t("pages.settings.addGroup")}
                                            emptyLabel={t("pages.settings.noGroupsConfigured")}
                                            removeLabel={(group) => t("pages.settings.removeGroup", { group })}
                                            labelClass={labelClass}
                                        />
                                        <div className="flex items-start gap-4 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800 lg:col-span-2">
                                            <Switch
                                                id="oidc-end-session"
                                                checked={oidcForm.endSession}
                                                onCheckedChange={(checked) => setOidcForm((current) => ({ ...current, endSession: checked }))}
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcEndSession')}
                                            />
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5">
                                                    <label htmlFor="oidc-end-session" className={labelClass}>
                                                        {t("pages.settings.oidcEndSession")}
                                                    </label>
                                                    {renderManagedLock(authSettings?.managedSettings?.oidcEndSession)}
                                                </div>
                                                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                                    {t("pages.settings.oidcEndSessionHelp", { url: `${window.location.origin}${withBasePath('/login')}` })}
                                                </p>
                                            </div>
                                        </div>
                                        <div className="flex items-start gap-4 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800 lg:col-span-2">
                                            <Switch
                                                id="oidc-backchannel-logout"
                                                checked={oidcForm.backchannelLogout}
                                                onCheckedChange={(checked) => setOidcForm((current) => ({ ...current, backchannelLogout: checked }))}
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcBackchannelLogout')}
                                            />
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5">
                                                    <label htmlFor="oidc-backchannel-logout" className={labelClass}>
                                                        {t("pages.settings.oidcBackchannelLogout")}
                                                    </label>
                                                    {renderManagedLock(authSettings?.managedSettings?.oidcBackchannelLogout)}
                                                </div>
                                                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                                    {t("pages.settings.oidcBackchannelLogoutHelp", { url: `${window.location.origin}${withBasePath('/api/auth/oidc/backchannel-logout')}` })}
                                                </p>
                                            </div>
                                        </div>
                                        <div className="flex items-start gap-4 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800 lg:col-span-2">
                                            <Switch
                                                id="oidc-auto-login"
                                                checked={oidcForm.autoLogin}
                                                onCheckedChange={(checked) => setOidcForm((current) => ({ ...current, autoLogin: checked }))}
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcAutoLogin')}
                                            />
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5">
                                                    <label htmlFor="oidc-auto-login" className={labelClass}>
                                                        {t("pages.settings.oidcAutoLogin")}
                                                    </label>
                                                    {renderManagedLock(authSettings?.managedSettings?.oidcAutoLogin)}
                                                </div>
                                                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                                    {t("pages.settings.oidcAutoLoginHelp", { url: `${window.location.origin}${withBasePath('/login?local=1')}` })}
                                                </p>
                                                {authSettings?.oidcAutoLogin && authSettings.oidcAutoLoginActive === false && (
                                                    <p className="mt-1 text-xs text-amber-700 dark:text-amber-400">{t("pages.settings.oidcAutoLoginInactive")}</p>
                                                )}
                                            </div>
                                        </div>
                                        <div className="flex items-start gap-4 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800 lg:col-span-2">
                                            <Switch
                                                id="oidc-auto-link-username"
                                                checked={oidcForm.autoLinkUsername}
                                                onCheckedChange={(checked) => {
                                                    if (checked) {
                                                        setAutoLinkConfirmOpen(true);
                                                    } else {
                                                        setOidcForm((current) => ({ ...current, autoLinkUsername: false }));
                                                    }
                                                }}
                                                disabled={!canManageAuthSettings || isOidcManaged('oidcAutoLinkUsername')}
                                            />
                                            <div className="min-w-0">
                                                <div className="flex items-center gap-1.5">
                                                    <label htmlFor="oidc-auto-link-username" className={labelClass}>
                                                        {t("pages.settings.oidcAutoLink")}
                                                    </label>
                                                    {renderManagedLock(authSettings?.managedSettings?.oidcAutoLinkUsername)}
                                                </div>
                                                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                                    {t("pages.settings.oidcAutoLinkHelp")}
                                                </p>
                                            </div>
                                        </div>
                                    </div>
                                </div>

                                <div className="flex justify-start">
                                    <button
                                        type="button"
                                        onClick={() => void saveAuthSettings()}
                                        disabled={!canManageAuthSettings || isSavingAuth}
                                        className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                                    >
                                        <Save className="h-4 w-4" />
                                        {isSavingAuth ? t("common.saving") : t("common.save")}
                                    </button>
                                </div>
                            </CardContent>
                        </Card>
                    )}
                </TabPanel>
            )}

            <Modal isOpen={autoLinkConfirmOpen} onClose={() => setAutoLinkConfirmOpen(false)} title={t("pages.settings.oidcAutoLinkConfirmTitle")}>
                <div className="space-y-5">
                    <p className="text-sm text-gray-500 dark:text-gray-400">{t("pages.settings.oidcAutoLinkConfirmMessage")}</p>
                    <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                        <button
                            type="button"
                            onClick={() => setAutoLinkConfirmOpen(false)}
                            className="inline-flex h-10 items-center justify-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
                        >
                            {t("common.cancel")}
                        </button>
                        <button
                            type="button"
                            onClick={() => {
                                setOidcForm((current) => ({ ...current, autoLinkUsername: true }));
                                setAutoLinkConfirmOpen(false);
                            }}
                            className="inline-flex h-10 items-center justify-center rounded-lg bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700"
                        >
                            {t("pages.settings.oidcAutoLinkConfirm")}
                        </button>
                    </div>
                </div>
            </Modal>

            {activeTab === 'users' && (
                <TabPanel idPrefix="settings" id="users">
                    <UsersSettings
                        canManage={canManageSettings}
                        instances={config?.instances ?? []}
                        inputClass={inputClass}
                        labelClass={labelClass}
                        showToast={showToast}
                    />
                </TabPanel>
            )}

            {activeTab === 'integrations' && (
                <TabPanel idPrefix="settings" id="integrations" className="space-y-6">
                    <TelegramSettings
                        inputClass={inputClass}
                        labelClass={labelClass}
                        renderManagedLock={renderManagedLock}
                        showToast={showToast}
                    />
                    <DiscordSettings
                        inputClass={inputClass}
                        labelClass={labelClass}
                        renderManagedLock={renderManagedLock}
                        showToast={showToast}
                    />
                    <MqttSettings
                        instances={config?.instances ?? []}
                        inputClass={inputClass}
                        labelClass={labelClass}
                        showToast={showToast}
                    />
                    <CtiSettings
                        inputClass={inputClass}
                        labelClass={labelClass}
                        renderManagedLock={renderManagedLock}
                        showToast={showToast}
                    />
                </TabPanel>
            )}

            {activeTab === 'branding' && (
                <TabPanel idPrefix="settings" id="branding">
                    <Card>
                        <CardHeader>
                            <CardTitle>{t("pages.settings.branding")}</CardTitle>
                            <CardDescription>{t("pages.settings.brandingDescription")}</CardDescription>
                        </CardHeader>
                        <CardContent>
                            <div className="grid gap-6 xl:grid-cols-2">
                                <div className="space-y-2">
                                    <label htmlFor="settings-app-name" className={labelClass}>
                                        {t("pages.settings.appName")}
                                    </label>
                                    <input
                                        id="settings-app-name"
                                        type="text"
                                        value={appNameValue}
                                        maxLength={MAX_APP_NAME_LENGTH}
                                        placeholder={defaultAppName}
                                        onChange={(event) => setAppNameDraft(event.target.value)}
                                        disabled={!canManageSettings || isSavingBranding}
                                        className={inputClass}
                                    />
                                    <p className="text-xs text-gray-500 dark:text-gray-400">
                                        {t("pages.settings.appNameHelp", { defaultName: defaultAppName })}
                                    </p>
                                </div>

                                <div className="space-y-2">
                                    <label htmlFor="settings-font" className={labelClass}>
                                        {t("pages.settings.font")}
                                    </label>
                                    <select
                                        id="settings-font"
                                        value={fontValue}
                                        onChange={(event) => setFontDraft(event.target.value as FontSetting)}
                                        disabled={!canManageSettings || isSavingBranding}
                                        className={inputClass}
                                    >
                                        <option value={SYSTEM_FONT_SETTING}>{t("pages.settings.fontSystem")}</option>
                                        <option value={AUTO_FONT_SETTING}>
                                            {t("pages.settings.fontAuto", { font: autoFontPreset?.label ?? "" })}
                                        </option>
                                        {FONT_PRESETS.map((preset) => (
                                            <option key={preset.id} value={preset.id}>
                                                {preset.label}
                                            </option>
                                        ))}
                                    </select>
                                    <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.fontHelp")}</p>
                                </div>

                                {/* Starts a new row so both logos sit side by side below the name. */}
                                <div className="xl:col-start-1">{renderLogoField("default")}</div>
                                {renderLogoField("dark")}
                            </div>

                            <BrandingColorsSettings
                                theme={themeValue}
                                onChange={setThemeDraft}
                                disabled={!canManageSettings || isSavingBranding}
                                inputClass={inputClass}
                                labelClass={labelClass}
                            />

                            <div className="mt-6 flex justify-start">
                                <button
                                    type="button"
                                    onClick={() => void handleSaveBranding()}
                                    disabled={!canManageSettings || isSavingBranding}
                                    className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                                >
                                    <Save className="h-4 w-4" />
                                    {isSavingBranding ? t("common.saving") : t("common.save")}
                                </button>
                            </div>
                        </CardContent>
                    </Card>
                </TabPanel>
            )}

            {activeTab === 'links' && (
                <TabPanel idPrefix="settings" id="links">
                    <ExternalLinksSettings
                        canManage={canManageSettings}
                        instances={config?.instances ?? []}
                        inputClass={inputClass}
                        labelClass={labelClass}
                        showToast={showToast}
                    />
                </TabPanel>
            )}

            {activeTab === 'export' && config && (
                <TabPanel idPrefix="settings" id="export">
                    <ExportSettings lookbackPeriod={config.lookback_period} showToast={showToast} />
                </TabPanel>
            )}

            <Modal
                isOpen={totpModalOpen}
                onClose={closeTotpModal}
                title={authSettings?.totpEnabled ? t("pages.settings.manageTotpTitle") : t("pages.settings.setupTotpTitle")}
                maxWidth="max-w-lg"
            >
                {authSettings?.totpEnabled ? (
                    <form
                        className="space-y-5"
                        onSubmit={(event) => {
                            event.preventDefault();
                            void disableTotp();
                        }}
                    >
                        <p className="text-sm text-gray-500 dark:text-gray-400">
                            {t("pages.settings.disableTotpDescription")}
                        </p>
                        <div className="space-y-2">
                            <label htmlFor="totp-disable-password" className={labelClass}>{t("pages.settings.currentPassword")}</label>
                            <input
                                id="totp-disable-password"
                                type="password"
                                value={totpDisablePassword}
                                onChange={(event) => setTotpDisablePassword(event.target.value)}
                                disabled={isSavingTotp}
                                autoComplete="current-password"
                                className={inputClass}
                                autoFocus
                            />
                        </div>
                        <div className="space-y-2">
                            <label htmlFor="totp-disable-code" className={labelClass}>{t("pages.settings.authenticatorCode")}</label>
                            <input
                                id="totp-disable-code"
                                value={totpCode}
                                onChange={(event) => setTotpCode(event.target.value)}
                                disabled={isSavingTotp}
                                inputMode="numeric"
                                autoComplete="one-time-code"
                                pattern="[0-9 ]*"
                                className={inputClass}
                            />
                        </div>
                        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                            <button
                                type="button"
                                onClick={closeTotpModal}
                                disabled={isSavingTotp}
                                className="inline-flex h-10 items-center justify-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
                            >
                                {t("common.cancel")}
                            </button>
                            <button
                                type="submit"
                                disabled={isSavingTotp || !totpDisablePassword || !totpCode.trim()}
                                className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                                <Trash2 className="h-4 w-4" />
                                {isSavingTotp ? t("common.saving") : t("pages.settings.disableTotp")}
                            </button>
                        </div>
                    </form>
                ) : (
                    <form
                        className="space-y-5"
                        onSubmit={(event) => {
                            event.preventDefault();
                            void enableTotp();
                        }}
                    >
                        <p className="text-sm text-gray-500 dark:text-gray-400">
                            {t("pages.settings.setupTotpDescription")}
                        </p>
                        {isLoadingTotpSetup ? (
                            <div className="flex justify-center py-8">
                                <span className="h-6 w-6 animate-spin rounded-full border-2 border-primary-500 border-t-transparent" />
                            </div>
                        ) : (
                            <>
                                <div className="flex flex-col items-center gap-3">
                                    {totpQrDataUrl ? (
                                        <img
                                            src={totpQrDataUrl}
                                            alt={t("pages.settings.totpQrAlt")}
                                            className="w-full max-w-64 rounded-lg border border-gray-200 bg-white p-3 dark:border-gray-700"
                                        />
                                    ) : (
                                        <div className="flex h-64 w-full max-w-64 items-center justify-center rounded-lg border border-gray-200 bg-gray-50 text-sm text-gray-500 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400">
                                            {t("pages.settings.generatingQrCode")}
                                        </div>
                                    )}
                                    {totpOtpAuthUrl && (
                                        <a
                                            href={totpOtpAuthUrl}
                                            className="inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white px-4 py-2 text-center text-sm font-medium text-gray-700 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800 sm:w-auto"
                                        >
                                            <QrCode className="h-4 w-4" />
                                            {t("pages.settings.openAuthenticatorApp")}
                                        </a>
                                    )}
                                </div>

                                <div className="space-y-2">
                                    <label htmlFor="totp-secret" className={labelClass}>{t("pages.settings.manualTotpSecret")}</label>
                                    <div className="flex gap-2">
                                        <input
                                            id="totp-secret"
                                            value={totpSecret}
                                            readOnly
                                            className={`${inputClass} font-mono`}
                                        />
                                        <button
                                            type="button"
                                            onClick={() => void copyTotpValue(totpSecret)}
                                            disabled={!totpSecret}
                                            className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
                                            aria-label={t("pages.settings.copyTotpSecret")}
                                            title={t("pages.settings.copyTotpSecret")}
                                        >
                                            <Copy className="h-4 w-4" />
                                        </button>
                                    </div>
                                </div>

                                <div className="space-y-2">
                                    <label htmlFor="totp-code" className={labelClass}>{t("pages.settings.authenticatorCode")}</label>
                                    <input
                                        id="totp-code"
                                        value={totpCode}
                                        onChange={(event) => setTotpCode(event.target.value)}
                                        disabled={isSavingTotp}
                                        inputMode="numeric"
                                        autoComplete="one-time-code"
                                        pattern="[0-9 ]*"
                                        className={inputClass}
                                    />
                                </div>
                            </>
                        )}
                        <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                            <button
                                type="button"
                                onClick={closeTotpModal}
                                disabled={isSavingTotp}
                                className="inline-flex h-10 items-center justify-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
                            >
                                {t("common.cancel")}
                            </button>
                            <button
                                type="submit"
                                disabled={isSavingTotp || isLoadingTotpSetup || !totpCode.trim()}
                                className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                                <ShieldCheck className="h-4 w-4" />
                                {isSavingTotp ? t("common.saving") : t("pages.settings.verifyAndEnableTotp")}
                            </button>
                        </div>
                    </form>
                )}
            </Modal>

            <Modal
                isOpen={passkeyModalOpen}
                onClose={closePasskeyModal}
                title={t("pages.settings.registerPasskeyTitle")}
            >
                <form
                    className="space-y-5"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void registerPasskey();
                    }}
                >
                    <p className="text-sm text-gray-500 dark:text-gray-400">
                        {t("pages.settings.registerPasskeyDescription")}
                    </p>
                    <div className="space-y-2">
                        <label htmlFor="passkey-name" className={labelClass}>{t("pages.settings.passkeyNamePrompt")}</label>
                        <input
                            id="passkey-name"
                            value={passkeyName}
                            onChange={(event) => setPasskeyName(event.target.value)}
                            disabled={isRegisteringPasskey}
                            className={inputClass}
                            autoFocus
                        />
                    </div>
                    <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                        <button
                            type="button"
                            onClick={closePasskeyModal}
                            disabled={isRegisteringPasskey}
                            className="inline-flex h-10 items-center justify-center rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800"
                        >
                            {t("common.cancel")}
                        </button>
                        <button
                            type="submit"
                            disabled={isRegisteringPasskey}
                            className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                        >
                            <KeyRound className="h-4 w-4" />
                            {isRegisteringPasskey ? t("common.saving") : t("pages.settings.registerPasskeySubmit")}
                        </button>
                    </div>
                </form>
            </Modal>
        </div>
    );
}

const MANAGED_SETTING_MARKER = '\u0000';

// Marks a setting that the application config locks; the tooltip names its config path.
function ManagedLock({ label, children }: { label: string; children: ReactNode }) {
    return (
        <span className="group relative inline-flex shrink-0">
            <span
                tabIndex={0}
                aria-label={label}
                className="rounded text-gray-400 outline-none focus-visible:ring-2 focus-visible:ring-primary-500 dark:text-gray-500"
            >
                <LockKeyhole className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            <span
                role="tooltip"
                className="pointer-events-none absolute left-0 top-full z-20 mt-2 hidden w-80 max-w-[calc(100vw-2rem)] rounded-lg bg-gray-900 px-3 py-2 text-left text-xs font-normal normal-case leading-5 tracking-normal text-white shadow-lg group-hover:block group-focus-within:block dark:bg-gray-700"
            >
                {children}
            </span>
        </span>
    );
}

function GroupListEditor({
    id,
    label,
    groups,
    draft,
    onDraftChange,
    onAdd,
    onRemove,
    disabled,
    placeholder,
    addLabel,
    emptyLabel,
    removeLabel,
    canRemove = () => true,
    labelClass,
    labelAddon,
}: {
    id: string;
    label: string;
    groups: string[];
    draft: string;
    onDraftChange: (value: string) => void;
    onAdd: () => void;
    onRemove: (group: string) => void;
    disabled: boolean;
    placeholder: string;
    addLabel: string;
    emptyLabel: string;
    removeLabel: (group: string) => string;
    canRemove?: (group: string) => boolean;
    labelClass: string;
    labelAddon?: ReactNode;
}) {
    const handleSubmit = (event: FormEvent) => {
        event.preventDefault();
        onAdd();
    };

    return (
        <div className="space-y-2">
            <div className="flex items-center gap-1.5">
                <label htmlFor={id} className={labelClass}>{label}</label>
                {labelAddon}
            </div>
            <form
                className="flex min-h-11 overflow-hidden rounded-lg border border-gray-300 bg-white focus-within:ring-2 focus-within:ring-primary-500 dark:border-gray-700 dark:bg-gray-900"
                onSubmit={handleSubmit}
                autoComplete="off"
                data-1p-ignore="true"
                data-bwignore="true"
                data-form-type="other"
                data-lpignore="true"
            >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 px-2 py-1.5">
                    {groups.map((group) => (
                        <span
                            key={group}
                            className="inline-flex max-w-full items-center gap-1 rounded-md bg-primary-50 px-2 py-1 text-sm font-medium text-primary-800 dark:bg-primary-900/40 dark:text-primary-100"
                        >
                            <span className="truncate">{group}</span>
                            {canRemove(group) && (
                                <button
                                    type="button"
                                    onClick={() => onRemove(group)}
                                    disabled={disabled}
                                    className="rounded p-0.5 text-primary-700 hover:bg-primary-100 disabled:cursor-not-allowed disabled:opacity-50 dark:text-primary-200 dark:hover:bg-primary-800"
                                    aria-label={removeLabel(group)}
                                    title={removeLabel(group)}
                                >
                                    <X className="h-3.5 w-3.5" />
                                </button>
                            )}
                        </span>
                    ))}
                    {groups.length === 0 && !draft.trim() && (
                        <span className="px-1 py-1 text-sm text-gray-500 dark:text-gray-400">{emptyLabel}</span>
                    )}
                    <input
                        id={id}
                        name="list-token"
                        type="text"
                        value={draft}
                        onChange={(event) => onDraftChange(event.target.value)}
                        placeholder={groups.length === 0 ? placeholder : ''}
                        disabled={disabled}
                        autoComplete="off"
                        autoCorrect="off"
                        spellCheck={false}
                        data-1p-ignore="true"
                        data-bwignore="true"
                        data-form-type="other"
                        data-lpignore="true"
                        className="min-w-48 flex-1 border-0 bg-transparent px-1 py-1 text-sm text-gray-900 outline-none placeholder:text-gray-400 disabled:cursor-not-allowed disabled:text-gray-500 dark:text-gray-100 dark:placeholder:text-gray-500 dark:disabled:text-gray-500"
                    />
                </div>
                <button
                    type="submit"
                    disabled={disabled || !draft.trim()}
                    className="inline-flex min-h-10 shrink-0 items-center justify-center gap-2 border-l border-gray-300 bg-gray-100 px-3 text-sm font-medium text-gray-700 hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700"
                >
                    <Plus className="h-4 w-4" />
                    <span>{addLabel}</span>
                </button>
            </form>
        </div>
    );
}
