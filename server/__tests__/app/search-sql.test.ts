import { describe, expect, test } from 'vitest';
import { compileAlertSearch, compileDecisionSearch } from '../../../shared/search';
import { decisionSearchCanSplitDuplicateGroup, decisionSearchReadsTableRow, getAlertCountIndexHint } from '../../app/search-sql';
import { getAlertListFiltersFromValues } from '../../app/request-parsing';

function compile(query: string) {
  const result = compileDecisionSearch(query, {
    machineEnabled: true,
    originEnabled: true,
  });
  if (!result.ok) throw new Error(result.error.message);
  return result.ast;
}

describe('decision duplicate-group query planning', () => {
  test.each([
    'ip:198.51.100.7',
    'sim:live',
    'instance:primary',
    'status:active',
    'ip:198.51.100.7 AND sim:live AND status:active',
    '(instance:primary OR instance:edge) AND -sim:simulated',
    'NOT ip:203.0.113.10',
  ])('keeps invariant search "%s" on persisted duplicate primaries', (query) => {
    expect(decisionSearchCanSplitDuplicateGroup(compile(query), false)).toBe(false);
  });

  test.each([
    'scenario:crowdsecurity/ssh-bf',
    'country:DE',
    'region:berlin',
    'city:berlin',
    'as:hetzner',
    'target:ssh',
    'date>=2026-01-01',
    'action:ban',
    'type:ban',
    'machine:host-a',
    'origin:lists',
    'id:10',
    'alert:20',
    'duplicate:false',
    'free-text',
    'ip:198.51.100.7 AND (scenario:ssh OR origin:lists)',
  ])('uses filtered promotion when search "%s" can split a group', (query) => {
    expect(decisionSearchCanSplitDuplicateGroup(compile(query), false)).toBe(true);
  });

  test('treats status as group-splitting only when expired history is included', () => {
    const ast = compile('status:expired');
    expect(decisionSearchCanSplitDuplicateGroup(ast, false)).toBe(false);
    expect(decisionSearchCanSplitDuplicateGroup(ast, true)).toBe(true);
  });
});

describe('reads in table order', () => {
  test.each([
    ['ssh', true],
    ['machine:host-a', true],
    ['target:""', true],
    ['NOT target:ssh', true],
    ['country:DE AND (origin:lists OR nginx)', true],
    ['country:DE', false],
    ['scenario:(ssh OR nginx)', false],
    ['status:active AND date>=2026-01-01', false],
  ])('knows whether decision search "%s" needs the table row', (query, expected) => {
    expect(decisionSearchReadsTableRow(compile(query))).toBe(expected);
  });

  test('does not need a table row without a search', () => {
    expect(decisionSearchReadsTableRow(null)).toBe(false);
  });

  test.each([
    ['machine:host-a', {}, true, 'NOT INDEXED'],
    ['NOT target:ssh', {}, true, 'NOT INDEXED'],
    // Part of the cache, or a condition that narrows the rows first.
    ['machine:host-a', {}, false, 'INDEXED BY idx_alerts_filters'],
    ['machine:host-a AND ip:1.2.3.4', {}, true, 'INDEXED BY idx_alerts_filters'],
    ['machine:host-a', { country: 'DE' }, true, 'INDEXED BY idx_alerts_filters'],
    ['nginx', {}, true, ''],
  ] as const)('counts alerts for "%s" %o (whole cache: %s) with "%s"', (query, values, wholeCache, hint) => {
    const search = compileAlertSearch(query, { machineEnabled: true, originEnabled: true });
    if (!search.ok) throw new Error(search.error.message);
    const filters = getAlertListFiltersFromValues((key) => (values as Record<string, string>)[key], null);
    expect(getAlertCountIndexHint(filters, search.ast, wholeCache)).toBe(hint);
  });
});
