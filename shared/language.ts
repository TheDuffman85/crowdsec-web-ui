export const LANGUAGE_SETTING_KEY = 'language';
export const BROWSER_LANGUAGE_SETTING = 'browser';

export const LANGUAGE_CODES = ['ar', 'en', 'de', 'fr', 'hi', 'it', 'ja', 'ko', 'pt', 'pt-PT', 'es', 'ru', 'zh', 'zh-TW'] as const;
export type SupportedLanguage = (typeof LANGUAGE_CODES)[number];
export type LanguagePreference = SupportedLanguage | typeof BROWSER_LANGUAGE_SETTING;

const codesByLowercase = new Map(LANGUAGE_CODES.map((code) => [code.toLowerCase(), code]));

export function normalizeLanguageCode(language: string | null | undefined): SupportedLanguage | null {
  if (typeof language !== 'string') return null;
  const parts = language.trim().toLowerCase().split(/[-_]/);
  if (parts[0] === 'zh') {
    // A single-character subtag starts an extension or private-use sequence.
    const extensionStart = parts.findIndex((part) => part.length === 1);
    const base = extensionStart === -1 ? parts : parts.slice(0, extensionStart);
    const traditional = !base.includes('hans') && base.some((part) => ['hant', 'tw', 'hk', 'mo'].includes(part));
    return traditional ? 'zh-TW' : 'zh';
  }

  // Prefer a supported regional variant. Bare pt and pt-BR keep the original Brazilian catalogue.
  return codesByLowercase.get(parts.slice(0, 2).join('-')) ?? codesByLowercase.get(parts[0]) ?? null;
}

export function normalizeLanguagePreference(preference: string | null | undefined): LanguagePreference {
  return normalizeLanguageCode(preference) ?? BROWSER_LANGUAGE_SETTING;
}
