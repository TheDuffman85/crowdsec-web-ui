import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { ExternalLink, Link2, RotateCcw, Unlink } from "lucide-react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/Card";
import { Modal } from "./ui/Modal";
import { Badge } from "./ui/Badge";
import { Notice } from "./ui/Notice";
import { Switch } from "./ui/Switch";
import { AccountHolderForm, type AccountHolderProof } from "./OidcLinkSettings";
import { apiUrl } from "../lib/basePath";
import { sessionFetch } from "../lib/sessionFetch";
import { useI18n } from "../lib/i18n";
import { formatDays, useDateTime } from "../lib/dateTime";
import type { TelegramAccount, TelegramLinkAttempt, TelegramLinkResponse, TelegramLinkStart } from "../../../shared/telegram";

const POLL_INTERVAL_MS = 2_000;
const LIMIT_CHOICES = [1, 7, 30, 90, 180, 365];
const primaryButtonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60";
const secondaryButtonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-gray-300 bg-white px-4 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-200 dark:hover:bg-gray-800";
const dangerButtonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700 disabled:cursor-not-allowed disabled:opacity-60";

interface TelegramLinkSettingsProps {
    inputClass: string;
    labelClass: string;
    showToast: (message: string, type?: 'success' | 'danger' | 'info') => void;
}

/** A change to send, kept while the user confirms their identity. */
interface PendingRequest {
    path: string;
    method: 'POST' | 'PATCH';
    body: Record<string, unknown>;
}

function accountLabel(account: TelegramAccount): string {
    return account.username ? `${account.name} (@${account.username})` : account.name;
}

export function TelegramLinkSettings({ inputClass, labelClass, showToast }: TelegramLinkSettingsProps) {
    const { language, t } = useI18n();
    const { formatDate } = useDateTime();
    const [status, setStatus] = useState<TelegramLinkResponse | null>(null);
    const [isBusy, setIsBusy] = useState(false);
    const [proofFor, setProofFor] = useState<PendingRequest | null>(null);
    const [attempt, setAttempt] = useState<TelegramLinkStart | null>(null);
    const [qrCode, setQrCode] = useState('');
    const [progress, setProgress] = useState<TelegramLinkAttempt>({ status: 'waiting' });
    const [disconnectOpen, setDisconnectOpen] = useState(false);

    const load = useCallback(async () => {
        const response = await sessionFetch(apiUrl('/api/telegram/link'));
        if (!response.ok) throw new Error('Failed to load the Telegram connection');
        return await response.json() as TelegramLinkResponse;
    }, []);

    useEffect(() => {
        let cancelled = false;
        void load()
            .then((payload) => {
                if (!cancelled) setStatus(payload);
            })
            .catch((error) => console.error("Failed to load the Telegram connection", error));
        return () => {
            cancelled = true;
        };
    }, [load]);

    // Waits for the user to press Start in Telegram.
    useEffect(() => {
        if (!attempt) return;
        let cancelled = false;
        void QRCode.toDataURL(attempt.url, { margin: 1, width: 192 }).then((url) => {
            if (!cancelled) setQrCode(url);
        }).catch(() => {});
        const timer = window.setInterval(() => {
            void sessionFetch(apiUrl(`/api/telegram/link/attempts/${attempt.id}`))
                .then(async (response) => {
                    if (!response.ok) return;
                    const next = await response.json() as TelegramLinkAttempt;
                    if (cancelled) return;
                    setProgress(next);
                    if (next.status !== 'waiting') window.clearInterval(timer);
                })
                .catch(() => {});
        }, POLL_INTERVAL_MS);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
        };
    }, [attempt]);

    if (!status || (!status.available && !status.link)) return null;
    const { link } = status;
    // Each sign-in of an account has its own role, so only the one the link was made with can extend it.
    const otherSignIn = Boolean(link?.valid) && link?.signIn !== status.signIn;

    const closeAttempt = () => {
        setAttempt(null);
        setQrCode('');
        setProgress({ status: 'waiting' });
    };

    /** Sends a change, asking for the password first when the server wants it. Returns a message for the password form. */
    const send = async (request: PendingRequest, proof?: AccountHolderProof): Promise<string | null> => {
        setIsBusy(true);
        try {
            const response = await sessionFetch(apiUrl(request.path), {
                method: request.method,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...request.body, ...proof }),
            }, { ignoredUnauthorizedErrors: ['Current password is incorrect'] });
            const payload = await response.json().catch(() => ({})) as { error?: string; code?: string };
            if (!response.ok) {
                if (!proof && payload.error === 'Current password required') {
                    setProofFor(request);
                    return null;
                }
                const message = payload.code === 'REAUTH_REQUIRED'
                    ? t("pages.settings.telegramLink.signInAgain")
                    : payload.error || t("pages.settings.telegramLink.failed");
                if (proof) return message;
                showToast(message, "danger");
                return null;
            }
            setProofFor(null);
            if (request.path.endsWith('/start')) {
                setProgress({ status: 'waiting' });
                setAttempt(payload as unknown as TelegramLinkStart);
                return null;
            }
            setStatus(payload as unknown as TelegramLinkResponse);
            showToast(t("pages.settings.settingsSaved"), "success");
            return null;
        } catch (error) {
            console.error("Failed to change the Telegram connection", error);
            const message = t("pages.settings.telegramLink.failed");
            if (proof) return message;
            showToast(message, "danger");
            return null;
        } finally {
            setIsBusy(false);
        }
    };
    const change = (body: Record<string, unknown>) => void send({ path: '/api/telegram/link', method: 'PATCH', body });
    const connect = () => void send({ path: '/api/telegram/link/start', method: 'POST', body: {} });

    const confirmAccount = async (account: TelegramAccount) => {
        if (!attempt) return;
        setIsBusy(true);
        try {
            const response = await sessionFetch(apiUrl(`/api/telegram/link/attempts/${attempt.id}/confirm`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ accountId: account.id }),
            });
            const payload = await response.json().catch(() => ({})) as TelegramLinkResponse & { error?: string };
            if (!response.ok) throw new Error(payload.error || t("pages.settings.telegramLink.failed"));
            setStatus(payload);
            showToast(t("pages.settings.telegramLink.connected"), "success");
        } catch (error) {
            showToast(error instanceof Error ? error.message : t("pages.settings.telegramLink.failed"), "danger");
        } finally {
            setIsBusy(false);
            closeAttempt();
        }
    };

    const disconnect = async () => {
        setIsBusy(true);
        try {
            const response = await sessionFetch(apiUrl('/api/telegram/link'), { method: 'DELETE' });
            const payload = await response.json().catch(() => ({})) as TelegramLinkResponse & { error?: string };
            if (!response.ok) throw new Error(payload.error || t("pages.settings.telegramLink.failed"));
            setStatus(payload);
            setDisconnectOpen(false);
            showToast(t("pages.settings.telegramLink.disconnected"), "success");
        } catch (error) {
            showToast(error instanceof Error ? error.message : t("pages.settings.telegramLink.failed"), "danger");
        } finally {
            setIsBusy(false);
        }
    };

    const limits = LIMIT_CHOICES.filter((days) => status.limitDays === null || days < status.limitDays);
    if (link?.maxDays && !limits.includes(link.maxDays)) limits.push(link.maxDays);

    return (
        <Card>
            <CardHeader>
                <CardTitle>{t("pages.settings.telegram.title")}</CardTitle>
                <CardDescription>{t("pages.settings.telegramLink.description")}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                {!link ? (
                    <button type="button" onClick={connect} disabled={isBusy} className={primaryButtonClass}>
                        <Link2 className="h-4 w-4" aria-hidden="true" />
                        {t("pages.settings.telegramLink.connect")}
                    </button>
                ) : (
                    <>
                        <div className="flex flex-col gap-3 rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 dark:border-gray-700 dark:bg-gray-900/50 sm:flex-row sm:items-center sm:justify-between">
                            <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-2">
                                    <span className="truncate text-sm font-medium text-gray-900 dark:text-gray-100">{accountLabel(link.account)}</span>
                                    <Badge variant={link.expired || !link.valid ? 'warning' : 'success'}>
                                        {t(link.valid ? link.expired ? "pages.settings.telegramLink.paused" : "common.active" : "pages.settings.telegramLink.notWorking")}
                                    </Badge>
                                </div>
                                <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                                    {!link.valid ? t("pages.settings.telegramLink.signInGone") : link.expiresAt
                                        ? t(link.expired ? "pages.settings.telegramLink.expiredOn" : "pages.settings.telegramLink.expiresOn", { date: formatDate(link.expiresAt) })
                                        : t("pages.settings.telegramLink.neverExpires")}
                                </p>
                            </div>
                            <div className="flex shrink-0 flex-wrap gap-2">
                                {link.valid && link.expiresAt && (
                                    <button type="button" onClick={() => change({ renew: true })} disabled={isBusy || otherSignIn} className={secondaryButtonClass}>
                                        <RotateCcw className="h-4 w-4" aria-hidden="true" />
                                        {t("pages.settings.telegramLink.extend")}
                                    </button>
                                )}
                                <button type="button" onClick={() => setDisconnectOpen(true)} disabled={isBusy} className={secondaryButtonClass}>
                                    <Unlink className="h-4 w-4" aria-hidden="true" />
                                    {t("pages.settings.telegramLink.disconnect")}
                                </button>
                            </div>
                        </div>
                        {otherSignIn && (
                            <Notice variant="info">{t(link.signIn === 'sso' ? "pages.settings.telegramLink.madeWithSso" : "pages.settings.telegramLink.madeWithLocal")}</Notice>
                        )}
                        {!status.available && <Notice variant="info">{t("pages.settings.telegramLink.actionsOff")}</Notice>}
                        <div className="flex items-center gap-4">
                            <Switch
                                id="telegram-allow-changes"
                                ariaLabelledBy="telegram-allow-changes-label"
                                checked={link.allowChanges}
                                disabled={isBusy || ((!status.changesAvailable || otherSignIn || !link.valid) && !link.allowChanges)}
                                onCheckedChange={(allowChanges) => change({ allowChanges })}
                            />
                            <div className="min-w-0">
                                <label id="telegram-allow-changes-label" htmlFor="telegram-allow-changes" className="text-sm font-medium text-gray-900 dark:text-gray-100">
                                    {t("pages.settings.telegramLink.allowChanges")}
                                </label>
                                <p className="text-xs text-gray-500 dark:text-gray-400">
                                    {t(status.changesAvailable ? "pages.settings.telegramLink.allowChangesHelp" : "pages.settings.telegramLink.changesOff")}
                                </p>
                            </div>
                        </div>
                        <div className="max-w-md space-y-2">
                            <label htmlFor="telegram-max-days" className={labelClass}>{t("pages.settings.telegramLink.limit")}</label>
                            <select
                                id="telegram-max-days"
                                className={inputClass}
                                value={link.maxDays ?? ''}
                                disabled={isBusy}
                                onChange={(event) => change({ maxDays: event.target.value ? Number(event.target.value) : null })}
                            >
                                <option value="">
                                    {status.limitDays === null ? t("pages.settings.telegram.never") : formatDays(status.limitDays, language)}
                                </option>
                                {limits.map((days) => <option key={days} value={days}>{formatDays(days, language)}</option>)}
                            </select>
                            <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.telegramLink.limitHelp")}</p>
                        </div>
                    </>
                )}
                {status.reauth === 'sso' && !otherSignIn && <Notice variant="info">{t("pages.settings.telegramLink.signInAgain")}</Notice>}
            </CardContent>

            <Modal isOpen={proofFor !== null} onClose={() => !isBusy && setProofFor(null)} title={t("pages.settings.telegramLink.confirmIdentity")}>
                {proofFor && (
                    <AccountHolderForm
                        totpEnabled={status.totpEnabled}
                        submitLabel={t("pages.settings.telegramLink.continue")}
                        busy={isBusy}
                        inputClass={inputClass}
                        labelClass={labelClass}
                        onCancel={() => setProofFor(null)}
                        onSubmit={(proof) => send(proofFor, proof)}
                    />
                )}
            </Modal>

            <Modal isOpen={attempt !== null} onClose={() => !isBusy && closeAttempt()} title={t("pages.settings.telegramLink.connect")}>
                {attempt && (
                    <div className="space-y-5" aria-live="polite">
                        {progress.status === 'waiting' && (
                            <>
                                <p className="text-sm text-gray-700 dark:text-gray-200">{t("pages.settings.telegramLink.openHelp")}</p>
                                <div className="flex flex-col items-center gap-4">
                                    {qrCode && <img src={qrCode} alt={t("pages.settings.telegramLink.qrCode")} className="h-48 w-48 rounded-lg bg-white p-2" />}
                                    <a href={attempt.url} target="_blank" rel="noreferrer" className={primaryButtonClass}>
                                        <ExternalLink className="h-4 w-4" aria-hidden="true" />
                                        {t("pages.settings.telegramLink.open")}
                                    </a>
                                    <p className="text-xs text-gray-500 dark:text-gray-400">{t("pages.settings.telegramLink.waiting")}</p>
                                </div>
                            </>
                        )}
                        {progress.status === 'expired' && (
                            <>
                                <Notice variant="warning">{t("pages.settings.telegramLink.attemptExpired")}</Notice>
                                <div className="flex justify-end">
                                    <button type="button" onClick={() => { closeAttempt(); connect(); }} className={primaryButtonClass}>{t("pages.settings.telegramLink.tryAgain")}</button>
                                </div>
                            </>
                        )}
                        {progress.status === 'confirm' && progress.account && (
                            <>
                                <p className="text-sm text-gray-700 dark:text-gray-200">{t("pages.settings.telegramLink.confirmQuestion")}</p>
                                <div className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3 dark:border-gray-700 dark:bg-gray-900/50">
                                    <p className="text-sm font-medium text-gray-900 dark:text-gray-100">{accountLabel(progress.account)}</p>
                                    <p className="text-xs text-gray-500 dark:text-gray-400">ID {progress.account.id}</p>
                                </div>
                                <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                                    <button type="button" onClick={closeAttempt} disabled={isBusy} className={secondaryButtonClass}>{t("common.cancel")}</button>
                                    <button type="button" onClick={() => void confirmAccount(progress.account!)} disabled={isBusy} className={primaryButtonClass}>
                                        {t("pages.settings.telegramLink.confirm")}
                                    </button>
                                </div>
                            </>
                        )}
                    </div>
                )}
            </Modal>

            <Modal isOpen={disconnectOpen} onClose={() => !isBusy && setDisconnectOpen(false)} title={t("pages.settings.telegramLink.disconnect")}>
                <div className="space-y-5">
                    <p className="text-sm text-gray-700 dark:text-gray-200">{t("pages.settings.telegramLink.disconnectMessage")}</p>
                    <div className="flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
                        <button type="button" onClick={() => setDisconnectOpen(false)} disabled={isBusy} className={secondaryButtonClass}>{t("common.cancel")}</button>
                        <button type="button" onClick={() => void disconnect()} disabled={isBusy} className={dangerButtonClass}>
                            <Unlink className="h-4 w-4" aria-hidden="true" />
                            {t("pages.settings.telegramLink.disconnect")}
                        </button>
                    </div>
                </div>
            </Modal>
        </Card>
    );
}
