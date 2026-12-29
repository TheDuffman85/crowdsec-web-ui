import { act, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Link, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { InspectorLink } from '../../components/InspectorLink';
import { dismissCtiHint, fetchCtiHint, inspectIp, lookupCti } from '../../lib/api';
import type { CtiLookup } from '../../../../shared/cti';
import type { IpInspection } from '../../types';
import { IpInspector } from '../IpInspector';
import { resetExternalLinksCache } from '../../lib/externalLinks';
import { DEFAULT_EXTERNAL_LINKS } from '../../../../shared/external-links';

vi.mock('../../lib/api', () => ({ inspectIp: vi.fn(), lookupCti: vi.fn(), fetchCtiHint: vi.fn(), dismissCtiHint: vi.fn() }));
let refresh: { refreshSignal: number; ipInspectorEnabled?: boolean; lapiConnections?: Record<string, boolean> };
vi.mock('../../contexts/useRefresh', () => ({ useRefresh: () => refresh }));

beforeEach(() => {
  refresh = { refreshSignal: 0, ipInspectorEnabled: true };
  vi.mocked(lookupCti).mockResolvedValue({ status: 'off' });
  vi.mocked(fetchCtiHint).mockResolvedValue({ visible: false });
  vi.mocked(dismissCtiHint).mockResolvedValue();
});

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
  window.localStorage.clear();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('CrowdSec CTI', () => {
  const page = () => <MemoryRouter initialEntries={['/?ip=192.0.2.1']}><IpInspector /></MemoryRouter>;
  const found: CtiLookup = {
    status: 'found', fetched_at: '2026-01-01T00:00:00.000Z',
    report: {
      reputation: 'malicious', score: 4, background_noise: 0, first_seen: '2025-01-01T00:00:00.000Z', last_seen: null,
      behaviors: [{ label: 'SSH Bruteforce', description: 'Reported for brute force' }], classifications: [], false_positives: [],
      cves: ['CVE-2024-1234'], reverse_dns: 'host.example.com',
    },
  };

  test('looks an address up once, however often the page refreshes', async () => {
    vi.mocked(inspectIp).mockResolvedValue(sample());
    vi.mocked(lookupCti).mockResolvedValue(found);
    const { rerender } = render(page());
    expect(await screen.findByText('Malicious')).toBeInTheDocument();
    expect(screen.getByText('4 / 5')).toBeInTheDocument();
    expect(screen.getByText(/^Looked up /)).toBeInTheDocument();
    expect(screen.getByText('0 / 10')).toBeInTheDocument();
    expect(screen.getByText('SSH Bruteforce')).toHaveAttribute('title', 'Reported for brute force');
    expect(screen.getByText('CVE-2024-1234')).toBeInTheDocument();
    expect(screen.queryByText('Last seen')).not.toBeInTheDocument();
    for (const refreshSignal of [1, 2]) {
      refresh = { ...refresh, refreshSignal };
      await act(async () => rerender(page()));
    }
    expect(vi.mocked(inspectIp).mock.calls.length).toBeGreaterThan(1);
    expect(lookupCti).toHaveBeenCalledTimes(1);
    expect(lookupCti).toHaveBeenCalledWith('192.0.2.1', expect.any(AbortSignal));
  });

  test.each([
    ['not_found', /no information about this address/], ['not_public', /are not looked up/], ['rejected', /rejected the CTI API key/],
    ['limited', /quota or rate limit/], ['failed', /Could not get data/],
  ] as const)('explains %s without hiding the decisions', async (status, message) => {
    vi.mocked(inspectIp).mockResolvedValue(sample());
    if (status === 'failed') vi.mocked(lookupCti).mockRejectedValue(new Error('offline'));
    else vi.mocked(lookupCti).mockResolvedValue(status === 'not_found' ? { status, fetched_at: '2026-01-01T00:00:00.000Z' } : { status });
    render(page());
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(await screen.findByText('192.0.2.0/24')).toBeInTheDocument();
  });

  test('shows nothing without a key and still answers when the decisions cannot be read', async () => {
    vi.mocked(inspectIp).mockRejectedValue(new Error('offline'));
    const { unmount } = render(page());
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('CrowdSec CTI')).not.toBeInTheDocument();
    unmount();
    vi.mocked(lookupCti).mockResolvedValue(found);
    render(page());
    expect(await screen.findByText('Malicious')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  test('says where to add a key until that is dismissed for good', async () => {
    const user = userEvent.setup();
    vi.mocked(fetchCtiHint).mockResolvedValue({ visible: true });
    render(<MemoryRouter><IpInspector /></MemoryRouter>);
    expect(await screen.findByText(/Settings → Integrations/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Add key' })).toHaveAttribute('href', '/settings?tab=integrations#cti');
    await user.click(screen.getByRole('button', { name: "Don't show again" }));
    expect(screen.queryByText(/Settings → Integrations/)).not.toBeInTheDocument();
    expect(dismissCtiHint).toHaveBeenCalledTimes(1);
    expect(lookupCti).not.toHaveBeenCalled();
  });
});

describe('IP Inspector', () => {
  test('opens the inspected address in CrowdSec CTI', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      links: DEFAULT_EXTERNAL_LINKS.map((link) => ({ ...link, description: null, time_padding_minutes: 15, instance_ids: null, enabled: true, created_at: '', updated_at: '' })),
    })));
    vi.mocked(inspectIp).mockResolvedValue(sample());
    const { unmount } = render(<MemoryRouter initialEntries={['/?ip=192.0.2.1']}><IpInspector /></MemoryRouter>);
    const link = await within(await screen.findByRole('heading', { name: '192.0.2.1' })).findByRole('link', { name: '192.0.2.1' });
    expect(link).toHaveAttribute('href', 'https://app.crowdsec.net/cti/192.0.2.1');
    expect(link).toHaveAttribute('title', '192.0.2.1 · Open in CrowdSec CTI');
    unmount();
    vi.unstubAllGlobals();
    resetExternalLinksCache();
  });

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

  test('finishes a slow lookup across refreshes and then repeats it once', async () => {
    const finish: Array<(data: IpInspection) => void> = [];
    vi.mocked(inspectIp).mockImplementation(() => new Promise((resolve) => { finish.push(resolve); }));
    const page = () => <MemoryRouter initialEntries={['/?ip=192.0.2.1']}><IpInspector /></MemoryRouter>;
    const { rerender, unmount } = render(page());
    for (const refreshSignal of [1, 2, 3]) {
      refresh = { ...refresh, refreshSignal };
      rerender(page());
    }
    expect(inspectIp).toHaveBeenCalledTimes(1);
    expect(vi.mocked(inspectIp).mock.calls[0][2].aborted).toBe(false);

    await act(async () => finish[0](sample()));
    expect(screen.getByText('192.0.2.0/24')).toBeInTheDocument();
    expect(inspectIp).toHaveBeenCalledTimes(2);
    await act(async () => finish[1](sample()));
    expect(inspectIp).toHaveBeenCalledTimes(2);

    // Idle again: the next refresh starts a lookup, and leaving the page cancels it.
    refresh = { ...refresh, refreshSignal: 4 };
    rerender(page());
    expect(inspectIp).toHaveBeenCalledTimes(3);
    unmount();
    expect(vi.mocked(inspectIp).mock.calls[2][2].aborted).toBe(true);
  });

  test('waits for the config, then asks only the saved instance', async () => {
    window.localStorage.setItem('crowdsec-web-ui:instance-scope', 'beta');
    vi.mocked(inspectIp).mockResolvedValue(sample());
    refresh = { refreshSignal: 0 };
    const page = () => <MemoryRouter initialEntries={['/?ip=192.0.2.1']}>
      <InspectorLink value="192.0.2.9" instance="alpha" />
      <IpInspector />
    </MemoryRouter>;
    const { rerender } = render(page());
    expect(screen.getByRole('status')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(inspectIp).not.toHaveBeenCalled();

    refresh = { refreshSignal: 0, ipInspectorEnabled: true, lapiConnections: { alpha: true, beta: true } };
    rerender(page());
    expect(await screen.findByText('192.0.2.0/24')).toBeInTheDocument();
    expect(vi.mocked(inspectIp).mock.calls.map(([, scope]) => scope)).toEqual(['beta']);
  });

  test.each([
    ['a removed instance', 'gone', { alpha: true, beta: true }],
    ['a single instance', 'alpha', { alpha: true }],
  ])('inspects all instances when the saved scope is for %s', async (_case, saved, lapiConnections) => {
    window.localStorage.setItem('crowdsec-web-ui:instance-scope', saved);
    vi.mocked(inspectIp).mockResolvedValue(sample());
    refresh = { ...refresh, lapiConnections };
    render(<MemoryRouter initialEntries={['/?ip=192.0.2.1']}><IpInspector /></MemoryRouter>);
    expect(await screen.findByText('192.0.2.0/24')).toBeInTheDocument();
    expect(inspectIp).toHaveBeenCalledWith('192.0.2.1', 'all', expect.any(AbortSignal));
  });

  test('leaves the page and drops the inspection links when disabled', () => {
    refresh.ipInspectorEnabled = false;
    render(<MemoryRouter initialEntries={['/ip-inspector?ip=192.0.2.1']}>
      <InspectorLink value="192.0.2.1" instance="alpha" />
      <Routes>
        <Route path="/" element={<p>Dashboard</p>} />
        <Route path="/ip-inspector" element={<IpInspector />} />
      </Routes>
    </MemoryRouter>);
    expect(screen.getByText('Dashboard')).toBeInTheDocument();
    expect(screen.getByText('192.0.2.1')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(inspectIp).not.toHaveBeenCalled();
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
