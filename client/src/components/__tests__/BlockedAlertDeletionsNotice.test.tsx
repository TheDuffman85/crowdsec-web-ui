import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, test, vi } from 'vitest';
import type { BlockedAlertDeletionInstance } from '../../types';
import { BlockedAlertDeletionsNotice } from '../BlockedAlertDeletionsNotice';

let blockedAlertDeletions: BlockedAlertDeletionInstance[] | undefined;
vi.mock('../../contexts/useRefresh', () => ({ useRefresh: () => ({ blockedAlertDeletions }) }));

const REASON = 'access forbidden from this IP (172.20.0.5)';
const blocked = (id: string, queued: number, minute = 0): BlockedAlertDeletionInstance => ({
  instanceId: id, instanceName: id.toUpperCase(), queued, reason: REASON,
  lastRequestedAt: new Date(Date.UTC(2026, 11, 29, 10, minute)).toISOString(),
});
const hide = () => userEvent.click(screen.getByRole('button', { name: 'Hide' }));

function renderNotice(path = '/alerts') {
  return render(<MemoryRouter initialEntries={[path]}><BlockedAlertDeletionsNotice /></MemoryRouter>);
}

describe('BlockedAlertDeletionsNotice', () => {
  test.each([['no data yet', undefined], ['nothing blocked', []]])('stays hidden with %s', (_label, value) => {
    blockedAlertDeletions = value;
    renderNotice();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test('explains the refusal and links to the setup guide', () => {
    blockedAlertDeletions = [blocked('home', 314)];
    renderNotice();
    expect(screen.getByRole('status')).toHaveTextContent(
      `HOME refuses to delete alerts: ${REASON}. Alerts deleted here that still exist in CrowdSec: 314.`,
    );
    expect(screen.getByRole('status')).toHaveTextContent('api.server.trusted_ips');
    expect(screen.getByRole('link', { name: 'Learn more' })).toHaveAttribute(
      'href',
      'https://github.com/TheDuffman85/crowdsec-web-ui#trusted-ips-for-alert-deletion',
    );
  });

  test('follows the selected instance', () => {
    blockedAlertDeletions = [blocked('home', 3), blocked('edge', 5)];
    const { unmount } = renderNotice('/alerts?instance=all');
    expect(screen.getByRole('status')).toHaveTextContent(/HOME refuses.*EDGE refuses/);
    unmount();

    const edge = renderNotice('/alerts?instance=edge');
    expect(screen.getByRole('status')).toHaveTextContent('EDGE refuses');
    expect(screen.getByRole('status')).not.toHaveTextContent('HOME');
    edge.unmount();

    renderNotice('/alerts?instance=other');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test('stays dismissed until another alert is deleted', async () => {
    blockedAlertDeletions = [blocked('home', 3)];
    const first = renderNotice();
    await hide();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    first.unmount();

    // Also after a reload, and when some of the alerts have expired.
    blockedAlertDeletions = [blocked('home', 1)];
    const reloaded = renderNotice();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    reloaded.unmount();

    // One more deletion counts although another one expired meanwhile.
    blockedAlertDeletions = [blocked('home', 1, 5)];
    renderNotice();
    expect(screen.getByRole('status')).toHaveTextContent('HOME refuses');
    await hide();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test('dismisses only the instances it shows', async () => {
    blockedAlertDeletions = [blocked('home', 3), blocked('edge', 5)];
    const home = renderNotice('/alerts?instance=home');
    await hide();
    home.unmount();

    renderNotice('/alerts?instance=all');
    expect(screen.getByRole('status')).toHaveTextContent('EDGE refuses');
    expect(screen.getByRole('status')).not.toHaveTextContent('HOME');
  });

  test('keeps dismissals of another deployment on the same origin apart', async () => {
    blockedAlertDeletions = [blocked('home', 3)];
    try {
      window.__BASE_PATH__ = '/first';
      const first = renderNotice();
      await hide();
      first.unmount();

      window.__BASE_PATH__ = '/second';
      const second = renderNotice();
      expect(screen.getByRole('status')).toHaveTextContent('HOME refuses');
      second.unmount();

      window.__BASE_PATH__ = '/first';
      renderNotice();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    } finally {
      delete window.__BASE_PATH__;
    }
  });

  test('keeps what other tabs dismissed', async () => {
    blockedAlertDeletions = [blocked('home', 3), blocked('edge', 5)];
    const homeTab = renderNotice('/alerts?instance=home');
    const edgeTab = renderNotice('/alerts?instance=edge');
    await userEvent.click(within(homeTab.container).getByRole('button', { name: 'Hide' }));
    await userEvent.click(within(edgeTab.container).getByRole('button', { name: 'Hide' }));
    homeTab.unmount();
    edgeTab.unmount();

    renderNotice('/alerts?instance=all');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test('does not replace a newer dismissal of another tab', async () => {
    blockedAlertDeletions = [blocked('home', 3)];
    const staleTab = renderNotice();
    blockedAlertDeletions = [blocked('home', 4, 5)];
    const currentTab = renderNotice();
    await userEvent.click(within(currentTab.container).getByRole('button', { name: 'Hide' }));
    await userEvent.click(within(staleTab.container).getByRole('button', { name: 'Hide' }));
    staleTab.unmount();
    currentTab.unmount();

    renderNotice();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test.each(['constructor', '__proto__'])('works for an instance with the ID %s', async (id) => {
    blockedAlertDeletions = [blocked(id, 3)];
    const first = renderNotice();
    expect(screen.getByRole('status')).toHaveTextContent('refuses to delete alerts');
    await hide();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    first.unmount();

    renderNotice();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  test('can be dismissed without browser storage', async () => {
    const setItem = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked'); });
    const getItem = vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => { throw new Error('blocked'); });
    blockedAlertDeletions = [blocked('home', 3)];
    renderNotice();
    await hide();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    setItem.mockRestore();
    getItem.mockRestore();
  });
});
