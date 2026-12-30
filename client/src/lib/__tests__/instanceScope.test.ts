import { expect, test } from 'vitest';
import type { InstanceSummary } from '../../types';
import { getLookbackHours } from '../instanceScope';

test('uses the lookback of the selected instance, and the combined one for all of them', () => {
  const instances = [{ id: 'a', lookback_hours: 24 }, { id: 'b', lookback_hours: 720 }, { id: 'c' }] as InstanceSummary[];
  expect(getLookbackHours(instances, 'a', 720)).toBe(24);
  expect(getLookbackHours(instances, 'all', 720)).toBe(720);
  expect(getLookbackHours(instances, null, 720)).toBe(720);
  expect(getLookbackHours(instances, 'c', 168)).toBe(168);
  expect(getLookbackHours(undefined, 'a', 168)).toBe(168);
});
