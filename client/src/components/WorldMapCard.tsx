import { useState, useEffect, useMemo, useRef, useLayoutEffect, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { Choropleth, type ChoroplethBoundFeature } from '@nivo/geo';
import { geoNaturalEarth1 } from 'd3-geo';
import {
    TransformWrapper,
    TransformComponent,
    type ReactZoomPanPinchContentRef,
    type ReactZoomPanPinchRef,
} from 'react-zoom-pan-pinch';
import { Card, CardContent, CardHeader, CardTitle } from './ui/Card';
import { ZoomIn, ZoomOut, RotateCcw, ShieldAlert, Gavel, MapPin, ShieldCheck, Server, TriangleAlert } from 'lucide-react';
import { assetUrl } from '../lib/basePath';
import type {
    DashboardAllowlistLocationDatum,
    DashboardAttackLocationDatum,
    DashboardInstanceLocationDatum,
    DashboardMapLayersResponse,
    WorldMapDatum,
} from '../types';
import { DASHBOARD_COLORS } from '../lib/dashboardColors';
import { useI18n } from '../lib/i18n';
import { getCountryName } from '../lib/utils';
import { CountryFlag } from './CountryFlag';

// Using local Natural Earth data which has proper ISO properties
const geoUrl = assetUrl("/world-50m.json");
const MAP_ANIMATION_STORAGE_KEY = 'crowdsec-web-ui:dashboard:map-animation-enabled';
const MAP_ALLOWLIST_LAYER_STORAGE_KEY = 'crowdsec-web-ui:dashboard:map-allowlist-layer-enabled';
const MAP_INSTANCE_LAYER_STORAGE_KEY = 'crowdsec-web-ui:dashboard:map-instance-layer-enabled';
// Attack, allowlist and instance dots share one size.
const MAP_MARKER_RADIUS = 3;
// Lowest to highest alert intensity.
const COUNTRY_ALERT_COLORS = ['#ffa59c', '#ff8a81', '#ff6b63', '#f94a4b', '#e32934', '#bd1026'];
const ATTACK_MARKER_COLOR = '#e00018';
const ALLOWLIST_MARKER_COLOR = '#16a34a';
const ALLOWLIST_FLAGGED_RING_COLOR = ATTACK_MARKER_COLOR;
const INSTANCE_MARKER_COLOR = '#215dd6';
const ATTACK_MARKER_PULSE_COLOR = '#b50920';
const ALLOWLIST_MARKER_PULSE_COLOR = '#14532d';
const INSTANCE_MARKER_PULSE_COLOR = '#1e3a8a';
const MAX_CONCURRENT_MARKER_PULSES = 25;
const MARKER_PULSE_MIN_INTERVAL_MS = 60;
const MARKER_PULSE_MAX_INTERVAL_MS = 120;
const MARKER_PULSE_DURATION_MS = 2_200;
const MARKER_PULSE_VISIBLE_DURATION_MS = MARKER_PULSE_DURATION_MS * 0.7;
const MARKER_PULSE_FRAME_INTERVAL_MS = 1_000 / 30;
const MAX_STATIC_CANVAS_PIXEL_RATIO = 2;
const MAX_ANIMATED_CANVAS_PIXEL_RATIO = 1;
const MAP_WIDTH = 800;
const MAP_HEIGHT = 450;
const MAP_PROJECTION_SCALE = 120;

function getInitialAttackMarkerAnimationEnabled(): boolean {
    const storedPreference = window.localStorage.getItem(MAP_ANIMATION_STORAGE_KEY);
    if (storedPreference !== null) {
        return storedPreference !== 'false';
    }

    return !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
}

function getInitialLayerEnabled(storageKey: string): boolean {
    return window.localStorage.getItem(storageKey) !== 'false';
}

interface GeoFeatureProperties {
    NAME?: string;
    ISO_A2?: string;
    iso_a2?: string;
    ISO_A2_EH?: string;
    WB_A2?: string;
    [key: string]: unknown;
}

interface GeoFeature {
    id: string;
    label?: string;
    properties: GeoFeatureProperties;
    [key: string]: unknown;
}

interface GeoJsonResponse {
    features?: Array<{
        id?: string;
        properties?: GeoFeatureProperties;
        [key: string]: unknown;
    }>;
}

interface TooltipPosition {
    x: number;
    y: number;
}

interface AttackMarker {
    latitude: number;
    longitude: number;
    count: number;
    city?: string;
    region?: string;
    countryCode?: string;
    x: number;
    y: number;
}

type LayerMarker =
    | { kind: 'allowlist'; data: DashboardAllowlistLocationDatum; x: number; y: number }
    | { kind: 'instance'; data: DashboardInstanceLocationDatum; x: number; y: number };

interface PulseMarker {
    x: number;
    y: number;
    color: string;
}

interface MarkerPulse extends PulseMarker {
    startedAt: number;
}

interface AttackMarkerViewport {
    offsetX: number;
    offsetY: number;
    scaleX: number;
    scaleY: number;
    width: number;
    height: number;
}

function getAttackMarkerViewport(
    mapElement: HTMLDivElement | null,
    overlayElement: HTMLDivElement | null,
    mapWidth: number,
    mapHeight: number,
): AttackMarkerViewport {
    const mapBounds = mapElement?.getBoundingClientRect();
    const overlayBounds = overlayElement?.getBoundingClientRect();
    if (
        !mapBounds
        || !overlayBounds
        || mapBounds.width <= 0
        || mapBounds.height <= 0
        || mapWidth <= 0
        || mapHeight <= 0
    ) {
        return {
            offsetX: 0,
            offsetY: 0,
            scaleX: 1,
            scaleY: 1,
            width: mapWidth,
            height: mapHeight,
        };
    }

    return {
        offsetX: mapBounds.left - overlayBounds.left,
        offsetY: mapBounds.top - overlayBounds.top,
        scaleX: mapBounds.width / mapWidth,
        scaleY: mapBounds.height / mapHeight,
        width: overlayBounds.width,
        height: overlayBounds.height,
    };
}

function prepareAttackMarkerCanvas(
    canvas: HTMLCanvasElement | null,
    mapWidth: number,
    mapHeight: number,
    maxPixelRatio: number,
): CanvasRenderingContext2D | null {
    if (!canvas) return null;

    const pixelRatio = Math.min(window.devicePixelRatio || 1, maxPixelRatio);
    const pixelWidth = Math.max(1, Math.round(mapWidth * pixelRatio));
    const pixelHeight = Math.max(1, Math.round(mapHeight * pixelRatio));
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
    }

    const context = canvas.getContext('2d');
    if (!context) return null;

    context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);
    context.clearRect(0, 0, mapWidth, mapHeight);
    return context;
}

function MapLayerToggle({ label, color, enabled, onToggle }: {
    label: string;
    color: string;
    enabled: boolean;
    onToggle: () => void;
}) {
    return (
        <button
            type="button"
            aria-pressed={enabled}
            onClick={onToggle}
            className={`flex items-center gap-1.5 rounded-md border border-gray-200 px-2 py-1.5 text-xs font-medium hover:bg-gray-50 dark:border-gray-600 dark:hover:bg-gray-700 ${enabled ? 'text-gray-700 dark:text-gray-200' : 'text-gray-400 line-through dark:text-gray-500'}`}
        >
            <span className="h-2.5 w-2.5 rounded-full" style={{ backgroundColor: color }} />
            {label}
        </button>
    );
}

function drawAttackMarkerDots(
    canvas: HTMLCanvasElement | null,
    markers: AttackMarker[],
    viewportTransform: AttackMarkerViewport,
    mapWidth: number,
    mapHeight: number,
): void {
    const context = prepareAttackMarkerCanvas(
        canvas,
        mapWidth,
        mapHeight,
        MAX_STATIC_CANVAS_PIXEL_RATIO,
    );
    if (!context) return;

    context.fillStyle = ATTACK_MARKER_COLOR;
    context.strokeStyle = '#ffffff';
    context.lineWidth = 0.75;

    for (const marker of markers) {
        context.beginPath();
        context.arc(
            viewportTransform.offsetX + marker.x * viewportTransform.scaleX,
            viewportTransform.offsetY + marker.y * viewportTransform.scaleY,
            MAP_MARKER_RADIUS,
            0,
            Math.PI * 2,
        );
        context.fill();
        context.stroke();
    }
}

function drawLayerMarkers(
    canvas: HTMLCanvasElement | null,
    markers: LayerMarker[],
    viewportTransform: AttackMarkerViewport,
    mapWidth: number,
    mapHeight: number,
): void {
    const context = prepareAttackMarkerCanvas(
        canvas,
        mapWidth,
        mapHeight,
        MAX_STATIC_CANVAS_PIXEL_RATIO,
    );
    if (!context) return;

    const point = (marker: LayerMarker) => [
        viewportTransform.offsetX + marker.x * viewportTransform.scaleX,
        viewportTransform.offsetY + marker.y * viewportTransform.scaleY,
    ] as const;

    // Allowlist entries first, so instances stay on top of the local entries placed on them.
    for (const marker of markers) {
        if (marker.kind !== 'allowlist') continue;
        const [x, y] = point(marker);
        if (marker.data.flaggedCount > 0) {
            // Allowlisted addresses that still raise alerts or decisions get a red ring.
            context.beginPath();
            context.arc(x, y, 5, 0, Math.PI * 2);
            context.strokeStyle = ALLOWLIST_FLAGGED_RING_COLOR;
            context.lineWidth = 1.5;
            context.stroke();
        }
        context.beginPath();
        context.arc(x, y, MAP_MARKER_RADIUS, 0, Math.PI * 2);
        context.fillStyle = ALLOWLIST_MARKER_COLOR;
        context.fill();
        context.strokeStyle = '#ffffff';
        context.lineWidth = 0.75;
        context.stroke();
    }

    for (const marker of markers) {
        if (marker.kind !== 'instance') continue;
        const [x, y] = point(marker);
        context.beginPath();
        context.arc(x, y, MAP_MARKER_RADIUS, 0, Math.PI * 2);
        context.fillStyle = INSTANCE_MARKER_COLOR;
        context.fill();
        context.strokeStyle = '#ffffff';
        context.lineWidth = 0.75;
        context.stroke();
    }
}

function formatLocation(
    parts: Array<string | null | undefined>,
    language: string,
): string {
    return parts.reduce<string[]>((result, part) => {
        if (part && !result.some((current) => current.toLocaleLowerCase(language) === part.toLocaleLowerCase(language))) {
            result.push(part);
        }
        return result;
    }, []).join(', ');
}

function drawMarkerPulses(
    canvas: HTMLCanvasElement | null,
    pulses: MarkerPulse[],
    now: number,
    viewportTransform: AttackMarkerViewport,
    mapWidth: number,
    mapHeight: number,
): void {
    const context = prepareAttackMarkerCanvas(
        canvas,
        mapWidth,
        mapHeight,
        MAX_ANIMATED_CANVAS_PIXEL_RATIO,
    );
    if (!context) return;

    for (const pulse of pulses) {
        const elapsed = now - pulse.startedAt;
        if (elapsed < 0 || elapsed >= MARKER_PULSE_VISIBLE_DURATION_MS) continue;

        const progress = elapsed / MARKER_PULSE_VISIBLE_DURATION_MS;
        const easedProgress = 1 - Math.pow(1 - progress, 3);
        const radius = 3 * (1 + 1.5 * easedProgress);
        const x = viewportTransform.offsetX + pulse.x * viewportTransform.scaleX;
        const y = viewportTransform.offsetY + pulse.y * viewportTransform.scaleY;
        context.globalAlpha = 0.65 * (1 - easedProgress);

        context.beginPath();
        context.arc(x, y, radius, 0, Math.PI * 2);
        context.strokeStyle = pulse.color;
        context.lineWidth = 2.5;
        context.stroke();

        context.beginPath();
        context.arc(x, y, radius, 0, Math.PI * 2);
        context.strokeStyle = '#ffffff';
        context.lineWidth = 1;
        context.stroke();
    }
    context.globalAlpha = 1;
}

// Pulses a random rotation of the markers on the canvas until the returned cleanup runs.
function startMarkerPulses(
    pulseCanvas: HTMLCanvasElement,
    markers: PulseMarker[],
    getViewport: () => AttackMarkerViewport,
): () => void {
    const markerOrder = markers.map((_, index) => index);
    const shuffleMarkerOrder = () => {
        for (let index = markerOrder.length - 1; index > 0; index -= 1) {
            const swapIndex = Math.floor(Math.random() * (index + 1));
            [markerOrder[index], markerOrder[swapIndex]] = [markerOrder[swapIndex], markerOrder[index]];
        }
    };
    const nextRandomDelay = () => (
        MARKER_PULSE_MIN_INTERVAL_MS
        + Math.random() * (MARKER_PULSE_MAX_INTERVAL_MS - MARKER_PULSE_MIN_INTERVAL_MS)
    );

    shuffleMarkerOrder();
    const pulses: MarkerPulse[] = Array.from({
        length: Math.min(MAX_CONCURRENT_MARKER_PULSES, markers.length),
    }, () => ({ x: 0, y: 0, color: '', startedAt: Number.NEGATIVE_INFINITY }));
    let nextMarkerOrderIndex = 0;
    let nextPulseIndex = 0;
    let timeoutId: number | undefined;
    let animationTimerId: number | undefined;

    const pulseNextMarker = () => {
        const now = performance.now();
        const pulse = pulses[nextPulseIndex];
        const pulseWait = pulse.startedAt + MARKER_PULSE_DURATION_MS - now;
        if (pulseWait > 0) {
            timeoutId = window.setTimeout(pulseNextMarker, pulseWait);
            return;
        }

        const markerIndex = markerOrder[nextMarkerOrderIndex];
        const marker = markers[markerIndex];
        pulse.x = marker.x;
        pulse.y = marker.y;
        pulse.color = marker.color;
        pulse.startedAt = now;
        nextPulseIndex = (nextPulseIndex + 1) % pulses.length;
        nextMarkerOrderIndex += 1;

        if (nextMarkerOrderIndex >= markerOrder.length) {
            nextMarkerOrderIndex = 0;
            shuffleMarkerOrder();
        }

        timeoutId = window.setTimeout(pulseNextMarker, nextRandomDelay());
    };

    const drawFrame = () => {
        const viewport = getViewport();
        drawMarkerPulses(
            pulseCanvas,
            pulses,
            performance.now(),
            viewport,
            viewport.width,
            viewport.height,
        );
        animationTimerId = window.setTimeout(drawFrame, MARKER_PULSE_FRAME_INTERVAL_MS);
    };

    pulseNextMarker();
    drawFrame();

    return () => {
        if (timeoutId !== undefined) {
            window.clearTimeout(timeoutId);
        }
        if (animationTimerId !== undefined) {
            window.clearTimeout(animationTimerId);
        }
        // Resetting the backing store clears the transient pulse layer
        // without acquiring another rendering context during teardown.
        pulseCanvas.width = Math.max(
            1,
            Math.round(
                getViewport().width
                * Math.min(window.devicePixelRatio || 1, MAX_ANIMATED_CANVAS_PIXEL_RATIO),
            ),
        );
    };
}

interface WorldMapCardProps {
    data: WorldMapDatum[];
    attackLocations?: DashboardAttackLocationDatum[];
    /** Allowlist entries and instance locations, independent of the dashboard filters. */
    mapLayers?: DashboardMapLayersResponse | null;
    pauseAnimation?: boolean;
    onCountrySelect: (countryCode: string) => void;
    selectedCountry: string | null;
    simulationsEnabled?: boolean;
    selectionDisabledReason?: string;
}

let geoFeaturesPromise: Promise<GeoFeature[]> | null = null;

function loadGeoFeatures(): Promise<GeoFeature[]> {
    if (geoFeaturesPromise) {
        return geoFeaturesPromise;
    }

    geoFeaturesPromise = fetch(geoUrl)
        .then((response) => {
            if (!response.ok) {
                throw new Error(`Failed to load map data: ${response.status}`);
            }
            return response.json() as Promise<GeoJsonResponse>;
        })
        .then((payload) => {
            const seenCodes = new Set<string>();
            return (payload.features || [])
                .filter((feature) => feature.properties?.ISO_A2 !== 'AQ' && feature.properties?.NAME !== 'Antarctica')
                .map(feature => {
                    const properties = feature.properties || {};
                    const candidates = [
                        properties.ISO_A2,
                        properties.iso_a2,
                        properties.ISO_A2_EH,
                        properties.WB_A2
                    ];

                    let validCode: string | null = null;
                    for (const code of candidates) {
                        if (code && code !== '-99' && /^[A-Z]{2}$/i.test(String(code))) {
                            validCode = String(code).toUpperCase();
                            break;
                        }
                    }

                    return {
                        ...feature,
                        id: validCode || feature.id || properties.NAME
                    };
                })
                .filter((feature): feature is GeoFeature => typeof feature.id === 'string' && feature.id.length > 0)
                .filter((feature) => {
                    if (seenCodes.has(feature.id)) {
                        return false;
                    }
                    seenCodes.add(feature.id);
                    return true;
                });
        })
        .catch((error) => {
            geoFeaturesPromise = null;
            throw error;
        });

    return geoFeaturesPromise;
}

/**
 * Alert counts are heavily skewed towards a few countries, so a linear scale would put
 * nearly every other country into the lowest color step. A log scale spreads them out.
 */
function getAlertIntensity(count: number, maxCount: number): number {
    if (count <= 0 || maxCount <= 0) return 0;
    return Math.log1p(count) / Math.log1p(maxCount);
}

function getFeatureCountryCode(feature: ChoroplethBoundFeature): string {
    const dataId = feature.data && typeof feature.data.id === 'string' ? feature.data.id : '';
    const featureId = 'id' in feature && typeof feature.id === 'string' ? feature.id : '';
    return (dataId || featureId).toUpperCase();
}

/**
 * World Map Component for Dashboard
 * Shows all countries with alerts colored in red gradient based on intensity
 */
export function WorldMapCard({
    data,
    attackLocations = [],
    mapLayers = null,
    pauseAnimation = false,
    onCountrySelect,
    selectedCountry,
    simulationsEnabled = false,
    selectionDisabledReason,
}: WorldMapCardProps) {
    const { language, t } = useI18n();
    const geoAttribution = mapLayers?.ipGeolocation.attribution;
    const usesDbIp = geoAttribution === 'db-ip' || geoAttribution === 'db-ip+ip2location';
    const usesIp2Location = geoAttribution === 'ip2location' || geoAttribution === 'db-ip+ip2location';
    const [geoFeatures, setGeoFeatures] = useState<GeoFeature[]>([]);
    const [isLoadingStats, setIsLoadingStats] = useState(true);
    const containerRef = useRef<HTMLDivElement | null>(null);
    const [initialScale, setInitialScale] = useState(1);
    const [tooltipEnabled, setTooltipEnabled] = useState(true);
    const [animationEnabled, setAnimationEnabled] = useState(getInitialAttackMarkerAnimationEnabled);
    const previousSelectedCountryRef = useRef<string | null>(selectedCountry);
    const touchTooltipTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const tooltipRef = useRef<HTMLDivElement | null>(null);
    const mapContentRef = useRef<HTMLDivElement | null>(null);
    const attackMarkerOverlayRef = useRef<HTMLDivElement | null>(null);
    const attackMarkerDotsCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const attackMarkerPulsesCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const attackMarkerViewportRef = useRef<AttackMarkerViewport>({
        offsetX: 0,
        offsetY: 0,
        scaleX: 1,
        scaleY: 1,
        width: 1,
        height: 1,
    });
    const tooltipPositionRef = useRef<TooltipPosition>({ x: 0, y: 0 });
    const [documentVisible, setDocumentVisible] = useState(() => document.visibilityState !== 'hidden');
    const pulsesPaused = pauseAnimation || !documentVisible;
    const [hoveredAttackMarker, setHoveredAttackMarker] = useState<AttackMarker | null>(null);
    const [hoveredLayerMarker, setHoveredLayerMarker] = useState<LayerMarker | null>(null);
    const [allowlistLayerEnabled, setAllowlistLayerEnabled] = useState(() => getInitialLayerEnabled(MAP_ALLOWLIST_LAYER_STORAGE_KEY));
    const [instanceLayerEnabled, setInstanceLayerEnabled] = useState(() => getInitialLayerEnabled(MAP_INSTANCE_LAYER_STORAGE_KEY));
    const layerOverlayRef = useRef<HTMLDivElement | null>(null);
    const layerCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const layerPulsesCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const layerViewportRef = useRef<AttackMarkerViewport>({
        offsetX: 0,
        offsetY: 0,
        scaleX: 1,
        scaleY: 1,
        width: 1,
        height: 1,
    });

    useEffect(() => {
        window.localStorage.setItem(MAP_ALLOWLIST_LAYER_STORAGE_KEY, String(allowlistLayerEnabled));
    }, [allowlistLayerEnabled]);

    useEffect(() => {
        window.localStorage.setItem(MAP_INSTANCE_LAYER_STORAGE_KEY, String(instanceLayerEnabled));
    }, [instanceLayerEnabled]);

    useEffect(() => {
        window.localStorage.setItem(MAP_ANIMATION_STORAGE_KEY, String(animationEnabled));
    }, [animationEnabled]);

    useEffect(() => {
        if (!animationEnabled) return;

        const handleVisibilityChange = () => {
            setDocumentVisible(document.visibilityState !== 'hidden');
        };

        document.addEventListener('visibilitychange', handleVisibilityChange);
        return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
    }, [animationEnabled]);

    const hideTooltip = useCallback(() => {
        setTooltipEnabled((current) => current ? false : current);
        setHoveredAttackMarker(null);
        setHoveredLayerMarker(null);
    }, []);

    const showTooltipSoon = useCallback(() => {
        if (touchTooltipTimerRef.current) {
            clearTimeout(touchTooltipTimerRef.current);
        }

        touchTooltipTimerRef.current = setTimeout(() => {
            setTooltipEnabled(true);
            touchTooltipTimerRef.current = null;
        }, 100);
    }, []);

    const updateTooltipPosition = useCallback((clientX: number, clientY: number) => {
        const nextPosition = { x: clientX + 15, y: clientY + 15 };
        tooltipPositionRef.current = nextPosition;

        if (tooltipRef.current) {
            tooltipRef.current.style.left = `${nextPosition.x}px`;
            tooltipRef.current.style.top = `${nextPosition.y}px`;
        }
    }, []);

    // Handle interaction events to hide tooltip - use WINDOW level to guarantee capture
    useEffect(() => {
        // Catch ALL touchmove events at window level (captures map panning, page scrolling, everything)
        const handleTouchMove = () => {
            hideTooltip();
        };

        // Catch page scroll events
        const handleScroll = () => {
            hideTooltip();
        };

        // Handle touchend to re-enable tooltip for NEXT tap (not auto-show)
        const handleTouchEnd = () => {
            showTooltipSoon();
        };

        // Use capture:true AND attach to window to guarantee we see these events
        window.addEventListener('touchmove', handleTouchMove, { passive: true, capture: true });
        window.addEventListener('scroll', handleScroll, { passive: true, capture: true });
        window.addEventListener('touchend', handleTouchEnd, { passive: true, capture: true });

        return () => {
            window.removeEventListener('touchmove', handleTouchMove, { capture: true });
            window.removeEventListener('scroll', handleScroll, { capture: true });
            window.removeEventListener('touchend', handleTouchEnd, { capture: true });
            if (touchTooltipTimerRef.current) {
                clearTimeout(touchTooltipTimerRef.current);
                touchTooltipTimerRef.current = null;
            }
        };
    }, [hideTooltip, showTooltipSoon]);
    // Tooltip Component to be rendered by Nivo
    const MapTooltip = ({ feature }: { feature: ChoroplethBoundFeature }) => {
        useLayoutEffect(() => {
            if (!tooltipRef.current) {
                return;
            }

            const { x, y } = tooltipPositionRef.current;
            tooltipRef.current.style.left = `${x}px`;
            tooltipRef.current.style.top = `${y}px`;
        }, []);

        if (!feature || !tooltipEnabled) return null;

        // Find alert data locally since Nivo only passes the feature props
        const featureId = getFeatureCountryCode(feature);
        const isDimmedByCountryFilter = selectedCountry !== null && selectedCountry !== featureId;
        const showMetricRows = !isDimmedByCountryFilter && (feature.data !== undefined || selectedCountry === featureId);
        const approximateLocation = hoveredAttackMarker
            ? formatLocation([
                hoveredAttackMarker.city,
                hoveredAttackMarker.region,
                getCountryName(hoveredAttackMarker.countryCode, language),
            ], language)
            : '';
        const layerLocation = hoveredLayerMarker
            ? formatLocation([
                hoveredLayerMarker.data.city,
                hoveredLayerMarker.data.region,
                getCountryName(hoveredLayerMarker.data.countryCode, language),
            ], language)
            : '';

        return createPortal(
            <div
                ref={tooltipRef}
                data-testid="world-map-tooltip"
                className="fixed z-[99999] pointer-events-none max-[799px]:hidden bg-white dark:bg-gray-800 text-gray-900 dark:text-gray-100 border border-gray-200 dark:border-gray-700 shadow-xl rounded-lg p-3 text-sm max-w-[260px]"
            >
                <div className={`flex items-center gap-2 font-medium ${showMetricRows || hoveredAttackMarker || hoveredLayerMarker ? 'mb-2' : ''}`}>
                    <CountryFlag code={featureId} />
                    <span className="min-w-0">
                        {getCountryName(featureId, language) ?? feature.label ?? featureId}
                    </span>
                </div>
                {showMetricRows && (
                    <>
                        <div className="flex items-center gap-2">
                            <ShieldAlert className="w-4 h-4" style={{ color: DASHBOARD_COLORS.liveAlerts }} />
                            <span className="whitespace-nowrap">
                                {t('components.worldMap.alerts')}: {Number(feature.data?.liveCount || 0).toLocaleString()}
                                {hoveredAttackMarker && (
                                    <> ({t('components.worldMap.locationCount', { count: hoveredAttackMarker.count })})</>
                                )}
                            </span>
                        </div>
                        <div className="mt-1 flex items-center gap-2">
                            <Gavel className="w-4 h-4" style={{ color: DASHBOARD_COLORS.liveDecisions }} />
                            <span>
                                {t('components.dashboardCharts.decisions')}: {Number(feature.data?.liveDecisionCount || 0).toLocaleString()}
                                {' '}({Number(feature.data?.activeLiveDecisionCount || 0).toLocaleString()} {t('common.active').toLocaleLowerCase(language)})
                            </span>
                        </div>
                        {simulationsEnabled && Number(feature.data?.simulatedCount || 0) > 0 && (
                            <div className="mt-1 flex items-center gap-2">
                                <ShieldAlert className="w-4 h-4" style={{ color: DASHBOARD_COLORS.simulatedAlerts }} />
                                <span>
                                    {t('components.worldMap.simulationAlerts')}: {Number(feature.data?.simulatedCount || 0).toLocaleString()}
                                </span>
                            </div>
                        )}
                        {simulationsEnabled && Number(feature.data?.simulatedDecisionCount || 0) > 0 && (
                            <div className="mt-1 flex items-center gap-2">
                                <Gavel className="w-4 h-4" style={{ color: DASHBOARD_COLORS.simulatedDecisions }} />
                                <span>
                                    {t('components.dashboardCharts.simulationDecisions')}: {Number(feature.data?.simulatedDecisionCount || 0).toLocaleString()}
                                    {' '}({Number(feature.data?.activeSimulatedDecisionCount || 0).toLocaleString()} {t('common.active').toLocaleLowerCase(language)})
                                </span>
                            </div>
                        )}
                    </>
                )}
                {hoveredLayerMarker?.kind === 'instance' && (
                    <div
                        data-testid="world-map-instance-marker"
                        className="mt-2 border-t border-gray-200 pt-2 dark:border-gray-700"
                    >
                        <div className="flex items-center gap-2 font-medium">
                            <Server className="h-4 w-4 shrink-0" style={{ color: INSTANCE_MARKER_COLOR }} />
                            <span className="min-w-0 truncate">
                                {hoveredLayerMarker.data.icon ? `${hoveredLayerMarker.data.icon} ` : ''}{hoveredLayerMarker.data.name}
                            </span>
                        </div>
                        {layerLocation && (
                            <div className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">{layerLocation}</div>
                        )}
                        <div className="mt-1 text-xs text-gray-700 dark:text-gray-200">
                            <div className="text-[10px] font-medium uppercase tracking-wide text-gray-500 dark:text-gray-400">
                                {t('components.worldMap.localAddresses')}
                            </div>
                            <div>{t('components.worldMap.alerts')}: {hoveredLayerMarker.data.localAlerts.toLocaleString()}</div>
                            <div>{t('components.worldMap.activeDecisions')}: {hoveredLayerMarker.data.localDecisions.toLocaleString()}</div>
                            <div>{t('components.worldMap.allowlistEntries')}: {hoveredLayerMarker.data.localAllowlistEntries.toLocaleString()}</div>
                        </div>
                    </div>
                )}
                {hoveredLayerMarker?.kind === 'allowlist' && (
                    <div
                        data-testid="world-map-allowlist-marker"
                        className="mt-2 border-t border-gray-200 pt-2 dark:border-gray-700"
                    >
                        <div className="flex items-center gap-2 font-medium">
                            <ShieldCheck className="h-4 w-4 shrink-0" style={{ color: ALLOWLIST_MARKER_COLOR }} />
                            <span>
                                {t('components.worldMap.allowlistedCount', { count: hoveredLayerMarker.data.count })}
                                {hoveredLayerMarker.data.rangeCount > 0 && (
                                    <> ({t('components.worldMap.rangeCount', { count: hoveredLayerMarker.data.rangeCount })})</>
                                )}
                            </span>
                        </div>
                        {hoveredLayerMarker.data.flaggedCount > 0 && (
                            <div className="mt-1 flex items-start gap-2 text-xs text-red-700 dark:text-red-300">
                                <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>{t('components.worldMap.allowlistFlagged', { count: hoveredLayerMarker.data.flaggedCount })}</span>
                            </div>
                        )}
                        <ul className="mt-1 space-y-0.5 text-xs text-gray-700 dark:text-gray-200">
                            {hoveredLayerMarker.data.entries.map((entry) => (
                                <li key={`${entry.instanceId}:${entry.allowlist}:${entry.value}`} className="min-w-0">
                                    <span className="font-mono">{entry.value}</span>
                                    <span className="text-gray-500 dark:text-gray-400"> · {entry.allowlist}</span>
                                    {(entry.alerts > 0 || entry.activeDecisions > 0) && (
                                        <span className="text-red-700 dark:text-red-300">
                                            {' '}({t('components.worldMap.entryActivity', { alerts: entry.alerts, decisions: entry.activeDecisions })})
                                        </span>
                                    )}
                                </li>
                            ))}
                        </ul>
                        {layerLocation && (
                            <div className="mt-1 flex items-start gap-1.5 text-xs text-gray-500 dark:text-gray-400">
                                <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                                <span>{hoveredLayerMarker.data.local ? t('components.worldMap.localAddressesAt', { location: layerLocation }) : layerLocation}</span>
                            </div>
                        )}
                    </div>
                )}
                {!hoveredLayerMarker && hoveredAttackMarker && approximateLocation && (
                    <div
                        data-testid="world-map-attack-location"
                        className="mt-2 flex items-start gap-1.5 border-t border-gray-200 pt-2 text-gray-500 dark:border-gray-700 dark:text-gray-400"
                    >
                        <MapPin className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <div className="min-w-0">
                            <div className="text-[10px] font-medium uppercase tracking-wide">
                                {t('components.worldMap.approximateLocation')}
                            </div>
                            <div className="mt-0.5 text-xs font-medium text-gray-700 dark:text-gray-200">
                                {approximateLocation}
                            </div>
                        </div>
                    </div>
                )}
            </div>,
            document.body
        );
    };

    const transformComponentRef = useRef<ReactZoomPanPinchRef | null>(null);

    // Fit the projected land to the panel, including after a sidebar toggle.
    // Zoom and marker hit testing still use the same fixed map coordinates.
    useLayoutEffect(() => {
        const container = containerRef.current;
        if (!container || typeof ResizeObserver === 'undefined') return;
        const observer = new ResizeObserver(([entry]) => {
            const { width, height } = entry.contentRect;
            if (!width || !height) return;
            const scale = Math.min(width / MAP_WIDTH, height / MAP_HEIGHT) * 1.12;
            setInitialScale(scale);
            transformComponentRef.current?.centerView(scale, 0);
        });
        observer.observe(container);
        return () => observer.disconnect();
    }, [isLoadingStats]);

    const mapWidth = MAP_WIDTH;
    const mapHeight = MAP_HEIGHT;
    const projectionScale = MAP_PROJECTION_SCALE;

    // Fetch and process map data once, including across development StrictMode remounts.
    useEffect(() => {
        let active = true;

        loadGeoFeatures()
            .then((features) => {
                if (!active) return;
                setGeoFeatures(features);
                setIsLoadingStats(false);
            })
            .catch((err: unknown) => {
                if (!active) return;
                console.error("Failed to load map data", err);
                setIsLoadingStats(false);
            });

        return () => {
            active = false;
        };
    }, []);

    // Calculate max value
    const maxCount = useMemo(() => {
        return Math.max(...data.map(d => d.count), 0);
    }, [data]);

    // Build nivoData
    const nivoData = useMemo(() => {
        return data.map(item => ({
            id: item.countryCode ? item.countryCode.toUpperCase() : 'UNKNOWN',
            intensity: getAlertIntensity(item.count || 0, maxCount),
            liveCount: item.liveCount ?? Math.max((item.count || 0) - (item.simulatedCount || 0), 0),
            simulatedCount: item.simulatedCount || 0,
            liveDecisionCount: item.liveDecisionCount || 0,
            simulatedDecisionCount: item.simulatedDecisionCount || 0,
            activeLiveDecisionCount: item.activeLiveDecisionCount || 0,
            activeSimulatedDecisionCount: item.activeSimulatedDecisionCount || 0,
        }));
    }, [data, maxCount]);

    const attackMarkers = useMemo<AttackMarker[]>(() => {
        if (!animationEnabled || geoFeatures.length === 0) return [];

        const projection = geoNaturalEarth1()
            .scale(projectionScale)
            .translate([mapWidth / 2, mapHeight / 2])
            .rotate([0, 0, 0]);
        const markers: AttackMarker[] = [];

        attackLocations.forEach((location) => {
            if (location.count <= 0) return;

            const longitude = Number(location.longitude);
            const latitude = Number(location.latitude);
            if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return;
            if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) return;

            const point = projection([longitude, latitude]);
            if (!point || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return;

            markers.push({
                latitude,
                longitude,
                count: location.count,
                city: location.city,
                region: location.region,
                countryCode: location.countryCode,
                x: point[0],
                y: point[1],
            });
        });

        return markers;
    }, [animationEnabled, attackLocations, geoFeatures.length, mapHeight, mapWidth, projectionScale]);

    const layerMarkers = useMemo<LayerMarker[]>(() => {
        if (!mapLayers || geoFeatures.length === 0) return [];
        const projection = geoNaturalEarth1()
            .scale(projectionScale)
            .translate([mapWidth / 2, mapHeight / 2])
            .rotate([0, 0, 0]);
        const project = (latitude: number, longitude: number) => {
            if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) return null;
            if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) return null;
            const point = projection([longitude, latitude]);
            return point && Number.isFinite(point[0]) && Number.isFinite(point[1]) ? point : null;
        };
        const markers: LayerMarker[] = [];
        if (allowlistLayerEnabled) {
            for (const data of mapLayers.allowlists) {
                const point = project(Number(data.latitude), Number(data.longitude));
                if (point) markers.push({ kind: 'allowlist', data, x: point[0], y: point[1] });
            }
        }
        if (instanceLayerEnabled) {
            for (const data of mapLayers.instances) {
                const point = project(Number(data.latitude), Number(data.longitude));
                if (point) markers.push({ kind: 'instance', data, x: point[0], y: point[1] });
            }
        }
        return markers;
    }, [allowlistLayerEnabled, geoFeatures.length, instanceLayerEnabled, mapHeight, mapLayers, mapWidth, projectionScale]);

    const layerPulseMarkers = useMemo<PulseMarker[]>(() => layerMarkers.map((marker) => ({
        x: marker.x,
        y: marker.y,
        color: marker.kind === 'allowlist' ? ALLOWLIST_MARKER_PULSE_COLOR : INSTANCE_MARKER_PULSE_COLOR,
    })), [layerMarkers]);

    const attackPulseMarkers = useMemo<PulseMarker[]>(() => attackMarkers.map((marker) => ({
        x: marker.x,
        y: marker.y,
        color: ATTACK_MARKER_PULSE_COLOR,
    })), [attackMarkers]);

    const drawLayerMarkersInViewport = useCallback(() => {
        // Without markers the layer canvas is not mounted, so there is nothing to draw.
        if (layerMarkers.length === 0) return;
        const viewport = getAttackMarkerViewport(
            mapContentRef.current,
            layerOverlayRef.current,
            mapWidth,
            mapHeight,
        );
        layerViewportRef.current = viewport;
        drawLayerMarkers(layerCanvasRef.current, layerMarkers, viewport, viewport.width, viewport.height);
    }, [layerMarkers, mapHeight, mapWidth]);

    useLayoutEffect(() => {
        drawLayerMarkersInViewport();
    }, [drawLayerMarkersInViewport]);

    const drawAttackMarkerDotsInViewport = useCallback(() => {
        const viewport = getAttackMarkerViewport(
            mapContentRef.current,
            attackMarkerOverlayRef.current,
            mapWidth,
            mapHeight,
        );
        attackMarkerViewportRef.current = viewport;
        drawAttackMarkerDots(
            attackMarkerDotsCanvasRef.current,
            attackMarkers,
            viewport,
            viewport.width,
            viewport.height,
        );
    }, [attackMarkers, mapHeight, mapWidth]);

    useLayoutEffect(() => {
        drawAttackMarkerDotsInViewport();
    }, [drawAttackMarkerDotsInViewport]);

    useEffect(() => {
        const pulseCanvas = attackMarkerPulsesCanvasRef.current;
        if (!pulseCanvas || pulsesPaused || attackPulseMarkers.length === 0) return;

        return startMarkerPulses(pulseCanvas, attackPulseMarkers, () => attackMarkerViewportRef.current);
    }, [attackPulseMarkers, pulsesPaused]);

    useEffect(() => {
        const pulseCanvas = layerPulsesCanvasRef.current;
        if (!pulseCanvas || pulsesPaused || layerPulseMarkers.length === 0) return;
        return startMarkerPulses(pulseCanvas, layerPulseMarkers, () => layerViewportRef.current);
    }, [layerPulseMarkers, pulsesPaused]);

    const updateHoveredLayerMarker = useCallback((clientX: number, clientY: number) => {
        const mapBounds = mapContentRef.current?.getBoundingClientRect();
        if (layerMarkers.length === 0 || !mapBounds || mapBounds.width <= 0 || mapBounds.height <= 0) {
            setHoveredLayerMarker(null);
            return;
        }
        const hitRadius = 8;
        let closestMarker: LayerMarker | null = null;
        let closestDistanceSquared = hitRadius * hitRadius;
        for (const marker of layerMarkers) {
            const deltaX = clientX - (mapBounds.left + (marker.x / mapWidth) * mapBounds.width);
            const deltaY = clientY - (mapBounds.top + (marker.y / mapHeight) * mapBounds.height);
            const distanceSquared = deltaX * deltaX + deltaY * deltaY;
            // Instances win ties, since they are drawn on top.
            if (distanceSquared < closestDistanceSquared || (distanceSquared === closestDistanceSquared && marker.kind === 'instance')) {
                closestMarker = marker;
                closestDistanceSquared = distanceSquared;
            }
        }
        setHoveredLayerMarker((current) => current === closestMarker ? current : closestMarker);
    }, [layerMarkers, mapHeight, mapWidth]);

    const updateHoveredAttackMarker = useCallback((clientX: number, clientY: number) => {
        const overlay = attackMarkerOverlayRef.current;
        if (!overlay || attackMarkers.length === 0) {
            setHoveredAttackMarker(null);
            return;
        }

        const bounds = overlay.getBoundingClientRect();
        if (bounds.width <= 0 || bounds.height <= 0) {
            setHoveredAttackMarker(null);
            return;
        }
        const mapBounds = mapContentRef.current?.getBoundingClientRect();
        const markerBounds = mapBounds && mapBounds.width > 0 && mapBounds.height > 0
            ? mapBounds
            : bounds;

        const hitRadius = 8;
        let closestMarker: AttackMarker | null = null;
        let closestDistanceSquared = hitRadius * hitRadius;

        for (const marker of attackMarkers) {
            const markerClientX = markerBounds.left + (marker.x / mapWidth) * markerBounds.width;
            const markerClientY = markerBounds.top + (marker.y / mapHeight) * markerBounds.height;
            const deltaX = clientX - markerClientX;
            const deltaY = clientY - markerClientY;
            const distanceSquared = deltaX * deltaX + deltaY * deltaY;

            if (distanceSquared <= closestDistanceSquared) {
                closestMarker = marker;
                closestDistanceSquared = distanceSquared;
            }
        }

        setHoveredAttackMarker((current) => current === closestMarker ? current : closestMarker);
    }, [attackMarkers, mapHeight, mapWidth]);

    const isFiltered = selectedCountry !== null && selectedCountry !== undefined;

    // Handle selection visual state manually with robust DOM selector
    useEffect(() => {
        const previousSelectedCountry = previousSelectedCountryRef.current;
        previousSelectedCountryRef.current = selectedCountry;

        if (!selectedCountry && !previousSelectedCountry) {
            return;
        }
        if (!containerRef.current || geoFeatures.length === 0) return;

        const animationFrameId = window.requestAnimationFrame(() => {
            // Select ONLY paths that have a fill attribute and are NOT 'none' (this implies they are feature paths, not graticules)
            // Nivo graticules usually have fill="none".
            // Features have a color fill.
            // Using Array.from to filter ensures we target the right elements.
            const containerElement = containerRef.current;
            if (!containerElement) return;

            const allPaths = Array.from(containerElement.querySelectorAll<SVGPathElement>('path'));
            const featurePaths = allPaths.filter((path) => {
                const fill = path.getAttribute('fill');
                return fill && fill !== 'none';
            });

            // Safety check: if count mismatch, don't guess (avoids random highlighting)
            // But we can be lenient if length > geoFeatures (e.g. some artifacts), provided order is stable.
            // SVG order is usually stable: render order.

            if (featurePaths.length < geoFeatures.length) return;

            geoFeatures.forEach((feature, index) => {
                const path = featurePaths[index];
                if (!path) return;

                if (selectedCountry) {
                    if (feature.id === selectedCountry) {
                        path.setAttribute('data-status', 'active');
                        path.style.opacity = '1';
                        path.style.stroke = 'var(--color-primary-400)';
                        path.style.strokeWidth = '1.5';
                        path.style.strokeLinejoin = 'round';
                        path.style.filter = 'drop-shadow(0 0 4px color-mix(in srgb, var(--color-primary-400) 65%, transparent))';
                    } else {
                        path.setAttribute('data-status', 'dimmed');
                        path.style.opacity = '0.3';
                        path.style.stroke = '';
                        path.style.strokeWidth = '';
                        path.style.strokeLinejoin = '';
                        path.style.filter = '';
                    }
                } else {
                    path.removeAttribute('data-status');
                    path.style.opacity = '1';
                    path.style.stroke = '';
                    path.style.strokeWidth = '';
                    path.style.strokeLinejoin = '';
                    path.style.filter = '';
                }
            });
        });

        return () => window.cancelAnimationFrame(animationFrameId);
    }, [selectedCountry, geoFeatures, isLoadingStats]);

    return (
        <div
            className="h-full"
            aria-disabled={selectionDisabledReason ? 'true' : undefined}
            title={selectionDisabledReason}
        >
        <Card className="h-full flex flex-col overflow-hidden">
            <CardHeader className="flex flex-wrap items-center justify-between gap-2">
                <CardTitle>
                    {t('components.worldMap.title')}
                </CardTitle>
                <div
                    className="flex flex-wrap gap-1"
                    role="group"
                    aria-label={t('components.worldMap.layers')}
                >
                    <MapLayerToggle
                        label={t('components.worldMap.attackMarkers')}
                        color={ATTACK_MARKER_COLOR}
                        enabled={animationEnabled}
                        onToggle={() => setAnimationEnabled((current) => !current)}
                    />
                    {mapLayers && mapLayers.allowlists.length > 0 && (
                        <MapLayerToggle
                            label={t('components.worldMap.allowlistLayer')}
                            color={ALLOWLIST_MARKER_COLOR}
                            enabled={allowlistLayerEnabled}
                            onToggle={() => setAllowlistLayerEnabled((current) => !current)}
                        />
                    )}
                    {mapLayers && mapLayers.instances.length > 0 && (
                        <MapLayerToggle
                            label={t('components.worldMap.instanceLayer')}
                            color={INSTANCE_MARKER_COLOR}
                            enabled={instanceLayerEnabled}
                            onToggle={() => setInstanceLayerEnabled((current) => !current)}
                        />
                    )}
                </div>
            </CardHeader>
            <CardContent className="flex-1 flex flex-col overflow-hidden relative !p-0 [--map-land:var(--color-gray-200)] dark:[--map-land:var(--color-gray-600)] [--map-edge:white] dark:[--map-edge:var(--color-gray-800)]">
                {isLoadingStats ? (
                    <div className="w-full h-full flex items-center justify-center text-gray-500">
                        {t('common.loadingMap')}
                    </div>
                ) : (
                    <div
                        ref={containerRef}
                        className={`w-full h-full absolute inset-0 world-map-container ${
                            isFiltered ? 'country-filtered' : ''
                        } ${selectionDisabledReason ? 'country-selection-disabled' : ''}`}
                        onPointerMoveCapture={(event) => {
                            updateTooltipPosition(event.clientX, event.clientY);
                            updateHoveredAttackMarker(event.clientX, event.clientY);
                            updateHoveredLayerMarker(event.clientX, event.clientY);
                        }}
                        onPointerLeave={() => {
                            setHoveredAttackMarker(null);
                            setHoveredLayerMarker(null);
                        }}
                    >
                        <style>{`
                            .world-map-container path {
                                transition: opacity 0.2s ease, filter 0.15s ease, stroke-width 0.15s ease;
                                cursor: pointer;
                                outline: none !important;
                            }
                            .world-map-container path:hover {
                                filter: brightness(0.85);
                                opacity: 1 !important;
                            }
                            .world-map-container.country-selection-disabled path {
                                cursor: not-allowed;
                            }
                            .world-map-container.country-selection-disabled path:hover {
                                filter: none;
                            }
                            /* Fallback styles if JS fails */
                            .world-map-container.country-filtered path {
                                opacity: 0.3;
                            }
                            .world-map-container.country-filtered path[data-status="active"],
                            .world-map-container.country-filtered path:hover {
                                opacity: 1 !important;
                            }
                            .react-transform-wrapper {
                                width: 100% !important;
                                height: 100% !important;
                            }
                        `}</style>
                        <TransformWrapper
                            ref={transformComponentRef}
                            initialScale={initialScale}
                            minScale={Math.max(0.1, initialScale - 0.25)}
                            maxScale={8}
                            centerOnInit={true}
                            centerZoomedOut={false}
                            smooth={false}
                            wheel={{ step: 0.15 }}
                            panning={{ velocityDisabled: true }}
                            doubleClick={{ mode: 'zoomIn', step: 0.7 }}
                            limitToBounds={false}
                            onTransform={(_ref, state) => {
                                if (state.scale > 0 && Number.isFinite(state.scale)) {
                                    // The zoom library applies its CSS transform before invoking
                                    // this callback. Redraw now so the independently rendered
                                    // marker canvases are painted in the same frame as the map.
                                    drawAttackMarkerDotsInViewport();
                                    drawLayerMarkersInViewport();
                                }
                            }}
                            onPanning={() => {
                                // Hide tooltip only when actual panning occurs
                                hideTooltip();
                            }}
                            onPanningStop={(ref: ReactZoomPanPinchRef) => {
                                // Re-enable tooltip after panning stops
                                showTooltipSoon();
                                // Rubberband effect: check if map is panned outside visible area
                                if (!containerRef.current) return;

                                const containerRect = containerRef.current.getBoundingClientRect();
                                const { state } = ref;
                                const { positionX, positionY, scale } = state;

                                // Calculate the scaled map dimensions
                                const scaledWidth = mapWidth * scale;
                                const scaledHeight = mapHeight * scale;

                                // Calculate bounds - ensure at least some part of the map is visible
                                const minVisiblePortion = Math.min(300, containerRect.width / 2, containerRect.height / 2); // pixels
                                const maxX = containerRect.width - minVisiblePortion;
                                const minX = -(scaledWidth - minVisiblePortion);
                                const maxY = containerRect.height - minVisiblePortion;
                                const minY = -(scaledHeight - minVisiblePortion);

                                // Check if map is outside bounds
                                const isOutOfBounds =
                                    positionX > maxX ||
                                    positionX < minX ||
                                    positionY > maxY ||
                                    positionY < minY;

                                if (isOutOfBounds) {
                                    // Reset to center if out of bounds
                                    ref.centerView(initialScale, 300, "easeOut");
                                }
                            }}
                        >
                            {(controls: ReactZoomPanPinchContentRef) => (
                                <>
                                    <div className="absolute top-2 right-2 z-10 flex flex-col gap-1">
                                        <button onClick={() => controls.zoomIn()} className="p-1.5 bg-white dark:bg-gray-800 rounded border border-gray-300 hover:bg-gray-100 dark:border-gray-600 dark:hover:bg-gray-700" aria-label={t('components.worldMap.zoomIn')} title={t('components.worldMap.zoomIn')}>
                                            <ZoomIn className="w-4 h-4 text-gray-600 dark:text-gray-300" />
                                        </button>
                                        <button onClick={() => controls.zoomOut()} className="p-1.5 bg-white dark:bg-gray-800 rounded border border-gray-300 hover:bg-gray-100 dark:border-gray-600 dark:hover:bg-gray-700" aria-label={t('components.worldMap.zoomOut')} title={t('components.worldMap.zoomOut')}>
                                            <ZoomOut className="w-4 h-4 text-gray-600 dark:text-gray-300" />
                                        </button>
                                        <button
                                            onClick={() => controls.centerView(initialScale, 300)}
                                            className="p-1.5 bg-white dark:bg-gray-800 rounded border border-gray-300 hover:bg-gray-100 dark:border-gray-600 dark:hover:bg-gray-700"
                                            aria-label={t('components.worldMap.resetView')}
                                            title={t('components.worldMap.resetView')}
                                        >
                                            <RotateCcw className="w-4 h-4 text-gray-600 dark:text-gray-300" />
                                        </button>
                                    </div>
                                    <TransformComponent wrapperStyle={{ width: '100%', height: '100%' }} contentStyle={{ width: mapWidth, height: mapHeight }}>
                                        <div
                                            ref={mapContentRef}
                                            className="relative"
                                            style={{ width: mapWidth, height: mapHeight }}
                                            data-testid="world-map-content"
                                        >
                                            <Choropleth
                                                width={mapWidth}
                                                height={mapHeight}
                                                data={nivoData}
                                                features={geoFeatures}
                                                margin={{ top: 0, right: 0, bottom: 0, left: 0 }}
                                                colors={COUNTRY_ALERT_COLORS}
                                                value="intensity"
                                                domain={[0, 1]}
                                                unknownColor="var(--map-land)"
                                                label="properties.NAME"
                                                projectionType="naturalEarth1"
                                                projectionScale={projectionScale}
                                                projectionTranslation={[0.5, 0.5]}
                                                projectionRotation={[0, 0, 0]}
                                                enableGraticule={false}
                                                borderWidth={0.5}
                                                borderColor="var(--map-edge)"
                                                onClick={(feature) => {
                                                    if (selectionDisabledReason) return;
                                                    const featureId = getFeatureCountryCode(feature);
                                                    if (featureId) {
                                                        onCountrySelect(featureId);
                                                    }
                                                }}
                                                tooltip={MapTooltip}
                                            />
                                        </div>
                                    </TransformComponent>
                                </>
                            )}
                        </TransformWrapper>
                        {animationEnabled && attackMarkers.length > 0 && (
                            <div
                                ref={attackMarkerOverlayRef}
                                className={`pointer-events-none absolute inset-0 z-[1] overflow-hidden ${pulsesPaused ? 'world-map-attack-markers-paused' : ''}`}
                                aria-hidden="true"
                                data-testid="world-map-attack-markers"
                                data-marker-count={attackMarkers.length}
                                data-max-concurrent-pulses={MAX_CONCURRENT_MARKER_PULSES}
                                data-first-marker-location={`${attackMarkers[0].latitude}:${attackMarkers[0].longitude}`}
                                data-first-marker-x={attackMarkers[0].x}
                                data-first-marker-y={attackMarkers[0].y}
                            >
                                <canvas
                                    ref={attackMarkerPulsesCanvasRef}
                                    className="absolute inset-0 h-full w-full"
                                    data-testid="world-map-attack-marker-pulses"
                                />
                                <canvas
                                    ref={attackMarkerDotsCanvasRef}
                                    className="absolute inset-0 h-full w-full"
                                    data-testid="world-map-attack-marker-dots"
                                />
                            </div>
                        )}
                        {layerMarkers.length > 0 && (
                            <div
                                ref={layerOverlayRef}
                                className="pointer-events-none absolute inset-0 z-[2] overflow-hidden"
                                aria-hidden="true"
                                data-testid="world-map-layer-markers"
                                data-allowlist-marker-count={layerMarkers.filter((marker) => marker.kind === 'allowlist').length}
                                data-instance-marker-count={layerMarkers.filter((marker) => marker.kind === 'instance').length}
                            >
                                <canvas
                                    ref={layerPulsesCanvasRef}
                                    className="absolute inset-0 h-full w-full"
                                    data-testid="world-map-layer-marker-pulses"
                                />
                                <canvas ref={layerCanvasRef} className="absolute inset-0 h-full w-full" />
                            </div>
                        )}
                        {/* GeoNames (location names) and DB-IP Lite (IP geolocation) are CC BY 4.0, and IP2Location LITE is CC BY-SA 4.0; all must be credited. */}
                        <p className="absolute bottom-1 right-2 z-10 text-[10px] text-gray-400 dark:text-gray-500 [&_a:hover]:underline">
                            <span className="sr-only">{t('components.worldMap.dataAttribution')}: </span>
                            <a href="https://www.geonames.org" target="_blank" rel="noreferrer">GeoNames</a>
                            {usesDbIp && (
                                <>
                                    {' · '}
                                    <a href="https://db-ip.com" target="_blank" rel="noreferrer">DB-IP</a>
                                </>
                            )}
                            {usesIp2Location && (
                                <>
                                    {' · '}
                                    <a href="https://www.ip2location.com" target="_blank" rel="noreferrer">IP2Location LITE</a>
                                </>
                            )}
                            {' · '}
                            <a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer">CC BY 4.0</a>
                            {usesIp2Location && (
                                <>
                                    {' · '}
                                    <a href="https://creativecommons.org/licenses/by-sa/4.0/" target="_blank" rel="noreferrer">CC BY-SA 4.0</a>
                                </>
                            )}
                        </p>
                    </div>
                )}
            </CardContent>
        </Card>
        </div>
    );
}
