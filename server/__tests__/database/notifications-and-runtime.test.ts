import Database from 'better-sqlite3';
import { describe, expect, test } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import path from 'path';
import { tmpdir } from 'os';
import { CrowdsecDatabase } from '../../database';
import { decisionFromRow } from '../../normalized-record';
import { createLegacyDatabase, createTestDatabase, createTestDatabasePath, tempDirs } from './harness';

describe('CrowdsecDatabase notifications and runtime', () => {
  test('renames unresolved incidents over resolved history but keeps unresolved ones under the new key', () => {
    const db = createTestDatabase();
    const incident = (ruleId: string, key: string, firstSeenAt: string, resolvedAt: string | null) => db.upsertNotificationIncident({
      $rule_id: ruleId, $incident_key: key, $first_seen_at: firstSeenAt, $last_seen_at: firstSeenAt, $resolved_at: resolvedAt,
    });
    const legacy = 'lapi-availability:offline';
    const current = 'default:lapi-availability:offline';
    // Resolved history under the new key, from an earlier run with several instances.
    incident('history', current, '2026-01-01T00:00:00.000Z', '2026-01-01T01:00:00.000Z');
    incident('history', legacy, '2026-02-01T00:00:00.000Z', null);
    // An unresolved incident already under the new key wins.
    incident('active', current, '2026-03-01T00:00:00.000Z', null);
    incident('active', legacy, '2026-03-02T00:00:00.000Z', null);
    // Resolved legacy incidents stay as they are.
    incident('resolved', legacy, '2026-04-01T00:00:00.000Z', '2026-04-01T01:00:00.000Z');

    expect(db.renameActiveNotificationIncidents(legacy, current)).toBe(1);

    const incidents = (ruleId: string) => db.listNotificationIncidentsByRule(ruleId)
      .map((row) => ({ key: row.incident_key, first_seen_at: row.first_seen_at, resolved_at: row.resolved_at }));
    expect(incidents('history')).toEqual([{ key: current, first_seen_at: '2026-02-01T00:00:00.000Z', resolved_at: null }]);
    expect(incidents('active')).toEqual(expect.arrayContaining([
      { key: current, first_seen_at: '2026-03-01T00:00:00.000Z', resolved_at: null },
      { key: legacy, first_seen_at: '2026-03-02T00:00:00.000Z', resolved_at: null },
    ]));
    expect(incidents('resolved')).toEqual([{ key: legacy, first_seen_at: '2026-04-01T00:00:00.000Z', resolved_at: '2026-04-01T01:00:00.000Z' }]);
    db.close();
  });

  test('stores notification channels, rules, notifications, and cve cache', () => {
    const db = createTestDatabase();

    db.upsertNotificationChannel({
      $id: 'channel-1',
      $created_at: '2025-01-01T00:00:00.000Z',
      $updated_at: '2025-01-01T00:00:00.000Z',
      $name: 'ntfy main',
      $type: 'ntfy',
      $enabled: 1,
      $config_json: JSON.stringify({ topic: 'crowdsec' }),
    });

    db.upsertNotificationRule({
      $id: 'rule-1',
      $created_at: '2025-01-01T00:00:00.000Z',
      $updated_at: '2025-01-01T00:00:00.000Z',
      $name: 'Alert threshold',
      $type: 'alert-threshold',
      $enabled: 1,
      $severity: 'warning',
      $channel_ids_json: JSON.stringify(['channel-1']),
      $mark_read_on_delivery: 0,
      $config_json: JSON.stringify({ window_minutes: 60, alert_threshold: 10 }),
    });

    const inserted = db.insertNotification({
      $id: 'notif-1',
      $created_at: '2025-01-01T00:00:00.000Z',
      $updated_at: '2025-01-01T00:00:00.000Z',
      $rule_id: 'rule-1',
      $rule_name: 'Alert threshold',
      $rule_type: 'alert-threshold',
      $severity: 'warning',
      $title: 'Threshold exceeded',
      $message: '10 alerts matched.',
      $read_at: null,
      $metadata_json: JSON.stringify({ matched_alerts: 10 }),
      $deliveries_json: JSON.stringify([{ channel_name: 'ntfy main', status: 'delivered' }]),
      $dedupe_key: 'rule-1:bucket',
    });
    expect(inserted).toBe(true);
    expect(db.insertNotification({
      $id: 'notif-2',
      $created_at: '2025-01-01T02:00:00.000Z',
      $updated_at: '2025-01-01T02:00:00.000Z',
      $rule_id: 'rule-1',
      $rule_name: 'Alert threshold',
      $rule_type: 'alert-threshold',
      $severity: 'warning',
      $title: 'Threshold exceeded',
      $message: '10 alerts matched.',
      $read_at: null,
      $metadata_json: JSON.stringify({ matched_alerts: 10 }),
      $deliveries_json: JSON.stringify([]),
      $dedupe_key: 'rule-1:bucket',
    })).toBe(true);

    db.upsertNotificationIncident({
      $rule_id: 'rule-1',
      $incident_key: 'threshold:active',
      $first_seen_at: '2025-01-01T00:00:00.000Z',
      $last_seen_at: '2025-01-01T00:00:00.000Z',
      $resolved_at: null,
    });

    db.upsertCveCacheEntry('CVE-2025-1234', '2025-01-01T00:00:00.000Z', '2025-01-02T00:00:00.000Z');

    expect(db.listNotificationChannels()).toHaveLength(1);
    expect(db.listNotificationRules()).toHaveLength(1);
    expect(db.listNotifications()).toHaveLength(2);
    expect(db.listNotificationsPage(1, 1)).toHaveLength(1);
    expect(db.countNotifications()).toBe(2);
    expect(db.listNotificationIds()).toEqual(['notif-2', 'notif-1']);
    expect(db.countUnreadNotifications()).toBe(2);
    expect(db.listNotificationIncidentsByRule('rule-1')).toEqual([
      expect.objectContaining({
        rule_id: 'rule-1',
        incident_key: 'threshold:active',
        first_seen_at: '2025-01-01T00:00:00.000Z',
        last_seen_at: '2025-01-01T00:00:00.000Z',
        resolved_at: null,
      }),
    ]);
    expect(db.getCveCacheEntry('CVE-2025-1234')?.published_at).toBe('2025-01-01T00:00:00.000Z');

    expect(db.markNotificationRead('notif-1', '2025-01-01T01:00:00.000Z')).toBe(true);
    expect(db.countUnreadNotifications()).toBe(1);
    expect(db.markNotificationsRead(['notif-2'], '2025-01-01T02:00:00.000Z')).toBe(1);
    expect(db.countUnreadNotifications()).toBe(0);
    expect(db.markAllNotificationsRead('2025-01-01T03:00:00.000Z')).toBe(0);
    expect(db.deleteNotification('notif-1')).toBe(true);
    expect(db.deleteNotifications(['notif-2'])).toBe(1);
    expect(db.countNotifications()).toBe(0);
    expect(db.resolveNotificationIncident('rule-1', 'threshold:active', '2025-01-01T04:00:00.000Z')).toBe(true);
    expect(db.listNotificationIncidentsByRule('rule-1')[0]).toEqual(expect.objectContaining({
      resolved_at: '2025-01-01T04:00:00.000Z',
      last_seen_at: '2025-01-01T04:00:00.000Z',
    }));

    db.deleteNotificationRule('rule-1');
    db.deleteNotificationChannel('channel-1');
    expect(db.listNotificationRules()).toHaveLength(0);
    expect(db.listNotificationChannels()).toHaveLength(0);

    db.close();
  });

  test('normalizes every timestamp-bearing notification write', () => {
    const db = createTestDatabase();

    db.upsertNotificationChannel({
      $id: 'channel-offset',
      $created_at: '2025-01-01T00:00:00Z',
      $updated_at: '2024-12-31T20:00:01-04:00',
      $name: 'Offset channel',
      $type: 'ntfy',
      $enabled: 1,
      $config_json: '{}',
    });
    db.upsertNotificationRule({
      $id: 'rule-offset',
      $created_at: '2025-01-01T00:00:00Z',
      $updated_at: '2024-12-31T20:00:01-04:00',
      $name: 'Offset rule',
      $type: 'alert-threshold',
      $enabled: 1,
      $severity: 'warning',
      $channel_ids_json: '[]',
      $mark_read_on_delivery: 0,
      $config_json: '{}',
    });
    db.insertNotification({
      $id: 'notification-offset',
      $created_at: '2025-01-01T00:00:00Z',
      $updated_at: '2024-12-31T20:00:01-04:00',
      $rule_id: 'rule-offset',
      $rule_name: 'Offset rule',
      $rule_type: 'alert-threshold',
      $severity: 'warning',
      $title: 'Offset notification',
      $message: 'Offset notification',
      $read_at: null,
      $metadata_json: JSON.stringify({ created_at: '2024-12-31T20:00:00-04:00' }),
      $deliveries_json: JSON.stringify([{ attempted_at: '2025-01-01T00:00:02Z' }]),
      $dedupe_key: 'notification-offset',
    });
    db.upsertNotificationIncident({
      $rule_id: 'rule-offset',
      $incident_key: 'incident-offset',
      $first_seen_at: '2025-01-01T00:00:00Z',
      $last_seen_at: '2024-12-31T20:00:01-04:00',
      $resolved_at: null,
    });
    db.upsertCveCacheEntry('CVE-2025-9999', '2025-01-01T00:00:00Z', '2024-12-31T20:00:01-04:00');
    db.markNotificationRead('notification-offset', '2024-12-31T20:00:03-04:00');
    db.resolveNotificationIncident('rule-offset', 'incident-offset', '2025-01-01T00:00:04Z');

    expect(db.getNotificationChannelById('channel-offset')).toEqual(expect.objectContaining({
      created_at: '2025-01-01T00:00:00.000Z',
      updated_at: '2025-01-01T00:00:01.000Z',
    }));
    expect(db.getNotificationRuleById('rule-offset')).toEqual(expect.objectContaining({
      created_at: '2025-01-01T00:00:00.000Z',
      updated_at: '2025-01-01T00:00:01.000Z',
    }));
    expect(db.listNotifications()[0]).toEqual(expect.objectContaining({
      created_at: '2025-01-01T00:00:00.000Z',
      updated_at: '2025-01-01T00:00:03.000Z',
      read_at: '2025-01-01T00:00:03.000Z',
      metadata_json: JSON.stringify({ created_at: '2025-01-01T00:00:00.000Z' }),
      deliveries_json: JSON.stringify([{ attempted_at: '2025-01-01T00:00:02.000Z' }]),
    }));
    expect(db.listNotificationIncidentsByRule('rule-offset')).toEqual([
      expect.objectContaining({
        first_seen_at: '2025-01-01T00:00:00.000Z',
        last_seen_at: '2025-01-01T00:00:04.000Z',
        resolved_at: '2025-01-01T00:00:04.000Z',
      }),
    ]);
    expect(db.getCveCacheEntry('CVE-2025-9999')).toEqual(expect.objectContaining({
      published_at: '2025-01-01T00:00:00.000Z',
      fetched_at: '2025-01-01T00:00:01.000Z',
    }));

    db.close();
  });

  test('checkpoints WAL data on close so settings survive container recreation', () => {
    const dbPath = createTestDatabasePath();
    const db = new CrowdsecDatabase({ cachePath: dbPath });

    db.upsertNotificationChannel({
      $id: 'channel-persisted',
      $created_at: '2026-05-14T15:00:00.000Z',
      $updated_at: '2026-05-14T15:00:00.000Z',
      $name: 'Persisted ntfy',
      $type: 'ntfy',
      $enabled: 1,
      $config_json: JSON.stringify({ topic: 'crowdsec' }),
    });

    db.close();

    const walPath = `${dbPath}-wal`;
    if (existsSync(walPath)) {
      expect(statSync(walPath).size).toBe(0);
    }

    const reopened = new CrowdsecDatabase({ cachePath: dbPath });
    expect(reopened.listNotificationChannels()).toEqual([
      expect.objectContaining({
        id: 'channel-persisted',
        name: 'Persisted ntfy',
      }),
    ]);
    reopened.close();
  });

  test('can disable WAL and persists the rollback journal mode', () => {
    const dbPath = createTestDatabasePath();
    const walDatabase = new CrowdsecDatabase({ cachePath: dbPath });
    expect(walDatabase.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    walDatabase.close();

    const rollbackDatabase = new CrowdsecDatabase({ cachePath: dbPath, walEnabled: false });
    expect(rollbackDatabase.db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    rollbackDatabase.close();

    const reopened = new Database(dbPath);
    expect(reopened.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'delete' });
    reopened.close();
  });

  test('docker entrypoint preserves SQLite WAL files for restart recovery', () => {
    const entrypoint = readFileSync(path.resolve(process.cwd(), 'docker-entrypoint.sh'), 'utf8');

    expect(entrypoint).not.toMatch(/rm -f .*\.db-(wal|shm)/);
  });

  test('Docker image has a rootless variant without gosu and keeps the regular image as default', () => {
    const dockerfile = readFileSync(path.resolve(process.cwd(), 'Dockerfile'), 'utf8');
    const entrypoint = readFileSync(path.resolve(process.cwd(), 'docker-entrypoint.sh'), 'utf8');
    const stages = new Map(
      dockerfile.split(/^(?=FROM )/m)
        .filter((chunk) => chunk.startsWith('FROM '))
        .map((chunk) => [
          chunk.match(/^FROM \S+ AS (\S+)/)?.[1] ?? '',
          chunk.split('\n').filter((line) => !line.trimStart().startsWith('#')).join('\n'),
        ]),
    );
    const stageNames = [...stages.keys()];

    expect(stageNames.at(-1)).toBe('production');
    expect(stages.get('rootless')).toMatch(/^FROM runner AS rootless/);
    expect(stages.get('rootless')).toMatch(/^USER 1000:1000$/m);
    expect(stages.get('rootless')).toContain('ENV IMAGE_VARIANT=rootless');
    expect(stages.get('runner')).not.toContain('gosu');
    expect(stages.get('rootless')).not.toContain('gosu');
    expect(stages.get('runner-root')).toContain('gosu');
    expect(stages.get('production')).toMatch(/^FROM runner-root AS production/);
    expect(stages.get('loadtest')).toMatch(/^FROM runner-root AS loadtest/);
    expect(dockerfile.match(/^USER /gm)).toHaveLength(1);

    expect(entrypoint).toContain('if [ "$UID" == "0" ] && [ "$IMAGE_VARIANT" != "rootless" ]; then');
    expect(entrypoint).toContain('-exec chown -h node:node {} +');
    // config.yaml may be mounted read-only; it is only written when overrides are persisted.
    expect(entrypoint).not.toMatch(/-name 'config\.yaml'/);
    expect(entrypoint).toMatch(/CONFIG_PERSIST_OVERRIDES[\s\S]*fail_not_writable "\$config_file"/);
  });

  test.each([
    { uid: '0', variant: '', expectedStatus: 1 },
    { uid: '1000', variant: '', expectedStatus: 0 },
    { uid: '1000', variant: 'rootless', expectedStatus: 0 },
  ])('entrypoint handles a denied user switch for uid=$uid, variant=$variant', ({ uid, variant, expectedStatus }) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-entrypoint-'));
    tempDirs.push(dir);
    const binDir = path.join(dir, 'bin');
    const dataDir = path.join(dir, 'data');
    mkdirSync(binDir);
    mkdirSync(dataDir);
    const idStub = path.join(binDir, 'id');
    const gosuStub = path.join(binDir, 'gosu');
    writeFileSync(idStub, '#!/bin/sh\nprintf "1000\\n"\n');
    writeFileSync(gosuStub, '#!/bin/sh\necho "failed switching to node: operation not permitted" >&2\nexit 1\n');
    chmodSync(idStub, 0o755);
    chmodSync(gosuStub, 0o755);
    // Simulate each container user without requiring a privileged test runner.
    const entrypoint = readFileSync(path.resolve(process.cwd(), 'docker-entrypoint.sh'), 'utf8')
      .replaceAll('$UID', uid)
      .replaceAll('/app/data', dataDir);
    const result = spawnSync('/bin/bash', ['-c', entrypoint, 'entrypoint', '/bin/echo', 'app-started'], {
      encoding: 'utf8',
      env: { PATH: `${binDir}:/usr/bin:/bin`, IMAGE_VARIANT: variant },
    });

    expect(result.status).toBe(expectedStatus);
    if (expectedStatus === 1) {
      expect(result.stderr).toContain('cannot switch from root to node (1000:1000)');
      expect(result.stderr).toContain('operation not permitted');
      expect(result.stderr).toContain('SETUID and SETGID');
      expect(result.stderr).toContain('cap_drop: [ALL]');
      expect(result.stderr).toContain('*-rootless');
      expect(result.stderr).not.toContain('not writable');
      expect(result.stdout).toBe('');
    } else {
      expect(result.stderr).toBe('');
      expect(result.stdout).toBe('app-started\n');
    }
  });

  test('load-test Docker image keeps synthetic data away from the regular database', () => {
    const dockerfile = readFileSync(path.resolve(process.cwd(), 'Dockerfile'), 'utf8');
    const entrypoint = readFileSync(path.resolve(process.cwd(), 'docker-loadtest-entrypoint.sh'), 'utf8');
    const loadTestServer = readFileSync(path.resolve(process.cwd(), 'scripts/load-test-server.ts'), 'utf8');
    const loadTestConfig = readFileSync(path.resolve(process.cwd(), 'scripts/load-test-config.ts'), 'utf8');

    expect(dockerfile).toContain('FROM runner-root AS loadtest');
    expect(dockerfile).toContain('ENV LOADTEST_DB_DIR="/tmp/crowdsec-web-ui-load-test"');
    expect(entrypoint).toContain('export LOADTEST_DB_DIR');
    expect(entrypoint).not.toContain('export DB_DIR=');
    expect(entrypoint).not.toContain('${DB_DIR:-');
    expect(entrypoint).not.toContain('chown -R node:node /app/data');
    expect(loadTestServer).toContain('createLoadTestRuntimeConfig(process.env, dbDir');
    expect(loadTestConfig).toContain('CONFIG_STORAGE_DATA_DIR: dbDir');
  });

  function runLoadTestEntrypoint(env: Record<string, string>) {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-loadtest-entrypoint-'));
    tempDirs.push(dir);
    const binDir = path.join(dir, 'bin');
    const dbDir = path.join(dir, 'db');
    const mkdirResult = spawnSync('/bin/mkdir', ['-p', binDir]);
    expect(mkdirResult.status).toBe(0);

    const nodeStub = path.join(binDir, 'node');
    const gosuStub = path.join(binDir, 'gosu');
    const chownStub = path.join(binDir, 'chown');
    writeFileSync(nodeStub, '#!/bin/sh\nexit 0\n', 'utf8');
    writeFileSync(gosuStub, '#!/bin/sh\nshift\nexec "$@"\n', 'utf8');
    writeFileSync(chownStub, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(nodeStub, 0o755);
    chmodSync(gosuStub, 0o755);
    chmodSync(chownStub, 0o755);

    const result = spawnSync(
      '/bin/bash',
      [path.resolve(process.cwd(), 'docker-loadtest-entrypoint.sh'), '/usr/bin/env'],
      {
        encoding: 'utf8',
        env: {
          PATH: `${binDir}:/usr/bin:/bin`,
          LOADTEST_PROFILE_DIR: path.resolve(process.cwd(), 'scripts/load-test-profiles'),
          LOADTEST_DB_DIR: dbDir,
          ...env,
        },
      },
    );

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    return { dbDir, environment: new Set(result.stdout.trim().split('\n')) };
  }

  test('load-test Docker entrypoint applies a selected profile and keeps environment overrides', () => {
    const { dbDir, environment } = runLoadTestEntrypoint({ LOADTEST_PROFILE: 'blocklist', LOADTEST_ALERTS: '42' });
    expect(environment).toContain('LOADTEST_PROFILE=blocklist');
    expect(environment).toContain('LOADTEST_ALERTS=42');
    expect(environment).toContain('LOADTEST_DECISIONS=410463');
    expect(environment).toContain('LOADTEST_SEED=1337');
    expect(environment).toContain(`LOADTEST_DB_DIR=${dbDir}`);
    expect([...environment].some((entry) => entry.startsWith('DB_DIR='))).toBe(false);
  });

  test('load-test Docker entrypoint accepts the allowlists profile', () => {
    const { environment } = runLoadTestEntrypoint({ LOADTEST_PROFILE: 'allowlists' });
    expect(environment).toContain('LOADTEST_PROFILE=allowlists');
    expect(environment).toContain('LOADTEST_MULTI_INSTANCE=true');
    expect(environment).toContain('LOADTEST_ALLOWLIST_SIZES=50000,25000,10000,5000,1000');
    expect(environment).toContain('LOADTEST_SEED=1337');
  });

  test('load-test Docker entrypoint accepts the multi-instance statistics profile', () => {
    const { environment } = runLoadTestEntrypoint({ LOADTEST_PROFILE: 'statistics-multi' });
    expect(environment).toContain('LOADTEST_PROFILE=statistics-multi');
    expect(environment).toContain('LOADTEST_MULTI_INSTANCE=true');
    expect(environment).toContain('LOADTEST_STATISTICS=true');
    expect(environment).toContain('LOADTEST_STATISTICS_DAILY_ALERTS=200');
  });

  test('load-test Docker entrypoint accepts the blocklist placeholder profile', () => {
    const { environment } = runLoadTestEntrypoint({ LOADTEST_PROFILE: 'blocklist-placeholders' });
    expect(environment).toContain('LOADTEST_PROFILE=blocklist-placeholders');
    expect(environment).toContain('LOADTEST_PLACEHOLDER_ALERT_RATIO=0.3');
    expect(environment).toContain('LOADTEST_STATISTICS=true');
    expect(environment).toContain('LOADTEST_STATISTICS_LEGACY_PLACEHOLDERS=true');
    expect(environment).toContain('LOADTEST_SEED=1337');
  });
});
