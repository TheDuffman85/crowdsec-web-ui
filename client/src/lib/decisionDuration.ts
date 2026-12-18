import { DEFAULT_MANUAL_DECISION_DURATION } from '../../../shared/contracts';
import { parseDurationMs } from '../../../shared/duration';

/** One-click durations offered by the Add Decision form next to the free-text field. */
export const DECISION_DURATION_PRESETS = ['1h', '4h', '24h', '7d', '30d'] as const;

const durationMs = (duration: string | undefined): number | null => (
    duration ? parseDurationMs(duration.trim()) : null
);

/** Whether two durations last equally long, so 24h and 1d count as the same. */
export function sameDecisionDuration(left: string | undefined, right: string | undefined): boolean {
    const leftMs = durationMs(left);
    return leftMs !== null && leftMs === durationMs(right);
}

/** The presets, plus the default when no preset lasts as long, shortest first. */
export function decisionDurationPresets(defaultDuration: string = DEFAULT_MANUAL_DECISION_DURATION): string[] {
    const presets: string[] = [...DECISION_DURATION_PRESETS];
    if (durationMs(defaultDuration) !== null && !presets.some((preset) => sameDecisionDuration(preset, defaultDuration))) {
        presets.push(defaultDuration);
    }
    return presets.sort((left, right) => (durationMs(left) ?? 0) - (durationMs(right) ?? 0));
}

/** The longer of the default and a minimum, so an escalated duration never ends sooner than an ordinary one. */
export function atLeastDecisionDuration(defaultDuration: string, minimum: string): string {
    const defaultMs = durationMs(defaultDuration);
    const minimumMs = durationMs(minimum);
    if (defaultMs === null) return minimum;
    if (minimumMs === null) return defaultDuration;
    return defaultMs > minimumMs ? defaultDuration : minimum;
}
