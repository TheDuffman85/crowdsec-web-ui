import { useEffect, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { cn } from "../lib/utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "./ui/Card";
import { Notice } from "./ui/Notice";
import { Switch } from "./ui/Switch";

interface IntegrationCardProps {
    id: string;
    title: string;
    description: string;
    badge?: ReactNode;
    isConfigured: boolean;
    enabled: boolean;
    disabled: boolean;
    onToggle: (enabled: boolean) => void;
    /** What it means that it is turned off. */
    offNotice: string;
    /** What to enter before it can be turned on. */
    setUpNotice: string;
    children: ReactNode;
}

/**
 * An integration in Settings with the switch that turns all of it on or off. Its settings are collapsed
 * until the header is clicked or the address names the integration, such as `#cti`. Until it is set up
 * there is nothing to turn on, which a notice says like the one for turned off.
 */
export function IntegrationCard({
    id, title, description, badge, isConfigured, enabled, disabled, onToggle, offNotice, setUpNotice, children,
}: IntegrationCardProps) {
    const isOn = isConfigured && enabled;
    const [isOpen, setIsOpen] = useState(() => window.location.hash === `#${id}`);
    useEffect(() => {
        const openIfNamed = () => { if (window.location.hash === `#${id}`) setIsOpen(true); };
        window.addEventListener('hashchange', openIfNamed);
        return () => window.removeEventListener('hashchange', openIfNamed);
    }, [id]);

    return (
        <Card>
            <CardHeader className={cn("relative transition-colors hover:bg-gray-50 dark:hover:bg-gray-700/40", !isOpen && "border-b-0")}>
                <div className="flex items-center justify-between gap-4">
                    <CardTitle className="min-w-0 flex-wrap gap-3">
                        {/* Its ::after covers the header, so that all of it can be clicked. */}
                        <button
                            type="button"
                            aria-expanded={isOpen}
                            aria-controls={`${id}-settings`}
                            onClick={() => setIsOpen(!isOpen)}
                            className="flex cursor-pointer items-center gap-2 text-left after:absolute after:inset-0"
                        >
                            <ChevronRight size={16} aria-hidden className={cn("shrink-0 text-gray-400 transition-transform duration-150", isOpen && "rotate-90")} />
                            <span id={`${id}-enabled-label`}>{title}</span>
                        </button>
                        {badge}
                    </CardTitle>
                    <div className="relative z-10 flex">
                        <Switch
                            id={`${id}-enabled`}
                            ariaLabelledBy={`${id}-enabled-label`}
                            checked={isOn}
                            disabled={disabled || !isConfigured}
                            onCheckedChange={onToggle}
                        />
                    </div>
                </div>
                <CardDescription className="pl-6">{description}</CardDescription>
            </CardHeader>
            {/* Only hidden, so that nothing being edited is lost. */}
            <div id={`${id}-settings`} hidden={!isOpen}>
                <CardContent className="space-y-8">
                    {!isOn && <Notice variant="info">{isConfigured ? offNotice : setUpNotice}</Notice>}
                    {children}
                </CardContent>
            </div>
        </Card>
    );
}
