const GO_DURATION_UNITS_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  'µs': 1e-3, // U+00B5 micro sign
  'μs': 1e-3, // U+03BC Greek mu
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};

// Multi-letter units must precede `m`/`s` so `500ms` is not read as `500m`.
const GO_DURATION_SEGMENT = String.raw`(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)`;
const GO_DURATION_PATTERN = new RegExp(String.raw`^[+-]?(?:${GO_DURATION_SEGMENT})+$`);

/**
 * Parses a Go `time.Duration` string (e.g. `7h59m58.834035703s`, `500ms`, `-5m`)
 * into milliseconds. Returns 0 for empty or malformed input.
 */
export function parseGoDuration(value: string | undefined | null): number {
  if (!value) return 0;

  const source = value.trim();
  if (source === '0') return 0;
  if (!GO_DURATION_PATTERN.test(source)) return 0;

  let totalMs = 0;
  for (const [, amount, unit] of source.matchAll(new RegExp(GO_DURATION_SEGMENT, 'g'))) {
    totalMs += Number.parseFloat(amount) * GO_DURATION_UNITS_MS[unit];
  }

  const rounded = Math.round(totalMs);
  return source.startsWith('-') ? -rounded : rounded;
}

export function toDuration(timestampMs: number, nowMs = Date.now()): string {
  const diffMs = nowMs - timestampMs;
  const hours = Math.floor(diffMs / 3_600_000);
  const minutes = Math.floor((diffMs % 3_600_000) / 60_000);
  const seconds = Math.floor((diffMs % 60_000) / 1_000);
  return `${hours}h${minutes}m${seconds}s`;
}
