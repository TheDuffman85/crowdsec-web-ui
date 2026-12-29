import { scenarioExternalLinkRecord, useResolvedExternalLinks, type ExternalLinkRecord } from "../lib/externalLinks";
import { ExternalLinksMenu } from "./ExternalLinksMenu";
import { Badge } from "./ui/Badge";
import { useI18n } from "../lib/i18n";

interface ScenarioNameProps {
    name?: string | null;
    reason?: string | null;
    /** Shows the external links offered on scenarios. The page loads them. */
    showLink?: boolean;
    /** What the scenario belongs to, for links that use more than its name. */
    linkRecord?: ExternalLinkRecord;
    showReason?: boolean;
    className?: string;
    simulated?: boolean;
    size?: "sm" | "lg";
}

export function ScenarioName({
    name,
    reason,
    showLink = false,
    linkRecord,
    showReason = false,
    className = "",
    simulated = false,
    size = "sm",
}: ScenarioNameProps) {
    const { t } = useI18n();
    const links = useResolvedExternalLinks('scenario', showLink && name
        ? scenarioExternalLinkRecord(name, linkRecord)
        : null);

    if (!name) return null;

    // Split by first slash
    const firstSlashIndex = name.indexOf('/');
    let namespace = "";
    let shortName = name;

    if (firstSlashIndex !== -1) {
        namespace = name.substring(0, firstSlashIndex); // exclude the slash
        shortName = name.substring(firstSlashIndex + 1);
    }

    return (
        <div className={`flex flex-col items-start leading-tight min-w-0 ${className}`}>
            {namespace && (
                <span
                    className={`${size === "lg" ? "text-sm" : "text-xs"} max-w-full truncate text-gray-500 dark:text-gray-400 font-normal leading-none`}
                    title={namespace}
                >
                    {namespace}
                </span>
            )}
            <div className="flex items-center gap-1 min-w-0 w-full">
                <span
                    className={`font-medium truncate text-gray-900 dark:text-gray-100 ${size === "lg" ? "text-lg leading-snug" : "text-sm leading-tight"} min-w-0`}
                    title={shortName}
                >
                    {shortName}
                </span>
                <ExternalLinksMenu links={links} variant="subtle" iconSize={size === "lg" ? 16 : 14} />
            </div>
            {simulated && (
                <Badge variant="warning" className="mt-1">
                    {t('pages.dashboard.simulation')}
                </Badge>
            )}
            {showReason && reason && reason !== name && (
                <span className={`${size === "lg" ? "text-sm" : "text-xs"} text-gray-500 dark:text-gray-400 truncate max-w-full mt-0.5`} title={reason}>
                    {reason}
                </span>
            )}
        </div>
    );
}
