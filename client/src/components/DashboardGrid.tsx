import { useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Check, ChevronDown, Eye, EyeOff, GripVertical, Maximize, RotateCcw, SlidersHorizontal } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { FloatingMenu } from './ui/FloatingMenu';
import './DashboardGrid.css';

const titles = {
    activity: 'components.dashboardCharts.activityHistory',
    map: 'components.worldMap.title',
    countries: 'pages.dashboard.topCountries',
    scenarios: 'pages.dashboard.topScenarios',
    as: 'pages.dashboard.topAs',
    ips: 'pages.dashboard.topIps',
    targets: 'pages.dashboard.topTargets',
    machines: 'pages.dashboard.topMachines',
};
type CardId = keyof typeof titles;
/** Pixels, or the number of list entries that fit without scrolling. */
type Height = number | `entries-${number}`;
type Tile = { id: CardId; hidden: boolean; width?: number; height?: Height; rowSpan?: number };
type Layout = { fit: boolean; tiles: Tile[]; columns?: number; rows?: number; entries?: number };
const storageKey = 'dashboard_layout_v1';
const ids = Object.keys(titles) as CardId[];
const defaults: Layout = { fit: false, tiles: ids.map(id => ({ id, hidden: false })) };
const isChart = (id: CardId) => id === 'activity' || id === 'map';
const gridOptions = {
    columns: [1, 2, 3, 4, 5, 6],
    rows: [1, 2, 3, 4, 5, 6, 7, 8],
};
const rowSpans = [1, 2, 3, 4];
// The statistics API returns up to 50 entries per list.
const entryOptions = [5, 10, 15, 20, 25, 50];
const defaultEntries = 10;
const widths = (id: CardId) => [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].filter(n => !isChart(id) || n >= 4);
const heights = (id: CardId) => [120, 160, 200, 240, 280, 320, 360, 400, 480, 560, 640, 800].filter(h => id !== 'activity' || h >= 280);
const heightOptions = (id: CardId): Height[] => isChart(id)
    ? heights(id)
    : [...entryOptions.map(n => `entries-${n}` as const), ...heights(id)];
const heightEntries = (height?: Height) => typeof height === 'string' ? Number(height.slice('entries-'.length)) : undefined;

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
                && (height === undefined || heightOptions(id).includes(height)))) return value;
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
    value?: TValue;
    options: TValue[];
    format?: (value: TValue) => string;
    onChange: (value: TValue | undefined) => void;
    card?: boolean;
    desktopOnly?: boolean;
    auto?: boolean;
}

function GridSelect<TValue extends number | string>({ label, value, options, format, onChange, card, desktopOnly = true, auto = true }: GridSelectProps<TValue>) {
    const { t } = useI18n();
    return (
        <label className={`flex min-w-0 items-center text-xs font-medium ${card
            ? 'justify-between gap-2 text-gray-600 dark:text-gray-300'
            : 'h-8 rounded-md border border-gray-200 bg-white text-gray-500 focus-within:outline-2 focus-within:outline-primary-500 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-400'} ${desktopOnly ? 'max-lg:hidden' : ''}`}>
            <span className={card ? '' : 'px-2'}>{label}</span>
            <span className={`relative shrink-0 ${card ? 'w-32' : 'h-full border-s border-gray-200 dark:border-gray-600'}`}>
                <select className={(card ? button + ' w-full' : 'h-full rounded-e-md bg-white ps-2.5 hover:bg-gray-50 focus:outline-none dark:bg-gray-800 dark:hover:bg-gray-700') + ' appearance-none pe-7 text-gray-900 dark:text-gray-100'}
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
    const resize = useRef<{
        x: number; y: number; width: number; height: number; column: number; towardsEnd: 1 | -1;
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

    // Keep saved widths in twelfths so switching grids preserves the original proportions.
    function toWidth(span: number) {
        return Math.round(span * 12 / (columns ?? 12));
    }

    function toSpan(id: CardId, width: number) {
        return columns ? Math.max(1, Math.round(width * columns / 12)) : nearest(widths(id), width);
    }

    function update(id: CardId, changes: Partial<Omit<Tile, 'id'>>) {
        setDraft({ ...layout, tiles: layout.tiles.map(tile => tile.id === id ? { ...tile, ...changes } : tile) });
    }

    function renderSizeMenu({ id, width, rowSpan, height }: Tile) {
        return (
            <FloatingMenu dialogTitle={t(titles[id])} label={t('pages.dashboard.size')}
                triggerClassName={iconButton + ' dashboard-size gap-1.5 text-xs font-medium aria-expanded:bg-primary-100 aria-expanded:text-primary-700 dark:aria-expanded:bg-primary-900/40 dark:aria-expanded:text-primary-300'}
                trigger={<><SlidersHorizontal size={15} /><span>{t('pages.dashboard.size')}</span></>}>
                {() => (
                    <div className="space-y-3 px-2 py-3">
                        <GridSelect card
                            label={t('pages.dashboard.columnSpan')}
                            value={width && toSpan(id, width)}
                            options={columnOptions ?? widths(id)}
                            format={n => `${n}/${columns ?? 12} (${Math.round(n / (columns ?? 12) * 100)}%)`}
                            onChange={span => update(id, { width: span && toWidth(span) })}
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
                            options={heightOptions(id)}
                            format={option => typeof option === 'number' ? `${option}px` : t('pages.allowlists.entryCount', { count: heightEntries(option)! })}
                            onChange={value => update(id, { height: value, rowSpan: undefined })}
                        />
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
                <div className="dashboard-grid"
                    data-charts={visible.filter(tile => isChart(tile.id)).length}
                    data-columns={columns}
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
                            '--height': height && (visibleEntries ? 'auto' : `${height}px`),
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
                                            className="dashboard-resize absolute bottom-0 end-0 hidden size-5 touch-none cursor-nwse-resize rtl:-scale-x-100 rtl:cursor-nesw-resize text-gray-400 hover:text-primary-500 lg:block"
                                            onPointerDown={event => {
                                                const body = event.currentTarget.parentElement!;
                                                const grid = body.closest<HTMLElement>('.dashboard-grid')!;
                                                const { columnGap, direction, gridTemplateColumns } = getComputedStyle(grid);
                                                const gap = parseFloat(columnGap);
                                                resize.current = {
                                                    x: event.clientX, y: event.clientY,
                                                    initialWidth: width, initialHeight: height, initialRows: rowSpan,
                                                    width: body.clientWidth + gap, height: body.clientHeight,
                                                    column: (grid.clientWidth + gap) / gridTemplateColumns.split(' ').length,
                                                    towardsEnd: direction === 'rtl' ? -1 : 1,
                                                };
                                                event.currentTarget.setPointerCapture(event.pointerId);
                                            }}
                                            onPointerMove={event => {
                                                const start = resize.current;
                                                if (!start || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                                                const dx = (event.clientX - start.x) * start.towardsEnd;
                                                const dy = event.clientY - start.y;
                                                update(id, {
                                                    width: Math.abs(dx) < 8 ? start.initialWidth : toWidth(nearest(columnOptions ?? widths(id), (start.width + dx) / start.column)),
                                                    rowSpan: Math.abs(dy) < 8 ? start.initialRows : undefined,
                                                    height: Math.abs(dy) < 8 ? start.initialHeight : nearest(heights(id), start.height + dy),
                                                });
                                            }}
                                            onLostPointerCapture={() => { resize.current = null; }}
                                        />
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
