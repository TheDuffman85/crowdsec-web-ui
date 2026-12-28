import i18next from 'i18next';
import { expect, test, vi } from 'vitest';
import en from '../../locales/en.json';
import itLocale from '../../locales/it.json';
import ptPT from '../../locales/pt-PT.json';
import zhTW from '../../locales/zh-TW.json';
import {
  getBrowserLanguage,
  loadLanguageResources,
  normalizeLanguagePreference,
  SUPPORTED_LANGUAGES,
} from '../i18n';

test.each([
  ['European Portuguese', ptPT],
  ['Italian', itLocale],
  ['Traditional Chinese', zhTW],
] as const)('%s has every English key and preserves interpolation variables', (_name, locale) => {
  expect(Object.keys(locale).sort()).toEqual(Object.keys(en).sort());
  for (const [key, value] of Object.entries(en)) {
    const translated = locale[key as keyof typeof locale];
    expect(translated.trim(), key).toBeTruthy();
    expect(translated.match(/\{\w+\}/g)?.sort(), key).toEqual(value.match(/\{\w+\}/g)?.sort());
  }
});

test('browser detection respects the preferred regional Portuguese variant', () => {
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['pt-PT', 'pt-BR']);
  try {
    expect(getBrowserLanguage()).toBe('pt-PT');
    languages.mockReturnValue(['pt-BR', 'pt-PT']);
    expect(getBrowserLanguage()).toBe('pt');
  } finally {
    languages.mockRestore();
  }
});

test('browser detection respects the preferred regional and script Chinese variant', () => {
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-TW', 'zh-CN']);
  try {
    expect(getBrowserLanguage()).toBe('zh-TW');
    languages.mockReturnValue(['zh-Hant-TW', 'zh-CN']);
    expect(getBrowserLanguage()).toBe('zh-TW');
    languages.mockReturnValue(['zh-Hant', 'zh-Hans']);
    expect(getBrowserLanguage()).toBe('zh-TW');
    languages.mockReturnValue(['zh-HK', 'zh-CN']);
    expect(getBrowserLanguage()).toBe('zh-TW');
    languages.mockReturnValue(['zh-CN', 'zh-TW']);
    expect(getBrowserLanguage()).toBe('zh');
    languages.mockReturnValue(['zh-Hans-TW', 'zh-TW']);
    expect(getBrowserLanguage()).toBe('zh');
  } finally {
    languages.mockRestore();
  }
});

test.each([
  ['it', 'it', 'Italiano', 'Salva'],
  ['it-IT', 'it', 'Italiano', 'Salva'],
  ['it-CH', 'it', 'Italiano', 'Salva'],
  ['pt', 'pt', 'Português (Brasil)', 'Salvar'],
  ['pt-BR', 'pt', 'Português (Brasil)', 'Salvar'],
  ['pt-PT', 'pt-PT', 'Português (Portugal)', 'Guardar'],
  ['PT_pt', 'pt-PT', 'Português (Portugal)', 'Guardar'],
  ['pt-PT-u-nu-latn', 'pt-PT', 'Português (Portugal)', 'Guardar'],
  ['zh', 'zh', '简体中文', '保存'],
  ['zh-CN', 'zh', '简体中文', '保存'],
  ['zh-CN-u-nu-hant', 'zh', '简体中文', '保存'],
  ['zh-CN-x-tw', 'zh', '简体中文', '保存'],
  ['zh-Hans', 'zh', '简体中文', '保存'],
  ['zh-Hans-TW', 'zh', '简体中文', '保存'],
  ['zh-cmn-Hans-TW', 'zh', '简体中文', '保存'],
  ['zh-TW', 'zh-TW', '繁體中文', '儲存'],
  ['zh-TW-u-nu-hans', 'zh-TW', '繁體中文', '儲存'],
  ['ZH_tw', 'zh-TW', '繁體中文', '儲存'],
  ['zh-Hant-TW', 'zh-TW', '繁體中文', '儲存'],
  ['zh-cmn-Hant-TW', 'zh-TW', '繁體中文', '儲存'],
  ['zh-Hant', 'zh-TW', '繁體中文', '儲存'],
  ['zh-Hant-x-hans', 'zh-TW', '繁體中文', '儲存'],
  ['zh-HK', 'zh-TW', '繁體中文', '儲存'],
  ['zh-yue-HK', 'zh-TW', '繁體中文', '儲存'],
  ['zh-MO', 'zh-TW', '繁體中文', '儲存'],
] as const)('loads the correct regional catalogue for %s', async (input, language, label, save) => {
  expect(normalizeLanguagePreference(input)).toBe(language);
  await loadLanguageResources(language);
  const t = i18next.getFixedT(language);
  const option = SUPPORTED_LANGUAGES.find(({ code }) => code === language);
  expect(t(option!.labelKey)).toBe(label);
  expect(t('common.save')).toBe(save);
});

test.each([
  'unsupported',
  42 as unknown as string,
  ['zh-TW'] as unknown as string,
])('falls back to browser preference for unsupported language input %s', (input) => {
  expect(normalizeLanguagePreference(input)).toBe('browser');
});
