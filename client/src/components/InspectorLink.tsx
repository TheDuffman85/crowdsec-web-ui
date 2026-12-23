import { Link } from 'react-router-dom';
import { isInspectorIp } from '../../../shared/search';
import { isUnspecifiedAddress } from '../../../shared/source';
import { useI18n } from '../lib/i18n';

export function InspectorLink({ value, instance }: { value?: string; instance: string | null }) {
  const { t } = useI18n();
  if (!value || !isInspectorIp(value) || isUnspecifiedAddress(value)) return value;

  const params = new URLSearchParams({ ip: value, instance: instance || 'all' });
  return (
    <Link
      to={`/ip-inspector?${params}`}
      title={t('pages.ipInspector.inspect', { ip: value })}
      className="relative text-primary-700 underline decoration-dotted underline-offset-4 hover:decoration-solid dark:text-primary-300"
      onClick={(event) => event.stopPropagation()}
    >
      {value}
    </Link>
  );
}
