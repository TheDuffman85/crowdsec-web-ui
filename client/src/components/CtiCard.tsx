import type { ComponentProps, ReactNode } from 'react';
import type { CtiLabel, CtiLookup, CtiReport, CtiReputation } from '../../../shared/cti';
import { useDateTime } from '../lib/dateTime';
import { useI18n } from '../lib/i18n';
import { Badge } from './ui/Badge';
import { Card } from './ui/Card';

type BadgeVariant = ComponentProps<typeof Badge>['variant'];

const REPUTATION_VARIANTS: Record<CtiReputation, BadgeVariant> = {
  malicious: 'danger', suspicious: 'warning', known: 'info', safe: 'success', benign: 'success', unknown: 'secondary',
};
const MESSAGES = {
  not_found: 'pages.ipInspector.cti.notFound',
  not_public: 'pages.ipInspector.cti.notPublic',
  rejected: 'pages.ipInspector.cti.rejected',
  limited: 'pages.ipInspector.cti.limited',
  failed: 'pages.ipInspector.cti.failed',
};

function Field({ label, wide = false, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={wide ? 'col-span-full' : undefined}>
      <dt className="mb-1 text-xs text-gray-500 dark:text-gray-400">{label}</dt>
      <dd className="flex flex-wrap gap-1 wrap-anywhere">{children}</dd>
    </div>
  );
}

function Labels({ label, entries, variant }: { label: string; entries: CtiLabel[]; variant: BadgeVariant }) {
  if (!entries.length) return null;
  return (
    <Field label={label} wide>
      {entries.map((entry, index) => <Badge key={index} variant={variant} title={entry.description || undefined}>{entry.label}</Badge>)}
    </Field>
  );
}

function Report({ report }: { report: CtiReport }) {
  const { t } = useI18n();
  const { formatDateTime } = useDateTime();
  return (
    <dl className="mt-4 grid grid-cols-2 gap-4 text-sm lg:grid-cols-4">
      {report.score !== null && <Field label={t('pages.ipInspector.cti.score')}><span dir="ltr">{report.score} / 5</span></Field>}
      {report.background_noise !== null && <Field label={t('pages.ipInspector.cti.noise')}><span dir="ltr">{report.background_noise} / 10</span></Field>}
      {report.first_seen && <Field label={t('pages.statistics.firstSeen')}>{formatDateTime(report.first_seen)}</Field>}
      {report.last_seen && <Field label={t('pages.statistics.lastSeen')}>{formatDateTime(report.last_seen)}</Field>}
      {report.reverse_dns && <Field label={t('pages.ipInspector.cti.reverseDns')} wide><span dir="ltr">{report.reverse_dns}</span></Field>}
      <Labels label={t('pages.ipInspector.cti.falsePositives')} entries={report.false_positives} variant="success" />
      <Labels label={t('pages.ipInspector.cti.behaviors')} entries={report.behaviors} variant="warning" />
      <Labels label={t('pages.ipInspector.cti.classifications')} entries={report.classifications} variant="secondary" />
      <Labels label="CVE" entries={report.cves.map((cve) => ({ label: cve, description: '' }))} variant="danger" />
    </dl>
  );
}

/** What CrowdSec CTI knows about the inspected address. Without a key there is nothing to show. */
export function CtiCard({ lookup }: { lookup: CtiLookup }) {
  const { t } = useI18n();
  const { formatDateTime } = useDateTime();
  if (lookup.status === 'off') return null;
  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold text-gray-900 dark:text-white">CrowdSec CTI</h3>
        {lookup.status === 'found' && (
          <Badge variant={REPUTATION_VARIANTS[lookup.report.reputation]}>{t(`pages.ipInspector.cti.reputation.${lookup.report.reputation}`)}</Badge>
        )}
        {'fetched_at' in lookup && (
          <span className="ms-auto text-xs text-gray-500 dark:text-gray-400">
            {t('pages.ipInspector.cti.fetched', { time: formatDateTime(lookup.fetched_at) })}
          </span>
        )}
      </div>
      {lookup.status === 'found'
        ? <Report report={lookup.report} />
        : <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">{t(MESSAGES[lookup.status])}</p>}
    </Card>
  );
}
