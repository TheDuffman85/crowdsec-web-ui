import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { dismissCtiHint, fetchCtiHint } from '../lib/api';
import { useI18n } from '../lib/i18n';
import { Notice } from './ui/Notice';

/** Tells administrators once that a key adds CrowdSec's reputation data, until a key is set or they dismiss it for good. */
export function CtiHint() {
  const { t } = useI18n();
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetchCtiHint(controller.signal)
      .then((hint) => { if (!controller.signal.aborted) setVisible(hint.visible); })
      .catch(() => { /* Only a hint: without an answer it stays away. */ });
    return () => controller.abort();
  }, []);
  if (!visible) return null;

  const dismiss = () => {
    setVisible(false);
    dismissCtiHint().catch((error) => console.error('Failed to dismiss the CTI hint', error));
  };
  return (
    <Notice variant="info" title="CrowdSec CTI">
      <p>{t('pages.ipInspector.cti.hint')}</p>
      <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
        <Link to="/settings?tab=integrations#cti" className="font-medium underline underline-offset-2">{t('pages.ipInspector.cti.hintLink')}</Link>
        <button type="button" onClick={dismiss} className="cursor-pointer underline-offset-2 hover:underline">{t('pages.ipInspector.cti.hintDismiss')}</button>
      </div>
    </Notice>
  );
}
