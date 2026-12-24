import { describe, expect, test } from 'vitest';
import { cn, getCountryCodesMatchingName, getCountryName, getHubUrl } from '../utils';

describe('utils', () => {
  test('cn merges class values', () => {
    expect(cn('px-2', undefined, 'px-4', ['font-bold'])).toContain('px-4');
    expect(cn('px-2', undefined, 'px-4', ['font-bold'])).toContain('font-bold');
  });

  test('getHubUrl returns scenario and appsec links', () => {
    expect(getHubUrl('crowdsecurity/ssh-bf')).toBe('https://app.crowdsec.net/hub/author/crowdsecurity/scenarios/ssh-bf');
    expect(getHubUrl('crowdsecurity/vpatch-test')).toBe('https://app.crowdsec.net/hub/author/crowdsecurity/waf-rules/vpatch-test');
    expect(getHubUrl('crowdsecurity/crs-test')).toBe('https://app.crowdsec.net/hub/author/crowdsecurity/waf-rules/crs-test');
    // Hub items named appsec-* are scenarios, not AppSec rules.
    expect(getHubUrl('crowdsecurity/appsec-vpatch')).toBe('https://app.crowdsec.net/hub/author/crowdsecurity/scenarios/appsec-vpatch');
    expect(getHubUrl('crowdsecurity/appsec-bot-challenge-too-many-requests'))
      .toBe('https://app.crowdsec.net/hub/author/crowdsecurity/scenarios/appsec-bot-challenge-too-many-requests');
    // Bot detection alert names are not hub items.
    expect(getHubUrl('crowdsecurity/rejected-browser-submission')).toBeNull();
    expect(getHubUrl('crowdsecurity/suspicious-browser-submission')).toBeNull();
    expect(getHubUrl('invalid')).toBeNull();
    expect(getHubUrl(null)).toBeNull();
  });

  test('getCountryName resolves display names and falls back safely', () => {
    expect(getCountryName('de')).toBe('Germany');
    expect(getCountryName('DE', 'zh')).toBe('德国');
    expect(getCountryName('DE', 'zh-TW')).toBe('德國');
    expect(getCountryName(null)).toBeNull();
  });

  test('finds raw country codes from localized display names', () => {
    expect(getCountryCodesMatchingName('Germany')).toContain('DE');
    expect(getCountryCodesMatchingName('德国', 'zh')).toContain('DE');
    expect(getCountryCodesMatchingName('德國', 'zh-TW')).toContain('DE');
    expect(getCountryCodesMatchingName('')).toEqual([]);
  });

  test('getCountryName falls back to the code when Intl throws', () => {
    const original = Intl.DisplayNames;
    Object.defineProperty(Intl, 'DisplayNames', {
      configurable: true,
      value: class {
        constructor() {
          throw new Error('boom');
        }
      },
    });

    expect(getCountryName('zz')).toBe('zz');
    Object.defineProperty(Intl, 'DisplayNames', {
      configurable: true,
      value: original,
    });
  });

  test('getCountryName falls back to the raw code when Intl returns undefined', () => {
    const original = Intl.DisplayNames;
    Object.defineProperty(Intl, 'DisplayNames', {
      configurable: true,
      value: class {
        of() {
          return undefined;
        }
      },
    });

    expect(getCountryName('zz')).toBe('zz');
    Object.defineProperty(Intl, 'DisplayNames', {
      configurable: true,
      value: original,
    });
  });
});
