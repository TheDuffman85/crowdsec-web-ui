import type { PropsWithChildren } from 'react';
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Loader2, X } from "lucide-react";

export interface ModalNavigation {
    key: string;
    previousLabel: string;
    nextLabel: string;
    onPrevious?: () => void;
    onNext?: () => void;
    nextBusy?: boolean;
}

interface ModalProps extends PropsWithChildren {
    isOpen: boolean;
    onClose: () => void;
    title?: string | null;
    maxWidth?: string;
    showCloseButton?: boolean;
    navigation?: ModalNavigation;
}

// Open modals in opening order, so Escape only closes the topmost one.
const openModals: object[] = [];

const NAVIGATION_BUTTON_CLASS_NAME = "absolute top-1/2 -translate-y-1/2 flex h-9 w-9 sm:h-10 sm:w-10 items-center justify-center rounded-full bg-white/90 text-gray-600 shadow-lg ring-1 ring-black/5 transition-colors hover:bg-white hover:text-gray-900 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-white/90 disabled:hover:text-gray-600 dark:bg-gray-800/90 dark:text-gray-300 dark:ring-white/10 dark:hover:bg-gray-700 dark:hover:text-white dark:disabled:hover:bg-gray-800/90";

function isTextInput(target: EventTarget | null): boolean {
    return target instanceof Element && target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])') !== null;
}

export function Modal({ isOpen, onClose, title, children, maxWidth = "max-w-md", showCloseButton = true, navigation }: ModalProps) {
    // Pressing inside the dialog and releasing over the backdrop (for example
    // while selecting text in an input) dispatches the click on the backdrop,
    // so the backdrop click only closes when the press also started on it.
    const pressStartedOnBackdrop = useRef<boolean | null>(null);
    const onCloseRef = useRef(onClose);
    const navigationRef = useRef(navigation);
    const contentRef = useRef<HTMLDivElement>(null);
    const navigationKey = navigation?.key;

    useEffect(() => {
        onCloseRef.current = onClose;
        navigationRef.current = navigation;
    });

    useEffect(() => {
        if (!isOpen) return;
        const modal = {};
        openModals.push(modal);

        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.isComposing || event.defaultPrevented) return;
            if (openModals[openModals.length - 1] !== modal) return;
            if (event.key === "Escape") {
                event.preventDefault();
                onCloseRef.current();
                return;
            }
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            const currentNavigation = navigationRef.current;
            if (!currentNavigation || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isTextInput(event.target)) return;
            const towardsStart = (event.key === "ArrowLeft") !== (document.documentElement.dir === "rtl");
            const move = towardsStart
                ? currentNavigation.onPrevious
                : currentNavigation.nextBusy ? undefined : currentNavigation.onNext;
            if (!move) return;
            event.preventDefault();
            move();
        };
        // Listening on window runs after document listeners, so popovers inside
        // the dialog can handle Escape first by calling preventDefault.
        window.addEventListener("keydown", handleKeyDown);
        return () => {
            window.removeEventListener("keydown", handleKeyDown);
            openModals.splice(openModals.indexOf(modal), 1);
        };
    }, [isOpen]);

    useEffect(() => {
        if (contentRef.current) contentRef.current.scrollTop = 0;
    }, [navigationKey]);

    useEffect(() => {
        if (isOpen) {
            document.body.style.overflow = "hidden";
        } else {
            document.body.style.overflow = "unset";
        }
        return () => {
            document.body.style.overflow = "unset";
        };
    }, [isOpen]);

    if (!isOpen) return null;

    return createPortal(
        <div
            className={`fixed inset-0 z-[10000] flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm ${navigation ? 'px-11 sm:px-16' : ''}`}
            onPointerDown={(event) => {
                pressStartedOnBackdrop.current = event.target === event.currentTarget;
            }}
            onClick={() => {
                const pressStartedInsideDialog = pressStartedOnBackdrop.current === false;
                pressStartedOnBackdrop.current = null;
                if (!pressStartedInsideDialog) onClose();
            }}
        >
            <div
                className={`bg-white dark:bg-gray-800 rounded-xl shadow-2xl w-full ${maxWidth} flex flex-col max-h-[90vh] ${navigation ? 'relative' : ''}`}
                onClick={(event) => event.stopPropagation()}
                role="dialog"
                aria-modal="true"
                aria-label={title || 'Dialog'}
            >
                {/* Header */}
                {(title || showCloseButton) && (
                    <div className="flex justify-between items-center px-5 py-4 border-b border-gray-200 dark:border-gray-700 shrink-0">
                        {title && (
                            <h3 className="text-lg font-semibold tracking-tight text-gray-900 dark:text-white">
                                {title}
                            </h3>
                        )}
                        {showCloseButton && (
                            <button
                                onClick={onClose}
                                className="p-2 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-full transition-colors text-gray-500 dark:text-gray-400 ml-auto"
                            >
                                <X size={20} />
                            </button>
                        )}
                    </div>
                )}

                {/* Content */}
                <div ref={contentRef} className="overflow-y-auto p-6 [scrollbar-gutter:stable]">
                    {children}
                </div>

                {navigation && (
                    <>
                        <button
                            type="button"
                            onClick={navigation.onPrevious}
                            disabled={!navigation.onPrevious}
                            aria-label={navigation.previousLabel}
                            title={navigation.previousLabel}
                            className={`${NAVIGATION_BUTTON_CLASS_NAME} end-full me-1 sm:me-3`}
                        >
                            <ChevronLeft size={22} aria-hidden="true" className="rtl:rotate-180" />
                        </button>
                        <button
                            type="button"
                            onClick={navigation.onNext}
                            disabled={!navigation.onNext || navigation.nextBusy}
                            aria-busy={navigation.nextBusy || undefined}
                            aria-label={navigation.nextLabel}
                            title={navigation.nextLabel}
                            className={`${NAVIGATION_BUTTON_CLASS_NAME} start-full ms-1 sm:ms-3`}
                        >
                            {navigation.nextBusy
                                ? <Loader2 size={20} aria-hidden="true" className="motion-safe:animate-spin" />
                                : <ChevronRight size={22} aria-hidden="true" className="rtl:rotate-180" />}
                        </button>
                    </>
                )}
            </div>
        </div>,
        document.body
    );
}
