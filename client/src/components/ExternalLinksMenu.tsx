import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';
import { ChevronDown, ExternalLink } from 'lucide-react';
import type { ResolvedExternalLink } from '../lib/externalLinks';
import { useI18n } from '../lib/i18n';
import { FLOATING_MENU_ITEM_CLASS } from '../lib/floatingMenu';
import { cn } from '../lib/utils';
import { FloatingMenu } from './ui/FloatingMenu';

interface ExternalLinksMenuProps {
    links: ResolvedExternalLink[];
    /**
     * `icon` fits a table's actions column; `button` names the link beside other buttons; `subtle`
     * is a small icon beside a value; `compact` is one on the lines of a CompactRow, big enough to tap.
     */
    variant?: 'icon' | 'button' | 'subtle' | 'compact';
    /** Size of the link icon. */
    iconSize?: number;
    /** Names the record, such as "alert 123", so screen readers can tell rows apart. */
    subject?: string;
}

const TRIGGER_CLASSES = {
    icon: 'relative z-10 inline-flex cursor-pointer items-center rounded-md p-2 text-primary-600 transition-colors hover:bg-primary-50 hover:text-primary-900 dark:text-primary-400 dark:hover:bg-primary-900/20 dark:hover:text-primary-300',
    button: 'inline-flex items-center gap-2 rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700',
    subtle: 'inline-flex shrink-0 cursor-pointer items-center text-gray-400 transition-colors hover:text-primary-600 dark:hover:text-primary-400',
    // Positioned, so it stays above the button that covers the row.
    compact: 'relative -my-0.5 inline-flex h-6 min-w-6 shrink-0 cursor-pointer items-center justify-center rounded text-gray-400 transition-colors hover:text-primary-600 dark:hover:text-primary-400',
};

// Rows open their details on click; links must not.
const stopPropagation = (event: ReactMouseEvent) => event.stopPropagation();

const linkTitle = (link: ResolvedExternalLink) => (link.description ? `${link.name}: ${link.description}` : link.name);

function renderMenuItems(links: ResolvedExternalLink[], close: () => void) {
    return links.map((link) => (
        <a
            key={link.id}
            role="menuitem"
            href={link.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={close}
            className={FLOATING_MENU_ITEM_CLASS}
        >
            <ExternalLink size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-gray-400" />
            <span className="min-w-0">
                <span className="block font-medium break-words whitespace-normal">{link.name}</span>
                {link.description && (
                    <span className="block text-xs text-gray-500 dark:text-gray-400 whitespace-normal">{link.description}</span>
                )}
            </span>
        </a>
    ));
}

/**
 * Opens a record's external links in a new tab. A single link is a plain link; more open a menu.
 */
export function ExternalLinksMenu({ links, variant = 'icon', iconSize = 16, subject }: ExternalLinksMenuProps) {
    const { t } = useI18n();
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
                title={linkTitle(link)}
                aria-label={label}
                className={TRIGGER_CLASSES[variant]}
            >
                <ExternalLink size={iconSize} aria-hidden="true" />
                {variant === 'button' && <span>{link.name}</span>}
            </a>
        );
    }

    const menuLabel = subject
        ? t('components.externalLinks.menuForSubject', { subject })
        : t('components.externalLinks.menu');

    return (
        <FloatingMenu
            label={menuLabel}
            align={variant === 'icon' ? 'end' : 'start'}
            triggerClassName={TRIGGER_CLASSES[variant]}
            trigger={(
                <>
                    <ExternalLink size={iconSize} aria-hidden="true" />
                    {variant === 'button' && <span>{t('components.externalLinks.openIn')}</span>}
                    <ChevronDown size={variant === 'button' ? 16 : 12} aria-hidden="true" className={variant === 'icon' ? '-ml-0.5' : undefined} />
                </>
            )}
        >
            {(close) => renderMenuItems(links, close)}
        </FloatingMenu>
    );
}

interface ExternalLinkValueProps {
    links: ResolvedExternalLink[];
    /** The value as plain text, which names it for screen readers when it opens a menu. */
    label: string;
    iconSize?: number;
    /** Breaks a long value onto more lines instead of cutting it off. */
    wrap?: boolean;
    /** Styles the value whether or not it has links. */
    className?: string;
    children: ReactNode;
}

/**
 * A value, such as a source address, that is itself the link to its external tools: plain without
 * links, a link with one, and a button opening a menu with more.
 */
export function ExternalLinkValue({ links, label, iconSize = 14, wrap = false, className, children }: ExternalLinkValueProps) {
    const { t } = useI18n();
    const overflowClass = wrap ? 'min-w-0 wrap-anywhere' : 'truncate';
    if (links.length === 0) return <span className={cn('block min-w-0 max-w-full', overflowClass, className)} title={label}>{children}</span>;

    const triggerClass = cn(
        'flex min-w-0 max-w-full cursor-pointer items-center gap-1 overflow-hidden text-start transition-colors hover:text-primary-600 dark:hover:text-primary-400',
        className,
    );
    const content = (
        <>
            <span className={overflowClass}>{children}</span>
            <ExternalLink size={iconSize} aria-hidden="true" className="shrink-0" />
        </>
    );
    if (links.length === 1) {
        const [link] = links;
        return (
            <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={stopPropagation}
                title={`${label} · ${t('components.externalLinks.open', { name: linkTitle(link) })}`}
                className={triggerClass}
            >
                {content}
            </a>
        );
    }
    return (
        <FloatingMenu
            label={t('components.externalLinks.menuForSubject', { subject: label })}
            align="start"
            triggerClassName={triggerClass}
            trigger={content}
        >
            {(close) => renderMenuItems(links, close)}
        </FloatingMenu>
    );
}
