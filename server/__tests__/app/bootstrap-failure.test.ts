import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createController, destroyTempDir } from './harness';

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
beforeEach(() => {
  unhandled.length = 0;
  process.on('unhandledRejection', onUnhandled);
});
afterEach(() => { process.off('unhandledRejection', onUnhandled); });

/** The first bootstrap that gets past sign-in fails like it does on a full disk. */
function createFailingBootstrap() {
  const context = createController({ env: { CROWDSEC_BOOTSTRAP_RETRY_DELAY: '50ms', CROWDSEC_REFRESH_INTERVAL: '0' } });
  const purge = vi.spyOn(context.database, 'purgeCompletedAlertDeletions')
    .mockImplementationOnce(() => { throw new Error('database or disk is full'); });
  const close = () => {
    context.controller.stopBackgroundTasks();
    context.database.close();
    destroyTempDir();
  };
  return { ...context, purge, close };
}

const alertsStatus = async (controller: ReturnType<typeof createFailingBootstrap>['controller']) => (
  await controller.fetch(new Request('http://localhost/crowdsec/api/alerts?page=1'))).status;

test('a background bootstrap retry that fails is logged and tried again', async () => {
  const { controller, lapiClient, purge, close } = createFailingBootstrap();
  const errors = vi.spyOn(console, 'error');
  vi.spyOn(lapiClient, 'login').mockResolvedValueOnce(false);
  try {
    controller.startBackgroundTasks();
    await vi.waitFor(() => expect(purge.mock.calls.length).toBeGreaterThan(1), { timeout: 5_000 });
    expect(unhandled).toEqual([]);
    expect(errors.mock.calls.flat().join(' ')).toContain('database or disk is full');
    await vi.waitFor(async () => expect(await alertsStatus(controller)).toBe(200), { timeout: 5_000 });
  } finally {
    close();
  }
});

test('a bootstrap started by a request that fails is logged and tried again', async () => {
  const { controller, purge, close } = createFailingBootstrap();
  try {
    await alertsStatus(controller);
    await vi.waitFor(() => expect(purge.mock.calls.length).toBeGreaterThan(1), { timeout: 5_000 });
    expect(unhandled).toEqual([]);
  } finally {
    close();
  }
});
