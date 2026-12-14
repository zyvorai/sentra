// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { compileControls, initialControls, type Controls } from './deploymentControls'
import { pin, selectionProblems } from './skillPins'
import type { AgentManifest, SkillRecord } from '../api/agents'

export interface Compute {
  runtime: NonNullable<AgentManifest['runtime']>
  backend: NonNullable<AgentManifest['cell_backend']>
  confidential: NonNullable<AgentManifest['confidential']>
  owner: string
  cpu: string
  memory: string
  gpu: string
}
export const defaults: Compute = {
  runtime: 'node',
  backend: 'template',
  confidential: 'off',
  owner: '',
  cpu: '',
  memory: '',
  gpu: '',
}

export interface Deployment {
  controls?: Controls
  skills?: SkillRecord[]
  skillScope?: string
  compute: Compute
  name: string
  template: string
  runtimePort: string
  warmPoolSize: string
  maxConcurrentSessions: string
  idleHibernateSeconds: string
  ttlSeconds: string
  perUserHome: boolean
  admin: boolean
  credentials: string[]
  egressHosts: string[]
  allowPrivateNetworks: boolean
}

// Validate the same draft used for the request. Machine-specific limits and
// tenant-prefixed volume names are resolved by the server.
export function plan(d: Deployment) {
  const c = d.compute
  const problems: string[] = []
  const name = d.name.trim()
  const home = !d.admin || d.perUserHome
  if (!name) problems.push('Name is required.')
  else if (d.admin && (!/^[a-zA-Z0-9._-]{1,80}$/.test(name) || name === '.' || name === '..'))
    problems.push('Use 1–80 letters, digits, dots, underscores or hyphens for the agent name.')
  if (!d.template.trim()) problems.push('Template is required.')
  if (
    home &&
    d.admin &&
    name &&
    (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,29}$/.test(name) || name.includes('..'))
  )
    problems.push(
      'Per-user home needs a name of up to 30 characters starting with a letter or digit, without consecutive dots.',
    )
  function integer(label: string, raw: string, min = 1, max = Number.MAX_SAFE_INTEGER) {
    const n = Number(raw)
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n) || n < min || n > max) {
      problems.push(
        label +
          ' must be a whole number ' +
          (max === Number.MAX_SAFE_INTEGER ? 'of at least ' + min : 'from ' + min + ' to ' + max) +
          '.',
      )
    }
    return n
  }
  const port = integer('Runtime port', d.runtimePort, 1, 65535)
  const pool = integer('Warm pool size', d.warmPoolSize || '0', 0, 64)
  const ttl = d.ttlSeconds ? integer('TTL', d.ttlSeconds) : undefined
  const limit = d.maxConcurrentSessions
    ? integer('Max concurrent sessions', d.maxConcurrentSessions)
    : undefined
  const idle = d.idleHibernateSeconds ? integer('Idle hibernation', d.idleHibernateSeconds) : undefined
  const gpu = c.gpu ? integer('GPUs', c.gpu, 1, 8) : undefined
  if (!!c.cpu !== !!c.memory)
    problems.push('Specify both vCPUs and memory or leave both blank for template sizing.')
  const resources =
    c.cpu && c.memory
      ? { vcpus: integer('vCPUs', c.cpu, 1, 255), memory_mib: integer('Memory (MiB)', c.memory, 128) }
      : undefined
  if (home && c.backend === 'firecracker')
    problems.push('Per-user storage needs a QEMU-backed template. Firecracker cannot mount it.')
  if (home && c.confidential === 'required')
    problems.push('Required confidential computing cannot mount a home volume.')
  if (gpu && c.backend !== 'qemu') problems.push('GPU passthrough requires the QEMU backend.')
  if (gpu && c.confidential !== 'off')
    problems.push('GPU passthrough cannot be combined with confidential computing.')
  const incompatible = [
    home && 'per-user storage',
    gpu && 'GPU passthrough',
    c.confidential !== 'off' && 'confidential computing',
  ]
    .filter(Boolean)
    .join(', ')
  if (incompatible && pool > 0) problems.push('Warm pools are incompatible with ' + incompatible + '.')
  if (incompatible && idle) problems.push('Idle hibernation is incompatible with ' + incompatible + '.')
  const owner = c.owner.trim()
  if (Array.from(owner).length > 120 || /\p{Cc}/u.test(owner))
    problems.push('Owner must be plain text of up to 120 characters.')
  const controls = compileControls(d.controls ?? initialControls, d.egressHosts)
  problems.push(...controls.problems)
  const skills = d.skills ?? []
  const scope = d.skillScope?.trim() ?? ''
  problems.push(...selectionProblems(skills, scope))
  if (problems.length) return { problems, manifest: null }
  const clean = (values: string[]) => values.map((v) => v.trim()).filter(Boolean)
  const manifest: AgentManifest = {
    ...controls.fields,
    ...(skills.length > 0 && { skills: skills.map(pin) }),
    ...(skills.some(s => s.scope) && { skill_scope: scope }),
    template: d.template.trim(),
    credentials: clean(d.credentials),
    egress_allow_hosts: clean(d.egressHosts),
    allow_private_networks: d.allowPrivateNetworks,
    runtime_port: port,
    warm_pool_size: pool,
    ...(ttl && { ttl_seconds: ttl }),
    ...(limit && { max_concurrent_sessions: limit }),
    ...(idle && { idle_hibernate_seconds: idle }),
    ...(home && { home_volume: { per_user: true } }),
    ...(c.owner.trim() && { owner: c.owner.trim() }),
    ...(c.runtime !== 'node' && { runtime: c.runtime }),
    ...(c.backend !== 'template' && { cell_backend: c.backend }),
    ...(c.confidential !== 'off' && { confidential: c.confidential }),
    ...(resources && { resources }),
    ...(gpu && { gpus: gpu }),
  }
  return { manifest, problems }
}

export function computeLabel(m: AgentManifest) {
  const size = m.resources
    ? m.resources.vcpus + ' vCPU · ' + m.resources.memory_mib + ' MiB'
    : 'Template sizing'
  return [
    m.runtime ?? 'node',
    m.cell_backend ?? 'template',
    size,
    m.gpus && m.gpus + ' GPU',
    m.confidential && m.confidential !== 'off' && 'Confidential ' + m.confidential,
  ]
    .filter(Boolean)
    .join(' · ')
}

export function footprint(m: AgentManifest) {
  const active = m.max_concurrent_sessions
  if (!active) return null
  const cells = BigInt(active) + BigInt(m.warm_pool_size ?? 0)
  return {
    cells: String(cells),
    cpu: m.resources ? String(cells * BigInt(m.resources.vcpus)) : null,
    memory: m.resources ? String(cells * BigInt(m.resources.memory_mib)) : null,
    gpu: String(BigInt(active) * BigInt(m.gpus ?? 0)),
  }
}
