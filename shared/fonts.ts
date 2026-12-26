/**
 * Interface font setting shared by the server (validation and storage) and the
 * client, which maps each preset to font files bundled with the app.
 */

/** Uses the fonts installed on the viewer's device. */
export const SYSTEM_FONT_SETTING = 'system';
/** Picks the preset matching each viewer's interface language. */
export const AUTO_FONT_SETTING = 'auto';

export const FONT_PRESET_IDS = [
  'inter',
  'ibm-plex-sans',
  'ibm-plex-sans-kr',
  'ibm-plex-sans-jp',
  'ibm-plex-sans-arabic',
  'ibm-plex-sans-devanagari',
  'noto-sans-sc',
  'noto-sans-tc',
] as const;

export type FontPresetId = typeof FONT_PRESET_IDS[number];
export type FontSetting = FontPresetId | typeof SYSTEM_FONT_SETTING | typeof AUTO_FONT_SETTING;

export const FONT_SETTINGS: readonly FontSetting[] = [SYSTEM_FONT_SETTING, AUTO_FONT_SETTING, ...FONT_PRESET_IDS];

export function isFontSetting(value: unknown): value is FontSetting {
  return (FONT_SETTINGS as readonly unknown[]).includes(value);
}

/** Lenient normalization for stored or received settings: unknown values fall back to the system font. */
export function normalizeFontSetting(value: unknown): FontSetting {
  return isFontSetting(value) ? value : SYSTEM_FONT_SETTING;
}
