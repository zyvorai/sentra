// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { MigrationStatus, RuntimeMigrationCapability } from '../api/migrations'

export const fields = {
  remaining: 'Remaining data (MiB)',
  throughput: 'Effective transfer (MiB/s)',
  dirty: 'Dirty data rate (MiB/s)',
  lead: 'Pre-copy window (seconds)',
  overhead: 'Freeze, switch and validation (seconds)',
  budget: 'Downtime budget (seconds)',
  loss: 'Stress throughput reduction (%)',
}

export type Model = Record<keyof typeof fields, number>

export function valid(model: Model) {
  return (Object.keys(fields) as (keyof Model)[]).every(key => {
    const n = model[key]
    return Number.isSafeInteger(n) && n >= 0 && n <= 1_000_000_000
  }) && model.throughput > 0 && model.budget > 0 && model.loss < 100
}

// Integer hundredths of MiB avoid rounding a marginal miss into a pass.
// Saturate at the backlog when writes outrun transfer. In that case we
// cannot bound newly dirtied data and do not claim a downtime estimate.
function forecast(m: Model, loss: number) {
  const speed = m.throughput * (100 - loss)
  const net = speed - m.dirty * 100
  if (m.lead && net <= 0) return { speed: speed / 100, seconds: null, residual: null, margin: null, minimumLead: null }
  const initial = m.remaining * 100
  const residual = Math.max(0, initial - net * m.lead)
  const seconds = Math.ceil(residual / speed) + m.overhead
  const excess = initial - (m.budget - m.overhead) * speed
  const minimumLead = m.overhead > m.budget ? null : excess <= 0 ? 0 : net > 0 ? Math.ceil(excess / net) : null
  return { speed: speed / 100, seconds, residual: residual / 100, margin: m.budget - seconds, minimumLead }
}

export const attestations = {
  backup: 'Recovery point restored successfully in a test',
  target: 'Destination capacity, required shared storage and network verified',
  runtime: 'Selected backend matches source and destination',
  idle: 'No native migration or competing operation on this VM',
  rollback: 'Rollback owner, write fencing and abort criteria agreed',
}
export type Attestation = keyof typeof attestations
export type Evidence = {
  at: number
  inventory?: { name: string; state: string }[]
  checks?: { name: string; status: string }[]
  migrations?: Pick<MigrationStatus, 'vm_name' | 'state'>[]
  capabilities?: RuntimeMigrationCapability[]
}

export const lifetime = 5 * 60_000
const required = ['rsync', 'qemu-img', 'VM inventory', 'Active migrations']

export function assess(model: Model, vmName: string, backend: string,
  evidence: Evidence | undefined, confirmed: Attestation[], now: number) {
  if (!valid(model)) throw new Error('Invalid cutover assumptions')
  const normal = forecast(model, 0)
  const stress = forecast(model, model.loss)
  const blockers: string[] = []
  const vms = evidence?.inventory?.filter(v => v.name === vmName) ?? []
  if (vms.length !== 1 || vms[0].state !== 'running') blockers.push('Live rehearsal requires a running VM.')
  if (!evidence || !Number.isFinite(evidence.at) || evidence.at > now || now - evidence.at >= lifetime) {
    blockers.push('Refresh the host evidence.')
  }
  const checks = evidence?.checks ?? []
  for (const name of required) {
    const matches = checks.filter(c => c.name === name)
    if (matches.length !== 1 || matches[0].status !== 'ok') blockers.push(name + ' check missing or not clear.')
  }
  if (checks.some(c => !required.includes(c.name) && c.status !== 'ok')) blockers.push('Additional host checks need review.')
  if (!evidence?.migrations) blockers.push('Migration inventory unavailable.')
  else if (evidence.migrations.some(m => m.vm_name === vmName && !['completed', 'cancelled', 'failed'].includes(m.state))) {
    blockers.push('Existing migration for the selected VM.')
  }
  const matches = evidence?.capabilities?.filter(c => c.backend === backend) ?? []
  const cap = matches.length === 1 ? matches[0] : undefined
  if (!backend || cap?.live !== true || !cap.transports?.length || typeof cap.requiresSharedStorage !== 'boolean') {
    blockers.push('Select a backend with live migration support and a transport.')
  }
  if (model.lead && cap?.preCopy !== true) blockers.push('Pre-copy support unverified.')
  if (cap?.requiresSharedStorage && !confirmed.includes('target')) blockers.push('Backend requires shared storage.')
  if (stress.margin === null) blockers.push('Pre-copy cannot converge under stress.')
  else if (stress.margin < 0) blockers.push('Stress downtime exceeds budget.')
  const gates = (Object.keys(attestations) as Attestation[]).map(key => ({ key, description: attestations[key], confirmed: confirmed.includes(key) }))
  for (const gate of gates) if (!gate.confirmed) blockers.push('Confirm — ' + attestations[gate.key])
  return { schema: 'sentra.cutover.v1', status: blockers.length ? 'Hold' : 'Ready for operator review',
    capturedAtMs: evidence?.at ?? null, fields, model, normal, stress, gates, blockers,
    capability: { live: cap?.live === true, preCopy: cap?.preCopy === true, sharedStorage: cap?.requiresSharedStorage ?? null },
  }
}

export type Assessment = ReturnType<typeof assess>

export function advisory(plan: Assessment) {
  return {
    objective: 'Review the live migration rehearsal. Challenge the assumptions and propose a canary, abort criteria and rollback checks.',
    constraint: 'Advisory only. Use only the supplied summary. Do not contact systems or perform changes.',
    units: 'MiB, MiB/s, seconds. Loss is percent. Evidence timestamp is Unix milliseconds.',
    plan,
  }
}
