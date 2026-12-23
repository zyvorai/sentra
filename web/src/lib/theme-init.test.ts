// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { afterEach, describe, expect, it, vi } from 'vitest'
import source from '../../public/theme-init.js?raw'

/** Runs the real script against fake browser globals (the suite has no DOM) and returns the data-theme it set. */
function run(stored: string | null, osDark: boolean): string | null {
  let attr: string | null = null
  vi.stubGlobal('document', { documentElement: { setAttribute: (_k: string, v: string) => (attr = v) } })
  vi.stubGlobal('localStorage', { getItem: () => stored })
  vi.stubGlobal('window', { matchMedia: () => ({ matches: osDark }) })
  new Function(source)()
  return attr
}

afterEach(() => vi.unstubAllGlobals())

describe('theme-init.js (runs before first paint)', () => {
  it('first visit is dark, whatever the operating system says', () => {
    expect(run(null, false)).toBe('dark')
    expect(run(null, true)).toBe('dark')
    expect(run('garbage', false)).toBe('dark')
  })
  it('a saved choice wins', () => {
    expect(run('light', true)).toBeNull()
    expect(run('dark', false)).toBe('dark')
  })
  it('system follows the operating system', () => {
    expect(run('system', true)).toBe('dark')
    expect(run('system', false)).toBeNull()
  })
})
