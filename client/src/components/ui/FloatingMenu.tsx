import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useI18n } from '../../lib/i18n';

const MENU_WIDTH = 256;
const VIEWPORT_MARGIN = 8;

interface FloatingMenuProps {
    /** Names both the trigger and the menu. */
    label: string;
    /** ID of an element that tells triggers with the same label apart. */
    describedBy?: string;
    /** Which edge of the trigger the menu lines up with. */
    align?: 'start' | 'end';
    trigger: ReactNode;
    triggerClassName: string;
    /** A titled popover uses dialog semantics and leaves arrow keys to form controls. */
    dialogTitle?: string;
    /** Menu items use role="menuitem" and call close when chosen. */
    children: (close: () => void) => ReactNode;
}

// A surrounding row may open its details on click; the menu must not.
const stopPropagation = (event: ReactMouseEvent) => event.stopPropagation();

/** A button that opens a menu above the page, so a scrolling table, a card or a dialog cannot clip it. */
export function FloatingMenu({ label, describedBy, align = 'end', dialogTitle, trigger, triggerClassName, children }: FloatingMenuProps) {
    const { t } = useI18n();
    const role = dialogTitle ? 'dialog' : 'menu';
    const [open, setOpen] = useState(false);
    const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);

    const close = useCallback((restoreFocus: boolean) => {
        setOpen(false);
        if (restoreFocus) triggerRef.current?.focus();
    }, []);

    const closeFromItem = () => setOpen(false);

    const place = useCallback(() => {
        const trigger = triggerRef.current;
        if (!trigger) return;
        const rect = trigger.getBoundingClientRect();
        const menuHeight = menuRef.current?.offsetHeight ?? 0;
        const preferredLeft = align === 'end' ? rect.right - MENU_WIDTH : rect.left;
        const left = Math.min(Math.max(VIEWPORT_MARGIN, preferredLeft), window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN);
        const below = rect.bottom + 4;
        const fitsBelow = below + menuHeight <= window.innerHeight - VIEWPORT_MARGIN;
        const top = fitsBelow || rect.top - 4 - menuHeight < VIEWPORT_MARGIN ? below : rect.top - 4 - menuHeight;
        setPosition({ top, left: Math.max(VIEWPORT_MARGIN, left) });
    }, [align]);

    useLayoutEffect(() => {
        if (open) place();
    }, [open, place, children]);

    useEffect(() => {
        if (!open) return;
        const selector = role === 'dialog' ? 'button, select, input' : '[role="menuitem"]';
        menuRef.current?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
        const closeOnOutsidePress = (event: PointerEvent) => {
            const target = event.target as Node;
            if (menuRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
            close(false);
        };
        const closeOnEscape = (event: KeyboardEvent) => {
            if (event.key !== 'Escape') return;
            // Keeps a surrounding dialog open: it only closes on an Escape nobody handled.
            event.preventDefault();
            close(true);
        };
        // The menu is fixed to the viewport, so it closes when what it belongs to moves away.
        // A dialog's controls can resize the page and so scroll it: a dialog follows its
        // trigger instead, and only closes once that has left the viewport.
        const handleScroll = (event: Event) => {
            if (menuRef.current?.contains(event.target as Node)) return;
            const rect = triggerRef.current?.getBoundingClientRect();
            if (role === 'dialog' && rect && rect.bottom >= 0 && rect.top <= window.innerHeight) place();
            else close(false);
        };
        const closeOnResize = () => close(false);
        document.addEventListener('pointerdown', closeOnOutsidePress);
        document.addEventListener('keydown', closeOnEscape);
        window.addEventListener('scroll', handleScroll, true);
        window.addEventListener('resize', closeOnResize);
        return () => {
            document.removeEventListener('pointerdown', closeOnOutsidePress);
            document.removeEventListener('keydown', closeOnEscape);
            window.removeEventListener('scroll', handleScroll, true);
            window.removeEventListener('resize', closeOnResize);
        };
    }, [close, open, place, role]);

    const moveFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
        if (items.length === 0) return;
        const index = items.indexOf(document.activeElement as HTMLElement);
        const targets: Record<string, number> = {
            ArrowDown: (index + 1) % items.length,
            ArrowUp: (index - 1 + items.length) % items.length,
            Home: 0,
            End: items.length - 1,
        };
        const target = targets[event.key];
        if (target === undefined) {
            if (event.key === 'Tab') close(false);
            return;
        }
        event.preventDefault();
        items[target]?.focus();
    };

    return (
        <>
            <button
                ref={triggerRef}
                type="button"
                onClick={(event) => {
                    event.stopPropagation();
                    setOpen((current) => !current);
                }}
                onKeyDown={(event) => {
                    if (event.key === 'ArrowDown' && !open) {
                        event.preventDefault();
                        setOpen(true);
                    }
                }}
                aria-haspopup={role}
                aria-expanded={open}
                aria-label={label}
                aria-describedby={describedBy}
                title={label}
                className={triggerClassName}
            >
                {trigger}
            </button>
            {open && createPortal(
                <div
                    ref={menuRef}
                    role={role}
                    aria-label={label}
                    onClick={stopPropagation}
                    onKeyDown={role === 'menu' ? moveFocus : undefined}
                    onBlur={role === 'dialog' ? event => {
                        if (event.relatedTarget && event.relatedTarget !== triggerRef.current && !event.currentTarget.contains(event.relatedTarget)) close(false);
                    } : undefined}
                    style={{ top: position?.top ?? 0, left: position?.left ?? 0, width: MENU_WIDTH, visibility: position ? 'visible' : 'hidden' }}
                    className="fixed z-[10001] max-h-80 overflow-y-auto rounded-lg border border-gray-200 bg-white p-1 text-left shadow-xl dark:border-gray-700 dark:bg-gray-800"
                >
                    {dialogTitle && (
                        <div className="mx-2 flex items-center justify-between border-b border-gray-200 py-1 dark:border-gray-700">
                            <span className="truncate text-sm font-semibold">{dialogTitle}</span>
                            <button type="button" aria-label={t('common.close')} onClick={() => close(true)}
                                className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-gray-500 hover:bg-gray-100 dark:text-gray-400 dark:hover:bg-gray-700">
                                <X size={16} />
                            </button>
                        </div>
                    )}
                    {children(closeFromItem)}
                </div>,
                document.body,
            )}
        </>
    );
}
