import { createContext, useContext } from 'react';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import en from '../locales/en.json';
import {
  BROWSER_LANGUAGE_SETTING,
  LANGUAGE_CODES,
  LANGUAGE_SETTING_KEY,
  normalizeLanguageCode,
  normalizeLanguagePreference,
  type LanguagePreference,
  type SupportedLanguage,
} from '../../../shared/language';

export {
  BROWSER_LANGUAGE_SETTING,
  LANGUAGE_SETTING_KEY,
  normalizeLanguagePreference,
  type LanguagePreference,
  type SupportedLanguage,
};

export const SUPPORTED_LANGUAGES = LANGUAGE_CODES.map((code) => ({ code, labelKey: getLanguageLabelKey(code) }));

export type TranslationValues = Record<string, string | number | boolean | null | undefined>;

export const i18nResources = { en: { translation: en } } as const;

const localeLoaders: Record<SupportedLanguage, () => Promise<{ default: Record<string, string> }>> = {
  ar: () => import('../locales/ar.json'),
  de: () => import('../locales/de.json'),
  en: async () => ({ default: en as Record<string, string> }),
  es: () => import('../locales/es.json'),
  fr: () => import('../locales/fr.json'),
  hi: () => import('../locales/hi.json'),
  it: () => import('../locales/it.json'),
  ja: () => import('../locales/ja.json'),
  ko: () => import('../locales/ko.json'),
  pt: () => import('../locales/pt.json'),
  'pt-PT': () => import('../locales/pt-PT.json'),
  ru: () => import('../locales/ru.json'),
  zh: () => import('../locales/zh.json'),
  'zh-TW': () => import('../locales/zh-TW.json'),
};
const languageResourcePromises = new Map<SupportedLanguage, Promise<void>>();

if (!i18next.isInitialized) {
  void i18next
    .use(initReactI18next)
    .init({
      resources: i18nResources,
      lng: 'en',
      fallbackLng: 'en',
      supportedLngs: [...LANGUAGE_CODES],
      interpolation: {
        escapeValue: false,
        prefix: '{',
        suffix: '}',
      },
      returnNull: false,
      react: {
        useSuspense: false,
      },
    });
}

export async function loadLanguageResources(language: SupportedLanguage): Promise<void> {
  if (i18next.hasResourceBundle(language, 'translation')) {
    return;
  }

  const existingPromise = languageResourcePromises.get(language);
  if (existingPromise) {
    return existingPromise;
  }

  const promise = localeLoaders[language]()
    .then((resources) => {
      i18next.addResourceBundle(language, 'translation', resources.default, true, true);
    })
    .finally(() => {
      languageResourcePromises.delete(language);
    });
  languageResourcePromises.set(language, promise);
  return promise;
}

export function getBrowserLanguage(): SupportedLanguage {
  if (typeof navigator === 'undefined') return 'en';

  const languages =
    Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language];

  for (const language of languages) {
    const supportedLanguage = normalizeLanguageCode(language);
    if (supportedLanguage) return supportedLanguage;
  }

  return 'en';
}

export function resolveLanguagePreference(
  preference: LanguagePreference,
): SupportedLanguage {
  return preference === BROWSER_LANGUAGE_SETTING ? getBrowserLanguage() : preference;
}

export function getLanguageLabelKey(language: SupportedLanguage): string {
  return `languages.${language}`;
}

export type I18nContextValue = {
  language: SupportedLanguage;
  preference: LanguagePreference;
  browserLanguage: SupportedLanguage;
  /** Saves the preference for the signed-in user too, unless `sync` is false. */
  setLanguagePreference: (preference: LanguagePreference, options?: { sync?: boolean }) => void;
  t: (key: string, values?: TranslationValues) => string;
};

const fallbackI18n: I18nContextValue = {
  language: 'en',
  preference: BROWSER_LANGUAGE_SETTING,
  browserLanguage: 'en',
  setLanguagePreference: () => undefined,
  t: (key, values) => String(i18next.t(key, values ?? {})),
};

export const I18nContext = createContext<I18nContextValue>(fallbackI18n);

export function getStoredLanguagePreference(): LanguagePreference {
  if (typeof window === 'undefined') return BROWSER_LANGUAGE_SETTING;
  return normalizeLanguagePreference(localStorage.getItem(LANGUAGE_SETTING_KEY));
}

export function useI18n() {
  return useContext(I18nContext);
}
