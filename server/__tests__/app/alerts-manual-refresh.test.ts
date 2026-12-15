import { afterEach, describe, expect, test } from 'vitest';
import { createController, destroyTempDir } from './harness';

const controllers: ReturnType<typeof createController>['controller'][] = [];

function start(options: Parameters<typeof createController>[0] = {}) {
  const result = createController(options);
  controllers.push(result.controller);
  return result;
}

function update(visible: unknown) {
  return new Request('http://localhost/crowdsec/api/config/alerts-manual-refresh', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ visible }),
  });
}

async function readConfig(controller: ReturnType<typeof createController>['controller']) {
  return (await controller.fetch(new Request('http://localhost/crowdsec/api/config'))).json();
}

afterEach(() => {
  for (const controller of controllers.splice(0)) {
    controller.stopBackgroundTasks();
    controller.database.close();
  }
  destroyTempDir();
});

describe('manual refresh on the Alerts page', () => {
  test('defaults off and persists changes across restart', async () => {
    const { controller, database } = start();
    expect(await readConfig(controller)).toMatchObject({ alerts_manual_refresh_visible: false });
    expect((await readConfig(controller)).managed_settings).not.toHaveProperty('alerts_manual_refresh_visible');

    const response = await controller.fetch(update(true));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, alerts_manual_refresh_visible: true });
    expect(database.getMeta('alerts_manual_refresh_visible')?.value).toBe('true');
    expect(await readConfig(controller)).toMatchObject({ alerts_manual_refresh_visible: true });

    controller.stopBackgroundTasks();
    database.close();
    controllers.pop();
    const restarted = start().controller;
    expect(await readConfig(restarted)).toMatchObject({ alerts_manual_refresh_visible: true });
  });

  test.each(['false', 'true'])('lets the configuration override the saved value with %s and locks updates', async (visible) => {
    const { controller, database } = start();
    await controller.fetch(update(visible !== 'true'));
    controller.stopBackgroundTasks();
    database.close();
    controllers.pop();

    const managed = start({ env: { CONFIG_UI_ALERTS_MANUAL_REFRESH_VISIBLE: visible } });
    expect(await readConfig(managed.controller)).toMatchObject({
      alerts_manual_refresh_visible: visible === 'true',
      managed_settings: {
        alerts_manual_refresh_visible: { path: 'ui.alertsManualRefreshVisible', env: 'CONFIG_UI_ALERTS_MANUAL_REFRESH_VISIBLE' },
      },
    });
    const response = await managed.controller.fetch(update(visible !== 'true'));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'MANAGED_BY_CONFIG' });
    expect(managed.database.getMeta('alerts_manual_refresh_visible')?.value).toBe(String(visible !== 'true'));
  });

  test('rejects invalid values and changes from users who cannot manage settings', async () => {
    const { controller } = start();
    expect((await controller.fetch(update('true'))).status).toBe(400);
    expect(await readConfig(controller)).toMatchObject({ alerts_manual_refresh_visible: false });

    const readOnly = start({ env: { CONFIG_UI_READ_ONLY: 'true' } });
    expect((await readOnly.controller.fetch(update(true))).status).toBe(403);
    expect(readOnly.database.getMeta('alerts_manual_refresh_visible')).toBeNull();
  });
});
