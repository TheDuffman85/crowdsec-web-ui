import { useEffect, useMemo, useState } from 'react';
import { Download } from 'lucide-react';
import { EXPORT_FORMATS, getExportFields, type ExportFormat, type ExportPage } from '../../../shared/export';
import { useOptionalToast } from '../contexts/useToast';
import { fetchAlertsPaginated, fetchDecisionsPaginated } from '../lib/api';
import { apiUrl } from '../lib/basePath';
import { startDownload } from '../lib/download';
import { useI18n } from '../lib/i18n';
import type { TableColumnId } from '../types';
import { Modal } from './ui/Modal';

interface ListExportProps {
    page: ExportPage;
    /** The filters the page sends to the list endpoint. */
    filters: Record<string, string>;
    /** The fields of these columns are preselected. */
    visibleColumns: TableColumnId[];
    instanceNames: Array<{ id: string; name: string }>;
    disabled: boolean;
    /** Whether the page shows alerts as sessions, which the export does not. */
    groupedView?: boolean;
}

const checkboxClass = 'h-4 w-4 shrink-0 rounded border-gray-300 text-primary-600 focus:ring-primary-500';
const checkboxLabelClass = 'flex min-w-0 cursor-pointer items-center gap-2 text-sm text-gray-700 dark:text-gray-200';
const legendClass = 'text-sm font-medium text-gray-900 dark:text-gray-100';

/** The Export button of the Alerts and Decisions pages, with its dialog. */
export function ListExport(props: ListExportProps) {
    const { t } = useI18n();
    const [isOpen, setIsOpen] = useState(false);
    const label = t('components.export.button');

    return (
        <>
            <button
                type="button"
                onClick={() => setIsOpen(true)}
                disabled={props.disabled}
                aria-label={label}
                title={label}
                className="inline-flex shrink-0 items-center max-sm:size-9 max-sm:justify-center gap-1.5 rounded-md border border-gray-300 px-2 py-2 text-xs sm:px-3 sm:text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:border-gray-200 disabled:bg-transparent disabled:text-gray-500 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700 dark:disabled:border-gray-700 dark:disabled:text-gray-400"
            >
                <Download size={15} className="max-sm:size-[18px]" aria-hidden="true" />
                <span className="max-sm:hidden">{label}</span>
            </button>
            <Modal
                isOpen={isOpen}
                onClose={() => setIsOpen(false)}
                title={t(props.page === 'alerts' ? 'components.export.titleAlerts' : 'components.export.titleDecisions')}
                maxWidth="max-w-lg"
            >
                <ListExportContent {...props} onClose={() => setIsOpen(false)} />
            </Modal>
        </>
    );
}

function ListExportContent({ page, filters, visibleColumns, instanceNames, groupedView, onClose }: ListExportProps & { onClose: () => void }) {
    const { t } = useI18n();
    const toast = useOptionalToast();
    const [format, setFormat] = useState<ExportFormat>('csv');
    const [selectedFields, setSelectedFields] = useState<Set<string>>(() => new Set(
        getExportFields(page, 'json')
            .filter((field) => field.column && visibleColumns.includes(field.column))
            .map((field) => field.id),
    ));
    // The page hides both by default, which would silently drop most of a past period's bans.
    const [includeExpired, setIncludeExpired] = useState(!filters.expires_within && filters.include_expired === 'true');
    const [includeDuplicates, setIncludeDuplicates] = useState(filters.hide_duplicates === 'false');
    const [starting, setStarting] = useState(false);
    const [count, setCount] = useState<{ query: string; total: number } | null>(null);

    const availableFields = useMemo(() => getExportFields(page, format), [page, format]);
    const fields = availableFields.filter((field) => selectedFields.has(field.id)).map((field) => field.id);

    const query = useMemo(() => {
        const { include_expired: _expired, hide_duplicates: _duplicates, ...rest } = filters;
        const params = new URLSearchParams(rest);
        if (page === 'decisions' && includeExpired) params.set('include_expired', 'true');
        if (page === 'decisions' && includeDuplicates) params.set('hide_duplicates', 'false');
        return params.toString();
    }, [filters, includeDuplicates, includeExpired, page]);

    useEffect(() => {
        let current = true;
        const fetchPage = page === 'alerts' ? fetchAlertsPaginated : fetchDecisionsPaginated;
        // The count only informs: when it fails, the export stays available.
        fetchPage(1, 10, Object.fromEntries(new URLSearchParams(query)))
            .then((result) => { if (current) setCount({ query, total: result.pagination.total }); })
            .catch(() => {});
        return () => { current = false; };
    }, [page, query]);
    const total = count?.query === query ? count.total : null;

    const activeFilters: Array<{ label: string; value: string }> = [];
    if (filters.instance && filters.instance !== 'all') {
        activeFilters.push({
            label: t('tableColumns.instance'),
            value: instanceNames.find((instance) => instance.id === filters.instance)?.name ?? filters.instance,
        });
    }
    if (filters.q) activeFilters.push({ label: t('common.search'), value: filters.q });
    if (filters.dateStart) activeFilters.push({ label: t('components.quickFilters.from'), value: filters.dateStart.replace('T', ' ') });
    if (filters.dateEnd) activeFilters.push({ label: t('components.quickFilters.to'), value: filters.dateEnd.replace('T', ' ') });
    if (filters.expires_within) activeFilters.push({ label: t('pages.decisions.expiresWithin'), value: filters.expires_within });
    if (filters.alert_id) activeFilters.push({ label: t('tableColumns.alert'), value: filters.alert_id.split(',').map((id) => `#${id}`).join(', ') });
    if (filters.simulation) {
        activeFilters.push({ label: t('pages.dashboard.simulation'), value: t(filters.simulation === 'live' ? 'common.live' : 'pages.dashboard.simulation') });
    }

    const toggleField = (id: string) => setSelectedFields((current) => {
        const next = new Set(current);
        if (!next.delete(id)) next.add(id);
        return next;
    });

    const startExport = async () => {
        setStarting(true);
        try {
            const params = new URLSearchParams(query);
            params.set('format', format);
            params.set('fields', fields.join(','));
            if (!await startDownload(apiUrl(`/api/${page}/export?${params.toString()}`))) throw new Error('Export refused');
            toast?.addToast(t('pages.settings.exportStarted'), 'success');
            onClose();
        } catch {
            toast?.addToast(t('pages.settings.exportError'), 'danger');
            setStarting(false);
        }
    };

    return (
        <div className="space-y-5">
            <div className="space-y-2 text-sm text-gray-500 dark:text-gray-400">
                <p>{t('components.export.description')}</p>
                {groupedView && <p>{t('components.export.sessionsNote')}</p>}
                {activeFilters.length > 0 && (
                    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-md bg-gray-50 px-3 py-2 dark:bg-gray-900/50">
                        {activeFilters.map((filter) => (
                            <div key={filter.label} className="contents">
                                <dt>{filter.label}</dt>
                                <dd className="break-words text-gray-900 dark:text-gray-100">{filter.value}</dd>
                            </div>
                        ))}
                    </dl>
                )}
            </div>

            {page === 'decisions' && (
                <div className="space-y-2">
                    {!filters.expires_within && (
                        <label className={checkboxLabelClass}>
                            <input type="checkbox" className={checkboxClass} checked={includeExpired} disabled={starting} onChange={(event) => setIncludeExpired(event.target.checked)} />
                            {t('components.export.includeExpired')}
                        </label>
                    )}
                    {/* The decisions of an alert are always listed with their duplicates. */}
                    {!filters.alert_id && (
                        <label className={checkboxLabelClass}>
                            <input type="checkbox" className={checkboxClass} checked={includeDuplicates} disabled={starting} onChange={(event) => setIncludeDuplicates(event.target.checked)} />
                            {t('components.export.includeDuplicates')}
                        </label>
                    )}
                </div>
            )}

            <fieldset>
                <legend className={legendClass}>{t('components.export.format')}</legend>
                <div className="mt-2 flex gap-6">
                    {EXPORT_FORMATS.map((option) => (
                        <label key={option} className={checkboxLabelClass}>
                            <input
                                type="radio"
                                name={`${page}-export-format`}
                                className="h-4 w-4 border-gray-300 text-primary-600 focus:ring-primary-500"
                                checked={format === option}
                                disabled={starting}
                                onChange={() => setFormat(option)}
                            />
                            {option.toUpperCase()}
                        </label>
                    ))}
                </div>
            </fieldset>

            <fieldset>
                <legend className={legendClass}>{t('components.export.fields')}</legend>
                <div className="mt-1 flex gap-4 text-xs font-medium">
                    <button type="button" className="text-primary-600 hover:underline dark:text-primary-400" onClick={() => setSelectedFields(new Set(availableFields.map((field) => field.id)))}>
                        {t('components.export.selectAll')}
                    </button>
                    <button type="button" className="text-primary-600 hover:underline dark:text-primary-400" onClick={() => setSelectedFields(new Set())}>
                        {t('components.export.selectNone')}
                    </button>
                </div>
                <div className="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 min-[380px]:grid-cols-2">
                    {availableFields.map((field) => (
                        <label key={field.id} className={checkboxLabelClass}>
                            <input type="checkbox" className={checkboxClass} checked={selectedFields.has(field.id)} disabled={starting} onChange={() => toggleField(field.id)} />
                            <span className="min-w-0 break-words">{t(field.labelKey)}</span>
                        </label>
                    ))}
                </div>
            </fieldset>

            <div className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm text-gray-500 dark:text-gray-400" aria-live="polite">
                    {fields.length === 0
                        ? t('components.export.fieldsRequired')
                        : total !== null && t('components.export.matchingRows', { count: total })}
                </p>
                <div className="ml-auto flex items-center gap-2">
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-md border border-gray-300 dark:border-gray-600 px-4 py-2 text-sm font-medium text-gray-700 dark:text-gray-200 transition-colors hover:bg-gray-50 dark:hover:bg-gray-700"
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        type="button"
                        onClick={() => void startExport()}
                        disabled={starting || fields.length === 0 || total === 0}
                        className="inline-flex items-center gap-2 rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
                    >
                        <Download size={16} aria-hidden="true" />
                        {starting ? t('pages.settings.exportPreparing') : t('components.export.download')}
                    </button>
                </div>
            </div>
        </div>
    );
}
