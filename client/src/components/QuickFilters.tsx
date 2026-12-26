import {
    useCallback,
    useEffect,
    useLayoutEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { createPortal } from 'react-dom';
import {
    ChevronDown,
    CircleAlert,
    Filter,
    RefreshCw,
    Search,
    X,
} from 'lucide-react';
import { fetchFacet } from '../lib/api';
import { getBrowserTimeZone, useDateTime } from '../lib/dateTime';
import { useI18n } from '../lib/i18n';
import { DECISION_EXPIRY_WINDOWS, type DecisionExpiryWindow } from '../../../shared/duration';
import {
    compileAlertSearch,
    compileDecisionSearch,
    getSearchFacetSelection,
    removeSearchField,
    serializeSearchNode,
    type SearchDateRange,
    type SearchFacetSelection,
    type SearchNode,
} from '../../../shared/search';
import type { FacetField, FacetValue } from '../types';
import type { QuickFilterSimulationValue } from '../lib/quickFilters';

export interface QuickFilterDefinition {
    field: FacetField;
    label: string;
    defaultSelection?: SearchFacetSelection;
    applicable?: boolean;
}

export type QuickFilterSectionId = FacetField | 'date' | 'simulation';

interface QuickFilterSimulation {
    value: QuickFilterSimulationValue;
    onChange: (value: QuickFilterSimulationValue) => void;
}

interface QuickFiltersProps {
    page: 'alerts' | 'decisions';
    fields: QuickFilterDefinition[];
    sectionOrder?: QuickFilterSectionId[];
    hiddenSectionOrder?: QuickFilterSectionId[];
    unavailableSectionOrder?: QuickFilterSectionId[];
    filters: Record<string, string>;
    searchAst: SearchNode | null;
    onSelectionChange: (field: FacetField, selection: SearchFacetSelection, expiresWithin?: DecisionExpiryWindow) => void;
    dateRange: SearchDateRange;
    onDateRangeChange: (range: SearchDateRange) => void;
    onClearAll: () => void;
    /** A custom query may be active even when the drawer cannot represent it. */
    onResetQuery?: () => void;
    lookbackHours?: number;
    simulation?: QuickFilterSimulation;
    getSelection?: (field: FacetField, selection: SearchFacetSelection) => SearchFacetSelection;
    formatValue?: (field: FacetField, value: string) => string;
    getSearchValues?: (field: FacetField, search: string) => string[];
    busy?: boolean;
    refreshKey?: number | string;
    triggerClassName?: string;
    disabledReason?: string;
    onOpenChange?: (open: boolean) => void;
}

export function QuickFilters({
    page,
    fields,
    sectionOrder,
    hiddenSectionOrder,
    unavailableSectionOrder,
    filters,
    searchAst,
    onSelectionChange,
    dateRange,
    onDateRangeChange,
    onClearAll,
    onResetQuery,
    lookbackHours = 168,
    simulation,
    getSelection,
    formatValue,
    getSearchValues,
    busy = false,
    refreshKey = 0,
    triggerClassName,
    disabledReason,
    onOpenChange,
}: QuickFiltersProps) {
    const { t } = useI18n();
    const [drawerOpen, setDrawerOpen] = useState(false);
    const [openFields, setOpenFields] = useState<Set<QuickFilterSectionId>>(() => new Set());
    const triggerRef = useRef<HTMLButtonElement>(null);
    const drawerRef = useRef<HTMLDivElement>(null);
    const closeButtonRef = useRef<HTMLButtonElement>(null);
    const enabled = drawerOpen && !disabledReason;
    const activeCount = useMemo(() => fields.reduce((count, definition) => {
        const selection = getSelection?.(
            definition.field,
            getSearchFacetSelection(searchAst, definition.field),
        ) ?? getSearchFacetSelection(searchAst, definition.field);
        return count + getActiveSelectionCount(definition, selection, filters.expires_within);
    }, Number(Boolean(dateRange.start))
        + Number(Boolean(dateRange.end))
        + getSimulationActiveCount(simulation?.value)), [
        dateRange.end,
        dateRange.start,
        fields,
        filters.expires_within,
        getSelection,
        searchAst,
        simulation?.value,
    ]);

    const changeDrawerOpen = useCallback((open: boolean) => {
        setDrawerOpen(open);
        onOpenChange?.(open);
    }, [onOpenChange]);

    useEffect(() => {
        if (!drawerOpen) return;
        const trigger = triggerRef.current;
        const previousOverflow = document.body.style.overflow;
        document.body.style.overflow = 'hidden';
        closeButtonRef.current?.focus();

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key === 'Escape') {
                changeDrawerOpen(false);
                return;
            }
            if (event.key !== 'Tab' || !drawerRef.current) return;
            const focusable = Array.from(drawerRef.current.querySelectorAll<HTMLElement>(
                'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
            ));
            if (focusable.length === 0) return;
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        };

        document.addEventListener('keydown', handleKeyDown);
        return () => {
            document.body.style.overflow = previousOverflow;
            document.removeEventListener('keydown', handleKeyDown);
            trigger?.focus();
        };
    }, [changeDrawerOpen, drawerOpen]);

    const toggleField = (field: QuickFilterSectionId) => {
        setOpenFields((current) => {
            const next = new Set(current);
            if (next.has(field)) next.delete(field);
            else next.add(field);
            return next;
        });
    };

    const content = (
        <FacetGroups
            page={page}
            fields={fields}
            sectionOrder={sectionOrder}
            hiddenSectionOrder={hiddenSectionOrder}
            unavailableSectionOrder={unavailableSectionOrder}
            filters={filters}
            searchAst={searchAst}
            dateRange={dateRange}
            onDateRangeChange={onDateRangeChange}
            lookbackHours={lookbackHours}
            simulation={simulation}
            openFields={openFields}
            enabled={enabled && !busy}
            onToggleField={toggleField}
            onSelectionChange={onSelectionChange}
            getSelection={getSelection}
            formatValue={formatValue}
            getSearchValues={getSearchValues}
            refreshKey={refreshKey}
        />
    );

    const canClearFacets = !disabledReason && activeCount > 0;
    const clearAction = canClearFacets ? onClearAll : onResetQuery;
    const clearLabel = t(canClearFacets ? 'components.quickFilters.clearAll' : 'common.resetAllFilters');
    const trigger = (
        <button
            ref={triggerRef}
            type="button"
            onClick={() => changeDrawerOpen(true)}
            disabled={Boolean(disabledReason)}
            title={disabledReason}
            className={`inline-flex items-center justify-center gap-2 border bg-white text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 disabled:cursor-not-allowed disabled:border-amber-300 disabled:bg-amber-50 disabled:text-amber-700 disabled:opacity-80 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700 dark:disabled:border-amber-700 dark:disabled:bg-amber-950/30 dark:disabled:text-amber-300 ${
                triggerClassName
                    ?? 'min-h-11 rounded-md border-gray-300 px-3 dark:border-gray-700'
            }`}
            aria-haspopup="dialog"
            aria-expanded={drawerOpen}
            aria-label={disabledReason
                ? `${t('components.quickFilters.filters')}: ${disabledReason}`
                : t('components.quickFilters.filters')}
        >
            <Filter size={18} aria-hidden="true" />
            {disabledReason && <CircleAlert size={16} aria-hidden="true" />}
            {canClearFacets && (
                <span className="min-w-5 rounded-full bg-primary-600 px-1.5 text-xs text-white">
                    {activeCount}
                </span>
            )}
            {clearAction && <span className="h-5 w-2 shrink-0" aria-hidden="true" />}
        </button>
    );

    return (
        <>
            <div className="relative inline-flex shrink-0">
                {trigger}
                {clearAction && (
                    <button
                        type="button"
                        onClick={clearAction}
                        className="absolute inset-y-0 right-0 inline-flex w-7 items-center justify-center rounded-r-md text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-700 focus-visible:z-10 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-gray-100"
                        aria-label={clearLabel}
                        title={clearLabel}
                    >
                        <X size={16} aria-hidden="true" />
                    </button>
                )}
            </div>
            {drawerOpen && createPortal(
                <div className="fixed inset-0 z-[10000]">
                    <button
                        type="button"
                        className="absolute inset-0 bg-black/50"
                        onClick={() => changeDrawerOpen(false)}
                        aria-label={t('components.quickFilters.close')}
                    />
                    <div
                        ref={drawerRef}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby="quick-filters-drawer-title"
                        className="absolute inset-y-0 right-0 flex w-[min(100vw,24rem)] flex-col bg-white pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)] shadow-2xl dark:bg-gray-800"
                    >
                        <div className="flex min-h-16 shrink-0 items-center justify-between gap-2 border-b border-gray-200 px-4 dark:border-gray-700">
                            <h2 id="quick-filters-drawer-title" className="truncate text-lg font-semibold">
                                {t('components.quickFilters.title')}
                            </h2>
                            <button
                                ref={closeButtonRef}
                                type="button"
                                onClick={() => changeDrawerOpen(false)}
                                className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 dark:text-gray-300 dark:hover:bg-gray-700"
                                aria-label={t('components.quickFilters.close')}
                            >
                                <X size={20} />
                            </button>
                        </div>
                        <div className="min-h-0 flex-1 overflow-y-auto p-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
                            {content}
                        </div>
                    </div>
                </div>,
                document.body,
            )}
        </>
    );
}

export function QuickFilterDisabledNotice({ reason }: { reason: string }) {
    const { t } = useI18n();
    return (
        <p
            role="status"
            className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-300"
        >
            <CircleAlert className="mt-0.5 shrink-0" size={14} aria-hidden="true" />
            <span>
                <span className="font-semibold">{t('components.quickFilters.disabledTitle')}:</span>{' '}
                {reason}
            </span>
        </p>
    );
}

interface FacetGroupsProps extends Omit<QuickFiltersProps, 'busy' | 'onClearAll' | 'onResetQuery'> {
    openFields: Set<QuickFilterSectionId>;
    enabled: boolean;
    onToggleField: (field: QuickFilterSectionId) => void;
}

function FacetGroups({
    page,
    fields,
    sectionOrder,
    hiddenSectionOrder = [],
    unavailableSectionOrder = [],
    filters,
    searchAst,
    dateRange,
    onDateRangeChange,
    lookbackHours = 168,
    simulation,
    openFields,
    enabled,
    onToggleField,
    onSelectionChange,
    getSelection,
    formatValue,
    getSearchValues,
    refreshKey,
}: FacetGroupsProps) {
    const { t } = useI18n();
    const definitions = new Map(fields.map((definition) => [definition.field, definition]));
    const orderedSections = addSimulationAfterScenario(
        sectionOrder ?? ['date', ...fields.map((definition) => definition.field)],
        Boolean(simulation),
    );
    const orderedHiddenSections = addSimulationAfterScenario(
        hiddenSectionOrder,
        Boolean(simulation),
    );

    return (
        <div>
            <div className="divide-y divide-gray-200 dark:divide-gray-700">
                {renderFilterGroups(orderedSections, definitions, {
                    page,
                    filters,
                    searchAst,
                    dateRange,
                    onDateRangeChange,
                    lookbackHours,
                    simulation,
                    openFields,
                    enabled,
                    onToggleField,
                    onSelectionChange,
                    getSelection,
                    formatValue,
                    getSearchValues,
                    refreshKey,
                })}
            </div>
            {orderedHiddenSections.length > 0 && (
                <section
                    className="mt-4 border-t border-gray-300 pt-4 dark:border-gray-600"
                    aria-labelledby="quick-filters-hidden-columns-title"
                >
                    <h3
                        id="quick-filters-hidden-columns-title"
                        className="px-2 pb-2 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400"
                    >
                        {t('components.quickFilters.hiddenColumns')}
                    </h3>
                    <div className="divide-y divide-gray-200 dark:divide-gray-700">
                        {renderFilterGroups(orderedHiddenSections, definitions, {
                            page,
                            filters,
                            searchAst,
                            dateRange,
                            onDateRangeChange,
                            lookbackHours,
                            simulation,
                            openFields,
                            enabled,
                            onToggleField,
                            onSelectionChange,
                            getSelection,
                            formatValue,
                            getSearchValues,
                            refreshKey,
                        })}
                    </div>
                </section>
            )}
            {unavailableSectionOrder.length > 0 && (
                <section
                    className="mt-4 border-t border-gray-300 pt-4 dark:border-gray-600"
                    aria-labelledby="quick-filters-unavailable-title"
                >
                    <h3
                        id="quick-filters-unavailable-title"
                        className="px-2 pb-2 text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400"
                    >
                        {t('components.quickFilters.unavailable')}
                    </h3>
                    <div className="divide-y divide-gray-200 dark:divide-gray-700">
                        {renderFilterGroups(unavailableSectionOrder, definitions, {
                            page,
                            filters,
                            searchAst,
                            dateRange,
                            onDateRangeChange,
                            lookbackHours,
                            simulation,
                            openFields,
                            enabled,
                            onToggleField,
                            onSelectionChange,
                            getSelection,
                            formatValue,
                            getSearchValues,
                            refreshKey,
                        })}
                    </div>
                </section>
            )}
        </div>
    );
}

interface FilterGroupRenderOptions {
    page: QuickFiltersProps['page'];
    filters: QuickFiltersProps['filters'];
    searchAst: QuickFiltersProps['searchAst'];
    dateRange: QuickFiltersProps['dateRange'];
    onDateRangeChange: QuickFiltersProps['onDateRangeChange'];
    lookbackHours: number;
    simulation?: QuickFiltersProps['simulation'];
    openFields: FacetGroupsProps['openFields'];
    enabled: boolean;
    onToggleField: FacetGroupsProps['onToggleField'];
    onSelectionChange: QuickFiltersProps['onSelectionChange'];
    getSelection?: QuickFiltersProps['getSelection'];
    formatValue?: QuickFiltersProps['formatValue'];
    getSearchValues?: QuickFiltersProps['getSearchValues'];
    refreshKey?: QuickFiltersProps['refreshKey'];
}

function renderFilterGroups(
    sections: QuickFilterSectionId[],
    definitions: Map<FacetField, QuickFilterDefinition>,
    options: FilterGroupRenderOptions,
) {
    return sections.map((section) => {
        if (section === 'date') {
            return (
                <DateTimeFilterGroup
                    key="date"
                    open={options.openFields.has('date')}
                    onToggle={() => options.onToggleField('date')}
                    range={options.dateRange}
                    onChange={options.onDateRangeChange}
                    lookbackHours={options.lookbackHours}
                />
            );
        }
        if (section === 'simulation') {
            if (!options.simulation) return null;
            return (
                <SimulationFilterGroup
                    key="simulation"
                    open={options.openFields.has('simulation')}
                    enabled={options.enabled}
                    value={options.simulation.value}
                    onToggle={() => options.onToggleField('simulation')}
                    onChange={options.simulation.onChange}
                />
            );
        }

        const definition = definitions.get(section);
        if (!definition) return null;
        return (
            <FacetGroup
                key={definition.field}
                page={options.page}
                definition={definition}
                filters={options.filters}
                searchAst={options.searchAst}
                open={options.openFields.has(definition.field)}
                enabled={options.enabled}
                onToggle={() => options.onToggleField(definition.field)}
                onSelectionChange={options.onSelectionChange}
                getSelection={options.getSelection}
                formatValue={options.formatValue}
                getSearchValues={options.getSearchValues}
                refreshKey={options.refreshKey}
            />
        );
    });
}

function addSimulationAfterScenario(
    sections: QuickFilterSectionId[],
    enabled: boolean,
): QuickFilterSectionId[] {
    if (!enabled || sections.includes('simulation')) return sections;
    const scenarioIndex = sections.indexOf('scenario');
    if (scenarioIndex < 0) return sections;
    return [
        ...sections.slice(0, scenarioIndex + 1),
        'simulation',
        ...sections.slice(scenarioIndex + 1),
    ];
}

interface SimulationFilterGroupProps {
    open: boolean;
    enabled: boolean;
    value: QuickFilterSimulationValue;
    onToggle: () => void;
    onChange: (value: QuickFilterSimulationValue) => void;
}

function SimulationFilterGroup({
    open,
    enabled,
    value,
    onToggle,
    onChange,
}: SimulationFilterGroupProps) {
    const { t } = useI18n();
    const options: Array<{ value: 'live' | 'simulated'; label: string }> = [
        { value: 'live', label: t('common.live') },
        { value: 'simulated', label: t('pages.dashboard.simulation') },
    ];
    const isChecked = (option: 'live' | 'simulated') => (
        value === 'all' || value === option
    );
    const toggleOption = (option: 'live' | 'simulated') => {
        const liveChecked = isChecked('live');
        const simulatedChecked = isChecked('simulated');
        const nextLiveChecked = option === 'live' ? !liveChecked : liveChecked;
        const nextSimulatedChecked = option === 'simulated' ? !simulatedChecked : simulatedChecked;
        if (nextLiveChecked && nextSimulatedChecked) onChange('all');
        else if (nextLiveChecked) onChange('live');
        else if (nextSimulatedChecked) onChange('simulated');
        else onChange('none');
    };

    return (
        <section className="py-1">
            <div className="flex min-h-11 items-center gap-1">
                <button
                    type="button"
                    onClick={onToggle}
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm font-semibold hover:bg-gray-50 dark:hover:bg-gray-700"
                    aria-expanded={open}
                >
                    <ChevronDown
                        size={16}
                        className={`shrink-0 transition-transform ${open ? '' : '-rotate-90'}`}
                        aria-hidden="true"
                    />
                    <span className="truncate">{t('pages.dashboard.mode')}</span>
                </button>
                <ActiveFilterControls
                    count={getSimulationActiveCount(value)}
                    clearLabel={t('components.quickFilters.clearSection', {
                        field: t('pages.dashboard.mode'),
                    })}
                    onClear={() => onChange('all')}
                />
            </div>
            {open && (
                <div className="pb-2 pl-2">
                    {options.map((option) => (
                        <div
                            key={option.value}
                            className="flex min-h-11 items-center rounded-md hover:bg-gray-50 dark:hover:bg-gray-700/60"
                        >
                            <label className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center">
                                <input
                                    type="checkbox"
                                    value={option.value}
                                    checked={isChecked(option.value)}
                                    disabled={!enabled}
                                    onChange={() => toggleOption(option.value)}
                                    aria-label={t('components.quickFilters.toggleValue', {
                                        value: option.label,
                                        field: t('pages.dashboard.mode'),
                                    })}
                                    className="h-5 w-5 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                                />
                            </label>
                            <button
                                type="button"
                                disabled={!enabled}
                                onClick={() => onChange(option.value)}
                                className="min-w-0 flex-1 self-stretch truncate text-left text-sm"
                            >
                                {option.label}
                            </button>
                        </div>
                    ))}
                </div>
            )}
        </section>
    );
}

function getSimulationActiveCount(value?: QuickFilterSimulationValue): number {
    if (value === 'none') return 2;
    return value && value !== 'all' ? 1 : 0;
}

interface DateTimeFilterGroupProps {
    open: boolean;
    onToggle: () => void;
    range: SearchDateRange;
    onChange: (range: SearchDateRange) => void;
    lookbackHours: number;
}

function DateTimeFilterGroup({
    open,
    onToggle,
    range,
    onChange,
    lookbackHours,
}: DateTimeFilterGroupProps) {
    const { language, t } = useI18n();
    const { timeZone } = useDateTime();
    const startValue = toDateTimeLocalValue(range.start);
    const endValue = toDateTimeLocalValue(range.end);
    const activeCount = Number(Boolean(range.start)) + Number(Boolean(range.end));
    const presets = getDateTimePresets(
        new Date(),
        timeZone ?? getBrowserTimeZone(),
        lookbackHours,
    );

    return (
        <section className="py-1">
            <div className="flex min-h-11 items-center gap-1">
                <button
                    type="button"
                    onClick={onToggle}
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm font-semibold hover:bg-gray-50 dark:hover:bg-gray-700"
                    aria-expanded={open}
                >
                    <ChevronDown
                        size={16}
                        className={`shrink-0 transition-transform ${open ? '' : '-rotate-90'}`}
                        aria-hidden="true"
                    />
                    <span className="truncate">{t('components.quickFilters.date')}</span>
                </button>
                <ActiveFilterControls
                    count={activeCount}
                    clearLabel={t('components.quickFilters.clearDateTime')}
                    onClear={() => onChange({ start: '', end: '' })}
                />
            </div>
            {open && (
                <div className="space-y-4 px-2 pb-4">
                    <fieldset>
                        <legend className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-300">
                            {t('components.quickFilters.quickRanges')}
                        </legend>
                        <div className="grid grid-cols-2 gap-2">
                            {presets.map((preset) => {
                                const selected = toHourPrecision(range.start) === preset.start
                                    && !range.end;
                                return (
                                    <button
                                        key={preset.hours}
                                        type="button"
                                        aria-pressed={selected}
                                        onClick={() => onChange({ start: preset.start, end: '' })}
                                        className={`min-h-11 rounded-md border px-3 py-2 text-sm font-medium transition-colors ${
                                            selected
                                                ? 'border-primary-600 bg-primary-50 text-primary-700 dark:border-primary-400 dark:bg-primary-900 dark:text-primary-100'
                                                : 'border-gray-300 bg-white text-gray-700 hover:border-primary-400 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:border-primary-500 dark:hover:bg-gray-700'
                                        }`}
                                    >
                                        {formatDateTimePresetLabel(preset, language, t)}
                                    </button>
                                );
                            })}
                        </div>
                    </fieldset>
                    <div
                        className="flex items-center gap-3 text-xs font-medium text-gray-500 dark:text-gray-400"
                        aria-hidden="true"
                    >
                        <span className="h-px flex-1 bg-gray-200 dark:bg-gray-700" />
                        <span>{t('components.quickFilters.customRange')}</span>
                        <span className="h-px flex-1 bg-gray-200 dark:bg-gray-700" />
                    </div>
                    <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">
                        <span className="mb-1 block">{t('components.quickFilters.from')}</span>
                        <input
                            type="datetime-local"
                            step={3600}
                            value={startValue}
                            max={endValue || undefined}
                            onChange={(event) => onChange({
                                start: toHourPrecision(event.target.value),
                                end: toHourPrecision(range.end),
                            })}
                            className="min-h-11 min-w-0 w-full rounded-md border border-gray-300 bg-white px-2 text-base outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 sm:text-sm dark:border-gray-600 dark:bg-gray-900"
                        />
                    </label>
                    <label className="block text-xs font-medium text-gray-600 dark:text-gray-300">
                        <span className="mb-1 block">{t('components.quickFilters.to')}</span>
                        <input
                            type="datetime-local"
                            step={3600}
                            value={endValue}
                            min={startValue || undefined}
                            onChange={(event) => onChange({
                                start: toHourPrecision(range.start),
                                end: toHourPrecision(event.target.value),
                            })}
                            className="min-h-11 min-w-0 w-full rounded-md border border-gray-300 bg-white px-2 text-base outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 sm:text-sm dark:border-gray-600 dark:bg-gray-900"
                        />
                    </label>
                </div>
            )}
        </section>
    );
}

type DateTimePresetUnit = 'minute' | 'hour' | 'day';

interface DateTimePreset {
    hours: number;
    preferredUnit?: DateTimePresetUnit;
    start: string;
}

const DATE_TIME_PRESET_CANDIDATES = [
    { hours: 1, preferredUnit: 'hour' },
    { hours: 24, preferredUnit: 'hour' },
    { hours: 48, preferredUnit: 'hour' },
    { hours: 12, preferredUnit: 'hour' },
    { hours: 6, preferredUnit: 'hour' },
    { hours: 0.5, preferredUnit: 'minute' },
    { hours: 0.25, preferredUnit: 'minute' },
    { hours: 5 / 60, preferredUnit: 'minute' },
    { hours: 1 / 60, preferredUnit: 'minute' },
] as const;

function getDateTimePresets(
    now: Date,
    timeZone: string | null,
    configuredLookbackHours: number,
): DateTimePreset[] {
    const lookbackHours = Number.isFinite(configuredLookbackHours) && configuredLookbackHours > 0
        ? configuredLookbackHours
        : 168;
    const shorterPresets: Array<{
        hours: number;
        preferredUnit?: DateTimePresetUnit;
    }> = DATE_TIME_PRESET_CANDIDATES
        .filter(({ hours }) => hours < lookbackHours)
        .slice(0, 3)
        .map((preset) => ({ ...preset }))
        .sort((left, right) => left.hours - right.hours);
    const durations = [...shorterPresets, { hours: lookbackHours }];

    return durations.map(({ hours, preferredUnit }) => {
        const start = new Date(now.getTime() - hours * 60 * 60 * 1000);
        return { hours, preferredUnit, start: formatHour(start, timeZone) };
    });
}

function formatDateTimePresetLabel(
    preset: Pick<DateTimePreset, 'hours' | 'preferredUnit'>,
    language: string,
    t: ReturnType<typeof useI18n>['t'],
): string {
    const unit = preset.preferredUnit ?? getDateTimePresetUnit(preset.hours);
    const rawCount = unit === 'minute'
        ? preset.hours * 60
        : unit === 'day'
            ? preset.hours / 24
            : preset.hours;
    const count = Math.round(rawCount);
    const formattedCount = new Intl.NumberFormat(language).format(count);
    const singular = count === 1;
    const key = unit === 'minute'
        ? singular
            ? 'components.quickFilters.lastMinute'
            : 'components.quickFilters.lastMinutes'
        : unit === 'day'
            ? singular
                ? 'components.quickFilters.lastDay'
                : 'components.quickFilters.lastDays'
            : singular
                ? 'components.quickFilters.lastHour'
                : 'components.quickFilters.lastHours';
    return t(key, { count: formattedCount });
}

function getDateTimePresetUnit(hours: number): DateTimePresetUnit {
    if (!Number.isInteger(hours)) return 'minute';
    if (hours % 24 === 0) return 'day';
    return 'hour';
}

function formatHour(value: Date, timeZone: string | null): string {
    if (timeZone) {
        const parts = new Intl.DateTimeFormat('en', {
            timeZone,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(value);
        const part = (type: Intl.DateTimeFormatPartTypes) => (
            parts.find((candidate) => candidate.type === type)?.value ?? ''
        );
        return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:00`;
    }

    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, '0');
    const day = String(value.getDate()).padStart(2, '0');
    const hour = String(value.getHours()).padStart(2, '0');
    return `${year}-${month}-${day}T${hour}:00`;
}

function toDateTimeLocalValue(value: string): string {
    if (!value) return '';
    const match = value.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}))?/);
    if (!match) return '';
    return `${match[1]}T${match[2] || '00'}:00`;
}

function toHourPrecision(value: string): string {
    if (!value) return '';
    const match = value.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})/);
    return match ? `${match[1]}T${match[2]}:00` : '';
}

interface FacetGroupProps {
    page: 'alerts' | 'decisions';
    definition: QuickFilterDefinition;
    filters: Record<string, string>;
    searchAst: SearchNode | null;
    open: boolean;
    enabled: boolean;
    onToggle: () => void;
    onSelectionChange: QuickFiltersProps['onSelectionChange'];
    getSelection?: QuickFiltersProps['getSelection'];
    formatValue?: QuickFiltersProps['formatValue'];
    getSearchValues?: QuickFiltersProps['getSearchValues'];
    refreshKey?: number | string;
}

function FacetGroup({
    page,
    definition,
    filters,
    searchAst,
    open,
    enabled,
    onToggle,
    onSelectionChange,
    getSelection,
    formatValue,
    getSearchValues,
    refreshKey,
}: FacetGroupProps) {
    const { language, t } = useI18n();
    const [searchOpen, setSearchOpen] = useState(false);
    const [search, setSearch] = useState('');
    const [debouncedSearch, setDebouncedSearch] = useState('');
    const [retryKey, setRetryKey] = useState(0);
    const [pagination, setPagination] = useState({ baseKey: '', offset: 0 });
    const [result, setResult] = useState<FacetResult>({
        baseKey: '',
        refreshKey: '',
        requestKey: '',
        values: [],
        hasMore: false,
        error: false,
        reloading: false,
        nextOffset: 0,
    });
    const resultRef = useRef(result);
    useLayoutEffect(() => {
        resultRef.current = result;
    });
    const requestGenerationRef = useRef(0);
    const numberFormatter = useMemo(() => new Intl.NumberFormat(language), [language]);
    const searchValues = useMemo(
        () => debouncedSearch ? getSearchValues?.(definition.field, debouncedSearch) || [] : [],
        [debouncedSearch, definition.field, getSearchValues],
    );
    // The server ignores a facet's own selection when listing its values, so
    // toggling one of them must not reset the values loaded through "Show more".
    const scopeKey = useMemo(
        () => getFacetScopeKey(page, definition.field, filters),
        [definition.field, filters, page],
    );
    const filtersRef = useRef(filters);
    useLayoutEffect(() => {
        filtersRef.current = filters;
    });
    // The server lists a facet's selected values first. "Show more" asks with the
    // filters that loaded the first page, so a selection changed since then
    // keeps that order and no value is skipped or repeated across pages.
    const firstPageFiltersRef = useRef<{ baseKey: string; filters: Record<string, string> } | null>(null);
    const searchValuesKey = JSON.stringify(searchValues);
    // A data refresh is not part of this key: it reloads the values already shown
    // instead of collapsing a list expanded through "Show more".
    const requestBaseKey = `${scopeKey}\u0000${debouncedSearch}\u0000${searchValuesKey}`;
    const refreshValue = String(refreshKey);
    // A later page only continues the list it was asked for. Once another scope
    // replaced that list, returning to the scope starts again from the first page.
    const offset = pagination.baseKey === requestBaseKey && result.baseKey === requestBaseKey
        ? pagination.offset
        : 0;
    const requestKey = `${requestBaseKey}\u0000${refreshValue}\u0000${offset}\u0000${retryKey}`;
    // Keep the last successful values visible while a changed filter waits for the
    // primary list and its replacement facet request to settle. Clearing here
    // makes every checkbox interaction flash an empty/loading state.
    const values = result.values;
    const hasMore = result.baseKey === requestBaseKey && result.hasMore;
    const error = result.requestKey === requestKey && result.error;
    const applicable = definition.applicable !== false;
    const active = open && enabled && applicable;
    // Reopening a facet reloads the values it shows, so counts that depend on the
    // current time are up to date. Marking that here, while rendering, keeps
    // "Show more" hidden until the reload has finished.
    const [wasActive, setWasActive] = useState(active);
    if (active !== wasActive) {
        setWasActive(active);
        if (active && result.baseKey === requestBaseKey && result.requestKey === requestKey) {
            setResult((current) => ({ ...current, reloading: true, error: false }));
        }
    }
    const loading = active && (result.requestKey !== requestKey || (result.reloading && !result.error));
    const selection = getSelection?.(
        definition.field,
        getSearchFacetSelection(searchAst, definition.field),
    ) ?? getSearchFacetSelection(searchAst, definition.field);
    const activeCount = getActiveSelectionCount(definition, selection, filters.expires_within);

    useEffect(() => {
        const timeout = window.setTimeout(() => setDebouncedSearch(search.trim()), 300);
        return () => window.clearTimeout(timeout);
    }, [search]);

    useEffect(() => {
        if (!active) return;
        // Every run makes earlier responses stale, including runs that fetch
        // nothing: a response for another scope must not replace this one.
        const generation = ++requestGenerationRef.current;
        const shown = resultRef.current;
        // A reload already loaded this request and moved the pagination to match.
        if (shown.requestKey === requestKey && !shown.error && !shown.reloading) return;
        const controller = new AbortController();

        if (
            shown.baseKey === requestBaseKey
            && (shown.refreshKey !== refreshValue || shown.reloading)
        ) {
            // A data refresh, or reopening the facet, reloads as many values as the
            // list shows, so values loaded through "Show more" stay visible and
            // counts that depend on the current time are up to date. It asks with
            // the filters that loaded the first page, so values selected since
            // then keep their place instead of moving to the top.
            const firstPage = firstPageFiltersRef.current;
            const requestFilters = firstPage?.baseKey === requestBaseKey
                ? firstPage.filters
                : filtersRef.current;
            void reloadFacetValues(
                page,
                definition.field,
                requestFilters,
                debouncedSearch,
                searchValues,
                Math.max(FACET_FIRST_PAGE_LIMIT, shown.values.length),
                controller.signal,
            ).then((reloaded) => {
                if (controller.signal.aborted || generation !== requestGenerationRef.current) return;
                firstPageFiltersRef.current = { baseKey: requestBaseKey, filters: requestFilters };
                // The last batch's offset stands for the list: "Show more" then asks
                // for a larger offset, and stays a different request. The result
                // carries the matching request key, so it is not fetched again.
                const lastOffset = reloaded.lastOffset;
                const nextRequestKey = `${requestBaseKey}\u0000${refreshValue}\u0000${lastOffset}\u0000${retryKey}`;
                setPagination({ baseKey: requestBaseKey, offset: lastOffset });
                setResult({
                    baseKey: requestBaseKey,
                    refreshKey: refreshValue,
                    requestKey: nextRequestKey,
                    values: reloaded.values,
                    hasMore: reloaded.hasMore,
                    error: false,
                    reloading: false,
                    nextOffset: reloaded.nextOffset,
                });
            }).catch((requestError) => {
                if (controller.signal.aborted) return;
                console.error(`Failed to load ${definition.field} facet`, requestError);
                if (generation === requestGenerationRef.current) {
                    setResult((current) => ({
                        ...current,
                        requestKey,
                        hasMore: false,
                        error: true,
                        reloading: true,
                    }));
                }
            });
            return () => controller.abort();
        }

        const firstPage = firstPageFiltersRef.current;
        const requestFilters = offset > 0 && firstPage?.baseKey === requestBaseKey
            ? firstPage.filters
            : filtersRef.current;

        void fetchFacet(page, definition.field, requestFilters, {
            search: debouncedSearch,
            searchValues,
            offset,
            limit: offset === 0 ? FACET_FIRST_PAGE_LIMIT : FACET_NEXT_PAGE_LIMIT,
            signal: controller.signal,
        }).then((response) => {
            if (controller.signal.aborted || generation !== requestGenerationRef.current) return;
            if (offset === 0) {
                firstPageFiltersRef.current = { baseKey: requestBaseKey, filters: requestFilters };
                // A new first page collapses the list, so an earlier "Show more" is not resumed.
                setPagination((current) => (current.offset === 0 ? current : { baseKey: '', offset: 0 }));
            }
            setResult((current) => ({
                baseKey: requestBaseKey,
                refreshKey: refreshValue,
                requestKey,
                values: offset === 0 || current.baseKey !== requestBaseKey
                    ? response.values
                    : mergeFacetValues(current.values, response.values),
                hasMore: response.has_more && response.values.length > 0,
                error: false,
                reloading: false,
                nextOffset: offset + response.values.length,
            }));
        }).catch((requestError) => {
            if (controller.signal.aborted) return;
            console.error(`Failed to load ${definition.field} facet`, requestError);
            if (generation === requestGenerationRef.current) {
                setResult((current) => ({
                    baseKey: requestBaseKey,
                    refreshKey: refreshValue,
                    requestKey,
                    values: current.values,
                    hasMore: false,
                    error: true,
                    reloading: false,
                    nextOffset: current.nextOffset,
                }));
            }
        });

        return () => controller.abort();
    }, [
        active,
        debouncedSearch,
        definition.field,
        offset,
        page,
        refreshValue,
        requestBaseKey,
        requestKey,
        retryKey,
        searchValues,
    ]);

    const matchesFacetEntry = (candidate: string, value: string, label?: string) => (
        candidate.trim().toLowerCase() === value.trim().toLowerCase()
        || Boolean(label && candidate.trim().toLowerCase() === label.trim().toLowerCase())
    );

    const isChecked = (value: string, label?: string) => {
        if (selection.included.length > 0) {
            return selection.included.some((candidate) => matchesFacetEntry(candidate, value, label));
        }
        return !selection.excluded.some((candidate) => matchesFacetEntry(candidate, value, label));
    };

    const toggleValue = (value: string, label?: string) => {
        if (selection.included.length > 0) {
            if (selection.included.some((candidate) => matchesFacetEntry(candidate, value, label))) {
                const included = selection.included.filter((candidate) => !matchesFacetEntry(candidate, value, label));
                onSelectionChange(definition.field, included.length > 0
                    ? { included, excluded: selection.excluded }
                    : {
                        included: [],
                        excluded: [
                            ...selection.excluded.filter((candidate) => !matchesFacetEntry(candidate, value, label)),
                            value,
                        ],
                    });
            } else {
                onSelectionChange(definition.field, {
                    included: [...selection.included, value],
                    excluded: selection.excluded.filter((candidate) => !matchesFacetEntry(candidate, value, label)),
                });
            }
            return;
        }

        onSelectionChange(definition.field, {
            included: [],
            excluded: selection.excluded.some((candidate) => matchesFacetEntry(candidate, value, label))
                ? selection.excluded.filter((candidate) => !matchesFacetEntry(candidate, value, label))
                : [...selection.excluded, value],
        });
    };

    const displayValue = (value: string, label?: string) => {
        if (value === '') return t('components.quickFilters.empty');
        const formattedValue = formatValue?.(definition.field, value);
        return formattedValue && formattedValue !== value
            ? formattedValue
            : label || formattedValue || value;
    };

    return (
        <section className={`py-1 ${applicable ? '' : 'opacity-50'}`} data-applicable={applicable}>
            <div className="flex min-h-11 items-center gap-1">
                <button
                    type="button"
                    onClick={onToggle}
                    disabled={!applicable}
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-left text-sm font-semibold enabled:hover:bg-gray-50 disabled:cursor-not-allowed dark:enabled:hover:bg-gray-700"
                    aria-expanded={open}
                >
                    <ChevronDown
                        size={16}
                        className={`shrink-0 transition-transform ${open ? '' : '-rotate-90'}`}
                        aria-hidden="true"
                    />
                    <span className="truncate">{definition.label}</span>
                </button>
                <ActiveFilterControls
                    count={activeCount}
                    clearLabel={t('components.quickFilters.clearSection', { field: definition.label })}
                    onClear={() => {
                        setSearch('');
                        setSearchOpen(false);
                        onSelectionChange(definition.field, { included: [], excluded: [] });
                    }}
                />
                {open && (
                    <button
                        type="button"
                        onClick={() => setSearchOpen((current) => !current)}
                        className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-gray-500 hover:bg-gray-50 dark:text-gray-300 dark:hover:bg-gray-700"
                        aria-label={t('components.quickFilters.searchField', { field: definition.label })}
                        aria-expanded={searchOpen}
                    >
                        <Search size={16} />
                    </button>
                )}
            </div>
            {open && (
                <div className="pb-2 pl-2">
                    {page === 'decisions' && definition.field === 'status' && (
                        <fieldset className="mb-2">
                            <legend className="mb-2 text-xs font-medium text-gray-600 dark:text-gray-300">
                                {t('pages.decisions.expiresWithin')}
                            </legend>
                            <div className="grid grid-cols-4 gap-2">
                                {DECISION_EXPIRY_WINDOWS.map((duration) => {
                                    const selected = filters.expires_within === duration;
                                    return (
                                        <button
                                            key={duration}
                                            type="button"
                                            aria-pressed={selected}
                                            onClick={() => onSelectionChange('status', { included: [], excluded: [] }, selected ? undefined : duration)}
                                            className="min-h-11 rounded-md border border-gray-300 text-sm font-medium hover:border-primary-400 aria-pressed:border-primary-600 aria-pressed:bg-primary-50 aria-pressed:text-primary-700 dark:border-gray-600 dark:aria-pressed:border-primary-400 dark:aria-pressed:bg-primary-900 dark:aria-pressed:text-primary-100"
                                        >
                                            {duration}
                                        </button>
                                    );
                                })}
                            </div>
                        </fieldset>
                    )}
                    {searchOpen && (
                        <input
                            type="search"
                            value={search}
                            onChange={(event) => setSearch(event.target.value)}
                            placeholder={t('components.quickFilters.searchPlaceholder')}
                            className="mb-2 min-h-11 w-full rounded-md border border-gray-300 bg-white px-3 text-sm outline-none focus:border-primary-500 focus:ring-1 focus:ring-primary-500 dark:border-gray-600 dark:bg-gray-900"
                        />
                    )}
                    {error && values.length === 0 ? (
                        <button
                            type="button"
                            onClick={() => setRetryKey((current) => current + 1)}
                            className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md text-sm text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-900/20"
                        >
                            <RefreshCw size={15} />
                            {t('components.quickFilters.retry')}
                        </button>
                    ) : values.length === 0 && !loading ? (
                        <p className="px-2 py-3 text-xs text-gray-500">
                            {t('components.quickFilters.noValues')}
                        </p>
                    ) : (
                        <div>
                            {values.map((entry) => (
                                <div key={entry.value} className="flex min-h-11 items-center rounded-md hover:bg-gray-50 dark:hover:bg-gray-700/60">
                                    <label className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center">
                                        <input
                                            type="checkbox"
                                            checked={isChecked(entry.value, entry.label)}
                                            onChange={() => toggleValue(entry.value, entry.label)}
                                            className="h-5 w-5 rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                                            aria-label={t('components.quickFilters.toggleValue', {
                                                field: definition.label,
                                                value: displayValue(entry.value, entry.label),
                                            })}
                                        />
                                    </label>
                                    <button
                                        type="button"
                                        onClick={() => onSelectionChange(definition.field, {
                                            included: [entry.value],
                                            excluded: [],
                                        })}
                                        className="min-w-0 flex-1 self-stretch truncate text-left text-sm"
                                        title={displayValue(entry.value, entry.label)}
                                    >
                                        {displayValue(entry.value, entry.label)}
                                    </button>
                                    <span className="shrink-0 px-2 text-xs tabular-nums text-gray-500 dark:text-gray-400">
                                        {numberFormatter.format(entry.count)}
                                    </span>
                                </div>
                            ))}
                        </div>
                    )}
                    {error && values.length > 0 && (
                        <button
                            type="button"
                            onClick={() => setRetryKey((current) => current + 1)}
                            className="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-md text-sm text-red-600 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-900/20"
                        >
                            <RefreshCw size={15} />
                            {t('components.quickFilters.retry')}
                        </button>
                    )}
                    {loading && values.length === 0 && (
                        <p className="px-2 py-3 text-xs text-gray-500" aria-live="polite">
                            {t('components.quickFilters.loading')}
                        </p>
                    )}
                    {loading && values.length > 0 && (
                        <span className="sr-only" aria-live="polite">
                            {t('components.quickFilters.loading')}
                        </span>
                    )}
                    {hasMore && !loading && !error && (
                        <button
                            type="button"
                            onClick={() => setPagination({
                                baseKey: requestBaseKey,
                                offset: result.nextOffset,
                            })}
                            className="min-h-11 w-full rounded-md px-2 text-left text-sm font-medium text-primary-600 hover:bg-primary-50 dark:text-primary-400 dark:hover:bg-primary-900/20"
                        >
                            {t('components.quickFilters.showMore')}
                        </button>
                    )}
                </div>
            )}
        </section>
    );
}

interface ActiveFilterControlsProps {
    count: number;
    clearLabel: string;
    onClear: () => void;
}

function ActiveFilterControls({
    count,
    clearLabel,
    onClear,
}: ActiveFilterControlsProps) {
    if (count === 0) return null;

    return (
        <div className="flex shrink-0 items-center">
            <span
                aria-hidden="true"
                className="min-w-5 rounded-full bg-primary-600 px-1.5 text-center text-xs font-medium text-white"
            >
                {count}
            </span>
            <button
                type="button"
                onClick={onClear}
                className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-md text-gray-500 hover:bg-gray-50 hover:text-gray-700 dark:text-gray-300 dark:hover:bg-gray-700 dark:hover:text-gray-100"
                aria-label={clearLabel}
                title={clearLabel}
            >
                <X size={16} aria-hidden="true" />
            </button>
        </div>
    );
}

// Request parameters the server drops when it lists a facet's own values
// (withoutAlertFacetFilter / withoutDecisionFacetFilter and the status facet).
const FACET_OWN_FILTER_PARAMS: Partial<Record<FacetField, string[]>> = {
    instance: ['instance'],
    country: ['country'],
    scenario: ['scenario'],
    as: ['as'],
    ip: ['ip'],
    target: ['target'],
    alert: ['alert_id'],
    status: ['include_expired'],
};

/** Filters as the server scopes a facet: without the facet's own selection. */
function getFacetScopeKey(
    page: 'alerts' | 'decisions',
    field: FacetField,
    filters: Record<string, string>,
): string {
    const scoped = { ...filters };
    for (const key of FACET_OWN_FILTER_PARAMS[field] ?? []) delete scoped[key];
    if (scoped.q) {
        const compile = page === 'alerts' ? compileAlertSearch : compileDecisionSearch;
        const compiled = compile(scoped.q, { machineEnabled: true, originEnabled: true });
        if (compiled.ok) scoped.q = serializeSearchNode(removeSearchField(compiled.ast, field));
    }
    // A query that held only this facet's selection prunes to "": the same scope as no query.
    if (!scoped.q?.trim()) delete scoped.q;
    return JSON.stringify(scoped);
}

// The server returns at most 50 values per facet request.
const FACET_FIRST_PAGE_LIMIT = 10;
const FACET_NEXT_PAGE_LIMIT = 25;
const FACET_RELOAD_LIMIT = 50;

interface FacetResult {
    baseKey: string;
    refreshKey: string;
    requestKey: string;
    values: FacetValue[];
    hasMore: boolean;
    error: boolean;
    // The values shown wait for a reload; it stays set when the reload fails,
    // so "Retry" reloads them instead of fetching only the first page.
    reloading: boolean;
    // The server offset after the rows loaded so far. Values that moved between
    // batches show up twice and are merged, so this can exceed values.length.
    nextOffset: number;
}

async function reloadFacetValues(
    page: 'alerts' | 'decisions',
    field: FacetField,
    filters: Record<string, string>,
    search: string,
    searchValues: string[],
    count: number,
    signal: AbortSignal,
): Promise<{ values: FacetValue[]; hasMore: boolean; lastOffset: number; nextOffset: number }> {
    let values: FacetValue[] = [];
    let hasMore = true;
    let lastOffset = 0;
    let nextOffset = 0;
    // Batches follow the server's rows, not the merged values: a value that moved
    // between batches appears twice, and another batch makes up for it.
    while (hasMore && values.length < count) {
        lastOffset = nextOffset;
        const response = await fetchFacet(page, field, filters, {
            search,
            searchValues,
            offset: nextOffset,
            limit: Math.min(FACET_RELOAD_LIMIT, count - values.length),
            signal,
        });
        values = mergeFacetValues(values, response.values);
        nextOffset += response.values.length;
        hasMore = response.has_more && response.values.length > 0;
    }
    return { values, hasMore, lastOffset, nextOffset };
}

function mergeFacetValues(current: FacetValue[], next: FacetValue[]): FacetValue[] {
    const merged = new Map(current.map((entry) => [entry.value, entry]));
    for (const entry of next) merged.set(entry.value, entry);
    return [...merged.values()];
}

function getActiveSelectionCount(
    definition: QuickFilterDefinition,
    selection: SearchFacetSelection,
    expiresWithin?: string,
): number {
    if (definition.field === 'status' && expiresWithin) return 1;
    const selectionCount = selection.included.length + selection.excluded.length;
    if (!definition.defaultSelection) return selectionCount;
    if (facetSelectionsEqual(selection, definition.defaultSelection)) return 0;
    return Math.max(1, selectionCount);
}

function facetSelectionsEqual(
    left: SearchFacetSelection,
    right: SearchFacetSelection,
): boolean {
    return facetValueSetsEqual(left.included, right.included)
        && facetValueSetsEqual(left.excluded, right.excluded);
}

function facetValueSetsEqual(left: string[], right: string[]): boolean {
    return left.length === right.length && left.every((value) => right.includes(value));
}
