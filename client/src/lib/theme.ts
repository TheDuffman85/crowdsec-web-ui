import { createContext, useEffect, useState } from 'react';

export type ThemeMode = 'light' | 'system' | 'dark';

// THEME_BOOTSTRAP_SCRIPT in server/app.ts applies the theme before first paint
// using the same key, paths and rules. Keep the two in sync.
const STORAGE_KEY = 'theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';
const SIGNED_OUT_PATH = /\/(login|setup)\/?$/;

export const ThemeContext = createContext<ReturnType<typeof useTheme>>(['system', () => undefined]);

export function normalizeThemeMode(value: string | null): ThemeMode {
  return value === 'light' || value === 'dark' ? value : 'system';
}

/** Whether the page opened on a screen for signed-out visitors, for use until the session is known. */
export function isSignedOutPath(): boolean {
  return SIGNED_OUT_PATH.test(window.location.pathname);
}

function applyDark(dark: boolean) {
  document.documentElement.classList.toggle('dark', dark);
}

/**
 * The saved theme belongs to the user who signed in last, so signed-out screens follow the system
 * instead. The saved theme is kept for the next sign-in.
 */
export function useTheme(signedOut = false): [ThemeMode, (mode: ThemeMode) => void] {
  const [mode, setMode] = useState<ThemeMode>(() => normalizeThemeMode(localStorage.getItem(STORAGE_KEY)));

  const appliedMode = signedOut ? 'system' : mode;

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, mode);
  }, [mode]);

  useEffect(() => {
    if (appliedMode !== 'system') {
      applyDark(appliedMode === 'dark');
      return;
    }
    if (!window.matchMedia) return;
    const query = window.matchMedia(DARK_QUERY);
    const sync = (event: { matches: boolean }) => applyDark(event.matches);
    sync(query);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [appliedMode]);

  return [mode, setMode];
}
