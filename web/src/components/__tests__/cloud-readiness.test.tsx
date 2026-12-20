// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { CloudPeer } from '../../api/cloud'
import { check, view } from '../../lib/cloudFixtures'
import { Banner, Conditions, HostFacts, PeerCard } from '../../pages/CloudReadiness'
import { CheckStrip } from '../CheckStrip'

const html = (n: React.ReactElement) => renderToStaticMarkup(n)

describe('CheckStrip', () => {
  const checks = [check('dev_kvm', 'pass', '/dev/kvm present'), check('spot', 'warn', 'reclaimable', 'keep backups'), check('disk', 'fail', 'low', 'attach a disk')]
  it('has a text summary, one tab stop and a readout that starts on the first problem', () => {
    const out = html(<CheckStrip checks={checks} />)
    expect(out).toContain('3 preflight checks: 1 pass, 1 warning, 1 fail.')
    expect(out.match(/tabindex="0"/g)).toHaveLength(1)
    expect(out.match(/tabindex="-1"/g)).toHaveLength(2)
    expect(out).toContain('aria-live="polite"')
    expect(out).toContain('Spot capacity: Warning. reclaimable Fix: keep backups')
  })
  it('marks each cell with a glyph and a name, not only a colour', () => {
    const out = html(<CheckStrip checks={checks} />)
    expect(out).toContain('aria-label="/dev/kvm: Pass"')
    expect(out).toContain('aria-label="Image disk space: Fail"')
    expect(out).toContain('✓')
    expect(out).toContain('✕')
  })
  it('starts on the first check when everything passes', () => {
    expect(html(<CheckStrip checks={[check('dev_kvm', 'pass', 'present')]} />)).toContain('/dev/kvm: Pass. present')
  })
  it('says so when there are no checks', () => {
    const out = html(<CheckStrip checks={[]} />)
    expect(out).toContain('No preflight checks were reported.')
    expect(out).not.toContain('<button')
  })
})

describe('honest states', () => {
  it('not a cloud host: no region or instance is invented', () => {
    const v = view({ cloud: false, provider: 'other', region: '', zone: '', instance_type: '', instance_id: '', imds_guard: { state: 'not_applicable', detail: 'not a cloud host: there is no metadata endpoint to guard', remediation: '' },
      conditions: [{ kind: 'not_cloud', title: 'Not a cloud host', detail: 'No public cloud was recognised', remediation: '' }] })
    const out = html(<><Banner v={v} /><Conditions v={v} /><HostFacts v={v} /></>)
    expect(out).toContain('Not a cloud host')
    expect(out).toContain('No public cloud was recognised')
    expect(out).toContain('Capacity</dt><dd>Not applicable')
    expect(out).not.toContain('us-east-1')
    expect(out).not.toContain('Fix:')
  })
  it('metadata unreachable: keeps the provider, empties the fields, shows the remediation', () => {
    const v = view({ region: '', zone: '', instance_type: '', instance_id: '', conditions: [{ kind: 'metadata_unreachable', title: 'Metadata unreachable', detail: 'did not answer', remediation: 'check the firewall' }] })
    const out = html(<><Banner v={v} /><Conditions v={v} /><HostFacts v={v} /></>)
    expect(out).toContain('Metadata unreachable')
    expect(out).toContain('Fix:</strong> check the firewall')
    expect(out).toContain('Not reported (metadata unreachable)')
    expect(out).toContain('AWS')
  })
  it('KVM missing: blocked, with the provider remediation', () => {
    const v = view({ kvm: { dev_kvm: false, cpu_virt_flags: false, nested: true, bare_metal: false }, ok: false,
      conditions: [{ kind: 'kvm_missing', title: 'KVM missing', detail: '/dev/kvm missing', remediation: 'AWS: enable NestedVirtualization' }] })
    const out = html(<><Banner v={v} /><Conditions v={v} /></>)
    expect(out).toContain('Blocked')
    expect(out).toContain('KVM missing')
    expect(out).toContain('AWS: enable NestedVirtualization')
  })
  it('inactive guard gets its own remediation; unknown and active do not', () => {
    const inactive = view({ imds_guard: { state: 'inactive', detail: 'not loaded', remediation: 'run imds-guard.sh install' } })
    expect(html(<Conditions v={inactive} />)).toContain('run imds-guard.sh install')
    expect(html(<Conditions v={view({ imds_guard: { state: 'unknown', detail: 'cannot read nft', remediation: '' } })} />)).toBe('')
    expect(html(<Conditions v={view()} />)).toBe('')
  })
})

describe('per-host cards', () => {
  const base = { id: 'p', name: 'gcp-eu', url: 'https://x' }
  it('shows a reachable peer as a card', () => {
    const p: CloudPeer = { ...base, status: 'ok', view: view({ provider: 'gcp', region: 'europe-west1' }) }
    const out = html(<PeerCard p={p} />)
    expect(out).toContain('gcp-eu')
    expect(out).toContain('europe-west1')
  })
  it('shows an unreachable peer as a reason, never an empty card of facts', () => {
    const out = html(<PeerCard p={{ ...base, status: 'unreachable', message: 'timed out' }} />)
    expect(out).toContain('Unreachable')
    expect(out).toContain('timed out')
    expect(out).not.toContain('Region')
  })
  it('an ok peer without a view is treated as no answer', () => {
    expect(html(<PeerCard p={{ ...base, status: 'ok' }} />)).toContain('No answer')
  })
})
