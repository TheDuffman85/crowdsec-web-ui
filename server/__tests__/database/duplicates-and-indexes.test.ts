import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import { tmpdir } from 'os';
import { CrowdsecDatabase } from '../../database';
import { decisionFromRow } from '../../normalized-record';
import { createLegacyDatabase, createTestDatabase, createTestDatabasePath, tempDirs } from './harness';

describe('CrowdsecDatabase duplicates and indexes', () => {
  test('transaction helper batches work', () => {
    const db = createTestDatabase();
    const insertMany = db.transaction<Array<number>>((ids) => {
      for (const id of ids) {
        db.insertAlert({
          $id: id,
          $uuid: `alert-${id}`,
          $created_at: '2025-01-01T00:00:00.000Z',
          $scenario: 'scenario',
          $source_ip: '1.2.3.4',
          $message: 'alert',
          $raw_data: JSON.stringify({ id }),
        });
      }
    });

    insertMany([1, 2, 3]);
    expect(db.countAlerts()).toBe(3);
    db.close();
  });

  test('treats unchanged sync upserts as no-ops', () => {
    const db = createTestDatabase();
    const alert = {
      $id: 1,
      $uuid: 'alert-1',
      $created_at: '2025-01-01T00:00:00.000Z',
      $scenario: 'crowdsecurity/ssh-bf',
      $source_ip: '1.2.3.4',
      $message: 'alert',
      $raw_data: JSON.stringify({ id: 1, message: 'alert' }),
    };
    const decision = {
      $id: '10',
      $uuid: '10',
      $alert_id: 1,
      $created_at: '2025-01-01T00:00:00.000Z',
      $stop_at: '2030-01-01T00:00:00.000Z',
      $value: '1.2.3.4',
      $type: 'ban',
      $origin: 'manual',
      $scenario: 'crowdsecurity/ssh-bf',
      $raw_data: JSON.stringify({ id: 10, value: '1.2.3.4', stop_at: '2030-01-01T00:00:00.000Z' }),
    };

    expect(db.insertAlert(alert)).toBe(true);
    expect(db.insertDecision(decision)).toBe(true);
    db.db.prepare('UPDATE decisions SET is_duplicate = 1 WHERE id = ?').run('10');

    expect(db.insertAlert(alert)).toBe(false);
    expect(db.insertDecision(decision)).toBe(false);
    expect((db.db.prepare('SELECT is_duplicate FROM decisions WHERE id = ?').get('10') as { is_duplicate: number }).is_duplicate).toBe(1);
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM alerts_fts').get() as { count: number }).count).toBe(1);
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM decisions_fts').get() as { count: number }).count).toBe(1);

    expect(db.insertAlert({ ...alert, $message: 'updated', $raw_data: JSON.stringify({ id: 1, message: 'updated' }) })).toBe(true);
    expect(db.insertDecision({ ...decision, $stop_at: '2031-01-01T00:00:00.000Z' })).toBe(true);
    expect((db.db.prepare('SELECT is_duplicate FROM decisions WHERE id = ?').get('10') as { is_duplicate: number }).is_duplicate).toBe(0);

    db.close();
  });

  test('journals dashboard-relevant deltas and brackets bulk rebuilds with epochs', () => {
    const db = createTestDatabase();
    const alert = {
      $id: 41,
      $uuid: 'dashboard-change-alert',
      $created_at: '2026-07-28T12:00:00.000Z',
      $scenario: 'crowdsecurity/http-probing',
      $source_ip: '192.0.2.41',
      $message: 'alert',
      $raw_data: JSON.stringify({ id: 41, scenario: 'crowdsecurity/http-probing' }),
    };

    expect(db.insertAlert(alert)).toBe(true);
    expect((db.db.prepare(`
      SELECT COUNT(*) AS count FROM dashboard_record_changes WHERE table_name = 'alerts'
    `).get() as { count: number }).count).toBe(1);
    db.db.exec('DELETE FROM dashboard_record_changes');

    expect(db.insertAlert(alert)).toBe(false);
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM dashboard_record_changes').get() as { count: number }).count).toBe(0);
    expect(db.insertAlert({
      ...alert,
      $scenario: 'crowdsecurity/ssh-bf',
      $raw_data: JSON.stringify({ id: 41, scenario: 'crowdsecurity/ssh-bf' }),
    })).toBe(true);
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM dashboard_record_changes').get() as { count: number }).count).toBe(1);

    const epochBefore = Number(db.getMeta('dashboard_change_epoch')?.value);
    db.beginDeferredSearchIndexUpdates();
    expect(db.getMeta('dashboard_change_tracking_enabled')?.value).toBe('false');
    expect(db.insertAlert({
      ...alert,
      $id: 42,
      $uuid: 'dashboard-change-alert-bulk',
    })).toBe(true);
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM dashboard_record_changes').get() as { count: number }).count).toBe(0);
    db.rebuildSearchIndexes();

    expect(db.getMeta('dashboard_change_tracking_enabled')?.value).toBe('true');
    expect(Number(db.getMeta('dashboard_change_epoch')?.value)).toBe(epochBefore + 2);
    expect(db.getMeta('dashboard_change_floor')?.value).toBe('0');
    db.close();
  });

  test('updates duplicate flags differentially and skips unchanged rows', () => {
    const db = createTestDatabase();
    const insertDecision = (id: string, stopAt: string) => db.insertDecision({
      $id: id,
      $uuid: id,
      $alert_id: 1,
      $created_at: '2026-01-01T00:00:00.000Z',
      $stop_at: stopAt,
      $value: '1.2.3.4',
      $type: 'ban',
      $origin: 'crowdsec',
      $scenario: 'crowdsecurity/ssh-bf',
      $raw_data: JSON.stringify({ id, value: '1.2.3.4', stop_at: stopAt }),
    });

    insertDecision('10', '2030-01-03T00:00:00.000Z');
    insertDecision('11', '2030-01-02T00:00:00.000Z');
    insertDecision('12', '2030-01-01T00:00:00.000Z');

    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z')).toBe(2);
    expect(db.db.prepare('SELECT id, is_duplicate FROM decisions ORDER BY id').all()).toEqual([
      { id: '10', is_duplicate: 0 },
      { id: '11', is_duplicate: 1 },
      { id: '12', is_duplicate: 1 },
    ]);
    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z', true)).toBe(0);

    db.deleteDecision('10');
    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z')).toBe(1);
    expect(db.db.prepare('SELECT id, is_duplicate FROM decisions ORDER BY id').all()).toEqual([
      { id: '11', is_duplicate: 0 },
      { id: '12', is_duplicate: 1 },
    ]);

    db.close();
  });

  test('keeps the newest decision visible when duplicate expirations are equal', () => {
    const db = createTestDatabase();
    const insertDecision = (id: string) => db.insertDecision({
      $id: id,
      $uuid: id,
      $alert_id: 1,
      $created_at: '2026-01-01T00:00:00.000Z',
      $stop_at: '2030-01-03T00:00:00.000Z',
      $value: '1.2.3.4',
      $type: 'ban',
      $origin: 'crowdsec',
      $scenario: 'crowdsecurity/ssh-bf',
      $raw_data: JSON.stringify({ id, value: '1.2.3.4', stop_at: '2030-01-03T00:00:00.000Z' }),
    });

    insertDecision('10');
    insertDecision('12');

    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z')).toBe(1);
    expect(db.db.prepare('SELECT id, is_duplicate FROM decisions ORDER BY id').all()).toEqual([
      { id: '10', is_duplicate: 1 },
      { id: '12', is_duplicate: 0 },
    ]);

    db.close();
  });

  test('rebuilds persisted duplicate flags after the ranking algorithm changes', () => {
    const dbPath = createTestDatabasePath();
    let db = new CrowdsecDatabase({ cachePath: dbPath });
    const insertDecision = (id: string) => db.insertDecision({
      $id: id,
      $uuid: id,
      $alert_id: 1,
      $created_at: '2026-01-01T00:00:00.000Z',
      $stop_at: '2030-01-03T00:00:00.000Z',
      $value: '1.2.3.4',
      $type: 'ban',
      $origin: 'crowdsec',
      $scenario: 'crowdsecurity/ssh-bf',
      $raw_data: JSON.stringify({ id, value: '1.2.3.4', stop_at: '2030-01-03T00:00:00.000Z' }),
    });

    insertDecision('10');
    insertDecision('12');
    db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z');
    db.db.prepare("UPDATE decisions SET is_duplicate = CASE id WHEN '10' THEN 0 ELSE 1 END").run();
    db.db.prepare("DELETE FROM meta WHERE key = 'decision_duplicate_rank_version'").run();
    db.close();

    db = new CrowdsecDatabase({ cachePath: dbPath });
    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:01:00.000Z')).toBe(2);
    expect(db.db.prepare('SELECT id, is_duplicate FROM decisions ORDER BY id').all()).toEqual([
      { id: '10', is_duplicate: 1 },
      { id: '12', is_duplicate: 0 },
    ]);

    db.close();
  });

  test('refreshes many independent duplicate groups without multiplying the decisions scan', () => {
    const db = createTestDatabase();
    const insertRange = db.transaction(({ start, count }: { start: number; count: number }) => {
      for (let index = start; index < start + count; index += 1) {
        const id = String(index);
        const value = `198.51.${Math.floor(index / 256) % 256}.${index % 256}`;
        db.insertDecision({
          $id: id,
          $uuid: id,
          $alert_id: 1,
          $created_at: '2026-01-01T00:00:00.000Z',
          $stop_at: '2030-01-01T00:00:00.000Z',
          $value: value,
          $type: 'ban',
          $origin: 'lists',
          $scenario: 'crowdsecurity/blocklist-import',
          $raw_data: JSON.stringify({ id, value, stop_at: '2030-01-01T00:00:00.000Z' }),
        });
      }
    });

    insertRange({ start: 1, count: 2_000 });
    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z')).toBe(0);
    insertRange({ start: 2_001, count: 2_000 });
    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:01.000Z')).toBe(0);
    expect(db.getMeta('decision_duplicate_flags_dirty')?.value).toBe('false');

    db.close();
  });

  test('incrementally refreshes more expired decisions than a call can take as arguments', () => {
    const db = createTestDatabase();
    const expiring = 200_000;
    // Imported blocklists expire in bulk; insert them directly to keep the test fast.
    db.db.prepare(`
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
      INSERT INTO decisions (id, uuid, alert_id, created_at, stop_at, value, type, origin, scenario)
      SELECT 'list-' || i, 'list-' || i, 1, '2026-01-01T00:00:00.000Z', '2029-06-01T00:00:00.000Z',
        '10.' || (i / 65536) || '.' || ((i / 256) % 256) || '.' || (i % 256), 'ban', 'lists', 'crowdsecurity/blocklist-import'
      FROM n
    `).run(expiring);
    const insertDecision = (id: string, stopAt: string) => db.insertDecision({
      $id: id,
      $uuid: id,
      $alert_id: 2,
      $created_at: '2026-01-01T00:00:00.000Z',
      $stop_at: stopAt,
      $value: '1.2.3.4',
      $type: 'ban',
      $origin: 'crowdsec',
      $scenario: 'crowdsecurity/ssh-bf',
      $raw_data: JSON.stringify({ id, value: '1.2.3.4', stop_at: stopAt }),
    });
    insertDecision('active', '2030-01-01T00:00:00.000Z');
    insertDecision('expiring', '2029-06-01T00:00:00.000Z');

    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z', true)).toBe(1);
    expect(db.getMeta('decision_duplicate_flags_dirty')?.value).toBe('false');

    // Every decision expired since the last refresh is a dirty key of the incremental pass.
    expect(db.refreshDecisionDuplicateFlags('2029-07-01T00:00:00.000Z')).toBe(1);
    expect(db.db.prepare("SELECT id, is_duplicate FROM decisions WHERE alert_id = 2 ORDER BY id").all()).toEqual([
      { id: 'active', is_duplicate: 0 },
      { id: 'expiring', is_duplicate: 0 },
    ]);
    expect(db.getMeta('decision_duplicate_refresh_at')?.value).toBe('2029-07-01T00:00:00.000Z');

    db.close();
  });

  test('deleting retained expired decisions does not dirty active duplicate flags', () => {
    const db = createTestDatabase();
    const insertDecision = (id: string, stopAt: string) => db.insertDecision({
      $id: id,
      $uuid: id,
      $alert_id: 1,
      $created_at: '2026-01-01T00:00:00.000Z',
      $stop_at: stopAt,
      $value: '1.2.3.4',
      $type: 'ban',
      $origin: 'crowdsec',
      $scenario: 'crowdsecurity/ssh-bf',
      $raw_data: JSON.stringify({ id, value: '1.2.3.4', stop_at: stopAt }),
    });

    insertDecision('expired', '2025-01-01T00:00:00.000Z');
    insertDecision('active-1', '2030-01-03T00:00:00.000Z');
    insertDecision('active-2', '2030-01-02T00:00:00.000Z');
    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z')).toBe(1);
    expect(db.getMeta('decision_duplicate_flags_dirty')?.value).toBe('false');

    expect(db.deleteOldDecisions('2026-01-01T00:00:00.000Z')).toBe(1);
    expect(db.getMeta('decision_duplicate_flags_dirty')?.value).toBe('false');
    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z')).toBe(0);
    expect(db.db.prepare('SELECT id, is_duplicate FROM decisions ORDER BY id').all()).toEqual([
      { id: 'active-1', is_duplicate: 0 },
      { id: 'active-2', is_duplicate: 1 },
    ]);
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM decisions_fts').get() as { count: number }).count).toBe(2);

    db.close();
  });

  test('limits old alert and decision cleanup to one batch', () => {
    const db = createTestDatabase();
    for (let id = 1; id <= 5; id += 1) {
      db.insertAlert({
        $id: id,
        $uuid: `old-alert-${id}`,
        $created_at: '2025-01-01T00:00:00.000Z',
        $scenario: 'crowdsecurity/ssh-bf',
        $source_ip: '1.2.3.4',
        $message: 'old alert',
        $raw_data: JSON.stringify({ id }),
      });
      db.insertDecision({
        $id: `old-${id}`,
        $uuid: `old-${id}`,
        $alert_id: id,
        $created_at: '2025-01-01T00:00:00.000Z',
        $stop_at: '2025-01-02T00:00:00.000Z',
        $value: `1.2.3.${id}`,
        $type: 'ban',
        $origin: 'crowdsec',
        $scenario: 'crowdsecurity/ssh-bf',
        $raw_data: JSON.stringify({ id: `old-${id}`, value: `1.2.3.${id}` }),
      });
    }
    const cutoff = '2026-01-01T00:00:00.000Z';

    expect(db.deleteOldAlerts(cutoff, 2)).toBe(2);
    expect(db.deleteOldDecisions(cutoff, 2)).toBe(2);
    expect(db.countAlerts()).toBe(3);
    expect(db.countDecisions()).toBe(3);
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM decisions_fts').get() as { count: number }).count).toBe(3);

    expect(db.deleteOldAlerts(cutoff, 10)).toBe(3);
    expect(db.deleteOldDecisions(cutoff, 10)).toBe(3);
    expect(db.countAlerts()).toBe(0);
    expect(db.countDecisions()).toBe(0);
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM decisions_fts').get() as { count: number }).count).toBe(0);

    db.close();
  });

  test('plans active reconciliation windows from a covering index', () => {
    const db = createTestDatabase();
    expect(
      (db.db.prepare("PRAGMA index_info('idx_decisions_stop_alert_id')").all() as Array<{ name: string }>).map((column) => column.name),
    ).toEqual(['stop_at', 'alert_id', 'instance_id']);
    const plan = db.db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT alerts.created_at
      FROM alerts
      WHERE alerts.created_at >= ?
        AND alerts.id IN (
          SELECT active.alert_id
          FROM decisions AS active INDEXED BY idx_decisions_stop_alert_id
          WHERE active.stop_at > ?
            AND active.instance_id = ?
        )
    `).all('2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'default') as Array<{ detail: string }>;
    expect(plan.map((row) => row.detail).join('\n')).toContain('COVERING INDEX idx_decisions_stop_alert_id');

    db.close();
  });

  test('defers alert and decision secondary indexes until bulk import completes', () => {
    const db = createTestDatabase();

    db.beginDeferredSearchIndexUpdates();
    const alertIndexesDuringImport = db.db.prepare("PRAGMA index_list('alerts')").all() as Array<{ name: string }>;
    const decisionIndexesDuringImport = db.db.prepare("PRAGMA index_list('decisions')").all() as Array<{ name: string }>;
    expect(alertIndexesDuringImport.every((index) => index.name.startsWith('sqlite_autoindex_'))).toBe(true);
    expect(decisionIndexesDuringImport.every((index) => index.name.startsWith('sqlite_autoindex_'))).toBe(true);

    db.insertAlert({
      $id: 1,
      $uuid: 'deferred-alert',
      $created_at: '2026-01-01T00:00:00.000Z',
      $scenario: 'crowdsecurity/ssh-bf',
      $source_ip: '1.2.3.4',
      $message: 'deferred searchable alert',
      $raw_data: JSON.stringify({ id: 1, message: 'deferred searchable alert' }),
    });
    db.insertDecision({
      $id: 'deferred-decision',
      $uuid: 'deferred-decision',
      $alert_id: 1,
      $created_at: '2026-01-01T00:00:00.000Z',
      $stop_at: '2030-01-01T00:00:00.000Z',
      $value: '1.2.3.4',
      $type: 'ban',
      $origin: 'crowdsec',
      $scenario: 'crowdsecurity/ssh-bf',
      $raw_data: JSON.stringify({ id: 'deferred-decision', value: '1.2.3.4' }),
    });
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM alerts_fts').get() as { count: number }).count).toBe(0);
    expect(db.deleteActiveAlertsMissing([1], '2029-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z')).toEqual({
      alerts: 0,
      decisions: 0,
    });
    expect(db.refreshDecisionDuplicateFlags('2029-01-01T00:00:00.000Z')).toBe(0);
    expect(
      (db.db.prepare("PRAGMA index_list('decisions')").all() as Array<{ name: string }>).map((index) => index.name),
    ).toContain('idx_decisions_duplicate_primary');

    db.rebuildSearchIndexes();
    const rebuiltAlertIndexes = db.db.prepare("PRAGMA index_list('alerts')").all() as Array<{ name: string }>;
    const rebuiltDecisionIndexes = db.db.prepare("PRAGMA index_list('decisions')").all() as Array<{ name: string }>;
    expect(rebuiltAlertIndexes.map((index) => index.name)).toContain('idx_alerts_created_at');
    expect(rebuiltAlertIndexes.map((index) => index.name)).toContain('idx_alerts_filters');
    expect(rebuiltDecisionIndexes.map((index) => index.name)).toContain('idx_decisions_stop_alert_id');
    expect(rebuiltDecisionIndexes.map((index) => index.name)).toContain('idx_decisions_alert_created_id');
    expect(rebuiltDecisionIndexes.map((index) => index.name)).toContain('idx_decisions_alert_summary');
    expect(
      (db.db.prepare("PRAGMA index_info('idx_decisions_alert_created_id')").all() as Array<{ name: string }>).map((column) => column.name),
    ).toEqual(['alert_id', 'created_at', 'id', 'stop_at']);
    const alertDecisionPagingPlan = db.db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT raw_data
      FROM decisions
      WHERE (created_at >= ? OR stop_at > ?) AND alert_id = ?
      ORDER BY created_at DESC, id DESC
      LIMIT ? OFFSET ?
    `).all('2025-01-01T00:00:00.000Z', '2025-01-01T00:00:00.000Z', 1, 50, 0) as Array<{ detail: string }>;
    expect(alertDecisionPagingPlan.map((step) => step.detail).join('\n')).toContain(
      'USING INDEX idx_decisions_alert_created_id (alert_id=?)',
    );
    expect(alertDecisionPagingPlan.map((step) => step.detail).join('\n')).not.toContain('USE TEMP B-TREE');
    expect(
      (db.db.prepare("PRAGMA index_info('idx_decisions_alert_summary')").all() as Array<{ name: string }>).map((column) => column.name),
    ).toEqual(['alert_id', 'origin', 'simulated', 'stop_at']);
    const alertDecisionSummaryPlan = db.db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT alert_id, origin, simulated,
        SUM(CASE WHEN stop_at > ? THEN 1 ELSE 0 END) AS active_count,
        SUM(CASE WHEN stop_at <= ? THEN 1 ELSE 0 END) AS expired_count
      FROM decisions INDEXED BY idx_decisions_alert_summary
      WHERE alert_id IN (?, ?)
      GROUP BY alert_id, origin, simulated
    `).all(
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:00:00.000Z',
      1,
      2,
    ) as Array<{ detail: string }>;
    expect(alertDecisionSummaryPlan.map((step) => step.detail).join('\n')).toContain(
      'USING COVERING INDEX idx_decisions_alert_summary (alert_id=?)',
    );
    expect(alertDecisionSummaryPlan.map((step) => step.detail).join('\n')).not.toContain('USE TEMP B-TREE');
    expect(
      (db.db.prepare("PRAGMA index_info('idx_decisions_duplicate_filters')").all() as Array<{ name: string }>).map((column) => column.name),
    ).toEqual([
      'is_duplicate', 'instance_id', 'stop_at', 'scenario', 'value', 'as_name', 'target', 'country',
      'country_name', 'region', 'city', 'machine', 'origin', 'type', 'simulated', 'alert_id', 'created_at', 'id',
    ]);
    const filteredDecisionCountPlan = db.db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT COUNT(*)
      FROM decisions INDEXED BY idx_decisions_duplicate_filters
      WHERE instance_id IN (?, ?)
        AND stop_at > ?
        AND is_duplicate = 0
    `).all(
      'primary',
      'secondary',
      '2026-01-01T00:00:00.000Z',
    ) as Array<{ detail: string }>;
    expect(filteredDecisionCountPlan.map((step) => step.detail).join('\n')).toContain(
      'USING COVERING INDEX idx_decisions_duplicate_filters (is_duplicate=? AND instance_id=? AND stop_at>?)',
    );
    const decisionPagingPlan = db.db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT COALESCE(upstream_id, CAST(id AS TEXT)) AS id, id AS internal_id, created_at
      FROM decisions AS decisions INDEXED BY idx_decisions_duplicate_paging
      WHERE instance_id IN (?, ?)
        AND stop_at > ?
        AND is_duplicate = 0
      ORDER BY decisions.created_at DESC, decisions.id DESC
      LIMIT ? OFFSET ?
    `).all(
      'primary',
      'secondary',
      '2026-01-01T00:00:00.000Z',
      50,
      0,
    ) as Array<{ detail: string }>;
    expect(decisionPagingPlan.map((step) => step.detail).join('\n')).toContain(
      'USING INDEX idx_decisions_duplicate_paging (is_duplicate=?)',
    );
    expect(decisionPagingPlan.map((step) => step.detail).join('\n')).not.toContain('USE TEMP B-TREE');
    const filteredDuplicateRankingPlan = db.db.prepare(`
      EXPLAIN QUERY PLAN
      WITH ranked_filtered_decisions AS (
        SELECT decisions.*,
          CASE
            WHEN stop_at <= ? THEN 1
            ELSE ROW_NUMBER() OVER (
              PARTITION BY instance_id, value, simulated
              ORDER BY
                stop_at DESC,
                CASE WHEN id GLOB '[0-9]*' THEN CAST(id AS INTEGER) ELSE -1 END DESC,
                id DESC
            )
          END AS filtered_duplicate_rank
        FROM decisions
        WHERE instance_id = ?
          AND stop_at > ?
          AND scenario = ?
          AND country = ?
          AND target = ?
      )
      SELECT COUNT(*)
      FROM ranked_filtered_decisions
      WHERE filtered_duplicate_rank = 1
    `).all(
      '2026-01-01T00:00:00.000Z',
      'default',
      '2026-01-01T00:00:00.000Z',
      'crowdsecurity/http-probing',
      'DE',
      'bw.tausend.me',
    ) as Array<{ detail: string }>;
    expect(filteredDuplicateRankingPlan.map((step) => step.detail).join('\n')).toContain(
      'SEARCH decisions USING INDEX idx_decisions_target (target=?)',
    );
    expect(
      (db.db.prepare("PRAGMA index_info('idx_alerts_filters')").all() as Array<{ name: string }>).map((column) => column.name),
    ).toEqual([
      'instance_id', 'country', 'scenario', 'kind', 'as_name', 'source_ip', 'target', 'country_name',
      'region', 'city', 'machine', 'origins', 'message', 'upstream_id', 'simulated', 'created_at', 'id',
    ]);
    const filteredAlertCountPlan = db.db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT COUNT(*)
      FROM alerts INDEXED BY idx_alerts_filters
      WHERE instance_id = ?
        AND country IN (?, ?)
        AND COALESCE(LOWER(scenario), '') LIKE ?
    `).all('default', 'DE', 'NL', '%crowdsecurity/http-probing%') as Array<{ detail: string }>;
    expect(filteredAlertCountPlan.map((step) => step.detail).join('\n')).toContain(
      'USING COVERING INDEX idx_alerts_filters (instance_id=? AND country=?)',
    );
    expect((db.db.prepare('SELECT COUNT(*) AS count FROM alerts_fts WHERE alerts_fts MATCH ?').get('deferred') as { count: number }).count).toBe(1);

    db.close();
  });

  describe('ending a search-index deferral', () => {
    const alert = (id: number, message: string) => ({
      $id: id,
      $uuid: `alert-${id}`,
      $created_at: '2026-01-01T00:00:00.000Z',
      $scenario: 'crowdsecurity/ssh-bf',
      $source_ip: '1.2.3.4',
      $message: message,
      $raw_data: JSON.stringify({ id, message }),
    });
    const totalChanges = (db: CrowdsecDatabase) => (
      db.db.prepare('SELECT total_changes() AS count').get() as { count: number }
    ).count;
    const searchRows = (db: CrowdsecDatabase, term: string) => (
      db.db.prepare('SELECT COUNT(*) AS count FROM alerts_fts WHERE alerts_fts MATCH ?').get(term) as { count: number }
    ).count;

    test('skips the full rebuild when no write bypassed the index', () => {
      const db = createTestDatabase();
      db.insertAlert(alert(1, 'existing searchable alert'));

      db.beginDeferredSearchIndexUpdates(false, false);
      // An unchanged upsert writes nothing, so the index stays complete.
      expect(db.insertAlert(alert(1, 'existing searchable alert'))).toBe(false);
      const changesBefore = totalChanges(db);
      db.rebuildSearchIndexes();

      expect(totalChanges(db)).toBe(changesBefore);
      expect(searchRows(db, 'existing')).toBe(1);
      // The deferral has ended: later writes are indexed directly again.
      db.insertAlert(alert(2, 'later searchable alert'));
      expect(searchRows(db, 'later')).toBe(1);
      db.close();
    });

    test('rebuilds the index after a write skipped it', () => {
      const db = createTestDatabase();
      db.insertAlert(alert(1, 'existing searchable alert'));

      db.beginDeferredSearchIndexUpdates(false, false);
      db.insertAlert(alert(2, 'deferred searchable alert'));
      expect(searchRows(db, 'deferred')).toBe(0);
      db.rebuildSearchIndexes();

      expect(searchRows(db, 'deferred')).toBe(1);
      expect(searchRows(db, 'existing')).toBe(1);
      db.close();
    });

    test('rebuilds the index after the deferral cleared it', () => {
      const db = createTestDatabase();
      db.insertAlert(alert(1, 'existing searchable alert'));

      db.beginDeferredSearchIndexUpdates(false, true);
      expect(searchRows(db, 'existing')).toBe(0);
      db.rebuildSearchIndexes();

      expect(searchRows(db, 'existing')).toBe(1);
      db.close();
    });

    test('rebuilds the index when a rebuild is requested outside a deferral', () => {
      const db = createTestDatabase();
      db.insertAlert(alert(1, 'existing searchable alert'));
      db.db.exec('DELETE FROM alerts_fts');

      db.rebuildSearchIndexes();

      expect(searchRows(db, 'existing')).toBe(1);
      db.close();
    });

    test('does not carry a skipped write over into the next deferral', () => {
      const db = createTestDatabase();
      db.beginDeferredSearchIndexUpdates(false, false);
      db.insertAlert(alert(1, 'deferred searchable alert'));
      db.rebuildSearchIndexes();

      db.beginDeferredSearchIndexUpdates(false, false);
      const changesBefore = totalChanges(db);
      db.rebuildSearchIndexes();

      expect(totalChanges(db)).toBe(changesBefore);
      expect(searchRows(db, 'deferred')).toBe(1);
      db.close();
    });
  });

});
