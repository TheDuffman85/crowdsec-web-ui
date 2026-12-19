import i18next from 'i18next';
import { expect, test, vi } from 'vitest';
import en from '../../locales/en.json';
import ptPT from '../../locales/pt-PT.json';
import {
  getBrowserLanguage,
  loadLanguageResources,
  normalizeLanguagePreference,
  SUPPORTED_LANGUAGES,
} from '../i18n';

test('European Portuguese has every English key and preserves interpolation variables', () => {
  expect(Object.keys(ptPT).sort()).toEqual(Object.keys(en).sort());
  for (const [key, value] of Object.entries(en)) {
    const translated = ptPT[key as keyof typeof ptPT];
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

test.each([
  ['pt', 'pt', 'Português (Brasil)', 'Salvar'],
  ['pt-BR', 'pt', 'Português (Brasil)', 'Salvar'],
  ['pt-PT', 'pt-PT', 'Português (Portugal)', 'Guardar'],
  ['PT_pt', 'pt-PT', 'Português (Portugal)', 'Guardar'],
] as const)('loads the correct Portuguese catalogue for %s', async (input, language, label, save) => {
  expect(normalizeLanguagePreference(input)).toBe(language);
  await loadLanguageResources(language);
  const t = i18next.getFixedT(language);
  const option = SUPPORTED_LANGUAGES.find(({ code }) => code === language);
  expect(t(option!.labelKey)).toBe(label);
  expect(t('common.save')).toBe(save);
});
