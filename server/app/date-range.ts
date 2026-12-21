import { parseSearchDateValue, type SearchDateOptions } from '../../shared/search';

type DateFilters = SearchDateOptions & { dateStart: string; dateEnd: string };

/** Inclusive millisecond bounds for both SQLite timestamps and dashboard rows. */
export function resolveDateRange(filters: DateFilters) {
  const start = parseSearchDateValue(filters.dateStart, filters);
  const end = parseSearchDateValue(filters.dateEnd, filters);
  if ((filters.dateStart && !start) || (filters.dateEnd && !end)) {
    return { start: Infinity, end: -Infinity };
  }
  return {
    start: start?.start ?? -Infinity,
    // Day and hour keys cover a complete bucket. Instants are already inclusive.
    end: end ? end.end - (end.precision === 'instant' ? 0 : 1) : Infinity,
  };
}

export function matchesDateRange(isoString: string, filters: DateFilters): boolean {
  if (!filters.dateStart && !filters.dateEnd) return true;
  const { start, end } = resolveDateRange(filters);
  const timestamp = Date.parse(isoString);
  return timestamp >= start && timestamp <= end;
}
