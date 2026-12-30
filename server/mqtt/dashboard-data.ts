import type { MqttPublishing, MqttTopList } from '../../shared/mqtt';
import { unspecifiedSourceSql } from '../../shared/source';
import { getCountryName } from '../app/country';
import { normalizedMachineIdSql } from '../app/search-sql';
import type { DatabaseQueryWorker } from '../query-worker-client';

const TOP_LIST_SIZE = 10;

export interface DashboardCount {
  /** Everything the dashboard counts without a filter, so with simulated entries. */
  count: number;
  simulated: number;
}

export interface DashboardTopEntry {
  label: string;
  /** What to search for: the country code or machine ID, and otherwise the same as the label. */
  value: string;
  count: number;
}

export interface DashboardData {
  alerts?: DashboardCount;
  decisions?: DashboardCount;
  top: Partial<Record<MqttTopList, DashboardTopEntry[]>>;
}

/** What each list counts. Like on the dashboard, alerts without a usable value are left out. */
const TOP_LIST_SQL: Record<MqttTopList, { value: string; label?: string; ignored: string[] }> = {
  countries: { value: 'UPPER(TRIM(country))', ignored: ['UNKNOWN'] },
  scenarios: { value: 'scenario', ignored: [] },
  as: { value: 'as_name', ignored: ['Unknown'] },
  // Blocklist alerts carry a placeholder source, which is not an attacker.
  ips: { value: `CASE WHEN ${unspecifiedSourceSql('source_ip')} THEN '' ELSE source_ip END`, ignored: [] },
  targets: { value: 'target', ignored: ['Unknown', 'N/A'] },
  machines: { value: normalizedMachineIdSql('machine_id', 'machine'), label: 'MAX(machine)', ignored: [] },
};

/**
 * Reads what the dashboard shows for some instances straight from the cache. The statistics of the
 * dashboard page cannot be used for this: they keep an index of all alerts and decisions in memory,
 * and drop a result as soon as somebody chooses another filter.
 */
export async function collectDashboardData(options: {
  queryWorker: Pick<DatabaseQueryWorker, 'all'>;
  publishing: Pick<MqttPublishing, 'alerts' | 'decisions' | 'topLists'>;
  instanceIds: string[];
  /** SQL that keeps the alerts within the lookback of their instance. */
  createLookback: (now: number) => { sql: string; params: string[] };
  simulationsEnabled: boolean;
}): Promise<DashboardData> {
  const { queryWorker, publishing, instanceIds } = options;
  const now = Date.now();
  const scope = [
    `instance_id IN (${instanceIds.map(() => '?').join(', ')})`,
    ...(options.simulationsEnabled ? [] : ['simulated = 0']),
  ].join(' AND ');
  const lookback = options.createLookback(now);

  const count = async (from: string, params: unknown[], label: string): Promise<DashboardCount> => {
    const rows = await queryWorker.all<{ simulated: number; count: number }>(
      `SELECT simulated, COUNT(*) AS count FROM ${from} AND ${scope} GROUP BY simulated`,
      [...params, ...instanceIds],
      { label },
    );
    const of = (simulated: number) => rows.reduce((sum, row) => sum + (row.simulated === simulated ? Number(row.count) : 0), 0);
    return { count: of(0) + of(1), simulated: of(1) };
  };
  const topList = async (list: MqttTopList): Promise<DashboardTopEntry[]> => {
    const { value, label = value, ignored } = TOP_LIST_SQL[list];
    const rows = await queryWorker.all<{ value: string; label: string | null; count: number }>(`
      SELECT ${value} AS value, ${label} AS label, COUNT(*) AS count
      FROM alerts
      WHERE ${lookback.sql} AND ${scope}
      GROUP BY 1
      HAVING value IS NOT NULL AND value NOT IN (${['', ...ignored].map(() => '?').join(', ')})
      ORDER BY count DESC, value ASC
      LIMIT ${TOP_LIST_SIZE}
    `, [...lookback.params, ...instanceIds, '', ...ignored], { label: `MQTT top ${list}` });
    return rows.map((row) => ({
      label: (list === 'countries' ? getCountryName(row.value) : row.label) || row.value,
      value: row.value,
      count: Number(row.count),
    }));
  };

  // One after the other, so that requests of open pages can go in between.
  const data: DashboardData = { top: {} };
  if (publishing.alerts) data.alerts = await count(`alerts WHERE ${lookback.sql}`, lookback.params, 'MQTT alert count');
  if (publishing.decisions) {
    // Like the Decisions page, this counts an address once per instance.
    data.decisions = await count(
      'decisions WHERE is_duplicate = 0 AND stop_at > ?', [new Date(now).toISOString()], 'MQTT decision count',
    );
  }
  for (const list of publishing.topLists) data.top[list] = await topList(list);
  return data;
}
