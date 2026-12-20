// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, expect, it } from 'vitest'
import { check, view } from './cloudFixtures'
import { capacityText, checkLabel, guardTone, headline, kvmText, mtuText, orNotReported, peerStatusText, readout, summarize, tally } from './cloud'

describe('headline', () => {
  it('is ready only when KVM is there and nothing warns', () => {
    expect(headline(view()).title).toBe('Ready for FluxVM')
  })
  it('names a missing KVM first, even on a host that is not a cloud', () => {
    const v = view({ cloud: false, provider: 'other', kvm: { dev_kvm: false, cpu_virt_flags: false, nested: false, bare_metal: true }, ok: false })
    expect(headline(v)).toMatchObject({ tone: 'bad', title: 'KVM missing' })
  })
  it('says not a cloud host without calling it a problem', () => {
    expect(headline(view({ cloud: false, provider: 'other' }))).toMatchObject({ tone: 'idle', title: 'Not a cloud host' })
  })
  it('says metadata unreachable when the provider is known but nothing answered', () => {
    const v = view({ conditions: [{ kind: 'metadata_unreachable', title: 'x', detail: 'd', remediation: 'r' }] })
    expect(headline(v)).toMatchObject({ tone: 'warn', title: 'Metadata unreachable' })
  })
  it('warns when a check is not a pass', () => {
    expect(headline(view({ checks: [check('spot', 'warn')] })).title).toBe('Ready, with warnings')
  })
})

describe('check strip words', () => {
  const checks = [check('dev_kvm', 'pass'), check('spot', 'warn', 'reclaimable', 'keep backups'), check('disk', 'fail', 'low')]
  it('tallies and summarises in words', () => {
    expect(tally(checks)).toEqual({ pass: 1, warn: 1, fail: 1 })
    expect(summarize(checks)).toBe('3 preflight checks: 1 pass, 1 warning, 1 fail.')
    expect(summarize([check('a', 'pass')])).toBe('1 preflight check: 1 pass, 0 warnings, 0 fails.')
  })
  it('does not invent a summary for an empty list', () => {
    expect(summarize([])).toBe('No preflight checks were reported.')
  })
  it('reads one check with its fix only when it is not a pass', () => {
    expect(readout(checks[1])).toBe('Spot capacity: Warning. reclaimable Fix: keep backups')
    expect(readout(check('dev_kvm', 'pass', 'present', 'ignored'))).toBe('/dev/kvm: Pass. present')
  })
  it('falls back to a readable name for an unknown check', () => {
    expect(checkLabel('some_new_check')).toBe('some new check')
  })
})

describe('plain facts', () => {
  it('shows empty fields as what they are', () => {
    expect(orNotReported('')).toBe('Not reported')
    expect(orNotReported('', 'Not a cloud host')).toBe('Not a cloud host')
    expect(orNotReported('us-east-1')).toBe('us-east-1')
  })
  it('words capacity without guessing when there is no metadata', () => {
    expect(capacityText(view({ spot: true }))).toBe('Spot or preemptible')
    expect(capacityText(view())).toBe('Not spot')
    expect(capacityText(view({ cloud: false }))).toBe('Not applicable')
    expect(capacityText(view({ conditions: [{ kind: 'metadata_unreachable', title: '', detail: '', remediation: '' }] }))).toBe('Unknown (no metadata)')
  })
  it('words KVM and MTU', () => {
    expect(kvmText(view())).toBe('/dev/kvm present (nested)')
    expect(kvmText(view({ kvm: { dev_kvm: false, cpu_virt_flags: true, nested: true, bare_metal: false } }))).toContain('CPU exposes vmx/svm')
    expect(mtuText({ interface: 'ens5', mtu: 9001 })).toBe('9001 on ens5')
    expect(mtuText({ interface: 'ens5', mtu: null })).toBe('ens5: not readable')
    expect(mtuText({ interface: '', mtu: null })).toBe('No default route')
  })
  it('gives only an active guard the ok tone', () => {
    expect(guardTone('active')).toBe('ok')
    expect(guardTone('inactive')).toBe('warn')
    expect(guardTone('unknown')).toBe('idle')
    expect(guardTone('not_applicable')).toBe('idle')
  })
  it('says why a peer has no facts', () => {
    expect(peerStatusText('unreachable')).toBe('Unreachable')
    expect(peerStatusText('unauthorized')).toBe('Refused the token')
    expect(peerStatusText('error')).toBe('No answer')
  })
})
