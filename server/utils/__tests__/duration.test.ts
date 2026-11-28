import { describe, expect, test } from 'vitest';
import { parseGoDuration, toDuration } from '../duration';

describe('duration helpers', () => {
  test('parseGoDuration handles mixed units and negatives', () => {
    expect(parseGoDuration('1h2m3s')).toBe(3_723_000);
    expect(parseGoDuration('-5m')).toBe(-300_000);
    expect(parseGoDuration(undefined)).toBe(0);
  });

  test('parseGoDuration handles fractional values from CrowdSec LAPI', () => {
    expect(parseGoDuration('7h59m58.834035703s')).toBe(28_798_834);
    expect(parseGoDuration('1m30.5s')).toBe(90_500);
    expect(parseGoDuration('1.5h')).toBe(5_400_000);
    expect(parseGoDuration('.5s')).toBe(500);
    expect(parseGoDuration('-3h59m59.999999999s')).toBe(-14_400_000);
  });

  test('parseGoDuration handles sub-second units', () => {
    expect(parseGoDuration('500ms')).toBe(500);
    expect(parseGoDuration('1m500ms')).toBe(60_500);
    expect(parseGoDuration('1500us')).toBe(2);
    expect(parseGoDuration('1500µs')).toBe(2);
    expect(parseGoDuration('1500μs')).toBe(2);
    expect(parseGoDuration('2000000ns')).toBe(2);
  });

  test('parseGoDuration returns 0 for zero, empty and malformed input', () => {
    expect(parseGoDuration('0')).toBe(0);
    expect(parseGoDuration('0s')).toBe(0);
    expect(parseGoDuration('')).toBe(0);
    expect(parseGoDuration('   ')).toBe(0);
    expect(parseGoDuration('garbage')).toBe(0);
    expect(parseGoDuration('4d')).toBe(0);
    expect(parseGoDuration('1h 30m')).toBe(0);
    expect(parseGoDuration('58.834035703')).toBe(0);
    expect(parseGoDuration('-')).toBe(0);
  });

  test('toDuration converts a timestamp delta to Go-style duration', () => {
    expect(toDuration(1_000, 3_723_000 + 1_000)).toBe('1h2m3s');
  });
});
