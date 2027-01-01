import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { I18nContext, type I18nContextValue } from '../../lib/i18n';
import { WorldMapCard } from '../WorldMapCard';
import { geoNaturalEarth1 } from 'd3-geo';
import type { DashboardMapLayersResponse } from '../../types';

const { choroplethMountSpy, choroplethUnmountSpy, transformWrapperPropsSpy } = vi.hoisted(() => ({
  choroplethMountSpy: vi.fn(),
  choroplethUnmountSpy: vi.fn(),
  transformWrapperPropsSpy: vi.fn(),
}));

const canvasContext = {
  arc: vi.fn(),
  beginPath: vi.fn(),
  clearRect: vi.fn(),
  fill: vi.fn(),
  fillStyle: '',
  globalAlpha: 1,
  lineWidth: 1,
  setTransform: vi.fn(),
  stroke: vi.fn(),
  strokeStyle: '',
};

vi.mock('@nivo/geo', async () => {
  const React = await import('react');

  return {
    Choropleth: ({
      data,
      features,
      tooltip: Tooltip,
    }: {
      data?: Array<Record<string, unknown>>;
      features?: Array<{ id: string; properties?: { NAME?: string } }>;
      tooltip?: React.ComponentType<{ feature: Record<string, unknown> }>;
    }) => {
      React.useEffect(() => {
        choroplethMountSpy();
        return () => {
          choroplethUnmountSpy();
        };
      }, []);

      const firstFeature = features?.[0];
      const firstFeatureData = data?.find((item) => item.id === firstFeature?.id);

      return (
        <svg data-testid="choropleth">
          {features?.map((feature) => (
            <path
              key={feature.id}
              data-feature-id={feature.id}
              data-intensity={data?.find((item) => item.id === feature.id)?.intensity as number | undefined}
              fill="#ccc"
            />
          ))}
          {Tooltip && firstFeature ? (
            <Tooltip
              feature={firstFeatureData ? {
                id: firstFeature.id,
                label: firstFeature.properties?.NAME,
                data: { id: firstFeature.id, ...firstFeatureData },
              } : {
                id: firstFeature.id,
                label: firstFeature.properties?.NAME,
                properties: firstFeature.properties,
              }}
            />
          ) : null}
        </svg>
      );
    },
  };
});

vi.mock('react-zoom-pan-pinch', async () => {
  const React = await import('react');

  return {
    TransformWrapper: React.forwardRef(({
      children,
      ...props
    }: {
      children: React.ReactNode | ((controls: {
        zoomIn: () => void;
        zoomOut: () => void;
        centerView: () => void;
      }) => React.ReactNode);
      smooth?: boolean;
      wheel?: { step?: number };
    }, ref: React.Ref<{ centerView: () => void }>) => {
      const controls = {
        zoomIn: vi.fn(),
        zoomOut: vi.fn(),
        centerView: vi.fn(),
      };

      transformWrapperPropsSpy(props);

      React.useImperativeHandle(ref, () => ({
        centerView: controls.centerView,
      }));

      return (
        <div>
          {typeof children === 'function' ? children(controls) : children}
        </div>
      );
    }),
    TransformComponent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  };
});

describe('WorldMapCard', () => {
  beforeEach(() => {
    window.localStorage.clear();
    choroplethMountSpy.mockClear();
    choroplethUnmountSpy.mockClear();
    transformWrapperPropsSpy.mockClear();
    canvasContext.arc.mockClear();
    canvasContext.beginPath.mockClear();
    canvasContext.clearRect.mockClear();
    canvasContext.fill.mockClear();
    canvasContext.setTransform.mockClear();
    canvasContext.stroke.mockClear();

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      canvasContext as unknown as CanvasRenderingContext2D,
    );

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        features: [
          { id: 'DE', properties: { NAME: 'Germany', ISO_A2: 'DE' } },
          { id: 'US', properties: { NAME: 'United States', ISO_A2: 'US' } },
        ],
      }),
    }));

    vi.stubGlobal('ResizeObserver', class {
      private callback: ResizeObserverCallback;

      constructor(callback: ResizeObserverCallback) {
        this.callback = callback;
      }

      observe(): void {
        this.callback([
          {
            contentRect: { width: 800, height: 450 },
          } as ResizeObserverEntry,
        ], this as unknown as ResizeObserver);
      }

      disconnect(): void {}
      unobserve(): void {}
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test('shares map loading across development StrictMode effect replays', async () => {
    render(
      <StrictMode>
        <WorldMapCard
          data={[]}
          onCountrySelect={vi.fn()}
          selectedCountry={null}
        />
      </StrictMode>,
    );

    await waitFor(() => expect(screen.getByTestId('choropleth')).toBeInTheDocument());
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test('shades countries on a log scale so skewed alert counts stay distinguishable', async () => {
    render(
      <WorldMapCard
        data={[
          { label: 'United States', countryCode: 'US', count: 1000 },
          { label: 'Germany', countryCode: 'DE', count: 10 },
        ]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const map = await screen.findByTestId('choropleth');
    const intensity = (id: string) => Number(map.querySelector(`[data-feature-id="${id}"]`)?.getAttribute('data-intensity'));
    expect(intensity('US')).toBe(1);
    expect(intensity('DE')).toBeCloseTo(1 / 3);
  });

  test.each([1, 1000])('uses the lightest shade for one alert when the maximum is %i', async (maxCount) => {
    render(
      <WorldMapCard
        data={[
          { label: 'United States', countryCode: 'US', count: maxCount },
          { label: 'Germany', countryCode: 'DE', count: 1 },
        ]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const map = await screen.findByTestId('choropleth');
    expect(map.querySelector('[data-feature-id="DE"]')).toHaveAttribute('data-intensity', '0');
  });

  test('renders projected markers at aggregated source locations when animation is enabled', async () => {
    const { rerender } = render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2 }]}
        attackLocations={[
          { latitude: 52.52, longitude: 13.405, count: 2, liveCount: 2, simulatedCount: 0 },
          { latitude: 40.71, longitude: -74.01, count: 0, liveCount: 0, simulatedCount: 0 },
          { latitude: 120, longitude: 10, count: 4, liveCount: 4, simulatedCount: 0 },
        ]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const overlay = await screen.findByTestId('world-map-attack-markers');
    expect(overlay).toHaveAttribute('aria-hidden', 'true');
    expect(overlay).toHaveClass('pointer-events-none');
    expect(overlay).toHaveAttribute('data-marker-count', '1');
    expect(overlay).toHaveAttribute('data-first-marker-location', '52.52:13.405');
    expect(within(overlay).getByTestId('world-map-attack-marker-dots')).toBeInstanceOf(HTMLCanvasElement);
    expect(within(overlay).getByTestId('world-map-attack-marker-pulses')).toBeInstanceOf(HTMLCanvasElement);
    expect(overlay.querySelector('animate, animateTransform')).toBeNull();

    const projectedCoordinates = [
      Number(overlay.getAttribute('data-first-marker-x')),
      Number(overlay.getAttribute('data-first-marker-y')),
    ];
    expect(projectedCoordinates).toHaveLength(2);
    expect(projectedCoordinates.every(Number.isFinite)).toBe(true);

    rerender(
      <WorldMapCard
        data={[{ label: 'United States', countryCode: 'US', count: 3 }]}
        attackLocations={[{ latitude: 37.7749, longitude: -122.4194, count: 3, liveCount: 3, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    await waitFor(() => expect(overlay).toHaveAttribute('data-first-marker-location', '37.7749:-122.4194'));
  });

  test('renders every marker through two canvases without SMIL animation nodes', async () => {
    const attackLocations = Array.from({ length: 100 }, (_, index) => ({
      latitude: 0,
      longitude: index - 50,
      count: 1,
      liveCount: 1,
      simulatedCount: 0,
    }));

    render(
      <WorldMapCard
        data={[]}
        attackLocations={attackLocations}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const overlay = await screen.findByTestId('world-map-attack-markers');

    expect(overlay).toHaveAttribute('data-marker-count', '100');
    expect(overlay).toHaveAttribute('data-max-concurrent-pulses', '25');
    expect(overlay.querySelectorAll('canvas')).toHaveLength(2);
    expect(overlay.querySelector('animate, animateTransform')).toBeNull();
  });

  test('keeps marker geometry sharp while tracking the zoomed map position', async () => {
    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 1 }]}
        attackLocations={[{ latitude: 52.52, longitude: 13.405, count: 1, liveCount: 1, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const overlay = await screen.findByTestId('world-map-attack-markers');
    const mapContent = screen.getByTestId('world-map-content');
    const dotsCanvas = screen.getByTestId('world-map-attack-marker-dots') as HTMLCanvasElement;
    const markerX = Number(overlay.getAttribute('data-first-marker-x'));
    const markerY = Number(overlay.getAttribute('data-first-marker-y'));
    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue({
      bottom: 387,
      height: 387,
      left: 0,
      right: 638,
      top: 0,
      width: 638,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(mapContent, 'getBoundingClientRect').mockReturnValue({
      bottom: 1575,
      height: 1800,
      left: -400,
      right: 2800,
      top: -225,
      width: 3200,
      x: -400,
      y: -225,
      toJSON: () => ({}),
    });
    const transformProps = transformWrapperPropsSpy.mock.calls.at(-1)?.[0] as {
      onTransform?: (ref: unknown, state: { scale: number; positionX: number; positionY: number }) => void;
    };
    canvasContext.arc.mockClear();

    transformProps.onTransform?.({}, { scale: 4, positionX: 0, positionY: 0 });

    await waitFor(() => {
      expect(canvasContext.arc).toHaveBeenCalledWith(
        -400 + markerX * 4,
        -225 + markerY * 4,
        3,
        0,
        Math.PI * 2,
      );
    });
    expect(dotsCanvas.width).toBe(638);
    expect(dotsCanvas.height).toBe(387);
    expect(mapContent).not.toContainElement(overlay);
    expect(overlay.querySelector('animate, animateTransform')).toBeNull();
  });

  test('keeps markers synchronized through consecutive zoom frames', async () => {
    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 1 }]}
        attackLocations={[{ latitude: 52.52, longitude: 13.405, count: 1, liveCount: 1, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const overlay = await screen.findByTestId('world-map-attack-markers');
    const mapContent = screen.getByTestId('world-map-content');
    const markerX = Number(overlay.getAttribute('data-first-marker-x'));
    const markerY = Number(overlay.getAttribute('data-first-marker-y'));
    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue({
      bottom: 450,
      height: 450,
      left: 0,
      right: 800,
      top: 0,
      width: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(mapContent, 'getBoundingClientRect')
      .mockReturnValueOnce({
        bottom: 675,
        height: 675,
        left: -200,
        right: 1000,
        top: -112.5,
        width: 1200,
        x: -200,
        y: -112.5,
        toJSON: () => ({}),
      })
      .mockReturnValueOnce({
        bottom: 900,
        height: 900,
        left: -400,
        right: 1200,
        top: -225,
        width: 1600,
        x: -400,
        y: -225,
        toJSON: () => ({}),
      });
    const transformProps = transformWrapperPropsSpy.mock.calls.at(-1)?.[0] as {
      onTransform?: (ref: unknown, state: { scale: number; positionX: number; positionY: number }) => void;
    };
    canvasContext.arc.mockClear();

    transformProps.onTransform?.({}, { scale: 1.5, positionX: 0, positionY: 0 });
    expect(canvasContext.arc).toHaveBeenLastCalledWith(
      -200 + markerX * 1.5,
      -112.5 + markerY * 1.5,
      3,
      0,
      Math.PI * 2,
    );

    transformProps.onTransform?.({}, { scale: 2, positionX: 0, positionY: 0 });
    expect(canvasContext.arc).toHaveBeenLastCalledWith(
      -400 + markerX * 2,
      -225 + markerY * 2,
      3,
      0,
      Math.PI * 2,
    );
  });

  test('adds location attack details to the country tooltip while hovering a marker', async () => {
    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 5, liveCount: 3, simulatedCount: 2 }]}
        attackLocations={[{
          latitude: 52.52,
          longitude: 13.405,
          count: 5,
          liveCount: 3,
          simulatedCount: 2,
          city: 'Berlin',
          region: 'Berlin',
          countryCode: 'DE',
        }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
        simulationsEnabled={true}
      />,
    );

    const overlay = await screen.findByTestId('world-map-attack-markers');
    const projectedCoordinates = [
      Number(overlay.getAttribute('data-first-marker-x')),
      Number(overlay.getAttribute('data-first-marker-y')),
    ];
    expect(projectedCoordinates).toHaveLength(2);

    vi.spyOn(overlay, 'getBoundingClientRect').mockReturnValue({
      bottom: 450,
      height: 450,
      left: 0,
      right: 800,
      top: 0,
      width: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const mapContainer = document.querySelector('.world-map-container') as HTMLElement;
    fireEvent.pointerMove(mapContainer, {
      clientX: projectedCoordinates[0],
      clientY: projectedCoordinates[1],
    });

    const details = await screen.findByTestId('world-map-attack-location');
    expect(details).toHaveClass('border-t');
    expect(screen.getByText(/Alerts: 3 \(5 at this location\)/)).toBeInTheDocument();
    expect(within(details).getByText('Approx. location')).toBeInTheDocument();
    expect(within(details).getByText('Berlin, Germany')).toBeInTheDocument();
    expect(within(details).queryByText('52.5200°, 13.4050°')).not.toBeInTheDocument();
    expect(screen.queryByText(/Location data/)).not.toBeInTheDocument();
    expect(screen.queryByText('Attack location')).not.toBeInTheDocument();

    fireEvent.pointerMove(mapContainer, {
      clientX: projectedCoordinates[0] + 50,
      clientY: projectedCoordinates[1] + 50,
    });
    await waitFor(() => expect(screen.queryByTestId('world-map-attack-location')).not.toBeInTheDocument());
    expect(screen.queryByText(/at location/)).not.toBeInTheDocument();
  });

  test('draws allowlist and instance layers, explains them on hover and toggles them in the legend', async () => {
    const mapLayers: DashboardMapLayersResponse = {
      instances: [{
        instanceId: 'home', name: 'Home', latitude: 52.52, longitude: 13.405, city: 'Berlin', countryCode: 'DE',
        localAlerts: 4, localDecisions: 2, localAllowlistEntries: 1,
      }],
      allowlists: [{
        latitude: 40.71, longitude: -74.01, count: 3, rangeCount: 1, flaggedCount: 1, local: false, city: 'New York', countryCode: 'US',
        entries: [{ value: '198.51.100.7', allowlist: 'partners', instanceId: 'home', alerts: 2, activeDecisions: 1 }],
      }],
      unlocatedAllowlistEntries: 0,
      ipGeolocation: { available: true, attributions: ['db-ip'] },
    };
    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 1 }]}
        mapLayers={mapLayers}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const overlay = await screen.findByTestId('world-map-layer-markers');
    expect(overlay).toHaveAttribute('data-allowlist-marker-count', '1');
    expect(overlay).toHaveAttribute('data-instance-marker-count', '1');
    expect(within(overlay).getByTestId('world-map-layer-marker-pulses')).toBeInstanceOf(HTMLCanvasElement);
    expect(screen.getByRole('link', { name: 'DB-IP' })).toHaveAttribute('href', 'https://db-ip.com');
    expect(screen.getByRole('link', { name: 'GeoNames' })).toHaveAttribute('href', 'https://www.geonames.org');
    expect(screen.getByRole('link', { name: 'CC BY 4.0' })).toHaveAttribute('href', 'https://creativecommons.org/licenses/by/4.0/');

    vi.spyOn(screen.getByTestId('world-map-content'), 'getBoundingClientRect').mockReturnValue({
      bottom: 450, height: 450, left: 0, right: 800, top: 0, width: 800, x: 0, y: 0, toJSON: () => ({}),
    });
    const projection = geoNaturalEarth1().scale(120).translate([400, 225]);
    const mapContainer = document.querySelector('.world-map-container') as HTMLElement;

    const [instanceX, instanceY] = projection([13.405, 52.52])!;
    fireEvent.pointerMove(mapContainer, { clientX: instanceX, clientY: instanceY });
    const instance = await screen.findByTestId('world-map-instance-marker');
    expect(within(instance).getByText('Home')).toBeInTheDocument();
    expect(within(instance).getByText('Alerts: 4')).toBeInTheDocument();
    expect(within(instance).getByText('Active decisions: 2')).toBeInTheDocument();
    expect(within(instance).getByText('Allowlist entries: 1')).toBeInTheDocument();

    const [allowlistX, allowlistY] = projection([-74.01, 40.71])!;
    fireEvent.pointerMove(mapContainer, { clientX: allowlistX, clientY: allowlistY });
    const allowlist = await screen.findByTestId('world-map-allowlist-marker');
    expect(within(allowlist).getByText(/Allowlisted: 3/)).toHaveTextContent('Allowlisted: 3 (1 ranges)');
    expect(within(allowlist).getByText('1 still with alerts or active decisions')).toBeInTheDocument();
    expect(within(allowlist).getByText('198.51.100.7')).toBeInTheDocument();
    expect(within(allowlist).getByText(/2 alerts, 1 active decisions/)).toBeInTheDocument();
    expect(screen.queryByTestId('world-map-instance-marker')).not.toBeInTheDocument();

    const allowlistToggle = screen.getByRole('button', { name: 'Allowlisted' });
    expect(allowlistToggle).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(allowlistToggle);
    expect(allowlistToggle).toHaveAttribute('aria-pressed', 'false');
    expect(window.localStorage.getItem('crowdsec-web-ui:dashboard:map-allowlist-layer-enabled')).toBe('false');
    await waitFor(() => expect(screen.getByTestId('world-map-layer-markers')).toHaveAttribute('data-allowlist-marker-count', '0'));

    fireEvent.click(screen.getByRole('button', { name: 'Instances' }));
    await waitFor(() => expect(screen.queryByTestId('world-map-layer-markers')).not.toBeInTheDocument());
  });

  test('credits IP2Location LITE under CC BY-SA 4.0 when those databases are in use', async () => {
    render(
      <WorldMapCard
        data={[]}
        mapLayers={{ instances: [], allowlists: [], unlocatedAllowlistEntries: 0, ipGeolocation: { available: true, attributions: ['ip2location'] } }}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('choropleth')).toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'IP2Location LITE' })).toHaveAttribute('href', 'https://www.ip2location.com');
    expect(screen.getByRole('link', { name: 'CC BY-SA 4.0' })).toHaveAttribute('href', 'https://creativecommons.org/licenses/by-sa/4.0/');
    expect(screen.queryByRole('link', { name: 'DB-IP' })).not.toBeInTheDocument();
  });

  test('credits every provider in use next to its own license', async () => {
    render(
      <WorldMapCard
        data={[]}
        mapLayers={{ instances: [], allowlists: [], unlocatedAllowlistEntries: 0, ipGeolocation: { available: true, attributions: ['db-ip', 'ip2location'] } }}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('choropleth')).toBeInTheDocument());
    expect(screen.getByRole('link', { name: 'GeoNames' }).parentElement)
      .toHaveTextContent('GeoNames · DB-IP · CC BY 4.0 | IP2Location LITE · CC BY-SA 4.0');
  });

  test('shows only the attack marker toggle and GeoNames credit without map layers', async () => {
    render(
      <WorldMapCard
        data={[]}
        mapLayers={{ instances: [], allowlists: [], unlocatedAllowlistEntries: 0, ipGeolocation: { available: false } }}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('choropleth')).toBeInTheDocument());
    const legend = screen.getByRole('group', { name: 'Map layers' });
    expect(within(legend).getAllByRole('button').map((button) => button.textContent)).toEqual(['Attack markers']);
    expect(screen.queryByRole('link', { name: 'DB-IP' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'GeoNames' })).toBeInTheDocument();
  });

  test('does not render the marker overlay when animation is disabled', async () => {
    window.localStorage.setItem('crowdsec-web-ui:dashboard:map-animation-enabled', 'false');

    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2 }]}
        attackLocations={[{ latitude: 52.52, longitude: 13.405, count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('choropleth')).toBeInTheDocument());
    expect(screen.queryByTestId('world-map-attack-markers')).not.toBeInTheDocument();
  });

  test('pauses pulse markers while the document is hidden and resumes them when visible', async () => {
    const visibilityState = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');

    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2 }]}
        attackLocations={[{ latitude: 52.52, longitude: 13.405, count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const overlay = await screen.findByTestId('world-map-attack-markers');
    expect(overlay).toHaveClass('world-map-attack-markers-paused');

    visibilityState.mockReturnValue('visible');
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => expect(overlay).not.toHaveClass('world-map-attack-markers-paused'));
  });

  test('stops drawing map pulses during sync and resumes on the same map', async () => {
    const props = {
      data: [{ label: 'Germany', countryCode: 'DE', count: 2 }],
      attackLocations: [{ latitude: 52.52, longitude: 13.405, count: 2, liveCount: 2, simulatedCount: 0 }],
      onCountrySelect: vi.fn(),
      selectedCountry: null,
    };
    const { rerender, unmount } = render(<WorldMapCard {...props} pauseAnimation />);
    const canvas = await screen.findByTestId('world-map-attack-marker-pulses');
    vi.useFakeTimers();
    try {
      rerender(<WorldMapCard {...props} />);
      canvasContext.clearRect.mockClear();
      vi.advanceTimersByTime(150);
      expect(canvasContext.clearRect).toHaveBeenCalled();

      rerender(<WorldMapCard {...props} pauseAnimation />);
      canvasContext.clearRect.mockClear();
      vi.advanceTimersByTime(1000);
      expect(canvasContext.clearRect).not.toHaveBeenCalled();

      rerender(<WorldMapCard {...props} />);
      canvasContext.clearRect.mockClear();
      vi.advanceTimersByTime(150);
      expect(canvasContext.clearRect).toHaveBeenCalled();
      expect(screen.getByTestId('world-map-attack-marker-pulses')).toBe(canvas);
      expect(choroplethUnmountSpy).not.toHaveBeenCalled();
    } finally {
      unmount();
      vi.useRealTimers();
    }
  });

  test('enables attack markers by default and persists the browser toggle', async () => {
    const { unmount } = render(
      <WorldMapCard data={[]} onCountrySelect={vi.fn()} selectedCountry={null} />,
    );

    const toggle = await screen.findByRole('button', { name: 'Attack markers' });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(window.localStorage.getItem('crowdsec-web-ui:dashboard:map-animation-enabled')).toBe('true'));

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await waitFor(() => expect(window.localStorage.getItem('crowdsec-web-ui:dashboard:map-animation-enabled')).toBe('false'));

    unmount();
    render(<WorldMapCard data={[]} onCountrySelect={vi.fn()} selectedCountry={null} />);
    expect(await screen.findByRole('button', { name: 'Attack markers' })).toHaveAttribute('aria-pressed', 'false');
  });

  test('defaults attack markers off for reduced motion but honors an explicit opt-in', async () => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({
      matches: true,
      media: '(prefers-reduced-motion: reduce)',
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const { unmount } = render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2 }]}
        attackLocations={[{ latitude: 52.52, longitude: 13.405, count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const toggle = await screen.findByRole('button', { name: 'Attack markers' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.queryByTestId('world-map-attack-markers')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    const overlay = await screen.findByTestId('world-map-attack-markers');
    expect(overlay.querySelectorAll('canvas')).toHaveLength(2);
    expect(overlay.querySelector('animate, animateTransform')).toBeNull();
    await waitFor(() => expect(window.localStorage.getItem('crowdsec-web-ui:dashboard:map-animation-enabled')).toBe('true'));

    unmount();
    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2 }]}
        attackLocations={[{ latitude: 52.52, longitude: 13.405, count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );
    expect(await screen.findByTestId('world-map-attack-markers')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Attack markers' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('does not remount the choropleth when selectedCountry changes', async () => {
    const { rerender } = render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('choropleth')).toBeInTheDocument());
    await waitFor(() => expect(choroplethMountSpy).toHaveBeenCalledTimes(1));
    expect(choroplethUnmountSpy).not.toHaveBeenCalled();

    rerender(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry="DE"
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('choropleth')).toBeInTheDocument());
    await waitFor(() => expect(choroplethMountSpy).toHaveBeenCalledTimes(1));
    expect(choroplethUnmountSpy).not.toHaveBeenCalled();
  });

  test('uses deterministic wheel zoom settings for the map wrapper', async () => {
    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(transformWrapperPropsSpy).toHaveBeenCalled());

    expect(transformWrapperPropsSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        smooth: false,
        wheel: expect.objectContaining({ step: 0.15 }),
      }),
    );
  });

  test('outlines the selected country even when map data is empty', async () => {
    render(
      <WorldMapCard
        data={[]}
        onCountrySelect={vi.fn()}
        selectedCountry="DE"
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('choropleth')).toBeInTheDocument());

    const selectedPath = document.querySelector('path[data-feature-id="DE"]') as SVGPathElement | null;
    const otherPath = document.querySelector('path[data-feature-id="US"]') as SVGPathElement | null;
    expect(selectedPath).not.toBeNull();
    expect(otherPath).not.toBeNull();

    await waitFor(() => expect(selectedPath?.getAttribute('data-status')).toBe('active'));
    expect(selectedPath?.style.stroke).toBe('var(--color-primary-400)');
    expect(selectedPath?.style.strokeWidth).toBe('1.5');
    expect(otherPath?.getAttribute('data-status')).toBe('dimmed');
    expect(otherPath?.style.opacity).toBe('0.3');
  });

  test('localizes country names in the tooltip', async () => {
    const i18nValue: I18nContextValue = {
      language: 'zh',
      preference: 'zh',
      browserLanguage: 'en',
      setLanguagePreference: () => undefined,
      t: (key) => ({
        'components.worldMap.alerts': '告警',
        'components.worldMap.simulationAlerts': '模拟告警',
        'components.worldMap.title': '世界地图',
        'components.worldMap.zoomIn': '放大',
        'components.worldMap.zoomOut': '缩小',
        'components.worldMap.resetView': '重置视图',
        'common.loadingMap': '正在加载地图...',
      }[key] ?? key),
    };

    render(
      <I18nContext.Provider value={i18nValue}>
        <WorldMapCard
          data={[{ label: 'Germany', countryCode: 'DE', count: 2, liveCount: 2, simulatedCount: 0 }]}
          onCountrySelect={vi.fn()}
          selectedCountry={null}
          simulationsEnabled={true}
        />
      </I18nContext.Provider>,
    );

    await waitFor(() => expect(screen.getByText('德国')).toBeInTheDocument());
    expect(screen.queryByText('Germany')).not.toBeInTheDocument();
  });

  test('shows the country flag in the tooltip', async () => {
    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('world-map-tooltip')).toBeInTheDocument());
    expect(screen.getByRole('img', { name: 'DE' })).toHaveClass('fi', 'fi-de');
  });

  test('shows active decisions in the tooltip', async () => {
    render(
      <WorldMapCard
        data={[{
          label: 'Germany',
          countryCode: 'DE',
          count: 2,
          liveCount: 2,
          simulatedCount: 0,
          liveDecisionCount: 3,
          simulatedDecisionCount: 0,
          activeLiveDecisionCount: 2,
          activeSimulatedDecisionCount: 0,
        }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByText(/Decisions: 3 \(2 active\)/)).toBeInTheDocument());
  });

  test('renders the tooltip outside the zoom transform at a fixed screen size', async () => {
    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByTestId('world-map-tooltip')).toBeInTheDocument());

    const mapContainer = document.querySelector('.world-map-container') as HTMLElement | null;
    expect(mapContainer).not.toBeNull();

    fireEvent.pointerMove(mapContainer as HTMLElement, { clientX: 40, clientY: 50 });

    const tooltip = screen.getByTestId('world-map-tooltip');
    expect(tooltip.parentElement).toBe(document.body);
    expect(tooltip).toHaveClass('fixed');
    expect(tooltip).toHaveStyle({ left: '55px', top: '65px' });
  });

  test('hides the tooltip on mobile viewports', async () => {
    render(
      <WorldMapCard
        data={[{ label: 'Germany', countryCode: 'DE', count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
      />,
    );

    const tooltip = await screen.findByTestId('world-map-tooltip');
    expect(tooltip).toHaveClass('max-[799px]:hidden');
  });

  test('hides counts for a country dimmed by an active country filter', async () => {
    render(
      <WorldMapCard
        data={[{ label: 'United States', countryCode: 'US', count: 2, liveCount: 2, simulatedCount: 0 }]}
        onCountrySelect={vi.fn()}
        selectedCountry="US"
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByText('Germany')).toBeInTheDocument());
    expect(screen.queryByText(/Alerts:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Decisions:/)).not.toBeInTheDocument();
  });

  test('hides counts for a grey country without stats', async () => {
    render(
      <WorldMapCard
        data={[]}
        onCountrySelect={vi.fn()}
        selectedCountry={null}
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByText('Germany')).toBeInTheDocument());
    expect(screen.queryByText(/Alerts:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Decisions:/)).not.toBeInTheDocument();
  });

  test('uses the geographic feature id for a country without stats', async () => {
    render(
      <WorldMapCard
        data={[]}
        onCountrySelect={vi.fn()}
        selectedCountry="DE"
        simulationsEnabled={true}
      />,
    );

    await waitFor(() => expect(screen.getByText('Germany')).toBeInTheDocument());
    expect(screen.getByText(/Alerts: 0/)).toBeInTheDocument();
    expect(screen.getByText(/Decisions: 0 \(0 active\)/)).toBeInTheDocument();
  });
});
