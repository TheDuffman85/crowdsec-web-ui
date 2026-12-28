import { describe, expect, test } from 'vitest';
import ar from '../../locales/ar.json';
import de from '../../locales/de.json';
import en from '../../locales/en.json';
import es from '../../locales/es.json';
import fr from '../../locales/fr.json';
import hi from '../../locales/hi.json';
import itLocale from '../../locales/it.json';
import ja from '../../locales/ja.json';
import ko from '../../locales/ko.json';
import pt from '../../locales/pt.json';
import ptPT from '../../locales/pt-PT.json';
import ru from '../../locales/ru.json';
import zh from '../../locales/zh.json';
import zhTW from '../../locales/zh-TW.json';
import { EXPORT_FIELDS } from '../../../../shared/export';

const locales = { ar, de, es, fr, hi, it: itLocale, ja, ko, pt, 'pt-PT': ptPT, ru, zh, 'zh-TW': zhTW };

const EXPORT_KEY_PATTERN = /^(?:pages\.settings\.export\w*|components\.export\.\w+)$/;

function exportKeys(locale: Record<string, string>): string[] {
  return Object.keys(locale)
    .filter((key) => EXPORT_KEY_PATTERN.test(key))
    .sort();
}

describe('export locale coverage', () => {
  test.each(Object.entries(locales))('%s contains every English export key', (_language, locale) => {
    expect(exportKeys(locale)).toEqual(exportKeys(en));
  });

  test('every export field has an English label', () => {
    for (const field of [...EXPORT_FIELDS.alerts, ...EXPORT_FIELDS.decisions]) expect(en).toHaveProperty([field.labelKey]);
  });
});
