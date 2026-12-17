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

/** Haversine distance; the cosines of both latitudes are computed once by the caller. */
function distanceKm(
  latitude: number,
  longitude: number,
  cosLatitude: number,
  place: GeoNamesPlace,
  cosPlaceLatitude: number,
): number {
  const a = Math.sin(toRadians(place.latitude - latitude) / 2) ** 2
    + cosLatitude * cosPlaceLatitude
    * Math.sin(toRadians(place.longitude - longitude) / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Places of one grid cell, with the cosine of each latitude kept beside it. */
interface GeoNamesCell {
  places: GeoNamesPlace[];
  cosLatitudes: number[];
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

  const cells = new Map<number, GeoNamesCell>();
  await readTabSeparated(path.join(dumpDirectory, 'cities5000', 'cities5000.txt'), (columns) => {
    // https://download.geonames.org/export/dump/readme.txt describes the columns.
    const [, name, , , rawLatitude, rawLongitude, , featureCode, countryCode, , admin1Code] = columns;
    const latitude = Number.parseFloat(rawLatitude);
    const longitude = Number.parseFloat(rawLongitude);
    if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return;

    const key = cellKey(Math.floor(latitude), Math.floor(longitude));
    let cell = cells.get(key);
    if (!cell) cells.set(key, cell = { places: [], cosLatitudes: [] });
    cell.places.push({
      latitude,
      longitude,
      name: copyString(name),
      region: regions.get(`${countryCode}.${admin1Code}`),
      countryCode: copyString(countryCode || ''),
      featureCode: copyString(featureCode || ''),
    });
    cell.cosLatitudes.push(Math.cos(toRadians(latitude)));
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
      const cosLatitude = Math.cos(toRadians(latitude));
      // Nearest first; a place only passes strictly farther ones, so equal
      // distances keep the cell order, as a stable sort of every match would.
      const nearest: Array<{ place: GeoNamesPlace; distance: number }> = [];

      for (let row = Math.floor(latitude - latitudeSpan); row <= Math.floor(latitude + latitudeSpan); row += 1) {
        for (let offset = 0; offset < columnCount; offset += 1) {
          const cell = cells.get(cellKey(row, firstColumn + offset));
          if (!cell) continue;
          const { places, cosLatitudes } = cell;
          for (let index = 0; index < places.length; index += 1) {
            const place = places[index];
            // A place farther away in latitude alone is out of range.
            if (Math.abs(place.latitude - latitude) > latitudeSpan) continue;
            const distance = distanceKm(latitude, longitude, cosLatitude, place, cosLatitudes[index]);
            if (distance > maxDistanceKm) continue;
            if (nearest.length === limit && distance >= nearest[limit - 1].distance) continue;
            let position = nearest.length;
            while (position > 0 && nearest[position - 1].distance > distance) position -= 1;
            nearest.splice(position, 0, { place, distance });
            if (nearest.length > limit) nearest.pop();
          }
        }
      }

      return nearest.map(({ place, distance }) => ({ ...place, distanceKm: distance }));
    },
  };
}
