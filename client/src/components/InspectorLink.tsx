import { ScanSearch } from 'lucide-react';
import { Link } from 'react-router-dom';
import { isInspectorIp } from '../../../shared/search';
import { isUnspecifiedAddress } from '../../../shared/source';
import { useRefresh } from '../contexts/useRefresh';
import { useI18n } from '../lib/i18n';

export function InspectorLink({ value, instance }: { value?: string; instance: string | null }) {
  const { t } = useI18n();
  const { ipInspectorEnabled } = useRefresh();
  if (!ipInspectorEnabled || !value || !isInspectorIp(value) || isUnspecifiedAddress(value)) return value;

  const params = new URLSearchParams({ ip: value, instance: instance || 'all' });
  const label = t('pages.ipInspector.inspect', { ip: value });
  // Keep the address itself part of the row's click target for opening alert details.
  return (
    <>
      <Link
        to={`/ip-inspector?${params}`}
        title={label}
        aria-label={label}
        className="relative me-1 inline-flex size-6 items-center justify-center rounded align-middle text-primary-600 hover:bg-primary-50 dark:text-primary-400 dark:hover:bg-primary-900/40"
        onClick={(event) => event.stopPropagation()}
      >
        <ScanSearch className="size-4" aria-hidden />
      </Link>
      {value}
    </>
  );
}
