import fs from 'node:fs';
import path from 'node:path';

const snapshots = [
  { directory: 'cities5000', basename: 'cities5000' },
  { directory: 'admin1_codes', basename: 'admin1CodesASCII' },
];

export function makeGeoNamesSnapshotsImmutable(dumpDirectory) {
  for (const { directory, basename } of snapshots) {
    const directoryPath = path.join(dumpDirectory, directory);
    const stablePath = path.join(directoryPath, `${basename}.txt`);
    if (fs.existsSync(stablePath)) continue;

    const datedPattern = new RegExp(`^${basename}_\\d{4}-\\d{2}-\\d{2}\\.txt$`);
    const datedFilename = fs.readdirSync(directoryPath)
      .filter((filename) => datedPattern.test(filename))
      .sort()
      .at(-1);
    if (!datedFilename) {
      throw new Error(`Downloaded GeoNames snapshot is missing for ${basename}`);
    }

    fs.renameSync(path.join(directoryPath, datedFilename), stablePath);
  }
}

// Columns that server/geonames-index.ts reads, by position in the GeoNames files:
// https://download.geonames.org/export/dump/readme.txt
const usedColumns = [
  // name, latitude, longitude, feature code, country code, admin-1 code
  { directory: 'cities5000', basename: 'cities5000', columns: [1, 4, 5, 7, 8, 10] },
  // code, name
  { directory: 'admin1_codes', basename: 'admin1CodesASCII', columns: [0, 1] },
];

/**
 * Empties the columns the app does not read, such as the alternate names that make up
 * most of the file, and drops the ones after the last used column. The others keep
 * their position, so original GeoNames files and compacted ones are read alike.
 */
export function compactGeoNamesSnapshots(dumpDirectory) {
  for (const { directory, basename, columns } of usedColumns) {
    const file = path.join(dumpDirectory, directory, `${basename}.txt`);
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => {
      const values = line.split('\t');
      return Array.from({ length: columns.at(-1) + 1 }, (_, index) => (
        columns.includes(index) ? values[index] ?? '' : ''
      )).join('\t');
    });
    const temporary = `${file}.compact`;
    fs.writeFileSync(temporary, `${lines.join('\n')}\n`);
    fs.renameSync(temporary, file);
  }
}
