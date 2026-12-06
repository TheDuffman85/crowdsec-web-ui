import { expect, test } from 'vitest';
import { createStringInterner } from '../utils/string-interner';

test('shares one copy of equal strings and drops empty values', () => {
  const intern = createStringInterner();
  const first = ['de', 'DE'.toLowerCase()].map((value) => intern(value));

  expect(first[0]).toBe('de');
  expect(first[1]).toBe(first[0]);
  expect(intern('')).toBeUndefined();
  expect(intern(null)).toBeUndefined();
  expect(intern(undefined)).toBeUndefined();
});

test('shares one array between lists with the same items', () => {
  const intern = createStringInterner();
  const first = intern.list(['web', 'ssh']);
  const second = intern.list(['web', 'ssh']);

  expect(second).toBe(first);
  expect(intern.list(['ssh', 'web'])).not.toBe(first);
  expect(intern.list(undefined)).toBeUndefined();
});
