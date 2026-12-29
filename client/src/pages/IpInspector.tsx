import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Navigate, useSearchParams } from 'react-router-dom';
import { AlertTriangle, Info, ListChecks, ScanSearch, Search } from 'lucide-react';
import { isInspectorIp } from '../../../shared/search';
import type { CtiLookup } from '../../../shared/cti';
import { AlertLink } from '../components/AlertLink';
import { CtiCard } from '../components/CtiCard';
import { CtiHint } from '../components/CtiHint';
import { ExternalLinkValue } from '../components/ExternalLinksMenu';
import { InstanceIcon } from '../components/InstanceIcon';
import { Badge } from '../components/ui/Badge';
import { Card, CardHeader } from '../components/ui/Card';
import { useRefresh } from '../contexts/useRefresh';
import { setAlertInstance } from '../lib/alertLocation';
import { inspectIp, lookupCti } from '../lib/api';
import { useDateTime } from '../lib/dateTime';
import { formatRemainingDuration } from '../lib/decisionExpiration';
import { inspectionExternalLinkRecord, useRefreshExternalLinks, useResolvedExternalLinks } from '../lib/externalLinks';
import { useI18n } from '../lib/i18n';
import { readInstanceScope } from '../lib/instanceScope';
import type { IpInspection } from '../types';

type InstanceResult = IpInspection['instances'][number];

function AllowlistResult({ check }: { check: InstanceResult['allowlist'] }) {
  const { t } = useI18n();
  const available = check.status === 'available';
  const label = available
    ? (check.allowlisted ? 'pages.alerts.allowlisted' : 'pages.ipInspector.notListed')
    : (check.status === 'unsupported' ? 'pages.allowlists.statusUnsupported' : 'pages.allowlists.statusUnavailable');
  return (
    <div className="min-w-0 text-sm sm:text-end">
      <div className="flex flex-wrap items-center gap-2 sm:justify-end">
        <ListChecks className="size-4" aria-hidden />
        {t('components.sidebar.nav.allowlists')}
        <Badge variant={!available ? 'warning' : check.allowlisted ? 'success' : 'secondary'}>{t(label)}</Badge>
      </div>
      {available && check.allowlisted && check.reason && <p className="mt-1 wrap-anywhere text-xs">{check.reason}</p>}
    </div>
  );
}

function InstanceCard({ result, index, scope, now }: {
  result: InstanceResult; index: number; scope: string; now: number;
}) {
  const { t } = useI18n();
  const { formatDateTime } = useDateTime();
  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-3 bg-gray-50/60 py-4 dark:bg-gray-900/30">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 wrap-anywhere font-semibold text-gray-900 dark:text-white">
            <InstanceIcon icon={result.instance_icon} colorIndex={index} />{result.instance_name}
          </h3>
          {result.synced_through && (
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              {t('pages.statistics.lastUpdate')} · {formatDateTime(result.synced_through)}
            </p>
          )}
        </div>
        <AllowlistResult check={result.allowlist} />
      </CardHeader>
      {result.incomplete && (
        <p className="flex items-start gap-2 bg-amber-50 px-4 py-2 text-sm text-amber-800 sm:px-5 dark:bg-amber-950/30 dark:text-amber-300">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />{t('pages.ipInspector.incomplete')}
        </p>
      )}
      {result.decisions.length === 0 && (
        <p className="px-4 py-5 text-sm text-gray-500 sm:px-5 dark:text-gray-400">{t('pages.ipInspector.empty')}</p>
      )}
      <div className="divide-y divide-gray-200 dark:divide-gray-700">
        {result.decisions.map((decision) => {
          const alertParams = new URLSearchParams({ id: decision.alert_id ?? '' });
          setAlertInstance(alertParams, result.instance_id, scope);
          return (
            <dl key={decision.id} className="grid grid-cols-2 gap-4 wrap-anywhere px-4 py-4 text-sm sm:px-5 lg:grid-cols-[1fr_1.6fr_1.8fr_1.3fr_8rem]">
              <div>
                <dt className="mb-1 text-xs text-gray-500 dark:text-gray-400">{t('tableColumns.action')}</dt>
                <dd className="flex flex-wrap gap-1">
                  <Badge variant={decision.simulated ? 'secondary' : 'danger'}>{decision.type || '—'}</Badge>
                  {decision.simulated && <Badge variant="info">{t('pages.dashboard.simulation')}</Badge>}
                </dd>
              </div>
              <div>
                <dt className="mb-1 text-xs text-gray-500 dark:text-gray-400">
                  {t(decision.value.includes('/') ? 'pages.ipInspector.network' : 'pages.ipInspector.exact')}
                </dt>
                <dd className="font-mono" dir="ltr">{decision.value}</dd>
              </div>
              <div className="col-span-2 lg:col-span-1">
                <dt className="mb-1 text-xs text-gray-500 dark:text-gray-400">{t('tableColumns.scenario')} · {t('tableColumns.origin')}</dt>
                <dd>{decision.scenario || '—'}</dd>
                <dd className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{decision.origin || '—'}</dd>
              </div>
              <div>
                <dt className="mb-1 text-xs text-gray-500 dark:text-gray-400">{t('tableColumns.expiration')}</dt>
                <dd className="tabular-nums">{formatRemainingDuration(Date.parse(decision.stop_at) - now)}</dd>
                <dd className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{formatDateTime(decision.stop_at)}</dd>
              </div>
              <div>
                <dt className="mb-1 text-xs text-gray-500 dark:text-gray-400">{t('tableColumns.alert')}</dt>
                <dd>{decision.alert_id ? (
                  <AlertLink to={`/alerts?${alertParams}`} alertId={decision.alert_id} />
                ) : '—'}</dd>
              </div>
            </dl>
          );
        })}
      </div>
    </Card>
  );
}

function Results({ data, scope, cti }: { data: IpInspection; scope: string; cti: CtiLookup | null }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const instances = data.instances.map((instance) => ({
    ...instance,
    decisions: instance.decisions.filter((decision) => Date.parse(decision.stop_at) > now),
  }));
  const decisions = instances.flatMap((instance) => instance.decisions);
  const simulated = decisions.filter((decision) => decision.simulated).length;
  const hasActive = decisions.length > 0;
  const links = useResolvedExternalLinks('ip_inspector', inspectionExternalLinkRecord(data));
  useEffect(() => {
    if (!hasActive) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActive]);

  return (
    <>
      <div className="flex flex-wrap items-center gap-2 pt-2">
        <h2 className="me-auto w-full font-mono text-lg font-semibold sm:w-auto" dir="ltr">
          <ExternalLinkValue links={links} label={data.ip} iconSize={16} wrap>{data.ip}</ExternalLinkValue>
        </h2>
        <Badge variant="secondary">{t('components.worldMap.activeDecisions')} · {decisions.length - simulated}</Badge>
        {simulated > 0 && <Badge variant="info">{t('pages.dashboard.simulation')} · {simulated}</Badge>}
      </div>
      {cti && <CtiCard lookup={cti} />}
      {instances.map((instance, index) => (
        <InstanceCard key={instance.instance_id} result={instance} index={index} scope={scope} now={now} />
      ))}
    </>
  );
}

function Lookup({ ip, scope }: { ip: string; scope: string }) {
  const { t } = useI18n();
  const { refreshSignal } = useRefresh();
  const [result, setResult] = useState<IpInspection | 'error' | null>(null);
  const [cti, setCti] = useState<CtiLookup | null>(null);
  // Only once per address: repeating it on every refresh would use up the quota of the CTI key.
  useEffect(() => {
    const controller = new AbortController();
    lookupCti(ip, controller.signal)
      .catch(() => ({ status: 'failed' }) as const)
      .then((next) => { if (!controller.signal.aborted) setCti(next); });
    return () => controller.abort();
  }, [ip]);
  const runRef = useRef<() => Promise<void>>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    let running = false;
    let repeat = false;
    // A refresh during a lookup queues one more instead of restarting it: a lookup
    // slower than the refresh interval would otherwise never finish.
    runRef.current = async () => {
      repeat = running;
      if (running) return;
      running = true;
      do {
        repeat = false;
        const next = await inspectIp(ip, scope, controller.signal).catch(() => 'error' as const);
        if (controller.signal.aborted) return;
        setResult(next);
      } while (repeat);
      running = false;
    };
    return () => controller.abort();
  }, [ip, scope]);
  useEffect(() => {
    void runRef.current?.();
  }, [ip, scope, refreshSignal]);
  if (result === 'error') return (
    <>
      <p role="alert" className="text-sm text-red-600 dark:text-red-400">{t('pages.ipInspector.failed')}</p>
      {cti && <CtiCard lookup={cti} />}
    </>
  );
  if (!result) return <p role="status" className="text-sm">{t('pages.allowlists.checking')}</p>;
  return <Results data={result} scope={scope} cti={cti} />;
}

export function IpInspector() {
  const { t } = useI18n();
  const { ipInspectorEnabled, lapiConnections } = useRefresh();
  useRefreshExternalLinks();
  const [params, setParams] = useSearchParams();
  const ip = params.get('ip')?.trim() || '';
  // The sidebar adds the saved instance to the URL later; use it now so other instances are not asked first.
  const scope = params.get('instance') || readInstanceScope(Object.keys(lapiConnections ?? {}));
  const [retry, setRetry] = useState(0);
  const [invalid, setInvalid] = useState(false);
  const valid = isInspectorIp(ip);
  const showError = invalid || (!!ip && !valid);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get('ip') || '').trim();
    if (!isInspectorIp(value)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    if (value === ip) setRetry((previous) => previous + 1);
    else setParams({ ip: value, instance: scope });
  }

  if (ipInspectorEnabled === undefined) return <p role="status" className="p-8 text-center text-gray-500">{t('app.loading')}</p>;
  if (!ipInspectorEnabled) return <Navigate to="/" replace />;

  return (
    <div className="space-y-4 text-gray-800 dark:text-gray-200">
      <Card className="p-4 sm:p-6">
        <div className="flex flex-col gap-5 xl:flex-row xl:items-center">
          <div className="flex flex-1 items-start gap-3">
            <span className="rounded-lg bg-primary-50 p-2.5 text-primary-700 dark:bg-primary-900/40 dark:text-primary-300">
              <ScanSearch className="size-6" aria-hidden />
            </span>
            <div>
              <h2 className="font-semibold">{t('pages.ipInspector.heading')}</h2>
              <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">{t('pages.ipInspector.description')}</p>
            </div>
          </div>
          <form onSubmit={submit} className="flex flex-1 flex-wrap gap-2">
            <input key={ip} type="text" name="ip" defaultValue={ip} dir="ltr" spellCheck={false} autoComplete="off"
              aria-label={t('pages.dashboard.ip')} aria-invalid={showError} placeholder="1.2.3.4"
              onChange={() => setInvalid(false)}
              className="min-w-0 flex-1 rounded-lg border border-gray-300 bg-white px-3 py-2 font-mono text-sm focus:border-primary-500 focus:ring-1 focus:ring-primary-500 focus:outline-none dark:border-gray-600 dark:bg-gray-900" />
            <button type="submit" className="inline-flex items-center gap-2 rounded-lg bg-primary-600 px-4 py-2 text-sm font-medium text-white hover:bg-primary-700">
              <Search className="size-4" aria-hidden />{t('common.search')}
            </button>
            {showError && <p role="alert" className="w-full text-sm text-red-600 dark:text-red-400">{t('pages.ipInspector.invalid')}</p>}
          </form>
        </div>
        <p className="mt-4 flex gap-2 border-t border-gray-200 pt-4 text-xs leading-5 text-gray-500 dark:border-gray-700 dark:text-gray-400">
          <Info className="mt-0.5 size-4 shrink-0" aria-hidden />{t('pages.ipInspector.coverage')}
        </p>
      </Card>
      <CtiHint />
      {valid && <Lookup key={`${scope}/${ip}/${retry}`} ip={ip} scope={scope} />}
    </div>
  );
}
