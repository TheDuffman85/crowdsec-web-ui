import { describe, expect, test } from 'vitest';
import type { DecisionListItem, SlimAlert } from '../../../shared/contracts';
import {
  analyzeSearchQuery,
  compileAlertSearch,
  compileDecisionSearch,
  getSearchDateRange,
  getSearchFacetSelection,
  getSearchHelpDefinition,
  removeSearchField,
  replaceSearchFacetSelection,
  replaceSearchDateRange,
  serializeSearchNode,
} from '../../../shared/search';

const baseAlert: SlimAlert = {
  id: 1,
  created_at: '2026-03-24T10:00:00.000Z',
  scenario: 'crowdsecurity/ssh-bf',
  kind: 'crowdsec',
  message: 'SSH brute force detected',
  machine_id: 'machine-1',
  machine_alias: 'host-a',
  source: {
    ip: '1.2.3.4',
    value: '1.2.3.4',
    cn: 'DE',
    region: 'State of Berlin',
    city: 'Berlin',
    as_name: 'Hetzner',
  },
  target: 'ssh',
  meta_search: 'ssh brute force',
  decisions: [
    { id: 10, value: '1.2.3.4', type: 'ban', origin: 'manual', simulated: false },
    { id: 11, value: '1.2.3.4', type: 'ban', origin: 'CAPI', simulated: false },
  ],
  simulated: false,
};

const baseDecision: DecisionListItem = {
  id: 10,
  created_at: '2026-03-24T10:00:00.000Z',
  machine: 'host-a',
  machine_id: 'machine-1',
  kind: 'crowdsec',
  machine_alias: 'host-a',
  value: '1.2.3.4',
  expired: false,
  is_duplicate: false,
  simulated: false,
  detail: {
    origin: 'manual',
    type: 'ban',
    reason: 'crowdsecurity/ssh-bf',
    action: 'ban',
    country: 'DE',
    region: 'State of Berlin',
    city: 'Berlin',
    as: 'Hetzner',
    duration: '4h',
    alert_id: 123,
    target: 'ssh',
  },
};

const secondAlert: SlimAlert = {
  ...baseAlert,
  id: 2,
  created_at: '2026-03-25T12:00:00.000Z',
  scenario: 'crowdsecurity/nginx-bf',
  source: {
    ip: '5.6.7.8',
    value: '5.6.7.8',
    cn: 'US',
    as_name: 'AWS',
  },
  target: 'nginx',
  meta_search: 'nginx brute force',
};

const secondDecision: DecisionListItem = {
  ...baseDecision,
  id: 20,
  created_at: '2026-03-25T12:00:00.000Z',
  value: '5.6.7.8',
  simulated: true,
  detail: {
    ...baseDecision.detail,
    reason: 'crowdsecurity/nginx-bf',
    country: 'US',
    region: 'New York',
    city: 'New York City',
    as: 'AWS',
    alert_id: 456,
    target: 'nginx',
  },
};

const swedenAlert: SlimAlert = {
  ...baseAlert,
  id: 3,
  source: {
    ...baseAlert.source,
    cn: 'SE',
  },
};

const swedenDecision: DecisionListItem = {
  ...baseDecision,
  id: 30,
  detail: {
    ...baseDecision.detail,
    country: 'SE',
  },
};

describe('shared search compiler', () => {
  test('preserves free-text search for alerts', () => {
    const compiled = compileAlertSearch('ssh hetzner');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate(baseAlert)).toBe(true);
    expect(compiled.predicate({ ...baseAlert, source: { ...baseAlert.source, as_name: 'AWS' } })).toBe(false);
  });

  test('free text includes secondary targets, machine names, origins, country names and CIDRs', () => {
    const alert = { ...baseAlert, targets: ['ssh', 'console'] };
    const decision = { ...baseDecision, detail: { ...baseDecision.detail, targets: ['ssh', 'console'] } };
    for (const query of ['CONSOLE', 'host-a', 'machine-1', 'manual', 'Germany', '1.2.3.0/24', 'live']) {
      const alerts = compileAlertSearch(query);
      const decisions = compileDecisionSearch(query);
      expect(alerts.ok && alerts.predicate(alert), query).toBe(true);
      expect(decisions.ok && decisions.predicate(decision), query).toBe(true);
    }

    const fromSecondOrigin = compileAlertSearch('capi');
    expect(fromSecondOrigin.ok && fromSecondOrigin.predicate(alert)).toBe(true);
    const machine = compileDecisionSearch('resolved-name');
    expect(machine.ok && machine.predicate({ ...decision, machine: 'resolved-name' })).toBe(true);
  });

  test('supports grouped field expressions and negation for alerts', () => {
    const compiled = compileAlertSearch('origin:(manual OR CAPI) AND -sim:simulated', {
      originEnabled: true,
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate(baseAlert)).toBe(true);
    expect(compiled.predicate({ ...baseAlert, simulated: true })).toBe(false);
  });

  test('treats blocklist placeholder sources as an empty IP that still matches by address', () => {
    const empty = compileAlertSearch('ip:""');
    const placeholder = compileAlertSearch('ip:0.0.0.0');
    const blocklistAlert = { ...baseAlert, source: { ...baseAlert.source, ip: '0.0.0.0', value: '0.0.0.0' } };

    expect(empty.ok && empty.predicate(blocklistAlert)).toBe(true);
    expect(empty.ok && empty.predicate(baseAlert)).toBe(false);
    expect(placeholder.ok && placeholder.predicate(blocklistAlert)).toBe(true);
    expect(placeholder.ok && placeholder.predicate(baseAlert)).toBe(false);
  });

  test('matches alert kinds with broad, exact, empty, and free-text searches', () => {
    const broad = compileAlertSearch('kind:WAF');
    const exact = compileAlertSearch('kind=waf');
    const empty = compileAlertSearch('kind:""');
    const freeText = compileAlertSearch('waf');
    const wafAlert = { ...baseAlert, kind: 'waf' };
    const legacyAlert = { ...baseAlert, kind: undefined };

    expect(broad.ok && broad.predicate(wafAlert)).toBe(true);
    expect(exact.ok && exact.predicate(wafAlert)).toBe(true);
    expect(exact.ok && exact.predicate(baseAlert)).toBe(false);
    expect(empty.ok && empty.predicate(legacyAlert)).toBe(true);
    expect(empty.ok && empty.predicate(wafAlert)).toBe(false);
    expect(freeText.ok && freeText.predicate(wafAlert)).toBe(true);
  });

  test('matches stable machine ids and every represented target', () => {
    const alertSearch = compileAlertSearch('machine=machine-1 AND target=admin.example.test', {
      machineEnabled: true,
    });
    const decisionSearch = compileDecisionSearch('machine=machine-1 AND target=admin.example.test', {
      machineEnabled: true,
    });
    const alert = {
      ...baseAlert,
      targets: ['api.example.test', 'admin.example.test'],
    };
    const decision = {
      ...baseDecision,
      detail: {
        ...baseDecision.detail,
        targets: ['api.example.test', 'admin.example.test'],
      },
    };

    expect(alertSearch.ok && alertSearch.predicate(alert)).toBe(true);
    expect(decisionSearch.ok && decisionSearch.predicate(decision)).toBe(true);
  });

  test('distinguishes broad and exact text field matches', () => {
    const broad = compileAlertSearch('scenario:crowdsecurity/ssh');
    const exact = compileAlertSearch('scenario=crowdsecurity/ssh');
    const exactFull = compileAlertSearch('scenario=crowdsecurity/ssh-bf');
    const notExact = compileAlertSearch('scenario<>crowdsecurity/ssh');

    expect(broad.ok && broad.predicate(baseAlert)).toBe(true);
    expect(exact.ok && exact.predicate(baseAlert)).toBe(false);
    expect(exactFull.ok && exactFull.predicate(baseAlert)).toBe(true);
    expect(notExact.ok && notExact.predicate(baseAlert)).toBe(true);
  });

  test('matches empty alert fields with quoted empty values', () => {
    const emptyOrigin = compileAlertSearch('origin:""', { originEnabled: true });
    const nonEmptyOrigin = compileAlertSearch('origin<>""', { originEnabled: true });
    const emptyTarget = compileAlertSearch('target:""');
    expect(emptyOrigin.ok).toBe(true);
    expect(nonEmptyOrigin.ok).toBe(true);
    expect(emptyTarget.ok).toBe(true);
    if (!emptyOrigin.ok || !nonEmptyOrigin.ok || !emptyTarget.ok) {
      return;
    }

    const alertWithoutOrigin = { ...baseAlert, decisions: [] };
    const alertWithoutTarget = { ...baseAlert, target: undefined };
    expect(emptyOrigin.predicate(alertWithoutOrigin)).toBe(true);
    expect(emptyOrigin.predicate(baseAlert)).toBe(false);
    expect(nonEmptyOrigin.predicate(baseAlert)).toBe(true);
    expect(nonEmptyOrigin.predicate(alertWithoutOrigin)).toBe(false);
    expect(emptyTarget.predicate(alertWithoutTarget)).toBe(true);
    expect(emptyTarget.predicate(baseAlert)).toBe(false);
  });

  test('matches related alert decision states and alerts without decisions', () => {
    const active = compileAlertSearch('decision:active');
    const empty = compileAlertSearch('decision:""');
    expect(active.ok).toBe(true);
    expect(empty.ok).toBe(true);
    if (!active.ok || !empty.ok) return;

    const alertWithoutDecisions = { ...baseAlert, decisions: [] };
    expect(active.predicate(baseAlert)).toBe(true);
    expect(active.predicate(alertWithoutDecisions)).toBe(false);
    expect(empty.predicate(alertWithoutDecisions)).toBe(true);
  });

  test('matches empty decision fields with quoted empty values', () => {
    const emptyOrigin = compileDecisionSearch('origin=""', { originEnabled: true });
    const nonEmptyOrigin = compileDecisionSearch('-origin:""', { originEnabled: true });
    expect(emptyOrigin.ok).toBe(true);
    expect(nonEmptyOrigin.ok).toBe(true);
    if (!emptyOrigin.ok || !nonEmptyOrigin.ok) {
      return;
    }

    const decisionWithoutOrigin = {
      ...baseDecision,
      detail: { ...baseDecision.detail, origin: '' },
    };
    expect(emptyOrigin.predicate(decisionWithoutOrigin)).toBe(true);
    expect(emptyOrigin.predicate(baseDecision)).toBe(false);
    expect(nonEmptyOrigin.predicate(baseDecision)).toBe(true);
    expect(nonEmptyOrigin.predicate(decisionWithoutOrigin)).toBe(false);
  });

  test('matches decisions by their linked alert kind', () => {
    const exactKind = compileDecisionSearch('kind=waf');
    const emptyKind = compileDecisionSearch('kind:""');
    expect(exactKind.ok).toBe(true);
    expect(emptyKind.ok).toBe(true);
    if (!exactKind.ok || !emptyKind.ok) return;

    expect(exactKind.predicate({ ...baseDecision, kind: 'waf' })).toBe(true);
    expect(exactKind.predicate(baseDecision)).toBe(false);
    expect(emptyKind.predicate({ ...baseDecision, kind: undefined })).toBe(true);
  });

  test('matches decisions by their linked alert message', () => {
    const broadMessage = compileDecisionSearch('message:scanner');
    const exactMessage = compileDecisionSearch('message="manual decision from web ui: noisy scanner"');
    const emptyMessage = compileDecisionSearch('message:""');
    expect(broadMessage.ok).toBe(true);
    expect(exactMessage.ok).toBe(true);
    expect(emptyMessage.ok).toBe(true);
    if (!broadMessage.ok || !exactMessage.ok || !emptyMessage.ok) return;

    const manualDecision = { ...baseDecision, message: 'Manual decision from Web UI: noisy scanner' };
    expect(broadMessage.predicate(manualDecision)).toBe(true);
    expect(broadMessage.predicate(baseDecision)).toBe(false);
    expect(exactMessage.predicate(manualDecision)).toBe(true);
    expect(exactMessage.predicate({ ...baseDecision, message: 'noisy scanner' })).toBe(false);
    expect(emptyMessage.predicate({ ...baseDecision, message: undefined })).toBe(true);
    expect(emptyMessage.predicate(manualDecision)).toBe(false);

    const freeText = compileDecisionSearch('"noisy scanner"');
    expect(freeText.ok).toBe(true);
    if (!freeText.ok) return;
    expect(freeText.predicate(manualDecision)).toBe(true);
    expect(freeText.predicate(baseDecision)).toBe(false);
  });

  test('supports simulation inequality without broadening invalid values', () => {
    const liveAlerts = compileAlertSearch('sim<>simulated');
    expect(liveAlerts.ok).toBe(true);
    if (!liveAlerts.ok) {
      return;
    }

    expect(liveAlerts.predicate(baseAlert)).toBe(true);
    expect(liveAlerts.predicate({ ...baseAlert, simulated: true })).toBe(false);

    const invalidSimulation = compileAlertSearch('sim<>simulatd');
    expect(invalidSimulation.ok).toBe(true);
    if (!invalidSimulation.ok) {
      return;
    }

    expect(invalidSimulation.predicate(baseAlert)).toBe(false);
    expect(invalidSimulation.predicate({ ...baseAlert, simulated: true })).toBe(false);
  });

  test('supports date comparison operators for alerts', () => {
    const compiled = compileAlertSearch('date>=2026-03-24 AND date<2026-03-25');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate(baseAlert)).toBe(true);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-03-23T23:59:59.000Z' })).toBe(false);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-03-25T00:00:00.000Z' })).toBe(false);
  });

  test('evaluates date-only comparisons in the supplied timezone for alerts', () => {
    const compiled = compileAlertSearch('date<=2026-07-05', {}, { timeZone: 'Europe/Berlin' });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-05T21:59:59.999Z' })).toBe(true);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-05T22:00:00.000Z' })).toBe(false);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-05T23:26:28.000Z' })).toBe(false);
  });

  test('keeps date boundaries separate for concurrent searches in different time zones', () => {
    const berlin = compileDecisionSearch('date=2026-03-29', {}, { timeZone: 'Europe/Berlin' });
    const utc = compileDecisionSearch('date=2026-03-29', {}, { timeZone: 'UTC' });
    if (!berlin.ok || !utc.ok) throw new Error('Expected valid date queries');
    const before = { ...baseDecision, created_at: '2026-03-28T23:00:00Z' };
    const after = { ...baseDecision, created_at: '2026-03-29T22:00:00Z' };
    expect(berlin.predicate(before)).toBe(true);
    expect(utc.predicate(before)).toBe(false);
    expect(utc.predicate(after)).toBe(true);
    expect(berlin.predicate(after)).toBe(false);
  });

  test('uses timezone-specific day lengths across DST boundaries', () => {
    const compiled = compileAlertSearch('date=2026-03-29', {}, { timeZone: 'Europe/Berlin' });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate({ ...baseAlert, created_at: '2026-03-28T22:59:59.999Z' })).toBe(false);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-03-28T23:00:00.000Z' })).toBe(true);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-03-29T21:59:59.999Z' })).toBe(true);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-03-29T22:00:00.000Z' })).toBe(false);
  });

  test('applies the local offset only to timestamps without an explicit timezone', () => {
    const compiled = compileAlertSearch(
      'date>=2026-07-05T00:15 AND date<=2026-07-04T23:30:00Z',
      {},
      { timezoneOffsetMinutes: -60 },
    );
    if (!compiled.ok) throw new Error(compiled.error.message);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-04T23:14:59.999Z' })).toBe(false);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-04T23:15:00.000Z' })).toBe(true);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-04T23:30:00.000Z' })).toBe(true);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-04T23:30:00.001Z' })).toBe(false);
  });

  test('supports dashboard hour date comparisons in the supplied timezone', () => {
    const compiled = compileAlertSearch('date>=2026-07-05T01 AND date<=2026-07-05T03', {}, { timeZone: 'Europe/Berlin' });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-04T22:59:59.999Z' })).toBe(false);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-04T23:00:00.000Z' })).toBe(true);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-05T01:59:59.999Z' })).toBe(true);
    expect(compiled.predicate({ ...baseAlert, created_at: '2026-07-05T02:00:00.000Z' })).toBe(false);
  });

  test('treats lowercase boolean keywords as operators when the query is clearly advanced', () => {
    const compiled = compileAlertSearch('origin:manual or country:us', {
      originEnabled: true,
    });
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate(baseAlert)).toBe(true);
    expect(compiled.predicate({ ...baseAlert, source: { ...baseAlert.source, cn: 'US' } })).toBe(true);
  });

  test('matches country codes exactly for alerts while keeping country-name matching broad', () => {
    const codeSearch = compileAlertSearch('country:DE');
    expect(codeSearch.ok).toBe(true);
    if (!codeSearch.ok) {
      return;
    }

    expect(codeSearch.predicate(baseAlert)).toBe(true);
    expect(codeSearch.predicate(swedenAlert)).toBe(false);

    const nameSearch = compileAlertSearch('country:germ');
    expect(nameSearch.ok).toBe(true);
    if (!nameSearch.ok) {
      return;
    }

    expect(nameSearch.predicate(baseAlert)).toBe(true);
    expect(nameSearch.predicate(swedenAlert)).toBe(false);
  });

  test('matches resolved city and region fields for alerts', () => {
    const compiled = compileAlertSearch('city:berl AND region:"state of berl"');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    expect(compiled.predicate(baseAlert)).toBe(true);
    expect(compiled.predicate(secondAlert)).toBe(false);
  });

  test('matches alert source IPs and ranges contained in an IPv4 CIDR search', () => {
    const compiled = compileAlertSearch('ip:10.0.0.0/24');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate({
      ...baseAlert,
      source: { value: '10.0.0.42' },
    })).toBe(true);
    expect(compiled.predicate({
      ...baseAlert,
      source: { range: '10.0.0.0/24' },
    })).toBe(true);
    expect(compiled.predicate({
      ...baseAlert,
      source: { range: '10.0.0.128/25' },
    })).toBe(true);
    expect(compiled.predicate({
      ...baseAlert,
      source: { value: '10.0.1.42' },
    })).toBe(false);
  });

  test('matches bare CIDR terms against alert and decision IP fields', () => {
    const alertSearch = compileAlertSearch('10.0.0.0/24');
    expect(alertSearch.ok).toBe(true);
    if (!alertSearch.ok) {
      return;
    }

    expect(alertSearch.predicate({ ...baseAlert, source: { ip: '10.0.0.42' } })).toBe(true);
    expect(alertSearch.predicate({ ...baseAlert, source: { ip: '10.0.1.42' } })).toBe(false);

    const decisionSearch = compileDecisionSearch('2001:db8::/32');
    expect(decisionSearch.ok).toBe(true);
    if (!decisionSearch.ok) {
      return;
    }

    expect(decisionSearch.predicate({ ...baseDecision, value: '2001:db8::42' })).toBe(true);
    expect(decisionSearch.predicate({ ...baseDecision, value: '2001:db9::42' })).toBe(false);
  });

  test('supports semantic decision fields', () => {
    const compiled = compileDecisionSearch('status:active AND action:ban AND alert:123 AND duplicate:false');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate(baseDecision)).toBe(true);
    expect(compiled.predicate({ ...baseDecision, expired: true })).toBe(false);
    expect(compiled.predicate({ ...baseDecision, is_duplicate: true })).toBe(false);
  });

  test('matches country codes exactly for decisions while keeping country-name matching broad', () => {
    const codeSearch = compileDecisionSearch('country:DE');
    expect(codeSearch.ok).toBe(true);
    if (!codeSearch.ok) {
      return;
    }

    expect(codeSearch.predicate(baseDecision)).toBe(true);
    expect(codeSearch.predicate(swedenDecision)).toBe(false);

    const nameSearch = compileDecisionSearch('country:germ');
    expect(nameSearch.ok).toBe(true);
    if (!nameSearch.ok) {
      return;
    }

    expect(nameSearch.predicate(baseDecision)).toBe(true);
    expect(nameSearch.predicate(swedenDecision)).toBe(false);
  });

  test('matches resolved city and region fields for decisions', () => {
    const compiled = compileDecisionSearch('city:berl AND region:"state of berl"');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    expect(compiled.predicate(baseDecision)).toBe(true);
    expect(compiled.predicate(secondDecision)).toBe(false);
  });

  test('matches decision IPs and ranges contained in IPv4 and IPv6 CIDR searches', () => {
    const ipv4Search = compileDecisionSearch('ip:10.0.0.0/24');
    expect(ipv4Search.ok).toBe(true);
    if (!ipv4Search.ok) {
      return;
    }

    expect(ipv4Search.predicate({ ...baseDecision, value: '10.0.0.42' })).toBe(true);
    expect(ipv4Search.predicate({ ...baseDecision, value: '10.0.0.0/24' })).toBe(true);
    expect(ipv4Search.predicate({ ...baseDecision, value: '10.0.0.128/25' })).toBe(true);
    expect(ipv4Search.predicate({ ...baseDecision, value: '10.0.1.42' })).toBe(false);

    const ipv6Search = compileDecisionSearch('ip:"2001:db8::/32"');
    expect(ipv6Search.ok).toBe(true);
    if (!ipv6Search.ok) {
      return;
    }

    expect(ipv6Search.predicate({ ...baseDecision, value: '2001:db8::42' })).toBe(true);
    expect(ipv6Search.predicate({ ...baseDecision, value: '2001:db8:1::/48' })).toBe(true);
    expect(ipv6Search.predicate({ ...baseDecision, value: '2001:db9::42' })).toBe(false);
  });

  test('supports date equality and the => alias for decisions', () => {
    const compiled = compileDecisionSearch('date=>2026-03-24 AND date=2026-03-24');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) {
      return;
    }

    expect(compiled.predicate(baseDecision)).toBe(true);
    expect(compiled.predicate({ ...baseDecision, created_at: '2026-03-25T10:00:00.000Z' })).toBe(false);
  });

  test('returns parse errors for malformed expressions', () => {
    const compiled = compileDecisionSearch('origin:(manual OR', {
      originEnabled: true,
    });
    expect(compiled.ok).toBe(false);
    if (compiled.ok) {
      return;
    }

    expect(compiled.error.message).toContain('Missing closing parenthesis');
    expect(compiled.error.position).toBeGreaterThanOrEqual(0);
  });

  test('analyzes advanced queries into highlightable tokens', () => {
    const analysis = analyzeSearchQuery('origin:manual or country:"germany"', 'alerts', {
      originEnabled: true,
    });

    expect(analysis.error).toBeNull();
    expect(analysis.tokens.map((token) => `${token.kind}:${token.value}`)).toEqual([
      'field:origin',
      'comparator::',
      'term:manual',
      'booleanOperator:OR',
      'field:country',
      'comparator::',
      'string:germany',
    ]);
  });

  test('keeps tokens when parsing fails and shifts raw-query error positions', () => {
    const analysis = analyzeSearchQuery('  origin:(manual OR', 'decisions', {
      originEnabled: true,
    });

    expect(analysis.tokens.map((token) => `${token.kind}:${token.start}`)).toEqual([
      'field:2',
      'comparator:8',
      'paren:9',
      'term:10',
      'booleanOperator:17',
    ]);
    expect(analysis.error).not.toBeNull();
    expect(analysis.error?.message).toContain('Missing closing parenthesis');
    expect(analysis.error?.position).toBe(9);
  });

  test('returns parse errors for unknown fields', () => {
    const compiled = compileAlertSearch('hostname:web-1');
    expect(compiled.ok).toBe(false);
    if (compiled.ok) {
      return;
    }

    expect(compiled.error.message).toContain('Unknown field');
  });

  test('rejects ordered comparisons on non-date fields', () => {
    const compiled = compileAlertSearch('scenario>ssh');
    expect(compiled.ok).toBe(false);
    if (compiled.ok) {
      return;
    }

    expect(compiled.error.message).toContain('only supported for date fields');
  });

  test('round-trips escaped quoted values and boolean precedence', () => {
    const compiled = compileAlertSearch('country:DE OR (scenario:"say \\"hello\\"" AND as:"A\\\\B")');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    const serialized = serializeSearchNode(compiled.ast);
    const roundTrip = compileAlertSearch(serialized);
    expect(roundTrip.ok).toBe(true);
    if (!roundTrip.ok) return;
    expect(roundTrip.ast).toEqual(compiled.ast);
  });

  test('extracts, removes, and replaces facet predicates without changing unrelated filters', () => {
    const compiled = compileAlertSearch('scenario:ssh AND (country:DE OR country:FR) AND country<>US');
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    expect(getSearchFacetSelection(compiled.ast, 'country')).toEqual({
      included: ['DE', 'FR'],
      excluded: ['US'],
    });
    expect(serializeSearchNode(removeSearchField(compiled.ast, 'country'))).toBe('scenario:ssh');

    const replaced = replaceSearchFacetSelection(compiled.ast, 'country', {
      included: ['United States', 'A"B'],
      excluded: [],
    });
    const serialized = serializeSearchNode(replaced);
    expect(serialized).toBe('scenario:ssh AND (country="United States" OR country="A\\"B")');
    expect(compileAlertSearch(serialized).ok).toBe(true);
  });

  test('serializes exclusions and empty facet values', () => {
    const updated = replaceSearchFacetSelection(null, 'country', {
      included: [],
      excluded: ['', 'DE'],
    });
    expect(serializeSearchNode(updated)).toBe('country<>"" AND country<>DE');
  });

  test('keeps facet selections exact while preserving manually entered broad searches', () => {
    const selectedTarget = replaceSearchFacetSelection(null, 'target', {
      included: ['tausend.me'],
      excluded: [],
    });
    const exactQuery = serializeSearchNode(selectedTarget);
    expect(exactQuery).toBe('target=tausend.me');

    const exact = compileAlertSearch(exactQuery);
    const broad = compileAlertSearch('target:tausend.me');
    expect(exact.ok).toBe(true);
    expect(broad.ok).toBe(true);
    if (!exact.ok || !broad.ok) return;

    const rootTarget = { ...baseAlert, target: 'tausend.me' };
    const subdomainTarget = { ...baseAlert, target: 'bw.tausend.me' };
    expect(exact.predicate(rootTarget)).toBe(true);
    expect(exact.predicate(subdomainTarget)).toBe(false);
    expect(broad.predicate(rootTarget)).toBe(true);
    expect(broad.predicate(subdomainTarget)).toBe(true);
  });

  test('extracts and replaces dashboard-compatible date-time ranges', () => {
    const compiled = compileAlertSearch(
      'country:DE AND date>=2026-03-29T01:30 AND date<=2026-03-29T03:45',
    );
    expect(compiled.ok).toBe(true);
    if (!compiled.ok) return;

    expect(getSearchDateRange(compiled.ast)).toEqual({
      start: '2026-03-29T01:30',
      end: '2026-03-29T03:45',
    });
    expect(serializeSearchNode(replaceSearchDateRange(compiled.ast, {
      start: '2026-04-01T08:15',
      end: '2026-04-01T10:30',
    }))).toBe('country:DE AND date>=2026-04-01T08:15 AND date<=2026-04-01T10:30');
    expect(serializeSearchNode(replaceSearchDateRange(compiled.ast, {
      start: '',
      end: '',
    }))).toBe('country:DE');
  });

  test('builds alert help examples from provided alert rows', () => {
    const help = getSearchHelpDefinition('alerts', { originEnabled: true }, { alerts: [baseAlert, secondAlert] });

    expect(help.examples.map((example) => example.query)).toEqual([
      'ssh hetzner',
      '"SSH brute force detected"',
      'country:Germany ssh',
      'date>=2026-03-24 AND date<2026-03-25',
      'country:(Germany OR "United States") AND -sim:simulated',
      'ip:1.2.3.4 AND target:ssh',
      'origin:""',
    ]);
    expect(help.examples.every((example) => !/\bmachine\b/i.test(example.query))).toBe(true);
  });

  test('builds decision help examples from provided decision rows', () => {
    const help = getSearchHelpDefinition('decisions', { originEnabled: true }, { decisions: [baseDecision, secondDecision] });

    expect(help.examples.map((example) => example.query)).toEqual([
      'ssh bf',
      'status:active AND action:ban',
      'date>=2026-03-24 AND action:ban',
      'alert:123 OR ip:"1.2.3.4"',
      'country:(Germany OR "United States") AND -duplicate:true',
      'target:ssh AND sim:live',
      'origin:""',
    ]);
    expect(help.examples.every((example) => !/\bmachine\b/i.test(example.query))).toBe(true);
  });

  test('falls back to generic help examples when no sample rows are provided', () => {
    const alertHelp = getSearchHelpDefinition('alerts');
    const decisionHelp = getSearchHelpDefinition('decisions');

    expect(alertHelp.examples[4]?.query).toBe('country:(germany OR france) AND -sim:simulated');
    expect(decisionHelp.examples[5]?.query).toBe('target:ssh AND sim:live');
  });

  test('skips numeric-only chunks when building free-text alert examples', () => {
    const help = getSearchHelpDefinition('alerts', {}, {
      alerts: [{
        ...baseAlert,
        target: '85.215.176.66',
        source: { ...baseAlert.source, as_name: undefined },
        scenario: 'crowdsecurity/vpatch-CVE-2025-55182',
        meta_search: '85.215.176.66 vpatch CVE-2025-55182',
      }],
    });

    expect(help.examples[0]?.query).toBe('vpatch cve');
    expect(help.examples[2]?.query).toBe('country:Germany vpatch');
  });
});
