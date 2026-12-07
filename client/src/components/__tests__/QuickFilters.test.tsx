import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { QuickFilters, type QuickFilterSectionId } from '../QuickFilters';
import * as api from '../../lib/api';
import { I18nContext, type I18nContextValue } from '../../lib/i18n';
import en from '../../locales/en.json';
import type { FacetField } from '../../types';
import type { SearchFacetSelection } from '../../../../shared/search';
import type { SearchDateRange } from '../../../../shared/search';

vi.mock('../../lib/api', () => ({
  fetchFacet: vi.fn(),
}));

const i18n: I18nContextValue = {
  language: 'en',
  preference: 'en',
  browserLanguage: 'en',
  setLanguagePreference: () => undefined,
  t: (key, values = {}) => {
    let message = (en as Record<string, string>)[key] || key;
    for (const [name, value] of Object.entries(values)) {
      message = message.replaceAll(`{${name}}`, String(value ?? ''));
    }
    return message;
  },
};

function renderFilters(
  options: {
    busy?: boolean;
    onSelectionChange?: Mock<(field: FacetField, selection: SearchFacetSelection) => void>;
    onDateRangeChange?: Mock<(range: SearchDateRange) => void>;
    onClearAll?: Mock<() => void>;
    selection?: SearchFacetSelection;
    dateRange?: SearchDateRange;
    lookbackHours?: number;
    sectionOrder?: QuickFilterSectionId[];
    hiddenSectionOrder?: QuickFilterSectionId[];
    disabledReason?: string;
    onOpenChange?: Mock<(open: boolean) => void>;
  } = {},
) {
  const onSelectionChange = options.onSelectionChange
    || vi.fn<(field: FacetField, selection: SearchFacetSelection) => void>();
  const onDateRangeChange = options.onDateRangeChange
    || vi.fn<(range: SearchDateRange) => void>();
  const onClearAll = options.onClearAll || vi.fn<() => void>();
  const result = render(
    <I18nContext.Provider value={i18n}>
      <QuickFilters
        page="alerts"
        fields={[
          { field: 'country', label: 'Country' },
          { field: 'ip', label: 'IP' },
        ]}
        filters={{ q: 'scenario:ssh' }}
        searchAst={null}
        onSelectionChange={onSelectionChange}
        dateRange={options.dateRange ?? { start: '', end: '' }}
        onDateRangeChange={onDateRangeChange}
        onClearAll={onClearAll}
        lookbackHours={options.lookbackHours}
        getSelection={options.selection ? () => options.selection! : undefined}
        sectionOrder={options.sectionOrder}
        hiddenSectionOrder={options.hiddenSectionOrder}
        busy={options.busy}
        disabledReason={options.disabledReason}
        onOpenChange={options.onOpenChange}
      />
    </I18nContext.Provider>,
  );
  return { ...result, onSelectionChange, onDateRangeChange, onClearAll };
}

describe('QuickFilters', () => {
  beforeEach(() => {
    vi.mocked(api.fetchFacet).mockResolvedValue({
      field: 'country',
      values: [
        { value: 'DE', count: 42 },
        { value: '', count: 3 },
      ],
      offset: 0,
      has_more: false,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  test('reports drawer opening and every close action', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn<(open: boolean) => void>();
    renderFilters({ onOpenChange });
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    expect(onOpenChange).toHaveBeenLastCalledWith(true);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(within(screen.getByRole('dialog', { name: 'Quick filters' })).getByRole('button', { name: 'Close filters' }));
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getAllByRole('button', { name: 'Close filters' })[0]);
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
    expect(onOpenChange.mock.calls.map(([open]) => open)).toEqual([true, false, true, false, true, false]);
  });

  test('shows a clearly disabled trigger without exposing destructive clear actions', () => {
    renderFilters({
      selection: { included: ['DE'], excluded: [] },
      disabledReason: 'Broad matches cannot be represented safely.',
    });

    const trigger = screen.getByRole('button', { name: /Filters: Broad matches/ });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAttribute('title', 'Broad matches cannot be represented safely.');
    expect(trigger.querySelector('.lucide-circle-alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear all filters' })).not.toBeInTheDocument();
  });

  test('places the simulation mode after Scenario and only renders it when configured', async () => {
    const user = userEvent.setup();
    const onSimulationChange = vi.fn();
    const props = {
      page: 'alerts' as const,
      fields: [
        { field: 'scenario' as const, label: 'Scenario' },
        { field: 'country' as const, label: 'Country' },
      ],
      sectionOrder: ['scenario', 'country'] as QuickFilterSectionId[],
      filters: {},
      searchAst: null,
      onSelectionChange: vi.fn(),
      dateRange: { start: '', end: '' },
      onDateRangeChange: vi.fn(),
      onClearAll: vi.fn(),
    };
    const { rerender } = render(
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          {...props}
          simulation={{ value: 'all', onChange: onSimulationChange }}
        />
      </I18nContext.Provider>,
    );

    expect(screen.getByRole('button', { name: 'Filters' })).not.toHaveTextContent('1');
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    const scenario = screen.getByRole('button', { name: 'Scenario' });
    const mode = screen.getByRole('button', { name: 'Mode' });
    const country = screen.getByRole('button', { name: 'Country' });
    expect(scenario.compareDocumentPosition(mode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(mode.compareDocumentPosition(country) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(mode);
    expect(screen.queryByRole('checkbox', { name: /All/ })).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Toggle Live in Mode' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Toggle Simulation in Mode' })).toBeChecked();
    await user.click(screen.getByRole('checkbox', { name: 'Toggle Live in Mode' }));
    expect(onSimulationChange).toHaveBeenCalledWith('simulated');

    await user.click(within(screen.getByRole('dialog', { name: 'Quick filters' }))
      .getByRole('button', { name: 'Close filters' }));
    rerender(
      <I18nContext.Provider value={i18n}>
        <QuickFilters {...props} />
      </I18nContext.Provider>,
    );
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    expect(screen.queryByRole('button', { name: 'Mode' })).not.toBeInTheDocument();
  });

  test('does not fetch until the drawer and a group are opened', async () => {
    const user = userEvent.setup();
    const { onSelectionChange } = renderFilters();

    expect(api.fetchFacet).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    expect(api.fetchFacet).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Country' }));
    await waitFor(() => expect(api.fetchFacet).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('DE')).toBeInTheDocument();
    expect(screen.getByText('Empty')).toBeInTheDocument();

    await user.click(screen.getByRole('checkbox', { name: 'Toggle DE in Country' }));
    expect(onSelectionChange).toHaveBeenCalledWith('country', {
      included: [],
      excluded: ['DE'],
    });

    await user.click(screen.getByRole('button', { name: 'DE' }));
    expect(onSelectionChange).toHaveBeenLastCalledWith('country', {
      included: ['DE'],
      excluded: [],
    });
  });

  test('displays a formatted instance name while selecting its id', async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    vi.mocked(api.fetchFacet).mockResolvedValueOnce({
      field: 'instance',
      values: [{ value: 'primary', count: 9 }],
      offset: 0,
      has_more: false,
    });

    render(
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'instance', label: 'Instance' }]}
          filters={{}}
          searchAst={null}
          onSelectionChange={onSelectionChange}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
          formatValue={(field, value) => (
            field === 'instance' && value === 'primary' ? 'Primary Office' : value
          )}
        />
      </I18nContext.Provider>,
    );

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'Instance' }));
    await user.click(await screen.findByRole('button', { name: 'Primary Office' }));

    expect(screen.queryByText('primary')).not.toBeInTheDocument();
    expect(onSelectionChange).toHaveBeenCalledWith('instance', {
      included: ['primary'],
      excluded: [],
    });
  });

  test('uses a facet label for display while preserving its stable value', async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    vi.mocked(api.fetchFacet).mockResolvedValueOnce({
      field: 'machine',
      values: [{ value: 'machine-1', label: 'Gateway', count: 4 }],
      offset: 0,
      has_more: false,
    });

    render(
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'machine', label: 'Machine' }]}
          filters={{}}
          searchAst={null}
          onSelectionChange={onSelectionChange}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
          getSelection={() => ({ included: ['Gateway'], excluded: [] })}
        />
      </I18nContext.Provider>,
    );

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'Machine' }));
    const checkbox = await screen.findByRole('checkbox', { name: 'Toggle Gateway in Machine' });
    expect(checkbox).toBeChecked();
    await user.click(checkbox);
    expect(onSelectionChange).toHaveBeenLastCalledWith('machine', {
      included: [],
      excluded: ['machine-1'],
    });
    await user.click(await screen.findByRole('button', { name: 'Gateway' }));

    expect(screen.queryByText('machine-1')).not.toBeInTheDocument();
    expect(onSelectionChange).toHaveBeenCalledWith('machine', {
      included: ['machine-1'],
      excluded: [],
    });
  });

  test('passes display-name matches to facet search as raw values', async () => {
    const user = userEvent.setup();
    const getSearchValues = vi.fn(() => ['DE']);
    render(
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'country', label: 'Country' }]}
          filters={{}}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
          getSearchValues={getSearchValues}
        />
      </I18nContext.Provider>,
    );

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'Country' }));
    await screen.findByText('DE');
    await user.click(screen.getByRole('button', { name: 'Search Country' }));
    await user.type(screen.getByPlaceholderText('Search values...'), 'Germany');

    await waitFor(() => expect(api.fetchFacet).toHaveBeenLastCalledWith(
      'alerts',
      'country',
      {},
      expect.objectContaining({
        search: 'Germany',
        searchValues: ['DE'],
      }),
    ));
    expect(getSearchValues).toHaveBeenCalledWith('country', 'Germany');
  });

  test('keeps existing values visible while changed filters refresh in the background', async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    const onDateRangeChange = vi.fn();
    const renderQuickFilters = (filters: Record<string, string>, busy: boolean) => (
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'country', label: 'Country' }]}
          filters={filters}
          searchAst={null}
          onSelectionChange={onSelectionChange}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={onDateRangeChange}
          onClearAll={vi.fn()}
          busy={busy}
        />
      </I18nContext.Provider>
    );
    const { rerender } = render(renderQuickFilters({ q: 'scenario:ssh' }, false));

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'Country' }));
    expect(await screen.findByText('DE')).toBeInTheDocument();

    let resolveRefresh!: (response: Awaited<ReturnType<typeof api.fetchFacet>>) => void;
    vi.mocked(api.fetchFacet).mockImplementationOnce(() => new Promise((resolve) => {
      resolveRefresh = resolve;
    }));

    rerender(renderQuickFilters({ q: 'scenario:ssh AND ip:1.2.3.4' }, true));
    expect(screen.getByText('DE')).toBeInTheDocument();
    expect(screen.queryByText('No values')).not.toBeInTheDocument();

    rerender(renderQuickFilters({ q: 'scenario:ssh AND ip:1.2.3.4' }, false));
    await waitFor(() => expect(api.fetchFacet).toHaveBeenCalledTimes(2));
    expect(screen.getByText('DE')).toBeInTheDocument();
    expect(screen.getByText('Loading values...')).toHaveClass('sr-only');

    await act(async () => {
      resolveRefresh({
        field: 'country',
        values: [{ value: 'US', count: 7 }],
        offset: 0,
        has_more: false,
      });
    });
    await waitFor(() => expect(screen.getByText('US')).toBeInTheDocument());
    expect(screen.queryByText('DE')).not.toBeInTheDocument();
  });

  test('keeps values loaded through "Show more" when the facet\'s own selection changes', async () => {
    const user = userEvent.setup();
    const renderQuickFilters = (filters: Record<string, string>) => (
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'as', label: 'AS' }]}
          filters={filters}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
        />
      </I18nContext.Provider>
    );
    vi.mocked(api.fetchFacet)
      .mockResolvedValueOnce({
        field: 'as',
        values: [{ value: 'First AS', count: 9 }],
        offset: 0,
        has_more: true,
      })
      .mockResolvedValueOnce({
        field: 'as',
        values: [{ value: 'Second AS', count: 4 }],
        offset: 1,
        has_more: false,
      });
    const { rerender } = render(renderQuickFilters({ q: 'scenario:ssh' }));

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('Second AS')).toBeInTheDocument();
    expect(api.fetchFacet).toHaveBeenCalledTimes(2);

    rerender(renderQuickFilters({ q: 'scenario:ssh AND -as:"Second AS"' }));
    rerender(renderQuickFilters({ q: 'scenario:ssh AND -as:"Second AS" AND -as:"First AS"' }));

    expect(screen.getByText('First AS')).toBeInTheDocument();
    expect(screen.getByText('Second AS')).toBeInTheDocument();
    expect(screen.queryByText('Loading values...')).not.toBeInTheDocument();
    expect(api.fetchFacet).toHaveBeenCalledTimes(2);
  });

  test('keeps values loaded through "Show more" when the facet is the only filter', async () => {
    const user = userEvent.setup();
    const renderQuickFilters = (filters: Record<string, string>) => (
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'as', label: 'AS' }]}
          filters={filters}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
        />
      </I18nContext.Provider>
    );
    vi.mocked(api.fetchFacet)
      .mockResolvedValueOnce({
        field: 'as',
        values: [{ value: 'First AS', count: 9 }],
        offset: 0,
        has_more: true,
      })
      .mockResolvedValueOnce({
        field: 'as',
        values: [{ value: 'Second AS', count: 4 }],
        offset: 1,
        has_more: false,
      });
    const { rerender } = render(renderQuickFilters({}));

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('Second AS')).toBeInTheDocument();

    rerender(renderQuickFilters({ q: '-as:"Second AS"' }));
    rerender(renderQuickFilters({ q: '-as:"Second AS" AND -as:"First AS"' }));

    expect(screen.getByText('First AS')).toBeInTheDocument();
    expect(screen.getByText('Second AS')).toBeInTheDocument();
    expect(screen.queryByText('Loading values...')).not.toBeInTheDocument();
    expect(api.fetchFacet).toHaveBeenCalledTimes(2);
  });

  test('keeps values loaded through "Show more" when the data refreshes', async () => {
    const user = userEvent.setup();
    const renderQuickFilters = (refreshKey: number) => (
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'as', label: 'AS' }]}
          filters={{ q: 'scenario:ssh' }}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
          refreshKey={refreshKey}
        />
      </I18nContext.Provider>
    );
    const asValues = (from: number, to: number) => Array.from(
      { length: to - from },
      (_, index) => ({ value: `AS ${from + index}`, count: 1 }),
    );
    vi.mocked(api.fetchFacet).mockImplementation(async (_page, field, _filters, options = {}) => {
      const offset = options.offset ?? 0;
      const limit = options.limit ?? 10;
      const total = 70;
      return {
        field,
        values: asValues(offset, Math.min(total, offset + limit)),
        offset,
        has_more: offset + limit < total,
      };
    });
    const { rerender } = render(renderQuickFilters(1));

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('AS 34')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('AS 59')).toBeInTheDocument();
    vi.mocked(api.fetchFacet).mockClear();

    rerender(renderQuickFilters(2));

    await waitFor(() => expect(api.fetchFacet).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.fetchFacet).mock.calls.map(([, , , options]) => [options?.offset, options?.limit]))
      .toEqual([[0, 50], [50, 10]]);
    expect(await screen.findByRole('button', { name: 'Show more' })).toBeInTheDocument();
    expect(screen.getByText('AS 59')).toBeInTheDocument();
    expect(screen.queryByText('AS 60')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('AS 69')).toBeInTheDocument();
    expect(vi.mocked(api.fetchFacet).mock.calls.at(-1)?.[3]).toMatchObject({ offset: 60, limit: 25 });
    expect(api.fetchFacet).toHaveBeenCalledTimes(3);
  });

  test('keeps the order and the length of a refreshed list when values change or the facet reopens', async () => {
    const user = userEvent.setup();
    const renderQuickFilters = (filters: Record<string, string>, refreshKey: number) => (
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'as', label: 'AS' }]}
          filters={filters}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
          refreshKey={refreshKey}
        />
      </I18nContext.Provider>
    );
    let valueCount = 1;
    // Like the server, list the facet's selected values first.
    vi.mocked(api.fetchFacet).mockImplementation(async (_page, field, filters, options = {}) => {
      const offset = options.offset ?? 0;
      const limit = options.limit ?? 10;
      const all = Array.from({ length: 70 }, (_, index) => `AS ${index}`);
      const ordered = [
        ...all.filter((value) => filters?.q?.includes(`"${value}"`)),
        ...all.filter((value) => !filters?.q?.includes(`"${value}"`)),
      ];
      return {
        field,
        values: ordered.slice(offset, offset + limit).map((value) => ({ value, count: valueCount })),
        offset,
        has_more: offset + limit < ordered.length,
      };
    });
    const shownValues = () => screen.getAllByText(/^AS \d+$/).map((element) => element.textContent);
    const { rerender } = render(renderQuickFilters({ q: 'scenario:ssh' }, 1));

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('AS 34')).toBeInTheDocument();
    const expanded = shownValues();

    rerender(renderQuickFilters({ q: 'scenario:ssh AND -as:"AS 30"' }, 1));
    rerender(renderQuickFilters({ q: 'scenario:ssh AND -as:"AS 30"' }, 2));

    await waitFor(() => expect(vi.mocked(api.fetchFacet).mock.calls.at(-1)?.[3]).toMatchObject({ offset: 0, limit: 35 }));
    expect(vi.mocked(api.fetchFacet).mock.calls.at(-1)?.[2]).toEqual({ q: 'scenario:ssh' });
    await waitFor(() => expect(screen.queryByText('Loading values...')).not.toBeInTheDocument());
    expect(shownValues()).toEqual(expanded);
    vi.mocked(api.fetchFacet).mockClear();
    // Counts can change without a refresh, as expiration counts do over time.
    valueCount = 7;

    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));

    await waitFor(() => expect(screen.getAllByText('7')).toHaveLength(35));
    expect(shownValues()).toEqual(expanded);
    expect(api.fetchFacet).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.fetchFacet).mock.calls[0]?.[2]).toEqual({ q: 'scenario:ssh' });
    expect(vi.mocked(api.fetchFacet).mock.calls[0]?.[3]).toMatchObject({ offset: 0, limit: 35 });
  });

  test('hides "Show more" while a reopened facet reloads and retries the whole list after a failure', async () => {
    const user = userEvent.setup();
    let reload: 'pending' | 'fail' | null = null;
    let finishReload: () => void = () => undefined;
    const respond = (field: FacetField, offset: number, limit: number) => ({
      field,
      values: Array.from({ length: Math.min(70, offset + limit) - offset }, (_, index) => ({
        value: `AS ${offset + index}`,
        count: 1,
      })),
      offset,
      has_more: offset + limit < 70,
    });
    vi.mocked(api.fetchFacet).mockImplementation(async (_page, field, _filters, options = {}) => {
      const offset = options.offset ?? 0;
      const limit = options.limit ?? 10;
      if (reload === 'fail') throw new Error('offline');
      if (reload === 'pending') {
        await new Promise<void>((resolve) => {
          finishReload = resolve;
        });
      }
      return respond(field, offset, limit);
    });
    render(
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'as', label: 'AS' }]}
          filters={{ q: 'scenario:ssh' }}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
        />
      </I18nContext.Provider>,
    );
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('AS 34')).toBeInTheDocument();

    reload = 'pending';
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));

    expect(screen.getByText('AS 34')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show more' })).not.toBeInTheDocument();
    await act(async () => finishReload());
    expect(await screen.findByRole('button', { name: 'Show more' })).toBeInTheDocument();

    reload = 'fail';
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    expect(screen.getByText('AS 34')).toBeInTheDocument();

    reload = null;
    vi.mocked(api.fetchFacet).mockClear();
    await user.click(await screen.findByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('button', { name: 'Show more' })).toBeInTheDocument();
    expect(screen.getByText('AS 34')).toBeInTheDocument();
    expect(api.fetchFacet).toHaveBeenCalledTimes(1);
    expect(vi.mocked(api.fetchFacet).mock.calls[0]?.[3]).toMatchObject({ offset: 0, limit: 35 });
    consoleError.mockRestore();
  });

  test('keeps "Show more" when values move between the batches of a reload', async () => {
    const user = userEvent.setup();
    const renderQuickFilters = (refreshKey: number) => (
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'as', label: 'AS' }]}
          filters={{ q: 'scenario:ssh' }}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
          refreshKey={refreshKey}
        />
      </I18nContext.Provider>
    );
    const ranking = Array.from({ length: 70 }, (_, index) => `AS ${index}`);
    let swapAfterNextCall = false;
    vi.mocked(api.fetchFacet).mockImplementation(async (_page, field, _filters, options = {}) => {
      const offset = options.offset ?? 0;
      const limit = options.limit ?? 10;
      const values = ranking.slice(offset, offset + limit).map((value) => ({ value, count: 1 }));
      if (swapAfterNextCall) {
        // Two values swap places across the boundary between the reload's batches.
        swapAfterNextCall = false;
        [ranking[49], ranking[50]] = [ranking[50], ranking[49]];
      }
      return { field, values, offset, has_more: offset + limit < ranking.length };
    });
    const { rerender } = render(renderQuickFilters(1));

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('AS 34')).toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('AS 59')).toBeInTheDocument();
    vi.mocked(api.fetchFacet).mockClear();

    swapAfterNextCall = true;
    rerender(renderQuickFilters(2));

    expect(await screen.findByText('AS 60')).toBeInTheDocument();
    expect(vi.mocked(api.fetchFacet).mock.calls.map(([, , , options]) => [options?.offset, options?.limit]))
      .toEqual([[0, 50], [50, 10], [60, 1]]);
    expect(screen.getAllByText(/^AS \d+$/)).toHaveLength(60);
    await user.click(await screen.findByRole('button', { name: 'Show more' }));

    expect(await screen.findByText('AS 69')).toBeInTheDocument();
    expect(vi.mocked(api.fetchFacet).mock.calls.at(-1)?.[3]).toMatchObject({ offset: 61, limit: 25 });
  });

  test('ignores a late response for a scope the user already left', async () => {
    const user = userEvent.setup();
    const renderQuickFilters = (filters: Record<string, string>) => (
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'as', label: 'AS' }]}
          filters={filters}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
        />
      </I18nContext.Provider>
    );
    let resolveOtherScope: (response: Awaited<ReturnType<typeof api.fetchFacet>>) => void = () => undefined;
    vi.mocked(api.fetchFacet)
      .mockResolvedValueOnce({
        field: 'as',
        values: [{ value: 'SSH AS', count: 3 }],
        offset: 0,
        has_more: false,
      })
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveOtherScope = resolve;
      }));
    const { rerender } = render(renderQuickFilters({ q: 'scenario:ssh' }));

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    expect(await screen.findByText('SSH AS')).toBeInTheDocument();

    rerender(renderQuickFilters({ q: 'scenario:http' }));
    await waitFor(() => expect(api.fetchFacet).toHaveBeenCalledTimes(2));
    rerender(renderQuickFilters({ q: 'scenario:ssh' }));
    await act(async () => {
      resolveOtherScope({
        field: 'as',
        values: [{ value: 'HTTP AS', count: 5 }],
        offset: 0,
        has_more: false,
      });
    });

    expect(screen.getByText('SSH AS')).toBeInTheDocument();
    expect(screen.queryByText('HTTP AS')).not.toBeInTheDocument();
    expect(screen.queryByText('Loading values...')).not.toBeInTheDocument();
    expect(api.fetchFacet).toHaveBeenCalledTimes(2);
  });

  test('asks for the next page in the order of the first page after the facet\'s selection changes', async () => {
    const user = userEvent.setup();
    const renderQuickFilters = (filters: Record<string, string>) => (
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'as', label: 'AS' }]}
          filters={filters}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
        />
      </I18nContext.Provider>
    );
    // The selected value is pinned to the top of the first page.
    vi.mocked(api.fetchFacet)
      .mockResolvedValueOnce({
        field: 'as',
        values: [{ value: 'Pinned AS', count: 1 }, { value: 'First AS', count: 9 }],
        offset: 0,
        has_more: true,
      })
      .mockResolvedValueOnce({
        field: 'as',
        values: [{ value: 'Second AS', count: 4 }],
        offset: 2,
        has_more: false,
      });
    const selected = { q: 'scenario:ssh AND as:"Pinned AS"' };
    const { rerender } = render(renderQuickFilters(selected));

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    expect(await screen.findByText('Pinned AS')).toBeInTheDocument();

    rerender(renderQuickFilters({ q: 'scenario:ssh' }));
    await user.click(screen.getByRole('button', { name: 'Show more' }));

    expect(await screen.findByText('Second AS')).toBeInTheDocument();
    expect(api.fetchFacet).toHaveBeenCalledTimes(2);
    expect(api.fetchFacet).toHaveBeenLastCalledWith('alerts', 'as', selected, expect.objectContaining({ offset: 2 }));
  });

  test('starts again from the first page when returning to a scope that another scope replaced', async () => {
    const user = userEvent.setup();
    const renderQuickFilters = (filters: Record<string, string>) => (
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'as', label: 'AS' }]}
          filters={filters}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
        />
      </I18nContext.Provider>
    );
    vi.mocked(api.fetchFacet)
      .mockResolvedValueOnce({ field: 'as', values: [{ value: 'First AS', count: 9 }], offset: 0, has_more: true })
      .mockResolvedValueOnce({ field: 'as', values: [{ value: 'Second AS', count: 4 }], offset: 1, has_more: false })
      .mockResolvedValueOnce({ field: 'as', values: [{ value: 'Other AS', count: 2 }], offset: 0, has_more: false })
      .mockResolvedValueOnce({ field: 'as', values: [{ value: 'First AS', count: 9 }], offset: 0, has_more: true });
    const { rerender } = render(renderQuickFilters({ q: 'scenario:ssh' }));

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'AS' }));
    await user.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('Second AS')).toBeInTheDocument();

    rerender(renderQuickFilters({ q: 'scenario:http' }));
    expect(await screen.findByText('Other AS')).toBeInTheDocument();

    rerender(renderQuickFilters({ q: 'scenario:ssh AND -as:"First AS"' }));
    expect(await screen.findByText('First AS')).toBeInTheDocument();
    expect(api.fetchFacet).toHaveBeenCalledTimes(4);
    expect(api.fetchFacet).toHaveBeenLastCalledWith(
      'alerts',
      'as',
      { q: 'scenario:ssh AND -as:"First AS"' },
      expect.objectContaining({ offset: 0 }),
    );
    expect(screen.queryByText('Second AS')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show more' })).toBeInTheDocument();
  });

  test('uses the same lazy drawer interaction at desktop widths', async () => {
    const user = userEvent.setup();
    const { rerender } = renderFilters({ busy: true });
    expect(api.fetchFacet).not.toHaveBeenCalled();

    rerender(
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[{ field: 'country', label: 'Country' }]}
          filters={{ q: 'scenario:ssh' }}
          searchAst={null}
          onSelectionChange={vi.fn()}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
          busy={false}
        />
      </I18nContext.Provider>,
    );
    expect(api.fetchFacet).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Filters' }));
    expect(api.fetchFacet).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Country' }));
    await waitFor(() => expect(api.fetchFacet).toHaveBeenCalledTimes(1));
  });

  test('clears active filters from the trigger without opening the drawer', async () => {
    const user = userEvent.setup();
    const { onClearAll } = renderFilters({
      selection: { included: ['DE'], excluded: [] },
    });

    const trigger = screen.getByRole('button', { name: 'Filters' });
    const clearAll = screen.getByRole('button', { name: 'Clear all filters' });
    expect(trigger).toHaveTextContent('2');
    expect(clearAll).toHaveClass('rounded-r-md');

    await user.click(clearAll);

    expect(onClearAll).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Quick filters' })).not.toBeInTheDocument();
  });

  test('closes the drawer with Escape and restores trigger focus', async () => {
    const user = userEvent.setup();
    renderFilters();
    const trigger = screen.getByRole('button', { name: 'Filters' });

    await user.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Quick filters' })).toBeInTheDocument();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(screen.queryByRole('dialog', { name: 'Quick filters' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  test('offers date and time range controls without making a facet request', async () => {
    const user = userEvent.setup();
    const { onDateRangeChange } = renderFilters();

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    await user.click(screen.getByRole('button', { name: 'Date and time' }));
    const from = screen.getByLabelText('From');
    fireEvent.change(from, { target: { value: '2026-03-29T01:30' } });

    expect(api.fetchFacet).not.toHaveBeenCalled();
    expect(onDateRangeChange).toHaveBeenLastCalledWith({
      start: '2026-03-29T01:00',
      end: '',
    });
    expect(from).toHaveAttribute('step', '3600');
  });

  test('offers touch-friendly one-tap date ranges while retaining custom inputs', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 27, 12, 34));
    const { onDateRangeChange } = renderFilters();

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Date and time' }));

    const last24Hours = screen.getByRole('button', { name: 'Last 24 hours' });
    expect(last24Hours).toHaveClass('min-h-11');
    expect(last24Hours).toHaveClass('dark:bg-gray-800');
    expect(last24Hours).not.toHaveClass('dark:bg-gray-900');
    expect(last24Hours).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Last 48 hours' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Last 30 days' })).not.toBeInTheDocument();
    expect(within(screen.getByText('Quick ranges').closest('fieldset')!)
      .getAllByRole('button')).toHaveLength(4);
    expect(screen.getByText('Custom range')).toBeInTheDocument();
    expect(screen.getByLabelText('From')).toHaveClass('text-base', 'sm:text-sm', 'min-w-0');

    fireEvent.click(last24Hours);
    expect(onDateRangeChange).toHaveBeenLastCalledWith({
      start: '2026-07-26T12:00',
      end: '',
    });
    expect(api.fetchFacet).not.toHaveBeenCalled();
  });

  test('uses the configured lookback as the longest quick range', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 27, 12, 34));
    const { onDateRangeChange } = renderFilters({ lookbackHours: 72 });

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Date and time' }));

    expect(screen.getByRole('button', { name: 'Last 3 days' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Last 48 hours' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Last 7 days' })).not.toBeInTheDocument();
    expect(within(screen.getByText('Quick ranges').closest('fieldset')!)
      .getAllByRole('button')).toHaveLength(4);

    fireEvent.click(screen.getByRole('button', { name: 'Last 3 days' }));
    expect(onDateRangeChange).toHaveBeenLastCalledWith({
      start: '2026-07-24T12:00',
      end: '',
    });
  });

  test('marks a matching quick date range as selected', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 6, 27, 12, 34));
    renderFilters({ dateRange: { start: '2026-07-20T12', end: '' } });

    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(screen.getByRole('button', { name: 'Date and time' }));

    const selectedRange = screen.getByRole('button', { name: 'Last 7 days' });
    expect(selectedRange).toHaveAttribute('aria-pressed', 'true');
    expect(selectedRange).toHaveClass(
      'dark:bg-primary-900',
      'dark:text-primary-100',
      'dark:border-primary-400',
    );
  });

  test('orders sections as requested and does not render a date calendar icon', async () => {
    const user = userEvent.setup();
    renderFilters({ sectionOrder: ['ip', 'date', 'country'] });

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    const dialog = screen.getByRole('dialog', { name: 'Quick filters' });
    const sectionButtons = within(dialog).getAllByRole('button').filter((button) => (
      ['IP', 'Date and time', 'Country'].includes(button.textContent || '')
    ));

    expect(sectionButtons.map((button) => button.textContent)).toEqual(['IP', 'Date and time', 'Country']);
    expect(screen.getByRole('button', { name: 'Date and time' }).querySelector('.lucide-calendar-clock')).toBeNull();
  });

  test('renders hidden columns in a separate section below visible columns', async () => {
    const user = userEvent.setup();
    renderFilters({
      sectionOrder: ['date', 'country'],
      hiddenSectionOrder: ['ip'],
    });

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    const dialog = screen.getByRole('dialog', { name: 'Quick filters' });
    const hiddenHeading = within(dialog).getByRole('heading', { name: 'Hidden columns' });
    const hiddenSection = hiddenHeading.closest('section');

    expect(hiddenSection).not.toBeNull();
    expect(within(hiddenSection!).getByRole('button', { name: 'IP' })).toBeInTheDocument();
    expect(within(hiddenSection!).queryByRole('button', { name: 'Country' })).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Country' }).compareDocumentPosition(hiddenHeading)
      & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  test('greys out an unavailable filter while keeping its clear control enabled', async () => {
    const user = userEvent.setup();
    const onSelectionChange = vi.fn();
    render(
      <I18nContext.Provider value={i18n}>
        <QuickFilters
          page="alerts"
          fields={[
            { field: 'country', label: 'Country' },
            { field: 'action', label: 'Action', applicable: false },
          ]}
          filters={{}}
          searchAst={null}
          onSelectionChange={onSelectionChange}
          dateRange={{ start: '', end: '' }}
          onDateRangeChange={vi.fn()}
          onClearAll={vi.fn()}
          getSelection={(field, selection) => field === 'action'
            ? { included: ['ban'], excluded: [] }
            : selection}
          sectionOrder={['country']}
          unavailableSectionOrder={['action']}
        />
      </I18nContext.Provider>,
    );

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    expect(screen.getByRole('heading', { name: 'Unavailable' })).toBeInTheDocument();
    const actionButton = screen.getByRole('button', { name: 'Action' });
    expect(actionButton).toBeDisabled();
    expect(actionButton.closest('section')).toHaveAttribute('data-applicable', 'false');

    await user.click(screen.getByRole('button', { name: 'Clear Action' }));
    expect(onSelectionChange).toHaveBeenCalledWith('action', {
      included: [],
      excluded: [],
    });
    expect(api.fetchFacet).not.toHaveBeenCalled();
  });

  test('shows count and clear controls for active sections without duplicating them in the drawer header', async () => {
    const user = userEvent.setup();
    const { onSelectionChange, onDateRangeChange } = renderFilters({
      selection: { included: ['DE'], excluded: [] },
      dateRange: { start: '2026-03-29T01', end: '2026-03-29T03' },
    });

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    const dialog = screen.getByRole('dialog', { name: 'Quick filters' });
    const titleContainer = screen.getByRole('heading', { name: 'Quick filters' }).parentElement;
    const dateSection = screen.getByRole('button', { name: 'Date and time' }).closest('section');
    const countrySection = screen.getByRole('button', { name: 'Country' }).closest('section');
    expect(titleContainer).not.toBeNull();
    expect(within(titleContainer!).queryByText('4')).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: 'Clear all filters' })).not.toBeInTheDocument();
    expect(dateSection).not.toBeNull();
    expect(countrySection).not.toBeNull();
    expect(within(dateSection!).getByText('2')).toBeInTheDocument();
    expect(within(countrySection!).getByText('1')).toBeInTheDocument();

    const clearDate = within(dateSection!).getByRole('button', { name: 'Clear date and time' });
    const clearCountry = within(countrySection!).getByRole('button', { name: 'Clear Country' });
    expect(clearDate.querySelector('.lucide-x')).not.toBeNull();
    expect(clearCountry.querySelector('.lucide-x')).not.toBeNull();
    expect(clearDate).toHaveClass('min-h-11', 'min-w-11');
    expect(clearCountry).toHaveClass('min-h-11', 'min-w-11');

    await user.click(clearDate);
    expect(onDateRangeChange).toHaveBeenLastCalledWith({ start: '', end: '' });

    await user.click(clearCountry);
    expect(onSelectionChange).toHaveBeenLastCalledWith('country', {
      included: [],
      excluded: [],
    });
  });
});
