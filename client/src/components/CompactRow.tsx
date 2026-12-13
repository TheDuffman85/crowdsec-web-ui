import type { ReactNode } from 'react';

export interface CompactRowDetail {
    id: string;
    /** Shown before the value when the value does not explain itself. */
    label?: string;
    /** Names the value for screen readers when it has no visible label. */
    srLabel?: string;
    content: ReactNode;
}

interface CompactRowProps {
    lead?: ReactNode;
    leadEnd?: ReactNode;
    sub?: ReactNode;
    subEnd?: ReactNode;
    details?: CompactRowDetail[];
    /** Sits on its own line at the start of the footer, such as a toggle that expands the row. */
    footerStart?: ReactNode;
    /** Links shown at the end of the footer, so they line up across rows whatever the details hold. */
    actions?: ReactNode;
    /** Opens the row. Covers the row with a button, so the row can be opened from the keyboard. */
    onOpen?: () => void;
    openLabel?: string;
}

/**
 * Shows one row of a result table in a single cell on phones. The page fills the slots from the
 * columns the user selected, so hidden columns stay hidden.
 */
export function CompactRow({ lead, leadEnd, sub, subEnd, details = [], footerStart, actions, onOpen, openLabel }: CompactRowProps) {
    const hasSub = sub !== undefined && sub !== null;
    const hasSubEnd = subEnd !== undefined && subEnd !== null;
    const hasFooterStart = footerStart !== undefined && footerStart !== null;
    const hasActions = actions !== undefined && actions !== null;
    return (
        <div className="relative grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 text-xs">
            {onOpen && (
                <button
                    type="button"
                    aria-label={openLabel}
                    className="absolute -inset-1 rounded"
                    onClick={(event) => {
                        event.stopPropagation();
                        onOpen();
                    }}
                />
            )}
            {lead !== undefined && lead !== null && <div className="col-start-1 flex min-w-0 items-center gap-1.5">{lead}</div>}
            {leadEnd !== undefined && leadEnd !== null && (
                <div className={`col-start-2 justify-self-end text-right ${hasSub && !hasSubEnd ? 'row-span-2' : ''}`}>{leadEnd}</div>
            )}
            {hasSub && <div className="col-start-1 flex min-w-0 items-center gap-1.5">{sub}</div>}
            {hasSubEnd && <div className="col-start-2 justify-self-end text-right">{subEnd}</div>}
            {details.length > 0 && (
                <div className="col-span-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-gray-600 dark:text-gray-300">
                    {details.map((detail) => (
                        <span key={detail.id} className="flex min-w-0 max-w-full items-center gap-1">
                            {detail.label ? (
                                <span className="shrink-0 text-gray-400 dark:text-gray-500">{detail.label}</span>
                            ) : detail.srLabel ? (
                                <span className="sr-only">{detail.srLabel}: </span>
                            ) : null}
                            <span className="relative min-w-0 truncate">{detail.content}</span>
                        </span>
                    ))}
                </div>
            )}
            {(hasFooterStart || hasActions) && (
                <div className="col-span-2 mt-1 flex min-w-0 flex-wrap items-center gap-2">
                    {hasFooterStart && <div className="relative min-w-0">{footerStart}</div>}
                    {hasActions && <div className="relative ms-auto flex flex-wrap justify-end gap-2">{actions}</div>}
                </div>
            )}
        </div>
    );
}
