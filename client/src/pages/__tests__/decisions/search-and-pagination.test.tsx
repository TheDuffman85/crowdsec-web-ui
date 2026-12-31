import { createDeferred, flushDecisionSearchDebounce, installControlledIntersectionObserver, setRefreshSignalMock, toPaginatedDecisions } from './harness';
import { describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Profiler, StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import * as api from '../../../lib/api';
import { Decisions } from '../../Decisions';
import { QUICK_FILTERS_STORAGE_KEY } from '../../../lib/quickFilters';
import { type DecisionListItem, type PaginatedResponse } from '../../../types';

async function expandDecisionSearch() {
  const wasCollapsed = screen.queryByPlaceholderText('Filter decisions...') === null;
  if (wasCollapsed) {
    const toggle = screen.getByRole('button', { name: 'Expand search' });
    await userEvent.click(toggle);
  }
  const input = await screen.findByPlaceholderText('Filter decisions...');
  if (wasCollapsed) expect(input).toHaveFocus();
  expect(screen.getByRole('button', { name: 'Search syntax help' })).toBeInTheDocument();
  const collapseButton = screen.getByRole('button', { name: 'Collapse search' });
  expect(collapseButton).toHaveAttribute('aria-expanded', 'true');
  const help = screen.getByRole('button', { name: 'Search syntax help' });
  expect(help).toHaveClass('border-l-0');
  expect(collapseButton.previousElementSibling).toContainElement(input);
  expect(input.parentElement).toHaveClass('rounded-r-none');
  expect(input.compareDocumentPosition(help) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(input.parentElement?.querySelector('.lucide-search')).toBeNull();
  return input;
}

describe('Decisions page search and pagination', () => {
  test('shows inline syntax errors while keeping the previous decision results visible', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());

    const searchButton = screen.getByRole('button', { name: 'Expand search' });
    const filtersButton = screen.getByRole('button', { name: 'Filters' });
    const savedFiltersButton = screen.getByRole('button', { name: 'Saved filters' });
    const columnsButton = screen.getByRole('button', { name: 'Choose decision table columns' });
    expect(columnsButton.parentElement!.firstElementChild).toBe(columnsButton);
    const visibilityControls = columnsButton.nextElementSibling!;
    expect(visibilityControls).toContainElement(screen.getByRole('button', { name: 'Show inactive decisions' }));
    expect(visibilityControls).toContainElement(screen.getByRole('button', { name: 'Show duplicate decisions' }));
    const rightControls = visibilityControls.nextElementSibling!;
    expect(Array.from(rightControls.children)).toEqual([
      searchButton.parentElement!.parentElement!,
      savedFiltersButton,
      filtersButton.parentElement!,
    ]);
    expect(columnsButton.parentElement).toHaveClass('flex-wrap', 'sm:flex-nowrap');
    expect(rightControls).toHaveClass('contents', 'sm:ml-auto');
    expect(screen.queryByPlaceholderText('Filter decisions...')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Search syntax help' })).not.toBeInTheDocument();
    const input = await expandDecisionSearch();
    expect(screen.getByPlaceholderText('Filter decisions...').closest('.basis-full')).toContainElement(
      screen.getByRole('button', { name: 'Search syntax help' }),
    );
    fireEvent.change(input, { target: { value: 'origin:(manual OR' } });
    await flushDecisionSearchDebounce();

    await waitFor(() => expect(screen.getByText(/Search syntax error at character/i)).toBeInTheDocument());
    expect(screen.getByText('1.2.3.4')).toBeInTheDocument();
    expect(screen.getByText('5.6.7.8')).toBeInTheDocument();
    expect(document.querySelectorAll('[data-search-highlight-error="true"]').length).toBeGreaterThan(0);
  });

  test('opens the search syntax help modal', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    await expandDecisionSearch();
    const helpButton = screen.getByRole('button', { name: 'Search syntax help' });
    await userEvent.click(helpButton);

    expect(screen.getByRole('dialog', { name: 'Decision Search Syntax' })).toBeInTheDocument();
    expect(screen.getByText('status:active AND action:ban')).toBeInTheDocument();
    expect(screen.getByText('alert:1 OR ip:"1.2.3.4"')).toBeInTheDocument();
    expect(screen.getByText('target:ssh AND sim:live')).toBeInTheDocument();
    expect(screen.queryByText(/origin:\(/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/machine:/i)).not.toBeInTheDocument();
  });

  test('clicking a syntax example fills the search input', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    await expandDecisionSearch();
    await userEvent.click(screen.getByRole('button', { name: 'Search syntax help' }));
    await userEvent.click(screen.getByRole('button', { name: /status:active AND action:ban/i }));

    await waitFor(() => expect(screen.getByPlaceholderText('Filter decisions...')).toHaveValue('status:active AND action:ban'));
  });

  test('toggles inactive and duplicate rows independently without losing a collapsed query', async () => {
    const user = userEvent.setup();
    const requests = vi.mocked(api.fetchDecisionsPaginated);
    render(<MemoryRouter initialEntries={['/decisions?q=country%3DDE&instance=primary']}><Decisions /></MemoryRouter>);
    const inactive = await screen.findByRole('button', { name: 'Show inactive decisions' });
    const duplicates = screen.getByRole('button', { name: 'Show duplicate decisions' });
    expect(inactive).toHaveAttribute('aria-pressed', 'false');
    expect(duplicates).toHaveAttribute('aria-pressed', 'false');
    await user.click(duplicates);
    await user.click(inactive);
    await waitFor(() => expect(requests.mock.calls.at(-1)?.[2]).toMatchObject({
      q: 'country=DE', instance: 'primary', hide_duplicates: 'false', include_expired: 'true',
    }));
    expect(inactive).toHaveAttribute('aria-pressed', 'true');
    expect(duplicates).toHaveAttribute('aria-pressed', 'true');
    await user.click(duplicates);
    await waitFor(() => expect(requests.mock.calls.at(-1)?.[2]?.hide_duplicates).toBeUndefined());
    expect(requests.mock.calls.at(-1)?.[2]?.include_expired).toBe('true');
    await user.click(inactive);
    await waitFor(() => expect(requests.mock.calls.at(-1)?.[2]?.include_expired).toBeUndefined());
    expect(screen.queryByPlaceholderText('Filter decisions...')).toBeNull();
    expect(requests.mock.calls.at(-1)?.[2]?.q).toBe('country=DE');
  });

  test('omits the duplicate toggle when an alert link requires all matching decisions', async () => {
    render(<MemoryRouter initialEntries={['/decisions?alert_id=1']}><Decisions /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Show inactive decisions' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show duplicate decisions' })).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Clear Alert #1' }));
    expect(await screen.findByRole('button', { name: 'Show duplicate decisions' })).toHaveAttribute('aria-pressed', 'false');
  });

  test('selects one expiry window in the toolbar, apart from the quick filters', async () => {
    const user = userEvent.setup();
    const latestFilters = () => vi.mocked(api.fetchDecisionsPaginated).mock.calls.at(-1)?.[2];
    render(
      <MemoryRouter initialEntries={['/decisions?instance=west&include_expired=true&hide_duplicates=false&q=action%3Dban']}>
        <Decisions />
      </MemoryRouter>,
    );
    await screen.findByText('1.2.3.4');
    const inactive = screen.getByRole('button', { name: 'Show inactive decisions' });
    const expiry = screen.getByRole('combobox', { name: 'Expiration' });
    expect(within(expiry).getAllByRole('option').map((option) => option.textContent)).toEqual(['All', '15m', '1h', '24h', '7d']);
    for (const duration of ['15m', '1h', '24h', '7d']) {
      await user.selectOptions(expiry, duration);
      await waitFor(() => expect(latestFilters()).toMatchObject({
        expires_within: duration, q: 'action=ban', instance: 'west', hide_duplicates: 'false',
      }));
      expect(latestFilters()?.include_expired).toBeUndefined();
      expect(inactive).toHaveAttribute('aria-pressed', 'false');
      expect(expiry).toHaveValue(duration);
    }

    // Clearing the quick filters keeps the window, like it keeps the duplicates.
    await user.click(screen.getByRole('button', { name: 'Clear all filters' }));
    await waitFor(() => expect(latestFilters()?.q).toBeUndefined());
    expect(latestFilters()).toMatchObject({ expires_within: '7d', hide_duplicates: 'false' });
    expect(screen.queryByRole('button', { name: 'Clear all filters' })).not.toBeInTheDocument();

    await user.selectOptions(expiry, 'All');
    await waitFor(() => expect(latestFilters()?.expires_within).toBeUndefined());
    await user.selectOptions(expiry, '1h');
    await user.click(inactive);
    await waitFor(() => expect(latestFilters()?.include_expired).toBe('true'));
    expect(latestFilters()?.expires_within).toBeUndefined();
    expect(expiry).toHaveValue('');
  });

  test('replaces an explicit status search when an expiry window is selected', async () => {
    const user = userEvent.setup();
    const latestFilters = () => vi.mocked(api.fetchDecisionsPaginated).mock.calls.at(-1)?.[2];
    render(
      <MemoryRouter initialEntries={['/decisions?include_expired=true&q=action%3Dban%20AND%20status%3Dexpired']}>
        <Decisions />
      </MemoryRouter>,
    );
    await waitFor(() => expect(latestFilters()?.q).toBe('action=ban AND status=expired'));
    await user.selectOptions(screen.getByRole('combobox', { name: 'Expiration' }), '24h');
    await waitFor(() => expect(latestFilters()).toMatchObject({ expires_within: '24h', q: 'action=ban' }));
    expect(latestFilters()?.include_expired).toBeUndefined();
  });

  describe('scrolling an expiry window', () => {
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => from + index);
    const shownIds = () => screen.queryAllByText(/^10\.1\.0\.\d+$/).map((cell) => Number(cell.textContent?.split('.')[3]));
    const summary = () => screen.getByTestId('decisions-summary').textContent;
    const fetchPage = () => vi.mocked(api.fetchDecisionsPaginated);

    /** Serves 120 decisions. `expiresAfter` gives the seconds until each ends, `clockOffset` how far the server is ahead. */
    async function open(expiresAfter: (id: number) => number, clockOffset = 0) {
      const triggerIntersection = installControlledIntersectionObserver();
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
      const start = Date.now();
      const all = range(1, 120).map((id) => ({
        id,
        created_at: new Date(start).toISOString(),
        value: `10.1.0.${id}`,
        expired: false,
        is_duplicate: false,
        detail: { origin: 'manual', expiration: new Date(start + clockOffset + expiresAfter(id) * 1_000).toISOString() },
      }));
      const serve = (page: number, pageSize = 50) => {
        const now = Date.now() + clockOffset;
        const active = all.filter((decision) => Date.parse(decision.detail.expiration) > now);
        const response = toPaginatedDecisions(active, page, pageSize, 500);
        response.pagination.as_of = new Date(now).toISOString();
        return response;
      };
      fetchPage().mockReset().mockImplementation(async (page, pageSize) => serve(page, pageSize));
      render(
        <MemoryRouter initialEntries={['/decisions?expires_within=15m']}>
          <Decisions />
        </MemoryRouter>,
      );
      await waitFor(() => expect(shownIds()).toEqual(range(1, 50)));
      return { serve, scroll: () => act(async () => triggerIntersection()), wait: (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms)) };
    }

    test('loads the next rows without a gap and keeps the total right after some expired', async () => {
      const { scroll, wait } = await open((id) => id);
      await wait(10_000);
      expect(summary()).toContain('Showing 40 of 110 decisions');
      await scroll();
      await waitFor(() => expect(shownIds()).toEqual(range(11, 60)));
      expect(summary()).toContain('Showing 50 of 110 decisions');
      await scroll();
      await waitFor(() => expect(shownIds()).toEqual(range(11, 110)));
      await scroll();
      await waitFor(() => expect(shownIds()).toEqual(range(11, 120)));
      expect(summary()).toContain('Showing 110 of 110 decisions');
      await wait(5_000);
      expect(summary()).toContain('Showing 105 of 105 decisions');
    });

    test('requests page two when the last row intersects as soon as the first page commits', async () => {
      const intersect = installControlledIntersectionObserver();
      const decisions = range(1, 51).map(id => ({
        id, value: `10.1.0.${id}`, created_at: new Date().toISOString(),
        expired: false, is_duplicate: false,
        detail: { origin: 'manual', expiration: new Date(Date.now() + 600_000).toISOString() },
      }));
      fetchPage().mockReset().mockImplementation(async (page, size) => toPaginatedDecisions(decisions, page, size));

      // Fire once after refs attach, before passive effects run.
      let scrolled = false;
      render(
        <MemoryRouter initialEntries={['/decisions?expires_within=15m']}>
          <Profiler id="decisions" onRender={() => {
            if (scrolled || !screen.queryByText('10.1.0.50')) return;
            scrolled = true;
            intersect();
          }}>
            <Decisions />
          </Profiler>
        </MemoryRouter>,
      );

      await waitFor(() => expect(fetchPage().mock.calls.length).toBeGreaterThan(1));
      expect(fetchPage().mock.calls.map(([page]) => page)).toEqual([1, 2]);
      await waitFor(() => expect(shownIds()).toEqual(range(1, 51)));
    });

    test('reads an earlier page when rows expire while the next one is requested', async () => {
      const { scroll, serve } = await open((id) => id);
      fetchPage().mockClear();
      fetchPage().mockImplementationOnce(async (page, pageSize) => {
        vi.setSystemTime(Date.now() + 3_000);
        return serve(page, pageSize);
      });
      await scroll();
      await waitFor(() => expect(fetchPage().mock.calls.map(([page]) => page)).toEqual([2, 1]));
      await waitFor(() => expect(shownIds()).toEqual(range(4, 53)));
    });

    test('reads on without going back when a new decision shifted the loaded rows', async () => {
      const { scroll, serve, wait } = await open((id) => 600 + id);
      // Decision 50 moved onto page 2, so the list holds one row less than two pages.
      const pageTwo = [...serve(1).data.slice(49), ...serve(2).data.slice(0, 49)];
      const pageThree = [...serve(2).data.slice(49), ...serve(3).data];
      fetchPage().mockReset().mockImplementation(async (page) => ({ ...serve(page), data: page === 2 ? pageTwo : pageThree }));
      await scroll();
      await waitFor(() => expect(shownIds()).toEqual(range(1, 99)));
      await wait(1_000);
      fetchPage().mockClear();
      await scroll();
      await waitFor(() => expect(shownIds()).toEqual(range(1, 120)));
      expect(fetchPage().mock.calls.map(([page]) => page)).toEqual([2, 3]);
    });

    test('does not skip rows when the clock of the browser is behind the server', async () => {
      // The browser still shows rows that the server has dropped.
      const { scroll, wait } = await open((id) => id, 30_000);
      await wait(10_000);
      expect(shownIds()).toEqual(range(1, 50));
      await scroll();
      await waitFor(() => expect(shownIds()).toEqual(range(11, 60)));
      expect(summary()).toContain('Showing 50 of 110 decisions');
    });

    test('loads more rows when all loaded ones expire at once', async () => {
      const { wait } = await open((id) => id <= 50 ? 5 : 600);
      fetchPage().mockClear();
      await wait(5_000);
      await waitFor(() => expect(shownIds()).toEqual(range(51, 100)));
      expect(fetchPage().mock.calls).toEqual([[1, 50, expect.anything(), { background: true }]]);
      expect(summary()).toContain('Showing 50 of 70 decisions');
    });
  });

  test('refreshes a linked expiry window without a sync and stops when cleared', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const fetchPage = vi.mocked(api.fetchDecisionsPaginated);
    fetchPage.mockClear();
    fetchPage.mockResolvedValueOnce(toPaginatedDecisions([{
      id: 33, value: '192.0.2.33', created_at: new Date().toISOString(),
      expired: false, is_duplicate: false,
      detail: { origin: 'manual', expiration: new Date(Date.now() + 2_000).toISOString() },
    }]));
    render(
      <MemoryRouter initialEntries={['/decisions?expires_within=15m']}>
        <Decisions />
      </MemoryRouter>,
    );
    await screen.findByText('192.0.2.33');
    expect(screen.queryByRole('button', { name: 'Clear all filters' })).not.toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.queryByText('192.0.2.33')).not.toBeInTheDocument();
    fetchPage.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(58_000));
    // Marked as automatic, so an open tab neither keeps the server active nor synchronizes it.
    expect(fetchPage.mock.calls).toEqual([[1, 50, expect.objectContaining({ expires_within: '15m' }), { background: true }]]);
    fireEvent.change(screen.getByRole('combobox', { name: 'Expiration' }), { target: { value: '' } });
    await waitFor(() => expect(fetchPage.mock.calls.at(-1)?.[2]?.expires_within).toBeUndefined());
    fetchPage.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(fetchPage).not.toHaveBeenCalled();
  });

  test('keeps the status facet synchronized with expired-decision visibility', async () => {
    const user = userEvent.setup();
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated);
    fetchDecisionsPaginatedMock.mockClear();

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    const filtersButton = screen.getByRole('button', { name: /^Filters/ });
    expect(within(filtersButton).queryByText('1')).not.toBeInTheDocument();
    await user.click(filtersButton);
    const drawer = screen.getByRole('dialog', { name: 'Quick filters' });
    await user.click(within(drawer).getByRole('button', { name: 'Expiration' }));

    const active = await screen.findByRole('checkbox', { name: 'Toggle Active in Expiration' });
    const expired = screen.getByRole('checkbox', { name: /Toggle .*Expired.* in Expiration/ });
    const expirationSection = within(drawer).getByRole('button', { name: 'Expiration' }).closest('section');
    expect(expirationSection).not.toBeNull();
    const expirationHeader = expirationSection!.firstElementChild as HTMLElement;
    expect(active).toBeChecked();
    expect(expired).not.toBeChecked();
    expect(within(expirationHeader).queryByText('1')).not.toBeInTheDocument();
    expect(within(expirationSection!).queryByRole('button', { name: 'Clear Expiration' })).not.toBeInTheDocument();

    await user.click(expired);
    await waitFor(() => expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[2]).toMatchObject({
      include_expired: 'true',
    }));
    await waitFor(() => expect(
      screen.getByRole('checkbox', { name: /Toggle .*Expired.* in Expiration/ }),
    ).toBeChecked());
    await waitFor(() => expect(within(filtersButton).getByText('1')).toBeInTheDocument());
    expect(within(expirationHeader).getByText('1')).toBeInTheDocument();
    expect(within(expirationSection!).getByRole('button', { name: 'Clear Expiration' })).toBeInTheDocument();

    await user.click(within(drawer).getByRole('button', { name: 'Close filters' }));
    await user.click(screen.getByRole('button', { name: 'Clear all filters' }));
    await waitFor(() => expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[2]?.include_expired).toBeUndefined());
    await waitFor(() => expect(within(filtersButton).queryByText('1')).not.toBeInTheDocument());

    await user.click(filtersButton);
    const clearedDrawer = screen.getByRole('dialog', { name: 'Quick filters' });
    const clearedExpirationSection = within(clearedDrawer)
      .getByRole('button', { name: 'Expiration' })
      .closest('section');
    expect(clearedExpirationSection).not.toBeNull();
    const clearedExpirationHeader = clearedExpirationSection!.firstElementChild as HTMLElement;
    expect(within(clearedExpirationHeader).queryByText('1')).not.toBeInTheDocument();
    expect(
      within(clearedExpirationSection!).queryByRole('button', { name: 'Clear Expiration' }),
    ).not.toBeInTheDocument();
  });

  test('uses advanced-search date-time comparisons from quick filters', async () => {
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated);
    fetchDecisionsPaginatedMock.mockClear();

    render(
      <MemoryRouter initialEntries={['/decisions?q=action%3Dban']}>
        <Decisions />
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole('button', { name: /^Filters/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Date and time' }));
    fireEvent.change(screen.getByLabelText('From'), {
      target: { value: '2026-03-24T10:30' },
    });

    await waitFor(() => expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[2]?.q).toBe(
      'action=ban AND date>=2026-03-24T10:00',
    ));
  });

  test('disables quick filters for unsafe Boolean logic and re-enables them after it is simplified', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions?q=target%3Dssh%20OR%20country%3DDE']}>
        <Decisions />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: /^Filters:/ })).toBeDisabled();
    expect(screen.queryByPlaceholderText('Filter decisions...')).toBeNull();
    await expandDecisionSearch();
    expect(screen.getByText(/Boolean expression cannot be represented/)).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Filter decisions...')).toBeInTheDocument();

    const input = await expandDecisionSearch();
    fireEvent.change(input, { target: { value: 'target=ssh AND country=DE' } });
    await flushDecisionSearchDebounce();

    expect(screen.getByRole('button', { name: 'Filters' })).toBeEnabled();
    expect(screen.queryByText(/Boolean expression cannot be represented/)).not.toBeInTheDocument();
  });

  test('offers quick filters for every visible decision column', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      decisions: ['id', 'instance', 'region', 'target', 'city', 'machine', 'origin', 'alert'],
    }));
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole('button', { name: /^Filters/ }));
    const drawer = screen.getByRole('dialog', { name: 'Quick filters' });
    const expectedSections = ['ID', 'Instance', 'Region', 'Target', 'City', 'Machine', 'Origin', 'Alert'];
    for (const name of expectedSections) {
      expect(within(drawer).getByRole('button', { name })).toBeInTheDocument();
    }
    const sectionNames = within(drawer).getAllByRole('button')
      .map((button) => button.textContent?.trim())
      .filter((name): name is string => Boolean(name && expectedSections.includes(name)));
    expect(sectionNames).toEqual(expectedSections);
    expect(screen.getByRole('columnheader', { name: 'Target' })).toBeInTheDocument();
  });

  test('filters live and simulation decisions from the quick-filter drawer', async () => {
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated);
    fetchDecisionsPaginatedMock.mockClear();
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole('button', { name: 'Filters' }));
    const drawer = screen.getByRole('dialog', { name: 'Quick filters' });
    const scenario = within(drawer).getByRole('button', { name: 'Scenario' });
    const mode = within(drawer).getByRole('button', { name: 'Mode' });
    expect(scenario.compareDocumentPosition(mode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await userEvent.click(mode);
    expect(within(drawer).queryByRole('checkbox', { name: /All/ })).not.toBeInTheDocument();
    await userEvent.click(within(drawer).getByRole('checkbox', { name: 'Toggle Live in Mode' }));
    await waitFor(() => expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[2]).toMatchObject({
      q: 'sim=simulated',
    }));
    expect(within(screen.getByRole('button', { name: 'Filters' })).getByText('1')).toBeInTheDocument();

    await userEvent.click(within(drawer).getByRole('checkbox', { name: 'Toggle Live in Mode' }));
    await waitFor(() => expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[2]?.q).toBeUndefined());
    await userEvent.click(within(drawer).getByRole('checkbox', { name: 'Toggle Simulation in Mode' }));
    await waitFor(() => expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[2]).toMatchObject({
      q: 'sim=live',
    }));
  });

  test('lists the target quick filter below visible filters when the target column is hidden', async () => {
    window.localStorage.setItem('crowdsec-web-ui:table-column-preferences', JSON.stringify({
      decisions: ['time', 'source'],
    }));
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await userEvent.click(await screen.findByRole('button', { name: /^Filters/ }));
    const drawer = screen.getByRole('dialog', { name: 'Quick filters' });
    const hiddenColumns = within(drawer).getByRole('heading', { name: 'Hidden columns' }).closest('section');
    expect(hiddenColumns).not.toBeNull();
    expect(within(hiddenColumns!).getByRole('button', { name: 'Target' })).toBeInTheDocument();
    expect(within(hiddenColumns!).queryByRole('button', { name: 'Date and time' })).not.toBeInTheDocument();
    expect(screen.queryByRole('columnheader', { name: 'Target' })).not.toBeInTheDocument();
  });

  test('applies persisted common filters and keeps alert-only filters disabled and clearable', async () => {
    window.localStorage.setItem(QUICK_FILTERS_STORAGE_KEY, JSON.stringify({
      selections: {
        country: { included: ['DE'], excluded: [] },
        decision: { included: ['active'], excluded: [] },
      },
      dateRange: { start: '', end: '' },
    }));
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated);
    fetchDecisionsPaginatedMock.mockClear();

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[2]?.q).toBe('country=DE'));
    expect(fetchDecisionsPaginatedMock.mock.calls[0]?.[2]?.q).toBe('country=DE');
    await userEvent.click(await screen.findByRole('button', { name: /^Filters/ }));
    expect(screen.getByRole('button', { name: 'Decisions' })).toBeDisabled();
    await userEvent.click(screen.getByRole('button', { name: 'Clear Decisions' }));

    await waitFor(() => expect(
      JSON.parse(window.localStorage.getItem(QUICK_FILTERS_STORAGE_KEY) || '{}').selections,
    ).toEqual({
      country: { included: ['DE'], excluded: [] },
    }));
    expect(fetchDecisionsPaginatedMock.mock.calls.at(-1)?.[2]?.q).toBe('country=DE');
  });

  test('applies a decision-only saved query', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (!init?.method) return Response.json({
        saved: [{ id: 'one', name: 'Bans', query: 'action=ban', created_at: '', updated_at: '' }],
        recent: [],
        shared: false,
      });
      return Response.json({ recent: [] });
    }));
    render(<MemoryRouter initialEntries={['/decisions']}><Decisions /></MemoryRouter>);
    await screen.findByText('1.2.3.4');
    await userEvent.click(screen.getByRole('button', { name: 'Saved filters' }));
    const entry = await screen.findByText('Bans');
    await userEvent.click(within(entry.closest('div.rounded-md') as HTMLElement).getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(vi.mocked(api.fetchDecisionsPaginated).mock.calls.at(-1)?.[2]?.q).toBe('action=ban'));
  });

  test('applies an initial advanced search URL query on the first decision load', async () => {
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated);
    fetchDecisionsPaginatedMock.mockClear();

    render(
      <MemoryRouter initialEntries={['/decisions?q=country:germany']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fetchDecisionsPaginatedMock).toHaveBeenCalled());
    expect(fetchDecisionsPaginatedMock.mock.calls[0]?.[2]).toMatchObject({ q: 'country:germany' });
    await expandDecisionSearch();
    await waitFor(() => expect(screen.getByPlaceholderText('Filter decisions...')).toHaveValue('country:germany'));
    await waitFor(() => expect(screen.queryByText('5.6.7.8')).not.toBeInTheDocument());
  });

  test('clicking decision fields and operators inserts snippets into the search input', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    await expandDecisionSearch();
    await userEvent.click(screen.getByRole('button', { name: 'Search syntax help' }));
    await userEvent.click(screen.getByRole('button', { name: 'Insert field date' }));
    await userEvent.click(screen.getByRole('button', { name: 'Search syntax help' }));
    await userEvent.click(screen.getByRole('button', { name: /^>=/ }));

    const input = screen.getByPlaceholderText('Filter decisions...');
    expect(input).toHaveValue('date>=');

    await userEvent.type(input, '2026-03-24');

    await flushDecisionSearchDebounce();
    await waitFor(() => expect(screen.getByPlaceholderText('Filter decisions...')).toHaveValue('date>=2026-03-24'));
    await waitFor(() => expect(screen.getByText('5.6.7.8')).toBeInTheDocument());
    await waitFor(() => expect(screen.queryByText('1.2.3.4')).not.toBeInTheDocument());
  });

  test('decision snippet insertion ignores stale input selections while the modal has focus', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await expandDecisionSearch();
    fireEvent.click(screen.getByRole('button', { name: 'Search syntax help' }));
    fireEvent.click(screen.getByRole('button', { name: 'Insert field date' }));

    const input = screen.getByPlaceholderText('Filter decisions...') as HTMLInputElement;
    expect(input).toHaveValue('date');

    fireEvent.click(screen.getByRole('button', { name: 'Search syntax help' }));
    fireEvent.click(screen.getByRole('button', { name: /^>=/ }));

    expect(input).toHaveValue('date>=');

    await flushDecisionSearchDebounce();
    expect(input).toHaveValue('date>=');
  });

  test('reset all filters clears an advanced decision query without restoring it', async () => {
    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());

    const input = await expandDecisionSearch();
    fireEvent.change(input, { target: { value: 'country:germany AND action:ban' } });
    await flushDecisionSearchDebounce();

    await waitFor(() => expect(screen.queryByText('5.6.7.8')).not.toBeInTheDocument());
    await userEvent.click(screen.getByRole('button', { name: 'Reset all filters' }));

    await waitFor(() => expect(screen.getByPlaceholderText('Filter decisions...')).toHaveValue(''));
    await waitFor(() => expect(screen.getByText('5.6.7.8')).toBeInTheDocument());
  });

  test('keeps the decisions table mounted while debounced search is loading and keeps the summary mounted', async () => {
    const user = userEvent.setup();
    const decisions: DecisionListItem[] = [
      {
        id: 10,
        created_at: '2026-03-23T10:00:00.000Z',
        machine: 'host-a',
        value: '1.2.3.4',
        expired: false,
        is_duplicate: false,
        simulated: false,
        detail: {
          origin: 'manual',
          reason: 'crowdsecurity/ssh-bf',
          country: 'DE',
          as: 'Hetzner',
          action: 'ban',
          duration: '4h',
          alert_id: 1,
        },
      },
      {
        id: 20,
        created_at: '2026-03-23T11:00:00.000Z',
        machine: 'machine-2',
        value: '5.6.7.8',
        expired: false,
        is_duplicate: false,
        simulated: false,
        detail: {
          origin: 'CAPI',
          reason: 'crowdsecurity/nginx-bf',
          country: 'US',
          as: 'AWS',
          action: 'ban',
          duration: '4h',
          alert_id: 2,
        },
      },
    ];
    const deferred = createDeferred<PaginatedResponse<DecisionListItem>>();

    vi.mocked(api.fetchDecisionsPaginated).mockImplementation((page, pageSize, filters) => {
      if (filters?.q === 'aws') {
        return deferred.promise;
      }

      return Promise.resolve(toPaginatedDecisions(decisions, page, pageSize, decisions.length));
    });

    render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    const summary = screen.getByTestId('decisions-summary');
    expect(summary).toHaveTextContent('Showing 2 of 2 decisions');

    const input = await expandDecisionSearch();
    await user.clear(input);
    await user.type(input, 'aws');

    expect(summary).toBeInTheDocument();
    expect(screen.getByText('1.2.3.4')).toBeInTheDocument();
    expect(screen.queryByText('Loading decisions...')).not.toBeInTheDocument();

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    expect(screen.getByText('1.2.3.4')).toBeInTheDocument();
    expect(screen.queryByText('Loading decisions...')).not.toBeInTheDocument();

    deferred.resolve(toPaginatedDecisions([decisions[1]], 1, 50, decisions.length));

    await waitFor(() => expect(screen.queryByText('1.2.3.4')).not.toBeInTheDocument());
    expect(screen.getByText('5.6.7.8')).toBeInTheDocument();
    expect(summary).toHaveTextContent('Showing 1 of 1 decisions (2 total before filters)');
  });

  test('shows loaded decision count when server filters still have more pages', async () => {
    const filteredDecisions = Array.from({ length: 313 }, (_, index) => ({
      id: index + 1,
      created_at: `2026-03-24T${String(index % 24).padStart(2, '0')}:00:00.000Z`,
      value: `10.0.0.${index + 1}`,
      expired: false,
      is_duplicate: false,
      simulated: false,
      detail: {
        origin: 'CAPI',
        reason: 'crowdsecurity/http-probing',
        country: 'DE',
        as: 'Hetzner',
        action: 'ban',
        duration: '4h',
        alert_id: index + 1,
      },
    }));
    vi.mocked(api.fetchDecisionsPaginated).mockImplementation(async (page, pageSize) =>
      toPaginatedDecisions(filteredDecisions, page, pageSize, 314),
    );

    render(
      <MemoryRouter initialEntries={['/decisions?include_expired=true']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Showing 50 of 313 decisions (314 total before filters)')).toBeInTheDocument());
    expect(screen.queryByText('10.0.0.313')).not.toBeInTheDocument();
  });


  test('loads the first decision page once when StrictMode replays mount effects', async () => {
    const decisions = [
      {
        id: 10,
        created_at: '2026-03-23T10:00:00.000Z',
        value: '1.2.3.4',
        expired: false,
        is_duplicate: false,
        simulated: false,
        detail: {
          origin: 'CAPI',
          reason: 'crowdsecurity/ssh-bf',
          country: 'DE',
          as: 'Hetzner',
          action: 'ban',
          duration: '4h',
          alert_id: 1,
        },
      },
    ];
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated).mockImplementation(async (page, pageSize) =>
      toPaginatedDecisions(decisions, page, pageSize, decisions.length),
    );
    fetchDecisionsPaginatedMock.mockClear();

    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/decisions']}>
          <Decisions />
        </MemoryRouter>
      </StrictMode>,
    );

    await waitFor(() => expect(screen.getByText('1.2.3.4')).toBeInTheDocument());
    expect(fetchDecisionsPaginatedMock.mock.calls.filter(([page]) => page === 1)).toHaveLength(1);
  });

  test('auto-refresh preserves the already loaded decision pages', async () => {
    const triggerIntersection = installControlledIntersectionObserver();
    const pagedDecisions = Array.from({ length: 120 }, (_, index) => ({
      id: index + 1,
      created_at: `2026-03-24T${String(index % 24).padStart(2, '0')}:00:00.000Z`,
      value: `10.1.0.${index + 1}`,
      expired: false,
      is_duplicate: false,
      simulated: false,
      detail: {
        origin: 'CAPI',
        reason: 'crowdsecurity/http-probing',
        country: 'DE',
        as: 'Hetzner',
        action: 'ban',
        duration: '4h',
        alert_id: index + 1,
      },
    }));
    const fetchDecisionsPaginatedMock = vi.mocked(api.fetchDecisionsPaginated).mockImplementation(async (page, pageSize) =>
      toPaginatedDecisions(pagedDecisions, page, pageSize, pagedDecisions.length),
    );

    const { rerender } = render(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByText('Showing 50 of 120 decisions')).toBeInTheDocument());

    await act(async () => {
      triggerIntersection();
    });

    await waitFor(() => expect(screen.getByText('Showing 100 of 120 decisions')).toBeInTheDocument());
    expect(screen.getByText('10.1.0.100')).toBeInTheDocument();

    const callCountBeforeRefresh = fetchDecisionsPaginatedMock.mock.calls.length;
    setRefreshSignalMock(1);

    rerender(
      <MemoryRouter initialEntries={['/decisions']}>
        <Decisions />
      </MemoryRouter>,
    );

    await waitFor(() => expect(fetchDecisionsPaginatedMock.mock.calls.length).toBeGreaterThanOrEqual(callCountBeforeRefresh + 2));
    expect(fetchDecisionsPaginatedMock.mock.calls.slice(callCountBeforeRefresh, callCountBeforeRefresh + 2).map(([page]) => page)).toEqual([1, 2]);
    expect(screen.getByText('Showing 100 of 120 decisions')).toBeInTheDocument();
    expect(screen.getByText('10.1.0.100')).toBeInTheDocument();
    expect(screen.queryByText('10.1.0.101')).not.toBeInTheDocument();
  });
});
