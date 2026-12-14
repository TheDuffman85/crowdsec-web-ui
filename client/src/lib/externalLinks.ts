import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { AlertRecord, AlertSession, DecisionListItem, SlimAlert } from '../types';
import { resolveMachineName } from '../../../shared/machine';
import { isUnspecifiedSourceAddress } from '../../../shared/source';
import {
    ExternalLinkValidationError,
    classifySourceValue,
    externalLinkAppliesToRecordType,
    isExternalLinkErrorCode,
    resolveExternalLinks,
    type ExternalLink,
    type ExternalLinkErrorCode,
    type ExternalLinkInput,
    type ExternalLinkRecord,
    type ResolvedExternalLink,
} from '../../../shared/external-links';
import { apiUrl } from './basePath';
import { sessionFetch } from './sessionFetch';

type Translate = (key: string, values?: Record<string, string | number>) => string;

/** A failed request; `code` and `values` are set when the server rejected the link itself. */
export class ExternalLinkRequestError extends Error {
    constructor(message: string, public readonly code?: ExternalLinkErrorCode, public readonly values?: Record<string, string | number>) {
        super(message);
        this.name = 'ExternalLinkRequestError';
    }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await sessionFetch(apiUrl(`/api/external-links${path}`), init);
    if (!response.ok) {
        const body = await response.json().catch(() => null) as { error?: string; code?: unknown; values?: unknown } | null;
        const values = body?.values && typeof body.values === 'object' ? body.values as Record<string, string | number> : undefined;
        throw new ExternalLinkRequestError(
            body?.error || 'Failed to update external links',
            isExternalLinkErrorCode(body?.code) ? body.code : undefined,
            values,
        );
    }
    return response.json() as Promise<T>;
}

const jsonInit = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
});

// The links every page shares. Pages load them again when they open, so changes made elsewhere
// show up without a reload, and Settings updates them after each change.
interface ExternalLinksState {
    links: ExternalLink[];
    /** Whether a load has finished, successfully or not. */
    loaded: boolean;
}

let state: ExternalLinksState = { links: [], loaded: false };
let cachedLinks: ExternalLink[] = state.links;
let loadPromise: Promise<boolean> | null = null;
// Raised by each reset and each change made here, so a load started before either cannot bring
// back links that were dropped or replaced.
let generation = 0;
// Raised by each reset only, so a change answered after another user signed in leaves their links alone.
let session = 0;
const listeners = new Set<() => void>();

function setState(next: ExternalLinksState): void {
    state = next;
    cachedLinks = next.links;
    for (const listener of listeners) listener();
}

function setCachedLinks(links: ExternalLink[]): void {
    setState({ links, loaded: true });
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/**
 * Loads the links again; concurrent callers share one request. Resolves to whether it succeeded:
 * a failure keeps the last list, since pages work without links.
 */
export function refreshExternalLinks(): Promise<boolean> {
    if (loadPromise) return loadPromise;
    const loadGeneration = generation;
    const current = () => loadGeneration === generation;
    const load: Promise<boolean> = request<{ links: ExternalLink[] }>('')
        .then(({ links }) => {
            if (!current()) return false;
            setCachedLinks(Array.isArray(links) ? links : []);
            return true;
        })
        .catch(() => {
            if (current() && !state.loaded) setState({ ...state, loaded: true });
            return false;
        })
        .finally(() => {
            if (loadPromise === load) loadPromise = null;
        });
    loadPromise = load;
    return load;
}

/** Forgets the loaded links, such as when another user signs in, and ignores loads still running. */
export function resetExternalLinksCache(): void {
    generation += 1;
    session += 1;
    loadPromise = null;
    setState({ links: [], loaded: false });
}

/** The configured links and whether they have loaded, loaded again when the calling page opens. */
export function useExternalLinksState(): ExternalLinksState {
    useEffect(() => {
        void refreshExternalLinks();
    }, []);
    return useSyncExternalStore(subscribe, () => state, () => state);
}

/** The links offered on alerts or on decisions, loaded when the calling page opens. */
export function useExternalLinks(type: ExternalLinkRecord['type']): ExternalLink[] {
    const { links } = useExternalLinksState();
    return useMemo(() => links.filter((link) => externalLinkAppliesToRecordType(link, type)), [links, type]);
}

/**
 * Sends a change and applies its answer to the links. Loads still running began before the change
 * was made and may answer with the links as they were, so they are ignored and the next one starts fresh.
 */
async function change<T>(send: () => Promise<T>, apply: (result: T) => ExternalLink[]): Promise<T> {
    const changeSession = session;
    const result = await send();
    if (changeSession === session) {
        generation += 1;
        loadPromise = null;
        setCachedLinks(apply(result));
    }
    return result;
}

export function createExternalLink(input: ExternalLinkInput): Promise<ExternalLink> {
    return change(
        () => request<ExternalLink>('', jsonInit('POST', input)),
        (link) => [...cachedLinks.filter((candidate) => candidate.id !== link.id), link],
    );
}

export function updateExternalLink(id: string, input: ExternalLinkInput): Promise<ExternalLink> {
    return change(
        () => request<ExternalLink>(`/${encodeURIComponent(id)}`, jsonInit('PUT', input)),
        (link) => cachedLinks.map((candidate) => (candidate.id === id ? link : candidate)),
    );
}

export async function deleteExternalLink(id: string): Promise<void> {
    await change(
        () => request<{ success: boolean }>(`/${encodeURIComponent(id)}`, { method: 'DELETE' }),
        () => cachedLinks.filter((candidate) => candidate.id !== id),
    );
}

export async function reorderExternalLinks(ids: string[]): Promise<ExternalLink[]> {
    const { links } = await change(
        () => request<{ links: ExternalLink[] }>('/order', jsonInit('PUT', { ids })),
        (result) => result.links,
    );
    return links;
}

const ERROR_KEYS: Record<ExternalLinkErrorCode, string> = {
    nameRequired: 'components.externalLinks.error.nameRequired',
    nameTooLong: 'components.externalLinks.error.nameTooLong',
    urlRequired: 'components.externalLinks.error.urlRequired',
    urlTooLong: 'components.externalLinks.error.urlTooLong',
    schemeRequired: 'components.externalLinks.error.schemeRequired',
    schemeNotAllowed: 'components.externalLinks.error.schemeNotAllowed',
    unknownPlaceholder: 'components.externalLinks.error.unknownPlaceholder',
    invalidUrl: 'components.externalLinks.error.invalidUrl',
    descriptionTooLong: 'components.externalLinks.error.descriptionTooLong',
    invalidAppliesTo: 'components.externalLinks.error.invalidAppliesTo',
    invalidTimePadding: 'components.externalLinks.error.invalidTimePadding',
    instancesRequired: 'components.externalLinks.error.instancesRequired',
    unknownInstance: 'components.externalLinks.error.unknownInstance',
};

function translateCode(code: ExternalLinkErrorCode, values: Record<string, string | number> | undefined, t: Translate): string {
    // Braces mark interpolations in translations, so the placeholder brings its own.
    if (code === 'unknownPlaceholder') {
        return t(ERROR_KEYS[code], { placeholder: `{{${values?.placeholder ?? ''}}}` });
    }
    return t(ERROR_KEYS[code], values);
}

/** A link error in the user's language: a check made here, or the server's answer. */
export function translateExternalLinkError(error: unknown, t: Translate): string {
    if (error instanceof ExternalLinkValidationError) return translateCode(error.code, error.values, t);
    if (error instanceof ExternalLinkRequestError && error.code) return translateCode(error.code, error.values, t);
    return error instanceof Error ? error.message : String(error);
}

function usableAddress(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    return trimmed && !isUnspecifiedSourceAddress(trimmed) ? trimmed : undefined;
}

function optionalText(value: unknown): string | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (typeof value !== 'string') return undefined;
    return value.trim() || undefined;
}

function isFullAlert(alert: SlimAlert | AlertRecord): alert is AlertRecord {
    return 'events' in alert || 'start_at' in alert;
}

/**
 * The values an alert gives its links. A session of several alerts covers all of them: its time
 * range runs from when the first alert started to when the last one ended, and values that differ
 * between them stay empty.
 */
export function alertExternalLinkRecord(alert: SlimAlert | AlertRecord, session?: AlertSession): ExternalLinkRecord {
    const source = alert.source ?? undefined;
    const ip = usableAddress(source?.ip);
    const range = usableAddress(source?.range);
    const grouped = session !== undefined && session.alert_count > 1;
    const start = grouped ? session.first_seen : isFullAlert(alert) ? (alert.start_at || alert.created_at) : alert.created_at;
    const stop = grouped ? (session.ended_at || session.last_seen) : (typeof alert.stop_at === 'string' ? alert.stop_at : undefined);
    const sameScenario = !grouped || session.scenario_count === 1;
    const sameTarget = !grouped || session.target_count <= 1;

    return {
        type: 'alert',
        instanceId: alert.instance_id,
        start,
        stop,
        values: {
            ip,
            range,
            value: usableAddress(source?.value) ?? ip ?? range,
            scope: optionalText(source?.scope),
            country: optionalText(source?.cn),
            as_number: optionalText(source?.as_number),
            as_name: optionalText(source?.as_name),
            scenario: sameScenario ? optionalText(alert.scenario) : undefined,
            target: sameTarget ? optionalText(alert.target) : undefined,
            // A session names a machine only when all of its alerts share it.
            machine: grouped ? optionalText(session.machine) : resolveMachineName(alert),
            instance: optionalText(alert.instance_id),
            instance_name: optionalText(alert.instance_name),
            alert_id: grouped ? undefined : optionalText(alert.id),
        },
    };
}

/** The values a decision gives its links; its time range is when it was created. */
export function decisionExternalLinkRecord(decision: DecisionListItem): ExternalLinkRecord {
    const value = usableAddress(decision.value);
    const address = classifySourceValue(value);
    return {
        type: 'decision',
        instanceId: decision.instance_id,
        start: decision.created_at,
        stop: decision.created_at,
        values: {
            ip: address.ip,
            range: address.range,
            value,
            scope: address.scope,
            country: optionalText(decision.detail.country),
            as_name: optionalText(decision.detail.as),
            scenario: optionalText(decision.scenario),
            target: optionalText(decision.detail.target),
            machine: resolveMachineName({ machine_id: decision.machine_id, machine_alias: decision.machine_alias ?? decision.machine }),
            instance: optionalText(decision.instance_id),
            instance_name: optionalText(decision.instance_name),
            alert_id: optionalText(decision.detail.alert_id),
            decision_id: optionalText(decision.id),
        },
    };
}

/** The links a record offers, kept stable while neither the links nor the record change. */
export function useResolvedExternalLinks(links: readonly ExternalLink[], record: ExternalLinkRecord | null): ResolvedExternalLink[] {
    return useMemo(() => (record ? resolveExternalLinks(links, record) : []), [links, record]);
}

export { resolveExternalLinks };
export type { ExternalLink, ExternalLinkInput, ResolvedExternalLink };
