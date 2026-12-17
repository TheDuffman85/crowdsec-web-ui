import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { BULK_WAL_AUTOCHECKPOINT_PAGES, CrowdsecDatabase, DEFAULT_WAL_AUTOCHECKPOINT_PAGES } from '../database';
import {
  resolveTempStore,
  SQLITE_BULK_CACHE_KIB,
  SQLITE_CACHE_KIB,
  sqliteBulkPragmas,
  sqliteMemoryPragmas,
} from '../sqlite-memory';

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

test('temporary tables stay in memory when no temporary directory is writable', () => {
  expect(resolveTempStore({ TMPDIR: '/ro' }, () => false)).toBe('MEMORY');
  expect(resolveTempStore({ TMPDIR: '/ro' }, (directory) => directory === '/tmp' || process.platform === 'win32')).toBe('FILE');
  expect(sqliteMemoryPragmas('MEMORY')).toContain('temp_store = MEMORY');
  expect(sqliteMemoryPragmas('FILE')).toContain('temp_store = FILE');
});

test('the bulk profile enlarges the sort cache and keeps temporary data in memory', () => {
  expect(SQLITE_BULK_CACHE_KIB).toBeGreaterThan(SQLITE_CACHE_KIB);
  expect(sqliteBulkPragmas()).toEqual([`cache_size = -${SQLITE_BULK_CACHE_KIB}`, 'temp_store = MEMORY', 'mmap_size = 0']);
});

function openDatabase() {
  const directory = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-sqlite-bulk-'));
  directories.push(directory);
  const database = new CrowdsecDatabase({ cachePath: path.join(directory, 'cache.db') });
  const pragma = (name: string) => Object.values(database.db.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0];
  const cacheSize = () => pragma('cache_size');
  // 1 = FILE, 2 = MEMORY.
  const tempStore = () => pragma('temp_store');
  const walAutocheckpoint = () => pragma('wal_autocheckpoint');
  return { database, cacheSize, tempStore, walAutocheckpoint };
}

test('a bulk import window enlarges the cache, keeps temporary data in memory and checkpoints rarely until the indexes are rebuilt', () => {
  const { database, cacheSize, tempStore, walAutocheckpoint } = openDatabase();
  try {
    expect(cacheSize()).toBe(-SQLITE_CACHE_KIB);
    expect(walAutocheckpoint()).toBe(DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
    const steadyTempStore = tempStore();
    database.beginDeferredSearchIndexUpdates(true);
    expect(cacheSize()).toBe(-SQLITE_BULK_CACHE_KIB);
    expect(tempStore()).toBe(2);
    expect(walAutocheckpoint()).toBe(BULK_WAL_AUTOCHECKPOINT_PAGES);
    database.refreshDecisionDuplicateFlags(new Date().toISOString(), false, undefined, { initialSync: true });
    expect(cacheSize()).toBe(-SQLITE_BULK_CACHE_KIB);
    expect(tempStore()).toBe(2);
    const phases: string[] = [];
    database.rebuildSearchIndexes(undefined, (phase) => phases.push(phase));
    expect(phases[0]).toBe('checkpointing the write-ahead log');
    expect(cacheSize()).toBe(-SQLITE_CACHE_KIB);
    expect(tempStore()).toBe(steadyTempStore);
    expect(walAutocheckpoint()).toBe(DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
  } finally {
    database.close();
  }
});

test('the steady cache is restored when the rebuild throws', () => {
  const { database, cacheSize } = openDatabase();
  try {
    database.beginDeferredSearchIndexUpdates(true);
    expect(cacheSize()).toBe(-SQLITE_BULK_CACHE_KIB);
    expect(() => database.rebuildSearchIndexes({} as never)).toThrow();
    expect(cacheSize()).toBe(-SQLITE_CACHE_KIB);
  } finally {
    database.close();
  }
});

test('an initial duplicate refresh outside a window uses the bulk cache only while it runs', () => {
  const { database, cacheSize } = openDatabase();
  try {
    const original = (database as unknown as { refreshDecisionDuplicateFlagsNow: (...args: unknown[]) => number }).refreshDecisionDuplicateFlagsNow;
    let duringRefresh = 0;
    (database as unknown as Record<string, unknown>).refreshDecisionDuplicateFlagsNow = function (this: unknown, ...args: unknown[]) {
      duringRefresh = cacheSize();
      return original.apply(this, args);
    };
    database.refreshDecisionDuplicateFlags(new Date().toISOString(), false, undefined, { initialSync: true });
    expect(duringRefresh).toBe(-SQLITE_BULK_CACHE_KIB);
    expect(cacheSize()).toBe(-SQLITE_CACHE_KIB);
  } finally {
    database.close();
  }
});
