import { describe, expect, test } from 'vitest';
import { RecordTableBuilder, type RecordTableSchema } from '../utils/record-table';
import { dashboardAlertRecordSchema, dashboardDecisionRecordSchema } from '../app/dashboard-record-tables';
import type { DashboardAlertStatsRecord, DashboardDecisionStatsRecord } from '../app/types';

interface Sample {
  id: string | number;
  name?: string;
  tags?: string[];
  score?: number;
  active: boolean;
}

const schema: RecordTableSchema<Sample> = { numbers: ['score'], flags: ['active'], values: ['id', 'name', 'tags'] };

function build(records: Sample[]) {
  const builder = new RecordTableBuilder<Sample>(schema);
  for (const record of records) builder.add(record);
  return builder.build();
}

describe('RecordTable', () => {
  test('returns the records it was given, with missing fields left undefined', () => {
    const records: Sample[] = [
      { id: 1, name: 'ssh', tags: ['a', 'b'], score: 1.5, active: true },
      { id: 'x-2', active: false },
    ];
    const table = build(records);
    expect(table.length).toBe(2);
    expect(table.at(0)).toEqual(records[0]);
    expect(table.at(1)).toEqual({ id: 'x-2', name: undefined, tags: undefined, score: undefined, active: false });
    expect(table.get('score', 0)).toBe(1.5);
    expect(table.get('name', 1)).toBeUndefined();
    expect(table.get('active', 0)).toBe(true);
  });

  test('keeps numeric and string values distinct and shares equal lists', () => {
    const table = build([
      { id: 1, tags: ['a', 'b'], active: false },
      { id: '1', tags: ['a', 'b'], active: false },
    ]);
    expect(table.get('id', 0)).toBe(1);
    expect(table.get('id', 1)).toBe('1');
    expect(table.get('tags', 0)).toBe(table.get('tags', 1));
  });

  test('grows past its initial capacity', () => {
    const records = Array.from({ length: 5000 }, (_, index): Sample => ({ id: index, name: `n${index % 7}`, active: index % 2 === 0 }));
    const table = build(records);
    expect(table.length).toBe(5000);
    expect(table.at(4999)).toEqual(expect.objectContaining({ id: 4999, name: 'n1', active: false }));
  });

  test('copies selected rows into a new table and drops values nobody uses', () => {
    const source = build([
      { id: 1, name: 'keep', score: 2, active: true },
      { id: 2, name: 'drop', score: 3, active: false },
      { id: 3, name: 'keep', score: 4, active: true },
    ]);
    const builder = new RecordTableBuilder<Sample>(schema);
    builder.copy(source, 2);
    builder.copy(source, 0);
    builder.add({ id: 4, name: 'new', active: false });
    const table = builder.build();
    expect(table.length).toBe(3);
    expect([0, 1, 2].map((index) => table.get('id', index))).toEqual([3, 1, 4]);
    expect([0, 1, 2].map((index) => table.get('name', index))).toEqual(['keep', 'keep', 'new']);
    expect(table.at(0)).toEqual({ id: 3, name: 'keep', tags: undefined, score: 4, active: true });
  });

  test('appends to the previous table dictionary and leaves that table readable', () => {
    const previous = build([
      { id: 1, name: 'ssh', tags: ['a'], score: 2, active: true },
      { id: 2, name: 'http', active: false },
    ]);
    const builder = new RecordTableBuilder<Sample>(schema, previous);
    builder.copy(previous, 1);
    builder.add({ id: 3, name: 'new', active: true });
    const table = builder.build();
    expect(table.at(0)).toEqual(previous.at(1));
    expect(table.at(1)).toEqual({ id: 3, name: 'new', tags: undefined, score: undefined, active: true });
    expect(previous.length).toBe(2);
    expect(previous.at(0)).toEqual({ id: 1, name: 'ssh', tags: ['a'], score: 2, active: true });
  });

  test('keeps rows intact through refreshes that replace most values', () => {
    let table = build(Array.from({ length: 10 }, (_, index): Sample => ({ id: index, name: `n${index}`, active: true })));
    for (let refresh = 1; refresh <= 20; refresh += 1) {
      const builder = new RecordTableBuilder<Sample>(schema, table);
      builder.copy(table, table.length - 1);
      builder.add({ id: refresh * 100, name: `r${refresh}`, active: false });
      table = builder.build();
      expect(table.get('name', 1)).toBe(`r${refresh}`);
      expect(table.get('name', 0)).toBe(refresh === 1 ? 'n9' : `r${refresh - 1}`);
    }
  });
});

describe('dashboard record schemas', () => {
  test('cover every field of the dashboard records', () => {
    const alert: Required<DashboardAlertStatsRecord> = {
      internalId: 1, id: 1, instanceId: 'a', createdAt: 'c', timestamp: 1, country: 'c', region: 'r', city: 'c',
      scenario: 's', kind: 'k', asName: 'a', ip: 'i', sourceValue: 's', sourceRange: 'r', latitude: 1, longitude: 1,
      target: 't', targets: [], machine: 'm', machineId: 'm', machineAlias: 'm', origins: [], simulated: true,
    };
    const decision: Required<DashboardDecisionStatsRecord> = {
      internalId: 1, id: 1, instanceId: 'a', alertId: 1, createdAt: 'c', stopAt: 's', timestamp: 1, stopTimestamp: 1,
      value: 'v', country: 'c', region: 'r', city: 'c', scenario: 's', asName: 'a', target: 't', targets: [],
      type: 't', origin: 'o', machine: 'm', machineId: 'm', machineAlias: 'm', duration: 'd', isDuplicate: true,
      simulated: true,
    };
    for (const [record, recordSchema] of [[alert, dashboardAlertRecordSchema], [decision, dashboardDecisionRecordSchema]] as const) {
      const fields = [...recordSchema.numbers, ...recordSchema.flags, ...recordSchema.values].sort();
      expect(fields).toEqual(Object.keys(record).sort());
      const builder = new RecordTableBuilder<any>(recordSchema as RecordTableSchema<any>);
      builder.add(record);
      expect(builder.build().at(0)).toEqual(record);
    }
  });
});

describe('compiled writer and column readers', () => {
  test('round-trips missing, NaN, list and flag values through at()', () => {
    const list = ['a', 'b'];
    const records = [
      { id: 1, name: 'x', tags: list, score: 0, active: true },
      { id: 'y', name: undefined, tags: undefined, score: undefined, active: false },
      { id: 2, name: undefined, tags: [], score: Number.NaN, active: false },
    ] as Sample[];
    const table = build(records);
    expect(table.at(0)).toEqual(records[0]);
    expect(table.at(1)).toEqual(records[1]);
    // NaN is stored as the missing marker for numbers.
    expect(table.at(2)).toEqual({ ...records[2], score: undefined });
    expect(table.get('tags', 2)).toEqual([]);
    expect(table.get('score', 0)).toBe(0);
  });

  test('treats non-number numeric input as missing and truthy flags as true', () => {
    const builder = new RecordTableBuilder<Sample>(schema);
    builder.add({ id: 1, score: '3' as unknown as number, active: 1 as unknown as boolean });
    const table = builder.build();
    expect(table.get('score', 0)).toBeUndefined();
    expect(table.get('active', 0)).toBe(true);
  });

  test('column() reads like get() for every kind of field', () => {
    const table = build([
      { id: 1, name: 'x', tags: ['a'], score: 2.5, active: true },
      { id: 'y', active: false },
    ]);
    for (const field of ['id', 'name', 'tags', 'score', 'active'] as const) {
      const read = table.column(field);
      for (let index = 0; index < table.length; index += 1) expect(read(index)).toEqual(table.get(field, index));
    }
    expect(() => table.column('missing' as 'id')).toThrow('Unknown record field');
  });
});
