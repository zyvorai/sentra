// SPDX-License-Identifier: LicenseRef-Zyvor-Production-2.0
import type { SentraGpuView, InferenceProfile, InferenceDeployment } from '../api/ai'

export type Demand = {
  replicas: number
  peak: number
  surge: number
  hours: number
  rate: number
  reserve: number
  weightsGiB: number
  cacheGiB: number
  sameNuma: boolean
}

export const defaults: Demand = {
  replicas: 1, peak: 2, surge: 1, hours: 720, rate: 0, reserve: 0,
  weightsGiB: 0, cacheGiB: 0, sameNuma: true,
}

type Profile = Pick<InferenceProfile, 'gpu' | 'memory_gib' | 'cpu' | 'allowed_hosts'>
type Inventory = {
  gpus: SentraGpuView[]
  deployments: InferenceDeployment[]
  dryRun: boolean
}

function whole(n: unknown, min = 0, max = 1_000_000): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max
}

export function inputError(p: Profile, d: Demand) {
  if (p.gpu?.vendor?.trim().toLowerCase() !== 'nvidia') return 'Host placement requires an NVIDIA profile.'
  if (!whole(p.gpu.count, 1, 8) || !whole(p.gpu.minimum_vram_gib) || !whole(p.cpu, 1) || !whole(p.memory_gib, 1))
    return 'Check profile CPU, memory, VRAM and GPU count (1–8).'
  if (!whole(d.replicas, 1, 10000) || !whole(d.peak, d.replicas, 10000) || !whole(d.surge, 0, 10000))
    return 'Use whole replica counts up to 10,000. Peak must cover baseline.'
  if (![d.weightsGiB, d.cacheGiB, d.reserve].every(n => whole(n)))
    return 'Enter nonnegative whole memory and reserve values up to 1,000,000.'
  if (!whole(d.hours, 1, 8760) || !Number.isFinite(d.rate) || d.rate < 0 || d.rate > 100000)
    return 'Use 1–8,760 whole hours and a GPU hourly rate from 0 to 100,000.'
  return null
}

const address = (raw: string) => {
  const id = raw?.trim().toLowerCase()
  return /^[a-f0-9]{4}:[a-f0-9]{2}:[01][a-f0-9]\.[0-7]$/.test(id) ? id : ''
}

function frequencies(values: (string | number | undefined)[]) {
  const counts = new Map<string | number | undefined, number>()
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
  return counts
}

export function sizeInference(p: Profile, d: Demand, inventory: Inventory) {
  const error = inputError(p, d)
  if (error) throw new Error(error)
  const width = p.gpu.count
  const minimum = Math.max(p.gpu.minimum_vram_gib, Math.ceil(d.weightsGiB / width) + d.cacheGiB)
  const { gpus, deployments } = inventory
  const holds: string[] = []
  if (inventory.dryRun) holds.push('Dry-run inventory. Confirm on a live host.')
  if (!gpus.length) holds.push('No host inventory. FluxVM may be unavailable.')
  if (p.allowed_hosts?.length) holds.push('Verify the local host against the profile allowlist.')
  if (!d.weightsGiB || !d.cacheGiB) holds.push('Verify model weight and runtime memory estimates.')
  const occupied = new Set<string>()
  for (const dep of deployments) {
    const replicas = dep.status?.replicas
    if (!Array.isArray(replicas) || replicas.length < dep.replicas ||
      (replicas.length && (dep.gpus_per_replica !== 1 || replicas.some(r => !address(r.bdf))))) {
      holds.push('Deployment records may omit pending or additional GPUs. Verify all reservations.')
    }
    for (const row of replicas ?? []) occupied.add(address(row.bdf))
  }

  const addresses = frequencies(gpus.map(g => address(g.bdf)))
  const groups = frequencies(gpus.map(g => g.iommu_group))
  const rejected: { bdf: string; reason: string }[] = []
  const pools = new Map<string, string[]>()
  for (const gpu of gpus) {
    const id = address(gpu.bdf)
    let reason = ''
    if (!id || addresses.get(id) !== 1) reason = 'Invalid or duplicate PCI address'
    else if (gpu.vendor_id !== 0x10de || !whole(gpu.device_id, 1, 65535)) reason = 'Unsupported device'
    else if (gpu.allocated_to || occupied.has(id) || gpu.group_held !== false) reason = 'Allocated, held or unknown ownership'
    else if (!whole(gpu.iommu_group) || groups.get(gpu.iommu_group) !== 1) reason = 'Missing or shared GPU IOMMU group'
    else if (gpu.group_bound_to_vfio !== true) reason = 'VFIO binding unconfirmed'
    else if (!whole(gpu.vram_gib, 1) || gpu.vram_gib < minimum) reason = 'Insufficient or unknown VRAM'
    else if (d.sameNuma && width > 1 && !whole(gpu.numa_node)) reason = 'Unknown NUMA locality'
    if (reason) {
      rejected.push({ bdf: gpu.bdf, reason })
      continue
    }
    const key = gpu.device_id + '/' + (d.sameNuma && width > 1 ? gpu.numa_node : 'any')
    const pool = pools.get(key) ?? []
    pool.push(id)
    pools.set(key, pool)
  }

  const slots: string[][] = []
  let candidates = 0
  let fragile = false
  for (const [, pool] of [...pools].sort(([a], [b]) => a.localeCompare(b))) {
    pool.sort()
    candidates += pool.length
    if (pool.length % width === 0) fragile = true
    for (let i = 0; i + width <= pool.length; i += width) slots.push(pool.slice(i, i + width))
  }
  // Reserve is a minimum number of qualifying devices left idle, including unmatched devices.
  const limit = (devices: number, available: number) =>
    Math.max(0, Math.min(available, Math.floor((devices - d.reserve) / width)))
  const capacity = limit(candidates, slots.length)
  const afterLoss = limit(candidates - 1, slots.length - Number(fragile))
  if (candidates < d.reserve) holds.push('Available devices cannot satisfy the requested reserve.')
  const excluded: Record<string, number> = {}
  for (const { reason } of rejected) excluded[reason] = (excluded[reason] ?? 0) + 1
  const scenarios = [
    { name: 'Baseline', replicas: d.replicas, available: capacity },
    { name: 'Peak', replicas: d.peak, available: capacity },
    { name: 'Peak with rollout surge', replicas: d.peak + d.surge, available: capacity },
    { name: 'Peak after one GPU fails', replicas: d.peak, available: afterLoss },
  ].map(row => ({
    ...row, shortfall: Math.max(0, row.replicas - row.available),
    gpus: row.replicas * width, vcpus: row.replicas * p.cpu, ramGiB: row.replicas * p.memory_gib,
    gpuHours: row.replicas * width * d.hours,
    costUsd: d.rate ? Number((row.replicas * width * d.hours * d.rate).toFixed(2)) : null,
  }))
  const summary = {
    schema: 'sentra.inference-sizing.v1', demand: d, width, minimumVramGiB: minimum,
    candidates, unmatched: candidates - slots.length * width, capacity, afterLoss,
    holds: [...new Set(holds)], excluded, scenarios,
  }
  return { summary, rejected, placements: slots.slice(0, Math.min(capacity, d.peak + d.surge)) }
}
