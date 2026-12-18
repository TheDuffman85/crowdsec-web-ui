import { expect, test } from 'vitest';
import { dashboardDecisionRecordSchema } from '../../app/dashboard-record-tables';
import { createDashboardDecisionPrimaries } from '../../app/dashboard-stats';
import type { DashboardDecisionStatsRecord } from '../../app/types';
import { RecordTableBuilder } from '../../utils/record-table';

test('dashboard ranking keeps groups distinct and replaces winners in first-seen order', () => {
  const builder = new RecordTableBuilder<DashboardDecisionStatsRecord>(dashboardDecisionRecordSchema);
  const add = (id: string, fields: Partial<DashboardDecisionStatsRecord> = {}) => builder.add({
    id, internalId: id, instanceId: 'primary', timestamp: 0, createdAt: '1970-01-01T00:00:00.000Z',
    stopTimestamp: 100, simulated: false, isDuplicate: false, value: '192.0.2.1', ...fields,
  });
  add('9');
  add('a', { instanceId: 'other' });
  add('8', { simulated: true });
  add('11', { value: undefined });
  add('12', { value: '' });
  add('10');
  add('b', { instanceId: 'other' });
  add('7', { simulated: true, stopTimestamp: 200 });
  add('99', { simulated: true, stopTimestamp: 150 });

  const table = builder.build();
  const primaries = createDashboardDecisionPrimaries(table);
  for (let index = 0; index < table.length; index += 1) primaries.select(index);
  expect(primaries.indices.map(table.column('id'))).toEqual(['10', 'b', '7', '11', '12']);
});
