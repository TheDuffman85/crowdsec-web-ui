import { afterEach, describe, expect, test, vi } from 'vitest';
import ar from '../../locales/ar.json';
import de from '../../locales/de.json';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import fr from '../../locales/fr.json';
import hi from '../../locales/hi.json';
import it from '../../locales/it.json';
import ja from '../../locales/ja.json';
import ko from '../../locales/ko.json';
import ptPT from '../../locales/pt-PT.json';
import pt from '../../locales/pt.json';
import ru from '../../locales/ru.json';
import zhTW from '../../locales/zh-TW.json';
import zh from '../../locales/zh.json';
import type { AlertRecord, AlertSession, DecisionListItem, SlimAlert } from '../../types';
import { EXTERNAL_LINK_PLACEHOLDERS, ExternalLinkValidationError, type ExternalLink } from '../../../../shared/external-links';
import {
    ExternalLinkRequestError,
    alertExternalLinkRecord,
    createExternalLink,
    decisionExternalLinkRecord,
    deleteExternalLink,
    inspectionExternalLinkRecord,
    instanceExternalLinkRecord,
    refreshExternalLinks,
    reorderExternalLinks,
    resetExternalLinksCache,
    setExternalLinkEnabled,
    translateExternalLinkError,
    useExternalLinks,
    useExternalLinksState,
    useScenarioExternalLinks,
} from '../externalLinks';
import { act, renderHook } from '@testing-library/react';

const slimAlert: SlimAlert = {
    id: 7,
    instance_id: 'alpha',
    instance_name: 'Customer A',
    created_at: '2026-03-23T10:00:00.000Z',
    stop_at: '2026-03-23T10:02:00.000Z',
    scenario: 'crowdsecurity/ssh-bf',
    machine_id: 'machine-1',
    machine_alias: 'host-a',
    source: { ip: '192.0.2.1', value: '192.0.2.1', scope: 'Ip', cn: 'DE', as_name: 'Example', as_number: '64496' },
    target: 'ssh',
    meta_search: '',
    decisions: [],
};

describe('alertExternalLinkRecord', () => {
    test('takes the values and time range of a listed alert', () => {
        expect(alertExternalLinkRecord(slimAlert)).toEqual({
            instanceId: 'alpha',
            start: '2026-03-23T10:00:00.000Z',
            stop: '2026-03-23T10:02:00.000Z',
            values: {
                ip: '192.0.2.1',
                range: undefined,
                value: '192.0.2.1',
                scope: 'Ip',
                country: 'DE',
                as_number: '64496',
                as_name: 'Example',
                latitude: undefined,
                longitude: undefined,
                scenario: 'crowdsecurity/ssh-bf',
                scenario_author: 'crowdsecurity',
                scenario_name: 'ssh-bf',
                hub_type: 'scenarios',
                target: 'ssh',
                machine: 'host-a',
                instance: 'alpha',
                instance_name: 'Customer A',
                alert_id: '7',
            },
        });
    });

    test('starts the range of a full alert at its first event', () => {
        const alert: AlertRecord = { ...slimAlert, decisions: [], created_at: '2026-03-23T10:05:00.000Z', start_at: '2026-03-23T09:58:00.000Z', events: [] };
        expect(alertExternalLinkRecord(alert).start).toBe('2026-03-23T09:58:00.000Z');
    });

    test('leaves out placeholder addresses', () => {
        const values = alertExternalLinkRecord({ ...slimAlert, source: { ip: '0.0.0.0', value: '0.0.0.0', range: '192.0.2.0/24' } }).values;
        expect(values.ip).toBeUndefined();
        expect(values.value).toBe('192.0.2.0/24');
    });

    test('takes the IP address from the value and passes on coordinates', () => {
        const { values } = alertExternalLinkRecord({ ...slimAlert, source: { value: '192.0.2.9', latitude: 52.5, longitude: '13.4' } });
        expect(values).toMatchObject({ ip: '192.0.2.9', latitude: '52.5', longitude: '13.4' });
    });

    const session: AlertSession = {
        key: 'session',
        alert_count: 3,
        first_seen: '2026-03-23T08:00:00.000Z',
        last_seen: '2026-03-23T10:00:00.000Z',
        ended_at: '2026-03-23T10:20:00.000Z',
        machine: null,
        scenario_groups: [],
        scenario_count: 2,
        targets: [],
        target_count: 2,
        decision_summary_partial: false,
        decision_alert_ids: [],
        latest: slimAlert,
    };

    test('spans a session of several alerts and leaves out values they do not share', () => {
        const record = alertExternalLinkRecord(slimAlert, session);
        expect(record.start).toBe('2026-03-23T08:00:00.000Z');
        // Until the last alert ended, which can be after the newest one started.
        expect(record.stop).toBe('2026-03-23T10:20:00.000Z');
        expect(record.values).toMatchObject({ ip: '192.0.2.1', alert_id: undefined, scenario: undefined, target: undefined, machine: undefined });
    });

    test('names the machine of a session only when all of its alerts share it', () => {
        expect(alertExternalLinkRecord(slimAlert, { ...session, machine: 'host-a' }).values.machine).toBe('host-a');
        // A session from a server without the field names no machine and ends with its newest alert.
        const { ended_at: _endedAt, machine: _machine, ...older } = session;
        const record = alertExternalLinkRecord(slimAlert, older);
        expect(record.values.machine).toBeUndefined();
        expect(record.stop).toBe('2026-03-23T10:00:00.000Z');
    });
});

describe('coordinates of an alert', () => {
    const coordinates = (latitude: unknown, longitude: unknown) => {
        const { values } = alertExternalLinkRecord({ ...slimAlert, source: { ...slimAlert.source, latitude, longitude } } as SlimAlert);
        return [values.latitude, values.longitude];
    };

    test('leaves out an unknown position but keeps a single zero', () => {
        expect(coordinates(0, 0)).toEqual([undefined, undefined]);
        expect(coordinates('0', '0')).toEqual([undefined, undefined]);
        expect(coordinates(51.5, undefined)).toEqual([undefined, undefined]);
        expect(coordinates(0, 6.6)).toEqual(['0', '6.6']);
        expect(coordinates(51.5, 0)).toEqual(['51.5', '0']);
    });
});

describe('decisionExternalLinkRecord', () => {
    const decision: DecisionListItem = {
        id: 42,
        instance_id: 'beta',
        instance_name: 'Customer B',
        created_at: '2026-03-23T10:00:00.000Z',
        machine: 'host-b',
        scenario: 'crowdsecurity/http-probing',
        value: '2001:db8::/48',
        expired: false,
        is_duplicate: false,
        detail: { origin: 'crowdsec', country: 'FR', as: 'OVH', alert_id: 9, target: 'www.example.com' },
    };

    test('takes the values of a decision and classifies its value', () => {
        expect(decisionExternalLinkRecord(decision)).toEqual({
            instanceId: 'beta',
            start: '2026-03-23T10:00:00.000Z',
            stop: '2026-03-23T10:00:00.000Z',
            values: {
                ip: undefined,
                range: '2001:db8::/48',
                value: '2001:db8::/48',
                scope: 'Range',
                country: 'FR',
                as_name: 'OVH',
                scenario: 'crowdsecurity/http-probing',
                scenario_author: 'crowdsecurity',
                scenario_name: 'http-probing',
                hub_type: 'scenarios',
                target: 'www.example.com',
                machine: 'host-b',
                instance: 'beta',
                instance_name: 'Customer B',
                alert_id: '9',
                decision_id: '42',
            },
        });
    });
});

describe('records of several instances', () => {
    const inspected = (id: string) => ({
        instance_id: id, instance_name: id.toUpperCase(), synced_through: null, incomplete: false,
        allowlist: { status: 'unsupported' as const, allowlisted: false }, decisions: [],
    });

    test('names the instance of an inspection only when there is one', () => {
        expect(inspectionExternalLinkRecord({ ip: '192.0.2.1', instances: [inspected('alpha')] })).toEqual({
            instanceId: 'alpha',
            values: { ip: '192.0.2.1', value: '192.0.2.1', scope: 'Ip', instance: 'alpha', instance_name: 'ALPHA' },
        });
        expect(inspectionExternalLinkRecord({ ip: '192.0.2.1', instances: [inspected('alpha'), inspected('beta')] }))
            .toEqual({ values: { ip: '192.0.2.1', value: '192.0.2.1', scope: 'Ip' } });
    });

    test('names the selected instance of totals', () => {
        const instances = [{ id: 'alpha', name: 'Customer A' }, { id: 'beta', name: 'Customer B' }];
        const alpha = { instanceId: 'alpha', values: { instance: 'alpha', instance_name: 'Customer A' } };
        expect(instanceExternalLinkRecord('all', instances)).toEqual({ values: {} });
        expect(instanceExternalLinkRecord('alpha', instances)).toEqual(alpha);
        // The only visible instance is never selected, since there is no menu for it.
        expect(instanceExternalLinkRecord('all', instances.slice(0, 1))).toEqual(alpha);
        // Before the instances are known.
        expect(instanceExternalLinkRecord('all', [])).toEqual({ values: {} });
        expect(instanceExternalLinkRecord('alpha', [])).toEqual({ instanceId: 'alpha', values: { instance: 'alpha' } });
    });
});

describe('external link store', () => {
    const stored = (id: string, ...places: ExternalLink['places']): ExternalLink => ({
        id,
        name: id,
        url: 'https://example.com/{{ip}}',
        description: null,
        places,
        time_padding_minutes: 0,
        instance_ids: null,
        enabled: true,
        created_at: '',
        updated_at: '',
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        resetExternalLinksCache();
    });

    test('lists the links of several scenarios once each, named by scenario', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({
            links: [{ ...stored('hub', 'scenario'), url: 'https://example.com/{{instance}}/{{scenario_name}}', description: 'Hub' }],
        })));
        const record = { values: { instance: 'alpha' } };
        const several = renderHook(() => useScenarioExternalLinks(['a/one', 'a/two', 'a/one', ''], record));
        const single = renderHook(() => useScenarioExternalLinks(['a/one'], record));
        await act(() => refreshExternalLinks());
        expect(several.result.current.map(({ url, description }) => [url, description])).toEqual([
            ['https://example.com/alpha/one', 'a/one'],
            ['https://example.com/alpha/two', 'a/two'],
        ]);
        expect(single.result.current.map(({ url, description }) => [url, description])).toEqual([['https://example.com/alpha/one', 'Hub']]);
    });

    test('lists a link once when it opens the same page for several scenarios', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({
            links: [
                { ...stored('ip', 'scenario'), description: 'Address lookup' },
                { ...stored('other', 'scenario'), description: null },
                { ...stored('author', 'scenario'), url: 'https://example.com/{{scenario_author}}' },
            ],
        })));
        const { result } = renderHook(() => useScenarioExternalLinks(['a/one', 'a/two', 'b/three'], { values: { ip: '192.0.2.1' } }));
        await act(() => refreshExternalLinks());
        // Two configured links stay apart even when they open the same page.
        expect(result.current.map(({ name, url, description }) => [name, url, description])).toEqual([
            ['ip', 'https://example.com/192.0.2.1', 'Address lookup'],
            ['other', 'https://example.com/192.0.2.1', null],
            ['author', 'https://example.com/a', 'a/one, a/two'],
            ['author', 'https://example.com/b', 'b/three'],
        ]);
        expect(new Set(result.current.map(({ id }) => id)).size).toBe(4);
    });

    test('gives each page the links offered on its records', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({
            links: [stored('both', 'alerts', 'decisions'), stored('alerts', 'alerts'), stored('decisions', 'decisions')],
        })));
        const alerts = renderHook(() => useExternalLinks('alerts'));
        const decisions = renderHook(() => useExternalLinks('decisions'));
        await act(() => refreshExternalLinks());
        expect(alerts.result.current.map((link) => link.id)).toEqual(['both', 'alerts']);
        expect(decisions.result.current.map((link) => link.id)).toEqual(['both', 'decisions']);
        alerts.unmount();
        decisions.unmount();
    });

    test('drops a load that was still running when the links were forgotten', async () => {
        let answer: (response: Response) => void = () => undefined;
        const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
        vi.stubGlobal('fetch', fetchMock);
        void refreshExternalLinks();

        resetExternalLinksCache();
        // The next user starts a load of their own rather than sharing the old one.
        const nextUser = refreshExternalLinks();
        expect(fetchMock).toHaveBeenCalledTimes(2);
        const answerNextUser = answer;

        await act(async () => {
            answerNextUser(Response.json({ links: [stored('mine', 'alerts')] }));
            await nextUser;
        });
        const { result, unmount } = renderHook(() => useExternalLinks('alerts'));
        expect(result.current.map((link) => link.id)).toEqual(['mine']);
        unmount();
    });

    test('ignores the answer of a load started before the links were forgotten', async () => {
        let answer: (response: Response) => void = () => undefined;
        vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
        const previousUser = refreshExternalLinks();
        resetExternalLinksCache();

        answer(Response.json({ links: [stored('theirs', 'alerts')] }));
        expect(await previousUser).toBe(false);
        vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
        const { result, unmount } = renderHook(() => useExternalLinks('alerts'));
        expect(result.current).toEqual([]);
        unmount();
    });

    test('keeps a deletion when a load started before it answers afterwards', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ links: [stored('kept', 'alerts'), stored('gone', 'alerts')] })));
        await refreshExternalLinks();

        let answerLoad: (response: Response) => void = () => undefined;
        vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answerLoad = resolve; })));
        const staleLoad = refreshExternalLinks();
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ success: true })));
        await deleteExternalLink('gone');

        answerLoad(Response.json({ links: [stored('kept', 'alerts'), stored('gone', 'alerts')] }));
        expect(await staleLoad).toBe(false);
        // The next page to open loads afresh instead of sharing the stale load.
        const freshLoad = vi.fn(() => new Promise<Response>(() => undefined));
        vi.stubGlobal('fetch', freshLoad);
        const { result, unmount } = renderHook(() => useExternalLinks('alerts'));
        expect(freshLoad).toHaveBeenCalledTimes(1);
        expect(result.current.map((link) => link.id)).toEqual(['kept']);
        unmount();
    });

    test('sends overlapping changes one after another, so an older answer cannot undo a newer change', async () => {
        const first = stored('first', 'alerts');
        const second = stored('second', 'alerts');
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ links: [first, second] })));
        await refreshExternalLinks();

        const answers: ((response: Response) => void)[] = [];
        const fetchMock = vi.fn((_input: RequestInfo | URL) => new Promise<Response>((resolve) => { answers.push(resolve); }));
        vi.stubGlobal('fetch', fetchMock);
        const reordered = reorderExternalLinks(['second', 'first']);
        const disabled = setExternalLinkEnabled('first', false);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        expect(String(fetchMock.mock.calls[0][0])).toContain('/order');

        answers[0](Response.json({ links: [second, first] }));
        await reordered;
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
        answers[1](Response.json({ ...first, enabled: false }));
        await disabled;

        vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
        const { result, unmount } = renderHook(() => useExternalLinksState());
        expect(result.current.links.map(({ id, enabled }) => [id, enabled])).toEqual([['second', true], ['first', false]]);
        unmount();
    });

    test('sends the next change after one failed', async () => {
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(Response.json({ error: 'The links changed meanwhile' }, { status: 409 }))
            .mockResolvedValueOnce(Response.json({ success: true }));
        vi.stubGlobal('fetch', fetchMock);
        const reordered = reorderExternalLinks(['gone']);
        const deleted = deleteExternalLink('gone');
        await expect(reordered).rejects.toThrow('The links changed meanwhile');
        await expect(deleted).resolves.toBeUndefined();
    });

    test('does not send a waiting change once another user may have signed in', async () => {
        const fetchMock = vi.fn(() => new Promise<Response>(() => undefined));
        vi.stubGlobal('fetch', fetchMock);
        void setExternalLinkEnabled('first', false);
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
        let answer: (response: Response) => void = () => undefined;
        resetExternalLinksCache();
        fetchMock.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
        const running = setExternalLinkEnabled('first', true);
        const waiting = deleteExternalLink('first');
        await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

        resetExternalLinksCache();
        answer(Response.json(stored('first', 'alerts')));
        await running;
        await expect(waiting).rejects.toThrow('The session ended');
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    test('leaves the next user\'s links alone when a change is answered after the links were forgotten', async () => {
        let answer: (response: Response) => void = () => undefined;
        vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
        const created = createExternalLink({ name: 'theirs', url: 'https://example.com/{{ip}}' } as Parameters<typeof createExternalLink>[0]);
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
        resetExternalLinksCache();

        answer(Response.json(stored('theirs', 'alerts')));
        await created;
        vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
        const { result, unmount } = renderHook(() => useExternalLinks('alerts'));
        expect(result.current).toEqual([]);
        unmount();
    });
});

describe('translateExternalLinkError', () => {
    const t = (key: string, values?: Record<string, string | number>) => `${key}:${JSON.stringify(values ?? {})}`;

    test('translates checks made here and the server answers', () => {
        expect(translateExternalLinkError(new ExternalLinkValidationError('nameTooLong', { max: 60 }), t))
            .toBe('components.externalLinks.error.nameTooLong:{"max":60}');
        expect(translateExternalLinkError(new ExternalLinkRequestError('bad', 'unknownPlaceholder', { placeholder: 'host' }), t))
            .toBe('components.externalLinks.error.unknownPlaceholder:{"placeholder":"{{host}}"}');
        expect(translateExternalLinkError(new ExternalLinkRequestError('Server said no'), t)).toBe('Server said no');
    });
});

describe('external link locales', () => {
    const keys = Object.keys(en).filter((key) => key.startsWith('components.externalLinks.') || key === 'pages.settings.externalLinks');
    const placeholders = (value: string) => (value.match(/\{\w+\}/g) || []).sort();

    test('describe every placeholder in English', () => {
        for (const placeholder of EXTERNAL_LINK_PLACEHOLDERS) {
            expect(keys).toContain(`components.externalLinks.placeholder.${placeholder}`);
        }
    });

    test.each(Object.entries({ ar, de, es, fr, hi, it, ja, ko, pt, 'pt-PT': ptPT, ru, zh, 'zh-TW': zhTW }))('%s contains every key and placeholder', (_language, locale) => {
        const translations = locale as Record<string, string>;
        for (const key of keys) {
            expect(translations[key], key).toBeTruthy();
            expect(placeholders(translations[key]), key).toEqual(placeholders((en as Record<string, string>)[key]));
        }
    });
});
