import { RefreshCw } from "lucide-react";
import { useI18n } from "../../lib/i18n";

export function TableErrorRow({ colSpan, message, onRetry }: { colSpan: number; message: string; onRetry: () => void }) {
    const { t } = useI18n();
    return (
        <tr>
            <td colSpan={colSpan} className="px-6 py-4 text-center text-sm">
                <p role="alert" className="text-red-600 dark:text-red-400">{message}</p>
                <button
                    type="button"
                    onClick={onRetry}
                    className="mt-3 inline-flex items-center gap-2 rounded-lg bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-700"
                >
                    <RefreshCw className="h-4 w-4" aria-hidden="true" />
                    {t('components.quickFilters.retry')}
                </button>
            </td>
        </tr>
    );
}
