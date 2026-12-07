import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, vi } from 'vitest';
import { StatisticsWorkerClient } from '../statistics-worker-client';

test('stops an idle process and starts another for the next request', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'crowdsec-web-ui-statistics-worker-'));
  const client = new StatisticsWorkerClient({
    dbPath: path.join(dir, 'statistics.db'),
    walEnabled: true,
    incrementalVacuumEnabled: true,
    journalSizeLimitBytes: -1,
    idleTimeoutMs: 20,
  });
  const state = client as unknown as { worker: { exited: boolean; terminate: () => Promise<number> } | null };
  try {
    await expect(client.request({ type: 'status' })).resolves.toMatchObject({ revision: 0 });
    const first = state.worker!;
    await vi.waitFor(() => expect(first.exited).toBe(true), { timeout: 5_000 });
    await expect(client.request({ type: 'status' })).resolves.toMatchObject({ revision: 0 });
    expect(state.worker).not.toBe(first);
  } finally {
    const last = state.worker;
    client.close();
    await last?.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
});
