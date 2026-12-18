import type { DashboardAttackLocationDatum } from '../shared/contracts';

export interface DashboardAttackLocationSummary {
  latitudeSum: number;
  longitudeSum: number;
  count: number;
  liveCount: number;
  simulatedCount: number;
}

export type DashboardAttackLocationAccumulator = Map<number, DashboardAttackLocationSummary>;

// A quarter degree is sub-pixel at the dashboard's default world-map scale,
// while collapsing city-level IP geolocation duplicates before they reach the browser.
const LOCATION_GRID_DEGREES = 0.25;
const LATITUDE_BUCKET_OFFSET = 360;
const LONGITUDE_BUCKET_OFFSET = 720;
const LONGITUDE_BUCKET_SPAN = 1441;
// Bound both the response payload and the total number of world-map markers.
export const DASHBOARD_ATTACK_LOCATION_LIMIT = 250;

function locationGridKey(latitudeBucket: number, longitudeBucket: number): number {
  return (latitudeBucket + LATITUDE_BUCKET_OFFSET) * LONGITUDE_BUCKET_SPAN
    + (longitudeBucket + LONGITUDE_BUCKET_OFFSET);
}

function formatLocationGridKey(key: number): string {
  const latPart = Math.floor(key / LONGITUDE_BUCKET_SPAN);
  const lonPart = key - latPart * LONGITUDE_BUCKET_SPAN;
  return `${latPart - LATITUDE_BUCKET_OFFSET}:${lonPart - LONGITUDE_BUCKET_OFFSET}`;
}

export function addDashboardAttackLocationCoords(
  locations: DashboardAttackLocationAccumulator,
  latitude: number | undefined,
  longitude: number | undefined,
  simulated: boolean,
): void {
  if (latitude === undefined || longitude === undefined) return;

  const latitudeBucket = Math.round(latitude / LOCATION_GRID_DEGREES);
  const longitudeBucket = Math.round(longitude / LOCATION_GRID_DEGREES);
  const key = locationGridKey(latitudeBucket, longitudeBucket);
  const current = locations.get(key);
  if (current) {
    current.latitudeSum += latitude;
    current.longitudeSum += longitude;
    current.count += 1;
    if (simulated) current.simulatedCount += 1;
    else current.liveCount += 1;
    return;
  }

  locations.set(key, {
    latitudeSum: latitude,
    longitudeSum: longitude,
    count: 1,
    liveCount: simulated ? 0 : 1,
    simulatedCount: simulated ? 1 : 0,
  });
}

export function addDashboardAttackLocation(
  locations: DashboardAttackLocationAccumulator,
  alert: { latitude?: number; longitude?: number; simulated: boolean },
): void {
  addDashboardAttackLocationCoords(locations, alert.latitude, alert.longitude, alert.simulated);
}

export function dashboardAttackLocationData(
  locations: DashboardAttackLocationAccumulator,
): DashboardAttackLocationDatum[] {
  // Keep only the best markers. Preserve the original string ordering for
  // equal counts, formatting each candidate's grid key at most once.
  const top: Array<{ key: string; summary: DashboardAttackLocationSummary }> = [];
  for (const [gridKey, summary] of locations) {
    const last = top[DASHBOARD_ATTACK_LOCATION_LIMIT - 1];
    if (last && summary.count < last.summary.count) continue;
    const key = formatLocationGridKey(gridKey);
    if (last && summary.count === last.summary.count && key.localeCompare(last.key) >= 0) continue;

    let low = 0;
    let high = top.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const other = top[mid];
      const order = other.summary.count - summary.count || key.localeCompare(other.key);
      if (order < 0) high = mid;
      else low = mid + 1;
    }
    top.splice(low, 0, { key, summary });
    if (top.length > DASHBOARD_ATTACK_LOCATION_LIMIT) top.pop();
  }
  return top.map(({ summary }) => ({
    latitude: Number((summary.latitudeSum / summary.count).toFixed(4)),
    longitude: Number((summary.longitudeSum / summary.count).toFixed(4)),
    count: summary.count,
    liveCount: summary.liveCount,
    simulatedCount: summary.simulatedCount,
  }));
}
