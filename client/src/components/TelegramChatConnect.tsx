import { useEffect, useRef, useState } from "react";
import { ExternalLink, Link2 } from "lucide-react";
import { Notice } from "./ui/Notice";
import { apiUrl } from "../lib/basePath";
import { sessionFetch } from "../lib/sessionFetch";
import { useI18n } from "../lib/i18n";
import type { TelegramConnectStart, TelegramConnectStatus, TelegramConnectedChat } from "../../../shared/telegram";

const POLL_INTERVAL_MS = 2_000;
const buttonClass = "inline-flex h-10 items-center justify-center gap-2 rounded-lg border border-gray-300 px-4 text-sm font-medium hover:bg-gray-50 disabled:opacity-60 dark:border-gray-700 dark:hover:bg-gray-800";

/** Finds the ID of a chat: the bot reads it from the message the administrator sends there. */
export function TelegramChatConnect({ onConnected, disabled = false }: { onConnected: (chat: TelegramConnectedChat) => void; disabled?: boolean }) {
    const { t } = useI18n();
    const [attempt, setAttempt] = useState<TelegramConnectStart | null>(null);
    const [status, setStatus] = useState<TelegramConnectStatus>({ status: 'waiting', problem: null });
    const [error, setError] = useState('');
    const [isStarting, setIsStarting] = useState(false);

    // The form passes a new callback on every render; polling must not restart for it.
    const onConnectedRef = useRef(onConnected);
    useEffect(() => {
        onConnectedRef.current = onConnected;
    });

    useEffect(() => {
        if (!attempt) return;
        const path = apiUrl(`/api/telegram/chats/connect/${attempt.id}`);
        let done = false;
        const timer = window.setInterval(() => {
            void sessionFetch(path)
                .then(async (response) => {
                    if (!response.ok) return;
                    const next = await response.json() as TelegramConnectStatus;
                    if (done) return;
                    setStatus(next);
                    if (next.status === 'waiting') return;
                    done = true;
                    window.clearInterval(timer);
                    if (next.chat) onConnectedRef.current(next.chat);
                })
                .catch(() => {});
        }, POLL_INTERVAL_MS);
        return () => {
            window.clearInterval(timer);
            // The bot stops listening once nobody waits.
            if (!done) void sessionFetch(path, { method: 'DELETE' }).catch(() => {});
            done = true;
        };
    }, [attempt]);

    const start = async () => {
        setIsStarting(true);
        setError('');
        try {
            const response = await sessionFetch(apiUrl('/api/telegram/chats/connect'), { method: 'POST' });
            const payload = await response.json().catch(() => ({})) as TelegramConnectStart & { error?: string };
            if (!response.ok) throw new Error(payload.error || t("pages.notifications.telegram.connectFailed"));
            setStatus({ status: 'waiting', problem: null });
            setAttempt(payload);
        } catch (cause) {
            setAttempt(null);
            setError(cause instanceof Error ? cause.message : t("pages.notifications.telegram.connectFailed"));
        } finally {
            setIsStarting(false);
        }
    };

    return (
        <div className="space-y-3 text-sm" aria-live="polite">
            {(!attempt || status.status !== 'waiting') && (
                <button type="button" onClick={() => void start()} disabled={disabled || isStarting} className={buttonClass}>
                    <Link2 className="h-4 w-4" aria-hidden="true" />
                    {t("pages.notifications.telegram.connect")}
                </button>
            )}
            {error && <Notice variant="warning">{error}</Notice>}
            {attempt && status.status === 'waiting' && (
                <div className="space-y-3 rounded-lg border border-gray-200 p-3 dark:border-gray-700">
                    <p>{t("pages.notifications.telegram.connectHelp")}</p>
                    <div className="flex flex-wrap gap-2">
                        <a href={attempt.privateUrl} target="_blank" rel="noreferrer" className={buttonClass}>
                            <ExternalLink className="h-4 w-4" aria-hidden="true" />
                            {t("pages.notifications.telegram.connectPrivate")}
                        </a>
                        <a href={attempt.groupUrl} target="_blank" rel="noreferrer" className={buttonClass}>
                            <ExternalLink className="h-4 w-4" aria-hidden="true" />
                            {t("pages.notifications.telegram.connectGroup")}
                        </a>
                    </div>
                    <p className="text-gray-500 dark:text-gray-400">{t("pages.notifications.telegram.connectTopic")}</p>
                    <code className="block select-all break-all rounded bg-gray-100 px-2 py-1 text-xs dark:bg-gray-800">{attempt.command}</code>
                    {status.problem && <Notice variant="warning">{t(`pages.settings.telegram.problem.${status.problem}`)}</Notice>}
                </div>
            )}
            {status.status === 'expired' && <Notice variant="warning">{t("pages.settings.telegramLink.attemptExpired")}</Notice>}
            {status.status === 'connected' && status.chat && (
                <Notice variant="info">{t("pages.notifications.telegram.connected", { name: status.chat.title })}</Notice>
            )}
        </div>
    );
}
