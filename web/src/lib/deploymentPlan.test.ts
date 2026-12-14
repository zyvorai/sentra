// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, it, expect } from 'vitest'
import { defaults, plan, footprint, computeLabel, type Deployment, type Compute } from './deploymentPlan'

const base: Deployment = {
  name: 'agent',
  template: ' node ',
  compute: defaults,
  admin: true,
  perUserHome: true,
  credentials: [' abc ', ''],
  egressHosts: ['host', ' '],
  allowPrivateNetworks: false,
  runtimePort: '8080',
  warmPoolSize: '0',
  maxConcurrentSessions: '',
  idleHibernateSeconds: '',
  ttlSeconds: '',
}
function build(fields: Partial<Compute>, changes: Partial<Deployment> = {}) {
  return plan({ ...base, ...changes, compute: { ...defaults, ...fields } })
}
describe('deployment plan', () => {
  it('preserves template defaults and trims references', () => {
    expect(plan(base).manifest).toEqual({
      template: 'node',
      credentials: ['abc'],
      egress_allow_hosts: ['host'],
      allow_private_networks: false,
      runtime_port: 8080,
      warm_pool_size: 0,
      home_volume: { per_user: true },
    })
  })
  it('reflects the gateway default for non-admins', () => {
    expect(build({}, { admin: false, perUserHome: false }).manifest?.home_volume).toEqual({
      per_user: true,
    })
    expect(build({ backend: 'firecracker' }, { admin: false, perUserHome: false }).manifest).toBeNull()
  })
  it('supports firecracker with ephemeral storage', () => {
    expect(build({ backend: 'firecracker' }, { perUserHome: false }).manifest?.cell_backend).toBe(
      'firecracker',
    )
  })
  it('passes through compatible compute settings', () => {
    const manifest = build(
      { runtime: 'codex', owner: ' Ops ', backend: 'qemu', gpu: '2', cpu: '8', memory: '32768' },
      { maxConcurrentSessions: '3' },
    ).manifest!
    expect(manifest).toMatchObject({
      runtime: 'codex',
      owner: 'Ops',
      cell_backend: 'qemu',
      gpus: 2,
      resources: { vcpus: 8, memory_mib: 32768 },
    })
    expect(computeLabel(manifest)).toContain('2 GPU')
    expect(footprint(manifest)).toEqual({ cells: '3', cpu: '24', memory: '98304', gpu: '6' })
  })
  it('adds replenished pool capacity separately', () => {
    const m = build(
      { cpu: '2', memory: '256' },
      { perUserHome: false, maxConcurrentSessions: '3', warmPoolSize: '2' },
    ).manifest!
    expect(footprint(m)).toEqual({ cells: '5', cpu: '10', memory: '1280', gpu: '0' })
    expect(footprint(plan(base).manifest!)).toBeNull()
  })
  it('avoids rounding large totals', () => {
    expect(
      footprint({
        template: 't',
        resources: { vcpus: 1, memory_mib: Number.MAX_SAFE_INTEGER },
        max_concurrent_sessions: 3,
      })?.memory,
    ).toBe('27021597764222973')
  })
  it.each([
    { cpu: '1' },
    { memory: '512' },
    { cpu: '0', memory: '256' },
    { cpu: '256', memory: '512' },
    { cpu: '1', memory: '127' },
    { cpu: '1.2', memory: '512' },
    { gpu: '9', backend: 'qemu' },
    { gpu: '1' },
    { gpu: '1', backend: 'qemu', confidential: 'auto' },
  ] as Partial<Compute>[])('rejects incompatible compute %j', (fields) =>
    expect(build(fields).manifest).toBeNull(),
  )
  it.each([
    { runtimePort: '65536' },
    { ttlSeconds: '1.5' },
    { maxConcurrentSessions: '0' },
    { idleHibernateSeconds: '-1' },
    { warmPoolSize: '65' },
    { name: 'bad name' },
    { name: 'a'.repeat(31) },
    { name: 'a..b' },
  ])('rejects invalid base field %j', (fields) => expect(build({}, fields).manifest).toBeNull())
  it.each([
    { gpu: '1', backend: 'qemu' },
    { confidential: 'auto' },
    { confidential: 'required' },
  ] as Partial<Compute>[])('reports both lifecycle conflicts %j', (fields) => {
    expect(
      build(fields, { perUserHome: false, warmPoolSize: '1', idleHibernateSeconds: '1' }).problems,
    ).toHaveLength(2)
  })
  it('supports required confidential computing with compatible storage', () => {
    expect(build({ confidential: 'required' }).manifest).toBeNull()
    expect(build({ confidential: 'required' }, { perUserHome: false }).manifest?.confidential).toBe(
      'required',
    )
  })
  it('accepts boundary values', () => {
    expect(
      build(
        { cpu: '255', memory: '128' },
        { runtimePort: '65535', perUserHome: false, warmPoolSize: '64' },
      ).problems,
    ).toEqual([])
  })
})
