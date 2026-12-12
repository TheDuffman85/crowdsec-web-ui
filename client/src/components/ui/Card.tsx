import type { PropsWithChildren, ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import { cn } from '../../lib/utils';

type CardProps = PropsWithChildren<{ className?: string }>;

export function Card({ className, children }: CardProps) {
    return (
        <div className={cn("bg-white dark:bg-gray-800 rounded-xl border border-gray-200 dark:border-gray-700 overflow-hidden", className)}>
            {children}
        </div>
    );
}

export function CardHeader({ className, children }: CardProps) {
    return (
        <div className={cn("px-4 sm:px-5 py-2.5 border-b border-gray-200 dark:border-gray-700", className)}>
            {children}
        </div>
    );
}

/**
 * The title row is as tall as a header control (h-8), so a header has the same
 * height whether or not it holds a button, toggle or switch next to the title.
 */
export function CardTitle({ className, children }: CardProps) {
    return (
        <h3 className={cn("flex min-h-8 items-center gap-2 text-base tracking-tight font-semibold text-gray-900 dark:text-gray-100", className)}>
            {children}
        </h3>
    );
}

export function CardDescription({ className, children }: CardProps) {
    return (
        <p className={cn("mt-1 text-sm text-gray-500 dark:text-gray-400", className)}>
            {children}
        </p>
    );
}

/** Card header with an icon, a title, an optional description and actions aligned with the title. */
export function CardSectionHeader({
    icon: Icon,
    title,
    description,
    actions,
}: {
    icon?: LucideIcon;
    title: ReactNode;
    description?: ReactNode;
    actions?: ReactNode;
}) {
    return (
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
                <CardTitle>
                    {Icon && <Icon className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />}
                    {title}
                </CardTitle>
                {description && <CardDescription>{description}</CardDescription>}
            </div>
            {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </CardHeader>
    );
}

export function CardContent({ className, children }: CardProps) {
    return (
        <div className={cn("p-5", className)}>
            {children}
        </div>
    );
}
