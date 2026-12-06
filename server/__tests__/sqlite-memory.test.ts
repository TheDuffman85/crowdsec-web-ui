import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { CrowdsecDatabase } from '../database';
import { SQLITE_CACHE_KIB } from '../sqlite-memory';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

test('the cache database keeps a small page cache, is not memory-mapped and spills temporary data to files', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sqlite-memory-'));
  directories.push(directory);
  const database = new CrowdsecDatabase({ cachePath: path.join(directory, 'cache.db') });
  try {
    const pragma = (name: string) => Object.values(database.db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0];
    expect(pragma('mmap_size')).toBe(0);
    expect(pragma('temp_store')).toBe(1);
    expect(pragma('cache_size')).toBe(-SQLITE_CACHE_KIB);
  } finally {
    database.close();
  }
});
