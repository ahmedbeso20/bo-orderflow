'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

type Theme = 'light' | 'dark';
type StoredTheme = 'light' | 'dark' | null;

const STORAGE_KEY = 'orderflow_theme';

interface ThemeContextValue {
  theme: Theme;
  toggle: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({ theme: 'light', toggle: () => {} });

function readStoredTheme(): StoredTheme {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    return saved === 'dark' || saved === 'light' ? saved : null;
  } catch {
    return null;
  }
}

function writeStoredTheme(value: StoredTheme) {
  try {
    if (value === null) {
      window.localStorage.removeItem(STORAGE_KEY);
    } else {
      window.localStorage.setItem(STORAGE_KEY, value);
    }
  } catch {
    // Storage blocked or unavailable; theme still applies for current page session
  }
}

function getSystemTheme(): Theme {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyThemeToDom(stored: StoredTheme): Theme {
  const resolved: Theme = stored ?? getSystemTheme();
  document.documentElement.classList.toggle('dark', resolved === 'dark');
  const meta = document.querySelector<HTMLMetaElement>('meta[name="color-scheme"]');
  if (meta) {
    meta.content = stored ?? 'light dark';
  }
  return resolved;
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setTheme] = useState<Theme>('light');

  useEffect(() => {
    setTheme(applyThemeToDom(readStoredTheme()));

    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onMediaChange = () => {
      // Never clear an explicit stored override when system scheme changes to match it
      const currentStored = readStoredTheme();
      if (currentStored === null) {
        setTheme(applyThemeToDom(null));
      }
    };

    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY || e.key === null) {
        setTheme(applyThemeToDom(readStoredTheme()));
      }
    };

    mql.addEventListener('change', onMediaChange);
    window.addEventListener('storage', onStorage);
    return () => {
      mql.removeEventListener('change', onMediaChange);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const toggle = useCallback(() => {
    const currentResolved = readStoredTheme() ?? (document.documentElement.classList.contains('dark') ? 'dark' : 'light');
    const target: Theme = currentResolved === 'dark' ? 'light' : 'dark';
    const nextStored: StoredTheme = target === getSystemTheme() ? null : target;
    writeStoredTheme(nextStored);
    setTheme(applyThemeToDom(nextStored));
  }, []);

  return <ThemeContext.Provider value={{ theme, toggle }}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  return useContext(ThemeContext);
}
