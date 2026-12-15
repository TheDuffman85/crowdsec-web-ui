import { describe, expect, test } from 'vitest';
import ar from '../../locales/ar.json';
import de from '../../locales/de.json';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import fr from '../../locales/fr.json';
import hi from '../../locales/hi.json';
import ja from '../../locales/ja.json';
import ko from '../../locales/ko.json';
import pt from '../../locales/pt.json';
import ru from '../../locales/ru.json';
import zh from '../../locales/zh.json';

const locales = { ar, de, es, fr, hi, ja, ko, pt, ru, zh };

const ALERTS_MANUAL_REFRESH_KEY_PATTERN = /^pages\.settings\.showManualRefreshOnAlerts(Help)?$/;

function alertsManualRefreshKeys(locale: Record<string, string>): string[] {
  return Object.keys(locale)
    .filter((key) => ALERTS_MANUAL_REFRESH_KEY_PATTERN.test(key))
    .sort();
}

describe('alerts manual refresh locale coverage', () => {
  test('English defines both keys', () => {
    expect(alertsManualRefreshKeys(en)).toHaveLength(2);
  });

  test.each(Object.entries(locales))('%s contains every English alerts manual refresh key', (_language, locale) => {
    expect(alertsManualRefreshKeys(locale)).toEqual(alertsManualRefreshKeys(en));
  });
});
