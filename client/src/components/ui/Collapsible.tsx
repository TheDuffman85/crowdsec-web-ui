import type { ReactNode } from 'react';
import { useState } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../../lib/utils";

interface CollapsibleProps {
    trigger: ReactNode;
    children: ReactNode;
    defaultOpen?: boolean;
    className?: string;
    triggerClassName?: string;
    /** Builds the content only once it is first opened, and keeps it afterwards for the closing animation. */
    mountOnOpen?: boolean;
}

export function Collapsible({
    trigger,
    children,
    defaultOpen = false,
    className,
    triggerClassName,
    mountOnOpen = false,
}: CollapsibleProps) {
    const [isOpen, setIsOpen] = useState(defaultOpen);
    const [hasOpened, setHasOpened] = useState(defaultOpen);

    return (
        <div className={cn("", className)}>
            <button
                type="button"
                onClick={() => {
                    setIsOpen(!isOpen);
                    setHasOpened(true);
                }}
                aria-expanded={isOpen}
                className={cn(
                    "flex w-full items-center gap-1 text-left cursor-pointer",
                    triggerClassName,
                )}
            >
                <ChevronRight
                    size={16}
                    className={cn(
                        "shrink-0 text-gray-400 transition-transform duration-150",
                        isOpen && "rotate-90"
                    )}
                />
                <div className="flex-1 min-w-0">{trigger}</div>
            </button>
            <div
                className={cn(
                    "grid transition-[grid-template-rows] duration-150 ease-out",
                    isOpen ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
                )}
            >
                <div className="overflow-hidden">
                    {(!mountOnOpen || hasOpened) && children}
                </div>
            </div>
        </div>
    );
}
