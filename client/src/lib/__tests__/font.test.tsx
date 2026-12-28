import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { BrandingProvider } from '../../contexts/BrandingContext';
import { useBranding } from '../../contexts/useBranding';
import { FONT_PRESET_IDS, normalizeFontSetting, type FontSetting } from '../../../../shared/fonts';
import {
  FONT_PRESETS,
  getFontStack,
  loadFontPreset,
  resolveFontPreset,
  type FontPreset,
} from '../font';
import { I18nContext, type I18nContextValue, type SupportedLanguage } from '../i18n';

function i18nValue(language: SupportedLanguage): I18nContextValue {
  return {
    language,
    preference: language,
    browserLanguage: language,
    setLanguagePreference: () => undefined,
    t: (key) => key,
  };
}

function rootFont() {
  return document.documentElement.style.getPropertyValue('--font-sans');
}

describe('font presets', () => {
  test('normalizes stored settings', () => {
    expect(normalizeFontSetting('ibm-plex-sans-jp')).toBe('ibm-plex-sans-jp');
    expect(normalizeFontSetting('auto')).toBe('auto');
    expect(normalizeFontSetting('Comic Sans')).toBe('system');
    expect(normalizeFontSetting(null)).toBe('system');
  });

  test('provides font files for every setting the server accepts', () => {
    expect(FONT_PRESETS.map((preset) => preset.id)).toEqual([...FONT_PRESET_IDS]);
  });

  test('matches each language to its preset when set to auto', () => {
    expect(resolveFontPreset('auto', 'ko')?.family).toBe('IBM Plex Sans KR');
    expect(resolveFontPreset('auto', 'ja')?.family).toBe('IBM Plex Sans JP');
    expect(resolveFontPreset('auto', 'ar')?.family).toBe('IBM Plex Sans Arabic');
    expect(resolveFontPreset('auto', 'hi')?.family).toBe('IBM Plex Sans Devanagari');
    expect(resolveFontPreset('auto', 'zh')?.family).toBe('Noto Sans SC Variable');
    expect(resolveFontPreset('auto', 'zh-TW')?.family).toBe('Noto Sans TC Variable');
    expect(resolveFontPreset('auto', 'ru')?.family).toBe('IBM Plex Sans');
    expect(resolveFontPreset('ibm-plex-sans-kr', 'de')?.family).toBe('IBM Plex Sans KR');
    expect(resolveFontPreset('system', 'ko')).toBeNull();
  });

  test('keeps the system stack behind the selected family', () => {
    const stack = getFontStack(resolveFontPreset('ibm-plex-sans', 'en'));
    expect(stack.startsWith("'IBM Plex Sans', ")).toBe(true);
    expect(stack.endsWith(getFontStack(null))).toBe(true);
  });

  test('reuses a pending load and retries after a failure', async () => {
    const load = vi.fn()
      .mockRejectedValueOnce(new Error('chunk missing'))
      .mockResolvedValue([]);
    const preset = { id: 'retry-test', label: 'Retry', family: 'Retry', load } as unknown as FontPreset;

    await expect(loadFontPreset(preset)).rejects.toThrow('chunk missing');
    const first = loadFontPreset(preset);
    expect(loadFontPreset(preset)).toBe(first);
    await first;
    expect(load).toHaveBeenCalledTimes(2);
  });
});

describe('branding font', () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.style.removeProperty('--font-sans');
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
  });

  afterEach(() => {
    delete window.__BRANDING__;
    vi.unstubAllGlobals();
  });

  function renderWithFont(font: FontSetting | undefined, language: SupportedLanguage) {
    window.__BRANDING__ = { appName: 'Acme', defaultAppName: 'CrowdSec Web UI', logoUrl: null, font };
    const ui = (currentLanguage: SupportedLanguage) => (
      <I18nContext.Provider value={i18nValue(currentLanguage)}>
        <BrandingProvider><SetFontButton /></BrandingProvider>
      </I18nContext.Provider>
    );
    const { rerender } = render(ui(language));
    return (nextLanguage: SupportedLanguage) => rerender(ui(nextLanguage));
  }

  function SetFontButton() {
    const { setBranding, ...branding } = useBranding();
    return <button onClick={() => setBranding({ ...branding, font: 'system' })}>system</button>;
  }

  test('leaves the Tailwind font untouched by default and ignores fonts saved by older versions', () => {
    localStorage.setItem('font', 'ibm-plex-sans');
    renderWithFont(undefined, 'ko');
    expect(rootFont()).toBe('');
  });

  test('applies the font the server injected and restores the system font', () => {
    renderWithFont('inter', 'en');
    expect(rootFont()).toContain('Inter Variable');
    fireEvent.click(screen.getByRole('button', { name: 'system' }));
    expect(rootFont()).toBe('');
  });

  test('follows the interface language in auto mode', () => {
    const changeLanguage = renderWithFont('auto', 'ko');
    expect(rootFont()).toContain('IBM Plex Sans KR');
    changeLanguage('ja');
    expect(rootFont()).toContain('IBM Plex Sans JP');
  });
});
