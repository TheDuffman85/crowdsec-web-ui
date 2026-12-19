import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { AlertCircle, ChevronRight, CircleCheck, Clock3, ExternalLink, EyeOff, Filter, Gavel, Info, ListChecks, ListX, type LucideIcon } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from './ui/Card';
import { FloatingMenu } from './ui/FloatingMenu';
import { ClickableTableRow } from './ui/ClickableTableRow';
import { ResetColumnWidthsButton, ResizableTable } from './ui/ResizableTable';
import { useResizableTable, type ResizableTableColumn } from '../lib/useResizableTable';
import { CountryFlag } from './CountryFlag';
import { RemediationPills } from './RemediationPills';
import { PeriodChangeRow } from './PeriodChange';
import { usePeriodChange } from '../lib/periodChange';
import { sessionFetch } from '../lib/sessionFetch';
import { apiUrl } from '../lib/basePath';
import { useI18n } from '../lib/i18n';
import { getCountryName } from '../lib/utils';
import { dismissalsOf, dismissalsOfType, type FindingDismissals, type FindingIdentity } from '../lib/dismissedFindings';
import { FLOATING_MENU_ITEM_CLASS } from '../lib/floatingMenu';
import { pendingBanValues } from '../lib/pendingBans';
import { STICKY_ACTIONS_CELL_CLASS_NAME, STICKY_ACTIONS_HEADER_CLASS_NAME } from '../lib/tableColumns';
import {
  DISMISS_ALL_SUBJECT, FINDING_SNOOZE_DAYS, SNOOZE_ONLY_FINDING_TYPES, STATISTICS_DETAIL_MAX, STATISTICS_DETAIL_PAGE,
  type DismissedFinding, type StatisticsDetailIP, type StatisticsDetails, type StatisticsRanking,
} from '../../../shared/statistics';

/** What an expanded finding shows. Server-backed kinds load only when opened. */
export type FindingDetail =
  /** `detected` leaves out alerts of scenarios that their instance uses to label manual decisions. */
  | { kind: 'ips'; scenario?: string; network?: string; detected?: boolean; decision: DecisionDraft }
  | { kind: 'returned'; history: boolean; decision: DecisionDraft }
  | { kind: 'machines'; machines: string[] }
  | { kind: 'scanners'; rows: StatisticsRanking[]; decision: DecisionDraft };

/** Prefilled values for the add-decision dialog; `value` is filled in per row. */
export interface DecisionDraft { reason: string; duration: string; rangeDuration?: string }

export interface Finding extends FindingIdentity {
  severity: 'warning' | 'info';
  text: string;
  help?: { text: string; href?: string };
  action?: { label: string; onSelect: () => void };
  detail?: FindingDetail;
}

interface DetailContext {
  /** Current page filters as a query string, without the detail parameters. */
  query: string;
  archiveKey: string;
  canBan: boolean;
  /** Values that received a decision on this page or have an active manual decision. */
  decided: Set<string>;
  /** Looks up active manual decisions for values shown in a detail table. */
  loadDecided: (values: string[]) => void;
  onBan: (value: string, draft: DecisionDraft, range: boolean) => void;
  /** Opens one decision dialog for several values. */
  onBanAll: (values: string[], draft: DecisionDraft, range: boolean) => void;
  onFilter: (values: Record<string, string | null>) => void;
  formatTimestamp: (value: string | null | undefined) => string;
  formatDay: (day: string) => string;
  machineName: (value: string) => string;
}

const LISTED = 5;
const SEVERITY_ORDER = { warning: 0, info: 1 };
const linkClass = 'cursor-pointer font-medium text-primary-600 hover:text-primary-700 hover:underline focus-visible:outline-2 focus-visible:outline-primary-500 dark:text-primary-400 dark:hover:text-primary-300';
const headerCell = 'whitespace-nowrap px-3 py-2 text-xs font-medium uppercase tracking-wider text-gray-500 dark:text-gray-400';
const cell = 'px-3 py-2 align-top';
const rightHeaderCell = `${headerCell} text-right`;
// Fits the ban button and the decision badge that replaces it.
const ACTIONS_COLUMN_WIDTH = 112;
const formatNumber = (value: number) => value.toLocaleString();

/** The add-decision row action of the Alerts table. */
export function DecisionIconButton({ label, onClick, className = '' }: { label: string; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={`cursor-pointer rounded-full p-2 text-primary-600 transition-colors hover:bg-primary-50 hover:text-primary-900 focus-visible:outline-2 focus-visible:outline-primary-500 dark:text-primary-400 dark:hover:bg-primary-900/20 dark:hover:text-primary-300 ${className}`}
    >
      <Gavel size={16} aria-hidden="true" />
    </button>
  );
}

/** Finding toolbar actions share dimensions, icon placement and focus treatment. */
function FindingActionButton({ icon: Icon, primary = false, onClick, children }: { icon: LucideIcon; primary?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-md border px-3 text-sm font-medium transition-colors focus-visible:outline-2 focus-visible:outline-primary-500 ${primary
        ? 'border-transparent bg-primary-600 text-white hover:bg-primary-700'
        : 'border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200 dark:hover:bg-gray-600'}`}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      {children}
    </button>
  );
}

/** Replaces the ban button once a decision was added. Takes the button's place, so it fits the Actions column in every language. */
export function DecisionAddedBadge() {
  const { t } = useI18n();
  const label = t('pages.statistics.decisionAdded');
  return (
    <span title={label} className="-my-2 inline-flex rounded-full p-2 text-green-600 dark:text-green-400">
      <CircleCheck size={16} aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </span>
  );
}

function BanButton({ value, draft, range = false, context }: { value: string; draft: DecisionDraft; range?: boolean; context: DetailContext }) {
  const { t } = useI18n();
  if (context.decided.has(value)) return <DecisionAddedBadge />;
  return <DecisionIconButton label={t(range ? 'pages.statistics.blockRange' : 'pages.statistics.ban')} onClick={() => context.onBan(value, draft, range)} className="-my-2" />;
}

/** Opens one decision dialog for every listed value without a decision; shown above its table. */
export function BanAllButton({ count, range = false, onClick }: { count: number; range?: boolean; onClick: () => void }) {
  const { t } = useI18n();
  return (
    <FindingActionButton icon={Gavel} primary onClick={onClick}>
      {t(range ? 'pages.statistics.blockAllRanges' : 'pages.statistics.banAll', { count })}
    </FindingActionButton>
  );
}

function FindingBanAllButton({ values, draft, range = false, context }: { values: string[]; draft: DecisionDraft; range?: boolean; context: DetailContext }) {
  const pending = pendingBanValues(values, context.decided);
  if (!pending.length) return null;
  return <BanAllButton count={pending.length} range={range} onClick={() => context.onBanAll(pending, draft, range)} />;
}

/** The Actions column, like on the Alerts and Decisions pages. */
function actionsColumn(label: string): ResizableTableColumn {
  return { id: 'actions', label, className: `${headerCell} text-right ${STICKY_ACTIONS_HEADER_CLASS_NAME}`, fixedWidth: ACTIONS_COLUMN_WIDTH };
}

function ActionsCell({ children }: { children: ReactNode }) {
  return <td className={`${cell} whitespace-nowrap text-right ${STICKY_ACTIONS_CELL_CLASS_NAME}`}>{children}</td>;
}

/** Lists are shown in pages; the total counts every match. */
function ShowMore({ shown, total, loading, onMore }: { shown: number; total: number; loading: boolean; onMore: () => void }) {
  const { t } = useI18n();
  if (total <= shown) return null;
  const next = Math.min(STATISTICS_DETAIL_PAGE, total - shown, STATISTICS_DETAIL_MAX - shown);
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
      <span>{t('pages.statistics.shownOf', { shown: formatNumber(shown), total: formatNumber(total) })}</span>
      {next > 0 && (
        <button type="button" className={linkClass} disabled={loading} onClick={onMore}>
          {loading ? t('app.loading') : t('pages.statistics.showMore', { count: formatNumber(next) })}
        </button>
      )}
    </div>
  );
}

/** Column widths are shared by the tables of one kind across findings, by `widthsKey`. */
function Table({ title, actions, bulk, widthsKey, columns, children, footer }: { title?: string; actions?: ReactNode; bulk?: ReactNode; widthsKey: `statistics-${string}`; columns: ResizableTableColumn[]; children: ReactNode; footer?: ReactNode }) {
  const table = useResizableTable(widthsKey, columns);
  const reset = <ResetColumnWidthsButton table={table} />;
  return (
    <div className="space-y-2">
      {(title || actions || bulk || table.columnWidths.hasCustomWidths) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {title ? <p className="text-xs font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400">{title}</p> : <span />}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-2">{reset}{actions}{bulk}</div>
        </div>
      )}
      <div className="overflow-clip rounded-md border border-gray-100 dark:border-gray-700/60">
        <ResizableTable table={table} bodyClassName="divide-y divide-gray-100 dark:divide-gray-700/60">{children}</ResizableTable>
      </div>
      {footer}
    </div>
  );
}

function IPTable({ title, actions, rows, draft, returned = false, context, footer }: { title?: string; actions?: ReactNode; rows: StatisticsDetailIP[]; draft: DecisionDraft; returned?: boolean; context: DetailContext; footer?: ReactNode }) {
  const { t, language } = useI18n();
  const selectedIP = new URLSearchParams(context.query).get('ip');
  return (
    <Table title={title} actions={actions} footer={footer} bulk={context.canBan && <FindingBanAllButton values={rows.map((row) => row.ip)} draft={draft} context={context} />} widthsKey="statistics-finding-ips" columns={[
      { id: 'ip', label: t('pages.dashboard.ip'), className: headerCell },
      { id: 'alerts', label: t('pages.statistics.alerts'), className: rightHeaderCell },
      { id: 'remediations', label: t('pages.statistics.remediations'), className: rightHeaderCell },
      { id: 'machines', label: t('pages.dashboard.machines'), className: rightHeaderCell },
      { id: 'activity', label: t(returned ? 'pages.statistics.firstRemediation' : 'pages.statistics.lastSeen'), className: headerCell },
      ...(context.canBan ? [actionsColumn(t('tableColumns.actions'))] : []),
    ]}>
      {rows.map((row) => {
        const country = row.country && row.country !== 'Unknown' ? getCountryName(row.country, language) ?? row.country : '';
        const asn = row.asn && row.asn !== '0' ? (/^AS/i.test(row.asn) ? row.asn : `AS${row.asn}`) : '';
        return (
          <ClickableTableRow key={row.ip} aria-label={row.ip} selected={selectedIP === row.ip} onSelect={() => context.onFilter({ ip: row.ip })}>
            <td className={`${cell} min-w-56`}>
              <span className="break-all font-medium text-gray-900 dark:text-gray-100">{row.ip}</span>
              <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs text-gray-500 dark:text-gray-400">
                {country && <CountryFlag code={row.country} />}
                <span className="truncate">{[country, asn, row.network].filter(Boolean).join(' · ')}</span>
              </div>
            </td>
            <td className={`${cell} text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100`}>{formatNumber(row.alerts)}</td>
            <td className={`${cell} text-right`}><RemediationPills types={row.remediationTypes} /></td>
            <td className={`${cell} text-right tabular-nums text-gray-700 dark:text-gray-300`}>{formatNumber(row.machines)}</td>
            <td className={`${cell} whitespace-nowrap text-xs text-gray-600 dark:text-gray-300`}>
              {returned ? (row.remediatedBefore ? t('pages.statistics.remediatedBeforeRange') : row.firstRemediation ? context.formatDay(row.firstRemediation) : '—') : context.formatTimestamp(row.lastActivity)}
            </td>
            {context.canBan && <ActionsCell><BanButton value={row.ip} draft={draft} context={context} /></ActionsCell>}
          </ClickableTableRow>
        );
      })}
    </Table>
  );
}

function DetailBody({ detail, context, actions }: { detail: FindingDetail; context: DetailContext; actions?: ReactNode }) {
  const { t } = useI18n();
  const { archiveKey } = context;
  const [result, setResult] = useState<{ data: StatisticsDetails | null; archiveKey: string; url: string } | null>(null);
  const state = result?.archiveKey === archiveKey ? result : null;
  const [size, setSize] = useState(STATISTICS_DETAIL_PAGE);
  const [attempt, setAttempt] = useState(0);
  const periodChange = usePeriodChange();
  const actionBar = actions && <div className="flex justify-end">{actions}</div>;
  const parameters = new URLSearchParams(context.query);
  if (detail.kind === 'ips') {
    parameters.set('kind', 'ips');
    if (detail.scenario) parameters.set('scenario', detail.scenario);
    if (detail.network) parameters.set('network', detail.network);
    if (detail.detected) parameters.set('detected', '1');
  } else if (detail.kind === 'returned') {
    parameters.set('kind', 'returned');
    if (detail.history) parameters.set('history', '1');
  } else if (detail.kind === 'machines') {
    parameters.set('kind', 'machines');
    parameters.set('machines', JSON.stringify(detail.machines));
  }
  if (detail.kind === 'ips' || detail.kind === 'returned') parameters.set('size', String(size));
  const url = detail.kind === 'scanners' ? null : `${apiUrl('/api/statistics/details')}?${parameters}`;
  useEffect(() => {
    if (!url) return;
    const abort = new AbortController();
    void sessionFetch(url, { signal: abort.signal }).then(async (response) => {
      if (!response.ok) throw new Error('details');
      const data = await response.json() as StatisticsDetails;
      if (!abort.signal.aborted) setResult({ data, archiveKey, url });
    }).catch(() => { if (!abort.signal.aborted) setResult({ data: null, archiveKey, url }); });
    return () => abort.abort();
  }, [url, attempt, archiveKey]);
  const shownData = state?.data;
  const { canBan, loadDecided } = context;
  useEffect(() => {
    if (!canBan || !shownData || shownData.kind === 'machines') return;
    loadDecided([...shownData.ips.map((row) => row.ip), ...(shownData.kind === 'ips' ? shownData.ranges.map((range) => range.range) : [])]);
  }, [shownData, canBan, loadDecided]);

  if (detail.kind === 'scanners') {
    return (
      <Table actions={actions} bulk={context.canBan && <FindingBanAllButton values={detail.rows.map((row) => row.value)} draft={detail.decision} context={context} />} widthsKey="statistics-finding-scanners" columns={[
        { id: 'ip', label: t('pages.dashboard.ip'), className: headerCell },
        { id: 'alerts', label: t('pages.statistics.alerts'), className: rightHeaderCell },
        { id: 'targetedMachines', label: t('pages.statistics.targetedMachines'), className: headerCell },
        ...(context.canBan ? [actionsColumn(t('tableColumns.actions'))] : []),
      ]}>
        {detail.rows.map((row) => (
          <ClickableTableRow key={row.value} aria-label={row.label} selected={parameters.get('ip') === row.value} onSelect={() => context.onFilter({ ip: row.value })}>
            <td className={`${cell} break-all font-medium text-gray-900 dark:text-gray-100`}>{row.label}</td>
            <td className={`${cell} text-right font-semibold tabular-nums text-gray-900 dark:text-gray-100`}>{formatNumber(row.alerts)}</td>
            <td className={`${cell} text-xs text-gray-600 dark:text-gray-300`}>
              {t('pages.statistics.machineCount', { count: formatNumber(row.machines) })}: {row.targetedMachines.map((machine) => machine.label).join(', ')}
            </td>
            {context.canBan && <ActionsCell><BanButton value={row.value} draft={detail.decision} context={context} /></ActionsCell>}
          </ClickableTableRow>
        ))}
      </Table>
    );
  }
  if (state && !state.data) {
    return (
      <>{actionBar}<p className="text-sm text-amber-700 dark:text-amber-300">
        {t('pages.statistics.detailsError')}{' '}
        <button type="button" className={linkClass} onClick={() => { setResult(null); setAttempt((value) => value + 1); }}>{t('pages.statistics.retry')}</button>
      </p></>
    );
  }
  if (!state?.data || state.data.kind !== detail.kind) return <>{actionBar}<p role="status" className="text-sm text-gray-500 dark:text-gray-400">{t('app.loading')}</p></>;
  const { data } = state;

  if (data.kind === 'machines') {
    return (
      <>{actionBar}<div className="grid gap-3 lg:grid-cols-2">
        {data.machines.map((machine) => (
          <div key={machine.value} className="rounded-md border border-gray-100 p-3 text-sm dark:border-gray-700/60">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <span className="font-medium text-gray-900 dark:text-gray-100">{context.machineName(machine.value)}</span>
              <span className="text-xs text-gray-500 dark:text-gray-400">{t('pages.statistics.lastAlert')}: {machine.lastActivity ? context.formatTimestamp(machine.lastActivity) : t('pages.statistics.noneRetained')}</span>
            </div>
            {machine.scenarios.length > 0 && (
              <ul className="mt-3 space-y-2">
                {machine.scenarios.map((scenario) => (
                  <li key={scenario.label}
                    title={t('pages.statistics.machineChangeLabel', { machine: scenario.label, previous: formatNumber(scenario.previous), current: formatNumber(scenario.current) })}>
                    <PeriodChangeRow
                      previous={scenario.previous}
                      current={scenario.current}
                      change={periodChange(scenario.previous, scenario.current)}
                      changeClassName={scenario.current > scenario.previous ? 'text-red-600 dark:text-red-400'
                        : scenario.current < scenario.previous ? 'text-amber-600 dark:text-amber-400' : 'text-gray-500 dark:text-gray-400'}
                      label={<span className="truncate text-gray-700 dark:text-gray-300">{scenario.label}</span>}
                    />
                  </li>
                ))}
              </ul>
            )}
            {machine.ips.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1">
                {machine.ips.map((row) => (
                  <button key={row.ip} type="button" onClick={() => context.onFilter({ ip: row.ip })}
                    aria-pressed={parameters.get('ip') === row.ip}
                    className={`inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-0.5 text-xs focus-visible:outline-2 focus-visible:outline-primary-500 ${parameters.get('ip') === row.ip
                      ? 'bg-primary-50 text-primary-800 dark:bg-primary-900/40 dark:text-primary-100'
                      : 'bg-gray-100 text-gray-700 hover:bg-gray-200 dark:bg-gray-700/60 dark:text-gray-200 dark:hover:bg-gray-700'}`}>
                    {row.ip}<span className="tabular-nums text-gray-500 dark:text-gray-400">{formatNumber(row.alerts)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </div></>
    );
  }
  if (detail.kind === 'machines') return null;
  if (!data.ips.length && !(data.kind === 'ips' && data.ranges.length)) return <>{actionBar}<p className="text-sm text-gray-500 dark:text-gray-400">{t('common.noDataAvailable')}</p></>;
  const more = (shown: number, total: number) => (
    <ShowMore shown={shown} total={total} loading={state.url !== url} onMore={() => setSize((value) => Math.min(value + STATISTICS_DETAIL_PAGE, STATISTICS_DETAIL_MAX))} />
  );
  return (
    <div className="space-y-3">
      {data.kind === 'ips' && data.ranges.length > 0 && (
        <>
          <Table title={t('pages.statistics.addressRanges')} actions={actions} footer={more(data.ranges.length, data.rangeTotal)} bulk={context.canBan && <FindingBanAllButton values={data.ranges.map((range) => range.range)} draft={detail.decision} range context={context} />} widthsKey="statistics-finding-ranges" columns={[
            { id: 'range', label: t('pages.statistics.addressRange'), className: headerCell },
            { id: 'uniqueIPs', label: t('pages.statistics.uniqueIPs'), className: rightHeaderCell },
            { id: 'alerts', label: t('pages.statistics.alerts'), className: rightHeaderCell },
            ...(context.canBan ? [actionsColumn(t('tableColumns.actions'))] : []),
          ]}>
            {data.ranges.map((range) => (
              <tr key={range.range}>
                <td className={`${cell} font-mono text-xs text-gray-900 dark:text-gray-100`}>{range.range}</td>
                <td className={`${cell} text-right tabular-nums text-gray-700 dark:text-gray-300`}>{formatNumber(range.ips)}</td>
                <td className={`${cell} text-right tabular-nums text-gray-700 dark:text-gray-300`}>{formatNumber(range.alerts)}</td>
                {context.canBan && <ActionsCell><BanButton value={range.range} draft={detail.decision} range context={context} /></ActionsCell>}
              </tr>
            ))}
          </Table>
        </>
      )}
      {data.ips.length > 0 && <IPTable title={data.kind === 'ips' && data.ranges.length > 0 ? t('pages.statistics.topAddresses') : undefined}
        actions={data.kind === 'ips' && data.ranges.length > 0 ? undefined : actions}
        rows={data.ips} draft={detail.decision} returned={data.kind === 'returned'} context={context} footer={more(data.ips.length, data.total)} />}
    </div>
  );
}

function FindingIcon({ severity }: { severity: Finding['severity'] }) {
  const Icon = severity === 'warning' ? AlertCircle : Info;
  return <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${severity === 'warning' ? 'text-amber-600 dark:text-amber-400' : 'text-blue-600 dark:text-blue-400'}`} aria-hidden="true" />;
}

function DismissMenu({ finding, describedBy, onDismiss }: { finding: Finding; describedBy: string; onDismiss: (finding: FindingIdentity, days: number | null) => void }) {
  const { t } = useI18n();
  const { type, subject } = finding;
  const choices: Array<{ icon: LucideIcon; label: string; subject: string; days: number | null }> = [
    ...(SNOOZE_ONLY_FINDING_TYPES.includes(type) ? [] : [{ icon: EyeOff, label: t('pages.statistics.dismiss'), subject, days: null }]),
    { icon: Clock3, label: t('pages.statistics.dismissForDays', { count: FINDING_SNOOZE_DAYS }), subject, days: FINDING_SNOOZE_DAYS },
    ...(type === 'in-band-scenario' ? [{ icon: ListX, label: t('pages.statistics.dismissAllInBand'), subject: DISMISS_ALL_SUBJECT, days: null }] : []),
  ];
  return (
    <FloatingMenu
      label={t('pages.statistics.dismissFinding')}
      describedBy={describedBy}
      triggerClassName="mr-2 mt-1.5 shrink-0 cursor-pointer rounded-full p-2 text-gray-400 transition-colors hover:bg-gray-100 hover:text-gray-700 focus-visible:outline-2 focus-visible:outline-primary-500 dark:hover:bg-gray-700 dark:hover:text-gray-200"
      trigger={<EyeOff size={16} aria-hidden="true" />}
    >
      {(close) => choices.map(({ icon: Icon, label, ...choice }) => (
        <button key={label} type="button" role="menuitem" className={FLOATING_MENU_ITEM_CLASS}
          onClick={() => { close(); onDismiss({ type, subject: choice.subject }, choice.days); }}>
          <Icon size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-gray-400" />
          {label}
        </button>
      ))}
    </FloatingMenu>
  );
}

function FindingItem({ finding, context, onDismiss }: { finding: Finding; context: DetailContext; onDismiss: (finding: FindingIdentity, days: number | null) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const id = useId();
  const detailId = `${id}-detail`;
  const textId = `${id}-text`;
  return (
    <li className="text-sm">
      <div className="flex items-start transition-colors hover:bg-gray-50 dark:hover:bg-gray-700/50">
        <button
          type="button"
          aria-expanded={finding.detail ? open : undefined}
          aria-controls={finding.detail ? detailId : undefined}
          onClick={() => finding.detail ? setOpen((value) => !value) : finding.action?.onSelect()}
          className="flex min-w-0 flex-1 cursor-pointer items-start gap-3 py-3 pl-4 pr-2 text-left focus-visible:outline-2 focus-visible:outline-primary-500"
        >
          <FindingIcon severity={finding.severity} />
          <span id={textId} className="min-w-0 flex-1 break-words text-gray-800 dark:text-gray-200">{finding.text}</span>
          {finding.detail && <ChevronRight className={`mt-0.5 h-4 w-4 shrink-0 text-gray-400 transition-transform ${open ? 'rotate-90' : ''}`} aria-hidden="true" />}
        </button>
        <DismissMenu finding={finding} describedBy={textId} onDismiss={onDismiss} />
      </div>
      {open && finding.detail && (
        <div id={detailId} className="space-y-3 border-t border-gray-100 px-3 pb-3 pt-3 sm:pl-10 dark:border-gray-700/60">
          {finding.help && (
            <p className="text-xs text-gray-600 dark:text-gray-300">
              {finding.help.text}
              {finding.help.href && <>{' '}<a href={finding.help.href} target="_blank" rel="noopener noreferrer" className={`${linkClass} inline-flex items-center gap-0.5`}>{t('common.learnMore')}<ExternalLink className="h-3 w-3" aria-hidden="true" /></a></>}
            </p>
          )}
          <DetailBody detail={finding.detail} context={context} actions={finding.action && (
            <FindingActionButton icon={Filter} onClick={finding.action.onSelect}>{finding.action.label}</FindingActionButton>
          )} />
        </div>
      )}
    </li>
  );
}

/** A hidden finding with its current counts. One that was dismissed with all others of its type is restored with them. */
function DismissedItem({ finding, entries, context, onRestore }: { finding: Finding; entries: DismissedFinding[]; context: DetailContext; onRestore: (all: boolean) => void }) {
  const { t } = useI18n();
  const textId = useId();
  const all = entries.some((entry) => entry.subject === DISMISS_ALL_SUBJECT);
  // Another dismissal of the same finding may last longer.
  const until = entries.some((entry) => entry.expiresAt === null) ? null : entries.map((entry) => entry.expiresAt!).sort().at(-1);
  return (
    <li className="flex flex-col items-start gap-x-3 gap-y-1.5 px-4 py-3 text-sm sm:flex-row">
      <span className="flex min-w-0 flex-1 items-start gap-3 text-gray-500 dark:text-gray-400">
        <FindingIcon severity={finding.severity} />
        <span className="min-w-0 break-words">
          <span id={textId}>{finding.text}</span>
          {until && <span className="block text-xs">{t('pages.statistics.dismissedUntil', { date: context.formatTimestamp(until) })}</span>}
        </span>
      </span>
      <button type="button" aria-describedby={textId} className={`${linkClass} ml-7 shrink-0 text-left text-xs sm:ml-0`} onClick={() => onRestore(all)}>
        {t(all ? 'pages.statistics.restoreAllInBand' : 'pages.statistics.restoreFinding')}
      </button>
    </li>
  );
}

export function StatisticsFindings({ findings, dismissals, instance, now, context }: {
  findings: Finding[]; dismissals: FindingDismissals;
  /** The selected instance or `all`; a dismissal for one instance only applies while it is selected. */
  instance: string; now: number; context: DetailContext;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const [failed, setFailed] = useState(false);
  const listId = useId();
  const dismissedId = useId();
  const cardRef = useRef<HTMLDivElement>(null);
  const loading = dismissals.dismissed === null;
  const ordered = [...findings].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .map((finding) => ({ finding, entries: dismissalsOf(finding, dismissals.dismissed ?? [], instance, now) }));
  const active = ordered.filter(({ entries }) => entries.length === 0);
  const hidden = ordered.filter(({ entries }) => entries.length > 0);
  const shown = expanded ? active : active.slice(0, LISTED);
  const extraCount = active.length - LISTED;
  const save = (change: Promise<void>) => {
    setFailed(false);
    // The used button disappears with its row; keep the keyboard focus in the card.
    change.then(() => cardRef.current?.focus({ preventScroll: true }), () => setFailed(true));
  };
  return (
    // Clipping without overflow-hidden lets the scrollbars of the detail tables stick to the page.
    <Card className="overflow-clip">
      <CardHeader>
        <CardTitle>
          <ListChecks className="h-5 w-5 shrink-0 text-primary-600 dark:text-primary-400" aria-hidden="true" />
          {t('pages.statistics.findings')}
        </CardTitle>
      </CardHeader>
      <CardContent className="p-0">
        <div ref={cardRef} tabIndex={-1} className="focus:outline-none">
          {failed && <p role="alert" className="px-4 py-3 text-sm text-red-600 dark:text-red-400">{t('pages.statistics.dismissError')}</p>}
          {loading ? <p role="status" className="py-4 text-center text-sm text-gray-500 dark:text-gray-400">{t('app.loading')}</p>
            : shown.length === 0 ? <p className="py-4 text-center text-sm text-gray-500 dark:text-gray-400">{t('pages.statistics.noFindings')}</p> : (
              <ul id={listId} className="divide-y divide-gray-100 dark:divide-gray-700">
                {shown.map(({ finding }) => <FindingItem key={`${finding.type}-${finding.subject}`} finding={finding} context={context}
                  onDismiss={(identity, days) => save(dismissals.dismiss(identity, days))} />)}
              </ul>
            )}
          {!loading && (extraCount > 0 || hidden.length > 0) && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 p-3 text-xs">
              {extraCount > 0 && (
                <button type="button" aria-expanded={expanded} aria-controls={listId}
                  className={`${linkClass} px-1`} onClick={() => setExpanded((value) => !value)}>
                  {expanded ? t('pages.statistics.showFewer') : t('pages.statistics.showMore', { count: extraCount })}
                </button>
              )}
              {hidden.length > 0 && (
                <button type="button" aria-expanded={showDismissed} aria-controls={dismissedId}
                  className={`${linkClass} ml-auto inline-flex items-center gap-1 px-1`} onClick={() => setShowDismissed((value) => !value)}>
                  {t('pages.statistics.dismissedCount', { count: hidden.length })}
                  <ChevronRight className={`h-3.5 w-3.5 transition-transform ${showDismissed ? 'rotate-90' : ''}`} aria-hidden="true" />
                </button>
              )}
            </div>
          )}
          {showDismissed && hidden.length > 0 && (
            <ul id={dismissedId} className="divide-y divide-gray-100 border-t border-gray-100 bg-gray-50 dark:divide-gray-700 dark:border-gray-700 dark:bg-gray-900/30">
              {hidden.map(({ finding, entries }) => <DismissedItem key={`${finding.type}-${finding.subject}`} finding={finding} entries={entries} context={context}
                onRestore={(all) => save(dismissals.restore(all ? dismissalsOfType(finding.type, dismissals.dismissed ?? [], instance, now) : entries))} />)}
            </ul>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
