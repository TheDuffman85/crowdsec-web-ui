import { X } from 'lucide-react';
import { useI18n } from '../lib/i18n';

type FilterActionProps = {
    label: string;
    onClear: () => void;
};

export function FilterContextAction({ label, onClear }: FilterActionProps) {
    const { t } = useI18n();
    const clearLabel = t('components.quickFilters.clearSection', { field: label });
    return (
        <button type="button" onClick={onClear} aria-label={clearLabel} title={clearLabel}
            className="inline-flex min-h-8 max-w-full items-center gap-1 text-xs font-medium text-primary-700 hover:underline dark:text-primary-300">
            <span className="truncate">{label}</span>
            <X size={14} className="shrink-0" />
        </button>
    );
}

export function FilterChip({ label, clearLabel, onClear }: FilterActionProps & { clearLabel: string }) {
    return (
        <button type="button" onClick={onClear} aria-label={clearLabel} title={clearLabel}
            className="inline-flex min-h-8 max-w-full items-center gap-1.5 rounded-md border border-primary-200 bg-primary-50 px-2.5 text-xs font-medium text-primary-800 transition-colors hover:border-primary-400 dark:border-primary-800 dark:bg-primary-900/30 dark:text-primary-200 dark:hover:border-primary-500">
            <span className="truncate">{label}</span>
            <X size={14} className="shrink-0" />
        </button>
    );
}
