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

/** Haversine half-chord squared; monotonic with great-circle distance on [0, 1]. */
function haversineA(
  latitude: number,
  longitude: number,
  cosLatitude: number,
  placeLatitude: number,
  placeLongitude: number,
  cosPlaceLatitude: number,
): number {
  const sinLat = Math.sin(toRadians(placeLatitude - latitude) / 2);
  const sinLon = Math.sin(toRadians(placeLongitude - longitude) / 2);
  return sinLat * sinLat + cosLatitude * cosPlaceLatitude * sinLon * sinLon;
}

function haversineDistanceKm(a: number): number {
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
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

function internCode(table: string[], ids: Map<string, number>, raw: string): number {
  let id = ids.get(raw);
  if (id === undefined) {
    id = table.push(copyString(raw)) - 1;
    ids.set(raw, id);
  }
  return id;
}

/**
 * Loads the GeoNames `cities5000` and admin-1 snapshots into a grid of one-degree
 * cells backed by flat typed arrays, keeping only the fields that location labels need.
 */
export async function loadGeoNamesIndex(dumpDirectory: string): Promise<GeoNamesIndex> {
  const regionTable: Array<string | undefined> = [undefined];
  const regionIdsByCode = new Map<string, number>();
  await readTabSeparated(path.join(dumpDirectory, 'admin1_codes', 'admin1CodesASCII.txt'), ([code, name]) => {
    if (code && name) {
      const id = regionTable.push(copyString(name)) - 1;
      regionIdsByCode.set(code, id);
    }
  });

  const countryTable: string[] = [];
  const countryIdsByCode = new Map<string, number>();
  const featureTable: string[] = [];
  const featureIdsByCode = new Map<string, number>();

  // Temporary per-cell index lists (indices into the parallel arrays below)
  // are compacted into contiguous CSR ranges once the file is read.
  const cellLists = new Map<number, number[]>();
  const rawNames: string[] = [];
  const rawLats: number[] = [];
  const rawLons: number[] = [];
  const rawRegionIds: number[] = [];
  const rawCountryIds: number[] = [];
  const rawFeatureIds: number[] = [];

  await readTabSeparated(path.join(dumpDirectory, 'cities5000', 'cities5000.txt'), (columns) => {
    // https://download.geonames.org/export/dump/readme.txt describes the columns.
    const [, name, , , rawLatitude, rawLongitude, , featureCode, countryCode, , admin1Code] = columns;
    const latitude = Number.parseFloat(rawLatitude);
    const longitude = Number.parseFloat(rawLongitude);
    if (!name || !Number.isFinite(latitude) || !Number.isFinite(longitude)) return;

    const index = rawNames.length;
    rawNames.push(copyString(name));
    rawLats.push(latitude);
    rawLons.push(longitude);
    rawRegionIds.push(regionIdsByCode.get(`${countryCode}.${admin1Code}`) ?? 0);
    rawCountryIds.push(internCode(countryTable, countryIdsByCode, countryCode || ''));
    rawFeatureIds.push(internCode(featureTable, featureIdsByCode, featureCode || ''));

    const key = cellKey(Math.floor(latitude), Math.floor(longitude));
    let list = cellLists.get(key);
    if (!list) cellLists.set(key, list = []);
    list.push(index);
  });

  const count = rawNames.length;
  if (count === 0) throw new Error('GeoNames cities5000 snapshot contains no places');

  // Compact places in cell order so each cell scans a contiguous slice of typed arrays.
  const names = new Array<string>(count);
  const latitudes = new Float64Array(count);
  const longitudes = new Float64Array(count);
  const cosLatitudes = new Float64Array(count);
  const regionIds = regionTable.length <= 65_536 ? new Uint16Array(count) : new Int32Array(count);
  const countryIds = countryTable.length <= 256 ? new Uint8Array(count) : new Uint16Array(count);
  const featureIds = featureTable.length <= 256 ? new Uint8Array(count) : new Uint16Array(count);
  const cellStart = new Int32Array(cellLists.size);
  const cellEnd = new Int32Array(cellLists.size);
  const cellIndexByKey = new Map<number, number>();

  let cursor = 0;
  let cellSlot = 0;
  for (const [key, indices] of cellLists) {
    cellIndexByKey.set(key, cellSlot);
    cellStart[cellSlot] = cursor;
    for (let i = 0; i < indices.length; i += 1) {
      const src = indices[i];
      names[cursor] = rawNames[src];
      const lat = rawLats[src];
      latitudes[cursor] = lat;
      longitudes[cursor] = rawLons[src];
      cosLatitudes[cursor] = Math.cos(toRadians(lat));
      regionIds[cursor] = rawRegionIds[src];
      countryIds[cursor] = rawCountryIds[src];
      featureIds[cursor] = rawFeatureIds[src];
      cursor += 1;
    }
    cellEnd[cellSlot] = cursor;
    cellSlot += 1;
  }

  return {
    findNearby(latitude, longitude, maxDistanceKm, limit) {
      if (limit <= 0) return [];
      const angle = maxDistanceKm / EARTH_RADIUS_KM;
      const maxA = Math.sin(angle / 2) ** 2;
      const latitudeSpan = toDegrees(angle);
      const cosLatitude = Math.cos(toRadians(latitude));
      const ratio = Math.sin(angle) / cosLatitude;
      // A circle that reaches a pole covers every longitude.
      const longitudeSpan = Math.abs(latitude) + latitudeSpan >= 90 || ratio >= 1 ? 180 : toDegrees(Math.asin(ratio));
      const firstColumn = Math.floor(longitude - longitudeSpan);
      const columnCount = Math.min(360, Math.floor(longitude + longitudeSpan) - firstColumn + 1);
      // Nearest first; a place only passes strictly farther ones, so equal
      // distances keep the cell order, as a stable sort of every match would.
      const nearestIndex: number[] = [];
      const nearestA: number[] = [];

      const rowEnd = Math.floor(latitude + latitudeSpan);
      for (let row = Math.floor(latitude - latitudeSpan); row <= rowEnd; row += 1) {
        for (let offset = 0; offset < columnCount; offset += 1) {
          const slot = cellIndexByKey.get(cellKey(row, firstColumn + offset));
          if (slot === undefined) continue;
          const start = cellStart[slot];
          const end = cellEnd[slot];
          for (let index = start; index < end; index += 1) {
            const placeLat = latitudes[index];
            // A place farther away in latitude alone is out of range.
            if (Math.abs(placeLat - latitude) > latitudeSpan) continue;
            const a = haversineA(latitude, longitude, cosLatitude, placeLat, longitudes[index], cosLatitudes[index]);
            if (a > maxA) continue;
            if (nearestA.length === limit && a >= nearestA[limit - 1]) continue;
            let position = nearestA.length;
            while (position > 0 && nearestA[position - 1] > a) position -= 1;
            nearestIndex.splice(position, 0, index);
            nearestA.splice(position, 0, a);
            if (nearestA.length > limit) {
              nearestIndex.pop();
              nearestA.pop();
            }
          }
        }
      }

      const results: NearbyPlace[] = new Array(nearestIndex.length);
      for (let i = 0; i < nearestIndex.length; i += 1) {
        const index = nearestIndex[i];
        results[i] = {
          latitude: latitudes[index],
          longitude: longitudes[index],
          name: names[index],
          region: regionTable[regionIds[index]],
          countryCode: countryTable[countryIds[index]],
          featureCode: featureTable[featureIds[index]],
          distanceKm: haversineDistanceKm(nearestA[i]),
        };
      }
      return results;
    },
  };
}
