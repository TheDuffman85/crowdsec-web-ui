import type { InspectedDecision } from '../../shared/contracts';
import type { DatabaseQueryWorker } from '../query-worker-client';

interface DecisionRow extends Omit<InspectedDecision, 'simulated'> {
  simulated: number;
  instance_id: string;
}

/** Keep duplicate decisions: a single host can have several independent remediations. */
export async function inspectDecisions(
  worker: Pick<DatabaseQueryWorker, 'all'>,
  instanceIds: string[],
  ip: string,
  simulationsEnabled: boolean,
): Promise<Map<string, InspectedDecision[]>> {
  const grouped = new Map<string, InspectedDecision[]>();
  if (!instanceIds.length) return grouped;
  // Skip the JS matcher for unrelated individual IPv4 addresses in large blocklists.
  // IPv6 has equivalent compressed, expanded and mixed spellings.
  const candidates = ip.includes(':') ? "instr(value, ':') > 0" : "instr(value, '/') > 0 AND instr(value, ':') = 0";
  const rows = await worker.all<DecisionRow>(`
    SELECT instance_id, COALESCE(upstream_id, id) AS id, alert_upstream_id AS alert_id,
      value, type, origin, scenario, stop_at, simulated
    FROM decisions
    WHERE instance_id IN (${instanceIds.map(() => '?').join(', ')})
      AND julianday(stop_at) > julianday(?)
      AND COALESCE(lower(scope), '') IN ('', 'ip', 'range')
      ${simulationsEnabled ? '' : 'AND simulated = 0'}
      AND (value = ? OR (${candidates} AND decision_covers_ip(value, ?) = 1))
    ORDER BY simulated, stop_at, id
  `, [...instanceIds, new Date().toISOString(), ip, ip], { label: 'IP inspector' });
  for (const { instance_id, simulated, ...decision } of rows) {
    const list = grouped.get(instance_id) ?? [];
    list.push({ ...decision, simulated: simulated === 1 });
    grouped.set(instance_id, list);
  }
  return grouped;
}
