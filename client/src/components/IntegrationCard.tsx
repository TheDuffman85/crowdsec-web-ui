import type { ReactNode } from "react";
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
 * An integration in Settings with the switch that turns all of it on or off. Its settings are always
 * shown. Until it is set up there is nothing to turn on, which a notice says like the one for turned off.
 */
export function IntegrationCard({
    id, title, description, badge, isConfigured, enabled, disabled, onToggle, offNotice, setUpNotice, children,
}: IntegrationCardProps) {
    const isOn = isConfigured && enabled;

    return (
        <Card>
            <CardHeader>
                <div className="flex items-center justify-between gap-4">
                    <CardTitle className="min-w-0 flex-wrap gap-3">
                        <span id={`${id}-enabled-label`}>{title}</span>
                        {badge}
                    </CardTitle>
                    <Switch
                        id={`${id}-enabled`}
                        ariaLabelledBy={`${id}-enabled-label`}
                        checked={isOn}
                        disabled={disabled || !isConfigured}
                        onCheckedChange={onToggle}
                    />
                </div>
                <CardDescription>{description}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-8">
                {!isOn && <Notice variant="info">{isConfigured ? offNotice : setUpNotice}</Notice>}
                {children}
            </CardContent>
        </Card>
    );
}
