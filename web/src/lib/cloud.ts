// Copyright 2026 Zyvor AI Labs · https://zyvor.dev
// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0

import type { CheckStatus, CloudCheck, CloudProvider, CloudView, GuardState } from '../api/cloud'

export const PROVIDER_LABEL: Record<CloudProvider, string> = {
  aws: 'AWS',
  gcp: 'Google Cloud',
  azure: 'Azure',
  digitalocean: 'DigitalOcean',
  oci: 'Oracle Cloud',
  other: 'Not a cloud host',
}

export const CHECK_LABEL: Record<string, string> = {
  provider: 'Provider',
  metadata: 'Instance metadata',
  cpu_virt_flags: 'CPU virtualization',
  dev_kvm: '/dev/kvm',
  kernel_modules: 'Kernel modules',
  spot: 'Spot capacity',
  time_sync: 'Time sync',
  disk: 'Image disk space',
}

export function checkLabel(name: string): string {
  return CHECK_LABEL[name] ?? name.replace(/_/g, ' ')
}

/** Glyphs travel with the colour, so the verdict never rests on colour alone. */
export const STATUS_GLYPH: Record<CheckStatus, string> = { pass: '✓', warn: '!', fail: '✕' }
export const STATUS_WORD: Record<CheckStatus, string> = { pass: 'Pass', warn: 'Warning', fail: 'Fail' }

export interface Tally { pass: number; warn: number; fail: number }

export function tally(checks: CloudCheck[]): Tally {
  const t = { pass: 0, warn: 0, fail: 0 }
  for (const c of checks) t[c.status] += 1
  return t
}

/** The text twin of the check strip: everything the chart shows, in words. */
export function summarize(checks: CloudCheck[]): string {
  if (!checks.length) return 'No preflight checks were reported.'
  const t = tally(checks)
  const n = checks.length
  return `${n} preflight check${n === 1 ? '' : 's'}: ${t.pass} pass, ${t.warn} warning${t.warn === 1 ? '' : 's'}, ${t.fail} fail${t.fail === 1 ? '' : 's'}.`
}

/** One line for the readout under the strip. */
export function readout(c: CloudCheck): string {
  return `${checkLabel(c.name)}: ${STATUS_WORD[c.status]}. ${c.detail}${c.fix && c.status !== 'pass' ? ` Fix: ${c.fix}` : ''}`
}

export type Tone = 'ok' | 'warn' | 'bad' | 'idle'

export interface Headline { tone: Tone; title: string; detail: string }

/** The one-line state of a host. Order matters: a missing KVM outranks everything, because FluxVM cannot start without it. */
export function headline(v: CloudView): Headline {
  if (!v.kvm.dev_kvm) {
    return { tone: 'bad', title: 'KVM missing', detail: 'FluxVM microVMs cannot start on this host until /dev/kvm exists.' }
  }
  if (!v.cloud) {
    return { tone: 'idle', title: 'Not a cloud host', detail: 'No public cloud was recognised. KVM is available, so FluxVM can run here.' }
  }
  if (v.conditions.some((c) => c.kind === 'metadata_unreachable')) {
    return { tone: 'warn', title: 'Metadata unreachable', detail: 'The provider was recognised, but its metadata service did not answer, so region, zone and instance fields are empty.' }
  }
  if (!v.ok || v.checks.some((c) => c.status !== 'pass')) {
    return { tone: 'warn', title: 'Ready, with warnings', detail: 'KVM is available. Review the warnings below.' }
  }
  return { tone: 'ok', title: 'Ready for FluxVM', detail: 'KVM is available and every preflight check passed.' }
}

export const GUARD_WORD: Record<GuardState, string> = {
  active: 'Active',
  inactive: 'Not active',
  unknown: 'Unknown',
  not_applicable: 'Not applicable',
}

export function guardTone(s: GuardState): Tone {
  return s === 'active' ? 'ok' : s === 'inactive' ? 'warn' : 'idle'
}

export function mtuText(m: CloudView['mtu']): string {
  if (m.mtu == null) return m.interface ? `${m.interface}: not readable` : 'No default route'
  return `${m.mtu} on ${m.interface}`
}

/** An empty field is shown as what it is, not as a blank or a guess. */
export function orNotReported(s: string, why = 'Not reported'): string {
  return s || why
}

export function capacityText(v: CloudView): string {
  if (!v.cloud) return 'Not applicable'
  if (v.conditions.some((c) => c.kind === 'metadata_unreachable')) return 'Unknown (no metadata)'
  return v.spot ? 'Spot or preemptible' : 'Not spot'
}

export function kvmText(v: CloudView): string {
  if (v.kvm.dev_kvm) return v.kvm.bare_metal ? '/dev/kvm present (bare metal)' : '/dev/kvm present (nested)'
  return v.kvm.cpu_virt_flags ? '/dev/kvm missing (CPU exposes vmx/svm)' : '/dev/kvm missing (no vmx/svm)'
}

/** Why a peer has no card of facts. */
export function peerStatusText(status: string): string {
  switch (status) {
    case 'unreachable': return 'Unreachable'
    case 'unauthorized': return 'Refused the token'
    case 'token_missing': return 'Token needed'
    default: return 'No answer'
  }
}
