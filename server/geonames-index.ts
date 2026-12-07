import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const EARTH_RADIUS_KM = 6371;

export interface GeoNamesPlace {
  latitude: number;
  longitude: number;
  name: string;
  region?: string;
  countryCode: string;
  featureCode: string;
}

export type NearbyPlace = GeoNamesPlace & { distanceKm: number };

export interface GeoNamesIndex {
  /** Places within `maxDistanceKm` of the coordinates, nearest first. */
  findNearby: (latitude: number, longitude: number, maxDistanceKm: number, limit: number) => NearbyPlace[];
}

function toRadians(degrees: number): number {
  return degrees * Math.PI / 180;
}

function toDegrees(radians: number): number {
  return radians * 180 / Math.PI;
}

function distanceKm(latitude: number, longitude: number, place: GeoNamesPlace): number {
  const a = Math.sin(toRadians(place.latitude - latitude) / 2) ** 2
    + Math.cos(toRadians(latitude)) * Math.cos(toRadians(place.latitude))
    * Math.sin(toRadians(place.longitude - longitude) / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Key of the one-degree grid cell; columns wrap around the antimeridian. */
function cellKey(row: number, column: number): number {
  return row * 360 + ((column + 180) % 360 + 360) % 360;
}

/** A field cut from a line can keep the whole line in memory; this copies just the field. */
function copyString(value: string): string {
  return Buffer.from(value).toString();
}

async function readTabSeparated(file: string, onRow: (columns: string[]) => void): Promise<void> {
  const input = fs.createReadStream(file, 'utf8');
  // `for await` over the interface rethrows read errors from the stream.
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (line) onRow(line.split('\t'));
  }
}

/**
 * Loads the GeoNames `cities5000` and admin-1 snapshots into a grid of one-degree
 * cells, keeping only the fields that location labels need.
 */
export async function loadGeoNamesIndex(dumpDirectory: string): Promise<GeoNamesIndex> {
  const regions = new Map<string, string>();
  await readTabSeparated(path.join(dumpDirectory, 'admin1_codes', 'admin1CodesASCII.txt'), ([code, name]) => {
    if (code && name) regions.set(code, copyString(name));
  });

  const cells = new Map<number, GeoNamesPlace[]>();
  await readTabSeparated(path.join(dumpDirectory, 'cities5000', 'cities5000.txt'), (columns) => {
    // https://download.geonames.org/export/dump/readme.txt describes the columns.
    const [, name, , , rawLatitude, rawLongitude, , featureCode, countryCode, , admin1Code] = columns;
    const latitude = Number.parseFloat(rawLatitude);
    const longitude = Number.parseFloat(rawLongitude);
    if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return;

    const key = cellKey(Math.floor(latitude), Math.floor(longitude));
    let cell = cells.get(key);
    if (!cell) cells.set(key, cell = []);
    cell.push({
      latitude,
      longitude,
      name: copyString(name),
      region: regions.get(`${countryCode}.${admin1Code}`),
      countryCode: copyString(countryCode || ''),
      featureCode: copyString(featureCode || ''),
    });
  });
  if (cells.size === 0) throw new Error('GeoNames cities5000 snapshot contains no places');

  return {
    findNearby(latitude, longitude, maxDistanceKm, limit) {
      const angle = maxDistanceKm / EARTH_RADIUS_KM;
      const latitudeSpan = toDegrees(angle);
      const ratio = Math.sin(angle) / Math.cos(toRadians(latitude));
      // A circle that reaches a pole covers every longitude.
      const longitudeSpan = Math.abs(latitude) + latitudeSpan >= 90 || ratio >= 1 ? 180 : toDegrees(Math.asin(ratio));
      const firstColumn = Math.floor(longitude - longitudeSpan);
      const columnCount = Math.min(360, Math.floor(longitude + longitudeSpan) - firstColumn + 1);
      const found: NearbyPlace[] = [];

      for (let row = Math.floor(latitude - latitudeSpan); row <= Math.floor(latitude + latitudeSpan); row += 1) {
        for (let offset = 0; offset < columnCount; offset += 1) {
          for (const place of cells.get(cellKey(row, firstColumn + offset)) ?? []) {
            const distance = distanceKm(latitude, longitude, place);
            if (distance <= maxDistanceKm) found.push({ ...place, distanceKm: distance });
          }
        }
      }

      return found.sort((left, right) => left.distanceKm - right.distanceKm).slice(0, limit);
    },
  };
}
