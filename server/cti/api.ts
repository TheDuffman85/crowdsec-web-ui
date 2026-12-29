import { CTI_REPUTATIONS, type CtiLabel, type CtiReport } from '../../shared/cti';
import type { NotificationProviderContext } from '../notifications/providers';

type FetchImpl = NotificationProviderContext['fetchImpl'];
type CtiResponse =
  | { status: 'ok'; data: Record<string, unknown> }
  | { status: 'not_found' | 'rejected' | 'limited' | 'failed' };

const MAX_ENTRIES = 50;
const MAX_TEXT_LENGTH = 500;

/** Only contacts the CrowdSec CTI API, and never follows a redirect with the key. */
export async function callCti(fetchImpl: FetchImpl, apiKey: string, path: 'info' | `smoke/${string}`): Promise<CtiResponse> {
  try {
    const response = await fetchImpl(`https://cti.api.crowdsec.net/v2/${path}`, {
      headers: { 'x-api-key': apiKey, Accept: 'application/json', 'User-Agent': 'crowdsec-web-ui' },
      signal: AbortSignal.timeout(10_000),
      redirect: 'error',
    });
    if (response.ok) {
      const data: unknown = await response.json();
      return isRecord(data) ? { status: 'ok', data } : { status: 'failed' };
    }
    void response.body?.cancel().catch(() => {});
    if (response.status === 404) return { status: 'not_found' };
    if (response.status === 401 || response.status === 403) return { status: 'rejected' };
    if (response.status === 429) return { status: 'limited' };
    console.warn(`[cti] Unexpected response from CrowdSec CTI (HTTP ${response.status})`);
  } catch {
    // The error is not logged, because it could contain the key.
    console.warn('[cti] Could not reach CrowdSec CTI');
  }
  return { status: 'failed' };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, MAX_TEXT_LENGTH) : null;
}

function date(value: unknown): string | null {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function score(value: unknown, max: number): number | null {
  return typeof value === 'number' && value >= 0 && value <= max ? value : null;
}

function labels(value: unknown): CtiLabel[] {
  return (Array.isArray(value) ? value : []).slice(0, MAX_ENTRIES).filter(isRecord).flatMap((entry) => {
    const label = text(entry.label) ?? text(entry.name);
    return label ? [{ label, description: text(entry.description) ?? '' }] : [];
  });
}

/** Keeps what the IP Inspector shows. Null when the response is not a report at all. */
export function readCtiReport(data: Record<string, unknown>): CtiReport | null {
  if (typeof data.ip !== 'string') return null;
  const overall = isRecord(data.scores) && isRecord(data.scores.overall) ? data.scores.overall : {};
  const classifications = isRecord(data.classifications) ? data.classifications : {};
  const history = isRecord(data.history) ? data.history : {};
  return {
    reputation: CTI_REPUTATIONS.find((reputation) => reputation === data.reputation) ?? 'unknown',
    score: score(overall.total, 5),
    background_noise: score(data.background_noise_score, 10),
    behaviors: labels(data.behaviors),
    classifications: labels(classifications.classifications),
    false_positives: labels(classifications.false_positives),
    cves: (Array.isArray(data.cves) ? data.cves : []).slice(0, MAX_ENTRIES).flatMap((cve) => text(cve) ?? []),
    reverse_dns: text(data.reverse_dns),
    first_seen: date(history.first_seen),
    last_seen: date(history.last_seen),
  };
}
