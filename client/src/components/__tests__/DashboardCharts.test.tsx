import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import userEvent from '@testing-library/user-event';
import { describe, expect, test, vi } from 'vitest';
import { ActivityBarChart, CustomTooltip } from '../DashboardCharts';
import { getBrushSelectionPayload, getDraggedBrushWindow, getTrendLine } from '../DashboardCharts.helpers';

vi.mock('recharts', () => {
  const Container = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const YAxis = ({
    scale,
    domain,
    ticks,
  }: {
    scale?: string;
    domain?: Array<number | string>;
    ticks?: number[];
  }) => (
    <div
      data-testid="mock-y-axis"
      data-scale={scale}
      data-domain={domain?.join(',')}
      data-ticks={ticks?.join(',')}
    />
  );
  const Bar = ({
    dataKey,
    maxBarSize,
    minPointSize,
  }: {
    dataKey?: string;
    maxBarSize?: number;
    minPointSize?: number | ((value: unknown, index: number) => number);
  }) => (
    <div
      data-testid={`mock-bar-${dataKey ?? 'unknown'}`}
      data-max-bar-size={maxBarSize}
      data-min-point-size-zero={typeof minPointSize === 'function' ? minPointSize(0, 0) : minPointSize}
      data-min-point-size-positive={typeof minPointSize === 'function' ? minPointSize(3, 0) : minPointSize}
    />
  );

  return {
    ComposedChart: ({ children, data }: { children?: ReactNode; data?: unknown }) => (
      <div data-testid="mock-chart" data-chart={JSON.stringify(data)}>{children}</div>
    ),
    Bar,
    Line: ({ dataKey }: { dataKey?: string }) => <div data-testid={`mock-line-${dataKey}`} />,
    XAxis: () => null,
    YAxis,
    CartesianGrid: () => null,
    Tooltip: ({ cursor }: { cursor?: unknown }) => (
      <div data-testid="mock-tooltip" data-cursor={JSON.stringify(cursor)} />
    ),
    Legend: () => null,
    ResponsiveContainer: Container,
  };
});

const series = [
  { date: '2025-01-01', label: 'Jan 1', count: 1, fullDate: '2025-01-01' },
  { date: '2025-01-02', label: 'Jan 2', count: 2, fullDate: '2025-01-02' },
  { date: '2025-01-03', label: 'Jan 3', count: 3, fullDate: '2025-01-03' },
];

class ResizeObserverMock {
  observe() {}
  disconnect() {}
}

vi.stubGlobal('ResizeObserver', ResizeObserverMock);

Object.defineProperty(HTMLElement.prototype, 'setPointerCapture', {
  configurable: true,
  value: vi.fn(),
});

Object.defineProperty(HTMLElement.prototype, 'releasePointerCapture', {
  configurable: true,
  value: vi.fn(),
});

const createDomRect = (width: number, height = 20): DOMRect => ({
  x: 0,
  y: 0,
  top: 0,
  left: 0,
  right: width,
  bottom: height,
  width,
  height,
  toJSON: () => ({}),
} as DOMRect);

describe('ActivityBarChart', () => {
  test('shows the active decision count beside the bucket total', () => {
    render(
      <CustomTooltip
        active
        label="Jan 1"
        payload={[{
          name: 'Decisions',
          value: 4,
          color: '#2563eb',
          dataKey: 'decisions',
          payload: {
            date: '2025-01-01',
            bucketKey: '2025-01-01',
            label: 'Jan 1',
            alerts: 0,
            simulatedAlerts: 0,
            decisions: 4,
            simulatedDecisions: 0,
            activeDecisions: 2,
            activeSimulatedDecisions: 0,
          },
        }]}
      />,
    );

    expect(screen.getByText(/Decisions: 4 \(2 active\)/)).toBeInTheDocument();
  });

  test('builds the selected brush payload from slider buckets', () => {
    expect(
      getBrushSelectionPayload(
        series.map(({ date }) => ({ bucketKey: date })),
        { startIndex: 1, endIndex: 2 },
      ),
    ).toEqual({
      dateRange: { start: '2025-01-02', end: '2025-01-03' },
      isAtEnd: true,
    });
  });

  test('switches granularity from the header controls', async () => {
    const setGranularity = vi.fn();

    render(
      <ActivityBarChart
        alertsData={series}
        decisionsData={series}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={setGranularity}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={null}
        isSticky={false}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Hour' }));
    expect(setGranularity).toHaveBeenCalledWith('hour');
  });

  test('keeps the scale and granularity controls together when the header wraps', () => {
    render(
      <ActivityBarChart
        alertsData={series}
        decisionsData={series}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={null}
        isSticky={false}
      />,
    );

    const scaleGroup = screen.getByRole('group', { name: 'Activity chart scale' });
    const granularityGroup = screen.getByRole('group', { name: 'Activity chart granularity' });
    const pairedControls = scaleGroup.parentElement;

    expect(pairedControls).toHaveClass('flex', 'flex-nowrap');
    expect(pairedControls).toContainElement(granularityGroup);
    expect(screen.queryByRole('group', { name: 'Percentage basis' })).not.toBeInTheDocument();
  });

  test('renders the activity chart with linear scaling by default', () => {
    const mixedSeries = [
      { date: '2025-01-01', label: 'Jan 1', count: 5, fullDate: '2025-01-01' },
      { date: '2025-01-02', label: 'Jan 2', count: 50, fullDate: '2025-01-02' },
      { date: '2025-01-03', label: 'Jan 3', count: 15000, fullDate: '2025-01-03' },
    ];

    render(
      <ActivityBarChart
        alertsData={mixedSeries}
        decisionsData={mixedSeries}
        unfilteredAlertsData={mixedSeries}
        unfilteredDecisionsData={mixedSeries}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={null}
        isSticky={false}
      />,
    );

    expect(screen.getByRole('button', { name: 'Symlog' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Linear' })).toBeInTheDocument();
    expect(screen.getByTestId('mock-y-axis')).toHaveAttribute('data-scale', 'linear');
    expect(screen.getByTestId('mock-y-axis')).toHaveAttribute('data-domain', '0,15000');
    expect(screen.getByTestId('mock-y-axis')).not.toHaveAttribute('data-ticks');
    expect(screen.getByTestId('mock-bar-alerts')).toHaveAttribute('data-min-point-size-zero', '0');
    expect(screen.getByTestId('mock-bar-alerts')).toHaveAttribute('data-min-point-size-positive', '2');
    expect(screen.getByTestId('mock-bar-alerts')).toHaveAttribute('data-max-bar-size', '40');
    expect(screen.getByTestId('mock-bar-decisions')).toHaveAttribute('data-min-point-size-zero', '0');
    expect(screen.getByTestId('mock-bar-decisions')).toHaveAttribute('data-min-point-size-positive', '2');
    expect(screen.getByTestId('mock-bar-decisions')).toHaveAttribute('data-max-bar-size', '40');
  });

  test('disables the tooltip hover cursor so no outline is drawn around the hovered bucket', () => {
    render(
      <ActivityBarChart
        alertsData={series}
        decisionsData={series}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={null}
        isSticky={false}
      />,
    );

    expect(screen.getByTestId('mock-tooltip')).toHaveAttribute('data-cursor', 'false');
  });

  test('switches the activity chart axis between symlog and linear scale', async () => {
    const mixedSeries = [
      { date: '2025-01-01', label: 'Jan 1', count: 5, fullDate: '2025-01-01' },
      { date: '2025-01-02', label: 'Jan 2', count: 50, fullDate: '2025-01-02' },
      { date: '2025-01-03', label: 'Jan 3', count: 15000, fullDate: '2025-01-03' },
    ];

    render(
      <ActivityBarChart
        alertsData={mixedSeries}
        decisionsData={mixedSeries}
        unfilteredAlertsData={mixedSeries}
        unfilteredDecisionsData={mixedSeries}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={null}
        isSticky={false}
      />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Symlog' }));

    expect(screen.getByTestId('mock-y-axis')).toHaveAttribute('data-scale', 'symlog');
    expect(screen.getByTestId('mock-y-axis')).toHaveAttribute('data-ticks', '0,5,50,500,2000,15000');

    await userEvent.click(screen.getByRole('button', { name: 'Linear' }));

    expect(screen.getByTestId('mock-y-axis')).toHaveAttribute('data-scale', 'linear');
    expect(screen.getByTestId('mock-y-axis')).toHaveAttribute('data-domain', '0,15000');
    expect(screen.getByTestId('mock-y-axis')).not.toHaveAttribute('data-ticks');
  });

  test('shows the alert trend line only when enabled and reports toggling', async () => {
    const setShowTrend = vi.fn();
    const chart = (showTrend?: boolean) => (
      <ActivityBarChart
        alertsData={series}
        decisionsData={series}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        showTrend={showTrend}
        setShowTrend={setShowTrend}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={null}
        isSticky={false}
      />
    );
    const { rerender } = render(chart());

    const toggle = screen.getByRole('button', { name: 'Trend' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('mock-line-alertsTrend')).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(setShowTrend).toHaveBeenLastCalledWith(true);

    rerender(chart(true));
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('mock-line-alertsTrend')).toBeInTheDocument();
    expect(screen.queryByTestId('mock-line-decisionsTrend')).not.toBeInTheDocument();
    await userEvent.click(toggle);
    expect(setShowTrend).toHaveBeenLastCalledWith(false);
  });

  test('includes simulations in the trend and leaves out only the current bucket', () => {
    const points = [10, 10, 10, 10, 10, 0].map((count, index) => ({
      date: `2025-01-0${index + 1}`, label: `Jan ${index + 1}`, count, fullDate: `2025-01-0${index + 1}`,
    }));
    const chart = (unfiltered: typeof points) => (
      <ActivityBarChart
        alertsData={points}
        decisionsData={points}
        simulatedAlertsData={points}
        unfilteredAlertsData={unfiltered}
        unfilteredDecisionsData={unfiltered}
        granularity="day"
        setGranularity={vi.fn()}
        showTrend
        selectedDateRange={null}
        isSticky={false}
      />
    );
    const chartPoints = () => JSON.parse(screen.getByTestId('mock-chart').dataset.chart ?? '[]');
    const { rerender } = render(chart(points));
    expect(chartPoints()[0].alertsTrend).toBeCloseTo(20);
    expect(chartPoints()[5].alertsTrend).toBeCloseTo(20);

    // A selected range that ends in the past only has complete buckets.
    rerender(chart([...points, { date: '2025-01-07', label: 'Jan 7', count: 0, fullDate: '2025-01-07' }]));
    expect(chartPoints()[5].alertsTrend).toBeLessThan(15);
  });

  test('fits a straight trend line through the counts', () => {
    const expectLine = (actual: Array<number | null>, expected: number[]) => {
      expect(actual).toHaveLength(expected.length);
      expected.forEach((value, index) => expect(actual[index]).toBeCloseTo(value));
    };
    expectLine(getTrendLine([2, 4, 6, 8], false), [2, 4, 6, 8]);
    expectLine(getTrendLine([1, 5, 3, 7], false), [1.6, 3.2, 4.8, 6.4]);
    // The incomplete last bucket does not tilt the line, which still extends to it.
    expectLine(getTrendLine([10, 9, 8, 7, 0], true), [10, 9, 8, 7, 6]);
    // A steep line stays between zero and the highest count.
    expectLine(getTrendLine([9, 0, 0], false), [7.5, 3, 0]);

    expect(getTrendLine([5, 5, 1], true)).toEqual([null, null, null]);
    expect(getTrendLine([], false)).toEqual([]);
  });

  test('omits trend values from the tooltip', () => {
    render(
      <CustomTooltip
        active
        label="Jan 1"
        payload={[
          { name: 'Alerts', value: 4, dataKey: 'alerts' },
          { name: 'alertsTrend', value: 3.14159, dataKey: 'alertsTrend' },
        ]}
      />,
    );

    expect(screen.getByText('Alerts: 4')).toBeInTheDocument();
    expect(screen.queryByText(/3\.14/)).not.toBeInTheDocument();
  });

  test('reinitializes the brush window when the selected range changes', () => {
    const { rerender } = render(
      <ActivityBarChart
        alertsData={series}
        decisionsData={series}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={null}
        isSticky={false}
      />,
    );

    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-start-index', '0');
    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-end-index', '2');

    rerender(
      <ActivityBarChart
        alertsData={series.slice(1)}
        decisionsData={series.slice(1)}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={{ start: '2025-01-02', end: '2025-01-03' }}
        isSticky={true}
      />,
    );

    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-start-index', '1');
    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-end-index', '2');
  });

  test('derives dragged brush windows for handle and slide interactions', () => {
    expect(
      getDraggedBrushWindow(
        {
          mode: 'start',
          pointerStartX: 0,
          initialStartIndex: 0,
          initialEndIndex: 2,
          bucketWidth: 100,
          bucketCount: 3,
        },
        100,
        { startIndex: 0, endIndex: 2 },
      ),
    ).toEqual({ startIndex: 1, endIndex: 2 });

    expect(
      getDraggedBrushWindow(
        {
          mode: 'move',
          pointerStartX: 200,
          initialStartIndex: 1,
          initialEndIndex: 2,
          bucketWidth: 100,
          bucketCount: 3,
        },
        100,
        { startIndex: 1, endIndex: 2 },
      ),
    ).toEqual({ startIndex: 0, endIndex: 1 });
  });

  test('highlights a single daily bucket for a custom range with hours and minutes', () => {
    render(
      <ActivityBarChart
        alertsData={series.slice(1, 2)}
        decisionsData={series.slice(1, 2)}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={{ start: '2025-01-02T00:00', end: '2025-01-02T22:00' }}
        isSticky={false}
      />,
    );

    const selection = screen.getByTestId('activity-range-selection');
    expect(selection).toHaveAttribute('data-start-index', '1');
    expect(selection).toHaveAttribute('data-end-index', '1');
  });

  test('keeps the brush synced across consecutive parent range updates', () => {
    const { rerender } = render(
      <ActivityBarChart
        alertsData={series}
        decisionsData={series}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={null}
        isSticky={false}
      />,
    );

    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-start-index', '0');
    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-end-index', '2');

    rerender(
      <ActivityBarChart
        alertsData={series.slice(1)}
        decisionsData={series.slice(1)}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={{ start: '2025-01-02', end: '2025-01-03' }}
        isSticky={false}
      />,
    );

    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-start-index', '1');
    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-end-index', '2');

    rerender(
      <ActivityBarChart
        alertsData={series.slice(0, 2)}
        decisionsData={series.slice(0, 2)}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={{ start: '2025-01-01', end: '2025-01-02' }}
        isSticky={false}
      />,
    );

    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-start-index', '0');
    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-end-index', '1');
  });

  test('keeps the selected range stable across data refreshes', () => {
    const refreshedSeries = [
      { date: '2025-01-01', label: 'Jan 1', count: 4, fullDate: '2025-01-01' },
      { date: '2025-01-02', label: 'Jan 2', count: 5, fullDate: '2025-01-02' },
      { date: '2025-01-03', label: 'Jan 3', count: 6, fullDate: '2025-01-03' },
    ];

    const { rerender } = render(
      <ActivityBarChart
        alertsData={series.slice(1)}
        decisionsData={series.slice(1)}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={{ start: '2025-01-02', end: '2025-01-03' }}
        isSticky={false}
      />,
    );

    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-start-index', '1');
    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-end-index', '2');

    rerender(
      <ActivityBarChart
        alertsData={refreshedSeries.slice(1)}
        decisionsData={refreshedSeries.slice(1)}
        unfilteredAlertsData={refreshedSeries}
        unfilteredDecisionsData={refreshedSeries}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={{ start: '2025-01-02', end: '2025-01-03' }}
        isSticky={false}
      />,
    );

    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-start-index', '1');
    expect(screen.getByTestId('activity-range-selection')).toHaveAttribute('data-end-index', '2');
  });

  test('shows the selection summary while dragging from the full range', () => {
    render(
      <ActivityBarChart
        alertsData={series}
        decisionsData={series}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={null}
        isSticky={false}
      />,
    );

    expect(screen.queryByText('Last 3 Days')).not.toBeInTheDocument();

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const getBoundingClientRectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function mockBoundingClientRect(this: HTMLElement) {
        if (this.getAttribute('data-testid') === 'activity-slider-track') {
          return createDomRect(300, 40);
        }
        return originalGetBoundingClientRect.call(this);
      });

    fireEvent.pointerDown(screen.getByTestId('activity-range-start-handle'), {
      pointerId: 1,
      clientX: 0,
    });

    expect(screen.getByText('Last 3 Days')).toBeInTheDocument();

    getBoundingClientRectSpy.mockRestore();
  });

  test('shows the selected start and end labels while the slider is hovered', async () => {
    render(
      <ActivityBarChart
        alertsData={series}
        decisionsData={series}
        unfilteredAlertsData={series}
        unfilteredDecisionsData={series}
        granularity="day"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={{ start: '2025-01-02', end: '2025-01-03' }}
        isSticky={false}
      />,
    );

    expect(screen.queryByTestId('activity-range-start-label')).not.toBeInTheDocument();
    expect(screen.queryByTestId('activity-range-end-label')).not.toBeInTheDocument();

    await userEvent.hover(screen.getByTestId('activity-slider-track'));

    expect(screen.getByTestId('activity-slider-track')).toHaveAttribute('data-label-layout', 'below');
    expect(screen.getByTestId('activity-range-start-label')).toHaveTextContent('Jan 2');
    expect(screen.getByTestId('activity-range-end-label')).toHaveTextContent('Jan 3');

    await userEvent.unhover(screen.getByTestId('activity-slider-track'));

    expect(screen.queryByTestId('activity-range-start-label')).not.toBeInTheDocument();
    expect(screen.queryByTestId('activity-range-end-label')).not.toBeInTheDocument();
  });

  test('keeps hover labels readable for a narrow selected range', async () => {
    const hourlySeries = [
      { date: '2025-03-20T15:00:00Z', label: '20. Mar, 15:00', count: 1, fullDate: '2025-03-20T15:00:00Z' },
      { date: '2025-03-20T18:00:00Z', label: '20. Mar, 18:00', count: 2, fullDate: '2025-03-20T18:00:00Z' },
      { date: '2025-03-20T21:00:00Z', label: '20. Mar, 21:00', count: 3, fullDate: '2025-03-20T21:00:00Z' },
      { date: '2025-03-21T00:00:00Z', label: '21. Mar, 00:00', count: 4, fullDate: '2025-03-21T00:00:00Z' },
      { date: '2025-03-21T03:00:00Z', label: '21. Mar, 03:00', count: 5, fullDate: '2025-03-21T03:00:00Z' },
      { date: '2025-03-21T06:00:00Z', label: '21. Mar, 06:00', count: 6, fullDate: '2025-03-21T06:00:00Z' },
    ];

    render(
      <ActivityBarChart
        alertsData={hourlySeries.slice(2, 4)}
        decisionsData={hourlySeries.slice(2, 4)}
        unfilteredAlertsData={hourlySeries}
        unfilteredDecisionsData={hourlySeries}
        granularity="hour"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={{ start: '2025-03-20T21:00:00Z', end: '2025-03-21T00:00:00Z' }}
        isSticky={false}
      />,
    );

    await userEvent.hover(screen.getByTestId('activity-slider-track'));

    expect(screen.getByTestId('activity-slider-track')).toHaveAttribute('data-label-layout', 'below');
    expect(screen.getByTestId('activity-range-start-label')).toHaveTextContent('20. Mar, 21:00');
    expect(screen.getByTestId('activity-range-end-label')).toHaveTextContent('21. Mar, 00:00');
  });

  test('keeps tight-range hover labels on one row below the slider', async () => {
    const tightSeries = [
      { date: '2025-03-21T17:00:00Z', label: '21. Mar, 17:00', count: 1, fullDate: '2025-03-21T17:00:00Z' },
      { date: '2025-03-21T20:00:00Z', label: '21. Mar, 20:00', count: 2, fullDate: '2025-03-21T20:00:00Z' },
      { date: '2025-03-21T23:00:00Z', label: '21. Mar, 23:00', count: 3, fullDate: '2025-03-21T23:00:00Z' },
      { date: '2025-03-22T02:00:00Z', label: '22. Mar, 02:00', count: 4, fullDate: '2025-03-22T02:00:00Z' },
      { date: '2025-03-22T05:00:00Z', label: '22. Mar, 05:00', count: 5, fullDate: '2025-03-22T05:00:00Z' },
      { date: '2025-03-22T08:00:00Z', label: '22. Mar, 08:00', count: 6, fullDate: '2025-03-22T08:00:00Z' },
      { date: '2025-03-22T11:00:00Z', label: '22. Mar, 11:00', count: 7, fullDate: '2025-03-22T11:00:00Z' },
      { date: '2025-03-22T14:00:00Z', label: '22. Mar, 14:00', count: 8, fullDate: '2025-03-22T14:00:00Z' },
      { date: '2025-03-22T17:00:00Z', label: '22. Mar, 17:00', count: 9, fullDate: '2025-03-22T17:00:00Z' },
    ];

    render(
      <ActivityBarChart
        alertsData={tightSeries.slice(2, 4)}
        decisionsData={tightSeries.slice(2, 4)}
        unfilteredAlertsData={tightSeries}
        unfilteredDecisionsData={tightSeries}
        granularity="hour"
        setGranularity={vi.fn()}
        onDateRangeSelect={vi.fn()}
        selectedDateRange={{ start: '2025-03-21T23:00:00Z', end: '2025-03-22T02:00:00Z' }}
        isSticky={false}
      />,
    );

    const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
    const getBoundingClientRectSpy = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function mockBoundingClientRect(this: HTMLElement) {
        const testId = this.getAttribute('data-testid');
        if (testId === 'activity-slider-track') {
          return createDomRect(160, 40);
        }
        if (testId === 'activity-range-start-label' || testId === 'activity-range-end-label') {
          return createDomRect(96, 18);
        }
        return originalGetBoundingClientRect.call(this);
      });

    await userEvent.hover(screen.getByTestId('activity-slider-track'));

    expect(screen.getByTestId('activity-slider-track')).toHaveAttribute('data-label-layout', 'below');
    await waitFor(() => {
      expect(screen.getByTestId('activity-slider-track')).toHaveAttribute('data-label-offset-active', 'true');
    });
    expect(screen.getByTestId('activity-range-start-label')).toHaveTextContent('21. Mar, 23:00');
    expect(screen.getByTestId('activity-range-end-label')).toHaveTextContent('22. Mar, 02:00');

    getBoundingClientRectSpy.mockRestore();
  });
});
