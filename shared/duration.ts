const DURATION_UNITS_MS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export const DECISION_EXPIRY_WINDOWS = ['15m', '1h', '24h', '7d'] as const;
export type DecisionExpiryWindow = typeof DECISION_EXPIRY_WINDOWS[number];

export function getDecisionExpiryWindow(value: string | null | undefined): DecisionExpiryWindow | undefined {
  return DECISION_EXPIRY_WINDOWS.find((window) => window === value);
}

/** Parses a whole-number duration such as `500ms`, `30s`, `5m`, `1h` or `7d`; returns null when invalid. */
export function parseDurationMs(value: string): number | null {
  const match = /^(\d+)(ms|[smhd])$/.exec(value.toLowerCase());
  return match ? Number.parseInt(match[1], 10) * DURATION_UNITS_MS[match[2]] : null;
}
