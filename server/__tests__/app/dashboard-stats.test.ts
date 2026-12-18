import { expect, test } from 'vitest';
import { dashboardDecisionRecordSchema, dashboardInstanceTable } from '../../app/dashboard-record-tables';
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

test('instance views group a large Combined table in slices and share the work', async () => {
  const builder = new RecordTableBuilder<DashboardDecisionStatsRecord>(dashboardDecisionRecordSchema);
  const instances = ['primary', 'secondary', 'edge'];
  const rows = 60_001;
  for (let index = 0; index < rows; index += 1) {
    builder.add({
      id: String(index), internalId: String(index), instanceId: instances[index % 3], timestamp: index,
      createdAt: new Date(index).toISOString(), stopTimestamp: 0, simulated: false, isDuplicate: false,
    });
  }
  const table = builder.build();

  // Other tasks run while the rows are grouped.
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 0);
  const columnSpy = { calls: 0 };
  const countedTable: typeof table = {
    length: table.length,
    at: (index) => table.at(index),
    get: (field, index) => table.get(field, index),
    column(field) {
      if (field === 'instanceId') columnSpy.calls += 1;
      return table.column(field);
    },
  };
  const [primary, secondary, missing] = await Promise.all([
    dashboardInstanceTable(countedTable, 'primary'),
    dashboardInstanceTable(countedTable, 'secondary'),
    dashboardInstanceTable(countedTable, 'missing'),
  ]);
  clearInterval(ticker);

  expect(columnSpy.calls).toBe(1);
  expect(ticks).toBeGreaterThan(0);
  expect(primary.length).toBe(20_001);
  expect(secondary.length).toBe(20_000);
  expect(missing.length).toBe(0);
  expect(primary.get('id', 1)).toBe('3');
  expect(secondary.column('timestamp')(19_999)).toBe(59_998);
  expect(primary.at(20_000).id).toBe('60000');
});
