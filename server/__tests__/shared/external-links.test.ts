import { describe, expect, test } from 'vitest';
import {
  DEFAULT_EXTERNAL_LINKS,
  DEFAULT_EXTERNAL_LINK_TIME_PADDING_MINUTES,
  ExternalLinkValidationError,
  classifySourceValue,
  defaultExternalLinkInput,
  expandExternalLinkUrl,
  externalLinkPlaceholders,
  externalLinkTimeValues,
  getExternalLinkError,
  isDefaultExternalLinkEdited,
  resolveExternalLinks,
  scenarioLinkValues,
  validateExternalLink,
  type ExternalLink,
  type ExternalLinkRecord,
} from '../../../shared/external-links';

function link(overrides: Partial<ExternalLink> = {}): ExternalLink {
  return {
    id: 'grafana',
    name: 'Grafana',
    url: 'https://grafana.example.com/d/crowdsec?var-ip={{ip}}&from={{from_ms}}&to={{to_ms}}',
    description: null,
    places: ['alerts', 'decisions'],
    time_padding_minutes: 15,
    instance_ids: null,
    enabled: true,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('validateExternalLink', () => {
  test('trims the link and fills in defaults', () => {
    expect(validateExternalLink({ name: '  Grafana ', url: ' https://grafana.example.com/?ip={{ ip }} ', description: '  ' })).toEqual({
      name: 'Grafana',
      url: 'https://grafana.example.com/?ip={{ ip }}',
      description: null,
      places: ['alerts', 'decisions'],
      time_padding_minutes: DEFAULT_EXTERNAL_LINK_TIME_PADDING_MINUTES,
      instance_ids: null,
    });
  });

  test('accepts where the link is offered and rejects anything else', () => {
    const base = { name: 'Link', url: 'https://example.com' };
    expect(validateExternalLink({ ...base, places: ['scenario', 'alerts', 'scenario'] }).places).toEqual(['alerts', 'scenario']);
    for (const places of [[], ['alerts', 'everywhere'], 'alerts', null]) {
      expect(getExternalLinkError({ ...base, places })?.code).toBe('invalidPlaces');
    }
  });

  test('still understands applies_to when places is missing', () => {
    const base = { name: 'Link', url: 'https://example.com' };
    expect(validateExternalLink({ ...base, applies_to: 'all' }).places).toEqual(['alerts', 'decisions']);
    expect(validateExternalLink({ ...base, applies_to: 'decisions' }).places).toEqual(['decisions']);
    expect(validateExternalLink({ ...base, applies_to: 'decisions', places: ['source'] }).places).toEqual(['source']);
    expect(getExternalLinkError({ ...base, applies_to: 'everywhere' })?.code).toBe('invalidPlaces');
    expect(getExternalLinkError({ ...base, applies_to: null })?.code).toBe('invalidPlaces');
  });

  test.each([
    [{ name: '', url: 'https://example.com' }, 'nameRequired'],
    [{ name: 'x'.repeat(61), url: 'https://example.com' }, 'nameTooLong'],
    [{ name: 'Link', url: '' }, 'urlRequired'],
    [{ name: 'Link', url: `https://example.com/${'a'.repeat(2000)}` }, 'urlTooLong'],
    [{ name: 'Link', url: '{{value}}' }, 'schemeRequired'],
    [{ name: 'Link', url: 'example.com/?ip={{ip}}' }, 'schemeRequired'],
    [{ name: 'Link', url: 'javascript:alert({{ip}})' }, 'schemeNotAllowed'],
    [{ name: 'Link', url: 'DATA:text/html,{{ip}}' }, 'schemeNotAllowed'],
    [{ name: 'Link', url: 'https://example.com/?q={{hostname}}' }, 'unknownPlaceholder'],
    [{ name: 'Link', url: 'https://exa mple.com/' }, 'invalidUrl'],
    [{ name: 'Link', url: 'https://example.com', description: 'x'.repeat(201) }, 'descriptionTooLong'],
    [{ name: 'Link', url: 'https://example.com', time_padding_minutes: -1 }, 'invalidTimePadding'],
    [{ name: 'Link', url: 'https://example.com', time_padding_minutes: 1.5 }, 'invalidTimePadding'],
    [{ name: 'Link', url: 'https://example.com', time_padding_minutes: '15' }, 'invalidTimePadding'],
    [{ name: 'Link', url: 'https://example.com', time_padding_minutes: 10081 }, 'invalidTimePadding'],
    [{ name: 'Link', url: 'https://example.com', instance_ids: [] }, 'instancesRequired'],
    [{ name: 'Link', url: 'https://example.com', instance_ids: 'alpha' }, 'instancesRequired'],
  ])('rejects %j with %s', (input, code) => {
    expect(getExternalLinkError(input)?.code).toBe(code);
  });

  test('checks instances against the configured ones and removes duplicates', () => {
    expect(validateExternalLink({ name: 'Link', url: 'https://example.com', instance_ids: ['beta', 'beta'] }, ['alpha', 'beta']).instance_ids)
      .toEqual(['beta']);
    const error = getExternalLinkError({ name: 'Link', url: 'https://example.com', instance_ids: ['gamma'] }, ['alpha']);
    expect(error).toBeInstanceOf(ExternalLinkValidationError);
    expect(error?.code).toBe('unknownInstance');
    expect(error?.values).toEqual({ instance: 'gamma' });
  });

  test('allows other schemes than http, such as ssh', () => {
    expect(getExternalLinkError({ name: 'SSH', url: 'ssh://admin@{{ip}}' })).toBeNull();
  });
});

describe('expandExternalLinkUrl', () => {
  test('URL-encodes values', () => {
    expect(expandExternalLinkUrl('https://example.com/?s={{scenario}}&t={{from_iso}}', {
      scenario: 'crowdsecurity/http-probing',
      from_iso: '2026-01-01T00:00:00.000Z',
    })).toBe('https://example.com/?s=crowdsecurity%2Fhttp-probing&t=2026-01-01T00%3A00%3A00.000Z');
  });

  test('cannot be turned into another URL by a value', () => {
    expect(expandExternalLinkUrl('https://example.com/search?q={{target}}', { target: 'a&b=c#frag' }))
      .toBe('https://example.com/search?q=a%26b%3Dc%23frag');
  });

  test('brackets an IPv6 address in the host part only', () => {
    expect(expandExternalLinkUrl('http://{{ip}}:8080/', { ip: '2001:db8::1' })).toBe('http://[2001:db8::1]:8080/');
    expect(expandExternalLinkUrl('http://[{{ip}}]/', { ip: '2001:db8::1' })).toBe('http://[2001:db8::1]/');
    expect(expandExternalLinkUrl('https://example.com/?ip={{ip}}', { ip: '2001:db8::1' })).toBe('https://example.com/?ip=2001%3Adb8%3A%3A1');
  });

  test('is null when a placeholder it uses has no value', () => {
    expect(expandExternalLinkUrl('https://example.com/?ip={{ip}}', { ip: '' })).toBeNull();
    expect(expandExternalLinkUrl('https://example.com/?ip={{ip}}', { ip: '   ' })).toBeNull();
    expect(expandExternalLinkUrl('https://example.com/?ip={{ip}}', {})).toBeNull();
    expect(expandExternalLinkUrl('https://example.com/', {})).toBe('https://example.com/');
  });

  test('is null when a value makes the URL invalid', () => {
    expect(expandExternalLinkUrl('http://{{scenario}}/', { scenario: 'not a host' })).toBeNull();
  });

  test('lists the placeholders a URL uses', () => {
    expect(externalLinkPlaceholders('https://x/?a={{ip}}&b={{ ip }}&c={{to_ms}}&d={{nope}}')).toEqual(['ip', 'to_ms']);
  });
});

describe('externalLinkTimeValues', () => {
  test('widens the range by the padding', () => {
    expect(externalLinkTimeValues('2026-01-01T10:00:00.000Z', '2026-01-01T10:05:00.500Z', 15)).toEqual({
      from_ms: Date.parse('2026-01-01T09:45:00.000Z'),
      to_ms: Date.parse('2026-01-01T10:20:00.500Z'),
      from_s: Date.parse('2026-01-01T09:45:00.000Z') / 1000,
      to_s: Math.ceil(Date.parse('2026-01-01T10:20:00.500Z') / 1000),
      from_iso: '2026-01-01T09:45:00.000Z',
      to_iso: '2026-01-01T10:20:00.500Z',
    });
  });

  test('uses the start as the end when there is no end or it lies before the start', () => {
    expect(externalLinkTimeValues('2026-01-01T10:00:00.000Z', undefined, 0).to_iso).toBe('2026-01-01T10:00:00.000Z');
    expect(externalLinkTimeValues('2026-01-01T10:00:00.000Z', '2026-01-01T09:00:00.000Z', 0).to_iso).toBe('2026-01-01T10:00:00.000Z');
  });

  test('is empty without a usable time', () => {
    expect(externalLinkTimeValues(undefined, undefined, 15)).toEqual({});
    expect(externalLinkTimeValues('not a date', undefined, 15)).toEqual({});
  });
});

describe('classifySourceValue', () => {
  test.each([
    ['192.0.2.1', { ip: '192.0.2.1', scope: 'Ip' }],
    ['2001:db8::1', { ip: '2001:db8::1', scope: 'Ip' }],
    ['192.0.2.0/24', { range: '192.0.2.0/24', scope: 'Range' }],
    ['2001:db8::/32', { range: '2001:db8::/32', scope: 'Range' }],
    ['DE', {}],
    ['AS64496', {}],
    ['192.0.2.300', {}],
    ['', {}],
    [undefined, {}],
  ])('classifies %s', (value, expected) => {
    expect(classifySourceValue(value)).toEqual(expected);
  });
});

describe('resolveExternalLinks', () => {
  const record: ExternalLinkRecord = {
    instanceId: 'alpha',
    start: '2026-01-01T10:00:00.000Z',
    stop: '2026-01-01T10:01:00.000Z',
    values: { ip: '192.0.2.1' },
  };

  test('fills each link in the configured order', () => {
    const links = resolveExternalLinks([
      link(),
      link({ id: 'abuse', name: 'AbuseIPDB', url: 'https://www.abuseipdb.com/check/{{ip}}', description: 'Reputation' }),
    ], 'alerts', record);
    expect(links).toEqual([
      {
        id: 'grafana',
        name: 'Grafana',
        description: null,
        url: `https://grafana.example.com/d/crowdsec?var-ip=192.0.2.1&from=${Date.parse('2026-01-01T09:45:00.000Z')}&to=${Date.parse('2026-01-01T10:16:00.000Z')}`,
      },
      { id: 'abuse', name: 'AbuseIPDB', description: 'Reputation', url: 'https://www.abuseipdb.com/check/192.0.2.1' },
    ]);
  });

  test('leaves out links of other instances and links missing a value', () => {
    expect(resolveExternalLinks([
      link({ id: 'beta-only', instance_ids: ['beta'] }),
      link({ id: 'alpha-only', instance_ids: ['alpha'] }),
      link({ id: 'decision', url: 'https://example.com/{{decision_id}}' }),
    ], 'alerts', record).map((entry) => entry.id)).toEqual(['alpha-only']);
    expect(resolveExternalLinks([link({ instance_ids: ['alpha'] })], 'alerts', { ...record, instanceId: undefined })).toEqual([]);
  });

  test('leaves out disabled links', () => {
    expect(resolveExternalLinks([link({ id: 'off', enabled: false }), link({ id: 'on' })], 'alerts', record).map((entry) => entry.id)).toEqual(['on']);
  });

  test('offers links only in their places', () => {
    const links = [
      link({ id: 'both' }),
      link({ id: 'alerts', places: ['alerts'] }),
      link({ id: 'decisions', places: ['decisions', 'source'] }),
    ];
    expect(resolveExternalLinks(links, 'alerts', record).map((entry) => entry.id)).toEqual(['both', 'alerts']);
    expect(resolveExternalLinks(links, 'decisions', record).map((entry) => entry.id)).toEqual(['both', 'decisions']);
    expect(resolveExternalLinks(links, 'source', record).map((entry) => entry.id)).toEqual(['decisions']);
  });
});

describe('default links', () => {
  const urlFor = (id: string, values: ExternalLinkRecord['values']) => (
    expandExternalLinkUrl(DEFAULT_EXTERNAL_LINKS.find((entry) => entry.id === id)!.url, values)
  );

  test('can all be saved', () => {
    for (const entry of DEFAULT_EXTERNAL_LINKS) expect(getExternalLinkError(entry), entry.id).toBeNull();
  });

  test('know whether they were edited', () => {
    const { id } = DEFAULT_EXTERNAL_LINKS[0];
    const original = link({ id, ...defaultExternalLinkInput(id)! });
    expect(isDefaultExternalLinkEdited(original)).toBe(false);
    expect(isDefaultExternalLinkEdited({ ...original, enabled: false, places: [...original.places].reverse() })).toBe(false);
    for (const change of [
      { name: 'Other' }, { url: 'https://example.com' }, { description: 'Note' },
      { places: ['source' as const] }, { time_padding_minutes: 0 }, { instance_ids: ['alpha'] },
    ]) {
      expect(isDefaultExternalLinkEdited({ ...original, ...change }), JSON.stringify(change)).toBe(true);
    }
    expect(isDefaultExternalLinkEdited(link())).toBe(false);
  });

  test('open the source, location, and AS', () => {
    expect(urlFor('default-crowdsec-cti', { ip: '192.0.2.1' })).toBe('https://app.crowdsec.net/cti/192.0.2.1');
    expect(urlFor('default-google-maps', { latitude: 52.5, longitude: -13.4 })).toBe('https://www.google.com/maps?q=52.5,-13.4');
    expect(urlFor('default-hurricane-electric', { as_number: '64496' })).toBe('https://bgp.he.net/AS64496');
  });

  test.each([
    ['crowdsecurity/ssh-bf', 'scenarios/ssh-bf'],
    ['crowdsecurity/vpatch-test', 'waf-rules/vpatch-test'],
    ['crowdsecurity/crs-test', 'waf-rules/crs-test'],
    // Hub items named appsec-* are scenarios, not AppSec rules.
    ['crowdsecurity/appsec-vpatch', 'scenarios/appsec-vpatch'],
    ['crowdsecurity/appsec-bot-challenge-too-many-requests', 'scenarios/appsec-bot-challenge-too-many-requests'],
  ])('open %s in the hub', (scenario, path) => {
    expect(urlFor('default-crowdsec-hub', scenarioLinkValues(scenario))).toBe(`https://app.crowdsec.net/hub/author/crowdsecurity/${path}`);
  });

  // Bot detection alert names and the scenario of manual decisions are not hub items.
  test.each(['crowdsecurity/rejected-browser-submission', 'crowdsecurity/suspicious-browser-submission', 'manual/web-ui', 'invalid', 'a/b/c', '/name', null])(
    'leave out the hub for %s',
    (scenario) => {
      expect(urlFor('default-crowdsec-hub', scenarioLinkValues(scenario))).toBeNull();
    },
  );

  test('keeps the other placeholders of the manual decision scenario', () => {
    expect(scenarioLinkValues('manual/web-ui')).toEqual({
      scenario: 'manual/web-ui', scenario_author: 'manual', scenario_name: 'web-ui', hub_type: undefined,
    });
  });
});
