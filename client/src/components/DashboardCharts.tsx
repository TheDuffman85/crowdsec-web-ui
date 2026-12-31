import { useMemo, useRef, useState, useEffect, useCallback, type ReactNode, type PointerEvent as ReactPointerEvent } from 'react';
import {
    ComposedChart,
    Bar,
    Line,
    XAxis,
    YAxis,
    CartesianGrid,
    Tooltip,
    ResponsiveContainer
} from 'recharts';
import { Card, CardContent, CardHeader, CardTitle } from './ui/Card';
import { ShieldAlert, Gavel } from 'lucide-react';
import type { ActivityChartSeriesPoint, DateRangeSelection } from '../types';
import { DASHBOARD_COLORS } from '../lib/dashboardColors';
import { useI18n } from '../lib/i18n';
import {
    type BrushWindow,
    getBrushSelectionPayload,
    getDraggedBrushWindow,
    getTrendLine,
    type SliderDragMode,
    type SliderDragState,
} from './DashboardCharts.helpers';

type Granularity = 'day' | 'hour';
type ScaleMode = 'linear' | 'symlog';

interface ChartDatum {
    date: string;
    bucketKey: string;
    label: string;
    alerts: number;
    simulatedAlerts: number;
    decisions: number;
    simulatedDecisions: number;
    activeDecisions: number;
    activeSimulatedDecisions: number;
}

interface CustomTooltipEntry {
    name?: string;
    value?: string | number;
    color?: string;
    dataKey?: string;
    payload?: ChartDatum;
}

interface CustomTooltipProps {
    active?: boolean;
    payload?: CustomTooltipEntry[];
    label?: string;
}

const formatCount = (value: number) => Math.round(value).toLocaleString();
const getMinBarPointSize = (value: unknown) => {
    if (typeof value !== 'number' || value <= 0) {
        return 0;
    }

    return 2;
};

const SYMLOG_TICK_TARGET = 6;

const getNiceTickCandidate = (value: number) => {
    if (value <= 0) {
        return 0;
    }

    const exponent = Math.floor(Math.log10(value));
    const magnitude = 10 ** exponent;
    const normalized = value / magnitude;

    if (normalized <= 1) {
        return magnitude;
    }
    if (normalized <= 2) {
        return 2 * magnitude;
    }
    if (normalized <= 5) {
        return 5 * magnitude;
    }

    return 10 * magnitude;
};

const buildNiceCountCandidates = (maxValue: number) => {
    const candidates = new Set<number>([0]);

    if (maxValue <= 0) {
        return [0];
    }

    let magnitude = 1;
    while (magnitude <= maxValue) {
        candidates.add(magnitude);
        candidates.add(2 * magnitude);
        candidates.add(5 * magnitude);
        magnitude *= 10;
    }

    candidates.add(getNiceTickCandidate(maxValue));
    candidates.add(maxValue);

    return Array.from(candidates)
        .filter(value => value >= 0 && value <= maxValue)
        .sort((left, right) => left - right);
};

const symlogTransform = (value: number) => Math.log1p(Math.max(0, value));

const getSymlogTicks = (maxValue: number, targetTickCount = SYMLOG_TICK_TARGET) => {
    if (maxValue <= 0) {
        return [0];
    }

    const candidates = buildNiceCountCandidates(maxValue);
    const maxTransformed = symlogTransform(maxValue);
    const selectedTicks = new Set<number>([0, maxValue]);

    for (let index = 1; index < targetTickCount - 1; index += 1) {
        const targetPosition = (maxTransformed * index) / (targetTickCount - 1);
        let nearestCandidate = candidates[0];
        let nearestDistance = Number.POSITIVE_INFINITY;

        for (const candidate of candidates) {
            const distance = Math.abs(symlogTransform(candidate) - targetPosition);
            if (distance < nearestDistance) {
                nearestCandidate = candidate;
                nearestDistance = distance;
            }
        }

        selectedTicks.add(nearestCandidate);
    }

    return Array.from(selectedTicks).sort((left, right) => left - right);
};

interface ActivityBarChartProps {
    children?: ReactNode;
    alertsData: ActivityChartSeriesPoint[];
    decisionsData: ActivityChartSeriesPoint[];
    activeDecisionsData?: ActivityChartSeriesPoint[];
    simulatedAlertsData?: ActivityChartSeriesPoint[];
    simulatedDecisionsData?: ActivityChartSeriesPoint[];
    activeSimulatedDecisionsData?: ActivityChartSeriesPoint[];
    unfilteredAlertsData: ActivityChartSeriesPoint[];
    unfilteredDecisionsData: ActivityChartSeriesPoint[];
    unfilteredSimulatedAlertsData?: ActivityChartSeriesPoint[];
    unfilteredSimulatedDecisionsData?: ActivityChartSeriesPoint[];
    simulationsEnabled?: boolean;
    granularity: Granularity;
    setGranularity: (value: Granularity) => void;
    scaleMode?: ScaleMode;
    setScaleMode?: (value: ScaleMode) => void;
    showTrend?: boolean;
    setShowTrend?: (value: boolean) => void;
    onDateRangeSelect?: (dateRange: DateRangeSelection | null, isAtEnd: boolean) => void;
    selectedDateRange: DateRangeSelection | null;
    isSticky: boolean;
}

/**
 * Custom Tooltip Component for better dark mode support
 */
export const CustomTooltip = ({ active, payload, label }: CustomTooltipProps) => {
    const { language, t } = useI18n();

    if (active && payload && payload.length) {
        const tooltipOrder = [
            t('components.dashboardCharts.alerts'),
            t('components.dashboardCharts.decisions'),
            t('components.dashboardCharts.simulationAlerts'),
            t('components.dashboardCharts.simulationDecisions'),
        ];
        // The trend line has no tooltip entry; the tooltip lists exact counts only.
        const sortedPayload = payload.filter(entry => entry.dataKey !== 'alertsTrend').sort((left, right) => {
            const leftIndex = tooltipOrder.indexOf(left.name || '');
            const rightIndex = tooltipOrder.indexOf(right.name || '');
            return (leftIndex === -1 ? Number.MAX_SAFE_INTEGER : leftIndex) - (rightIndex === -1 ? Number.MAX_SAFE_INTEGER : rightIndex);
        });

        return (
            <div className="bg-white dark:bg-gray-800 p-3 border border-gray-200 dark:border-gray-700 rounded-lg shadow-lg">
                <p className="text-sm font-medium text-gray-900 dark:text-gray-100 mb-2">{label}</p>
                {sortedPayload.map((entry, index) => {
                    const isAlert = entry.name?.toLowerCase().includes('alert');
                    const Icon = isAlert ? ShieldAlert : Gavel;
                    const activeDecisionCount = entry.dataKey === 'decisions'
                        ? entry.payload?.activeDecisions
                        : entry.dataKey === 'simulatedDecisions'
                            ? entry.payload?.activeSimulatedDecisions
                            : undefined;
                    return (
                        <div key={index} className="flex items-center gap-2 mb-1 last:mb-0">
                            <Icon className="w-4 h-4" style={{ color: entry.color }} />
                            <span className="text-sm text-gray-800 dark:text-gray-100">
                                {entry.name || t('components.dashboardCharts.value')}: {entry.value ?? 0}
                                {activeDecisionCount !== undefined && (
                                    <> ({activeDecisionCount.toLocaleString()} {t('common.active').toLocaleLowerCase(language)})</>
                                )}
                            </span>
                        </div>
                    );
                })}
            </div>
        );
    }
    return null;
};

/**
 * Combined Bar Chart for Alerts and Decisions
 */
export function ActivityBarChart({
    children,
    alertsData,
    decisionsData,
    activeDecisionsData = [],
    simulatedAlertsData = [],
    simulatedDecisionsData = [],
    activeSimulatedDecisionsData = [],
    unfilteredAlertsData,
    unfilteredDecisionsData,
    unfilteredSimulatedAlertsData = [],
    unfilteredSimulatedDecisionsData = [],
    simulationsEnabled = false,
    granularity,
    setGranularity,
    scaleMode,
    setScaleMode,
    showTrend = false,
    setShowTrend,
    onDateRangeSelect,
    selectedDateRange,
    isSticky,
}: ActivityBarChartProps) {
    const { t } = useI18n();

    // -------------------------------------------------------------------------
    // 1. Process Filtered Data (Main Chart)
    // -------------------------------------------------------------------------
    const filteredData = useMemo<ChartDatum[]>(() => {
        const merged: Record<string, ChartDatum> = {};

        // Process alerts
        alertsData.forEach(item => {
            merged[item.date] = {
                date: item.fullDate || item.date,
                bucketKey: item.date, // Store the bucket key for filtering
                alerts: item.count,
                simulatedAlerts: 0,
                decisions: 0,
                simulatedDecisions: 0,
                activeDecisions: 0,
                activeSimulatedDecisions: 0,
                label: item.label
            };
        });

        // Process decisions
        decisionsData.forEach(item => {
            if (!merged[item.date]) merged[item.date] = {
                date: item.fullDate || item.date,
                bucketKey: item.date, // Store the bucket key for filtering
                alerts: 0,
                simulatedAlerts: 0,
                decisions: 0,
                simulatedDecisions: 0,
                activeDecisions: 0,
                activeSimulatedDecisions: 0,
                label: item.label
            };
            merged[item.date].decisions = item.count;
        });

        activeDecisionsData.forEach(item => {
            if (merged[item.date]) merged[item.date].activeDecisions = item.count;
        });

        simulatedAlertsData.forEach(item => {
            if (!merged[item.date]) {
                merged[item.date] = {
                    date: item.fullDate || item.date,
                    bucketKey: item.date,
                    alerts: 0,
                    simulatedAlerts: 0,
                    decisions: 0,
                    simulatedDecisions: 0,
                    activeDecisions: 0,
                    activeSimulatedDecisions: 0,
                    label: item.label,
                };
            }
            merged[item.date].simulatedAlerts = item.count;
        });

        simulatedDecisionsData.forEach(item => {
            if (!merged[item.date]) {
                merged[item.date] = {
                    date: item.fullDate || item.date,
                    bucketKey: item.date,
                    alerts: 0,
                    simulatedAlerts: 0,
                    decisions: 0,
                    simulatedDecisions: 0,
                    activeDecisions: 0,
                    activeSimulatedDecisions: 0,
                    label: item.label,
                };
            }
            merged[item.date].simulatedDecisions = item.count;
        });

        activeSimulatedDecisionsData.forEach(item => {
            if (merged[item.date]) merged[item.date].activeSimulatedDecisions = item.count;
        });

        return Object.values(merged).sort((left, right) => left.date.localeCompare(right.date));
    }, [alertsData, decisionsData, activeDecisionsData, simulatedAlertsData, simulatedDecisionsData, activeSimulatedDecisionsData]);


    // -------------------------------------------------------------------------
    // 2. Process Unfiltered Data (Slider)
    // -------------------------------------------------------------------------
    const sliderData = useMemo<ChartDatum[]>(() => {
        const merged: Record<string, ChartDatum> = {};
        if (unfilteredAlertsData) {
            unfilteredAlertsData.forEach(item => {
                merged[item.date] = {
                    date: item.fullDate || item.date,
                    bucketKey: item.date,
                    label: item.label,
                    alerts: item.count, // Include counts
                    simulatedAlerts: 0,
                    decisions: 0,
                    simulatedDecisions: 0,
                    activeDecisions: 0,
                    activeSimulatedDecisions: 0,
                };
            });
        }
        if (unfilteredDecisionsData) {
            unfilteredDecisionsData.forEach(item => {
                if (!merged[item.date]) merged[item.date] = {
                    date: item.fullDate || item.date,
                    bucketKey: item.date,
                    label: item.label,
                    alerts: 0,
                    simulatedAlerts: 0,
                    decisions: 0,
                    simulatedDecisions: 0,
                    activeDecisions: 0,
                    activeSimulatedDecisions: 0,
                };
                merged[item.date].decisions = item.count; // Include counts
            });
        }
        if (unfilteredSimulatedAlertsData) {
            unfilteredSimulatedAlertsData.forEach(item => {
                if (!merged[item.date]) {
                    merged[item.date] = {
                        date: item.fullDate || item.date,
                        bucketKey: item.date,
                        label: item.label,
                        alerts: 0,
                        simulatedAlerts: 0,
                        decisions: 0,
                        simulatedDecisions: 0,
                        activeDecisions: 0,
                        activeSimulatedDecisions: 0,
                    };
                }
                merged[item.date].simulatedAlerts = item.count;
            });
        }
        if (unfilteredSimulatedDecisionsData) {
            unfilteredSimulatedDecisionsData.forEach(item => {
                if (!merged[item.date]) {
                    merged[item.date] = {
                        date: item.fullDate || item.date,
                        bucketKey: item.date,
                        label: item.label,
                        alerts: 0,
                        simulatedAlerts: 0,
                        decisions: 0,
                        simulatedDecisions: 0,
                        activeDecisions: 0,
                        activeSimulatedDecisions: 0,
                    };
                }
                merged[item.date].simulatedDecisions = item.count;
            });
        }
        return Object.values(merged).sort((left, right) => left.date.localeCompare(right.date));
    }, [unfilteredAlertsData, unfilteredDecisionsData, unfilteredSimulatedAlertsData, unfilteredSimulatedDecisionsData]);

    // A single SVG path keeps the range overview cheap even for hourly histories.
    const overview = useMemo(() => {
        const counts = sliderData.map(bucket => bucket.alerts + bucket.simulatedAlerts);
        const peak = counts.reduce((max, count) => Math.max(max, count), 1);
        return counts.map((count, i) => `M${i + 0.5} 1V${1 - count / peak}`).join('');
    }, [sliderData]);

    // Slider Brush Logic
    const [localBrushState, setLocalBrushState] = useState<BrushWindow>({ startIndex: 0, endIndex: 0 });
    const [isDraggingState, setIsDraggingState] = useState(false);
    const [isSliderHovered, setIsSliderHovered] = useState(false);
    const [sliderLabelOffsets, setSliderLabelOffsets] = useState({ start: 0, end: 0 });
    const [internalScaleMode, setInternalScaleMode] = useState<ScaleMode>('linear');
    const localBrushStateRef = useRef<BrushWindow>({ startIndex: 0, endIndex: 0 });
    const sliderTrackRef = useRef<HTMLDivElement | null>(null);
    const sliderDragRef = useRef<SliderDragState | null>(null);
    const sliderStartLabelRef = useRef<HTMLSpanElement | null>(null);
    const sliderEndLabelRef = useRef<HTMLSpanElement | null>(null);

    // Keep ref in sync
    useEffect(() => {
        localBrushStateRef.current = localBrushState;
    }, [localBrushState]);

    // Calculate the 'target' indices based on props
    const { startIndex: targetStartIndex, endIndex: targetEndIndex } = useMemo(() => {
        if (!sliderData || sliderData.length === 0) return { startIndex: 0, endIndex: 0 };
        if (!selectedDateRange) return { startIndex: 0, endIndex: sliderData.length - 1 };

        // Include partial boundary buckets when the filter and slider use different precisions.
        let start = sliderData.findIndex(({ bucketKey }) =>
            bucketKey >= selectedDateRange.start || selectedDateRange.start.startsWith(bucketKey));
        let end = -1;
        for (let i = sliderData.length - 1; i >= 0; i--) {
            const { bucketKey } = sliderData[i];
            if (bucketKey <= selectedDateRange.end || bucketKey.startsWith(selectedDateRange.end)) {
                end = i;
                break;
            }
        }
        if (start === -1) start = 0;
        if (end === -1) end = sliderData.length - 1;
        return { startIndex: start, endIndex: end };
    }, [sliderData, selectedDateRange]);

    // Use target indices when not dragging to prevent "collapse" during data updates
    const startIndex = isDraggingState ? localBrushState.startIndex : targetStartIndex;
    const endIndex = isDraggingState ? localBrushState.endIndex : targetEndIndex;

    const sliderBucketCount = sliderData.length;
    const sliderSelectionWidthPercent = sliderBucketCount > 0
        ? ((endIndex - startIndex + 1) / sliderBucketCount) * 100
        : 0;
    const sliderSelectionLeftPercent = sliderBucketCount > 0
        ? (startIndex / sliderBucketCount) * 100
        : 0;
    const sliderSelectionRightPercent = sliderSelectionLeftPercent + sliderSelectionWidthPercent;
    const sliderSelectionCenterPercent = sliderSelectionLeftPercent + (sliderSelectionWidthPercent / 2);
    const isCompactSliderSelection = startIndex === endIndex;
    const showSelectionSummary = sliderBucketCount > 0 && (selectedDateRange !== null || isDraggingState);
    const sliderStartLabel = sliderData[startIndex]?.label ?? '';
    const sliderEndLabel = sliderData[endIndex]?.label ?? '';
    const showSliderLabels = (isSliderHovered || isDraggingState) && sliderBucketCount > 0;
    const sliderLabelMinGapPx = 4;

    useEffect(() => {
        if (!showSliderLabels) {
            return;
        }

        const trackElement = sliderTrackRef.current;
        const startLabelElement = sliderStartLabelRef.current;
        const endLabelElement = sliderEndLabelRef.current;
        if (!trackElement || !startLabelElement || !endLabelElement) {
            return;
        }

        const animationFrameId = window.requestAnimationFrame(() => {
            const trackWidth = trackElement.getBoundingClientRect().width;
            const startLabelWidth = startLabelElement.getBoundingClientRect().width;
            const endLabelWidth = endLabelElement.getBoundingClientRect().width;
            if (trackWidth <= 0 || startLabelWidth <= 0 || endLabelWidth <= 0) {
                setSliderLabelOffsets({ start: 0, end: 0 });
                return;
            }

            const startCenterPx = (sliderSelectionLeftPercent / 100) * trackWidth;
            const endCenterPx = (sliderSelectionRightPercent / 100) * trackWidth;
            const startLeft = startCenterPx - (startLabelWidth / 2);
            const endLeft = endCenterPx - (endLabelWidth / 2);
            const overlapAmount = (startLeft + startLabelWidth + sliderLabelMinGapPx) - endLeft;

            if (overlapAmount <= 0) {
                setSliderLabelOffsets({ start: 0, end: 0 });
                return;
            }

            setSliderLabelOffsets({
                start: -(overlapAmount / 2),
                end: overlapAmount / 2,
            });
        });

        return () => {
            window.cancelAnimationFrame(animationFrameId);
        };
    }, [
        showSliderLabels,
        sliderSelectionLeftPercent,
        sliderSelectionRightPercent,
        sliderStartLabel,
        sliderEndLabel,
    ]);

    const commitBrushSelection = useCallback((nextRange: BrushWindow) => {
        const payload = getBrushSelectionPayload(sliderData, nextRange);
        if (payload && onDateRangeSelect) {
            onDateRangeSelect(payload.dateRange, payload.isAtEnd);
        }
    }, [onDateRangeSelect, sliderData]);

    const updateSliderDrag = useCallback((clientX: number) => {
        const dragState = sliderDragRef.current;
        if (!dragState) {
            return;
        }

        const nextRange = getDraggedBrushWindow(dragState, clientX, localBrushStateRef.current);
        if (!nextRange) {
            return;
        }

        setLocalBrushState(nextRange);
    }, []);

    const startSliderDrag = (mode: SliderDragMode, event: ReactPointerEvent<HTMLDivElement>) => {
        if (sliderData.length === 0) {
            return;
        }

        const trackWidth = sliderTrackRef.current?.getBoundingClientRect().width ?? 0;
        if (trackWidth <= 0) {
            return;
        }

        sliderDragRef.current = {
            mode,
            pointerStartX: event.clientX,
            initialStartIndex: targetStartIndex,
            initialEndIndex: targetEndIndex,
            bucketWidth: trackWidth / sliderData.length,
            bucketCount: sliderData.length,
        };

        sliderTrackRef.current?.setPointerCapture(event.pointerId);
        setLocalBrushState({ startIndex: targetStartIndex, endIndex: targetEndIndex });
        setIsDraggingState(true);
        event.preventDefault();
        event.stopPropagation();
    };

    const handleSliderPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (!isDraggingState) {
            return;
        }

        updateSliderDrag(event.clientX);
        event.preventDefault();
    };

    const handleSliderPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (!isDraggingState) {
            return;
        }

        sliderTrackRef.current?.releasePointerCapture(event.pointerId);
        sliderDragRef.current = null;
        commitBrushSelection(localBrushStateRef.current);
        window.setTimeout(() => {
            setIsDraggingState(false);
        }, 0);
        event.preventDefault();
    };

    // Sticky Brush Logic: Auto-follow time
    useEffect(() => {
        if (!sliderData || sliderData.length === 0) return;
        if (!isSticky || !selectedDateRange) return;

        const currentLastBucketKey = sliderData[sliderData.length - 1].bucketKey;

        // Check if the current selection already ends at the rightmost bucket
        if (selectedDateRange.end === currentLastBucketKey) return;

        // The brush is sticky and new data has arrived - expand to include new buckets
        // Find the original window size based on current selection
        const startBucketIndex = sliderData.findIndex(d => d.bucketKey === selectedDateRange.start);
        const endBucketIndex = sliderData.findIndex(d => d.bucketKey === selectedDateRange.end);

        if (startBucketIndex !== -1 && endBucketIndex !== -1) {
            // Calculate window size (distance between start and old end)
            const windowSize = endBucketIndex - startBucketIndex;

            // New end is the last item
            const newEndIndex = sliderData.length - 1;
            // New start preserves the window size
            const newStartIndex = Math.max(0, newEndIndex - windowSize);

            const newStartKey = sliderData[newStartIndex].bucketKey;

            if (onDateRangeSelect) {
                // Keep sticky = true since we're still at the end
                onDateRangeSelect({
                    start: newStartKey,
                    end: currentLastBucketKey
                }, true);
            }
        }
    }, [sliderData, selectedDateRange, isSticky, onDateRangeSelect]);


    const yAxisMax = useMemo(() => {
        if (!filteredData.length) {
            return 0;
        }

        return filteredData.reduce((maxValue, item) => {
            const alertsTotal = item.alerts + item.simulatedAlerts;
            const decisionsTotal = item.decisions + item.simulatedDecisions;
            return Math.max(maxValue, alertsTotal, decisionsTotal);
        }, 0);
    }, [filteredData]);

    const chartData = useMemo(() => {
        if (!showTrend) {
            return filteredData;
        }

        // The slider always ends at the current bucket, which is still filling up.
        const lastBucketKey = filteredData.at(-1)?.bucketKey;
        const isLastBucketIncomplete = lastBucketKey !== undefined && lastBucketKey === sliderData.at(-1)?.bucketKey;
        const alertsTrend = getTrendLine(filteredData.map(item => item.alerts + item.simulatedAlerts), isLastBucketIncomplete);
        return filteredData.map((item, index) => ({ ...item, alertsTrend: alertsTrend[index] }));
    }, [filteredData, showTrend, sliderData]);

    const symlogTicks = useMemo(() => getSymlogTicks(yAxisMax), [yAxisMax]);

    const granularities: Granularity[] = ['day', 'hour'];
    const scaleModes: ScaleMode[] = ['linear', 'symlog'];
    const resolvedScaleMode = scaleMode ?? internalScaleMode;
    const handleScaleModeChange = setScaleMode ?? setInternalScaleMode;
    const isSymlogScale = resolvedScaleMode === 'symlog';

    return (
        <Card className="h-full outline-none flex flex-col">
            <CardHeader className="activity-header flex-none">
                <div className="flex w-full flex-wrap items-center justify-between gap-2">
                    <CardTitle>
                        {t('components.dashboardCharts.activityHistory')}
                        {showSelectionSummary && (
                            <span className="ml-2 text-sm font-normal text-gray-500 dark:text-gray-400">
                                {isCompactSliderSelection ? sliderStartLabel : t(
                                    endIndex === sliderData.length - 1
                                        ? 'components.dashboardCharts.lastRange'
                                        : 'components.dashboardCharts.selectedRange',
                                    {
                                        count: endIndex - startIndex + 1,
                                        unit: t(granularity === 'day' ? 'components.dashboardCharts.days' : 'components.dashboardCharts.hours'),
                                    },
                                )}
                            </span>
                        )}
                    </CardTitle>
                    <div className="flex max-w-full flex-nowrap items-center gap-2 overflow-x-auto">
                        <button
                            type="button"
                            aria-pressed={showTrend}
                            title={t('components.dashboardCharts.trendHelp')}
                            onClick={() => setShowTrend?.(!showTrend)}
                            className="rounded-md border border-gray-200 px-2.5 py-1.5 text-xs font-medium text-gray-600 transition-colors hover:bg-gray-50 aria-pressed:bg-primary-50 aria-pressed:text-primary-700 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-700 dark:aria-pressed:bg-primary-900/40 dark:aria-pressed:text-primary-300"
                        >
                            {t('components.dashboardCharts.trend')}
                        </button>
                        <div className="flex divide-x divide-gray-200 rounded-md border border-gray-200 dark:border-gray-600 dark:divide-gray-600" role="group" aria-label={t('components.dashboardCharts.scaleAria')}>
                            {scaleModes.map((mode) => (
                                <button
                                    key={mode}
                                    aria-pressed={resolvedScaleMode === mode}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        handleScaleModeChange(mode);
                                    }}
                                    className="px-2.5 py-1.5 text-xs font-medium text-gray-600 transition-colors first:rounded-l-md last:rounded-r-md hover:bg-gray-50 aria-pressed:bg-primary-50 aria-pressed:text-primary-700 dark:text-gray-300 dark:hover:bg-gray-700 dark:aria-pressed:bg-primary-900/40 dark:aria-pressed:text-primary-300"
                                >
                                    {t(mode === 'linear' ? 'components.dashboardCharts.linear' : 'components.dashboardCharts.symlog')}
                                </button>
                            ))}
                        </div>
                        <div className="flex divide-x divide-gray-200 rounded-md border border-gray-200 dark:border-gray-600 dark:divide-gray-600" role="group" aria-label={t('components.dashboardCharts.granularityAria')}>
                            {granularities.map((g) => (
                                <button
                                    key={g}
                                    aria-pressed={granularity === g}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        setGranularity(g);
                                    }}
                                    className="px-2.5 py-1.5 text-xs font-medium text-gray-600 transition-colors first:rounded-l-md last:rounded-r-md hover:bg-gray-50 aria-pressed:bg-primary-50 aria-pressed:text-primary-700 dark:text-gray-300 dark:hover:bg-gray-700 dark:aria-pressed:bg-primary-900/40 dark:aria-pressed:text-primary-300"
                                >
                                    {t(g === 'day' ? 'components.dashboardCharts.day' : 'components.dashboardCharts.hour')}
                                </button>
                            ))}
                        </div>
                    </div>
                </div>
            </CardHeader>
            <CardContent className="activity-content flex-1 min-h-0 flex flex-col gap-2 px-4 pt-3 pb-1 lg:[@media(max-height:900px)]:gap-1 lg:[@media(max-height:900px)]:pt-1">
                {children}
                {/* Main Chart Section */}
                <div className="flex-1 min-h-0 outline-none relative">
                    <ResponsiveContainer width="100%" height="100%">
                        <ComposedChart
                            data={chartData}
                            margin={{ top: 12, right: 8, left: 0, bottom: 0 }}
                            barGap={2}
                        >
                            <CartesianGrid vertical={false} stroke="currentColor" opacity={0.1} />
                            <XAxis dataKey="label" className="text-gray-500 dark:text-gray-400" stroke="currentColor" fontSize={11} tickLine={false} axisLine={false} />
                            <YAxis
                                className="text-gray-500 dark:text-gray-400" stroke="currentColor"
                                fontSize={11}
                                tickLine={false}
                                axisLine={false}
                                width={42}
                                allowDecimals={false}
                                scale={resolvedScaleMode}
                                domain={[0, yAxisMax]}
                                ticks={isSymlogScale ? symlogTicks : undefined}
                                tickFormatter={formatCount}
                            />
                            <Tooltip content={<CustomTooltip />} cursor={false} />
                            <Bar
                                isAnimationActive={false}
                                dataKey="alerts"
                                name={t('components.dashboardCharts.alerts')}
                                fill={DASHBOARD_COLORS.liveAlerts}
                                stroke="none"
                                radius={[2, 2, 0, 0]}
                                maxBarSize={40}
                                stackId="alerts"
                                minPointSize={getMinBarPointSize}
                            />
                            {simulationsEnabled && (
                                <Bar
                                    isAnimationActive={false}
                                    dataKey="simulatedAlerts"
                                    name={t('components.dashboardCharts.simulationAlerts')}
                                    fill={DASHBOARD_COLORS.simulatedAlerts}
                                    stroke="none"
                                    radius={[2, 2, 0, 0]}
                                    maxBarSize={40}
                                    stackId="alerts"
                                    minPointSize={getMinBarPointSize}
                                />
                            )}
                            <Bar
                                isAnimationActive={false}
                                dataKey="decisions"
                                name={t('components.dashboardCharts.decisions')}
                                fill={DASHBOARD_COLORS.liveDecisions}
                                stroke="none"
                                radius={[2, 2, 0, 0]}
                                maxBarSize={40}
                                stackId="decisions"
                                minPointSize={getMinBarPointSize}
                            />
                            {simulationsEnabled && (
                                <Bar
                                    isAnimationActive={false}
                                   dataKey="simulatedDecisions"
                                    name={t('components.dashboardCharts.simulationDecisions')}
                                    fill={DASHBOARD_COLORS.simulatedDecisions}
                                    stroke="none"
                                    radius={[2, 2, 0, 0]}
                                    maxBarSize={40}
                                    stackId="decisions"
                                    minPointSize={getMinBarPointSize}
                                />
                            )}
                            {showTrend && (
                                <Line
                                    isAnimationActive={false}
                                    dataKey="alertsTrend"
                                    // Neutral, so it stays visible on the bars and does not read as another series.
                                    className="text-gray-700 dark:text-gray-200"
                                    stroke="currentColor"
                                    strokeWidth={2}
                                    strokeDasharray="6 4"
                                    dot={false}
                                    activeDot={false}
                                />
                            )}
                        </ComposedChart>
                    </ResponsiveContainer>
                </div>

                {/* Slider Section */}
                <div className="h-[54px] lg:[@media(max-height:900px)]:h-11 outline-none relative pl-[42px] pr-2">
                    <div
                        ref={sliderTrackRef}
                        data-testid="activity-slider-track"
                        data-label-layout={showSliderLabels ? 'below' : 'hidden'}
                        data-label-offset-active={showSliderLabels && (sliderLabelOffsets.start !== 0 || sliderLabelOffsets.end !== 0) ? 'true' : 'false'}
                        className="relative h-7 rounded-sm border border-gray-200 bg-gray-50 dark:border-gray-600 dark:bg-gray-900 select-none touch-none overflow-visible"
                        onPointerEnter={() => setIsSliderHovered(true)}
                        onPointerLeave={() => {
                            if (!isDraggingState) {
                                setIsSliderHovered(false);
                            }
                        }}
                        onPointerMove={handleSliderPointerMove}
                        onPointerUp={handleSliderPointerEnd}
                        onPointerCancel={handleSliderPointerEnd}
                    >
                        {overview && (
                            <svg aria-hidden="true" viewBox={`0 0 ${sliderBucketCount} 1`} preserveAspectRatio="none" className="pointer-events-none absolute inset-0 h-full w-full text-primary-400/50">
                                <path d={overview} stroke="currentColor" strokeWidth={0.8} />
                            </svg>
                        )}
                        {showSliderLabels && (
                            <>
                                <span
                                    ref={sliderStartLabelRef}
                                    data-testid="activity-range-start-label"
                                    className="absolute left-0 top-full mt-2 text-xs text-slate-600 pointer-events-none whitespace-nowrap dark:text-gray-200/90"
                                    style={{
                                        left: `${sliderSelectionLeftPercent}%`,
                                        transform: `translateX(calc(-50% + ${sliderLabelOffsets.start}px))`,
                                    }}
                                >
                                    {sliderStartLabel}
                                </span>
                                <span
                                    ref={sliderEndLabelRef}
                                    data-testid="activity-range-end-label"
                                    className="absolute left-0 top-full mt-2 text-xs text-slate-600 pointer-events-none whitespace-nowrap dark:text-gray-200/90"
                                    style={{
                                        left: `${sliderSelectionRightPercent}%`,
                                        transform: `translateX(calc(-50% + ${sliderLabelOffsets.end}px))`,
                                    }}
                                >
                                    {sliderEndLabel}
                                </span>
                            </>
                        )}
                        <div
                            className={`absolute top-1/2 h-11 min-w-11 -translate-x-1/2 -translate-y-1/2 rounded-md ${isCompactSliderSelection ? 'z-30' : 'z-10'} ${isDraggingState ? 'cursor-grabbing' : 'cursor-grab'}`}
                            style={{
                                left: `${sliderSelectionCenterPercent}%`,
                                width: `max(${sliderSelectionWidthPercent}%, 44px)`,
                            }}
                            onPointerDown={(event) => startSliderDrag('move', event)}
                            aria-label={t('components.dashboardCharts.moveRange')}
                        />
                        <div
                            data-testid="activity-range-selection"
                            data-start-index={startIndex}
                            data-end-index={endIndex}
                            className="pointer-events-none absolute top-0 bottom-0 z-0 border-y border-gray-400 bg-primary-500/10"
                            style={{
                                left: `${sliderSelectionLeftPercent}%`,
                                width: `${sliderSelectionWidthPercent}%`,
                            }}
                        />
                        <div
                            data-testid="activity-range-start-handle"
                            className="absolute top-1/2 z-20 h-11 w-11 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize"
                            style={{ left: `${sliderSelectionLeftPercent}%` }}
                            onPointerDown={(event) => startSliderDrag('start', event)}
                            aria-label={t('components.dashboardCharts.adjustRangeStart')}
                        >
                            <div
                                className="pointer-events-none absolute left-1/2 top-1/2 h-7 w-2 rounded-xs -translate-x-1/2 -translate-y-1/2 bg-gray-500 dark:bg-gray-400"
                            >
                                <span className="absolute left-1/2 top-1/2 h-4 w-px -translate-x-1/2 -translate-y-1/2 bg-slate-100/90 dark:bg-gray-600/80 pointer-events-none" />
                            </div>
                        </div>
                        <div
                            data-testid="activity-range-end-handle"
                            className="absolute top-1/2 z-20 h-11 w-11 -translate-x-1/2 -translate-y-1/2 cursor-ew-resize"
                            style={{ left: `${sliderSelectionRightPercent}%` }}
                            onPointerDown={(event) => startSliderDrag('end', event)}
                            aria-label={t('components.dashboardCharts.adjustRangeEnd')}
                        >
                            <div
                                className="pointer-events-none absolute left-1/2 top-1/2 h-7 w-2 rounded-xs -translate-x-1/2 -translate-y-1/2 bg-gray-500 dark:bg-gray-400"
                            >
                                <span className="absolute left-1/2 top-1/2 h-4 w-px -translate-x-1/2 -translate-y-1/2 bg-slate-100/90 dark:bg-gray-600/80 pointer-events-none" />
                            </div>
                        </div>
                    </div>
                </div>
            </CardContent>
        </Card >
    );
}
