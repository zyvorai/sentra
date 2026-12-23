// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

/** What the person chose: light (the default), dark, or follow the operating system. */
export type ThemePreference = 'system' | 'light' | 'dark'
/** What is actually painted. */
export type ResolvedTheme = 'light' | 'dark'

export const THEME_STORAGE_KEY = 'sentrad-theme'

/** What a first visit (nothing saved, or an unknown value) gets. */
export const DEFAULT_PREFERENCE: ThemePreference = 'light'

/** A stored value is trusted only if it is one of the three choices; anything else means the light default. */
export function parsePreference(raw: string | null | undefined): ThemePreference {
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : DEFAULT_PREFERENCE
}

export function resolveTheme(pref: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  if (pref === 'system') return systemPrefersDark ? 'dark' : 'light'
  return pref
}

/** Order used by the compact top-bar button: Dark, then Light, then System, then back. */
export function nextPreference(pref: ThemePreference): ThemePreference {
  if (pref === 'dark') return 'light'
  if (pref === 'light') return 'system'
  return 'dark'
}

export const THEME_LABELS: Record<ThemePreference, string> = {
  dark: 'Dark',
  light: 'Light',
  system: 'System',
}
