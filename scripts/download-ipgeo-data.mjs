// Downloads the DB-IP Lite IP-to-City and IP-to-ASN databases (MMDB format).
// They are licensed under CC BY 4.0, which allows bundling them with the
// image as long as DB-IP is credited: https://db-ip.com
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

const IP_GEO_DATABASES = [
  { edition: 'dbip-city-lite', file: 'dbip-city-lite.mmdb' },
  { edition: 'dbip-asn-lite', file: 'dbip-asn-lite.mmdb' },
];

const MMDB_METADATA_MARKER = Buffer.from([0xab, 0xcd, 0xef, ...Buffer.from('MaxMind.com')]);

function month(offset) {
  const date = new Date();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() - offset);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}`;
}

async function download(edition, target) {
  // A month's release appears early in that month, so the previous one is the fallback.
  const errors = [];
  for (const candidate of [month(0), month(1)]) {
    const url = `https://download.db-ip.com/free/${edition}-${candidate}.mmdb.gz`;
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      errors.push(`${url}: HTTP ${response.status}`);
      continue;
    }
    const temporary = `${target}.download`;
    try {
      await pipeline(Readable.fromWeb(response.body), createGunzip(), fs.createWriteStream(temporary));
      const contents = fs.readFileSync(temporary);
      if (contents.lastIndexOf(MMDB_METADATA_MARKER) === -1) {
        throw new Error('the download is not an MMDB database');
      }
      fs.renameSync(temporary, target);
      return candidate;
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`Could not download ${edition}:\n  ${errors.join('\n  ')}`);
}

async function main() {
  const directory = path.resolve(process.env.IPGEO_DIR || process.argv[2] || 'ipgeo');
  fs.mkdirSync(directory, { recursive: true });
  for (const { edition, file } of IP_GEO_DATABASES) {
    console.log(`Downloading ${edition} to ${directory}...`);
    const release = await download(edition, path.join(directory, file));
    console.log(`${edition} ${release} is ready.`);
  }
  fs.writeFileSync(
    path.join(directory, 'ATTRIBUTION.txt'),
    'IP geolocation by DB-IP (https://db-ip.com), licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/).\n',
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
