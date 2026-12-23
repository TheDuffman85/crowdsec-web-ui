import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Link } from 'react-router-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { InspectorLink } from '../../components/InspectorLink';
import { inspectIp } from '../../lib/api';
import type { IpInspection } from '../../types';
import { IpInspector } from '../IpInspector';

vi.mock('../../lib/api', () => ({ inspectIp: vi.fn() }));
vi.mock('../../contexts/useRefresh', () => ({ useRefresh: () => ({ refreshSignal: 0 }) }));

function sample(): IpInspection {
  const decision = {
    id: '1', alert_id: '42', type: 'ban', value: '192.0.2.0/24', origin: 'cscli',
    scenario: 'office', stop_at: new Date(Date.now() + 60_000).toISOString(), simulated: false,
  };
  return {
    ip: '192.0.2.1',
    instances: [{
      instance_id: 'alpha', instance_name: 'Alpha', synced_through: new Date().toISOString(), incomplete: false,
      allowlist: { status: 'available', allowlisted: true, reason: 'internal VPN' },
      decisions: [decision, { ...decision, id: '2', alert_id: null, value: '192.0.2.1', simulated: true }],
    }, {
      instance_id: 'beta', instance_name: 'Beta', synced_through: null, incomplete: true,
      allowlist: { status: 'unavailable', allowlisted: false }, decisions: [],
    }],
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('IP Inspector', () => {
  test('validates a single IP and distinguishes simulated matches, partial coverage and failed checks', async () => {
    const user = userEvent.setup();
    vi.mocked(inspectIp).mockResolvedValue(sample());
    render(<MemoryRouter><IpInspector /></MemoryRouter>);
    const input = screen.getByRole('textbox');
    await user.type(input, '192.0.2.0/24{Enter}');
    expect(screen.getByRole('alert')).toHaveTextContent('without a network prefix');
    expect(inspectIp).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, ' 192.0.2.1 {Enter}');
    expect(await screen.findByText('192.0.2.0/24')).toBeInTheDocument();
    expect(inspectIp).toHaveBeenCalledWith('192.0.2.1', 'all', expect.any(AbortSignal));
    expect(screen.getByText('Active decisions · 1')).toBeInTheDocument();
    expect(screen.getByText('Simulation · 1')).toBeInTheDocument();
    expect(screen.getByText('internal VPN')).toBeInTheDocument();
    expect(screen.getByText('Unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Not listed')).not.toBeInTheDocument();
    expect(screen.getByText(/incomplete or out of date/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View Alert #42' })).toHaveAttribute('href', '/alerts?id=42&instance=all&alert_instance=alpha');
  });

  test('cancels the previous scope on navigation and retries the same IP after a failure', async () => {
    const user = userEvent.setup();
    const data = sample();
    data.instances = data.instances.slice(0, 1);
    vi.mocked(inspectIp).mockImplementationOnce(() => new Promise(() => {}))
      .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(data);
    render(<MemoryRouter initialEntries={['/?ip=192.0.2.1']}>
      <Link to="/?ip=192.0.2.1&instance=alpha">Alpha only</Link>
      <IpInspector />
    </MemoryRouter>);
    await user.click(screen.getByText('Alpha only'));
    expect(vi.mocked(inspectIp).mock.calls[0][2].aborted).toBe(true);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not inspect');
    await user.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('link', { name: 'View Alert #42' })).toHaveAttribute('href', '/alerts?id=42&instance=alpha');
    expect(inspectIp).toHaveBeenLastCalledWith('192.0.2.1', 'alpha', expect.any(AbortSignal));
  });

  test('removes expired decisions without another request', async () => {
    vi.useFakeTimers();
    vi.mocked(inspectIp).mockResolvedValue(sample());
    await act(async () => {
      render(<MemoryRouter initialEntries={['/?ip=192.0.2.1']}><IpInspector /></MemoryRouter>);
    });
    expect(screen.getByText('192.0.2.0/24')).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(60_000));
    expect(screen.queryByText('192.0.2.0/24')).not.toBeInTheDocument();
    expect(screen.getByText('Active decisions · 0')).toBeInTheDocument();
    expect(inspectIp).toHaveBeenCalledTimes(1);
  });

  test('links individual addresses in their original scope without opening the parent row', async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    render(<MemoryRouter><div onClick={open}>
      {['2001:db8::1', '::', '192.0.2.0/24', 'not-an-ip'].map((value) => (
        <InspectorLink key={value} value={value} instance="alpha" />
      ))}
    </div></MemoryRouter>);
    const link = screen.getByRole('link', { name: 'Inspect 2001:db8::1' });
    expect(link).toHaveAttribute('href', '/ip-inspector?ip=2001%3Adb8%3A%3A1&instance=alpha');
    await user.click(link);
    expect(open).not.toHaveBeenCalled();
  });
});
