import { describe, expect, test } from 'vitest';
import { atLeastDecisionDuration, decisionDurationPresets, sameDecisionDuration } from '../decisionDuration';

describe('decision durations', () => {
  test('compares durations by how long they last', () => {
    expect(sameDecisionDuration('24h', '1d')).toBe(true);
    expect(sameDecisionDuration(' 60m', '1h')).toBe(true);
    expect(sameDecisionDuration('4h', '5h')).toBe(false);
    expect(sameDecisionDuration('', '4h')).toBe(false);
    expect(sameDecisionDuration('soon', 'soon')).toBe(false);
  });

  test('adds a default that no preset matches, shortest first', () => {
    expect(decisionDurationPresets()).toEqual(['1h', '4h', '24h', '7d', '30d']);
    expect(decisionDurationPresets('1d')).toEqual(['1h', '4h', '24h', '7d', '30d']);
    expect(decisionDurationPresets('90d')).toEqual(['1h', '4h', '24h', '7d', '30d', '90d']);
    expect(decisionDurationPresets('30m')).toEqual(['30m', '1h', '4h', '24h', '7d', '30d']);
    expect(decisionDurationPresets('broken')).toEqual(['1h', '4h', '24h', '7d', '30d']);
  });

  test('keeps escalated durations at least as long as the default', () => {
    expect(atLeastDecisionDuration('4h', '7d')).toBe('7d');
    expect(atLeastDecisionDuration('30d', '7d')).toBe('30d');
    expect(atLeastDecisionDuration('7d', '7d')).toBe('7d');
    expect(atLeastDecisionDuration('broken', '24h')).toBe('24h');
  });
});
