import { useCallback, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { AlignVerticalJustifyCenter, ArrowDown, ArrowUp, Check, ChevronDown, Columns3, Eye, EyeOff, GripVertical, List, Maximize, RotateCcw, Rows3, SlidersHorizontal } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { FloatingMenu } from './ui/FloatingMenu';
import './DashboardGrid.css';

const titles = {
    activity: 'components.dashboardCharts.activityHistory',
    map: 'components.worldMap.title',
    countries: 'pages.dashboard.topCountries',
    as: 'pages.dashboard.topAs',
    scenarios: 'pages.dashboard.topScenarios',
    ips: 'pages.dashboard.topIps',
    targets: 'pages.dashboard.topTargets',
    machines: 'pages.dashboard.topMachines',
};
type CardId = keyof typeof titles;
/** Numeric heights are only for layouts saved by the old pixel-based editor. */
type Height = number | `entries-${number}`;
type Tile = { id: CardId; hidden: boolean; width?: number; height?: Height; rowSpan?: number };
type Layout = { fit: boolean; tiles: Tile[]; columns?: number; rows?: number; entries?: number };
const storageKey = 'dashboard_layout_v1';
const ids = Object.keys(titles) as CardId[];
const isChart = (id: CardId) => id === 'activity' || id === 'map';
const gridOptions = {
    columns: [1, 2, 3, 4, 5, 6],
    rows: [1, 2, 3, 4, 5, 6, 7, 8],
};
const rowSpans = [1, 2, 3, 4];
// The statistics API returns up to 50 entries per list.
const entryOptions = [5, 10, 15, 20, 25, 50];
const defaultEntries = 10;
const defaultColumns = 5;
const defaults: Layout = {
    fit: false,
    columns: defaultColumns,
    tiles: ids.map(id => ({
        id,
        hidden: false,
        width: toWidth(isChart(id) ? 2 : 1, defaultColumns),
        height: `entries-${defaultEntries}`,
    })),
};

// Keep saved widths in twelfths so switching grids preserves the original proportions.
function toWidth(span: number, columns = 12) {
    return Math.round(span * 12 / columns);
}

const widths = (id: CardId) => [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].filter(n => !isChart(id) || n >= 4);
const legacyHeights = [120, 160, 200, 240, 280, 320, 360, 400, 480, 560, 640, 800];
const minRows = (id: CardId) => id === 'activity' ? 10 : 3;
const maxRows = 50;
const heightEntries = (height?: Height) => typeof height === 'string' ? Number(height.slice('entries-'.length)) : undefined;

function validHeight(id: CardId, height: Height) {
    if (typeof height === 'number') return legacyHeights.includes(height) && (id !== 'activity' || height >= 280);
    const count = heightEntries(height);
    return count !== undefined && Number.isInteger(count) && count >= minRows(id) && count <= maxRows && height === `entries-${count}`;
}

function heightOptions(id: CardId, height?: Height): Height[] {
    const count = heightEntries(height);
    const rows = entryOptions.filter(n => n >= minRows(id));
    // Include the current drag size without listing every possible row count.
    if (count && !rows.includes(count)) rows.push(count);
    const options = rows.sort((a, b) => a - b).map<Height>(n => `entries-${n}`);
    if (typeof height === 'number') options.unshift(height);
    return options;
}

function nearest(options: number[], value: number) {
    return options.reduce((best, option) => Math.abs(option - value) < Math.abs(best - value) ? option : best);
}

function loadLayout(): Layout {
    try {
        const value: Layout = JSON.parse(localStorage.getItem(storageKey) ?? 'null');
        if (typeof value?.fit === 'boolean' && Array.isArray(value.tiles)
            && (value.columns === undefined || gridOptions.columns.includes(value.columns))
            && (value.rows === undefined || gridOptions.rows.includes(value.rows))
            && (value.entries === undefined || entryOptions.includes(value.entries))
            && value.tiles.length === ids.length && ids.every(id => value.tiles.some(tile => tile.id === id))
            && value.tiles.every(({ id, hidden, width, height, rowSpan }) => typeof hidden === 'boolean'
                && (rowSpan === undefined || rowSpans.includes(rowSpan))
                && (width === undefined || Number.isInteger(width) && width >= 2 && width <= 12)
                && (height === undefined || validHeight(id, height)))) return value;
    } catch {
        // Ignore invalid or unavailable browser storage.
    }
    return defaults;
}

interface Props {
    editing: boolean;
    renderCards: (entries: number) => Record<CardId, ReactNode>;
    percentageControl: ReactNode;
    onSave: () => void;
    onCancel: () => void;
}

const button = 'inline-flex h-8 items-center justify-center gap-1.5 rounded-md border border-gray-300 bg-white px-2.5 text-xs font-medium hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:hover:bg-gray-700';
const iconButton = 'dashboard-tool inline-flex size-8 shrink-0 items-center justify-center rounded-md text-gray-500 hover:bg-gray-200 hover:text-gray-900 disabled:pointer-events-none disabled:opacity-30 dark:text-gray-400 dark:hover:bg-gray-700 dark:hover:text-gray-100';

interface GridSelectProps<TValue extends number | string> {
    label: string;
    /** Shown before the label, and in place of it on phones. */
    icon?: ReactNode;
    value?: TValue;
    options: TValue[];
    format?: (value: TValue) => string;
    onChange: (value: TValue | undefined) => void;
    card?: boolean;
    desktopOnly?: boolean;
    auto?: boolean;
}

function GridSelect<TValue extends number | string>({ label, icon, value, options, format, onChange, card, desktopOnly = true, auto = true }: GridSelectProps<TValue>) {
    const { t } = useI18n();
    return (
        <label className={`flex min-w-0 items-center text-xs font-medium ${card
            ? 'justify-between gap-2 text-gray-600 dark:text-gray-300'
            : 'h-8 rounded-md border border-gray-200 bg-white text-gray-500 focus-within:outline-2 focus-within:outline-primary-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-400'} ${desktopOnly ? 'max-lg:hidden' : ''}`}>
            {icon ? (
                <span className="dashboard-control relative flex h-full items-center gap-1.5 px-2">
                    {icon}
                    <span className="dashboard-control-label">{label}</span>
                </span>
            ) : <span className={card ? '' : 'px-2'}>{label}</span>}
            <span className={`relative shrink-0 ${card ? 'w-32' : 'h-full border-s border-gray-200 dark:border-gray-600'}`}>
                <select className={(card ? button + ' w-full' : 'h-full rounded-e-md bg-white ps-2.5 hover:bg-gray-50 focus:outline-none dark:bg-gray-800 dark:hover:bg-gray-700') + ' appearance-none pe-7 text-gray-900 dark:text-gray-100'}
                    aria-label={label}
                    value={value ?? ''}
                    onChange={event => onChange(options.find(option => String(option) === event.target.value))}>
                    {auto && <option value="">{t('pages.dashboard.auto')}</option>}
                    {options.map(n => <option key={n} value={n}>{format ? format(n) : n}</option>)}
                </select>
                <ChevronDown size={14} className="pointer-events-none absolute end-2 top-1/2 -translate-y-1/2" aria-hidden="true" />
            </span>
        </label>
    );
}

export function DashboardGrid({ editing, renderCards, percentageControl, onSave, onCancel }: Props) {
    const { t } = useI18n();
    const [saved, setSaved] = useState(loadLayout);
    const [draft, setDraft] = useState<Layout | null>(null);
    const [dragging, setDragging] = useState<CardId | null>(null);
    const [over, setOver] = useState<CardId | null>(null);
    const grid = useRef<HTMLDivElement>(null);
    const resize = useRef<{
        x: number; y: number; width: number; height: number; column: number; towardsEnd: 1 | -1;
        rowHeight: number;
        initialWidth?: number; initialHeight?: Height; initialRows?: number;
    } | null>(null);
    const layout = draft ?? saved;
    const entries = layout.entries ?? defaultEntries;
    const cards = useMemo(() => renderCards(entries), [renderCards, entries]);
    const visible = layout.tiles.filter(tile => !tile.hidden);
    const hidden = layout.tiles.filter(tile => tile.hidden);
    const columns = layout.columns ?? (layout.rows
        ? Math.min(6, Math.max(1, Math.ceil(visible.length / layout.rows)))
        : undefined);
    const columnOptions = columns ? gridOptions.columns.slice(0, columns) : undefined;

    // Measure when the size menu opens or a span changes. The browser has
    // already resolved responsive column limits and placed spanning cards.
    const [row, setRow] = useState<Tile[]>([]);
    const measureRow = useCallback((menu: HTMLDivElement | null) => {
        if (!menu || !grid.current) return;
        const cards = Array.from(grid.current.querySelectorAll<HTMLElement>('.dashboard-tile:not([data-multiline])'));
        const top = cards.find(card => card.dataset.tile === menu.dataset.sizeFor)?.offsetTop;
        const ids = cards.filter(card => card.offsetTop === top).map(card => card.dataset.tile);
        setRow(layout.tiles.filter(tile => ids.includes(tile.id)));
    }, [layout.tiles]);

    function applyHeight(height: Height) {
        setDraft({
            ...layout,
            tiles: layout.tiles.map(tile => row.includes(tile) ? { ...tile, height, rowSpan: undefined } : tile),
        });
    }

    function toSpan(id: CardId, width: number) {
        return columns ? Math.max(1, Math.round(width * columns / 12)) : nearest(widths(id), width);
    }

    const pairedCharts = columns === defaultColumns && visible.length >= 2 && visible.every(({ id, width }, index) =>
        isChart(id) === (index < 2) && (width ? toSpan(id, width) : 1) === (index < 2 ? 2 : 1));

    function update(id: CardId, changes: Partial<Omit<Tile, 'id'>>) {
        setDraft({ ...layout, tiles: layout.tiles.map(tile => tile.id === id ? { ...tile, ...changes } : tile) });
    }

    function renderSizeMenu(tile: Tile) {
        const { id, width, rowSpan, height } = tile;
        const matched = row.every(card => card.height === height);
        return (
            <FloatingMenu dialogTitle={t(titles[id])} label={t('pages.dashboard.size')}
                triggerClassName={iconButton + ' dashboard-size gap-1.5 text-xs font-medium aria-expanded:bg-primary-100 aria-expanded:text-primary-700 dark:aria-expanded:bg-primary-900/40 dark:aria-expanded:text-primary-300'}
                trigger={<><SlidersHorizontal size={15} /><span>{t('pages.dashboard.size')}</span></>}>
                {() => (
                    <div ref={measureRow} data-size-for={id} className="space-y-3 px-2 py-3">
                        <GridSelect card
                            label={t('pages.dashboard.columnSpan')}
                            value={width && toSpan(id, width)}
                            options={columnOptions ?? widths(id)}
                            format={n => `${n}/${columns ?? 12} (${Math.round(n / (columns ?? 12) * 100)}%)`}
                            onChange={span => update(id, { width: span && toWidth(span, columns) })}
                        />
                        <GridSelect card
                            label={t('pages.dashboard.rowSpan')}
                            value={rowSpan}
                            options={rowSpans}
                            onChange={span => update(id, { rowSpan: span, height: undefined })}
                        />
                        <GridSelect card desktopOnly={false}
                            label={t('pages.dashboard.height')}
                            value={height}
                            options={heightOptions(id, height)}
                            format={option => typeof option === 'number' ? t('pages.dashboard.customHeight') : t('pages.dashboard.listRows', { count: heightEntries(option)! })}
                            onChange={value => update(id, { height: value, rowSpan: undefined })}
                        />
                        {typeof height === 'string' && row.length > 1 && row.every(card => validHeight(card.id, height)) && (
                            <button type="button" className={button + ' w-full text-primary-700 disabled:opacity-60 dark:text-primary-300'}
                                disabled={matched} onClick={() => applyHeight(height)}>
                                {matched ? <Check size={15} /> : <AlignVerticalJustifyCenter size={15} />}
                                {t(matched ? 'pages.dashboard.heightsMatched' : 'pages.dashboard.applyHeight')}
                            </button>
                        )}
                    </div>
                )}
            </FloatingMenu>
        );
    }

    function move(id: CardId, target: CardId) {
        const tiles = [...layout.tiles];
        const from = tiles.findIndex(tile => tile.id === id);
        const to = tiles.findIndex(tile => tile.id === target);
        tiles.splice(to, 0, ...tiles.splice(from, 1));
        setDraft({ ...layout, tiles });
    }

    function save() {
        if (layout === defaults) localStorage.removeItem(storageKey);
        else localStorage.setItem(storageKey, JSON.stringify(layout));
        onSave();
        setSaved(layout);
        setDraft(null);
    }

    function fit() {
        // Keep the user's ordering within each section and reserve the first row for charts.
        const tiles = layout.tiles.map(({ id, hidden }) => ({ id, hidden }));
        tiles.sort((a, b) => Number(isChart(b.id)) - Number(isChart(a.id)));
        setDraft({ fit: true, tiles, entries: layout.entries });
    }

    return (
        <div className="flex flex-1 flex-col gap-2">
            {editing && (
                <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 rounded-xl border border-gray-200 bg-white p-2 dark:border-gray-700 dark:bg-gray-800">
                    {(['columns', 'rows'] as const).map(axis => (
                        <GridSelect key={axis}
                            label={t(`pages.dashboard.${axis}`)}
                            icon={axis === 'columns' ? <Columns3 size={14} aria-hidden="true" /> : <Rows3 size={14} aria-hidden="true" />}
                            value={layout[axis]}
                            options={gridOptions[axis]}
                            onChange={value => setDraft({ ...layout, [axis]: value })}
                        />
                    ))}
                    <button type="button" className={button + ' max-lg:hidden aria-pressed:border-primary-300 aria-pressed:bg-primary-50 aria-pressed:text-primary-700 dark:aria-pressed:border-primary-700 dark:aria-pressed:bg-primary-900/40 dark:aria-pressed:text-primary-300'}
                        aria-pressed={layout.fit && !columns && visible.every(tile => !tile.width && !tile.height && !tile.rowSpan)}
                        onClick={fit}>
                        <Maximize size={14} />{t('pages.dashboard.fit')}
                    </button>
                    <button type="button" className={button + ' dashboard-control relative max-sm:w-8 max-sm:px-0'}
                        aria-label={t('pages.dashboard.resetLayout')} onClick={() => setDraft(defaults)}>
                        <RotateCcw size={14} aria-hidden="true" />
                        <span className="dashboard-control-label">{t('pages.dashboard.resetLayout')}</span>
                    </button>
                    <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 lg:ms-1 lg:border-s lg:border-gray-200 lg:ps-3 dark:border-gray-700">
                        <GridSelect desktopOnly={false} auto={false}
                            label={t('pages.dashboard.entries')}
                            icon={<List size={14} aria-hidden="true" />}
                            value={entries}
                            options={entryOptions}
                            onChange={value => setDraft({ ...layout, entries: value })}
                        />
                        {percentageControl}
                    </div>
                    <div className="ms-auto flex items-center gap-2">
                        <button type="button" className={button} onClick={() => { onCancel(); setDraft(null); }}>{t('common.cancel')}</button>
                        <button type="button" className="inline-flex h-8 items-center gap-1.5 rounded-md bg-primary-600 px-3 text-xs font-medium text-white hover:bg-primary-700" onClick={save}>
                            <Check size={14} className="hidden sm:block" aria-hidden="true" />{t('common.save')}
                        </button>
                    </div>
                </div>
            )}
            {editing && hidden.length > 0 && (
                <div className="flex flex-wrap gap-2">
                    {hidden.map(({ id }) => (
                        <button key={id} type="button" className={button} onClick={() => update(id, { hidden: false })}>
                            <Eye size={14} />{t('pages.dashboard.showCard', { name: t(titles[id]) })}
                        </button>
                    ))}
                </div>
            )}
            <div className={layout.rows || (layout.fit && !columns) ? 'dashboard-fit' : 'dashboard-auto'}>
                <div ref={grid} className="dashboard-grid"
                    data-charts={visible.filter(tile => isChart(tile.id)).length}
                    data-columns={columns}
                    data-paired-charts={pairedCharts || undefined}
                    data-rows={layout.rows}
                    style={{ '--columns': columns, '--row-count': layout.rows, '--entries': entries } as CSSProperties}
                >
                    {visible.map((tile, index) => {
                        const { id, width, height, rowSpan } = tile;
                        const name = t(titles[id]);
                        const chart = isChart(id);
                        const visibleEntries = heightEntries(height);
                        const style = {
                            '--span': width && toSpan(id, width),
                            '--rows': rowSpan,
                            '--height': typeof height === 'number' ? `${height}px` : undefined,
                            '--visible-entries': visibleEntries,
                        } as CSSProperties;
                        return (
                            <div key={id} data-tile={id} data-multiline={rowSpan && rowSpan > 1 ? true : undefined} data-sized={height ? true : undefined} data-entries={visibleEntries} style={style}
                                className={`dashboard-tile ${chart ? 'dashboard-chart' : 'dashboard-list'} ${over === id ? 'ring-2 ring-primary-500' : ''}`}
                                onDragOver={event => {
                                    if (!dragging) return;
                                    event.preventDefault();
                                    setOver(id);
                                }}
                                onDrop={event => {
                                    if (!dragging) return;
                                    event.preventDefault();
                                    move(dragging, id);
                                    setDragging(null);
                                    setOver(null);
                                }}
                            >
                                <div className="dashboard-body">
                                    {editing && (
                                        <div role="group" aria-label={name}
                                            className="dashboard-edit-header flex shrink-0 items-center rounded-t-xl border border-gray-200 bg-gray-50 px-1.5 py-1 dark:border-gray-700 dark:bg-gray-800">
                                            <div draggable className="flex min-w-0 flex-1 cursor-grab items-center gap-1.5 px-1 active:cursor-grabbing" title={name}
                                                onDragStart={event => {
                                                    event.dataTransfer.setData('text/plain', name);
                                                    setDragging(id);
                                                }}
                                                onDragEnd={() => { setDragging(null); setOver(null); }}>
                                                <GripVertical size={16} className="shrink-0 text-gray-400" />
                                                <h3 className="truncate text-sm font-semibold">{name}</h3>
                                            </div>
                                            <button className={iconButton} type="button" title={t('pages.dashboard.earlier')} disabled={!index} onClick={() => move(id, visible[index - 1].id)}><ArrowUp size={15} /></button>
                                            <button className={iconButton} type="button" title={t('pages.dashboard.later')} disabled={index === visible.length - 1} onClick={() => move(id, visible[index + 1].id)}><ArrowDown size={15} /></button>
                                            <span className="mx-1 h-4 border-s border-gray-200 dark:border-gray-700" aria-hidden="true" />
                                            {renderSizeMenu(tile)}
                                            <button className={iconButton} type="button" title={t('common.hide')} onClick={() => update(id, { hidden: true })}><EyeOff size={15} /></button>
                                        </div>
                                    )}
                                    <div className={editing ? 'dashboard-preview min-h-0 flex-1' : 'h-full'} inert={editing ? true : undefined}>{cards[id]}</div>
                                    {editing && (
                                        <span
                                            aria-hidden="true"
                                            className="dashboard-resize absolute bottom-0 end-0 hidden size-5 touch-none cursor-nwse-resize rtl:after:-scale-x-100 rtl:cursor-nesw-resize text-gray-400 hover:text-primary-500 lg:block"
                                            onPointerDown={event => {
                                                const body = event.currentTarget.parentElement!;
                                                const { columnGap, direction, gridTemplateColumns } = getComputedStyle(grid.current!);
                                                const gap = parseFloat(columnGap);
                                                const style = getComputedStyle(body);
                                                resize.current = {
                                                    x: event.clientX, y: event.clientY,
                                                    initialWidth: width, initialHeight: height, initialRows: rowSpan,
                                                    width: body.clientWidth + gap,
                                                    height: body.clientHeight - parseFloat(style.getPropertyValue('--dashboard-list-inset')),
                                                    rowHeight: parseFloat(style.getPropertyValue('--dashboard-row-height')),
                                                    column: (grid.current!.clientWidth + gap) / gridTemplateColumns.split(' ').length,
                                                    towardsEnd: direction === 'rtl' ? -1 : 1,
                                                };
                                                event.currentTarget.setPointerCapture(event.pointerId);
                                            }}
                                            onPointerMove={event => {
                                                const start = resize.current;
                                                if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                                                const dx = (event.clientX - start.x) * start.towardsEnd;
                                                const dy = event.clientY - start.y;
                                                const rows = Math.round((start.height + dy) / start.rowHeight);
                                                const vertical = Math.abs(dy) >= 8 && Number.isFinite(rows);
                                                update(id, {
                                                    width: Math.abs(dx) < 8 ? start.initialWidth : toWidth(nearest(columnOptions ?? widths(id), (start.width + dx) / start.column), columns),
                                                    rowSpan: vertical ? undefined : start.initialRows,
                                                    height: vertical ? `entries-${Math.max(minRows(id), Math.min(maxRows, rows))}` : start.initialHeight,
                                                });
                                            }}
                                            onLostPointerCapture={() => { resize.current = null; }}
                                        >
                                            {visibleEntries && (
                                                <span className="pointer-events-none absolute bottom-full end-full hidden whitespace-nowrap rounded-md bg-gray-900 px-2 py-1 text-xs text-white shadow-sm dark:bg-gray-100 dark:text-gray-900">
                                                    {t('pages.dashboard.listRows', { count: visibleEntries })}
                                                </span>
                                            )}
                                        </span>
                                    )}
                                </div>
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}
