// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { createContext, useContext, useState, useEffect, useCallback, useMemo, ReactNode } from 'react'
import {
  DEFAULT_PREFERENCE,
  THEME_STORAGE_KEY,
  nextPreference,
  parsePreference,
  resolveTheme,
  type ResolvedTheme,
  type ThemePreference,
} from '../lib/theme'

/** Kept for callers that only know light and dark. */
export type AppTheme = ResolvedTheme

interface ThemeContextType {
  /** What the person chose: system, light or dark. */
  preference: ThemePreference
  /** What is painted right now (system resolved against the OS). */
  theme: ResolvedTheme
  setPreference: (p: ThemePreference) => void
  /** Advance dark, light, system, dark. */
  cyclePreference: () => void
  /** Flip the painted theme to an explicit light or dark choice. */
  toggleTheme: () => void
  setTheme: (t: ResolvedTheme) => void
}

const ThemeContext = createContext<ThemeContextType>({
  preference: DEFAULT_PREFERENCE,
  theme: 'light',
  setPreference: () => {},
  cyclePreference: () => {},
  toggleTheme: () => {},
  setTheme: () => {},
})

const DARK_QUERY = '(prefers-color-scheme: dark)'

function systemPrefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches
}

function storedPreference(): ThemePreference {
  try {
    return parsePreference(localStorage.getItem(THEME_STORAGE_KEY))
  } catch {
    return DEFAULT_PREFERENCE
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreferenceState] = useState<ThemePreference>(storedPreference)
  const [systemDark, setSystemDark] = useState<boolean>(systemPrefersDark)

  // Track the operating-system setting so "System" follows it live.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const mq = window.matchMedia(DARK_QUERY)
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  const theme = resolveTheme(preference, systemDark)

  useEffect(() => {
    const root = document.documentElement
    if (theme === 'dark') {
      root.setAttribute('data-theme', 'dark')
    } else {
      root.removeAttribute('data-theme')
    }
  }, [theme])

  // Only an explicit choice is saved, so a first visit stays on the default until the person picks something.
  const setPreference = useCallback((p: ThemePreference) => {
    setPreferenceState(p)
    try {
      localStorage.setItem(THEME_STORAGE_KEY, p)
    } catch {
      // localStorage unavailable (private mode, etc.): the choice just won't persist
    }
  }, [])
  const cyclePreference = useCallback(() => setPreference(nextPreference(preference)), [setPreference, preference])
  const setTheme = useCallback((t: ResolvedTheme) => setPreference(t), [setPreference])
  const toggleTheme = useCallback(() => setPreference(theme === 'dark' ? 'light' : 'dark'), [setPreference, theme])

  const value = useMemo(
    () => ({ preference, theme, setPreference, cyclePreference, toggleTheme, setTheme }),
    [preference, theme, setPreference, cyclePreference, toggleTheme, setTheme],
  )
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
}

export function useTheme() {
  return useContext(ThemeContext)
}
