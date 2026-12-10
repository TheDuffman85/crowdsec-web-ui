import { useMemo } from 'react';
import type { AlertEvent } from '../types';
import { getDisplayMetadata, orderDisplayMetadata, type DisplayMetadataEntry } from '../lib/alertMetadata';
import type { MetadataFieldRanks } from '../lib/metadataFieldOrder';
import { useDateTime } from '../lib/dateTime';
import { useI18n } from '../lib/i18n';
import { ContextSummary } from './ContextSummary';
import { Collapsible } from './ui/Collapsible';

interface EventCardProps {
    event: AlertEvent;
    index: number;
    /** Saved field positions, read once by the page rather than by every card. */
    fieldRanks?: MetadataFieldRanks | null;
}

export function EventCard({ event, index, fieldRanks = null }: EventCardProps) {
    return (
        <Collapsible
            trigger={
                <span className="text-xs font-semibold text-gray-500 dark:text-gray-400">
                    #{index + 1}
                </span>
            }
            defaultOpen={false}
            mountOnOpen
            className="rounded border border-gray-100 bg-gray-50 text-sm dark:border-gray-800 dark:bg-gray-900/30"
            triggerClassName="p-3"
        >
            <div className="px-3 pb-3">
                <EventMetadata event={event} fieldRanks={fieldRanks} />
            </div>
        </Collapsible>
    );
}

/** Built only once the card is opened, so collapsed cards cost no formatting or sorting. */
function EventMetadata({ event, fieldRanks }: { event: AlertEvent; fieldRanks: MetadataFieldRanks | null }) {
    const { t } = useI18n();
    const { formatDateTime } = useDateTime();
    const timestamp = event.timestamp ? formatDateTime(event.timestamp) : '-';
    const orderedMetadata = useMemo(
        () => orderDisplayMetadata(getDisplayMetadata(event.meta), fieldRanks),
        [event.meta, fieldRanks],
    );
    const metadata: DisplayMetadataEntry[] = [
        {
            key: t('components.eventCard.timestamp'),
            value: timestamp,
            formattedValue: timestamp,
        },
        ...orderedMetadata,
    ];

    return <ContextSummary entries={metadata} />;
}
