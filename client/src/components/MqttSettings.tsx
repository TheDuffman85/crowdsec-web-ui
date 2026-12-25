import { useEffect, useRef, useState, type ReactNode } from "react";
import { PlugZap, Save, Trash2 } from "lucide-react";
import { Badge } from "./ui/Badge";
import { Collapsible } from "./ui/Collapsible";
import { Modal } from "./ui/Modal";
import { Notice } from "./ui/Notice";
import { Switch } from "./ui/Switch";
import { IntegrationCard } from "./IntegrationCard";
import { InstanceScopeFields } from "./UsersSettings";
import { apiUrl } from "../lib/basePath";
import { sessionFetch } from "../lib/sessionFetch";
import { useI18n } from "../lib/i18n";
import {
    DEFAULT_MQTT_CONNECTION, MAX_HOME_ASSISTANT_NAME_LENGTH, MQTT_CONNECT_TIMEOUT_RANGE, MQTT_KEEPALIVE_RANGE, MQTT_TOP_LISTS,
    type HomeAssistantSettings, type MqttConnectionInput, type MqttConnectionSettings, type MqttPublishing, type MqttSettingsResponse,
    type MqttTestResponse, type MqttTopList, type UpdateMqttSettingsRequest,
} from "../../../shared/mqtt";

const STATUS_POLL_MS = 5_000;
const TOP_LIST_LABELS: Record<MqttTopList, string> = {
    countries: "pages.dashboard.topCountries",
    scenarios: "pages.dashboard.topScenarios",
    as: "pages.dashboard.topAs",
    ips: "pages.dashboard.topIps",
    targets: "pages.dashboard.topTargets",
    machines: "pages.dashboard.topMachines",
};
const SECONDARY_BUTTON = "inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-gray-300 px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800";

interface MqttSettingsProps {
    instances: Array<{ id: string; name: string }>;
    inputClass: string;
    labelClass: string;
    showToast: (message: string, type?: 'success' | 'danger' | 'info') => void;
}

interface Form {
    connection: MqttConnectionSettings;
    publishing: MqttPublishing;
    homeAssistant: HomeAssistantSettings;
}

async function request<T>(path: string, method: string, body?: unknown): Promise<T> {
    const response = await sessionFetch(apiUrl(`/api/mqtt${path}`), {
        method,
        ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    });
    const payload = await response.json().catch(() => ({})) as T & { error?: string };
    if (!response.ok) throw new Error(payload.error);
    return payload;
}

function isSame(one: unknown, other: unknown): boolean {
    return JSON.stringify(one) === JSON.stringify(other);
}

export function MqttSettings({ instances, inputClass, labelClass, showToast }: MqttSettingsProps) {
    const { t } = useI18n();
    const [saved, setSaved] = useState<MqttSettingsResponse | null>(null);
    const [form, setForm] = useState<Form | null>(null);
    const [password, setPassword] = useState('');
    const [busy, setBusy] = useState<'save' | 'test' | 'remove' | 'toggle' | null>(null);
    const [failed, setFailed] = useState(false);
    const [isRemoving, setIsRemoving] = useState(false);
    const isMounted = useRef(true);

    /** Takes over what changes without saving the form, so that nothing being edited is lost. */
    const applyStatus = ({ enabled, status, error }: MqttSettingsResponse) => setSaved((current) => current && { ...current, enabled, status, error });
    const apply = (payload: MqttSettingsResponse) => {
        setSaved(payload);
        setPassword('');
        const { passwordStored: _passwordStored, ...connection } = payload.connection ?? { ...DEFAULT_MQTT_CONNECTION, passwordStored: false };
        setForm({ connection, publishing: payload.publishing, homeAssistant: payload.homeAssistant });
    };

    useEffect(() => {
        isMounted.current = true;
        request<MqttSettingsResponse>('/settings', 'GET')
            .then((payload) => { if (isMounted.current) apply(payload); })
            .catch((error) => {
                console.error("Failed to load the MQTT settings", error);
                if (isMounted.current) setFailed(true);
            });
        return () => { isMounted.current = false; };
    }, []);

    // Connecting takes a moment after saving, and the broker can go away later.
    const isPublishing = Boolean(saved && saved.status !== 'idle');
    useEffect(() => {
        if (!isPublishing) return;
        let cancelled = false;
        const timer = setInterval(() => {
            request<MqttSettingsResponse>('/settings', 'GET')
                .then((payload) => { if (!cancelled) applyStatus(payload); })
                .catch(() => {});
        }, STATUS_POLL_MS);
        return () => {
            cancelled = true;
            clearInterval(timer);
        };
    }, [isPublishing]);

    if (!saved || !form) {
        return failed ? <Notice variant="warning">{t("pages.settings.mqtt.loadFailed")}</Notice> : null;
    }

    const { connection, publishing, homeAssistant } = form;
    const isPasswordStored = saved.connection?.passwordStored ?? false;
    // The server does not hand the stored password to another broker.
    const needsPassword = isPasswordStored && !password && Boolean(connection.username.trim()) && connection.url.trim() !== saved.connection?.url;
    // Saved instances can be gone from the configuration by now.
    const instanceIds = publishing.instanceIds?.filter((id) => instances.length === 0 || instances.some((instance) => instance.id === id)) ?? null;
    const isHomeAssistantOn = homeAssistant.enabled && publishing.enabled;
    const setConnection = (change: Partial<MqttConnectionSettings>) => setForm({ ...form, connection: { ...connection, ...change } });
    const setPublishing = (change: Partial<MqttPublishing>) => setForm({ ...form, publishing: { ...publishing, ...change } });
    const setHomeAssistant = (change: Partial<HomeAssistantSettings>) => setForm({ ...form, homeAssistant: { ...homeAssistant, ...change } });

    const connectionInput = (): MqttConnectionInput => ({
        ...connection,
        // Left out, the stored password stays. Without a username there is no login at all.
        ...(password ? { password } : connection.username.trim() ? {} : { password: '' }),
    });
    const run = async (kind: NonNullable<typeof busy>, failure: string, task: () => Promise<void>) => {
        setBusy(kind);
        try {
            await task();
        } catch (error) {
            console.error("MQTT request failed", error);
            showToast(error instanceof Error && error.message ? error.message : failure, "danger");
        } finally {
            setBusy(null);
        }
    };
    const save = () => run('save', t("pages.settings.mqtt.saveFailed"), async () => {
        const nextHomeAssistant = { ...homeAssistant, enabled: isHomeAssistantOn };
        const body: UpdateMqttSettingsRequest = {
            connection: connectionInput(),
            // Only what was changed here, so that a page opened earlier does not undo what someone else changed since.
            ...(isSame(publishing, saved.publishing) ? {} : { publishing }),
            ...(isSame(nextHomeAssistant, saved.homeAssistant) ? {} : { homeAssistant: nextHomeAssistant }),
        };
        apply(await request<MqttSettingsResponse>('/settings', 'PUT', body));
        showToast(t("pages.settings.settingsSaved"), "success");
    });
    const test = () => run('test', t("pages.settings.mqtt.testFailed", { error: '' }), async () => {
        const result = await request<MqttTestResponse>('/test', 'POST', connectionInput());
        if (result.success) showToast(t("pages.settings.mqtt.testOk"), "success");
        else showToast(t("pages.settings.mqtt.testFailed", { error: result.error ?? '' }), "danger");
    });
    const switchAll = (enabled: boolean) => run('toggle', t("pages.settings.mqtt.saveFailed"), async () => {
        applyStatus(await request<MqttSettingsResponse>('/settings', 'PATCH', { enabled }));
        showToast(t("pages.settings.settingsSaved"), "success");
    });
    const remove = () => run('remove', t("pages.settings.mqtt.saveFailed"), async () => {
        setIsRemoving(false);
        apply(await request<MqttSettingsResponse>('/settings', 'DELETE'));
        showToast(t("pages.settings.settingsSaved"), "success");
    });

    const field = (id: string, label: string, input: ReactNode, help?: string) => (
        <div className="space-y-2">
            <label htmlFor={`mqtt-${id}`} className={labelClass}>{label}</label>
            {input}
            {help && <p className="text-xs text-gray-500 dark:text-gray-400">{help}</p>}
        </div>
    );
    const textInput = (id: string, value: string, onChange: (value: string) => void, props: { placeholder?: string; maxLength?: number } = {}) => (
        <input
            id={`mqtt-${id}`} type="text" className={inputClass} value={value} disabled={busy !== null} autoComplete="off"
            onChange={(event) => onChange(event.target.value)} {...props}
        />
    );
    const numberInput = (id: string, value: number, [min, max]: readonly [number, number], onChange: (value: number) => void) => (
        <input
            id={`mqtt-${id}`} type="number" className={inputClass} value={value || ''} min={min} max={max} disabled={busy !== null}
            onChange={(event) => onChange(Number(event.target.value))}
        />
    );
    const checkbox = (id: string, label: string, checked: boolean, onChange: (checked: boolean) => void) => (
        <label key={id} htmlFor={`mqtt-${id}`} className="flex items-start gap-3 text-sm text-gray-700 dark:text-gray-200">
            <input
                id={`mqtt-${id}`} type="checkbox" checked={checked} disabled={busy !== null}
                onChange={(event) => onChange(event.target.checked)}
                className="mt-0.5 h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
            />
            <span>{label}</span>
        </label>
    );
    const toggle = (id: string, label: string, help: string, checked: boolean, disabled: boolean, onChange: (checked: boolean) => void) => (
        <div className="flex items-center gap-4">
            <Switch
                id={`mqtt-${id}`} ariaLabelledBy={`mqtt-${id}-label`} checked={checked} disabled={busy !== null || disabled}
                onCheckedChange={onChange}
            />
            <div className="min-w-0">
                <label id={`mqtt-${id}-label`} htmlFor={`mqtt-${id}`} className="text-sm font-medium text-gray-900 dark:text-gray-100">{label}</label>
                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{help}</p>
            </div>
        </div>
    );
    const sectionClass = "space-y-6 rounded-lg border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800";

    return (
        <IntegrationCard
            id="mqtt"
            title={t("pages.settings.mqtt.title")}
            description={t("pages.settings.mqtt.description")}
            badge={isPublishing && (
                <Badge variant={saved.status === 'connected' ? 'success' : 'warning'}>
                    {t(`pages.settings.mqtt.${saved.status === 'connected' ? 'connected' : 'disconnected'}`)}
                </Badge>
            )}
            isConfigured={saved.connection !== null}
            enabled={saved.enabled}
            disabled={busy !== null}
            onToggle={(enabled) => void switchAll(enabled)}
            offNotice={t("pages.settings.mqtt.off")}
            setUpNotice={t("pages.settings.mqtt.notSetUp")}
        >
            {saved.status === 'disconnected' && saved.error && (
                <Notice variant="warning" title={t("pages.settings.mqtt.disconnected")}>{saved.error}</Notice>
            )}

            <section className="space-y-6">
                <div className="grid gap-6 xl:grid-cols-3">
                    {field('url', t("pages.settings.mqtt.brokerUrl"), textInput('url', connection.url, (url) => setConnection({ url }), { placeholder: "mqtt://broker.example.com:1883" }))}
                    {field('username', t("pages.notifications.username"), textInput('username', connection.username, (username) => setConnection({ username })))}
                    {field('password', t("pages.notifications.password"), (
                        <input
                            id="mqtt-password" type="password" className={inputClass} value={password} autoComplete="new-password" disabled={busy !== null}
                            placeholder={isPasswordStored && connection.username.trim() && !needsPassword ? t("pages.settings.mqtt.passwordStored") : undefined}
                            onChange={(event) => setPassword(event.target.value)}
                        />
                    ), needsPassword ? t("pages.settings.mqtt.passwordAgain") : undefined)}
                </div>
                <Collapsible mountOnOpen trigger={<span className={labelClass}>{t("pages.settings.mqtt.advanced")}</span>}>
                    <div className="grid gap-6 p-1 pt-4 md:grid-cols-2 xl:grid-cols-4">
                        {field('client-id', t("pages.settings.mqtt.clientId"), textInput('client-id', connection.clientId, (clientId) => setConnection({ clientId })))}
                        {field('qos', 'QoS', (
                            <select
                                id="mqtt-qos" className={inputClass} value={String(connection.qos)} disabled={busy !== null}
                                onChange={(event) => setConnection({ qos: event.target.value === '0' ? 0 : 1 })}
                            >
                                <option value="0">0</option>
                                <option value="1">1</option>
                            </select>
                        ))}
                        {field('keepalive', t("pages.settings.mqtt.keepaliveSeconds"), numberInput('keepalive', connection.keepaliveSeconds, MQTT_KEEPALIVE_RANGE, (keepaliveSeconds) => setConnection({ keepaliveSeconds })))}
                        {field('timeout', t("pages.settings.mqtt.connectTimeoutMs"), numberInput('timeout', connection.connectTimeoutMs, MQTT_CONNECT_TIMEOUT_RANGE, (connectTimeoutMs) => setConnection({ connectTimeoutMs })))}
                    </div>
                </Collapsible>
            </section>

            <section className={sectionClass}>
                {toggle('publish', t("pages.settings.mqtt.publish"), t("pages.settings.mqtt.publishHelp"), publishing.enabled, false, (enabled) => setPublishing({ enabled }))}
                {publishing.enabled && (
                    <>
                        {field('base-topic', t("pages.settings.mqtt.baseTopic"), textInput('base-topic', publishing.baseTopic, (baseTopic) => setPublishing({ baseTopic })), t("pages.settings.mqtt.baseTopicHelp"))}
                        <fieldset className="space-y-3">
                            <legend className={labelClass}>{t("pages.settings.mqtt.content")}</legend>
                            <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.mqtt.contentHelp")}</p>
                            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
                                {checkbox('alerts', t("pages.settings.mqtt.alerts"), publishing.alerts, (alerts) => setPublishing({ alerts }))}
                                {checkbox('decisions', t("pages.settings.mqtt.decisions"), publishing.decisions, (decisions) => setPublishing({ decisions }))}
                                {MQTT_TOP_LISTS.map((list) => checkbox(`top-${list}`, t(TOP_LIST_LABELS[list]), publishing.topLists.includes(list), (checked) => setPublishing({
                                    topLists: MQTT_TOP_LISTS.filter((candidate) => (candidate === list ? checked : publishing.topLists.includes(candidate))),
                                })))}
                            </div>
                        </fieldset>
                        {(instances.length > 1 || instanceIds !== null) && (
                            <>
                                <InstanceScopeFields
                                    idPrefix="mqtt-instances" label={t("pages.settings.mqtt.instances")} legendClass={labelClass}
                                    description={t("pages.settings.mqtt.instancesHelp")} instances={instances} value={instanceIds}
                                    onChange={(next) => setPublishing({ instanceIds: next })} disabled={busy !== null}
                                />
                                {instances.length > 1 && toggle('per-instance', t("pages.settings.mqtt.perInstance"), t("pages.settings.mqtt.perInstanceHelp"), publishing.perInstance, false, (perInstance) => setPublishing({ perInstance }))}
                            </>
                        )}
                    </>
                )}
            </section>

            <section className={sectionClass}>
                {toggle(
                    'home-assistant', t("pages.settings.mqtt.homeAssistant"),
                    publishing.enabled ? t("pages.settings.mqtt.homeAssistantHelp") : t("pages.settings.mqtt.homeAssistantNeedsPublishing", { option: t("pages.settings.mqtt.publish") }),
                    isHomeAssistantOn, !publishing.enabled, (enabled) => setHomeAssistant({ enabled }),
                )}
                {isHomeAssistantOn && (
                    <div className="grid gap-6 xl:grid-cols-2">
                        {field('device-name', t("pages.settings.mqtt.deviceName"), textInput('device-name', homeAssistant.name, (name) => setHomeAssistant({ name }), { maxLength: MAX_HOME_ASSISTANT_NAME_LENGTH }))}
                        {field('discovery-prefix', t("pages.settings.mqtt.discoveryPrefix"), textInput('discovery-prefix', homeAssistant.discoveryPrefix, (discoveryPrefix) => setHomeAssistant({ discoveryPrefix })), t("pages.settings.mqtt.discoveryPrefixHelp"))}
                    </div>
                )}
            </section>

            <div className="flex flex-wrap gap-3">
                <button
                    type="button"
                    onClick={() => void save()}
                    disabled={busy !== null || !connection.url.trim() || needsPassword || (publishing.enabled && instanceIds?.length === 0)}
                    className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                >
                    <Save className="h-4 w-4" aria-hidden="true" />
                    {t(busy === 'save' ? "common.saving" : "common.save")}
                </button>
                <button type="button" onClick={() => void test()} disabled={busy !== null || !connection.url.trim() || needsPassword} className={SECONDARY_BUTTON}>
                    <PlugZap className="h-4 w-4" aria-hidden="true" />
                    {t("pages.settings.mqtt.test")}
                </button>
                {saved.connection && (
                    <button type="button" onClick={() => setIsRemoving(true)} disabled={busy !== null} className={SECONDARY_BUTTON}>
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                        {t("pages.settings.mqtt.remove")}
                    </button>
                )}
            </div>

            <Modal isOpen={isRemoving} onClose={() => setIsRemoving(false)} title={t("pages.settings.mqtt.remove")}>
                <p className="text-sm text-gray-600 dark:text-gray-300">{t("pages.settings.mqtt.removeMessage")}</p>
                <div className="mt-6 flex justify-end gap-3">
                    <button type="button" onClick={() => setIsRemoving(false)} className={SECONDARY_BUTTON}>{t("common.cancel")}</button>
                    <button
                        type="button"
                        onClick={() => void remove()}
                        className="inline-flex h-10 items-center justify-center rounded-lg bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700"
                    >
                        {t("common.remove")}
                    </button>
                </div>
            </Modal>
        </IntegrationCard>
    );
}
