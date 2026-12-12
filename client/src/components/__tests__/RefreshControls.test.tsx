import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { RefreshControls } from '../RefreshControls';

const refreshNowMock = vi.fn();
let enabled = true;
vi.mock('../../contexts/useRefresh', () => ({
  useRefresh: () => ({ manualRefreshEnabled: enabled, lastUpdated: null, refreshNow: refreshNowMock }),
}));

describe('Header refresh controls', () => {
  beforeEach(() => {
    enabled = true;
    refreshNowMock.mockReset().mockResolvedValue(undefined);
  });

  test('hides manual refresh controls when the feature is disabled', () => {
    enabled = false;
    render(<RefreshControls />);
    expect(screen.queryByRole('button', { name: 'Delta Refresh' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Choose refresh type' })).not.toBeInTheDocument();
  });

  test('runs a delta refresh from the compact default button', async () => {
    const user = userEvent.setup();
    render(<RefreshControls />);

    await user.click(await screen.findByRole('button', { name: 'Delta Refresh' }));

    expect(refreshNowMock).toHaveBeenCalledWith('delta');
  });

  test('offers latest-window refresh in the dropdown', async () => {
    const user = userEvent.setup();
    render(<RefreshControls />);

    await user.click(await screen.findByRole('button', { name: 'Choose refresh type' }));
    await user.click(screen.getByRole('menuitem', { name: 'Latest Window' }));

    expect(refreshNowMock).toHaveBeenCalledWith('latest');
  });

  test('requires confirmation before starting a full historical refresh', async () => {
    const user = userEvent.setup();
    render(<RefreshControls />);

    await user.click(await screen.findByRole('button', { name: 'Choose refresh type' }));
    await user.click(screen.getByRole('menuitem', { name: 'Full' }));
    expect(refreshNowMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Run full refresh' }));
    expect(refreshNowMock).toHaveBeenCalledWith('full');
  });
});
