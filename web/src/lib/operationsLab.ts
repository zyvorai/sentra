// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { AgentRecord, RunReport, SessionView } from '../api/agents'
import type { VM } from '../api/vm'

export type Shape = Pick<VM, 'state' | 'cpus' | 'memory'>
export const roles = ['Diagnosis', 'Recovery', 'Verification'] as const
export const missions = {
  incident: 'Diagnose the incident, cite evidence, and propose a reversible recovery with checks.',
  migration: 'Assess migration readiness and propose a canary, cutover checks and rollback criteria.',
  capacity: 'Review compute requirements and identify capacity risks and validation checks.',
}

export function signals(lines: string[]) {
  const count = (pattern: RegExp) => lines.filter(line => pattern.test(line)).length
  return {
    sampled: lines.length,
    memory: count(/out of memory|oom.kill|killed process/i),
    storage: count(/no space left|read.only file system|i\/o error/i),
    network: count(/connection (refused|timed out)|no route to host|dns failure/i),
    panic: count(/kernel panic|fatal exception/i),
  }
}

export function rehearse(vm: Shape, evidence: ReturnType<typeof signals>, target: Shape) {
  const checks = [
    { label: 'Target is running', pass: target.state === 'running' },
    { label: 'CPU allocation preserved', pass: target.cpus >= vm.cpus },
    { label: 'Memory allocation preserved', pass: target.memory >= vm.memory },
    { label: 'Memory headroom after OOM', pass: !evidence.memory || target.memory > vm.memory },
  ]
  const review: string[] = []
  if (evidence.storage) review.push('Check volume health and free space before restarting.')
  if (evidence.network) review.push('Verify DNS, routes and service reachability.')
  if (evidence.panic) review.push('Preserve crash evidence and validate a known-good boot image.')
  if (!evidence.sampled) review.push('Collect boot logs before drawing conclusions.')
  return { checks, review, rollback: { state: vm.state, cpus: vm.cpus, memory: vm.memory } }
}

type Capacity = { cpus: number; memory: number; gpus: number }
type Resource = Capacity & { name: string }
const valid = (v: number, min: number) => Number.isSafeInteger(v) && v >= min
export function waves(items: Resource[], limit: Capacity) {
  if (!valid(limit.cpus, 1) || !valid(limit.memory, 1) || !valid(limit.gpus, 0)) {
    throw new Error('Enter positive CPU and memory limits and a nonnegative GPU count.')
  }
  const batches: (Capacity & { names: string[] })[] = []
  const blocked: string[] = []
  for (const item of [...items].sort((a, b) => b.memory - a.memory || b.cpus - a.cpus)) {
    if (!valid(item.cpus, 1) || !valid(item.memory, 1) || !valid(item.gpus, 0) ||
        item.cpus > limit.cpus || item.memory > limit.memory || item.gpus > limit.gpus) {
      blocked.push(item.name)
      continue
    }
    let batch = batches.find(row => row.cpus + item.cpus <= limit.cpus &&
      row.memory + item.memory <= limit.memory && row.gpus + item.gpus <= limit.gpus)
    if (!batch) {
      batch = { names: [], cpus: 0, memory: 0, gpus: 0 }
      batches.push(batch)
    }
    batch.names.push(item.name)
    batch.cpus += item.cpus
    batch.memory += item.memory
    batch.gpus += item.gpus
  }
  return { batches, blocked }
}

export function agentShape({ name, manifest }: AgentRecord): Resource {
  return { name, cpus: manifest.resources?.vcpus ?? 0, memory: manifest.resources?.memory_mib ?? 0,
    gpus: manifest.gpus ?? 0 }
}

export function proposal(agent: AgentRecord, group: string, seat: number, input: object, previous?: SessionView) {
  if (!/^[a-f0-9]{64}$/.test(agent.digest_sha256) || agent.version !== agent.digest_sha256.slice(0, 12)) {
    throw new Error('Refresh the deployment before starting.')
  }
  if (previous && (previous.agent !== agent.name || !finished(previous.status))) throw new Error('Invalid previous run')
  return { expected_digest_sha256: agent.digest_sha256, request: {
    agent: agent.name, request_id: 'lab:' + group + ':' + seat, start_policy: 'cold-only',
    ...(previous ? { rerun_of: previous.id } : {}), input,
  } }
}

export const finished = (status: string) => ['completed', 'failed', 'expired', 'cancelled'].includes(status)

export function compareEvidence(session: SessionView, report: RunReport) {
  if (session.id !== report.session_id || session.agent !== report.agent || session.status !== report.status) {
    throw new Error('Report does not match this run')
  }
  const passed = report.checked.filter(row => row.result === 'passed').length
  const failed = report.checked.length - passed
  const gaps = report.not_checked.length + report.remaining.length
  const reviewable = session.status === 'completed' && passed > 0 && !failed && !gaps
  return { passed, failed, gaps, reviewable }
}

export function shortlist(agents: AgentRecord[], mission: keyof typeof missions) {
  const keywords = mission === 'incident' ? /incident|sre|debug|recovery/i :
    mission === 'migration' ? /migrat|transiva|vmware|cutover/i : /gpu|capacity|compute|gryvia/i
  const score = (a: AgentRecord) => {
    const m = a.manifest
    return Number(keywords.test([a.name, m.role, ...(m.skills ?? [])].join(' '))) * 2 +
      Number(m.egress_mode === 'deny')
  }
  return [...agents].sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name)).slice(0, 3)
}
