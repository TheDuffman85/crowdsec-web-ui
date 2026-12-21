export const LANGUAGE_SETTING_KEY = 'language';
export const BROWSER_LANGUAGE_SETTING = 'browser';

export const LANGUAGE_CODES = ['ar', 'en', 'de', 'fr', 'hi', 'ja', 'ko', 'pt', 'pt-PT', 'es', 'ru', 'zh'] as const;
export type SupportedLanguage = (typeof LANGUAGE_CODES)[number];
export type LanguagePreference = SupportedLanguage | typeof BROWSER_LANGUAGE_SETTING;

const codesByLowercase = new Map(LANGUAGE_CODES.map((code) => [code.toLowerCase(), code]));

export function normalizeLanguageCode(language: string | null | undefined): SupportedLanguage | null {
  if (!language) return null;
  // Prefer a supported regional variant. Bare pt and pt-BR keep the original Brazilian catalogue.
  const parts = language.trim().toLowerCase().split(/[-_]/, 2);
  return codesByLowercase.get(parts.join('-')) ?? codesByLowercase.get(parts[0]) ?? null;
}

export function normalizeLanguagePreference(preference: string | null | undefined): LanguagePreference {
  return normalizeLanguageCode(preference) ?? BROWSER_LANGUAGE_SETTING;
}
