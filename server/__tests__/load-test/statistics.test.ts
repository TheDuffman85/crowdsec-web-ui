import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  STATISTICS_DATABASE_FILE,
  measureLegacyPlaceholderMigration,
  seedStatisticsArchive,
  simulateLegacyPlaceholderArchive,
} from '../../../scripts/load-test-statistics';
import { StatisticsStore } from '../../statistics-store';

const DAY_MS = 86_400_000;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function seed(placeholderAlertRatio: number) {
  const dbDir = mkdtempSync(path.join(tmpdir(), 'load-test-statistics-'));
  dirs.push(dbDir);
  const nowMs = Date.parse('2026-06-30T12:00:00.000Z');
  const archive = seedStatisticsArchive({
    dbDir, instanceId: 'default', seed: 1337, nowMs, historyDays: 20, cacheStartMs: nowMs - 10 * DAY_MS,
    dailyAlerts: 200, retentionDays: 90, placeholderAlertRatio, log: () => {},
  });
  return { dbDir, nowMs, archive };
}

function countPlaceholderCells(dbDir: string): number {
  const store = new StatisticsStore(path.join(dbDir, STATISTICS_DATABASE_FILE));
  try {
    return (store.db.prepare("SELECT COUNT(*) AS n FROM cells WHERE ip IN ('0.0.0.0', '::')").get() as { n: number }).n;
  } finally {
    store.close();
  }
}

describe('load-test statistics archive with blocklist placeholder sources', () => {
  test('archives importer batches without an IP and only when requested', () => {
    expect(seed(0).archive.placeholderAlerts).toBe(0);

    const { dbDir, nowMs, archive } = seed(0.3);
    expect(archive.placeholderAlerts).toBeGreaterThan(archive.alerts * 0.2);
    expect(archive.placeholderAlerts).toBeLessThan(archive.alerts * 0.4);
    expect(countPlaceholderCells(dbDir)).toBe(0);

    const store = new StatisticsStore(path.join(dbDir, STATISTICS_DATABASE_FILE));
    try {
      const result = store.query({ from: '2026-06-10', to: '2026-06-20', instance: 'all', simulation: 'all', limit: 50 }, 90, ['default'], nowMs);
      expect(result.decisionOrigins).toEqual(expect.arrayContaining([expect.objectContaining({ label: 'cscli-import' })]));
      for (const row of result.scenarios.filter((scenario) => scenario.label.startsWith('external/blocklist'))) {
        expect(row.remediations).toBe(0);
      }
    } finally {
      store.close();
    }
  });

  test('stores placeholders like older versions so the next open migrates them', () => {
    const { dbDir } = seed(0.3);
    const legacy = simulateLegacyPlaceholderArchive(dbDir);
    expect(legacy.cells).toBeGreaterThan(0);

    // Timed on a copy: the archive itself still waits for the server.
    const migration = measureLegacyPlaceholderMigration(dbDir);
    expect(migration.remaining).toBe(0);
    // Read without the store, whose open would run the migration.
    const db = new Database(path.join(dbDir, STATISTICS_DATABASE_FILE), { readonly: true });
    const reopened = (db.prepare("SELECT COUNT(*) AS n FROM cells WHERE ip = '0.0.0.0'").get() as { n: number }).n;
    db.close();
    expect(reopened).toBe(legacy.cells);

    expect(countPlaceholderCells(dbDir)).toBe(0);
  });
});
