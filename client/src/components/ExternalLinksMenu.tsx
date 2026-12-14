import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { ChevronDown, ExternalLink } from 'lucide-react';
import type { ResolvedExternalLink } from '../lib/externalLinks';
import { useI18n } from '../lib/i18n';

const MENU_WIDTH = 256;
const VIEWPORT_MARGIN = 8;

interface ExternalLinksMenuProps {
    links: ResolvedExternalLink[];
    /** `icon` fits a table's actions column; `button` names the link beside other buttons. */
    variant?: 'icon' | 'button';
    /** Names the record, such as "alert 123", so screen readers can tell rows apart. */
    subject?: string;
}

const ICON_TRIGGER_CLASS = 'relative z-10 inline-flex cursor-pointer items-center rounded-md p-2 text-primary-600 transition-colors hover:bg-primary-50 hover:text-primary-900 dark:text-primary-400 dark:hover:bg-primary-900/20 dark:hover:text-primary-300';
const BUTTON_TRIGGER_CLASS = 'inline-flex items-center gap-2 rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700';

// Rows open their details on click; links and the menu must not.
const stopPropagation = (event: ReactMouseEvent) => event.stopPropagation();

/**
 * Opens an alert's or decision's external links in a new tab. A single link is a plain link; more
 * open a menu. The menu is rendered above the page, so a scrolling table or a dialog cannot clip it.
 */
export function ExternalLinksMenu({ links, variant = 'icon', subject }: ExternalLinksMenuProps) {
    const { t } = useI18n();
    const [open, setOpen] = useState(false);
    const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const menuRef = useRef<HTMLDivElement>(null);

    const close = useCallback((restoreFocus: boolean) => {
        setOpen(false);
        if (restoreFocus) triggerRef.current?.focus();
    }, []);

    const place = useCallback(() => {
        const trigger = triggerRef.current;
        if (!trigger) return;
        const rect = trigger.getBoundingClientRect();
        const menuHeight = menuRef.current?.offsetHeight ?? 0;
        const preferredLeft = variant === 'icon' ? rect.right - MENU_WIDTH : rect.left;
        const left = Math.min(Math.max(VIEWPORT_MARGIN, preferredLeft), window.innerWidth - MENU_WIDTH - VIEWPORT_MARGIN);
        const below = rect.bottom + 4;
        const fitsBelow = below + menuHeight <= window.innerHeight - VIEWPORT_MARGIN;
        const top = fitsBelow || rect.top - 4 - menuHeight < VIEWPORT_MARGIN ? below : rect.top - 4 - menuHeight;
        setPosition({ top, left: Math.max(VIEWPORT_MARGIN, left) });
    }, [variant]);

    useLayoutEffect(() => {
        if (open) place();
    }, [open, place]);

    useEffect(() => {
        if (!open) return;
        menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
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
        const closeOnScroll = (event: Event) => {
            if (menuRef.current?.contains(event.target as Node)) return;
            close(false);
        };
        const closeOnResize = () => close(false);
        document.addEventListener('pointerdown', closeOnOutsidePress);
        document.addEventListener('keydown', closeOnEscape);
        window.addEventListener('scroll', closeOnScroll, true);
        window.addEventListener('resize', closeOnResize);
        return () => {
            document.removeEventListener('pointerdown', closeOnOutsidePress);
            document.removeEventListener('keydown', closeOnEscape);
            window.removeEventListener('scroll', closeOnScroll, true);
            window.removeEventListener('resize', closeOnResize);
        };
    }, [close, open]);

    if (links.length === 0) return null;

    if (links.length === 1) {
        const [link] = links;
        const label = subject
            ? t('components.externalLinks.openForSubject', { name: link.name, subject })
            : t('components.externalLinks.open', { name: link.name });
        return (
            <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={stopPropagation}
                title={link.description ? `${link.name}: ${link.description}` : link.name}
                aria-label={label}
                className={variant === 'icon' ? ICON_TRIGGER_CLASS : BUTTON_TRIGGER_CLASS}
            >
                <ExternalLink size={16} aria-hidden="true" />
                {variant === 'button' && <span>{link.name}</span>}
            </a>
        );
    }

    const menuLabel = subject
        ? t('components.externalLinks.menuForSubject', { subject })
        : t('components.externalLinks.menu');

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
                aria-haspopup="menu"
                aria-expanded={open}
                aria-label={menuLabel}
                title={menuLabel}
                className={variant === 'icon' ? ICON_TRIGGER_CLASS : BUTTON_TRIGGER_CLASS}
            >
                <ExternalLink size={16} aria-hidden="true" />
                {variant === 'button' && <span>{t('components.externalLinks.openIn')}</span>}
                <ChevronDown size={variant === 'icon' ? 12 : 16} aria-hidden="true" className={variant === 'icon' ? '-ml-0.5' : undefined} />
            </button>
            {open && createPortal(
                <div
                    ref={menuRef}
                    role="menu"
                    aria-label={menuLabel}
                    onClick={stopPropagation}
                    onKeyDown={moveFocus}
                    style={{ top: position?.top ?? 0, left: position?.left ?? 0, width: MENU_WIDTH, visibility: position ? 'visible' : 'hidden' }}
                    className="fixed z-[10001] max-h-80 overflow-y-auto rounded-lg border border-gray-200 bg-white p-1 text-left shadow-xl dark:border-gray-700 dark:bg-gray-800"
                >
                    {links.map((link) => (
                        <a
                            key={link.id}
                            role="menuitem"
                            href={link.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={() => close(false)}
                            className="flex items-start gap-2 rounded-md px-3 py-2 text-sm text-gray-700 hover:bg-gray-100 focus:bg-gray-100 focus:outline-none dark:text-gray-200 dark:hover:bg-gray-700 dark:focus:bg-gray-700"
                        >
                            <ExternalLink size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-gray-400" />
                            <span className="min-w-0">
                                <span className="block font-medium break-words whitespace-normal">{link.name}</span>
                                {link.description && (
                                    <span className="block text-xs text-gray-500 dark:text-gray-400 whitespace-normal">{link.description}</span>
                                )}
                            </span>
                        </a>
                    ))}
                </div>,
                document.body,
            )}
        </>
    );
}
