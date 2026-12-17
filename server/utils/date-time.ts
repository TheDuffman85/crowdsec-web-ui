import type { DateFormat, TimeFormat } from '../config';
import { formatCustomDate } from '../../shared/date-format';

const TIMESTAMP_KEYS = new Set([
  'timestamp',
  'expiration',
  'offline_since',
  'last_check',
]);
const DATE_TIME_KEY_FORMATTER_CACHE_MAX_ENTRIES = 32;
const dateTimeKeyFormatters = new Map<string, Intl.DateTimeFormat>();
const timeZoneOffsetFormatters = new Map<string, Intl.DateTimeFormat>();

function getCachedFormatter(
  cache: Map<string, Intl.DateTimeFormat>,
  key: string,
  options: Intl.DateTimeFormatOptions,
): Intl.DateTimeFormat {
  const cached = cache.get(key);
  if (cached) {
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }

  const formatter = new Intl.DateTimeFormat('en', options);
  cache.set(key, formatter);
  if (cache.size > DATE_TIME_KEY_FORMATTER_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey) cache.delete(oldestKey);
  }
  return formatter;
}

function readPositiveDigits(value: string, start: number, count: number): number {
  let result = 0;
  for (let offset = 0; offset < count; offset += 1) {
    const digit = value.charCodeAt(start + offset) - 48;
    if (digit < 0 || digit > 9) return -1;
    result = result * 10 + digit;
  }
  return result;
}

/** Fast check for canonical `YYYY-MM-DDTHH:MM:SS.sssZ` strings so already-normalized timestamps skip Date allocation. */
function isCanonicalIsoTimestamp(value: string): boolean {
  if (
    value.length !== 24
    || value.charCodeAt(23) !== 90
    || value.charCodeAt(10) !== 84
    || value.charCodeAt(19) !== 46
    || value.charCodeAt(4) !== 45
    || value.charCodeAt(7) !== 45
    || value.charCodeAt(13) !== 58
    || value.charCodeAt(16) !== 58
  ) {
    return false;
  }
  const year = readPositiveDigits(value, 0, 4);
  const month = readPositiveDigits(value, 5, 2);
  const day = readPositiveDigits(value, 8, 2);
  const hour = readPositiveDigits(value, 11, 2);
  const minute = readPositiveDigits(value, 14, 2);
  const second = readPositiveDigits(value, 17, 2);
  const ms = readPositiveDigits(value, 20, 3);
  if (
    year < 0
    || month < 1 || month > 12
    || day < 1
    || hour < 0 || hour > 23
    || minute < 0 || minute > 59
    || second < 0 || second > 59
    || ms < 0
  ) {
    return false;
  }
  const maxDay = month === 2
    ? ((year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28)
    : (month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31);
  return day <= maxDay;
}

export function normalizeIsoTimestamp(value: string): string {
  if (isCanonicalIsoTimestamp(value)) return value;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : value;
}

function isTimestampKey(key: string): boolean {
  return TIMESTAMP_KEYS.has(key) || key.endsWith('_at') || key.endsWith('At');
}

export function normalizeTimestampJson(rawData: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData) as unknown;
  } catch {
    return rawData;
  }

  let changed = false;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== 'object') return;

    for (const [key, entry] of Object.entries(value)) {
      if (isTimestampKey(key) && typeof entry === 'string') {
        const normalized = normalizeIsoTimestamp(entry);
        if (normalized !== entry) {
          (value as Record<string, unknown>)[key] = normalized;
          changed = true;
        }
      } else if (entry && typeof entry === 'object') {
        visit(entry);
      }
    }
  };

  visit(parsed);
  return changed ? JSON.stringify(parsed) : rawData;
}

export const normalizeCrowdsecTimestampJson = normalizeTimestampJson;

export function getHour12(timeFormat: TimeFormat): boolean | undefined {
  if (timeFormat === '12h') return true;
  if (timeFormat === '24h') return false;
  return undefined;
}

export function formatDateTime(
  date: Date,
  timeZone: string | null,
  timeFormat: TimeFormat,
  dateFormat: DateFormat = 'browser',
): string {
  const options: Intl.DateTimeFormatOptions = {
    ...(timeZone ? { timeZone } : {}),
    ...(timeFormat === 'browser' ? {} : { hour12: getHour12(timeFormat) }),
  };
  if (dateFormat === 'browser') return date.toLocaleString(undefined, options);
  return `${formatCustomDate(date, dateFormat, timeZone)}, ${date.toLocaleTimeString(undefined, options)}`;
}

export function getDateTimeKeyFromTimestamp(
  timestamp: number,
  includeHour: boolean,
  timezoneOffsetMinutes: number,
  timeZone: string | null = null,
): string {
  if (timeZone) {
    const formatterKey = `${timeZone}\u0000${includeHour ? 'hour' : 'day'}`;
    const parts = getCachedFormatter(dateTimeKeyFormatters, formatterKey, {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      ...(includeHour ? { hour: '2-digit' as const, hourCycle: 'h23' as const } : {}),
    }).formatToParts(timestamp);
    let year = '';
    let month = '';
    let day = '';
    let hour = '';
    for (const part of parts) {
      if (part.type === 'year') year = part.value;
      else if (part.type === 'month') month = part.value;
      else if (part.type === 'day') day = part.value;
      else if (part.type === 'hour') hour = part.value;
    }
    const dateKey = `${year}-${month}-${day}`;
    return includeHour ? `${dateKey}T${hour}` : dateKey;
  }

  const localDate = new Date(timestamp - timezoneOffsetMinutes * 60_000);
  const year = localDate.getUTCFullYear();
  const month = String(localDate.getUTCMonth() + 1).padStart(2, '0');
  const day = String(localDate.getUTCDate()).padStart(2, '0');
  return includeHour
    ? `${year}-${month}-${day}T${String(localDate.getUTCHours()).padStart(2, '0')}`
    : `${year}-${month}-${day}`;
}

export function getDateTimeKey(
  isoString: string,
  includeHour: boolean,
  timezoneOffsetMinutes: number,
  timeZone: string | null = null,
): string {
  return getDateTimeKeyFromTimestamp(Date.parse(isoString), includeHour, timezoneOffsetMinutes, timeZone);
}

export function getTimeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = getCachedFormatter(timeZoneOffsetFormatters, timeZone, {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((entry) => entry.type === type)?.value || 0);
  const representedAsUtc = Date.UTC(part('year'), part('month') - 1, part('day'), part('hour'), part('minute'), part('second'));
  return representedAsUtc - Math.floor(date.getTime() / 1_000) * 1_000;
}

function parseWallDateTimeKey(key: string): number {
  const [datePart, timePart] = key.split('T');
  const [year, month, day] = datePart.split('-').map(Number);
  return Date.UTC(year, month - 1, day, Number(timePart || 0), 0, 0, 0);
}

export function zonedDateTimeKeyToDate(key: string, timeZone: string): Date {
  const wallTime = parseWallDateTimeKey(key);
  let instant = new Date(wallTime);
  for (let iteration = 0; iteration < 3; iteration += 1) {
    instant = new Date(wallTime - getTimeZoneOffsetMs(instant, timeZone));
  }
  return instant;
}

export function getZonedHourlyBucketKeys(startKey: string, endKey: string, timeZone: string): string[] {
  const end = zonedDateTimeKeyToDate(endKey, timeZone);
  let cursor = zonedDateTimeKeyToDate(startKey, timeZone);
  const keys: string[] = [];

  while (cursor <= end) {
    const key = getDateTimeKey(cursor.toISOString(), true, 0, timeZone);
    if (keys[keys.length - 1] !== key && key >= startKey && key <= endKey) {
      keys.push(key);
    }
    cursor = new Date(cursor.getTime() + 60 * 60 * 1_000);
  }

  return keys;
}
