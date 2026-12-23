// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, expect, it } from 'vitest'
import { nextPreference, parsePreference, resolveTheme } from './theme'

describe('parsePreference', () => {
  it('keeps the three valid choices', () => {
    expect(parsePreference('light')).toBe('light')
    expect(parsePreference('dark')).toBe('dark')
    expect(parsePreference('system')).toBe('system')
  })
  it('treats a missing or unknown value as dark, so first visits are dark', () => {
    expect(parsePreference(null)).toBe('dark')
    expect(parsePreference(undefined)).toBe('dark')
    expect(parsePreference('')).toBe('dark')
    expect(parsePreference('midnight')).toBe('dark')
  })
})

describe('resolveTheme', () => {
  it('follows the operating system only for system', () => {
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
  })
  it('an explicit choice always wins over the operating system', () => {
    expect(resolveTheme('light', true)).toBe('light')
    expect(resolveTheme('dark', false)).toBe('dark')
  })
})

describe('nextPreference', () => {
  it('cycles dark, light, system and back', () => {
    expect(nextPreference('dark')).toBe('light')
    expect(nextPreference('light')).toBe('system')
    expect(nextPreference('system')).toBe('dark')
  })
})
