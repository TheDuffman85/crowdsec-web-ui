import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { GripVertical, RotateCcw, X } from 'lucide-react';
import Sortable from 'sortablejs';
import type { AlertMeta } from '../types';
import { collectMetadataFieldKeys } from '../lib/alertMetadata';
import { loadMetadataFieldOrder, saveMetadataFieldOrder } from '../lib/metadataFieldOrder';
import { useI18n } from '../lib/i18n';
import { Modal } from './ui/Modal';

interface MetadataFieldOrderModalProps {
    isOpen: boolean;
    /** The metadata lists of the alert the dialog was opened from: its context and each event. */
    metaLists: () => Array<AlertMeta[] | undefined>;
    onClose: () => void;
}

export function MetadataFieldOrderModal({ isOpen, metaLists, onClose }: MetadataFieldOrderModalProps) {
    const { t } = useI18n();

    return (
        <Modal isOpen={isOpen} onClose={onClose} title={t('components.metadataFieldOrder.title')} maxWidth="max-w-lg">
            <MetadataFieldOrderModalContent metaLists={metaLists} onClose={onClose} />
        </Modal>
    );
}

/** The current display order: saved fields first, then this alert's other fields as CrowdSec sends them. */
function buildDraftOrder(savedOrder: readonly string[], alertKeys: string[]): string[] {
    const saved = new Set(savedOrder);
    return [...savedOrder, ...alertKeys.filter((key) => !saved.has(key))];
}

function MetadataFieldOrderModalContent({ metaLists, onClose }: Omit<MetadataFieldOrderModalProps, 'isOpen'>) {
    const { t } = useI18n();
    // The field names are collected once, when the dialog opens.
    const [alertKeys] = useState(() => collectMetadataFieldKeys(metaLists()));
    const [alertKeySet] = useState(() => new Set(alertKeys));
    const [draftOrder, setDraftOrder] = useState(() => buildDraftOrder(loadMetadataFieldOrder(), alertKeys));
    const [isReset, setIsReset] = useState(false);
    // The row whose handle keeps the focus after it was moved with the keyboard.
    const focusKeyRef = useRef<string | null>(null);
    const listRef = useRef<HTMLDivElement | null>(null);

    const updateOrder = (update: (current: string[]) => string[]) => {
        setDraftOrder(update);
        setIsReset(false);
    };

    useEffect(() => {
        const list = listRef.current;
        if (!list || draftOrder.length <= 1) {
            return;
        }

        const sortable = new Sortable(list, {
            animation: 150,
            handle: '.drag-handle',
            draggable: '[data-field-key]',
            ghostClass: 'sortable-ghost',
            chosenClass: 'sortable-chosen',
            onEnd: (event) => {
                const { item, from, oldIndex, newIndex } = event;
                if (oldIndex === undefined || newIndex === undefined || oldIndex === newIndex) {
                    return;
                }
                // Put the row back where React left it, and let React move it from the new state.
                from.removeChild(item);
                from.insertBefore(item, from.children[oldIndex] ?? null);
                setDraftOrder((current) => moveItem(current, oldIndex, newIndex));
                setIsReset(false);
            },
        });

        return () => sortable.destroy();
    }, [draftOrder.length]);

    useEffect(() => {
        const key = focusKeyRef.current;
        if (!key) return;
        focusKeyRef.current = null;
        const row = Array.from(listRef.current?.children ?? [])
            .find((child) => child instanceof HTMLElement && child.dataset.fieldKey === key);
        row?.querySelector<HTMLElement>('.drag-handle')?.focus();
    }, [draftOrder]);

    const moveWithKeyboard = (event: ReactKeyboardEvent, key: string, index: number) => {
        const offsets: Record<string, number> = { ArrowUp: -1, ArrowDown: 1 };
        const offset = offsets[event.key];
        if (offset === undefined) return;
        event.preventDefault();
        const targetIndex = index + offset;
        if (targetIndex < 0 || targetIndex >= draftOrder.length) return;
        focusKeyRef.current = key;
        updateOrder((current) => moveItem(current, index, targetIndex));
    };

    const removeField = (key: string) => {
        updateOrder((current) => current.filter((field) => field !== key));
    };

    const resetOrder = () => {
        setDraftOrder(alertKeys);
        setIsReset(true);
    };

    const save = () => {
        saveMetadataFieldOrder(isReset ? [] : draftOrder);
        onClose();
    };

    return (
        <div className="space-y-5">
            <p className="text-sm text-gray-500 dark:text-gray-400">
                {t('components.metadataFieldOrder.description')}
            </p>
            {draftOrder.length === 0 ? (
                <p className="rounded-md border border-dashed border-gray-300 px-3 py-4 text-center text-sm text-gray-500 dark:border-gray-700 dark:text-gray-400">
                    {t('components.metadataFieldOrder.empty')}
                </p>
            ) : (
                <div ref={listRef} className="grid grid-cols-1 gap-1.5">
                    {draftOrder.map((key, index) => {
                        const inAlert = alertKeySet.has(key);
                        return (
                            <div
                                key={key}
                                data-field-key={key}
                                className="flex items-center gap-2 rounded-md border border-gray-200 px-2 py-1.5 text-sm text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-700/50"
                            >
                                <button
                                    type="button"
                                    className={`drag-handle shrink-0 rounded-md p-1 text-gray-400 transition-colors ${
                                        draftOrder.length < 2
                                            ? 'cursor-not-allowed opacity-40'
                                            : 'cursor-grab hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-gray-700 dark:hover:text-gray-200'
                                    }`}
                                    title={t('components.metadataFieldOrder.dragToReorder')}
                                    aria-label={t('components.metadataFieldOrder.dragToReorderField', { field: key })}
                                    onKeyDown={(event) => moveWithKeyboard(event, key, index)}
                                >
                                    <GripVertical size={16} aria-hidden="true" />
                                </button>
                                <span className={`min-w-0 flex-1 break-all font-mono text-xs ${inAlert ? '' : 'text-gray-400 dark:text-gray-500'}`}>
                                    {key}
                                </span>
                                {!inAlert && (
                                    <>
                                        <span className="shrink-0 text-xs text-gray-400 dark:text-gray-500">
                                            {t('components.metadataFieldOrder.notInAlert')}
                                        </span>
                                        <button
                                            type="button"
                                            onClick={() => removeField(key)}
                                            className="shrink-0 rounded-md p-1 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700 dark:hover:bg-gray-700 dark:hover:text-gray-200"
                                            title={t('components.metadataFieldOrder.remove')}
                                            aria-label={t('components.metadataFieldOrder.removeField', { field: key })}
                                        >
                                            <X size={14} aria-hidden="true" />
                                        </button>
                                    </>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
            <div className="flex items-center justify-between gap-3">
                <button
                    type="button"
                    onClick={resetOrder}
                    className="inline-flex min-w-0 items-center justify-center gap-1.5 rounded-md border border-gray-300 px-2 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 sm:gap-2 sm:px-3 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
                >
                    <RotateCcw size={16} className="shrink-0" aria-hidden="true" />
                    <span className="truncate">{t('components.metadataFieldOrder.reset')}</span>
                </button>
                <div className="flex items-center justify-end gap-2">
                    <button
                        type="button"
                        onClick={onClose}
                        className="rounded-md border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-600 dark:text-gray-200 dark:hover:bg-gray-700"
                    >
                        {t('common.cancel')}
                    </button>
                    <button
                        type="button"
                        onClick={save}
                        className="rounded-md bg-primary-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-primary-700"
                    >
                        {t('common.save')}
                    </button>
                </div>
            </div>
        </div>
    );
}

function moveItem<T>(items: T[], fromIndex: number, toIndex: number): T[] {
    if (fromIndex === toIndex) {
        return items;
    }

    const nextItems = [...items];
    const [movedItem] = nextItems.splice(fromIndex, 1);
    nextItems.splice(toIndex, 0, movedItem);
    return nextItems;
}
