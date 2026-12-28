import ar from '../client/src/locales/ar.json';
import de from '../client/src/locales/de.json';
import en from '../client/src/locales/en.json';
import es from '../client/src/locales/es.json';
import fr from '../client/src/locales/fr.json';
import hi from '../client/src/locales/hi.json';
import it from '../client/src/locales/it.json';
import ja from '../client/src/locales/ja.json';
import ko from '../client/src/locales/ko.json';
import pt from '../client/src/locales/pt.json';
import ptPT from '../client/src/locales/pt-PT.json';
import ru from '../client/src/locales/ru.json';
import zh from '../client/src/locales/zh.json';
import zhTW from '../client/src/locales/zh-TW.json';
import {
  BROWSER_LANGUAGE_SETTING,
  LANGUAGE_CODES,
  LANGUAGE_SETTING_KEY,
  normalizeLanguagePreference,
  type LanguagePreference,
  type SupportedLanguage as SupportedServerLanguage,
} from '../shared/language';
import type { CrowdsecDatabase } from './database';

export {
  BROWSER_LANGUAGE_SETTING,
  LANGUAGE_CODES as SUPPORTED_SERVER_LANGUAGES,
  LANGUAGE_SETTING_KEY,
  normalizeLanguagePreference,
  type LanguagePreference,
  type SupportedServerLanguage,
};
export type TranslationValues = Record<string, string | number | boolean | null | undefined>;
export type Translator = (key: string, values?: TranslationValues) => string;

const resources: Record<SupportedServerLanguage, Record<string, string>> = {
  ar,
  de,
  en,
  es,
  fr,
  hi,
  it,
  ja,
  ko,
  pt,
  'pt-PT': ptPT,
  ru,
  zh,
  'zh-TW': zhTW,
};

export function getServerLanguage(database: CrowdsecDatabase): SupportedServerLanguage {
  const preference = normalizeLanguagePreference(database.getMeta(LANGUAGE_SETTING_KEY)?.value);
  return preference === BROWSER_LANGUAGE_SETTING ? 'en' : preference;
}

export function saveLanguagePreference(database: CrowdsecDatabase, preference: string | null | undefined): LanguagePreference {
  const normalizedPreference = normalizeLanguagePreference(preference);
  database.setMeta(LANGUAGE_SETTING_KEY, normalizedPreference);
  return normalizedPreference;
}

export function createTranslator(language: SupportedServerLanguage): Translator {
  const resource = resources[language] ?? resources.en;
  return (key, values = {}) => {
    let template = resource[key] ?? resources.en[key] ?? key;
    for (const [name, value] of Object.entries(values)) {
      template = template.replaceAll(`{${name}}`, String(value ?? ''));
    }
    return template;
  };
}

export function getServerTranslator(database: CrowdsecDatabase): Translator {
  return createTranslator(getServerLanguage(database));
}
