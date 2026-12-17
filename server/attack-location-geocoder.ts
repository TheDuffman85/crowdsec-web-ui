import fs from 'node:fs';
import path from 'node:path';
import { makeGeoNamesSnapshotsImmutable } from '../scripts/geonames-snapshot.mjs';
import { loadGeoNamesIndex, type GeoNamesIndex } from './geonames-index';
export const ATTACK_LOCATION_MAX_DISTANCE_KM = 100;
const ATTACK_LOCATION_CANDIDATE_LIMIT = 10;

export interface CoordinateLocation {
  latitude: number;
  longitude: number;
  city?: string;
  region?: string;
  countryCode?: string;
}

export interface AttackLocationResolver {
  resolve: <T extends CoordinateLocation>(locations: T[]) => Promise<Array<T & CoordinateLocation>>;
}

interface CreateAttackLocationResolverOptions {
  dumpDirectory: string;
  loadIndex?: (dumpDirectory: string) => Promise<GeoNamesIndex>;
  maxDistanceKm?: number;
  dataAvailable?: () => boolean;
  warn?: (message: string) => void;
  timeoutMs?: number;
}

function hasImmutableDumpFile(dumpDirectory: string, subdirectory: string, basename: string): boolean {
  try {
    return fs.statSync(path.join(dumpDirectory, subdirectory, `${basename}.txt`)).isFile();
  } catch {
    return false;
  }
}

export function hasGeoNamesAttackLocationData(dumpDirectory: string): boolean {
  return hasImmutableDumpFile(dumpDirectory, 'cities5000', 'cities5000')
    && hasImmutableDumpFile(dumpDirectory, 'admin1_codes', 'admin1CodesASCII');
}

function prepareGeoNamesAttackLocationData(dumpDirectory: string): boolean {
  if (hasGeoNamesAttackLocationData(dumpDirectory)) return true;

  try {
    // Releases before the immutable-snapshot migration left valid downloads
    // under dated filenames. Promote those files locally so upgrades keep
    // location labels without letting the geocoder refresh data at runtime.
    makeGeoNamesSnapshotsImmutable(dumpDirectory);
  } catch {
    return false;
  }

  return hasGeoNamesAttackLocationData(dumpDirectory);
}

function normalizeText(value: string | undefined): string | undefined {
  return value?.trim() || undefined;
}

function normalizeCountryCode(value: string): string | undefined {
  const normalized = normalizeText(value)?.toUpperCase();
  return normalized && /^[A-Z]{2}$/.test(normalized) ? normalized : undefined;
}

export function createAttackLocationResolver(
  options: CreateAttackLocationResolverOptions,
): AttackLocationResolver {
  const loadIndex = options.loadIndex || loadGeoNamesIndex;
  const maxDistanceKm = options.maxDistanceKm ?? ATTACK_LOCATION_MAX_DISTANCE_KM;
  const dataAvailable = options.dataAvailable || (() => prepareGeoNamesAttackLocationData(options.dumpDirectory));
  const warn = options.warn || ((message: string) => console.warn(message));
  let initialization: Promise<void> | null = null;
  let index: GeoNamesIndex | null = null;
  const timeoutMs = options.timeoutMs ?? 30_000;
  let warned = false;

  function withDeadline(label: string, operation: Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs}ms timeout`)), timeoutMs);
      operation.then(resolve, reject).finally(() => clearTimeout(timeout));
    });
  }

  function warnOnce(message: string): void {
    if (warned) return;
    warned = true;
    warn(message);
  }

  async function initialize(): Promise<GeoNamesIndex> {
    // A slow load can still become usable later, without starting a second one.
    initialization ??= withDeadline('GeoNames initialization', loadIndex(options.dumpDirectory).then((loaded) => {
      index = loaded;
    }));
    if (!index) await initialization;
    return index!;
  }

  return {
    async resolve<T extends CoordinateLocation>(locations: T[]): Promise<Array<T & CoordinateLocation>> {
      if (locations.length === 0) return locations;
      if (!dataAvailable()) {
        warnOnce(
          `GeoNames attack-location data is unavailable in ${options.dumpDirectory}; `
          + 'marker popups will show coordinates only. Run "pnpm geocoder:data" to download it.',
        );
        return locations;
      }

      try {
        const places = await initialize();
        return locations.map((location) => {
          const candidates = places.findNearby(
            location.latitude,
            location.longitude,
            maxDistanceKm,
            ATTACK_LOCATION_CANDIDATE_LIMIT,
          );
          // Prefer a city over a nearer neighborhood (PPLX) record.
          const nearest = candidates.find((candidate) => candidate.featureCode !== 'PPLX') || candidates[0];
          if (!nearest) return location;

          return {
            ...location,
            city: normalizeText(nearest.name),
            region: normalizeText(nearest.region),
            countryCode: normalizeCountryCode(nearest.countryCode),
          };
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        warnOnce(`GeoNames attack-location lookup failed: ${reason}`);
        return locations;
      }
    },
  };
}
