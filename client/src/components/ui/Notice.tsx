import type { ReactNode } from "react";
import { Info, TriangleAlert } from "lucide-react";

const NOTICE_STYLES = {
    info: {
        box: "border-blue-200 bg-blue-50 text-blue-900 dark:border-blue-800/60 dark:bg-blue-950/30 dark:text-blue-100",
        icon: Info,
    },
    warning: {
        box: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800/60 dark:bg-amber-950/30 dark:text-amber-100",
        icon: TriangleAlert,
    },
};

export function Notice({ variant, title, children }: { variant: keyof typeof NOTICE_STYLES; title?: string; children: ReactNode }) {
    const { box, icon: Icon } = NOTICE_STYLES[variant];
    return (
        <div className={`flex items-start gap-2 rounded-lg border p-3 text-sm ${box}`}>
            <Icon className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0">
                {title && <p className="font-medium">{title}</p>}
                <div className="opacity-90">{children}</div>
            </div>
        </div>
    );
}
