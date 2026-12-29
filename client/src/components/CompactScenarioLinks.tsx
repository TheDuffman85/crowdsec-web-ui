import { useScenarioExternalLinks, type ExternalLinkRecord } from "../lib/externalLinks";
import { ExternalLinksMenu } from "./ExternalLinksMenu";

interface CompactScenarioLinksProps {
    scenarios: readonly string[];
    /** What the scenarios belong to, for links that use more than their names. */
    linkRecord: ExternalLinkRecord;
}

/** The external links of the scenarios named on a line of a CompactRow, behind a single control. */
export function CompactScenarioLinks({ scenarios, linkRecord }: CompactScenarioLinksProps) {
    const links = useScenarioExternalLinks(scenarios, linkRecord);
    return <ExternalLinksMenu links={links} variant="compact" iconSize={14} />;
}
