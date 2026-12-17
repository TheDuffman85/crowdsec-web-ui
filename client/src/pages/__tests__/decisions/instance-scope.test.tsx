import { toPaginatedDecisions } from './harness';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, type Location } from 'react-router-dom';
import * as api from '../../../lib/api';
import { Decisions } from '../../Decisions';
import { Sidebar } from '../../../components/Sidebar';
import { NotificationUnreadContext } from '../../../contexts/notification-unread-context';

function renderDecisions(url: string) {
  const current: { location?: Location } = {};
  function Probe() {
    current.location = useLocation();
    return current.location.pathname === '/decisions' ? <Decisions /> : null;
  }
  render(
    <MemoryRouter initialEntries={[url]}>
      <NotificationUnreadContext.Provider value={{ unreadCount: 0, setUnreadCount: vi.fn(), refreshUnreadCount: vi.fn() }}>
        <Sidebar isOpen onClose={vi.fn()} onToggle={vi.fn()} />
      </NotificationUnreadContext.Provider>
      <Probe />
    </MemoryRouter>,
  );
  return current;
}

const params = (current: { location?: Location }) => Object.fromEntries(new URLSearchParams(current.location!.search));
const instanceSelector = () => screen.findByRole('combobox', { name: 'Instance' });

describe('Decisions page instance scope', () => {
  beforeEach(async () => {
    const config = await api.fetchConfig();
    vi.mocked(api.fetchConfig).mockResolvedValue({
      ...config,
      instances: ['east', 'west'].map((id) => ({ id, name: id.toUpperCase(), lapi_status: config.lapi_status, sync_status: config.sync_status, prometheus: [] })),
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ update_available: false })));
    vi.mocked(api.fetchDecisionsPaginated).mockClear();
  });

  test('opening an alert keeps the all-instances scope', async () => {
    vi.mocked(api.fetchDecisionsPaginated).mockResolvedValue(toPaginatedDecisions([
      { id: 700, instance_id: 'west', created_at: '2026-03-23T10:00:00Z', value: '203.0.113.70', expired: false, is_duplicate: false, detail: { origin: 'crowdsec', type: 'ban', reason: 'ssh', action: 'ban', country: 'DE', as: 'AS', duration: '4h', expiration: '2099-01-01T00:00:00Z', alert_id: 70 } },
    ]));
    const current = renderDecisions('/decisions?instance=all');
    await userEvent.click((await screen.findAllByTitle(/#70/))[0]);
    expect(current.location!.pathname).toBe('/alerts');
    expect(params(current)).toEqual({ id: '70', instance: 'all', alert_instance: 'west' });
    expect(await instanceSelector()).toHaveTextContent('All instances');
  });

  test('an alert filter queries the alert instance, keeps the scope, and clears completely', async () => {
    const current = renderDecisions('/decisions?alert_id=70&instance=all&alert_instance=west');
    await waitFor(() => expect(api.fetchDecisionsPaginated).toHaveBeenLastCalledWith(1, 50, expect.objectContaining({ alert_id: '70', instance: 'west' })));
    expect(await instanceSelector()).toHaveTextContent('All instances');
    await userEvent.click(await screen.findByRole('button', { name: 'Clear Alert #70' }));
    expect(params(current)).toEqual({ instance: 'all' });
    await waitFor(() => expect(api.fetchDecisionsPaginated).toHaveBeenLastCalledWith(1, 50, expect.objectContaining({ instance: 'all' })));
  });

  test.each([
    ['/decisions?alert_id=70&instance=west', 'All instances', { alert_id: '70', alert_instance: 'west', instance: 'all' }],
    ['/decisions?alert_id=70&instance=all&alert_instance=west', 'WEST', { alert_id: '70', instance: 'west' }],
    ['/decisions?alert_id=70&instance=all&alert_instance=west', 'EAST', { instance: 'east' }],
  ])('switching %s to %s never applies the alert filter to another instance', async (url, option, expected) => {
    const current = renderDecisions(url);
    await userEvent.click(await instanceSelector());
    await userEvent.click(screen.getByRole('option', { name: option }));
    expect(params(current)).toEqual(expected);
  });
});
