import type { ManagedSettingSource } from './contracts';

export interface CtiSettingsResponse {
  settings: { enabled: boolean; cacheMinutes: number };
  keyConfigured: boolean;
  /** Usage plan CrowdSec named when the key was saved in the UI. */
  plan: string | null;
  managed: { apiKey?: ManagedSettingSource };
}

export interface UpdateCtiSettingsRequest {
  enabled?: boolean;
  /** Omit to keep the current key or send an empty string to remove it. */
  apiKey?: string;
  /** How long a result is reused before the address is looked up again. */
  cacheMinutes?: number;
}

export const DEFAULT_CTI_CACHE_MINUTES = 60;
/** Up to a week: an older reputation could mislead. */
export const CTI_CACHE_MINUTES_RANGE = [1, 7 * 24 * 60] as const;

export function isCtiCacheMinutes(value: unknown): value is number {
  const [min, max] = CTI_CACHE_MINUTES_RANGE;
  return Number.isInteger(value) && Number(value) >= min && Number(value) <= max;
}

export interface CtiHintResponse {
  /** Whether to tell the user that a key can be added. */
  visible: boolean;
}

/** CrowdSec does not document a key format, so this only rules out what a header cannot carry. */
export const CTI_API_KEY_PATTERN = /^[\x21-\x7e]{1,512}$/;

export const CTI_REPUTATIONS = ['malicious', 'suspicious', 'known', 'safe', 'benign', 'unknown'] as const;
export type CtiReputation = (typeof CTI_REPUTATIONS)[number];

/** A name with CrowdSec's own English description. */
export interface CtiLabel {
  label: string;
  description: string;
}

export interface CtiReport {
  reputation: CtiReputation;
  /** Overall malevolence from 0 to 5. */
  score: number | null;
  /** From 0 to 10 (attacks everybody). */
  background_noise: number | null;
  behaviors: CtiLabel[];
  classifications: CtiLabel[];
  /** Reasons to consider the address legitimate, such as a search engine crawler. */
  false_positives: CtiLabel[];
  cves: string[];
  reverse_dns: string | null;
  first_seen: string | null;
  last_seen: string | null;
}

export type CtiLookup =
  | { status: 'found'; fetched_at: string; report: CtiReport }
  | { status: 'not_found'; fetched_at: string }
  /**
   * `off`: no key, or turned off. `not_public`: a private or reserved address, which is never sent.
   * `rejected`: CrowdSec refused the key. `limited`: quota or rate limit reached.
   */
  | { status: 'off' | 'not_public' | 'rejected' | 'limited' | 'failed' };
