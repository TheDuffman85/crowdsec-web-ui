import { useState } from 'react';
import { Download } from 'lucide-react';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/Card';
import { sessionFetch } from '../lib/sessionFetch';
import { apiUrl } from '../lib/basePath';
import { useI18n } from '../lib/i18n';

interface ExportSettingsProps {
  /** The configured lookback, such as `168h`: the cache holds no older history. */
  lookbackPeriod: string;
  showToast: (message: string, type?: 'success' | 'danger' | 'info') => void;
}

type ExportType = 'alerts' | 'decisions';

const checkboxClass = 'mt-0.5 h-4 w-4 rounded border-gray-300 text-primary-600 focus:ring-primary-500';

/** Downloads the cached alerts and decisions as one JSON file. */
export function ExportSettings({ lookbackPeriod, showToast }: ExportSettingsProps) {
  const { t } = useI18n();
  const [selected, setSelected] = useState<Record<ExportType, boolean>>({ alerts: true, decisions: true });
  const [starting, setStarting] = useState(false);
  const options: Array<{ type: ExportType; label: string; help: string }> = [
    { type: 'alerts', label: t('pages.settings.exportAlerts'), help: t('pages.settings.exportAlertsHelp') },
    { type: 'decisions', label: t('pages.settings.exportDecisions'), help: t('pages.settings.exportDecisionsHelp') },
  ];
  const nothingSelected = !selected.alerts && !selected.decisions;

  const startExport = async () => {
    const url = apiUrl(`/api/export?alerts=${selected.alerts}&decisions=${selected.decisions}`);
    setStarting(true);
    try {
      // The file is streamed by the browser's own download, which cannot show an error.
      // HEAD checks the session and permissions first without building the export.
      const response = await sessionFetch(url, { method: 'HEAD' });
      if (!response.ok) throw new Error(t('pages.settings.exportError'));
      const link = document.createElement('a');
      link.href = url;
      link.download = '';
      document.body.appendChild(link);
      link.click();
      link.remove();
      showToast(t('pages.settings.exportStarted'), 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('pages.settings.exportError'), 'danger');
    } finally {
      setStarting(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('pages.settings.export')}</CardTitle>
        <CardDescription>{t('pages.settings.exportDescription')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <fieldset className="space-y-4">
          <legend className="sr-only">{t('pages.settings.exportContents')}</legend>
          {options.map((option) => {
            const id = `settings-export-${option.type}`;
            return (
              <div key={option.type} className="flex items-start gap-3">
                <input
                  id={id}
                  type="checkbox"
                  checked={selected[option.type]}
                  onChange={(event) => setSelected((current) => ({ ...current, [option.type]: event.target.checked }))}
                  disabled={starting}
                  aria-describedby={`${id}-help`}
                  className={checkboxClass}
                />
                <div className="min-w-0">
                  <label htmlFor={id} className="cursor-pointer text-sm font-medium text-gray-900 dark:text-gray-100">{option.label}</label>
                  <p id={`${id}-help`} className="text-sm text-gray-500 dark:text-gray-400">{option.help}</p>
                </div>
              </div>
            );
          })}
        </fieldset>

        <p className="text-sm text-gray-500 dark:text-gray-400">{t('pages.settings.exportScope', { lookback: lookbackPeriod })}</p>

        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => void startExport()}
            disabled={starting || nothingSelected}
            className="inline-flex h-10 items-center justify-center gap-2 rounded-lg bg-primary-600 px-4 text-sm font-medium text-white hover:bg-primary-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            <Download className="h-4 w-4" aria-hidden="true" />
            {starting ? t('pages.settings.exportPreparing') : t('pages.settings.exportDownload')}
          </button>
          {nothingSelected && (
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('pages.settings.exportSelectionRequired')}</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
