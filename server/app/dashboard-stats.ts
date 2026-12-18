import type {
  DashboardGranularity,
  DashboardSimulationFilter,
  DashboardStatListItem,
  DashboardStatsBucket,
  DashboardWorldMapDatum,
} from '../../shared/contracts';
import type { RecordTable } from '../utils/record-table';
import { normalizeMachineId } from '../../shared/machine';
import { matchesIpSearchValue } from '../../shared/search';
import { isUnspecifiedSourceAddress } from '../../shared/source';
import { getDateTimeKey, getDateTimeKeyFromTimestamp, getTimeZoneOffsetMs, getZonedHourlyBucketKeys } from '../utils/date-time';
import {
  addDashboardAttackLocation,
  dashboardAttackLocationData,
} from '../dashboard-locations';
import type {
  DashboardAlertStatsRecord,
  DashboardDecisionAccumulator,
  DashboardDecisionStatsRecord,
  DashboardStatsAccumulator,
  DashboardStatsFilters,
} from './types';
import { parseSimulationBoolean } from './simulation';
import { matchesSimulationFilter } from './simulation';
import { getCountryName } from './country';

export function createDashboardStatsAccumulator(): DashboardStatsAccumulator {
  return {
    alerts: 0,
    liveAlerts: 0,
    simulatedAlerts: 0,
    countries: new Map(),
    attackLocations: new Map(),
    scenarios: new Map(),
    asNames: new Map(),
    ips: new Map(),
    targets: new Map(),
    machines: new Map(),
    liveAlertBuckets: new Map(),
    simulatedAlertBuckets: new Map(),
  };
}

export function createDashboardDecisionAccumulator(): DashboardDecisionAccumulator {
  return {
    decisions: 0,
    simulatedDecisions: 0,
    countries: new Map(),
    liveDecisionBuckets: new Map(),
    simulatedDecisionBuckets: new Map(),
    activeLiveDecisionBuckets: new Map(),
    activeSimulatedDecisionBuckets: new Map(),
  };
}

export function matchesDashboardSimulationFilter(isSimulated: boolean, filter: DashboardSimulationFilter): boolean {
  return matchesSimulationFilter(isSimulated, filter);
}

export function matchesDashboardAlertFilters(
  alert: DashboardAlertStatsRecord,
  filters: DashboardStatsFilters,
  searchPredicate: ((alert: DashboardAlertStatsRecord) => boolean) | null,
  includeDateRange: boolean,
  dateTimeKey?: string,
): boolean {
  if (searchPredicate && !searchPredicate(alert)) return false;
  if (filters.country && alert.country !== filters.country) return false;
  if (filters.scenario && alert.scenario !== filters.scenario) return false;
  if (filters.as && alert.asName !== filters.as) return false;
  if (filters.ip && !matchesIpSearchValue(alert.ip, filters.ip)) return false;
  if (filters.target && alert.target !== filters.target) return false;

  if (includeDateRange && !matchesDashboardDateRange(alert.createdAt, filters, dateTimeKey)) {
    return false;
  }

  return true;
}

export function matchesDashboardDecisionFilters(
  decision: DashboardDecisionStatsRecord,
  filters: DashboardStatsFilters,
  searchPredicate: ((decision: DashboardDecisionStatsRecord) => boolean) | null,
  alertIps: Set<string>,
  includeDateRange: boolean,
  dateTimeKey?: string,
): boolean {
  if (searchPredicate && !searchPredicate(decision)) return false;
  if (filters.ip && !matchesIpSearchValue(decision.value, filters.ip)) return false;
  if (filters.country && decision.country !== filters.country) return false;
  if (filters.scenario && decision.scenario !== filters.scenario) return false;
  if (filters.as && decision.asName !== filters.as) return false;
  if (filters.target && decision.target !== filters.target) return false;

  // Legacy Dashboard requests supplied only an alert-oriented q. Preserve their
  // alert-to-decision relationship when no explicit decision query is present.
  if (
    !filters.decisionQ
    && requiresDashboardAlertIpJoin(filters)
    && (!decision.value || !alertIps.has(decision.value))
  ) {
    return false;
  }

  if (includeDateRange && !matchesDashboardDateRange(decision.createdAt, filters, dateTimeKey)) {
    return false;
  }

  return true;
}

export function requiresDashboardAlertIpJoin(filters: DashboardStatsFilters): boolean {
  return Boolean(filters.q || filters.country || filters.scenario || filters.as || filters.target);
}

export function matchesDashboardDateRange(
  isoString: string,
  filters: DashboardStatsFilters,
  dateTimeKey?: string,
): boolean {
  if (!filters.dateStart && !filters.dateEnd) {
    return true;
  }

  const itemKey = dateTimeKey ?? getDateTimeKey(
      isoString,
      filters.granularity === 'hour' || filters.dateStart.includes('T') || filters.dateEnd.includes('T'),
      filters.timezoneOffsetMinutes,
      filters.timeZone,
    );

  if (filters.dateStart && itemKey < filters.dateStart) return false;
  if (filters.dateEnd && itemKey > filters.dateEnd) return false;
  return true;
}

/**
 * Counts an alert only in the history buckets and totals. Use it for
 * accumulators whose top lists are never read (the date slider), so a
 * Dashboard build does not fill those maps for every alert a second time.
 */
export function addDashboardAlertBucketsFields(
  accumulator: DashboardStatsAccumulator,
  simulated: boolean,
  bucketKey: string,
): void {
  accumulator.alerts += 1;

  const bucketMap = simulated ? accumulator.simulatedAlertBuckets : accumulator.liveAlertBuckets;
  incrementCount(bucketMap, bucketKey);

  if (simulated) {
    accumulator.simulatedAlerts += 1;
  } else {
    accumulator.liveAlerts += 1;
  }
}

export function addDashboardAlertBuckets(
  accumulator: DashboardStatsAccumulator,
  alert: DashboardAlertStatsRecord,
  filters: DashboardStatsFilters,
  bucketKey = getDashboardBucketKey(alert.createdAt, filters),
): void {
  addDashboardAlertBucketsFields(accumulator, alert.simulated, bucketKey);
}

export function addDashboardAlertFields(
  accumulator: DashboardStatsAccumulator,
  simulated: boolean,
  country: string | undefined,
  scenario: string | undefined,
  asName: string | undefined,
  ip: string | undefined,
  target: string | undefined,
  machineId: string | undefined,
  machine: string | undefined,
  bucketKey: string,
): void {
  addDashboardAlertBucketsFields(accumulator, simulated, bucketKey);

  // Country codes are stored uppercased, so CrowdSec's "Unknown" arrives as UNKNOWN.
  if (country && country.toUpperCase() !== 'UNKNOWN') {
    const current = accumulator.countries.get(country);
    if (current) {
      current.count += 1;
      if (simulated) current.simulatedCount += 1;
      else current.liveCount += 1;
    } else {
      accumulator.countries.set(country, {
        count: 1,
        liveCount: simulated ? 0 : 1,
        simulatedCount: simulated ? 1 : 0,
      });
    }
  }

  if (scenario) {
    incrementCount(accumulator.scenarios, scenario);
  }

  if (asName && asName !== 'Unknown') {
    incrementCount(accumulator.asNames, asName);
  }

  // Blocklist alerts carry a placeholder source, which is not an attacker.
  if (ip && !isUnspecifiedSourceAddress(ip)) {
    const current = accumulator.ips.get(ip);
    if (current) {
      current.count += 1;
      if (current.countryCode === undefined && country) {
        current.countryCode = normalizeDashboardCountryCode(country);
      }
    } else {
      accumulator.ips.set(ip, {
        count: 1,
        countryCode: country ? normalizeDashboardCountryCode(country) : undefined,
      });
    }
  }

  if (target && target !== 'Unknown' && target !== 'N/A') {
    incrementCount(accumulator.targets, target);
  }

  // Rank by the same value the `machine` Quick Filter facet uses (the
  // normalized machine ID, falling back to the resolved name) so card rows and
  // stored selections refer to the same machine. `machine` is resolved at
  // index time (alias, then ID) and is shown as the label.
  const machineKey = normalizeMachineId(machineId) || machine;
  if (machineKey) {
    const current = accumulator.machines.get(machineKey);
    if (current) {
      current.count += 1;
      if (machine) current.label = machine;
    } else {
      accumulator.machines.set(machineKey, { count: 1, label: machine || machineKey });
    }
  }
}

export function addDashboardAlert(
  accumulator: DashboardStatsAccumulator,
  alert: DashboardAlertStatsRecord,
  filters: DashboardStatsFilters,
  bucketKey = getDashboardBucketKey(alert.createdAt, filters),
): void {
  addDashboardAlertFields(
    accumulator,
    alert.simulated,
    alert.country,
    alert.scenario,
    alert.asName,
    alert.ip,
    alert.target,
    alert.machineId,
    alert.machine,
    bucketKey,
  );
}

export function addDashboardDecisionFields(
  accumulator: DashboardDecisionAccumulator,
  simulated: boolean,
  isActive: boolean,
  bucketKey: string,
): void {
  const bucketMap = simulated ? accumulator.simulatedDecisionBuckets : accumulator.liveDecisionBuckets;
  incrementCount(bucketMap, bucketKey);
  if (isActive) {
    const activeBucketMap = simulated
      ? accumulator.activeSimulatedDecisionBuckets
      : accumulator.activeLiveDecisionBuckets;
    incrementCount(activeBucketMap, bucketKey);
  }
}

export function addDashboardDecision(
  accumulator: DashboardDecisionAccumulator,
  decision: DashboardDecisionStatsRecord,
  filters: DashboardStatsFilters,
  isActive: boolean,
  bucketKey = getDashboardBucketKey(decision.createdAt, filters),
): void {
  addDashboardDecisionFields(accumulator, decision.simulated, isActive, bucketKey);
}

/**
 * Rank matching rows without retaining reconstructed records or concatenating
 * a key per decision. Each group keeps its first position even if a later row
 * wins, preserving the order of countries in the dashboard response.
 */
export function createDashboardDecisionPrimaries(table: RecordTable<DashboardDecisionStatsRecord>) {
  const instanceAt = table.column('instanceId');
  const simulatedAt = table.column('simulated');
  const valueAt = table.column('value');
  const stopAt = table.column('stopTimestamp');
  const idAt = table.column('id');
  const live = new Map<string, Map<string | undefined, number>>();
  const simulated = new Map<string, Map<string | undefined, number>>();
  const indices: number[] = [];

  function select(index: number): void {
    const instances = simulatedAt(index) ? simulated : live;
    const instance = instanceAt(index);
    let positions = instances.get(instance);
    if (!positions) {
      positions = new Map();
      instances.set(instance, positions);
    }
    const value = valueAt(index);
    const position = positions.get(value);
    if (position === undefined) {
      positions.set(value, indices.length);
      indices.push(index);
      return;
    }

    const current = indices[position];
    const difference = stopAt(index) - stopAt(current);
    if (difference > 0 || (difference === 0 && compareDashboardDecisionIds(idAt(index), idAt(current)) > 0)) {
      indices[position] = index;
    }
  }

  return { select, indices };
}

function compareDashboardDecisionIds(left: string | number, right: string | number): number {
  const leftId = String(left);
  const rightId = String(right);
  const leftNumericId = /^\d+$/.test(leftId) ? Number(leftId) : -1;
  const rightNumericId = /^\d+$/.test(rightId) ? Number(rightId) : -1;
  if (leftNumericId !== rightNumericId) {
    return leftNumericId - rightNumericId;
  }
  return leftId.localeCompare(rightId);
}

export function normalizeDashboardCountryCode(country: string | undefined): string | undefined {
  const normalized = country?.trim().toUpperCase();
  return normalized && /^[A-Z]{2}$/.test(normalized) ? normalized : undefined;
}

export function normalizeDashboardCoordinate(value: unknown, minimum: number, maximum: number): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined;
  const coordinate = typeof value === 'number' ? value : Number(value.trim());
  return Number.isFinite(coordinate) && coordinate >= minimum && coordinate <= maximum ? coordinate : undefined;
}

export function addDashboardDecisionCountryFields(
  accumulator: DashboardDecisionAccumulator,
  simulated: boolean,
  country: string | undefined,
  isActive: boolean,
): void {
  const countryCode = normalizeDashboardCountryCode(country);
  if (!countryCode) return;

  const current = accumulator.countries.get(countryCode);
  if (current) {
    if (simulated) {
      current.simulatedDecisionCount += 1;
      if (isActive) current.activeSimulatedDecisionCount += 1;
    } else {
      current.liveDecisionCount += 1;
      if (isActive) current.activeLiveDecisionCount += 1;
    }
    return;
  }

  accumulator.countries.set(countryCode, {
    liveDecisionCount: simulated ? 0 : 1,
    simulatedDecisionCount: simulated ? 1 : 0,
    activeLiveDecisionCount: !simulated && isActive ? 1 : 0,
    activeSimulatedDecisionCount: simulated && isActive ? 1 : 0,
  });
}

export function addDashboardDecisionCountry(
  accumulator: DashboardDecisionAccumulator,
  decision: DashboardDecisionStatsRecord,
  country: string | undefined,
  isActive: boolean,
): void {
  addDashboardDecisionCountryFields(accumulator, decision.simulated, country, isActive);
}

export function incrementCount(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) || 0) + 1);
}

/**
 * Picks the `limit` entries with the highest score in one pass without
 * materializing or sorting the whole map. Ties keep insertion order, matching
 * a stable descending sort.
 */
function selectTopEntries<K, V>(
  map: Map<K, V>,
  limit: number,
  scoreOf: (value: V) => number,
): Array<[K, V]> {
  if (limit <= 0 || map.size === 0) return [];
  const top: Array<[K, V]> = [];
  const scores: number[] = [];
  for (const entry of map.entries()) {
    const score = scoreOf(entry[1]);
    if (top.length === limit && score <= scores[limit - 1]) continue;
    let position = top.length;
    while (position > 0 && scores[position - 1] < score) position -= 1;
    if (position < limit) {
      top.splice(position, 0, entry);
      scores.splice(position, 0, score);
      if (top.length > limit) {
        top.pop();
        scores.pop();
      }
    }
  }
  return top;
}

export function topDashboardEntries(map: Map<string, number>, limit = 10): DashboardStatListItem[] {
  return selectTopEntries(map, limit, (count) => count)
    .map(([label, count]) => ({ label, count }));
}

export function dashboardCountryList(
  countries: DashboardStatsAccumulator['countries'],
  limit: number,
): DashboardStatListItem[] {
  return selectTopEntries(countries, limit, (summary) => summary.count)
    .map(([code, summary]) => ({
      label: getCountryName(code) || code,
      value: code,
      count: summary.count,
      countryCode: code,
    }));
}

export function dashboardMachineList(
  machines: DashboardStatsAccumulator['machines'],
  limit: number,
): DashboardStatListItem[] {
  return selectTopEntries(machines, limit, (summary) => summary.count)
    .map(([machineId, summary]) => ({
      label: summary.label,
      value: machineId,
      count: summary.count,
    }));
}

export function dashboardIpList(
  ips: DashboardStatsAccumulator['ips'],
  limit: number,
): DashboardStatListItem[] {
  return selectTopEntries(ips, limit, (summary) => summary.count)
    .map(([ip, summary]) => ({
      label: ip,
      count: summary.count,
      sourceCountryCode: summary.countryCode,
    }));
}

export function dashboardWorldMapData(
  countries: DashboardStatsAccumulator['countries'],
  decisionCountries: DashboardDecisionAccumulator['countries'],
): DashboardWorldMapDatum[] {
  const countryCodes = new Set([...countries.keys(), ...decisionCountries.keys()]);
  return Array.from(countryCodes)
    .map((code) => {
      const summary = countries.get(code);
      const decisionSummary = decisionCountries.get(code);
      return {
        label: getCountryName(code) || code,
        count: summary?.count || 0,
        countryCode: code,
        simulatedCount: summary?.simulatedCount || 0,
        liveCount: summary?.liveCount || 0,
        liveDecisionCount: decisionSummary?.liveDecisionCount || 0,
        simulatedDecisionCount: decisionSummary?.simulatedDecisionCount || 0,
        activeLiveDecisionCount: decisionSummary?.activeLiveDecisionCount || 0,
        activeSimulatedDecisionCount: decisionSummary?.activeSimulatedDecisionCount || 0,
      };
    });
}

/** Resolve wall-clock dates once per range for all series in this response. */
export function createDashboardBucketSeries(
  filters: DashboardStatsFilters,
  lookbackDays: number,
  ignoreDateRange = false,
) {
  const dates = getDashboardBucketKeys(filters, lookbackDays, ignoreDateRange).map((date) => ({
    date,
    fullDate: getDashboardBucketFullDate(date, filters.timezoneOffsetMinutes, filters.timeZone),
  }));
  return (counts: Map<string, number>): DashboardStatsBucket[] => dates.map(({ date, fullDate }) => ({
    date,
    count: counts.get(date) || 0,
    fullDate,
  }));
}

export function getDashboardBucketKeys(
  filters: DashboardStatsFilters,
  lookbackDays: number,
  ignoreDateRange: boolean,
): string[] {
  const keys: string[] = [];
  const useExplicitRange = !ignoreDateRange && Boolean(filters.dateStart && filters.dateEnd);

  if (filters.timeZone && filters.granularity === 'hour') {
    const endKey = useExplicitRange
      ? filters.dateEnd
      : getDateTimeKey(new Date().toISOString(), true, filters.timezoneOffsetMinutes, filters.timeZone);
    let startKey = useExplicitRange ? filters.dateStart : endKey;
    if (!useExplicitRange) {
      const startWallDate = parseDashboardWallKey(endKey);
      startWallDate.setUTCDate(startWallDate.getUTCDate() - (lookbackDays - 1));
      startWallDate.setUTCHours(0, 0, 0, 0);
      startKey = formatDashboardClientBucketKey(startWallDate, 'hour');
    }
    return getZonedHourlyBucketKeys(startKey, endKey, filters.timeZone);
  }

  if (useExplicitRange) {
    let cursor = parseDashboardWallKey(filters.dateStart);
    const end = parseDashboardWallKey(filters.dateEnd);
    while (cursor <= end) {
      keys.push(formatDashboardClientBucketKey(cursor, filters.granularity));
      cursor = addDashboardBucketInterval(cursor, filters.granularity);
    }
    return keys;
  }

  const nowKey = getDateTimeKey(
    new Date().toISOString(),
    filters.granularity === 'hour',
    filters.timezoneOffsetMinutes,
    filters.timeZone,
  );
  const end = parseDashboardWallKey(nowKey);
  let cursor = new Date(Date.UTC(
    end.getUTCFullYear(),
    end.getUTCMonth(),
    end.getUTCDate() - (lookbackDays - 1),
    0,
    0,
    0,
    0,
  ));

  while (cursor <= end) {
    keys.push(formatDashboardClientBucketKey(cursor, filters.granularity));
    cursor = addDashboardBucketInterval(cursor, filters.granularity);
  }

  return keys;
}

export function getDashboardBucketKey(isoString: string, filters: DashboardStatsFilters): string {
  return getDateTimeKey(isoString, filters.granularity === 'hour', filters.timezoneOffsetMinutes, filters.timeZone);
}

export function getDashboardBucketKeyFromTimestamp(timestamp: number, filters: DashboardStatsFilters): string {
  return getDateTimeKeyFromTimestamp(
    timestamp,
    filters.granularity === 'hour',
    filters.timezoneOffsetMinutes,
    filters.timeZone,
  );
}

export function parseDashboardWallKey(key: string): Date {
  const [datePart, timePart] = key.split('T');
  const [year, month, day] = datePart.split('-').map(Number);
  const hour = timePart === undefined ? 0 : Number(timePart);
  return new Date(Date.UTC(year, month - 1, day, hour, 0, 0, 0));
}

export function parseDashboardBucketKey(key: string, timezoneOffsetMinutes: number, timeZone: string | null): Date {
  const wallDate = parseDashboardWallKey(key);
  if (!timeZone) {
    return new Date(wallDate.getTime() + timezoneOffsetMinutes * 60_000);
  }

  const wallTime = wallDate.getTime();
  let instant = new Date(wallTime);
  for (let iteration = 0; iteration < 3; iteration += 1) {
    instant = new Date(wallTime - getTimeZoneOffsetMs(instant, timeZone));
  }
  return instant;
}

export function formatDashboardClientBucketKey(date: Date, granularity: DashboardGranularity): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  if (granularity === 'hour') {
    return `${year}-${month}-${day}T${String(date.getUTCHours()).padStart(2, '0')}`;
  }
  return `${year}-${month}-${day}`;
}

export function addDashboardBucketInterval(date: Date, granularity: DashboardGranularity): Date {
  const next = new Date(date);
  if (granularity === 'hour') {
    next.setUTCHours(next.getUTCHours() + 1);
  } else {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next;
}

export function getDashboardBucketFullDate(key: string, timezoneOffsetMinutes: number, timeZone: string | null): string {
  return parseDashboardBucketKey(key, timezoneOffsetMinutes, timeZone).toISOString();
}
