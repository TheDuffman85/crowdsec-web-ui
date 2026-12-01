/**
 * Statistics utility functions for dashboard analytics
 */

import type {
    AggregatedChartPoint,
    DateRangeSelection,
    StatListItem,
    StatsAlert,
    StatsDecision,
    WorldMapDatum,
} from '../types';
import { getCountryName } from './utils';
import { isUnspecifiedSourceAddress } from '../../../shared/source';

type CountrySummary = {
    count: number;
    liveCount: number;
    simulatedCount: number;
    label: string;
    code: string;
};

type TimestampedItem = {
    created_at?: string;
};

/**
 * Filter items to only include those from the last N days
 */
export function filterLastNDays<T extends TimestampedItem>(items: T[], days = 7): T[] {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - days);

    return items.filter(item => {
        if (!item.created_at) {
            return false;
        }
        const itemDate = new Date(item.created_at);
        return itemDate >= cutoffDate;
    });
}

/**
 * Get top IPs by alert count
 */
export function getTopIPs(alerts: StatsAlert[], limit = 10): StatListItem[] {
    const ipCounts: Record<string, number> = {};

    alerts.forEach(alert => {
        const ip = alert.source?.ip || alert.source?.value;
        // Blocklist alerts carry a placeholder source, which is not an attacker.
        if (ip && !isUnspecifiedSourceAddress(ip)) {
            ipCounts[ip] = (ipCounts[ip] || 0) + 1;
        }
    });

    return Object.entries(ipCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([ip, count]) => ({ label: ip, count }));
}

/**
 * Get top countries by alert count
 */
export function getTopCountries(alerts: StatsAlert[], limit = 10): StatListItem[] {
    const countryStats: Record<string, CountrySummary> = {};

    alerts.forEach(alert => {
        // Use CN (2-letter country code) - same as used for flags in Alerts.jsx
        const code = alert.source?.cn;
        const name = alert.source?.cn || "Unknown";

        if (name !== "Unknown" && code) {
            // Use code as key
            if (!countryStats[code]) {
                countryStats[code] = { count: 0, liveCount: 0, simulatedCount: 0, label: code.toUpperCase(), code: code };
            }
            countryStats[code].count++;
            if (alert.simulated === true) {
                countryStats[code].simulatedCount++;
            } else {
                countryStats[code].liveCount++;
            }
        }
    });

    return Object.values(countryStats)
        .sort((a, b) => a.count < b.count ? 1 : -1)
        .slice(0, limit)
        .map(item => ({
            label: getCountryName(item.code) || item.code, // Use full name for display
            value: item.code, // StartCard uses this for equality check
            count: item.count,
            countryCode: item.code  // Will be the 2-letter code
        }));
}

/**
 * Get ALL countries with alert counts (not limited)
 */
export function getAllCountries(alerts: StatsAlert[]): WorldMapDatum[] {
    const countryStats: Record<string, CountrySummary> = {};

    alerts.forEach(alert => {
        const code = alert.source?.cn;
        const name = alert.source?.cn || "Unknown";

        if (name !== "Unknown" && code) {
            if (!countryStats[code]) {
                countryStats[code] = { count: 0, liveCount: 0, simulatedCount: 0, label: code.toUpperCase(), code: code };
            }
            countryStats[code].count++;
            if (alert.simulated === true) {
                countryStats[code].simulatedCount++;
            } else {
                countryStats[code].liveCount++;
            }
        }
    });

    return Object.values(countryStats)
        .map(item => ({
            label: getCountryName(item.code) || item.code, // Use full name
            count: item.count,
            countryCode: item.code,
            simulatedCount: item.simulatedCount,
            liveCount: item.liveCount,
        }));
}

/**
 * Get top scenarios by alert count
 */
export function getTopScenarios(alerts: StatsAlert[], limit = 10): StatListItem[] {
    const scenarioCounts: Record<string, number> = {};

    alerts.forEach(alert => {
        const scenario = alert.scenario;
        if (scenario) {
            scenarioCounts[scenario] = (scenarioCounts[scenario] || 0) + 1;
        }
    });

    return Object.entries(scenarioCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([scenario, count]) => ({ label: scenario, count }));
}

/**
 * Get top Autonomous Systems by alert count
 */
export function getTopAS(alerts: StatsAlert[], limit = 10): StatListItem[] {
    const asCounts: Record<string, number> = {};

    alerts.forEach(alert => {
        const asName = alert.source?.as_name;
        if (asName && asName !== 'Unknown') {
            asCounts[asName] = (asCounts[asName] || 0) + 1;
        }
    });

    return Object.entries(asCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([as, count]) => ({ label: as, count }));
}

/**
 * Get top Targets by alert count
 * Uses pre-computed target field from backend (set during database import)
 */
export function getTopTargets(alerts: Array<StatsAlert | StatsDecision>, limit = 10): StatListItem[] {
    const targetCounts: Record<string, number> = {};

    alerts.forEach(alert => {
        // Use pre-computed target from backend
        const target = alert.target;
        if (target && target !== "Unknown" && target !== "N/A") {
            targetCounts[target] = (targetCounts[target] || 0) + 1;
        }
    });

    return Object.entries(targetCounts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, limit)
        .map(([target, count]) => ({ label: target, count }));
}

/**
 * Get aggregated stats for the given time range and granularity
 * @param {Array} items - List of items with created_at
 * @param {number} days - Number of days to look back
 * @param {string} granularity - 'day', 'hour'
 */
export function getAggregatedData<T extends TimestampedItem>(
    items: T[],
    days = 7,
    granularity: 'day' | 'hour' = 'day',
    explicitDateRange: DateRangeSelection | null = null,
): AggregatedChartPoint[] {
    const dataMap: Record<string, AggregatedChartPoint> = {};
    const now = new Date();
    let start: Date;
    let end = now;
    let explicitStartKey: string | null = null;
    let explicitEndKey: string | null = null;

    if (explicitDateRange && explicitDateRange.start && explicitDateRange.end) {
        explicitStartKey = explicitDateRange.start;
        explicitEndKey = explicitDateRange.end;
        // Parse explicitly provided range manually to ensure LOCAL time interpretation
        // Handles keys like 'YYYY-MM-DD' or 'YYYY-MM-DDTHH' generated by getKey
        const parseDateKey = (key: string): Date => {
            if (key.includes('T')) {
                // Hourly format: YYYY-MM-DDTHH
                const [datePart, timePart] = key.split('T');
                const [y, m, d] = datePart.split('-').map(Number);
                const h = Number(timePart);
                return new Date(y, m - 1, d, h, 0, 0); // Local time construction
            } else {
                // Daily format: YYYY-MM-DD
                const [y, m, d] = key.split('-').map(Number);
                return new Date(y, m - 1, d, 0, 0, 0); // Local time construction
            }
        };

        start = parseDateKey(explicitDateRange.start);
        end = parseDateKey(explicitDateRange.end);

        // If daily granularity, ensure end date includes the full day (end at 23:59:59 or navigate until next day usually?)
        // The while loop condition is (current <= end).
        // If end is "2023-01-01" (midnight), and we want to include that bucket, current will be equal, loop runs. Correct.
    } else {
        start = new Date(now);
        // Go back (days - 1) to get exactly 'days' complete calendar days including today
        start.setDate(start.getDate() - (days - 1));
        // Align to start of day for complete-day buckets
        start.setHours(0, 0, 0, 0);
    }

    // Function to generate key based on granularity
    // Use LOCAL time components to avoid timezone shifts
    const getKey = (date: Date): string => {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');

        if (granularity === 'hour') {
            const hour = String(date.getHours()).padStart(2, '0');
            return `${year}-${month}-${day}T${hour}`;   // YYYY-MM-DDTHH in local time
        }
        return `${year}-${month}-${day}`;                // YYYY-MM-DD in local time
    };

    // Label formatter - use browser's default locale
    const getLabel = (date: Date): string => {
        const dateStr = date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
        if (granularity === 'hour') {
            return dateStr + ', ' + date.getHours().toString().padStart(2, '0') + ':00';
        }
        return dateStr;
    };

    // Initialize all slots with 0
    const current = new Date(start);
    // Align current to start of the period to be clean
    if (granularity === 'hour' && !explicitDateRange) current.setMinutes(0, 0, 0);
    else if (!explicitDateRange) current.setHours(0, 0, 0, 0);

    // If explicit range, current is already set to start date. But careful with time alignments if input keys were rough?
    // The input keys from slider are exactly what getKey outputs, so new Date(key) should be safe.

    if (granularity === 'hour' && explicitStartKey && explicitEndKey) {
        let cursor = parseExplicitHourCursor(explicitStartKey);
        const endCursor = parseExplicitHourCursor(explicitEndKey);

        while (cursor <= endCursor) {
            const bucketDate = new Date(Date.UTC(
                cursor.getUTCFullYear(),
                cursor.getUTCMonth(),
                cursor.getUTCDate(),
                cursor.getUTCHours(),
                0,
                0,
                0,
            ));
            const key = formatExplicitHourKey(cursor);
            dataMap[key] = {
                date: key,
                count: 0,
                label: `${bucketDate.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })}, ${String(cursor.getUTCHours()).padStart(2, '0')}:00`,
                fullDate: bucketDate.toISOString(),
            };
            cursor = new Date(cursor.getTime() + 60 * 60 * 1000);
        }
    } else {
        while (current <= end) {
            const key = getKey(current);
            dataMap[key] = {
                date: key,
                count: 0,
                label: getLabel(current),
                fullDate: new Date(current).toISOString() // Store full date for sorting/reference
            };

            // Increment
            if (granularity === 'hour') current.setHours(current.getHours() + 1);
            else current.setDate(current.getDate() + 1);
        }
    }

    // Populate counts
    items.forEach(item => {
        if (!item.created_at) return;
        const itemDate = new Date(item.created_at);
        if (itemDate < start) return; // Should be filtered already but safety check

        const key = getKey(itemDate);
        if (dataMap[key]) {
            dataMap[key].count++;
        }
    });

    return Object.values(dataMap).sort((a, b) => a.date.localeCompare(b.date));
}

function parseExplicitHourCursor(key: string): Date {
    const [datePart, hourPart] = key.split('T');
    const [year, month, day] = datePart.split('-').map(Number);
    return new Date(Date.UTC(year, month - 1, day, Number(hourPart), 0, 0, 0));
}

function formatExplicitHourKey(date: Date): string {
    const year = date.getUTCFullYear();
    const month = String(date.getUTCMonth() + 1).padStart(2, '0');
    const day = String(date.getUTCDate()).padStart(2, '0');
    const hour = String(date.getUTCHours()).padStart(2, '0');
    return `${year}-${month}-${day}T${hour}`;
}
