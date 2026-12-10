import './harness';
import { SettingsRouter } from './router';
import { describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Settings } from '../../Settings';
import { fetchConfig } from '../../../lib/api';
import { ToastContext } from '../../../contexts/toast-context';
import type { ConfigResponse } from '../../../types';

function mockConfig(canManageSettings: boolean) {
  vi.mocked(fetchConfig).mockResolvedValue({
    lookback_period: '168h',
    lookback_hours: 168,
    lookback_days: 7,
    refresh_interval: 30000,
    current_interval_name: '30s',
    lapi_status: { isConnected: true, lastCheck: null, lastError: null, offline_since: null },
    sync_status: { isSyncing: false, progress: 100, message: 'done', startedAt: null, completedAt: null },
    simulations_enabled: true,
    machine_features_enabled: false,
    origin_features_enabled: false,
    permissions: canManageSettings
      ? { mode: 'admin', can_manage_enforcement: true, can_manage_settings: true }
      : { mode: 'read-only', can_manage_enforcement: false, can_manage_settings: false },
  } as ConfigResponse);
}

function renderSettings() {
  const addToast = vi.fn();
  render(
    <ToastContext.Provider value={{ toasts: [], addToast, removeToast: vi.fn() }}>
      <SettingsRouter tab="export"><Settings /></SettingsRouter>
    </ToastContext.Provider>,
  );
  return { addToast };
}

describe('Settings export', () => {
  test('hides the export tab from users who cannot manage settings', async () => {
    mockConfig(false);
    renderSettings();
    expect(await screen.findByRole('tab', { name: 'pages.settings.account' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.queryByRole('tab', { name: 'pages.settings.export' })).not.toBeInTheDocument();
  });

  test('checks permissions, then downloads the selected data', async () => {
    const user = userEvent.setup();
    mockConfig(true);
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { addToast } = renderSettings();

    expect(await screen.findByRole('tab', { name: 'pages.settings.export' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByLabelText('pages.settings.exportAlerts')).toBeChecked();
    expect(screen.getByLabelText('pages.settings.exportDecisions')).toBeChecked();

    await user.click(screen.getByLabelText('pages.settings.exportAlerts'));
    await user.click(screen.getByRole('button', { name: 'pages.settings.exportDownload' }));

    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(fetchMock).toHaveBeenCalledWith('/api/export?alerts=false&decisions=true', { method: 'HEAD' });
    const link = click.mock.contexts[0] as HTMLAnchorElement;
    expect(link.getAttribute('href')).toBe('/api/export?alerts=false&decisions=true');
    expect(link.hasAttribute('download')).toBe(true);
    expect(link.isConnected).toBe(false);
    expect(addToast).toHaveBeenCalledWith('pages.settings.exportStarted', 'success');
  });

  test('requires a selection', async () => {
    const user = userEvent.setup();
    mockConfig(true);
    renderSettings();
    await user.click(await screen.findByLabelText('pages.settings.exportAlerts'));
    await user.click(screen.getByLabelText('pages.settings.exportDecisions'));

    expect(screen.getByRole('button', { name: 'pages.settings.exportDownload' })).toBeDisabled();
    expect(screen.getByText('pages.settings.exportSelectionRequired')).toBeInTheDocument();
  });

  test('shows an error instead of downloading when the check fails', async () => {
    const user = userEvent.setup();
    mockConfig(true);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 403 })));
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const { addToast } = renderSettings();

    await user.click(await screen.findByRole('button', { name: 'pages.settings.exportDownload' }));

    await waitFor(() => expect(addToast).toHaveBeenCalledWith('pages.settings.exportError', 'danger'));
    expect(click).not.toHaveBeenCalled();
  });
});
