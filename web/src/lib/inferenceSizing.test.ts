// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import { describe, expect, it } from 'vitest'
import type { SentraGpuView, InferenceDeployment } from '../api/ai'
import { defaults, inputError, sizeInference, type Demand } from './inferenceSizing'

const profile = { cpu: 4, memory_gib: 32, gpu: { count: 2, vendor: 'nvidia', minimum_vram_gib: 24 } }
function device(index: number, override: Partial<SentraGpuView> = {}): SentraGpuView {
  return { bdf: '0000:' + index.toString(16).padStart(2, '0') + ':00.0', vendor: 'NVIDIA', vendor_id: 0x10de,
    device_id: 42, numa_node: 0, group_held: false, group_bound_to_vfio: true,
    iommu_group: index, vram_gib: 48, ...override }
}
const devices = Array.from({ length: 6 }, (_, i) => device(i))
const demand = { ...defaults, weightsGiB: 65, cacheGiB: 8 }
function plan(gpus = devices, change: Partial<Demand> = {}, deployments: InferenceDeployment[] = []) {
  return sizeInference(profile, { ...demand, ...change }, { gpus, deployments, dryRun: false })
}

describe('Host inference sizing', () => {
  it('rounds weight shards up and enforces per-device overhead and profile minimums', () => {
    expect(plan().summary.minimumVramGiB).toBe(41)
    expect(plan(devices, { weightsGiB: 2 }).summary.minimumVramGiB).toBe(24)
    expect(plan(devices, { cacheGiB: 16 }).summary.capacity).toBe(0)
    expect(plan([device(1, { vram_gib: undefined })]).summary.candidates).toBe(0)
  })
  it('rejects unknown or shared isolation, ownership, unsupported hardware and duplicate addresses', () => {
    const rows = [
      device(1), device(2, { iommu_group: 1 }), device(3, { group_held: true }),
      device(4, { group_bound_to_vfio: false }), device(5, { iommu_group: undefined }),
      device(6, { vendor_id: 0x1002 }), device(7, { bdf: 'janus:lab' }),
      device(8, { allocated_to: { deployment: 'private', vm_name: 'secret' } }),
      device(10), device(11, { bdf: '0000:0A:00.0' }), device(12, { group_held: undefined }),
    ]
    expect(plan(rows).rejected).toHaveLength(rows.length)
    expect(plan(rows).summary.capacity).toBe(0)
  })
  it('cross-checks deployed addresses when the allocation overlay is missing', () => {
    const dep = { replicas: 1, gpus_per_replica: 2, status: { replicas: [{ bdf: devices[0].bdf }] } } as InferenceDeployment
    const { summary, placements } = plan(devices, {}, [dep])
    expect(placements.flat()).not.toContain(devices[0].bdf)
    expect(summary.holds.join()).toMatch(/reservations/)
    expect(summary.candidates).toBe(5)
  })
  it('separates device types and optionally NUMA nodes and respects idle reserve', () => {
    const split = [device(0), device(1, { numa_node: 1 }), device(2, { device_id: 51 })]
    expect(plan(split).summary.unmatched).toBe(3)
    expect(plan(split, { sameNuma: false }).summary.capacity).toBe(1)
    expect(plan(devices, { reserve: 1 }).summary.capacity).toBe(2)
    expect(plan(devices, { reserve: 7 }).summary.holds.join()).toMatch(/reserve/)
    expect(plan([device(0, { numa_node: undefined })]).rejected).toHaveLength(1)
  })
  it('computes the exact worst single-device loss over heterogeneous pools', () => {
    for (let mask = 0; mask < 64; mask++) {
      const split = devices.map((g, i) => ({ ...g, numa_node: (mask >> i) & 1 }))
      for (const reserve of [0, 1, 2, 5]) {
        const expected = Math.min(...split.map((_, i) =>
          plan(split.filter((_, j) => i !== j), { reserve }).summary.capacity))
        expect(plan(split, { reserve }).summary.afterLoss).toBe(expected)
      }
    }
  })
  it('makes deterministic groups and exports only aggregate estimates', () => {
    const { summary, placements } = plan()
    expect(plan([...devices].reverse()).placements).toEqual(placements)
    expect(new Set(placements.flat()).size).toBe(6)
    expect(JSON.stringify(summary)).not.toContain('0000:')
    expect(summary.scenarios.map(s => s.costUsd)).toEqual([null, null, null, null])
  })
  it('prices requested demand even when rollout capacity falls short', () => {
    const rollout = plan(devices, { rate: 1.25, hours: 100, peak: 3 }).summary.scenarios[2]
    expect(rollout).toMatchObject({ replicas: 4, gpus: 8, shortfall: 1, vcpus: 16,
      ramGiB: 128, gpuHours: 800, costUsd: 1000 })
  })
  it('flags dry runs, absent devices, unknown memory inputs and restricted profiles', () => {
    const { summary } = sizeInference({ ...profile, allowed_hosts: ['private'] }, defaults,
      { gpus: [], deployments: [], dryRun: true })
    expect(summary.holds).toHaveLength(4)
    expect(JSON.stringify(summary)).not.toContain('private')
    expect(summary.capacity).toBe(0)
  })
  it('blocks invalid inputs before calculating slots', () => {
    for (const row of [{ peak: 0 }, { surge: -1 }, { replicas: 1.5 }, { rate: Infinity },
      { weightsGiB: NaN }, { reserve: -1 }, { hours: 9000 }]) expect(() => plan(devices, row)).toThrow()
    for (const count of [0, 9, 1.5]) {
      expect(inputError({ ...profile, gpu: { ...profile.gpu, count } }, demand)).toBeTruthy()
    }
  })
})
