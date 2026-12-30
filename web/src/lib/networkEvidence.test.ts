// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, expect, it } from 'vitest'
import { networkEntries } from './networkEvidence'
import { timelineTone } from './merionView'

const at = '2026-12-30T10:00:00Z'

describe('networkEntries', () => {
  it('words a drop and marks it host-observed', () => {
    const [e] = networkEntries([
      { seq: 1, at, action: 'net.drop', detail: { destination: '8.8.8.8', port: 53, protocol: 'udp', reason: 'udp-deny', packets: 1 } },
    ])
    expect(e).toEqual({ label: 'Dropped: udp to 8.8.8.8:53, 1 packet (udp-deny)', kind: 'net.drop', at, source: 'host-observed' })
  })

  it('brackets an IPv6 address and words overflow totals', () => {
    const labels = networkEntries([
      { seq: 1, at, action: 'net.drop', detail: { destination: 'fd00::1', port: 443, protocol: 'tcp', reason: 'cidr-miss', packets: 3 } },
      { seq: 2, at, action: 'net.drop', detail: { overflow: true, destinations: 4, packets: 9 } },
      { seq: 3, at, action: 'net.drop', detail: { overflow: true, packets: 2 } },
    ]).map((e) => e.label)
    expect(labels).toEqual([
      'Dropped: tcp to [fd00::1]:443, 3 packets (cidr-miss)',
      'Network drops to 4 other destinations: 9 packets',
      'Network drops not listed one by one: 2 packets',
    ])
  })

  it('never words unreadable counters like a quiet run', () => {
    const [failed, stopped] = networkEntries([
      { seq: 1, at, action: 'net.coverage', detail: { state: 'failed' } },
      { seq: 2, at, action: 'net.coverage', detail: { state: 'stopped', last_read_ok: false } },
    ])
    expect(timelineTone(`${failed.kind} ${failed.label}`)).toBe('danger')
    expect(timelineTone(`${stopped.kind} ${stopped.label}`)).toBe('danger')
  })

  it('ignores other rows and a missing list', () => {
    expect(networkEntries(undefined)).toEqual([])
    expect(networkEntries([{ seq: 1, at, action: 'net.other' }])).toEqual([])
  })
})
