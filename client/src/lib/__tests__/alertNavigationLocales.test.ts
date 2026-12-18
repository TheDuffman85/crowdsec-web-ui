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

const NAVIGATION_KEYS = ['pages.alerts.previousAlert', 'pages.alerts.nextAlert'];

describe('alert navigation locale coverage', () => {
  test('English has the navigation labels', () => {
    for (const key of NAVIGATION_KEYS) {
      expect((en as Record<string, string>)[key]).toBeTruthy();
    }
  });

  test.each(Object.entries(locales))('%s translates the navigation labels', (_language, locale) => {
    for (const key of NAVIGATION_KEYS) {
      const value = (locale as Record<string, string>)[key];
      expect(value).toBeTruthy();
      expect(value).not.toBe((en as Record<string, string>)[key]);
    }
  });
});
