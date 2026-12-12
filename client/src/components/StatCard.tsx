import { Card, CardContent, CardHeader, CardTitle } from "./ui/Card";
import { cn } from "../lib/utils";
import { ExternalLink } from "lucide-react";
import { useMemo } from "react";
import type { ComponentType, ReactNode } from 'react';
import type { LucideProps } from 'lucide-react';
import type { StatListItem } from '../types';
import { useI18n } from '../lib/i18n';
import { CountryFlag } from './CountryFlag';

interface StatCardProps<TItem extends StatListItem> {
    title: string;
    icon?: ComponentType<LucideProps>;
    items: TItem[];
    emptyMessage?: string;
    onSelect?: (item: TItem) => void;
    selectedValue?: string | null;
    selectedValues?: string[];
    renderLabel?: (item: TItem) => ReactNode;
    getExternalLink?: (item: TItem) => string | null;
    total?: number;
    selectionDisabledReason?: string;
    headerAction?: ReactNode;
    /**
     * Share the header height with the other cards in the same row of the parent
     * grid, so a header whose action wraps does not make it taller than its neighbours.
     */
    alignHeaderWithRow?: boolean;
}

/**
 * StatCard component for displaying top statistics
 */
export function StatCard<TItem extends StatListItem>({
    title,
    icon: Icon,
    items,
    emptyMessage,
    onSelect, // Changed from getLink to generic onSelect
    selectedValue, // The currently selected value for highlighting
    selectedValues = [],
    renderLabel, // Optional function to render custom label content
    getExternalLink,
    total, // Optional total count to calculate percentages against global total instead of visible items
    selectionDisabledReason,
    headerAction,
    alignHeaderWithRow = false,
}: StatCardProps<TItem>) {
    const { t } = useI18n();
    const resolvedEmptyMessage = emptyMessage ?? t('common.noDataAvailable');

    // Calculate total for percentages
    const denominator = useMemo(() => {
        if (total !== undefined) return total;
        return items.reduce((sum, item) => sum + item.count, 0);
    }, [items, total]);

    return (
        <Card className={cn("min-w-0 h-full", alignHeaderWithRow && "row-span-2 grid grid-rows-subgrid gap-0")}>
            <CardHeader className="flex flex-wrap content-center items-center justify-between gap-x-2 gap-y-1 px-3 py-1.5 sm:px-3 sm:py-1.5 lg:[@media(max-height:850px)]:py-1">
                <CardTitle className="lg:[@media(max-height:850px)]:min-h-6">
                    {Icon && <Icon className="h-5 w-5 shrink-0 text-gray-500 dark:text-gray-400" aria-hidden="true" />}
                    {title}
                </CardTitle>
                {headerAction}
            </CardHeader>
            <CardContent className="@container p-0">
                {items.length === 0 ? (
                    <p className="text-sm text-gray-500 dark:text-gray-400 text-center py-4">
                        {resolvedEmptyMessage}
                    </p>
                ) : (
                    <div className="py-1">
                        {items.map((item, idx) => {
                            const isSelected = selectedValue === item.value
                                || selectedValue === item.label
                                || selectedValues.includes(item.value ?? item.label);
                            const percent = denominator > 0 ? (item.count / denominator * 100).toFixed(1) : '0.0';

                            const handleRowClick = () => {
                                if (onSelect && !selectionDisabledReason) {
                                    onSelect(item);
                                }
                            };

                            const hubUrl = getExternalLink ? getExternalLink(item) : null;

                            return (
                                <div
                                    key={idx}
                                    onClick={handleRowClick}
                                    role={onSelect ? 'button' : undefined}
                                    aria-pressed={onSelect ? isSelected : undefined}
                                    tabIndex={onSelect ? 0 : undefined}
                                    onKeyDown={(event) => {
                                        if (event.target !== event.currentTarget || !onSelect || (event.key !== 'Enter' && event.key !== ' ')) return;
                                        event.preventDefault();
                                        handleRowClick();
                                    }}
                                    aria-disabled={selectionDisabledReason ? 'true' : undefined}
                                    title={selectionDisabledReason}
                                    className={`flex min-h-10 items-center gap-2 px-3 py-1.5 lg:min-h-[clamp(24px,6vh-23px,44px)] lg:py-0 @max-[250px]:gap-1 @max-[250px]:px-1.5 @min-[360px]:px-4 transition-colors focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-primary-500 ${
                                        !onSelect ? '' : selectionDisabledReason ? 'cursor-not-allowed opacity-70' : 'cursor-pointer'
                                    } ${isSelected
                                        ? 'bg-primary-50 dark:bg-primary-900/40'
                                        : `${!onSelect || selectionDisabledReason ? '' : 'hover:bg-gray-50 dark:hover:bg-gray-700/50'}`
                                        }`}
                                >
                                    <span className="w-6 shrink-0 text-xs font-medium tabular-nums text-gray-500 dark:text-gray-400" dir="ltr">
                                        #{idx + 1}
                                    </span>
                                    <div className="flex items-center gap-2 min-w-0 flex-1 overflow-hidden">
                                        {item.countryCode && (
                                            <CountryFlag code={item.countryCode} />
                                        )}
                                        <div className="min-w-0 flex-1">
                                            {renderLabel ? (
                                                renderLabel(item)
                                            ) : (
                                                <span className={`block text-sm truncate font-medium ${isSelected ? 'text-primary-900 dark:text-white' : 'text-gray-900 dark:text-gray-100'}`} title={item.label}>
                                                    {item.label}
                                                </span>
                                            )}
                                        </div>
                                        {hubUrl && !renderLabel && (
                                            <a
                                                href={hubUrl}
                                                target="_blank"
                                                rel="noopener noreferrer"
                                                onClick={(e) => e.stopPropagation()}
                                                className="ml-1 p-1 text-gray-400 hover:text-primary-600 dark:hover:text-primary-400 transition-colors flex-shrink-0"
                                                title={t('components.statCard.viewOnHub')}
                                            >
                                                <ExternalLink size={12} />
                                            </a>
                                        )}
                                    </div>
                                    <div aria-hidden="true" className="hidden h-1.5 w-1/5 @min-[355px]:block overflow-hidden rounded-xs bg-gray-100 dark:bg-gray-700">
                                        <div className="h-full bg-primary-500/80" style={{ width: `${percent}%` }} />
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1 text-right tabular-nums">
                                        <span className={`text-sm font-semibold ${isSelected
                                            ? 'text-primary-800 dark:text-primary-100'
                                            : 'text-gray-900 dark:text-white'
                                            }`}>
                                            {item.count.toLocaleString()}
                                        </span>
                                        <span className="w-10 text-[11px] @min-[290px]:w-12 @min-[290px]:text-xs text-gray-500 dark:text-gray-400">
                                            {percent}%
                                        </span>
                                    </div>
                                </div>
                            );
                        })}
                    </div>
                )}
            </CardContent>
        </Card>
    );
}
