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
  statisticsAlertShape,
  statisticsBotDetectionAlert,
  statisticsScenarioBans,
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

describe('load-test statistics bot detection', () => {
  const nowMs = Date.parse('2026-06-30T12:00:00.000Z');
  const shapes = (daysAgo: number) => Array.from({ length: 4_000 }, (_, index) => {
    const createdAt = new Date(nowMs - daysAgo * DAY_MS).toISOString();
    return { index, createdAt, shape: statisticsAlertShape(index, Date.parse(createdAt), nowMs, 1337) };
  });

  test('raises bot-detection alerts only since bot detection was enabled', () => {
    const before = shapes(20).map(({ shape }) => shape.scenario);
    expect(before.some((scenario) => /browser-submission|appsec-bot-challenge/.test(scenario))).toBe(false);

    const recent = shapes(3);
    const counts = new Map<string, number>();
    for (const { shape } of recent) counts.set(shape.scenario, (counts.get(shape.scenario) || 0) + 1);
    for (const scenario of ['crowdsecurity/rejected-browser-submission', 'crowdsecurity/suspicious-browser-submission',
      'crowdsecurity/appsec-bot-challenge-too-many-submissions', 'crowdsecurity/appsec-bot-challenge-too-many-requests']) {
      expect(counts.get(scenario)).toBeGreaterThan(0);
    }
    // Only the too-many scenarios ban; the submission alerts carry their one submission and no decision.
    expect(statisticsScenarioBans('crowdsecurity/rejected-browser-submission')).toBe(false);
    expect(statisticsScenarioBans('crowdsecurity/suspicious-browser-submission')).toBe(false);
    expect(statisticsScenarioBans('crowdsecurity/appsec-bot-challenge-too-many-requests')).toBe(true);
    for (const { shape } of recent.filter(({ shape }) => shape.botDetection)) expect(shape.eventsCount).toBe(1);
  });

  test('builds the alert fields CrowdSec sends for rejected and flagged submissions', () => {
    const recent = shapes(3);
    const contextOf = (meta: Array<{ key: string; value: unknown }> | undefined) =>
      Object.fromEntries((meta || []).map(({ key, value }) => [key, JSON.parse(String(value))[0] as string]));

    const rejected = recent.find(({ shape }) => shape.botDetection === 'rejected')!;
    const rejectedAlert = statisticsBotDetectionAlert(rejected.shape, rejected.index, rejected.createdAt, 1337)!;
    expect(rejectedAlert.kind).toBe('bot-detection');
    expect(rejectedAlert.message).toMatch(new RegExp(`^WAF bot-detection: ${rejected.shape.ip.replace(/\./g, '\\.')} rejected by crowdsecurity/rejected-browser-submission \\(request score \\d+\\)$`));
    const rejectedContext = contextOf(rejectedAlert.meta);
    expect(rejectedContext).toMatchObject({ challenge_event: 'rejected', fail_reason: `request score ${rejectedContext.request_score}` });
    expect(Number(rejectedContext.request_score)).toBeGreaterThanOrEqual(75);
    expect(rejectedAlert.events?.[0].meta).toEqual(expect.arrayContaining([
      { key: 'log_type', value: 'appsec-challenge' },
      { key: 'source_ip', value: rejected.shape.ip },
    ]));

    const flagged = recent.find(({ shape }) => shape.botDetection === 'flagged')!;
    const flaggedAlert = statisticsBotDetectionAlert(flagged.shape, flagged.index, flagged.createdAt, 1337)!;
    expect(flaggedAlert.message).toMatch(/flagged by crowdsecurity\/suspicious-browser-submission \(.*detect-experimental-[a-z-]+:[a-z_]+=0\)$/);
    const flaggedContext = contextOf(flaggedAlert.meta);
    // A flagged submission is solved and keeps its cookie, so it has no fail reason.
    expect(flaggedContext).toMatchObject({ challenge_event: 'solved', bot_detected: 'false' });
    expect(flaggedContext.fail_reason).toBeUndefined();
    expect(Number(flaggedContext.request_score)).toBeLessThan(75);

    // Every rejected submission reached the balanced threshold, and no flagged one did.
    for (const { shape, index, createdAt } of recent.filter((item) => item.shape.botDetection)) {
      const score = Number(contextOf(statisticsBotDetectionAlert(shape, index, createdAt, 1337)!.meta).request_score);
      expect(shape.botDetection === 'rejected' ? score >= 75 : score < 75).toBe(true);
    }

    const other = recent.find(({ shape }) => !shape.botDetection)!;
    expect(statisticsBotDetectionAlert(other.shape, other.index, other.createdAt, 1337)).toBeUndefined();
  });

  test('archives bot-detection alerts without remediations and too-many bans with them', () => {
    const { dbDir } = seed(0);
    const store = new StatisticsStore(path.join(dbDir, STATISTICS_DATABASE_FILE));
    try {
      const result = store.query({ from: '2026-06-16', to: '2026-06-20', instance: 'all', simulation: 'all', limit: 50 }, 90, ['default'], nowMs);
      const row = (label: string) => result.scenarios.find((scenario) => scenario.label === label);
      expect(row('crowdsecurity/rejected-browser-submission')).toMatchObject({ remediations: 0 });
      expect(row('crowdsecurity/rejected-browser-submission')!.count).toBeGreaterThan(0);
      expect(row('crowdsecurity/appsec-bot-challenge-too-many-submissions')!.remediations).toBeGreaterThan(0);
    } finally {
      store.close();
    }
  });
});
