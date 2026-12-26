import fs from 'node:fs';
import path from 'node:path';
import localReverseGeocoder from 'local-reverse-geocoder';
import { compactGeoNamesSnapshots, makeGeoNamesSnapshotsImmutable } from './geonames-snapshot.mjs';

const dumpDirectory = path.resolve(
  process.env.GEONAMES_DUMP_DIR || process.argv[2] || 'geonames',
);

console.log(`Downloading GeoNames cities5000 data to ${dumpDirectory}...`);

localReverseGeocoder.init(
  {
    dumpDirectory,
    citiesFileOverride: 'cities5000',
    load: {
      admin1: true,
      admin2: false,
      admin3And4: false,
      alternateNames: false,
    },
  },
  () => {
    try {
      makeGeoNamesSnapshotsImmutable(dumpDirectory);
      compactGeoNamesSnapshots(dumpDirectory);
      fs.writeFileSync(
        path.join(dumpDirectory, 'ATTRIBUTION.txt'),
        'Place names by GeoNames (https://www.geonames.org), licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).\n'
        + 'Changes: columns that CrowdSec Web UI does not use were removed.\n',
      );
      console.log('Immutable GeoNames cities5000 snapshot is ready.');
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  },
);
