import { useEffect, useState } from 'react';
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { RefreshProvider } from '../RefreshContext';
import { useRefresh } from '../useRefresh';
import { clearGetCaches, fetchConfig } from '../../lib/api';

// Uses the real API client, whose reuse of recent and running reads must not hide a pushed change.
class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static latest: FakeWebSocket;
  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;

  constructor() {
    FakeWebSocket.latest = this;
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
}

function configResponse(queued: number): Response {
  return Response.json({
    refresh_interval: 0,
    instances: [{ id: 'home', name: 'Home', ...(queued > 0 ? { blocked_alert_deletions: { queued, reason: 'forbidden', last_requested_at: '2026-12-29T10:00:00.000Z' } } : {}) }],
  });
}

function BlockedProbe() {
  const { blockedAlertDeletions = [] } = useRefresh();
  return <span data-testid="queued">{blockedAlertDeletions[0]?.queued ?? 'none'}</span>;
}

describe('RefreshContext with the real API client and automatic refresh off', () => {
  let queued = 0;
  const fetchMock = vi.fn(async (): Promise<Response> => configResponse(queued));
  const settle = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const pushChange = () => act(async () => {
    FakeWebSocket.latest.onmessage?.({ data: JSON.stringify({ type: 'config-changed', instance_ids: ['home'] }) });
  });

  beforeEach(async () => {
    vi.useFakeTimers();
    queued = 0;
    clearGetCaches();
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('WebSocket', FakeWebSocket);
    render(<RefreshProvider><BlockedProbe /></RefreshProvider>);
    await settle();
    act(() => FakeWebSocket.latest.open());
    await settle(10_000);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('loads a pushed change although a page has just read the config', async () => {
    await act(async () => { await fetchConfig(); });
    queued = 3;
    await pushChange();
    await settle(60_000);
    expect(screen.getByTestId('queued')).toHaveTextContent('3');

    await act(async () => { await fetchConfig(); });
    queued = 0;
    await pushChange();
    await settle(60_000);
    expect(screen.getByTestId('queued')).toHaveTextContent('none');
  });

  test('does not wait for or fall back to a config read that started before the change', async () => {
    let answerOldRead: (response: Response) => void = () => {};
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => { answerOldRead = resolve; }));
    act(() => { window.dispatchEvent(new Event('manual-refresh-setting-changed')); });
    queued = 3;
    await pushChange();
    await settle();
    expect(screen.getByTestId('queued')).toHaveTextContent('3');

    answerOldRead(configResponse(0));
    await settle(60_000);
    expect(screen.getByTestId('queued')).toHaveTextContent('3');
    expect((await fetchConfig()).instances?.[0].blocked_alert_deletions?.queued).toBe(3);
  });

  test('loads a change missed while the connection was down although the config was just read', async () => {
    act(() => FakeWebSocket.latest.close());
    await settle(1_000);
    await act(async () => { await fetchConfig(); });
    queued = 3;
    act(() => FakeWebSocket.latest.open());
    await settle();
    expect(screen.getByTestId('queued')).toHaveTextContent('3');
  });

  test('does not answer a pushed update of one instance with a read made just before for another', async () => {
    function ReadingProbe() {
      const { refreshSignal } = useRefresh();
      const [read, setRead] = useState<number>();
      useEffect(() => {
        void fetchConfig().then((config) => setRead(config.instances?.[0].blocked_alert_deletions?.queued ?? 0));
      }, [refreshSignal]);
      return <span data-testid="read">{read}</span>;
    }
    render(<RefreshProvider><ReadingProbe /></RefreshProvider>);
    act(() => FakeWebSocket.latest.open());
    const push = (instanceId: string) => act(async () => {
      FakeWebSocket.latest.onmessage?.({ data: JSON.stringify({ type: 'cache-updated', updated_at: `2026-12-30T10:00:00.${queued}00Z`, instance_ids: [instanceId] }) });
    });
    queued = 1;
    await push('home');
    await settle(100);
    queued = 2;
    await push('office');
    await settle(100);
    expect(screen.getByTestId('read')).toHaveTextContent('2');
  });

  test('polls as often as the instance with the shortest interval is refreshed', async () => {
    fetchMock.mockImplementation(async () => Response.json({
      refresh_interval: 300_000,
      instances: [{ id: 'home', name: 'Home' }, { id: 'office', name: 'Office', sync_overrides: { refreshIntervalMs: 10_000 } }],
    }));
    await pushChange();
    await settle(1_000);
    fetchMock.mockClear();
    await settle(30_500);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  });
});
