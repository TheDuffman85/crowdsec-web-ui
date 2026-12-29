import { buildDashboardStatsResponse, createDeferred, fetchConfigMock, fetchDashboardStatsMock } from './harness';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useSearchParams } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resetExternalLinksCache } from '../../../lib/externalLinks';
import { Dashboard } from '../../Dashboard';

const link = {
  id: 'runbook',
  name: 'Runbook',
  url: 'https://example.com/{{instance}}/{{instance_name}}/{{scenario_name}}',
  description: null,
  places: ['scenario'],
  time_padding_minutes: 0,
  instance_ids: null,
  enabled: true,
  created_at: '',
  updated_at: '',
};

function setup(instances: { id: string; name: string }[], installed: object = link) {
  const config = { lookback_period: '7d', lookback_hours: 168, lookback_days: 7, refresh_interval: 0, simulations_enabled: true, instances };
  fetchConfigMock.mockResolvedValue(config);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ links: [installed] })));
}

function SelectBeta() {
  const [, setParams] = useSearchParams();
  return <button type="button" onClick={() => setParams({ instance: 'beta' })}>Select beta</button>;
}

const runbook = () => screen.findByRole('link', { name: 'Open in Runbook' });

afterEach(() => {
  vi.unstubAllGlobals();
  resetExternalLinksCache();
});

describe('Dashboard scenario links', () => {
  test('name the only instance, which is never selected', async () => {
    setup([{ id: 'alpha', name: 'Production' }], { ...link, instance_ids: ['alpha'] });
    render(<MemoryRouter><Dashboard /></MemoryRouter>);
    expect(await runbook()).toHaveAttribute('href', 'https://example.com/alpha/Production/ssh-bf');
  });

  test('belong to the instance of the shown statistics while another one loads', async () => {
    setup([{ id: 'alpha', name: 'A' }, { id: 'beta', name: 'B' }]);
    const beta = createDeferred<ReturnType<typeof buildDashboardStatsResponse>>();
    fetchDashboardStatsMock.mockImplementation((filters?: Record<string, string>) => (
      filters?.instance === 'beta' ? beta.promise : Promise.resolve(buildDashboardStatsResponse(filters))
    ));
    render(<MemoryRouter initialEntries={['/?instance=alpha']}><Dashboard /><SelectBeta /></MemoryRouter>);
    expect(await runbook()).toHaveAttribute('href', 'https://example.com/alpha/A/ssh-bf');

    await userEvent.click(screen.getByRole('button', { name: 'Select beta' }));
    await waitFor(() => expect(fetchDashboardStatsMock).toHaveBeenCalledWith(expect.objectContaining({ instance: 'beta' }), expect.anything()));
    expect(await runbook()).toHaveAttribute('href', 'https://example.com/alpha/A/ssh-bf');

    await act(async () => beta.resolve(buildDashboardStatsResponse()));
    await waitFor(async () => expect(await runbook()).toHaveAttribute('href', 'https://example.com/beta/B/ssh-bf'));
  });
});
