import type { MouseEvent as ReactMouseEvent } from 'react';
import { ChevronDown, ExternalLink } from 'lucide-react';
import type { ResolvedExternalLink } from '../lib/externalLinks';
import { useI18n } from '../lib/i18n';
import { FLOATING_MENU_ITEM_CLASS } from '../lib/floatingMenu';
import { FloatingMenu } from './ui/FloatingMenu';

interface ExternalLinksMenuProps {
    links: ResolvedExternalLink[];
    /** `icon` fits a table's actions column; `button` names the link beside other buttons. */
    variant?: 'icon' | 'button';
    /** Names the record, such as "alert 123", so screen readers can tell rows apart. */
    subject?: string;
}

const ICON_TRIGGER_CLASS = 'relative z-10 inline-flex cursor-pointer items-center rounded-md p-2 text-primary-600 transition-colors hover:bg-primary-50 hover:text-primary-900 dark:text-primary-400 dark:hover:bg-primary-900/20 dark:hover:text-primary-300';
const BUTTON_TRIGGER_CLASS = 'inline-flex items-center gap-2 rounded-md border border-gray-300 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-200 dark:hover:bg-gray-700';

// Rows open their details on click; links must not.
const stopPropagation = (event: ReactMouseEvent) => event.stopPropagation();

/**
 * Opens an alert's or decision's external links in a new tab. A single link is a plain link; more
 * open a menu.
 */
export function ExternalLinksMenu({ links, variant = 'icon', subject }: ExternalLinksMenuProps) {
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

    return (
        <FloatingMenu
            label={menuLabel}
            align={variant === 'icon' ? 'end' : 'start'}
            triggerClassName={variant === 'icon' ? ICON_TRIGGER_CLASS : BUTTON_TRIGGER_CLASS}
            trigger={(
                <>
                    <ExternalLink size={16} aria-hidden="true" />
                    {variant === 'button' && <span>{t('components.externalLinks.openIn')}</span>}
                    <ChevronDown size={variant === 'icon' ? 12 : 16} aria-hidden="true" className={variant === 'icon' ? '-ml-0.5' : undefined} />
                </>
            )}
        >
            {(close) => links.map((link) => (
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
            ))}
        </FloatingMenu>
    );
}
