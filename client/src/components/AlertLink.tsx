import { ExternalLink, Shield } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useI18n } from '../lib/i18n';

/** Button-styled link from a decision to the alert that caused it. */
export function AlertLink({ to, alertId }: { to: string; alertId: string | number }) {
  const { t } = useI18n();
  const label = t('pages.decisions.viewAlert', { id: alertId });
  return (
    <Link
      to={to}
      onClick={(event) => event.stopPropagation()}
      className="inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-primary-50 dark:bg-primary-900/20 text-primary-700 dark:text-primary-300 hover:bg-primary-100 dark:hover:bg-primary-900/30 transition-colors border border-primary-200 dark:border-primary-800 whitespace-nowrap"
      title={label}
      aria-label={label}
    >
      <Shield size={14} className="fill-current" aria-hidden="true" />
      <span className="text-xs font-semibold">{t('tableColumns.alert')}</span>
      <ExternalLink size={12} className="ml-0.5" aria-hidden="true" />
    </Link>
  );
}
