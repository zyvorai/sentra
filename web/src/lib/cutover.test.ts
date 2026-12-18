// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import { advisory, assess, attestations, lifetime, valid, type Attestation, type Evidence, type Model } from './cutover'

const model = { remaining: 92160, throughput: 128, dirty: 16, lead: 600, overhead: 60, budget: 300, loss: 20 }
const cap = { backend: 'private-host', live: true, preCopy: true, postCopy: false, multifd: false,
  transports: ['tcp'], requiresSharedStorage: true }
const checks = ['rsync', 'qemu-img', 'VM inventory', 'Active migrations'].map(name => ({ name, status: 'ok' }))
const evidence: Evidence = { at: 100, inventory: [{ name: 'sensitive', state: 'running' }],
  migrations: [], checks, capabilities: [cap] }
const all = Object.keys(attestations) as Attestation[]
const plan = (change: Partial<Model> = {}, extra: Partial<Evidence> = {}, gates = all) =>
  assess({ ...model, ...change }, 'sensitive', cap.backend, { ...evidence, ...extra }, gates, 101)

describe('migration rehearsal', () => {
  it('models freeze immediately and rounds fractional seconds up', () => {
    expect(plan({ lead: 0 }).normal).toMatchObject({ residual: 92160, seconds: 780, margin: -480 })
    expect(plan({ remaining: 129, lead: 0 }).normal.seconds).toBe(62)
    expect(plan({ remaining: 0, lead: 0, dirty: 500 }).normal.seconds).toBe(60)
  })
  it('holds when the expected case fits but the stress case misses', () => {
    const result = plan()
    expect(result.normal).toMatchObject({ residual: 24960, seconds: 255, minimumLead: 549 })
    expect(result.stress).toMatchObject({ residual: 40320, seconds: 454, minimumLead: 783 })
    expect(result.status).toBe('Hold')
    expect(plan({ lead: 782 }).status).toBe('Hold')
    expect(plan({ lead: 783 }).status).toBe('Ready for operator review')
  })
  it('never claims convergence or a feasible lead when throughput or overhead prevent it', () => {
    expect(plan({ throughput: 100, dirty: 80 }).stress.seconds).toBeNull()
    expect(plan({ dirty: 129 }).normal.minimumLead).toBeNull()
    expect(plan({ overhead: 301 }).normal.minimumLead).toBeNull()
    expect(plan({ lead: 999, overhead: 300 }).stress.margin).toBe(-58)
    expect(plan({ lead: 1066, overhead: 300 }).stress.margin).toBe(-1)
    expect(plan({ lead: 1067, overhead: 300 }).stress.margin).toBe(0)
  })
  it('rejects invalid values instead of estimating from an empty or invalid field', () => {
    for (const change of [{ throughput: 0 }, { budget: -1 }, { loss: 100 }, { overhead: NaN },
      { dirty: Infinity }, { lead: 1.5 }, { remaining: 1e12 }]) {
      expect(valid({ ...model, ...change })).toBe(false)
      expect(() => plan(change)).toThrow()
    }
  })
  it('requires fresh complete checks, a running source, a compatible backend and no competing job', () => {
    const bad: Partial<Evidence>[] = [
      { at: 101 - lifetime }, { at: 102 }, { inventory: [] }, { checks: checks.slice(1) },
      { checks: [...checks, checks[0]] }, { checks: [...checks, { name: 'extra', status: 'warning' }] },
      { migrations: undefined }, { migrations: [{ vm_name: 'sensitive', state: 'syncing' }] },
      { capabilities: [cap, cap] }, { capabilities: [{ ...cap, preCopy: false }] },
      { capabilities: [{ ...cap, transports: [] }] }, { capabilities: [{ ...cap, live: false }] },
      { inventory: [{ name: 'sensitive', state: 'failed' }] },
    ]
    for (const missing of bad) expect(plan({ lead: 900 }, missing).status).toBe('Hold')
    expect(plan({ lead: 900 }, { migrations: [{ vm_name: 'sensitive', state: 'completed' },
      { vm_name: 'different', state: 'syncing' }] }).blockers).toEqual([])
  })
  it('requires every manual gate and omits host and source identifiers from the agent task', () => {
    for (const key of all) {
      const result = plan({ lead: 900 }, {}, all.filter(g => g !== key))
      expect(result.status).toBe('Hold')
      expect(JSON.stringify(advisory(result))).not.toMatch(/sensitive|private-host/)
    }
  })
})
