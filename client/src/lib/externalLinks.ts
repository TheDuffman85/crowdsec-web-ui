import { useEffect, useMemo, useSyncExternalStore } from 'react';
import type { AlertRecord, AlertSession, DecisionListItem, IpInspection, SlimAlert } from '../types';
import type { InstanceSummary } from '../../../shared/contracts';
import { resolveMachineName } from '../../../shared/machine';
import { hasKnownCoordinates, isUnspecifiedSourceAddress } from '../../../shared/source';
import {
    ExternalLinkValidationError,
    classifySourceValue,
    isExternalLinkErrorCode,
    resolveExternalLinks,
    scenarioLinkValues,
    type ExternalLink,
    type ExternalLinkErrorCode,
    type ExternalLinkInput,
    type ExternalLinkPlace,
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
// Settles when every change made so far has been answered.
let changes: Promise<unknown> = Promise.resolve();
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
    changes = Promise.resolve();
    setState({ links: [], loaded: false });
}

/** Loads the links again when the calling page opens. Every page that shows links calls this once. */
export function useRefreshExternalLinks(): void {
    useEffect(() => {
        void refreshExternalLinks();
    }, []);
}

/** The configured links and whether they have loaded, loaded again when the calling page opens. */
export function useExternalLinksState(): ExternalLinksState {
    useRefreshExternalLinks();
    return useSyncExternalStore(subscribe, () => state, () => state);
}

/** The links offered in a place, loaded when the calling page opens. */
export function useExternalLinks(place: ExternalLinkPlace): ExternalLink[] {
    const { links } = useExternalLinksState();
    return useMemo(() => links.filter((link) => link.enabled && link.places.includes(place)), [links, place]);
}

/**
 * The links a record offers in a place. Reads the links its page loaded without loading them, so
 * components repeated in many rows can use it. Empty without a record.
 */
export function useResolvedExternalLinks(place: ExternalLinkPlace, record: ExternalLinkRecord | null): ResolvedExternalLink[] {
    const { links } = useSyncExternalStore(subscribe, () => state, () => state);
    return record ? resolveExternalLinks(links, place, record) : [];
}

/**
 * The links offered on several scenarios of one record, for places with room for a single control.
 * A link that opens the same page for several scenarios is listed once; one that does not open the
 * same page for all of them is described by the scenarios it is for.
 */
export function useScenarioExternalLinks(scenarios: readonly string[], record?: ExternalLinkRecord): ResolvedExternalLink[] {
    const { links } = useSyncExternalStore(subscribe, () => state, () => state);
    const names = [...new Set(scenarios.filter(Boolean))];
    const destinations = new Map<string, { link: ResolvedExternalLink; scenarios: string[] }>();
    for (const name of names) {
        for (const link of resolveExternalLinks(links, 'scenario', scenarioExternalLinkRecord(name, record))) {
            const id = `${link.id}:${link.url}`;
            const destination = destinations.get(id);
            if (destination) destination.scenarios.push(name);
            else destinations.set(id, { link: { ...link, id }, scenarios: [name] });
        }
    }
    return [...destinations.values()].map(({ link, scenarios: covered }) => (
        covered.length === names.length ? link : { ...link, description: covered.join(', ') }
    ));
}

/**
 * Sends a change and applies its answer to the links. Loads still running began before the change
 * was made and may answer with the links as they were, so they are ignored and the next one starts fresh.
 * Changes are sent one after another: answers out of order would bring back what a later change replaced.
 */
function change<T>(send: () => Promise<T>, apply: (result: T) => ExternalLink[]): Promise<T> {
    const changeSession = session;
    const run = changes.then(async () => {
        // It must not be made in the name of the user who signed in since.
        if (changeSession !== session) throw new ExternalLinkRequestError('The session ended before the change was sent');
        const result = await send();
        if (changeSession === session) {
            generation += 1;
            loadPromise = null;
            setCachedLinks(apply(result));
        }
        return result;
    });
    // A failed change does not hold up the next one.
    changes = run.catch(() => undefined);
    return run;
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

export function setExternalLinkEnabled(id: string, enabled: boolean): Promise<ExternalLink> {
    return change(
        () => request<ExternalLink>(`/${encodeURIComponent(id)}/enabled`, jsonInit('PUT', { enabled })),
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
    invalidPlaces: 'components.externalLinks.error.invalidPlaces',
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

/** The values an inspected IP address gives its links. It has no time range. */
export function inspectionExternalLinkRecord(inspection: IpInspection): ExternalLinkRecord {
    // Results of several instances belong to none of them in particular.
    const instance = inspection.instances.length === 1 ? inspection.instances[0] : undefined;
    return {
        instanceId: instance?.instance_id,
        values: {
            ip: inspection.ip,
            value: inspection.ip,
            scope: 'Ip',
            instance: instance?.instance_id,
            instance_name: instance?.instance_name,
        },
    };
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
 * What totals give their links: the instance they cover, or none when they cover several. The
 * only visible instance counts as selected, since the instance menu is hidden then.
 */
export function instanceExternalLinkRecord(selected: string, instances: readonly Pick<InstanceSummary, 'id' | 'name'>[]): ExternalLinkRecord {
    const instanceId = selected !== 'all' ? selected : instances.length === 1 ? instances[0].id : undefined;
    if (instanceId === undefined) return { values: {} };
    return {
        instanceId,
        values: { instance: instanceId, instance_name: instances.find(({ id }) => id === instanceId)?.name },
    };
}

/** What a scenario gives its links, with the values of the record it belongs to. */
export function scenarioExternalLinkRecord(name: string, record?: ExternalLinkRecord): ExternalLinkRecord {
    return { ...record, values: { ...record?.values, ...scenarioLinkValues(name) } };
}

/**
 * The values an alert gives its links. A session of several alerts covers all of them: its time
 * range runs from when the first alert started to when the last one ended, and values that differ
 * between them stay empty.
 */
export function alertExternalLinkRecord(alert: SlimAlert | AlertRecord, session?: AlertSession): ExternalLinkRecord {
    const source = alert.source ?? undefined;
    const sourceValue = usableAddress(source?.value);
    const ip = usableAddress(source?.ip) ?? classifySourceValue(sourceValue).ip;
    const range = usableAddress(source?.range);
    const grouped = session !== undefined && session.alert_count > 1;
    const start = grouped ? session.first_seen : isFullAlert(alert) ? (alert.start_at || alert.created_at) : alert.created_at;
    const stop = grouped ? (session.ended_at || session.last_seen) : (typeof alert.stop_at === 'string' ? alert.stop_at : undefined);
    const sameScenario = !grouped || session.scenario_count === 1;
    const located = hasKnownCoordinates(source?.latitude, source?.longitude);
    const sameTarget = !grouped || session.target_count <= 1;

    return {
        instanceId: alert.instance_id,
        start,
        stop,
        values: {
            ip,
            range,
            value: sourceValue ?? ip ?? range,
            scope: optionalText(source?.scope),
            country: optionalText(source?.cn),
            as_number: optionalText(source?.as_number),
            as_name: optionalText(source?.as_name),
            latitude: located ? optionalText(source?.latitude) : undefined,
            longitude: located ? optionalText(source?.longitude) : undefined,
            ...scenarioLinkValues(sameScenario ? alert.scenario : undefined),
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
            ...scenarioLinkValues(decision.scenario),
            target: optionalText(decision.detail.target),
            machine: resolveMachineName({ machine_id: decision.machine_id, machine_alias: decision.machine_alias ?? decision.machine }),
            instance: optionalText(decision.instance_id),
            instance_name: optionalText(decision.instance_name),
            alert_id: optionalText(decision.detail.alert_id),
            decision_id: optionalText(decision.id),
        },
    };
}

export { resolveExternalLinks };
export type { ExternalLink, ExternalLinkInput, ExternalLinkRecord, ResolvedExternalLink };
