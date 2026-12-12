import { createContext, useEffect, useState } from 'react';

export type ThemeMode = 'light' | 'system' | 'dark';

// THEME_BOOTSTRAP_SCRIPT in server/app.ts applies the saved theme before first
// paint using the same key and rules. Keep the two in sync.
const STORAGE_KEY = 'theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

export const ThemeContext = createContext<ReturnType<typeof useTheme>>(['system', () => undefined]);

export function normalizeThemeMode(value: string | null): ThemeMode {
  return value === 'light' || value === 'dark' ? value : 'system';
}

function applyDark(dark: boolean) {
  document.documentElement.classList.toggle('dark', dark);
}

export function useTheme(): [ThemeMode, (mode: ThemeMode) => void] {
  const [mode, setMode] = useState<ThemeMode>(() => normalizeThemeMode(localStorage.getItem(STORAGE_KEY)));

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, mode);
    if (mode !== 'system') {
      applyDark(mode === 'dark');
      return;
    }
    if (!window.matchMedia) return;
    const query = window.matchMedia(DARK_QUERY);
    const sync = (event: { matches: boolean }) => applyDark(event.matches);
    sync(query);
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  }, [mode]);

  return [mode, setMode];
}
