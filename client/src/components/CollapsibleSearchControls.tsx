import {
    useId,
    useLayoutEffect,
    useState,
    type ReactNode,
    type RefObject,
} from 'react';
import { Info, Search, X } from 'lucide-react';
import { useI18n } from '../lib/i18n';

interface CollapsibleSearchControlsProps {
    inputRef: RefObject<HTMLInputElement | null>;
    onHelp: () => void;
    query: string;
    onClear: () => void;
    footer?: ReactNode;
    children: ReactNode;
}

export function CollapsibleSearchControls({
    inputRef,
    onHelp,
    query,
    onClear,
    footer,
    children,
}: CollapsibleSearchControlsProps) {
    const { t } = useI18n();
    const [searchExpanded, setExpanded] = useState(false);
    const inputContainerId = useId();
    const hasQuery = Boolean(query.trim());
    const clearLabel = t('components.quickFilters.clearSection', { field: t('common.search') });

    useLayoutEffect(() => {
        if (searchExpanded) inputRef.current?.focus();
    }, [searchExpanded, inputRef]);

    const toggleLabel = t(searchExpanded ? 'components.search.collapse' : 'components.search.expand');
    const controlSize = 'min-h-11 min-w-11';
    // On phones, join the wrapping toolbar so the field and footer can each take a full row.
    const rootClassName = searchExpanded
        ? 'contents sm:flex sm:min-w-0 sm:flex-1 sm:flex-col sm:gap-y-2'
        : 'contents sm:flex sm:min-w-0 sm:shrink-0 sm:items-stretch';
    const toggleShapeClassName = searchExpanded ? 'rounded-md sm:ml-2' : 'rounded-md';

    return (
        <div className={rootClassName}>
            <div className="contents sm:flex sm:min-w-0 sm:items-stretch">
                {searchExpanded && (
                    <div className="order-last flex min-w-0 basis-full items-start sm:order-none sm:flex-1">
                        <div id={inputContainerId} className="min-w-0 flex-1">
                            {children}
                        </div>
                        {hasQuery && (
                            <button
                                type="button"
                                onClick={() => {
                                    onClear();
                                    inputRef.current?.focus();
                                }}
                                className="inline-flex min-h-11 w-9 shrink-0 items-center justify-center border-y border-gray-300 bg-white text-gray-500 hover:text-gray-900 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-400 dark:hover:text-white"
                                aria-label={clearLabel}
                                title={clearLabel}
                            >
                                <X size={16} aria-hidden="true" />
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={onHelp}
                            className={`inline-flex shrink-0 items-center justify-center rounded-r-md border border-l-0 border-gray-300 bg-white px-3 text-gray-600 transition-colors hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700 ${controlSize}`}
                            aria-label={t('components.searchSyntax.help')}
                            title={t('components.searchSyntax.help')}
                        >
                            <Info size={18} aria-hidden="true" />
                        </button>
                    </div>
                )}
                <button
                    type="button"
                    onClick={() => setExpanded(!searchExpanded)}
                    className={`inline-flex shrink-0 items-center justify-center border px-3 transition-colors ${controlSize} ${toggleShapeClassName} ${hasQuery
                        ? 'border-primary-300 bg-primary-50 text-primary-700 hover:bg-primary-100 dark:border-primary-700 dark:bg-primary-900/30 dark:text-primary-300 dark:hover:bg-primary-900/40'
                        : 'border-gray-300 bg-white text-gray-600 hover:bg-gray-50 dark:border-gray-700 dark:bg-gray-800 dark:text-gray-300 dark:hover:bg-gray-700'}`}
                    aria-label={toggleLabel}
                    aria-description={hasQuery ? query : undefined}
                    title={!searchExpanded && hasQuery ? query : toggleLabel}
                    aria-expanded={searchExpanded}
                    aria-controls={inputContainerId}
                >
                    <Search size={18} aria-hidden="true" />
                </button>
            </div>
            {searchExpanded && footer && (
                <div
                    className="order-last w-full min-w-0 sm:order-none sm:w-auto"
                    data-search-controls-footer="true"
                >
                    {footer}
                </div>
            )}
        </div>
    );
}
