import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createAuditLogger } from '../../audit-log';
import { DatabaseWorker } from '../../database-worker';
import { getLogLevel, installTimestampedConsole, logAlways, prefixMultilineLogArguments, setLogLevel, type LogLevel } from '../../logging';

const TIMESTAMPED_CONSOLE_KEY = Symbol.for('crowdsec-web-ui.timestamped-console');
const METHODS = ['log', 'info', 'debug', 'warn', 'error'] as const;

describe('timestamped logging', () => {
  test('prefixes every physical line in multiline string arguments', () => {
    expect(prefixMultilineLogArguments([
      'Cache initialized:\n  Alerts: 10\n  Status: complete',
      { count: 10 },
    ], '[timestamp]')).toEqual([
      'Cache initialized:\n[timestamp]   Alerts: 10\n[timestamp]   Status: complete',
      { count: 10 },
    ]);
  });
});

describe('log level', () => {
  const globalState = globalThis as unknown as Record<symbol, boolean | undefined>;
  const original = Object.fromEntries(METHODS.map((method) => [method, console[method]]));
  const installed = globalState[TIMESTAMPED_CONSOLE_KEY];
  let written: string[];

  beforeEach(() => {
    written = [];
    for (const method of METHODS) {
      console[method] = (timestamp: unknown, ...args: unknown[]) => {
        expect(timestamp).toMatch(/^\[\d{4}-.*Z\]$/);
        written.push(args.join(' '));
      };
    }
    delete globalState[TIMESTAMPED_CONSOLE_KEY];
    installTimestampedConsole();
  });

  afterEach(() => {
    Object.assign(console, original);
    globalState[TIMESTAMPED_CONSOLE_KEY] = installed;
    setLogLevel('info');
  });

  test.each<[LogLevel, string[]]>([
    ['info', ['log', 'info', 'debug', 'warn', 'error']],
    ['warn', ['warn', 'error']],
    ['error', ['error']],
  ])('%s writes that level and above', (level, expected) => {
    setLogLevel(level);
    for (const method of METHODS) console[method](method);
    expect(written).toEqual(expected);
  });

  test('writes audit entries at every level and filters again afterwards', () => {
    setLogLevel('error');
    createAuditLogger({ enabled: true, getActor: () => ({ username: 'tommy', role: 'admin' }) })
      .record({}, { action: 'decision.add', outcome: 'success' });
    console.log('routine');
    expect(written).toEqual([expect.stringMatching(/^\[audit\] \{.*"action":"decision\.add"/)]);
  });

  test('filters again after an unfiltered write throws', () => {
    setLogLevel('error');
    const log = vi.spyOn(console, 'log').mockImplementationOnce(() => { throw new Error('closed'); });
    expect(() => logAlways('entry')).toThrow('closed');
    log.mockRestore();
    console.log('routine');
    expect(written).toEqual([]);
  });

  test('takes the level a database process was started with', () => {
    installTimestampedConsole('warn');
    expect(getLogLevel()).toBe('warn');
    installTimestampedConsole(undefined);
    installTimestampedConsole('unknown');
    expect(getLogLevel()).toBe('warn');
  });

  test('hands the level to database processes', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-log-level-'));
    const script = path.join(dir, 'worker.mjs');
    writeFileSync(script, 'process.send(process.argv.slice(2)); setInterval(() => {}, 1000);');
    setLogLevel('warn');
    const worker = new DatabaseWorker(pathToFileURL(script), { workerData: { dbPath: 'x' }, execArgv: [] });
    try {
      const args = await new Promise((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
      });
      expect(args).toEqual(['{"dbPath":"x"}', 'warn']);
    } finally {
      await worker.terminate();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
