import { setManualRefreshFlagsMock } from './harness';
import { describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { Alerts } from '../../Alerts';

function renderAlerts() {
  render(
    <MemoryRouter initialEntries={['/alerts']}>
      <Alerts />
    </MemoryRouter>,
  );
}

describe('Alerts page manual refresh', () => {
  test('shows the refresh controls when manual refresh is on for the Alerts page', async () => {
    setManualRefreshFlagsMock({ manualRefreshEnabled: true, alertsManualRefreshVisible: true });
    renderAlerts();

    expect(await screen.findByRole('button', { name: 'Delta Refresh' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Choose refresh type' })).toBeInTheDocument();
  });

  test.each([
    { manualRefreshEnabled: false, alertsManualRefreshVisible: true },
    { manualRefreshEnabled: true, alertsManualRefreshVisible: false },
    { manualRefreshEnabled: false, alertsManualRefreshVisible: false },
  ])('hides the refresh controls with %o', async (flags) => {
    setManualRefreshFlagsMock(flags);
    renderAlerts();

    expect(await screen.findByText('1.2.3.4')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delta Refresh' })).not.toBeInTheDocument();
  });
});
