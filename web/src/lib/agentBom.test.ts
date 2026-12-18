// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import { bomFileName } from './agentBom'

describe('bomFileName', () => {
  it('names the file after the agent and a short version', () => {
    expect(bomFileName('invoice-check', '15ab785375ebdeadbeef')).toBe('invoice-check-15ab785375eb.cdx.json')
  })
  it('never lets an agent name escape the folder or hide the file', () => {
    expect(bomFileName('../etc/passwd', 'ab')).toBe('__etc_passwd-ab.cdx.json')
    expect(bomFileName('..', 'ab')).not.toMatch(/^\./)
    expect(bomFileName('a/b', 'c d')).toBe('a_b-c_d.cdx.json')
  })
})
